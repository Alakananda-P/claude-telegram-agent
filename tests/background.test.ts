import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BackgroundJobs, type BackgroundJob } from '../src/background.js';
import { StateStore } from '../src/state.js';
import { loadConfig } from '../src/config.js';
import { setTimeout as delay } from 'node:timers/promises';

async function setup(notify: (job: BackgroundJob) => Promise<void> = async () => {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-background-'));
  const root = path.join(dir, 'workspaces/default'); await mkdir(root, { recursive: true });
  const store = await StateStore.open(path.join(dir, 'bot/state.json'));
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'sk-ant-background-secret-test-value', DATA_DIR: dir });
  const jobs = new BackgroundJobs(config, store, notify);
  const script = async (name: string, code: string) => { await writeFile(path.join(root, name), code); return name; };
  const start = (file: string, timeoutMs = 60000) => jobs.start({ name: 'Monitor test', project: 'default', chatKey: 'old-chat', root, runtime: 'node', script: file, timeoutMs });
  return { dir, root, config, store, jobs, script, start };
}

test('a real background process outlives the submitting function and delivers completion once', async () => {
  const notices: string[] = []; const { jobs, start, script, store } = await setup(async job => { notices.push(job.id); });
  try {
    const file = await script('monitor.mjs', "setTimeout(() => console.log('BACKGROUND_DONE'), 180);");
    const job = await start(file); assert.equal(job.status, 'running');
    await jobs.wait(job.id); await jobs.tick(); await jobs.tick();
    assert.deepEqual(notices, [job.id]); assert.equal(jobs.list()[0].status, 'completed');
    assert.match((await jobs.read(job.id)).text, /BACKGROUND_DONE/);
    assert.equal((await StateStore.open(store.file)).data.backgroundJobs![0].status, 'completed');
  } finally { await jobs.stop(); }
});

test('archived and trashed projects cannot start a new background process', async () => {
  const { jobs, store, start, script } = await setup();
  try {
    const file = await script('never-run.mjs', "console.log('must not run');");
    for (const status of ['archived', 'trashed', 'purging', 'purged'] as const) {
      const stamp = new Date().toISOString();
      store.data.projects = [{ id: 'default', name: 'Default', description: '', status, createdAt: stamp, updatedAt: stamp }];
      await assert.rejects(start(file), /archived|Trash|deleted|purge/i);
      assert.equal(jobs.list().length, 0);
    }
  } finally { await jobs.stop(); }
});

test('a project closed during asynchronous background validation cannot start late', async () => {
  const { jobs, store, start, script } = await setup();
  try {
    const file = await script('never-run.mjs', "console.log('must not run');");
    const stamp = new Date().toISOString();
    store.data.projects = [{ id: 'default', name: 'Default', description: '', status: 'active', createdAt: stamp, updatedAt: stamp }];
    const pending = start(file); store.data.projects[0].status = 'archived';
    await assert.rejects(pending, /archived/i); assert.equal(jobs.list().length, 0);
  } finally { await jobs.stop(); }
});

test('background stderr and split credentials are redacted and child processes inherit no service secrets', async () => {
  const { jobs, config, store, start, script } = await setup();
  const old = process.env.TELEGRAM_BOT_TOKEN; process.env.TELEGRAM_BOT_TOKEN = config.token;
  try {
    const file = await script('failure.mjs', `console.log('SERVICE_SECRET_PRESENT=' + Boolean(process.env.TELEGRAM_BOT_TOKEN || process.env.ANTHROPIC_API_KEY || process.env.RENDER_API_KEY));process.stdout.write(${JSON.stringify(config.apiKey.slice(0, 12))});console.error('interleaved progress');setTimeout(() => {process.stdout.write(${JSON.stringify(config.apiKey.slice(12))});console.error(${JSON.stringify(config.apiKey)});process.exitCode=7;},80);`);
    const job = await start(file); await jobs.wait(job.id); const output = await jobs.read(job.id);
    assert.equal(jobs.list()[0].status, 'failed'); assert.equal(jobs.list()[0].exitCode, 7);
    assert.match(output.text, /SERVICE_SECRET_PRESENT=false/); assert.ok(!output.text.includes(config.apiKey));
    assert.ok(!output.text.includes(config.apiKey.slice(12)));
    assert.match(output.text, /REDACTED/); assert.ok(!(await readFile(store.file, 'utf8')).includes(config.apiKey));
  } finally { if (old === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = old; await jobs.stop(); }
});

test('shutdown racing with a persisted start cannot leave a child process running', async () => {
  const { jobs, store, start, script } = await setup();
  const file = await script('race.mjs', 'setInterval(() => {}, 1000);');
  let release!: () => void, reserved!: () => void;
  const gate = new Promise<void>(r => { release = r; }), entered = new Promise<void>(r => { reserved = r; });
  const save = store.save.bind(store); let once = false;
  store.save = async () => { if (!once && store.data.backgroundJobs?.some(j => j.status === 'starting')) { once = true; reserved(); await gate; } return save(); };
  const starting = start(file).catch(() => undefined); await entered;
  const stopping = jobs.stop(); release(); await starting; await stopping;
  assert.ok(jobs.list().every(j => !['running', 'starting'].includes(j.status)));
});

test('background cancellation and its own timeout stop real processes without waiting for a model turn', async () => {
  const { jobs, start, script } = await setup();
  try {
    const file = await script('waiting.mjs', 'setInterval(() => {}, 1000);');
    const cancelled = await start(file); await jobs.cancel(cancelled.id);
    assert.equal(jobs.list().find(j => j.id === cancelled.id)!.status, 'cancelled');
    const timeout = await start(file, 1000); await jobs.wait(timeout.id);
    assert.equal(jobs.list().find(j => j.id === timeout.id)!.status, 'timed_out');
  } finally { await jobs.stop(); }
});

test('background jobs enforce concurrency, safe script paths and secret-free arguments', async () => {
  const { jobs, root, dir, config, start, script } = await setup();
  try {
    const file = await script('waiting.mjs', 'setInterval(() => {}, 1000);');
    await assert.rejects(start('../waiting.mjs'));
    await writeFile(path.join(root, '.env.mjs'), '');
    await symlink(root, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(start('linked/waiting.mjs'));
    await assert.rejects(jobs.start({ name: 'Secret', project: 'default', chatKey: 'chat', root, runtime: 'node', script: file, args: [config.apiKey] }));
    await assert.rejects(jobs.start({ name: 'Wrong root', project: 'default', chatKey: 'chat', root: dir, runtime: 'node', script: file }));
    await start(file); await start(file); await assert.rejects(start(file), /two|2|concurrency/i);
  } finally { await jobs.stop(); }
});

test('restart marks old processes interrupted without replay and retries failed completion delivery', async () => {
  const { jobs, store, script, start, config } = await setup();
  const file = await script('done.mjs', "console.log('done');"); const job = await start(file); await jobs.wait(job.id);
  const saved = store.data.backgroundJobs![0]; saved.status = 'running'; delete saved.notifiedAt; await store.save();
  const reopened = await StateStore.open(store.file); assert.equal(reopened.data.backgroundJobs![0].status, 'interrupted');
  let attempts = 0; const restored = new BackgroundJobs(config, reopened, async () => { if (++attempts === 1) throw new Error('network'); });
  try { await restored.tick(); assert.equal(reopened.data.backgroundJobs![0].notifiedAt, undefined); await restored.tick(Date.now() + 31_000); await restored.tick(Date.now() + 31_000); assert.equal(attempts, 2); }
  finally { await restored.stop(); await jobs.stop(); }
});

test('background output is bounded and readable in pages', async () => {
  const { jobs, start, script } = await setup();
  try {
    const file = await script('verbose.mjs', "process.stdout.write('x'.repeat(300000));");
    const job = await start(file); await jobs.wait(job.id);
    const page = await jobs.read(job.id, 0, 1000); assert.equal(page.text.length, 1000); assert.equal(page.nextOffset, 1000);
    assert.equal(page.job.truncated, true); assert.ok(page.totalCharacters < 263000);
  } finally { await jobs.stop(); }
});

test('completion previews use the log tail and notification times follow a concurrent job completion', async () => {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(r => { release = r; }), entry = new Promise<void>(r => { entered = r; });
  let count = 0;
  const { jobs, start, script, store } = await setup(async () => { if (++count === 1) { entered(); await gate; } });
  try {
    const file = await script('ending.mjs', "process.stdout.write('HEAD' + 'x'.repeat(3000) + '\\nFINAL_SUMMARY');");
    const first = await start(file); await jobs.wait(first.id); await entry;
    await delay(20);
    const second = await start(file); await jobs.wait(second.id);
    const tail = await jobs.readTail(second.id, 100);
    assert.ok(tail.text.endsWith('FINAL_SUMMARY')); assert.ok(!tail.text.includes('HEAD'));
    release(); await jobs.tick();
    const saved = store.data.backgroundJobs!.find(j => j.id === second.id)!;
    assert.ok(Date.parse(saved.notifiedAt!) >= Date.parse(saved.finishedAt!));
  } finally { release(); await jobs.stop(); }
});

test('Linux cancellation stops descendants in the owned process group', { skip: process.platform === 'win32' }, async () => {
  const { jobs, root, start, script } = await setup(); const marker = path.join(root, 'orphan.txt');
  try {
    const grandchild = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'orphan'), 700);`;
    const file = await script('tree.mjs', `import {spawn} from 'node:child_process';spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore'});console.log('CHILD_STARTED');setInterval(()=>{},1000);`);
    const job = await start(file);
    for (let n = 0; n < 60 && !(await jobs.read(job.id)).text.includes('CHILD_STARTED'); n++) await delay(20);
    assert.match((await jobs.read(job.id)).text, /CHILD_STARTED/); await jobs.cancel(job.id); await delay(850);
    await assert.rejects(readFile(marker), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  } finally { await jobs.stop(); }
});

test('B6: failed completion notices back off and give up after 10 tries', async () => {
  let calls = 0; const { jobs, start, script, store } = await setup(async () => { calls++; throw new Error('telegram down'); });
  try {
    const job = await start(await script('quick.mjs', "console.log('x');")); await jobs.wait(job.id);
    let now = Date.now(); const gaps: number[] = [];
    for (let i = 0; i < 14; i++) {
      await jobs.tick(now); const saved = store.data.backgroundJobs![0];
      if (saved.notifyAfter) { gaps.push(Date.parse(saved.notifyAfter) - now); now = Date.parse(saved.notifyAfter) + 1; } else now += 1;
    }
    assert.equal(calls, 10); assert.ok(store.data.backgroundJobs![0].notifyGaveUpAt); assert.equal(store.data.backgroundJobs![0].notifiedAt, undefined);
    assert.ok(gaps[1] > gaps[0] && gaps[2] > gaps[1]); assert.ok(gaps.every(g => g <= 1_800_000));
  } finally { await jobs.stop(); }
});

const finishes = (work: Promise<unknown>, ms: number) => Promise.race([work.then(() => true), delay(ms).then(() => false)]);

test('a job whose process exits while a daemonised descendant holds its output pipes still finishes', { skip: process.platform === 'win32' }, async () => {
  const { jobs, root, start, script } = await setup(); jobs.exitGraceMs = 200;
  const pidFile = path.join(root, 'daemon.pid');
  const file = await script('daemon.mjs', `import {spawn} from 'node:child_process';import {writeFileSync} from 'node:fs';const d=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:['ignore','inherit','inherit'],detached:true});writeFileSync(${JSON.stringify(pidFile)},String(d.pid));d.unref();console.log('PARENT_DONE');`);
  try {
    const job = await start(file);
    assert.ok(await finishes(jobs.wait(job.id), 8000), 'the job ends shortly after its main process exits');
    assert.equal(jobs.list()[0].status, 'completed'); assert.equal(jobs.list()[0].exitCode, 0);
    assert.match((await jobs.read(job.id)).text, /PARENT_DONE/);
  } finally {
    const daemon = Number(await readFile(pidFile, 'utf8').catch(() => '0')); if (daemon) try { process.kill(daemon, 'SIGKILL'); } catch { /* gone */ }
    await jobs.stop();
  }
});

test('cancel() and stop() return in bounded time even when the output pipes never close', { skip: process.platform === 'win32' }, async () => {
  const { jobs, root, start, script } = await setup(); jobs.exitGraceMs = 60_000; jobs.stopWaitMs = 300;
  const daemons: string[] = [];
  const holder = async (name: string) => { const pidFile = path.join(root, name + '.pid'); daemons.push(pidFile); return script(name + '.mjs', `import {spawn} from 'node:child_process';import {writeFileSync} from 'node:fs';const d=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:['ignore','inherit','inherit'],detached:true});writeFileSync(${JSON.stringify(pidFile)},String(d.pid));d.unref();console.log('READY');setInterval(()=>{},1000);`); };
  try {
    const job = await start(await holder('one'));
    for (let n = 0; n < 100 && !(await jobs.read(job.id)).text.includes('READY'); n++) await delay(20);
    let begun = Date.now(); await jobs.cancel(job.id);
    assert.ok(Date.now() - begun < 4000, `cancel took ${Date.now() - begun} ms`); assert.equal(jobs.list().find(j => j.id === job.id)!.status, 'cancelled');
    const other = await start(await holder('two'));
    for (let n = 0; n < 100 && !(await jobs.read(other.id)).text.includes('READY'); n++) await delay(20);
    begun = Date.now(); await jobs.stop();
    assert.ok(Date.now() - begun < 4000, `stop took ${Date.now() - begun} ms`); assert.equal(jobs.list().find(j => j.id === other.id)!.status, 'interrupted');
  } finally {
    for (const pidFile of daemons) { const pid = Number(await readFile(pidFile, 'utf8').catch(() => '0')); if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    await jobs.stop();
  }
});

test('log redaction keeps ordinary trailing characters; only long partial secrets are held back while running', async () => {
  const { jobs, root, config, start, script } = await setup();
  const go = path.join(root, 'go'), token = config.token;
  const file = await script('tail.mjs', `import {existsSync} from 'node:fs';process.stdout.write('saved 3 files');process.stderr.write('processed 1');const wait=()=>new Promise(r=>{const t=setInterval(()=>{if(existsSync(${JSON.stringify(go)})){clearInterval(t);r();}},20);});await wait();process.stdout.write(' then ' + ${JSON.stringify(token.slice(0, 11))});await new Promise(r=>setTimeout(r,300));process.stdout.write(${JSON.stringify(token.slice(11))} + ' ok');`);
  try {
    const job = await start(file);
    let text = '';
    for (let n = 0; n < 100 && !(text = (await jobs.read(job.id)).text).includes('processed 1'); n++) await delay(20);
    assert.equal(text, 'saved 3 files\n[stderr]\nprocessed 1', 'a single trailing character of a secret is ordinary text');
    await writeFile(go, '');
    for (let n = 0; n < 100 && !(text = (await jobs.read(job.id)).text).includes(' then '); n++) await delay(20);
    if (!text.includes(' ok')) { assert.ok(!text.includes(token.slice(0, 11)), 'a long partial secret is held back while the job runs'); assert.match(text, /then \[REDACTED\]/); }
    await jobs.wait(job.id); text = (await jobs.read(job.id)).text;
    assert.equal(text, 'saved 3 files then [REDACTED] ok\n[stderr]\nprocessed 1'); assert.ok(!text.includes(token));
  } finally { await jobs.stop(); }
});
