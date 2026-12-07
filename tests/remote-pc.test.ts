import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RemotePcService, isRiskyCommand, isRiskyKeys, isSensitivePath, remotePcInput, type RemotePcHost } from '../src/remote-pc.js';
import type { Buttons } from '../src/ui.js';

async function startAgentProcess(snapshotDir: string): Promise<{ proc: ChildProcess; url: string; sessionId: string; pin: string }> {
  const agentScript = path.resolve('docs/pc-agent/myra-pc-agent.mjs');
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
  // Allowlist: anything not explicitly safe needs approval.
  assert.equal(isRiskyCommand('start mspaint'), true);
  assert.equal(isRiskyCommand('notepad.exe'), true);
  assert.equal(isRiskyCommand('dir; ri x'), true);
  assert.equal(isRiskyCommand('Get-Content a.ps1 | iex'), true);
  assert.equal(isRiskyCommand('powershell -enc AAAA'), true);
  assert.equal(isRiskyCommand('echo $(whoami)'), true);
  assert.equal(isRiskyCommand('echo %USERPROFILE%'), true);
  assert.equal(isRiskyCommand('tasklist'), false);
  assert.equal(isRiskyCommand('ipconfig /all'), false);
  assert.equal(isRiskyCommand('type C:\\notes\\todo.txt'), false);
  assert.equal(isRiskyCommand('type C:\\Users\\a\\.ssh\\id_rsa'), true);
  assert.equal(isRiskyCommand('dir C:\\Users\\a\\.aws'), true);
  // Review findings: quoted paths with spaces, -Path:, wildcards, 8.3 names, providers, UNC, state-changing flags.
  assert.equal(isRiskyCommand('type "C:\\Users\\b\\AppData\\Local\\Google\\Chrome\\User Data\\Local State"'), true);
  assert.equal(isRiskyCommand('gc -Path:.env'), true);
  assert.equal(isRiskyCommand('type C:.env'), true);
  assert.equal(isRiskyCommand('type C:\\Users\\b\\.s?h\\id_*'), true);
  assert.equal(isRiskyCommand('type C:\\Users\\b\\AWS~1\\CREDEN~1'), true);
  assert.equal(isRiskyCommand('ipconfig /release'), true);
  assert.equal(isRiskyCommand('ipconfig /flushdns'), true);
  assert.equal(isRiskyCommand('gci env:'), true);
  assert.equal(isRiskyCommand('dir env:'), true);
  assert.equal(isRiskyCommand('Get-Item HKCU:\\Software'), true);
  assert.equal(isRiskyCommand('dir \\\\attacker\\share'), true);
  assert.equal(isRiskyCommand('ping -t 8.8.8.8'), true);
  assert.equal(isRiskyCommand('tasklist /v'), true);
  assert.equal(isRiskyCommand('ping 8.8.8.8'), false);
  assert.equal(isRiskyCommand('dir "C:\\Users\\acer\\OneDrive\\Desktop"'), false);
  assert.equal(isRiskyCommand('dir C:\\Users'), false);
});

test('token file guard blocks direct reads and globs', () => {
  assert.equal(remotePcInput({ command: 'cat /data/bot/remote-pc.json' }, '/data'), true);
  assert.equal(remotePcInput({ file_path: '/data/bot/remote-pc.json' }, '/data'), true);
  assert.equal(remotePcInput({ command: 'cat /data/bot/r*' }, '/data'), true);
  assert.equal(remotePcInput({ command: 'cat src/remote-pc.ts' }, '/data'), false);
});

test('sensitive paths and risky shortcuts are detected', () => {
  for (const p of ['C:\\Users\\acer\\.ssh', 'C:\\Users\\acer\\.ssh\\id_ed25519', 'C:\\Users\\acer\\.aws\\credentials', 'C:\\Users\\acer\\.modal.toml', 'C:\\Users\\acer\\working_together_keys.txt', 'C:\\Users\\acer\\.claude.json', 'D:\\proj\\.env', 'C:\\x\\cert.pfx', 'C:\\Users\\acer\\AppData\\Local\\Google\\Chrome\\User Data'])
    assert.equal(isSensitivePath(p), true, p);
  for (const p of ['C:\\Users\\acer\\package.json', 'C:\\Users\\acer\\OneDrive\\Desktop\\myra-test.txt', 'Desktop\\notes.txt', 'C:\\Users\\acer\\Documents'])
    assert.equal(isSensitivePath(p), false, p);
  assert.equal(isRiskyKeys({ action: 'key', key: '%{F4}' }), true);
  assert.equal(isRiskyKeys({ action: 'key', key: '^+{ESC}' }), true);
  assert.equal(isRiskyKeys({ action: 'key', key: '^%{DEL}' }), true);
  assert.equal(isRiskyKeys({ action: 'key', key: '{ENTER}' }), false);
  assert.equal(isRiskyKeys({ action: 'key', key: '^c' }), false);
  assert.equal(isRiskyKeys({ action: 'type', text: 'hello' }), false);
  assert.equal(isRiskyKeys({ action: 'type', text: '^{ESC}powershell{ENTER}' }), false); // typed literally by the agent
  for (const k of ['%({F4})', '^(+{ESC})', '%^{DEL}', '^{ESC}', '#r'])
    assert.equal(isRiskyKeys({ action: 'key', key: k }), true, k);
  for (const k of ['{TAB}', '%{TAB}', '^v', '{DOWN 3}'])
    assert.equal(isRiskyKeys({ action: 'key', key: k }), false, k);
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
    // Model's pc_revert only stages an approval; the owner's tap performs it.
    const revStaged = await service.revert('last') as { approvalRequested: boolean };
    assert.equal(revStaged.approvalRequested, true);
    assert.equal(await readFile(brandNew, 'utf8'), 'hello-new');
    const revPanel = panels.at(-1)!;
    await service.decide(revPanel.buttons[0][0].callback_data, revPanel.id);
    await assert.rejects(stat(brandNew));
    assert.match(messages.at(-1)!, /removed newly created file/);

    // 9. Deleting an existing file then reverting brings exact bytes back
    await service.deleteFile(targetFile, 'Cleanup test');
    const delPanel = panels.at(-1)!;
    await service.decide(delPanel.buttons[0][0].callback_data, delPanel.id);
    await assert.rejects(stat(targetFile));
    const delRevPanel = panels.at(-1)!;
    assert.match(delRevPanel.buttons[0][0].callback_data, /^rpcrev /);
    await service.decide(delRevPanel.buttons[0][0].callback_data, delRevPanel.id);
    assert.equal(await readFile(targetFile, 'utf8'), 'original-v1');

    // 9b. Write, then the file changes again: ↩️ Revert refuses and offers Force revert.
    await service.writeFile(targetFile, 'myra-v3', 'utf8', 'Edit');
    const p3 = panels.at(-1)!;
    await service.decide(p3.buttons[0][0].callback_data, p3.id);
    const rev3 = panels.at(-1)!;
    await writeFile(targetFile, 'owner-edited-later', 'utf8');
    await service.decide(rev3.buttons[0][0].callback_data, rev3.id);
    assert.equal(await readFile(targetFile, 'utf8'), 'owner-edited-later');
    const force = panels.at(-1)!;
    assert.match(force.text, /changed after/);
    assert.match(force.buttons[0][0].callback_data, /^rpcrevf [a-f0-9]{16}$/);
    await service.decide(force.buttons[0][0].callback_data, force.id);
    assert.equal(await readFile(targetFile, 'utf8'), 'original-v1');
    // Reverting the same action twice is refused.
    await service.decide(rev3.buttons[0][0].callback_data, rev3.id);
    assert.match(messages.at(-1)!, /expired or was already used/);

    // 9c. Sensitive read stages approval; after approval one read is allowed.
    const secret = path.join(pcFolder, 'api_keys.txt');
    await writeFile(secret, 'sk-test', 'utf8');
    const gated = await service.readFile(secret) as { approvalRequested?: boolean };
    assert.equal(gated.approvalRequested, true);
    const sp = panels.at(-1)!;
    await service.decide(sp.buttons[0][0].callback_data, sp.id);
    assert.equal((await service.readFile(secret) as { content: string }).content, 'sk-test');
    assert.equal((await service.readFile(secret) as { approvalRequested?: boolean }).approvalRequested, true);

    // 9d. start/unknown programs need approval; plain allowlisted commands run directly.
    assert.equal((await service.exec('start notepad') as { approvalRequested?: boolean }).approvalRequested, true);
    assert.equal(((await service.exec('echo hi')) as { stdout: string }).stdout.trim(), 'hi');

    // 9e. Known folders resolve (Desktop shortcut) on the agent.
    const info = await service.info() as { folders: { home: string; desktop: string } };
    assert.ok(info.folders.home && info.folders.desktop);

    // 10. Risky shell command stages approval while Cancel leaves nothing executed
    const execStaged = await service.exec('del ' + targetFile, 'powershell', 'Test block') as { approvalRequested: boolean };
    assert.equal(execStaged.approvalRequested, true);
    const cancelPanel = panels.at(-1)!;
    await service.decide(cancelPanel.buttons[0][1].callback_data, cancelPanel.id);
    assert.match(messages.at(-1)!, /Cancelled/);
    assert.equal(await readFile(targetFile, 'utf8'), 'original-v1');

    // Wrong token: rejected; five failures lock the agent.
    const other = new RemotePcService(path.join(workDir, 'data2'), host);
    for (let i = 0; i < 5; i++) await assert.rejects(other.connect(agent.url, agent.sessionId, 'wrong-' + i));
    await assert.rejects(other.connect(agent.url, agent.sessionId, agent.pin), /locked|connect|closed|Invalid/i);
    await other.stop();

    // Long commands are refused instead of being shown truncated.
    await assert.rejects(service.exec('echo ok' + ' '.repeat(1600) + 'x'), /too long/);

    await service.disconnect(true);
    assert.equal((await service.status()).connected, false);
  } finally {
    await service.stop();
    agent.proc.kill();
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});
