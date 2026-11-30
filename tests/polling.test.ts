import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { poll } from '../src/polling.js';
import { StateStore } from '../src/state.js';
import { TelegramError } from '../src/telegram.js';

test('polling persists offset before work and ignores already processed updates', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-agent-poll-'));
  const store = await StateStore.open(path.join(dir, 'state.json'));
  store.data.offset = 10; await store.save();
  const abort = new AbortController();
  let handled = 0;
  const client = { async call<T>(_method: string, payload: Record<string, unknown>): Promise<T> {
    assert.equal(payload.offset, 10);
    return [{ update_id: 9, message: { chat: { id: 123, type: 'private' } } },
      { update_id: 10, message: { chat: { id: 123, type: 'private' }, text: 'work' } }] as T;
  } };
  await poll(client, store, async () => {
    handled++;
    const persisted = JSON.parse(await readFile(store.file, 'utf8'));
    assert.equal(persisted.offset, 11);
    abort.abort();
  }, abort.signal);
  assert.equal(handled, 1);
});

test('brief outages keep a safe durable history without sending a recovery notice', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tg-outage-')); const store = await StateStore.open(path.join(root, 'state.json'));
  let now = Date.parse('2026-11-12T00:00:00Z'), attempts = 0, notices = 0;
  const abort = new AbortController(); const waits: number[] = [];
  const client = { async call<T>(): Promise<T> { if (++attempts <= 3) throw new TelegramError(0, 0, false, 'ECONNRESET'); return [{ update_id: 1, message: { text: 'hello' } }] as T; } };
  await poll(client, store, async () => { abort.abort(); }, abort.signal, undefined, async () => { notices++; }, {
    now: () => now, wait: async ms => { waits.push(ms); now += ms; }
  });
  assert.equal(notices, 0); assert.deepEqual(waits, [1000, 2000, 4000]);
  const reopened = await StateStore.open(store.file); const outage = reopened.data.health!.telegramOutages![0];
  assert.equal(outage.durationMs, 7000); assert.equal(outage.failures, 3); assert.equal(outage.reason, 'ECONNRESET');
  assert.equal(reopened.data.health!.telegramOutage, undefined);
});

test('recovery notification failures never discard fetched owner updates', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tg-recover-dispatch-')); const store = await StateStore.open(path.join(root, 'state.json'));
  let now = Date.parse('2026-11-12T00:00:00Z'), attempts = 0, notices = 0, handled = 0;
  const abort = new AbortController();
  const client = { async call<T>(): Promise<T> {
    if (++attempts === 1) throw new TelegramError(502);
    if (attempts > 2) { abort.abort(); return [] as T; }
    return [{ update_id: 3, message: { text: 'real owner instruction' } }] as T;
  } };
  await poll(client, store, async () => { handled++; abort.abort(); }, abort.signal, undefined, async (failures, outage) => {
    notices++; assert.equal(failures, 1); assert.equal(outage.durationMs, 61_000); throw new Error('notification delivery failed');
  }, { now: () => now, wait: async () => { now += 61_000; } });
  assert.equal(handled, 1); assert.equal(notices, 1); assert.equal(attempts, 2); assert.equal(store.data.offset, 4);
});

test('polling dispatches callbacks only after durably recording the update offset', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-agent-callback-'));
  const store = await StateStore.open(path.join(dir, 'state.json'));
  const abort = new AbortController();
  const client = { async call<T>(_method: string, payload: Record<string, unknown>): Promise<T> {
    assert.ok((payload.allowed_updates as string[]).includes('callback_query'));
    return [{ update_id: 1, callback_query: { id: 'cb', from: { id: 123 }, data: 'menu' } }] as T;
  } };
  await poll(client, store, async () => assert.fail('Not a message'), abort.signal, async callback => {
    assert.equal(callback.id, 'cb');
    assert.equal(JSON.parse(await readFile(store.file, 'utf8')).offset, 2);
    abort.abort();
  });
});

test('M1: a handler that throws does not stop polling; only 401/403 from a handler end it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-agent-poll-throw-'));
  const store = await StateStore.open(path.join(dir, 'state.json'));
  const abort = new AbortController(); let calls = 0; const seen: string[] = [];
  const client = { async call<T>(): Promise<T> {
    calls++; if (calls > 1) abort.abort();
    return calls === 1 ? [{ update_id: 1, message: { chat: { id: 123, type: 'private' }, text: 'boom' } }, { update_id: 2, callback_query: { id: 'c', data: 'boom' } }, { update_id: 3, message: { chat: { id: 123, type: 'private' }, text: 'next' } }] as T : [] as T;
  } };
  await poll(client, store, async m => { seen.push(m.text!); if (m.text === 'boom') throw new Error('corrupt chat archive'); }, abort.signal, async () => { seen.push('callback'); throw new Error('bad'); });
  assert.deepEqual(seen, ['boom', 'callback', 'next']); assert.equal(store.data.offset, 4);
  const stop = new AbortController();
  const fatal = { async call<T>(): Promise<T> { return [{ update_id: 4, message: { chat: { id: 123, type: 'private' }, text: 'x' } }] as T; } };
  await assert.rejects(poll(fatal, store, async () => { throw new TelegramError(403); }, stop.signal), (e: unknown) => e instanceof TelegramError && e.code === 403);
});

test('R2-1: a 409 from getUpdates (another poller) backs off 30 s, 60 s … with one owner alert instead of exiting; 401 stays fatal', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tg-conflict-')); const store = await StateStore.open(path.join(root, 'state.json'));
  let now = Date.parse('2026-11-30T00:00:00Z'), attempts = 0, alerts = 0, handled = 0; const waits: number[] = []; const abort = new AbortController();
  const warnings: string[] = []; const original = console.warn; console.warn = (m: string) => { warnings.push(m); };
  try {
    const client = { async call<T>(): Promise<T> {
      attempts++;
      if (attempts <= 6) throw new TelegramError(409);
      if (attempts === 7) return [{ update_id: 1, message: { text: 'after the other poller stopped' } }] as T;
      if (attempts <= 9) throw new TelegramError(409); // a new streak soon after: no second alert
      return [{ update_id: 2, message: { text: 'again' } }] as T;
    } };
    await poll(client, store, async () => { if (++handled === 2) abort.abort(); }, abort.signal, undefined, undefined,
      { now: () => now, wait: async ms => { waits.push(ms); now += ms; }, onConflict: async () => { alerts++; } });
  } finally { console.warn = original; }
  assert.deepEqual(waits, [30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 30_000, 60_000]);
  assert.equal(alerts, 1); assert.equal(handled, 2); assert.equal(store.data.offset, 3);
  assert.ok(warnings.some(w => /another process is polling this bot/.test(w)));
  // A failing alert never stops polling.
  const quiet = await StateStore.open(path.join(root, 'quiet.json')); const stop = new AbortController(); let tries = 0;
  await poll({ async call<T>(): Promise<T> { if (++tries === 1) throw new TelegramError(409); stop.abort(); return [] as T; } }, quiet, async () => {}, stop.signal, undefined, undefined,
    { wait: async () => {}, onConflict: async () => { throw new Error('send failed'); } });
  assert.equal(tries, 2);
  // 401 (revoked token) is still fatal.
  await assert.rejects(poll({ async call<T>(): Promise<T> { throw new TelegramError(401); } }, quiet, async () => {}, new AbortController().signal, undefined, undefined, { wait: async () => {} }), (e: unknown) => e instanceof TelegramError && e.code === 401);
});

test('R2-1: a 409 raised while handling one update is logged and polling continues', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-agent-poll-409-')); const store = await StateStore.open(path.join(dir, 'state.json'));
  const abort = new AbortController(); let calls = 0; const seen: string[] = [];
  const original = console.warn; console.warn = () => {};
  try {
    const client = { async call<T>(): Promise<T> { if (++calls > 1) abort.abort(); return (calls === 1 ? [{ update_id: 1, message: { text: 'a' } }, { update_id: 2, message: { text: 'b' } }] : []) as T; } };
    await poll(client, store, async m => { seen.push(m.text!); if (m.text === 'a') throw new TelegramError(409); }, abort.signal);
  } finally { console.warn = original; }
  assert.deepEqual(seen, ['a', 'b']); assert.equal(store.data.offset, 3);
});

test('B6: polling honours retry_after on 429 and keeps going when saves fail', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tg-retry-')); const store = await StateStore.open(path.join(root, 'state.json'));
  let attempts = 0, handled = 0, saveCalls = 0; const waits: number[] = []; const abort = new AbortController();
  store.save = async () => { saveCalls++; throw new Error('ENOSPC'); };
  const errors: string[] = []; const original = console.error; console.error = (m: string) => { errors.push(m); };
  try {
    const client = { async call<T>(): Promise<T> { if (++attempts === 1) throw new TelegramError(429, 17); return [{ update_id: attempts, message: { text: 'hi' } }] as T; } };
    await poll(client, store, async () => { if (++handled === 2) abort.abort(); }, abort.signal, undefined, undefined, { wait: async ms => { waits.push(ms); } });
  } finally { console.error = original; }
  assert.deepEqual(waits, [17_000]); assert.equal(handled, 2); assert.ok(saveCalls >= 3); assert.equal(errors.length, 1);
});
