import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrashJournal, CRASH_LOG_MAX_LINES } from '../src/crash-journal.js';

async function journal(secrets: string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-agent-crash-'));
  return new CrashJournal(path.join(dir, 'bot', 'crash.log'), secrets);
}

test('a crash line holds ISO time, kind, error and top frame, redacted and on one line', async () => {
  const secret = 'sk-ant-api03-' + 'S'.repeat(40);
  const j = await journal(['my-private-telegram-token']);
  const error = new TypeError(`boom with ${secret} and my-private-telegram-token\nsecond line`);
  error.stack = `TypeError: boom\n    at Controller.execute (/opt/render/project/src/src/controller.ts:1203:45)\n    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)`;
  j.record('uncaughtException', error, new Date('2026-11-27T16:40:00.000Z'));
  const [line] = j.lines();
  assert.equal(line, '2026-11-27T16:40:00.000Z uncaughtException TypeError: boom with [REDACTED] and [REDACTED] second line @ src/controller.ts:1203:45');
  assert.ok(!(await readFile(j.file, 'utf8')).includes('sk-ant'));
  j.record('unhandledRejection', 'plain string reason', new Date('2026-11-27T16:41:00.000Z'));
  assert.equal(j.lastCrash(), '2026-11-27T16:41:00.000Z unhandledRejection string: plain string reason');
});

test('the journal keeps only the newest 200 lines', async () => {
  const j = await journal();
  for (let i = 0; i < CRASH_LOG_MAX_LINES + 25; i++) j.record('unhandledRejection', new Error('e' + i));
  const lines = j.lines();
  assert.equal(lines.length, CRASH_LOG_MAX_LINES); assert.match(lines.at(-1)!, /e224/); assert.match(lines[0], /e25\b/);
});

test('previousRun: a clean SIGTERM shutdown is normal; a crash, a fatal exit or a silent kill is abnormal with its reason', async () => {
  const j = await journal();
  assert.deepEqual(j.previousRun(), { abnormal: false }, 'no journal yet: nothing to report');
  j.record('start'); j.record('clean_shutdown', 'SIGTERM');
  assert.equal(j.previousRun().abnormal, false);
  j.record('start'); j.record('unhandledRejection', new Error('kept running')); j.record('clean_shutdown', 'SIGTERM');
  assert.equal(j.previousRun().abnormal, false, 'a later clean shutdown wins over a logged rejection');
  assert.match(j.lastCrash()!, /kept running/, 'lifecycle markers are not crash lines');
  j.record('start'); j.record('clean_shutdown', 'SIGTERM'); j.record('unhandledRejection', new Error('late during shutdown'));
  assert.equal(j.previousRun().abnormal, false, 'an async error while shutting down is not a crash');
  j.record('start'); j.record('clean_shutdown', 'SIGTERM'); j.record('forced_exit', 'shutdown took longer than 25 s');
  assert.match(j.previousRun().reason!, /^forced_exit/, 'a hung shutdown is reported');
  j.record('start', undefined, new Date('2026-11-27T16:00:00.000Z')); j.record('uncaughtException', new RangeError('bad index'), new Date('2026-11-27T16:40:00.000Z')); j.record('exit', 'code 1');
  const crashed = j.previousRun();
  assert.equal(crashed.abnormal, true); assert.match(crashed.reason!, /^exit|^uncaughtException/);
  assert.equal(crashed.startedAt, '2026-11-27T16:00:00.000Z');
  j.record('start', undefined, new Date('2026-11-27T17:00:00.000Z'));
  const killed = j.previousRun();
  assert.equal(killed.abnormal, true); assert.equal(killed.at, undefined); assert.equal(killed.startedAt, '2026-11-27T17:00:00.000Z');
  assert.match(killed.reason!, /no fatal error was recorded/); assert.doesNotMatch(killed.reason!, /last logged/);
  j.record('unhandledRejection', new Error('logged before the kill'));
  assert.match(j.previousRun().reason!, /no fatal error was recorded.*last logged error: unhandledRejection: Error: logged before the kill/);
});

test('the uncaught exception is preferred over a later plain exit line when both exist', async () => {
  const j = await journal();
  j.record('start'); j.record('unhandledRejection', new Error('first')); j.record('uncaughtException', new Error('fatal one'));
  assert.match(j.previousRun().reason!, /^uncaughtException: Error: fatal one/);
});
