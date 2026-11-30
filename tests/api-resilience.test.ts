import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { Controller } from '../src/controller.js';
import { AgentApiError, ClaudeRunner, type Runner, type AgentRequest, type QueryFactory } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { StateStore } from '../src/state.js';
import { CrashJournal } from '../src/crash-journal.js';
import { apiFailureMessage, planApiRetry, MAX_SAVED_TASKS } from '../src/api-pause.js';
import type { Message } from '../src/safety.js';
import type { Buttons } from '../src/ui.js';

const message = (text: string, id?: number): Message => ({ from: { id: 123 }, chat: { id: 123, type: 'private' }, text, message_id: id });

/** A messenger that tells lasting messages (send) apart from temporary notices and panels, which Telegram deletes later. */
async function setup(runner: Runner, dataDir?: string) {
  dataDir ??= await mkdtemp(path.join(tmpdir(), 'tg-agent-resilience-'));
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only', DATA_DIR: dataDir });
  const store = await StateStore.open(path.join(dataDir, 'bot', 'state.json'));
  const lasting: string[] = [], notices: string[] = [], panels: { text: string; buttons: Buttons; scope?: string }[] = [], dismissed: string[] = [];
  const sender = {
    async send(_chat: number, text: string) { lasting.push(text); },
    async notice(_chat: number, text: string) { notices.push(text); },
    async panel(_chat: number, text: string, buttons: Buttons, _edit?: number, scope?: string) { panels.push({ text, buttons, scope }); },
    async dismiss(_chat: number, scope?: string) { dismissed.push(scope ?? '*'); },
    async temporary() { return 7; }, async edit() {}, async remove() {}, async typing() {},
    async sendFile() {}, async download() { return Buffer.from(''); },
  };
  const bot = new Controller(config, store, sender, runner);
  return { bot, store, lasting, notices, panels, dismissed, config, dataDir };
}
const keyOf = (bot: Controller) => (bot as unknown as { keys: { list(): { id: string; nextCheckAt: string }[]; success(id: string, source: 'check'): Promise<void> } }).keys;

test('W48-09 incident: a credit outage gives one lasting message, keeps every owner message and runs them in order when credits are back', async () => {
  let broke = true; const prompts: string[] = [];
  const { bot, store, lasting, notices, dismissed } = await setup({ async run(r, emit) {
    prompts.push(r.prompt); await emit({ type: 'session', id: 'chat-' + prompts.length });
    if (broke) throw new AgentApiError('billing_error', 'Claude API billing or credits blocked this request.');
    return { text: 'Answer ' + prompts.length, session: 'chat-' + prompts.length, cumulativeCost: 0 };
  } });
  await bot.handle(message('first job', 1)); await bot.idle();
  const failure = lasting.find(t => /Claude credits ran out \(billing error\)/.test(t));
  assert.ok(failure, 'the reason arrives as a lasting message, not a temporary notice or panel');
  assert.match(failure, /queue is paused; your message is saved and runs automatically when credits are back/);
  assert.ok(!notices.some(t => /billing/.test(t)), 'no auto-deleted copy of the failure');
  for (let i = 2; i <= 7; i++) { await bot.handle(message('job ' + i, i)); await bot.idle(); }
  assert.ok(dismissed.includes('controls'), 'new messages still dismiss old control panels');
  assert.ok(lasting.includes(failure), 'the failure message is never removed by later messages');
  assert.equal(prompts.length, 1, 'no further failing runs while paused');
  assert.equal(lasting.filter(t => /^Saved\. Claude credits ran out/.test(t)).length, 1, 'one lasting “saved” reply per pause');
  assert.equal(notices.filter(t => /^Saved\./.test(t)).length, 5, 'later messages get short notices');
  assert.equal(store.data.tasks!.filter(t => t.status === 'queued').length, 7);
  broke = false;
  const keys = keyOf(bot); await keys.success(keys.list()[0].id, 'check'); await bot.idle();
  assert.equal(prompts.length, 8, 'the saved task re-runs exactly once, then the six newer messages');
  assert.match(prompts[1], /first job$/); assert.deepEqual(prompts.slice(2), ['job 2', 'job 3', 'job 4', 'job 5', 'job 6', 'job 7']);
  assert.ok(lasting.some(t => /^Claude API works again\. Running your saved task now: “first job” · then 6 more queued message/.test(t)));
  assert.ok(store.data.tasks!.every(t => t.status === 'completed'));
});

test('W48-09: every recoverable API failure kind has a plain, lasting reason and next step', async () => {
  for (const [kind, reason, next] of [
    ['billing_error', /credits ran out/, /when credits are back/], ['authentication_failed', /key was rejected/, /when a Claude key works again/],
    ['credentials_exhausted', /No Claude API key is working/, /when a Claude key works again/], ['rate_limit', /rate limit/, /retry it automatically in about 30 seconds \(retry 1 of 3\)/],
    ['overloaded', /overloaded/, /retry 1 of 3/], ['server_error', /server error/, /retry 1 of 3/], ['network_error', /could not be reached/, /retry 1 of 3/],
  ] as const) {
    const { bot, lasting, store } = await setup({ async run(_r, emit) { await emit({ type: 'session', id: 's' }); throw new AgentApiError(kind, 'x'); } });
    await bot.handle(message('do it')); await bot.idle();
    const text = lasting.find(t => reason.test(t)); assert.ok(text, kind); assert.match(text, next); assert.match(text, /\/stop cancels it/);
    assert.equal(store.data.queuePaused, true, kind); assert.equal(store.data.tasks![0].status, 'queued', kind);
  }
  assert.match(apiFailureMessage('billing_error', planApiRetry('billing_error', 1), { attempts: 1, scheduled: true }), /this scheduled task is saved/);
});

test('W48-09: /stop and Cancel remove saved tasks from the retry list, so they never run', async () => {
  let runs = 0;
  const { bot, store, lasting } = await setup({ async run(_r, emit) { runs++; await emit({ type: 'session', id: 's' + runs }); if (runs === 1) throw new AgentApiError('billing_error', 'x'); return { text: 'ok', session: 's' + runs, cumulativeCost: 0 }; } });
  await bot.handle(message('first')); await bot.idle();
  await bot.handle(message('/stop')); await bot.idle();
  assert.equal(store.data.tasks![0].status, 'cancelled'); assert.ok(lasting.some(t => /Cancelled 1 saved task/.test(t)));
  await bot.handle(message('second')); await bot.idle();
  const second = store.data.tasks!.at(-1)!; assert.equal(second.status, 'queued');
  await bot.handle(message('/taskcancel ' + second.id)); await bot.idle();
  const keys = keyOf(bot); await keys.success(keys.list()[0].id, 'check'); await bot.idle();
  assert.equal(runs, 1, 'neither cancelled task ran');
});

test('W48-09: saved tasks survive a restart and run once after recovery; old ones expire with a note and the list is capped', async () => {
  let runs = 0; const failing: Runner = { async run(_r, emit) { runs++; await emit({ type: 'session', id: 'r' + runs }); throw new AgentApiError('billing_error', 'x'); } };
  const first = await setup(failing);
  await first.bot.handle(message('keep me')); await first.bot.idle();
  await first.bot.stop();
  const prompts: string[] = [];
  const working: Runner = { async run(r: AgentRequest, emit) { prompts.push(r.prompt); await emit({ type: 'session', id: 'w' + prompts.length }); return { text: 'ok', session: 'w' + prompts.length, cumulativeCost: 0 }; } };
  const second = await setup(working, first.dataDir);
  assert.equal(second.store.data.queuePaused, true); assert.equal(second.store.data.tasks![0].status, 'queued'); assert.ok(second.store.data.tasks![0].apiRetry);
  // Expired and over-cap saved tasks are dropped (failed, Retry in /queue) with one lasting note.
  const now = Date.now();
  for (let i = 0; i < MAX_SAVED_TASKS + 1; i++) await second.bot.automation.enqueue({ kind: 'agent', project: 'default', chatKey: 'c', prompt: 'extra ' + i, apiRetry: { kind: 'billing_error', attempts: 1, savedAt: new Date(now - 1000 + i).toISOString() } });
  second.store.data.tasks![0].apiRetry!.savedAt = new Date(now - 25 * 60 * 60_000).toISOString();
  const keys = keyOf(second.bot); await keys.success(keys.list()[0].id, 'check'); await second.bot.idle();
  assert.equal(second.store.data.tasks![0].status, 'failed', 'older than 24 h');
  assert.equal(second.store.data.tasks![1].status, 'failed', 'the oldest beyond the cap');
  assert.equal(prompts.length, MAX_SAVED_TASKS); assert.ok(prompts.every(p => /extra (?:[1-9]|10)$/.test(p)));
  assert.ok(second.lasting.some(t => /2 older saved task\(s\) were not re-run/.test(t)));
});

test('W48-09: a pause brings every key check forward to at most 10 minutes, and /health shows the pause and the last crash line', async () => {
  const { bot, panels, dataDir } = await setup({ async run(_r, emit) { await emit({ type: 'session', id: 's' }); throw new AgentApiError('billing_error', 'x'); } });
  const keys = keyOf(bot); await keys.success(keys.list()[0].id, 'check');
  await bot.handle(message('go')); await bot.idle();
  assert.ok(keys.list().every(k => Date.parse(k.nextCheckAt) - Date.now() <= 10 * 60_000 + 2000));
  const journal = new CrashJournal(path.join(dataDir, 'bot', 'crash.log')); journal.record('uncaughtException', new Error('disk vanished'));
  bot.crashJournal = journal;
  await bot.handle(message('/health'));
  assert.match(panels.at(-1)!.text, /paused \(Claude API: billing error; 1 saved task\(s\) re-run automatically\)/);
  assert.match(panels.at(-1)!.text, /Last crash: \S+ uncaughtException Error: disk vanished/);
});

test('W48-09: after an abnormal end the owner gets one lasting notice with time and reason; a clean start says nothing', async () => {
  const quiet = await setup({ async run() { throw new Error('unused'); } });
  await quiet.bot.restartNotice({ abnormal: false }); assert.equal(quiet.lasting.length, 0);
  await quiet.bot.restartNotice({ abnormal: true, at: '2026-11-27T16:40:00.000Z', startedAt: '2026-11-27T10:00:00.000Z', reason: 'uncaughtException: TypeError: boom @ src/controller.ts:1:2' });
  assert.equal(quiet.lasting.length, 1);
  assert.match(quiet.lasting[0], /stopped unexpectedly.*at 27\/11\/2026, 22:10:00 IST; reason: uncaughtException: TypeError: boom/);
});

const init = { type: 'system', subtype: 'init', model: 'claude-opus-5-5', permissionMode: 'auto', effort: 'high', session_id: 's1', uuid: 'u1', apiKeySource: 'env', claude_code_version: '2.1.314', cwd: '/work', tools: [], mcp_servers: [], slash_commands: [], output_style: 'default', skills: [], plugins: [] };
const base = { type: 'result', duration_ms: 1, duration_api_ms: 1, num_turns: 1, stop_reason: null, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [], uuid: 'u2', session_id: 's1' };
const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only' });
const frames = (messages: unknown[], fail?: Error): QueryFactory => () => ({ async *[Symbol.asyncIterator]() { for (const m of messages) yield m as SDKMessage; if (fail) throw fail; }, close() {} });

test('W48-09: SDK error results and stream failures that carry an API error are API failures, not SDK errors', async () => {
  const run = (factory: QueryFactory) => new ClaudeRunner(config, factory).run({ prompt: 'x', cwd: '/work' }, () => {}, new AbortController());
  await assert.rejects(run(frames([init, { ...base, subtype: 'success', is_error: true, result: 'Credit balance is too low' }])), (e: unknown) => e instanceof AgentApiError && e.kind === 'billing_error' && !/too low/.test(e.message));
  await assert.rejects(run(frames([init, { ...base, subtype: 'error_during_execution', is_error: true, errors: ['API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}'] }])), (e: unknown) => e instanceof AgentApiError && e.kind === 'overloaded');
  await assert.rejects(run(frames([init], new Error('API Error: Connection error. fetch failed'))), (e: unknown) => e instanceof AgentApiError && e.kind === 'network_error');
  await assert.rejects(run(frames([init, { ...base, subtype: 'error_during_execution', is_error: true, errors: ['secret-value'] }])), (e: unknown) => !(e instanceof AgentApiError) && /error_during_execution/.test((e as Error).message));
});

test('Claude-only: a saved task from an old external model re-runs on Claude after recovery, never on that model or its provider-* chat', async () => {
  let broke = true; const calls: AgentRequest[] = [];
  const { bot, store, lasting, panels } = await setup({ async run(r, emit) {
    calls.push(r); await emit({ type: 'session', id: 'claude-chat-' + calls.length });
    if (broke) throw new AgentApiError('billing_error', 'Out of credits');
    return { text: 'Done', session: 'claude-chat-' + calls.length, cumulativeCost: 0 };
  } });
  // State written by the multi-provider version: an external model choice and a provider-* chat.
  store.data.settings = { model: 'MiniMax-M3.1-Flash', effort: 'xhigh', fast: true };
  store.data.conversations!.push({ id: 'provider-old', project: 'default', updatedAt: new Date().toISOString() });
  store.data.sessions.default = 'provider-old';
  await bot.handle(message('old chat job', 1)); await bot.idle();
  assert.equal(calls[0].settings!.model, 'claude-opus-5-5'); assert.equal(calls[0].settings!.effort, 'xhigh');
  assert.equal(calls[0].session, undefined, 'a provider-* chat with no Claude version starts fresh');
  assert.ok(lasting.some(t => /Claude credits ran out \(billing error\)/.test(t)), 'the Claude failure is reported, with no fallback');
  assert.ok(![...lasting, ...panels.map(p => p.text)].some(t => /MiniMax|Gemini|Grok|GPT|OpenRouter|DeepSeek/i.test(t)));
  assert.equal(store.data.tasks![0].settings!.model, 'claude-opus-5-5', 'new tasks store the Claude model');
  // A task saved before the update still names the external model; its re-run uses Claude.
  store.data.tasks![0].settings = { model: 'grok-4.7', effort: 'high', fast: false };
  broke = false;
  const keys = keyOf(bot); await keys.success(keys.list()[0].id, 'check'); await bot.idle();
  assert.equal(calls.length, 2); assert.equal(calls[1].settings!.model, 'claude-opus-5-5'); assert.equal(calls[1].settings!.effort, 'high');
  assert.equal(store.data.tasks![0].status, 'completed');
});
