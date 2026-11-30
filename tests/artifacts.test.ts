import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { artifactSnapshot, changedArtifacts, changedArtifactReport } from '../src/artifacts.js';
import { safeFile } from '../src/safety.js';

test('automatic delivery is output-only while explicit project file access remains available', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tg-artifacts-'));
  const put = async (file: string) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), 'content'); };
  await put('Coding_and_Experiments/project/data/train.csv'); await put('notes.txt');
  assert.deepEqual(Object.keys(await artifactSnapshot(root)), []);
  assert.equal(await safeFile(root, 'Coding_and_Experiments/project/data/train.csv'), path.join(root, 'Coding_and_Experiments/project/data/train.csv'));
  await put('output/bills.csv'); await put('output/client/table.xlsx'); await put('output/.env');
  await put('output/.cache/temp.json'); await put('output/result-1234.txt');
  assert.deepEqual(Object.keys(await artifactSnapshot(root)).sort(), ['output/bills.csv', 'output/client/table.xlsx']);
  const before = await artifactSnapshot(root); await put('output/new.pdf'); await put('data/raw.csv');
  assert.deepEqual(await changedArtifacts(root, before), ['output/new.pdf']);
});

test('automatic delivery refuses an output directory symlink and linked files', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tg-artifact-links-'));
  const external = await mkdtemp(path.join(tmpdir(), 'tg-artifact-external-'));
  await writeFile(path.join(external, 'private.txt'), 'private');
  await symlink(external, path.join(root, 'output'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(Object.keys(await artifactSnapshot(root)), []);
  const regular = await mkdtemp(path.join(tmpdir(), 'tg-artifact-regular-')); await mkdir(path.join(regular, 'output'));
  try { await symlink(path.join(external, 'private.txt'), path.join(regular, 'output/leak.txt')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM' && process.platform === 'win32') { t.skip('Windows file symlink privilege unavailable; directory junction verified'); return; } throw error; }
  assert.deepEqual(Object.keys(await artifactSnapshot(regular)), []);
});

test('Markdown deliverables are sent automatically while identifiable private documents require explicit retrieval', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tg-private-artifacts-')); await mkdir(path.join(root, 'output'));
  for (const file of ['weekly-report.md', 'aadhaar_front.jpg', 'PAN-card.pdf', 'passport_scan.png', 'api_keys.txt', 'panorama.jpg']) await writeFile(path.join(root, 'output', file), 'test fixture');
  assert.deepEqual((await changedArtifacts(root, {})).sort(), ['output/panorama.jpg', 'output/weekly-report.md']);
  assert.equal(await safeFile(root, 'output/aadhaar_front.jpg'), path.join(root, 'output/aadhaar_front.jpg'));
});

test('changed output files that are not sent automatically are counted, without naming private ones', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'artifacts-skipped-')); await mkdir(path.join(root, 'output'));
  const before = await artifactSnapshot(root);
  await writeFile(path.join(root, 'output', 'chart.png'), 'png');
  await writeFile(path.join(root, 'output', 'aadhaar_scan.png'), 'private');
  const report = await changedArtifactReport(root, before);
  assert.deepEqual(report, { files: ['output/chart.png'], skippedPrivate: 1, tooLarge: [], skippedCredentials: [] });
  assert.deepEqual(await changedArtifacts(root, before), ['output/chart.png']);
  const again = await changedArtifactReport(root, await artifactSnapshot(root));
  assert.deepEqual(again, { files: [], skippedPrivate: 0, tooLarge: [], skippedCredentials: [] }, 'unchanged files are not reported again');
});

test('N-b: videos and audio written to a new output/ folder during the task are sent automatically', async () => {
  const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const path = await import('node:path');
  const { artifactSnapshot, changedArtifactReport } = await import('../src/artifacts.js');
  const root = await mkdtemp(path.join(tmpdir(), 'tg-nb-'));
  const before = await artifactSnapshot(root);
  await mkdir(path.join(root, 'output')); for (const name of ['dinner.mp4', 'clip.mov', 'voice.mp3', 'song.m4a', 'loop.gif', 'reel.webm']) await writeFile(path.join(root, 'output', name), 'x');
  assert.deepEqual((await changedArtifactReport(root, before)).files.sort(), ['output/clip.mov', 'output/dinner.mp4', 'output/loop.gif', 'output/reel.webm', 'output/song.m4a', 'output/voice.mp3']);
});

test('R2-2: credential files in output/ are never sent automatically and are named; explicit access stays available', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tg-cred-artifacts-')); await mkdir(path.join(root, 'output'));
  const before = await artifactSnapshot(root);
  const files = ['report.csv', 'token.json', 'credentials-prod.json', 'client_secret_123.json', 'service-account-x.json', 'kaggle.json', '.ssh/id_note.txt', '.secrets/api.txt', 'bot/google/client.json', '.env', 'server.pem', 'id_rsa'];
  for (const f of files) { await mkdir(path.dirname(path.join(root, 'output', f)), { recursive: true }); await writeFile(path.join(root, 'output', f), 'x'); }
  const report = await changedArtifactReport(root, before);
  assert.deepEqual(report.files, ['output/report.csv']);
  // A folder named like .secrets is already skipped as a private document (never walked); everything else is named.
  assert.deepEqual(report.skippedCredentials.sort(), ['output/.ssh/id_note.txt', 'output/bot/google/client.json', 'output/client_secret_123.json', 'output/credentials-prod.json', 'output/kaggle.json', 'output/service-account-x.json', 'output/token.json']);
  // The owner's explicit requests (/get, deliver_file) are not filtered by name.
  assert.equal(await safeFile(root, 'output/token.json'), path.join(root, 'output/token.json'));
  assert.deepEqual((await changedArtifactReport(root, await artifactSnapshot(root))).skippedCredentials, [], 'unchanged credential files are not named again');
});

test('R2-2: credentialFile matches the narrow credential list only', async () => {
  const { credentialFile } = await import('../src/safety.js');
  for (const yes of ['.env', '.env.local', 'app/.envrc', '.ssh/config', 'a/.ssh/known_hosts', 'id_rsa', 'id_rsa.pub', 'id_ed25519', 'cert.pem', 'tls.key', 'store.p12', 'credentials.json', 'credentials-dev.json', 'token.json', 'client_secret_1.apps.json', 'service-account.json', 'kaggle.json', '.netrc', '.pypirc', '.git-credentials', '.secrets/x.txt', 'bot/google/token.json'])
    assert.equal(credentialFile(yes), true, yes);
  for (const no of ['report.csv', 'tokens.csv', 'notes/token.txt', 'keyboard.png', 'monkey.json', 'google/notes.md', 'bot/readme.md', 'environment.yml', 'secrets.md'])
    assert.equal(credentialFile(no), false, no);
});
