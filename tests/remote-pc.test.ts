import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RemotePcService, isRiskyCommand, type RemotePcHost } from '../src/remote-pc.js';
import type { Buttons } from '../src/ui.js';

async function startAgentProcess(snapshotDir: string): Promise<{ proc: ChildProcess; url: string; sessionId: string; pin: string }> {
  const agentScript = path.resolve('pc-agent/myra-pc-agent.mjs');
  const sessionId = '777-888';
  const pin = '654321';
  const proc = spawn(process.execPath, [agentScript, '--no-tunnel', '--port', '0', '--id', sessionId, '--pin', pin, '--snapshot-dir', snapshotDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const url = await new Promise<string>((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('Agent startup timed out: ' + out)), 10_000);
    proc.stdout?.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const m = /Local WS\s*:\s*(ws:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.stderr?.on('data', (chunk) => { out += chunk.toString('utf8'); });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Agent exited early (${code}): ${out}`));
    });
  });

  return { proc, url, sessionId, pin };
}

function fakeHost() {
  let nextId = 100;
  const panels: { id: number; text: string; buttons: Buttons; scope: string }[] = [];
  const dismissed: string[] = [];
  const messages: string[] = [];
  const host: RemotePcHost = {
    async panel(text, buttons, scope) {
      const id = nextId++;
      panels.push({ id, text, buttons, scope });
      return id;
    },
    async dismiss(scope) { dismissed.push(scope); },
    async say(text) { messages.push(text); },
  };
  return { host, panels, dismissed, messages };
}

test('isRiskyCommand separates safe read-only inspection from mutating or destructive commands', () => {
  assert.equal(isRiskyCommand('dir C:\\Users'), false);
  assert.equal(isRiskyCommand('Get-Process'), false);
  assert.equal(isRiskyCommand('whoami'), false);
  assert.equal(isRiskyCommand('del C:\\temp\\test.txt'), true);
  assert.equal(isRiskyCommand('Remove-Item foo.txt'), true);
  assert.equal(isRiskyCommand('echo hi > out.txt'), true);
  assert.equal(isRiskyCommand('Get-Process | Stop-Process'), true);
  assert.equal(isRiskyCommand('shutdown /s /t 0'), true);
});

test('Remote PC prototype: PIN auth, direct reads, Approve gating, pre-mutation snapshots and Revert', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'myra-rpc-test-'));
  const dataDir = path.join(workDir, 'data');
  const pcFolder = path.join(workDir, 'pc-files');
  const snapshotDir = path.join(workDir, 'snapshots');
  await mkdir(dataDir, { recursive: true });
  await mkdir(pcFolder, { recursive: true });
  const targetFile = path.join(pcFolder, 'sample.txt');
  await writeFile(targetFile, 'original-v1', 'utf8');

  const agent = await startAgentProcess(snapshotDir);
  const { host, panels, messages } = fakeHost();
  const service = new RemotePcService(dataDir, host);

  try {
    // 1. Invalid PIN must be rejected
    await assert.rejects(service.connect(agent.url, agent.sessionId, '000000'), /Invalid Session ID or PIN/);

    // 2. Valid PIN connects and reports live status
    const conn = await service.connect(agent.url, agent.sessionId, agent.pin);
    assert.equal(conn.connected, true);
    assert.equal(conn.sessionId, agent.sessionId);
    const st = await service.status();
    assert.equal(st.connected, true);

    // 3. Direct safe operations work immediately without approval
    const listing = await service.listDir(pcFolder) as { items: { name: string }[] };
    assert.ok(listing.items.some(i => i.name === 'sample.txt'));
    const read = await service.readFile(targetFile) as { content: string };
    assert.equal(read.content, 'original-v1');

    // 4. Risky writeFile stages approval and does NOT modify disk before Approve tap
    const staged = await service.writeFile(targetFile, 'modified-v2', 'utf8', 'Update sample') as { approvalRequested: boolean };
    assert.equal(staged.approvalRequested, true);
    assert.equal(await readFile(targetFile, 'utf8'), 'original-v1');
    const approvePanel = panels.at(-1)!;
    const approveCb = approvePanel.buttons[0][0].callback_data;

    // 5. Wrong panel message ID is rejected cleanly
    await service.decide(approveCb, 999999);
    assert.equal(await readFile(targetFile, 'utf8'), 'original-v1');

    // 6. Real Approve tap writes modified-v2 and emits a 1-tap Revert panel
    await service.decide(approveCb, approvePanel.id);
    assert.equal(await readFile(targetFile, 'utf8'), 'modified-v2');
    const revertPanel = panels.at(-1)!;
    assert.match(revertPanel.text, /Wrote/);
    const revertCb = revertPanel.buttons[0][0].callback_data;
    assert.match(revertCb, /^rpcrev [a-f0-9]{16}$/);

    // 7. Tapping Revert restores exact original-v1 bytes
    await service.decide(revertCb, revertPanel.id);
    assert.equal(await readFile(targetFile, 'utf8'), 'original-v1');
    assert.match(messages.at(-1)!, /Reverted/);

    // 8. Creating a new file then reverting removes it cleanly
    const brandNew = path.join(pcFolder, 'new-created.txt');
    await service.writeFile(brandNew, 'hello-new', 'utf8', 'Create temp file');
    const createPanel = panels.at(-1)!;
    await service.decide(createPanel.buttons[0][0].callback_data, createPanel.id);
    assert.equal(await readFile(brandNew, 'utf8'), 'hello-new');
    const revOut = await service.revert('last') as { removedCreatedFile: boolean };
    assert.equal(revOut.removedCreatedFile, true);
    await assert.rejects(stat(brandNew));

    // 9. Deleting an existing file then reverting brings exact bytes back
    await service.deleteFile(targetFile, 'Cleanup test');
    const delPanel = panels.at(-1)!;
    await service.decide(delPanel.buttons[0][0].callback_data, delPanel.id);
    await assert.rejects(stat(targetFile));
    await service.revert('last');
    assert.equal(await readFile(targetFile, 'utf8'), 'original-v1');

    // 10. Risky shell command stages approval while Cancel leaves nothing executed
    const execStaged = await service.exec('del ' + targetFile, 'powershell', 'Test block') as { approvalRequested: boolean };
    assert.equal(execStaged.approvalRequested, true);
    const cancelPanel = panels.at(-1)!;
    await service.decide(cancelPanel.buttons[0][1].callback_data, cancelPanel.id);
    assert.match(messages.at(-1)!, /Cancelled/);
    assert.equal(await readFile(targetFile, 'utf8'), 'original-v1');

    await service.disconnect(true);
    assert.equal((await service.status()).connected, false);
  } finally {
    await service.stop();
    agent.proc.kill();
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});
