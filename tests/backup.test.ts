import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createCipheriv, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { Backups } from '../src/backup.js';
import { StateStore } from '../src/state.js';
import { ChatArchive } from '../src/chats.js';
import { SharedMemory } from '../src/memory.js';
import { Automation } from '../src/automation.js';
import { SessionCatalog } from '../src/sessions.js';
import { ProjectCatalog } from '../src/projects.js';
const key = 'af'.repeat(32);
async function setup(secret = key) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-backup-')); const store = await StateStore.open(path.join(dir, 'bot', 'state.json'));
  const chats = new ChatArchive(path.join(dir, 'bot', 'chats'), ['private-secret']); const memory = new SharedMemory(dir, ['private-secret']);
  return { dir, store, chats, memory, backups: new Backups(dir, secret, store, chats, memory, ['private-secret']) };
}

test('project names and archived state survive encrypted export without restoring Trash or overwriting existing metadata', async () => {
  const source = await setup(), projects = new ProjectCatalog(source.dir, source.store);
  await projects.create({ id: 'office', name: 'Office Invoices', description: 'Monthly supplier work' });
  await writeFile(path.join(await projects.workspace('office'), 'main.txt'), 'archive me');
  await projects.archive('office');
  await projects.create({ id: 'discard', name: 'Discard' }); await projects.trash('discard');
  await writeFile(path.join(source.dir, 'workspaces/discard/private.txt'), 'not exported');
  const bytes = await source.backups.export(true), decoded = source.backups.decode(bytes) as any;
  assert.equal(decoded.projects.find((p: any) => p.id === 'office').name, 'Office Invoices');
  assert.ok(!decoded.projects.some((p: any) => p.id === 'discard'));
  assert.ok(!decoded.files.some((f: any) => f.project === 'discard'));
  const target = await setup(); await target.backups.restore(bytes);
  const targetProjects = new ProjectCatalog(target.dir, target.store);
  assert.equal((await targetProjects.get('office')).status, 'archived');
  assert.equal((await targetProjects.get('office')).description, 'Monthly supplier work');
  await targetProjects.rename('office', 'Owner updated name'); await target.backups.restore(bytes);
  assert.equal((await targetProjects.get('office')).name, 'Owner updated name');
  assert.equal(await readFile(path.join(target.dir, 'workspaces/office/main.txt'), 'utf8'), 'archive me');
});

test('a backup cannot resurrect a trashed or purged project or partially merge memory first', async () => {
  const source = await setup(), sourceProjects = new ProjectCatalog(source.dir, source.store);
  await sourceProjects.create({ id: 'removed', name: 'Removed' });
  await source.memory.remember('Backup-only memory');
  await writeFile(path.join(await sourceProjects.workspace('removed'), 'private.txt'), 'old contents');
  const bytes = await source.backups.export(true), target = await setup(), targetProjects = new ProjectCatalog(target.dir, target.store);
  await targetProjects.create({ id: 'removed', name: 'Removed' }); await targetProjects.trash('removed');
  await assert.rejects(target.backups.restore(bytes), /project|Trash|restore/i);
  assert.ok(!(await target.memory.read()).includes('Backup-only memory'));
  await targetProjects.purge('removed');
  await assert.rejects(target.backups.restore(bytes), /project|deleted|purged/i);
  assert.equal((await targetProjects.get('removed')).status, 'purged');
  await assert.rejects(readFile(path.join(target.dir, 'workspaces/removed/private.txt')), { code: 'ENOENT' });
});

test('encrypted backup preserves known session versions when restored into a fresh store', async () => {
  const source = await setup(), now = new Date().toISOString();
  source.store.data.conversations!.push({ id: 'first', project: 'default', updatedAt: now }, { id: 'recovered', project: 'default', updatedAt: now });
  source.store.data.bindings = { first: 'recovered' };
  await source.chats.append('first', { role: 'user', text: 'Original instruction' });
  await source.chats.bind('first', 'recovered');
  const target = await setup(); await target.backups.restore(await source.backups.export());
  const catalog = new SessionCatalog(target.store, target.chats, []);
  assert.equal(catalog.list().total, 1); assert.equal(catalog.resolve('first'), 'recovered');
  assert.equal((await catalog.read('first')).turns[0].text, 'Original instruction');
});
test('encrypted backup restores chats, memory, paused schedules and files while preserving live offsets and current data', async () => {
  const source = await setup();
  source.store.data.conversations!.push({ id: 'saved-chat', project: 'default', title: 'Bills', updatedAt: new Date().toISOString() });
  await source.chats.append('saved-chat', { role: 'user', text: 'Prepare bills' }); await source.memory.remember('Use INR');
  await new Automation(source.store).createSchedule({ name: 'Morning', project: 'default', kind: 'reminder', prompt: 'Review bills', cron: '0 9 * * *' });
  await mkdir(path.join(source.dir, 'workspaces/default/output'), { recursive: true }); await writeFile(path.join(source.dir, 'workspaces/default/output/test.txt'), 'artifact');
  const encrypted = await source.backups.export(true); assert.equal(encrypted.includes(Buffer.from('Prepare bills')), false);
  const target = await setup(); target.store.data.offset = 1234; target.store.data.settings = { model: 'claude-sonnet-5-5', effort: 'high', fast: true };
  await target.memory.remember('Existing preference');
  assert.deepEqual(await target.backups.restore(encrypted), { chats: 1, schedules: 1, files: 1 });
  assert.equal(target.store.data.offset, 1234); assert.equal(target.store.data.schedules![0].enabled, false);
  assert.ok(target.store.data.resumeDisabled!.includes('saved-chat')); assert.match(await target.memory.read(), /Existing preference/);
  assert.equal((await target.chats.read('saved-chat'))[0].text, 'Prepare bills');
  assert.equal(await readFile(path.join(target.dir, 'workspaces/default/output/test.txt'), 'utf8'), 'artifact');
  assert.deepEqual(await target.backups.restore(encrypted), { chats: 0, schedules: 0, files: 0 });
  assert.equal((await StateStore.open(target.store.file)).data.offset, 1234);
});
test('tampered exports, wrong keys, unsafe paths and configured secrets fail closed', async () => {
  const source = await setup(); const encrypted = await source.backups.export(); const corrupt = Buffer.from(encrypted); corrupt[corrupt.length - 1] ^= 1;
  assert.throws(() => source.backups.decode(corrupt), /authentication/);
  assert.throws(() => new Backups(source.dir, 'ab'.repeat(32), source.store, source.chats, source.memory, []).decode(encrypted), /authentication/);
  const data = source.backups.decode(encrypted); data.files.push({ project: 'default', path: '../../outside.txt', base64: Buffer.from('bad').toString('base64') });
  const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv); const bytes = Buffer.concat([cipher.update(gzipSync(JSON.stringify(data))), cipher.final()]);
  await assert.rejects(source.backups.restore(Buffer.concat([Buffer.from('CTAB1'), iv, cipher.getAuthTag(), bytes])), /Unsafe/);
  await new Automation(source.store).createSchedule({ name: 'Secret task', kind: 'agent', project: 'default', prompt: 'private-secret', intervalMinutes: 5 });
  await assert.rejects(source.backups.export(), /credential/);
});


test('topic and legacy memory round-trip beyond previous caps and old backups remain compatible', async () => {
  const source = await setup(); const large = 'Long office record '.repeat(5000);
  await source.memory.remember(large); await source.memory.remember('Project details '.repeat(7000), 'project-timestral');
  const bytes = await source.backups.export(); const decoded = source.backups.decode(bytes);
  assert.ok(decoded.memory.length > 64000); assert.equal(decoded.memoryTopics!.length, 1);
  const target = await setup(); await target.memory.remember('Existing fact', 'project-timestral');
  await target.backups.restore(bytes); assert.match(await target.memory.read('project-timestral'), /Existing fact/); assert.match(await target.memory.read('project-timestral'), /Project details/);
  assert.equal(await target.memory.read(), await source.memory.read());
  const once = await target.memory.read('project-timestral'); await target.backups.restore(bytes); assert.equal(await target.memory.read('project-timestral'), once);
  const old = { ...decoded, memory: 'Old backup fact', memoryTopics: undefined };
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(key,'hex'), iv);
  const encrypted = Buffer.concat([cipher.update(gzipSync(JSON.stringify(old))), cipher.final()]);
  await target.backups.restore(Buffer.concat([Buffer.from('CTAB1'), iv, cipher.getAuthTag(), encrypted])); assert.match(await target.memory.read(), /Old backup fact/);
});

test('R2-2: /backup files skips and lists credential files and credential-bearing files instead of aborting the export', async () => {
  const source = await setup(); const root = path.join(source.dir, 'workspaces', 'default');
  const put = async (file: string, text: string) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), text); };
  await put('report.csv', 'a,b'); await put('docs/notes.md', 'plain notes');
  await put('.env', 'MY_KEY=private-secret'); await put('.env.local', 'X=1'); await put('.ssh/id_ed25519', 'k'); await put('.secrets/a.txt', 'x');
  await put('token.json', '{}'); await put('google/client_secret_9.json', '{}'); await put('kaggle.json', '{}'); await put('server.pem', 'x');
  await put('bot/google/token.json', '{}'); await put('keys/deploy_key.txt', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n');
  await put('config/app.txt', 'configured private-secret inside'); await put('oauth.txt', 'refresh 1//0' + 'a'.repeat(40));
  await put('tmp/whatsapp/photo-2026-12-06-abcd.jpg', 'downloaded whatsapp media'); await put('tmp/keep.txt', 'kept');
  const { bytes, skipped } = await source.backups.exportReport(true);
  const decoded = source.backups.decode(bytes);
  assert.deepEqual(decoded.files.map(f => f.path).sort(), ['docs/notes.md', 'report.csv', 'tmp/keep.txt'], 'downloaded WhatsApp media (tmp/whatsapp) is never backed up');
  assert.deepEqual(skipped.filter(s => s.reason === 'credential file').map(s => s.path).sort(), ['.env', '.env.local', '.secrets/', '.ssh/', 'bot/google/', 'google/client_secret_9.json', 'kaggle.json', 'server.pem', 'token.json']);
  assert.deepEqual(skipped.filter(s => s.reason === 'contains a key or token').map(s => s.path).sort(), ['config/app.txt', 'keys/deploy_key.txt', 'oauth.txt']);
  assert.ok(!bytes.includes(Buffer.from('private-secret')));
  // Saved chats/schedules with a configured credential still fail closed (not project files).
  await new Automation(source.store).createSchedule({ name: 'Secret task', kind: 'agent', project: 'default', prompt: 'private-secret', intervalMinutes: 5 });
  await assert.rejects(source.backups.export(true), /credential/);
});

test('R2-6: the export stops while loading chats once the running total passes the size limit', async () => {
  const source = await setup(); const now = new Date().toISOString();
  for (let i = 0; i < 6; i++) { source.store.data.conversations!.push({ id: 'chat-' + i, project: 'default', updatedAt: now }); await source.chats.append('chat-' + i, { role: 'user', text: 'x'.repeat(4000) }); }
  let loaded = 0; const snapshot = source.chats.snapshot.bind(source.chats);
  source.chats.snapshot = async (id: string) => { loaded++; return snapshot(id); };
  source.backups.limitBytes = 4096 + 3 * 4100;
  await assert.rejects(source.backups.export(), /stopped early: saved chats \(3 of 6 loaded\) pass the 64 MB/);
  assert.equal(loaded, 3, 'the remaining chats were never loaded');
  source.backups.limitBytes = 64_000_000; loaded = 0;
  assert.equal(source.backups.decode(await source.backups.export()).chats.length, 6); assert.equal(loaded, 6);
});
