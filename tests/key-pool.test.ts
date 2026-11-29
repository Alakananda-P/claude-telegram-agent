import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { KeyPool, messageProbe, type KeyProbe } from '../src/key-pool.js';
import { StateStore } from '../src/state.js';
import { loadConfig } from '../src/config.js';
import { ResilientRunner } from '../src/recovery.js';
import { AgentApiError } from '../src/agent.js';
import { UsageLedger } from '../src/usage.js';

async function setup(probe: KeyProbe = async () => ({ ok: true })) {
  const dir = await mkdtemp(path.join(tmpdir(), 'key-pool-'));
  const store = await StateStore.open(path.join(dir, 'state.json'));
  const keys = ['sk-ant-one', 'sk-ant-two', 'sk-ant-three', 'sk-ant-four', 'sk-ant-five'];
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: keys[0], ANTHROPIC_BACKUP_KEYS: JSON.stringify(keys.slice(1)), DATA_DIR: dir });
  let now = Date.parse('2026-11-01T00:00:00Z');
  const pool = new KeyPool(config, store, probe, () => now);
  await pool.initialize();
  return { pool, config, store, keys, advance: (ms: number) => { now += ms; } };
}

test('five-key routing is immediate, sticky and persists every failure and recovery', async () => {
  const { pool, config, store, keys } = await setup(); const calls: string[] = [];
  const runner = new ResilientRunner(config, store, c => ({ async run() {
    calls.push(c.apiKey);
    if (c.apiKey !== keys[4]) throw new AgentApiError('billing_error', 'Insufficient credit with secret details');
    return { session: 'chat', text: 'OK', cumulativeCost: 0 };
  } }), 0, pool);
  await runner.run({ prompt: 'Hi', cwd: '.' }, () => {}, new AbortController());
  await runner.run({ prompt: 'Again', cwd: '.' }, () => {}, new AbortController());
  assert.deepEqual(calls, [...keys, keys[4]]);
  const reopened = await StateStore.open(store.file);
  assert.equal(Object.values(reopened.data.keyRecords!).filter(r => r.status === 'no_credit').length, 4);
  assert.equal(reopened.data.keyRecords![pool.list()[4].id].successes, 2);
  const raw = await readFile(store.file, 'utf8');
  for (const key of keys) assert.ok(!raw.includes(key));
  assert.ok(!raw.includes('secret details'));
});

test('failed keys recheck after 10 minutes, recover without changing active key, and keep history', async () => {
  let probes = 0;
  const { pool, store, advance } = await setup(async () => { probes++; return { ok: true }; });
  for (const r of pool.list()) await pool.success(r.id);
  const [first, second] = pool.list(); store.data.activeKeyId = second.id;
  await pool.failure(first.id, 'billing_error');
  await pool.checkDue(); assert.equal(probes, 0);
  advance(9 * 60_000); await pool.checkDue(); assert.equal(probes, 0);
  advance(60_000); await pool.checkDue(); assert.equal(probes, 1);
  assert.equal(pool.list()[0].status, 'healthy'); assert.equal(store.data.activeKeyId, second.id);
  assert.ok(!store.data.disabledKeyIds!.includes(first.id));
  assert.ok(pool.list()[0].history.some(h => h.event === 'recovered'));
  await pool.checkDue(); assert.equal(probes, 1);
});

test('account holds cannot rotate on a later task; successful recheck clears them; B2: a rate limit only cools that key', async () => {
  let probes = 0;
  const { pool, advance } = await setup(async () => { probes++; return { ok: true }; }); const first = pool.list()[0], second = pool.list()[1];
  await pool.begin(first.id); await pool.failure(first.id, 'account_on_hold');
  assert.throws(() => pool.available(), /account_on_hold/);
  advance(30 * 60_000); await pool.checkDue();
  assert.equal(pool.available()[0].id, first.id);
  const cooldown = () => Date.parse(pool.list()[0].nextCheckAt) - Date.parse(pool.list()[0].lastFailureAt!);
  await pool.failure(first.id, 'rate_limit', 'task', 90_000);
  assert.equal(pool.available()[0].id, second.id, 'another healthy key is used instead of throwing');
  assert.equal(pool.list()[0].status, 'cooldown'); assert.equal(cooldown(), 90_000);
  advance(90_000); assert.equal(pool.available()[0].id, first.id, 'the preferred key returns after its retry-after');
  await pool.failure(first.id, 'rate_limit'); assert.equal(cooldown(), 60_000, 'unknown retry-after rests 60 s');
  await pool.failure(first.id, 'rate_limit', 'check', 3_600_000); assert.equal(cooldown(), 5 * 60_000, 'retry-after is capped at 5 min');
  advance(61_000); const before = probes; await pool.requestChecks(); await pool.checkDue();
  assert.ok(probes > before, '/health recheck includes rate-limited keys'); assert.equal(pool.list()[0].status, 'healthy');
});

test('healthy checks are six-hourly, serialized and do not run during a user task', async () => {
  let probes = 0;
  const { pool, advance, store } = await setup(async () => { probes++; return { ok: true }; });
  await Promise.all([pool.checkDue(), pool.checkDue()]); assert.equal(probes, 5);
  await pool.checkDue(); assert.equal(probes, 5);
  advance(6 * 60 * 60_000);
  store.data.active = { id: 'active', project: 'default', startedAt: new Date().toISOString() };
  await pool.checkDue(); assert.equal(probes, 5);
  store.data.active = null; await pool.checkDue(); assert.equal(probes, 10);
});

test('all five busy keys get one attempt each plus one retry on the last, with no retry loop or model changes', async () => {
  const { pool, config, store } = await setup(); let calls = 0;
  const runner = new ResilientRunner(config, store, c => ({ async run() { calls++; assert.equal(c.model, config.model); throw new AgentApiError('server_error', 'Unavailable'); } }), 1, pool);
  await assert.rejects(runner.run({ prompt: 'Hi', cwd: '.' }, () => {}, new AbortController()), (e: unknown) => e instanceof AgentApiError && e.kind === 'server_error' && /busy/.test(e.message));
  assert.equal(calls, 6); assert.ok(pool.list().every(r => r.status === 'cooldown'));
  // M2: while every key cools down, only one key is tried (with its one retry), never all five again.
  await assert.rejects(runner.run({ prompt: 'Hi', cwd: '.' }, () => {}, new AbortController()), /busy/);
  assert.equal(calls, 8);
});

test('owner refresh never blindly marks failed keys healthy and cannot hammer the API', async () => {
  let probes = 0; const { pool } = await setup(async () => { probes++; return { ok: false, kind: 'billing_error' }; });
  await pool.checkDue(); assert.equal(probes, 5);
  await pool.requestChecks(); await pool.checkDue(); assert.equal(probes, 5);
  assert.ok(pool.list().every(r => r.status === 'no_credit'));
});

test('a probe finishing after a task begins cannot overwrite its failure state', async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const { pool, store } = await setup(async () => { await wait; return { ok: true }; });
  const checking = pool.checkDue();
  store.data.active = { id: 'job', project: 'default', startedAt: new Date().toISOString() };
  await pool.begin(pool.list()[0].id); await pool.failure(pool.list()[0].id, 'billing_error');
  release(); await checking;
  assert.equal(pool.list()[0].status, 'no_credit');
});

test('provider checks classify authentication, billing, restrictions and non-JSON outages safely', async () => {
  for (const [status, error, kind] of [[401, 'bad secret', 'authentication_failed'], [400, 'Your credit balance is too low', 'billing_error'], [403, 'Account on hold', 'account_on_hold'], [529, 'Overload', 'overloaded']] as const) {
    const probe = messageProbe(undefined, (async () => new Response(JSON.stringify({ error: { message: error } }), { status })) as typeof fetch);
    assert.deepEqual(await probe('private', new AbortController().signal), { ok: false, kind });
  }
  const limited = messageProbe(undefined, (async () => new Response(JSON.stringify({ error: { message: 'Limit' } }), { status: 429, headers: { 'retry-after': '30' } })) as typeof fetch);
  assert.deepEqual(await limited('private', new AbortController().signal), { ok: false, kind: 'rate_limit', retryAfterMs: 30_000 });
  const probe = messageProbe(undefined, (async () => new Response('bad gateway', { status: 502 })) as typeof fetch);
  assert.equal((await probe('private', new AbortController().signal)).kind, 'server_error');
});

test('successful health checks add durable tokens and cost once without partial accounting', async () => {
  const { store } = await setup(); const ledger = await UsageLedger.open(path.join(path.dirname(store.file), 'usage.jsonl'));
  let id = 0;
  const probe = messageProbe(ledger, (async (_url: unknown, init: RequestInit) => {
    const payload = JSON.parse(init.body as string); assert.equal(payload.max_tokens, 1); assert.equal(payload.messages[0].content, 'Reply OK.');
    return new Response(JSON.stringify({ id: 'probe-' + ++id, model: 'claude-sonnet-5-5', usage: { input_tokens: 14, output_tokens: 1 } }));
  }) as typeof fetch);
  await probe('private', new AbortController().signal); await probe('private', new AbortController().signal);
  const reopened = await UsageLedger.open(ledger.file);
  assert.equal(reopened.totals().models['claude-sonnet-5-5'].inputTokens, 28);
  assert.ok(reopened.totals().costUSD > 0); assert.equal(reopened.totals().partial, false);
});

test('key history survives re-open, has usable pages, and never exposes key values', async () => {
  const { pool, config, store, keys } = await setup(); const id = pool.list()[0].id;
  for (let i = 0; i < 5; i++) { await pool.failure(id, 'billing_error'); await pool.success(id); }
  const reopened = new KeyPool(config, await StateStore.open(store.file));
  const view = reopened.panel(id, 0); assert.match(view.text, /History 1\/2/);
  assert.ok(view.buttons.flat().some(b => b.text === 'Older'));
  assert.match(reopened.panel(id, 1).text, /added/);
  for (const key of keys) assert.ok(!JSON.stringify(view).includes(key));
});

const HOUR = 60 * 60_000;

test('continuous authentication failures retire a key only after a fresh failure at 48 hours', async () => {
  const { pool, store, advance, keys } = await setup(); const id = pool.list()[0].id;
  await pool.begin(id); await pool.failure(id, 'authentication_failed');
  advance(48 * HOUR - 1); await pool.failure(id, 'authentication_failed');
  assert.equal(pool.list()[0].status, 'rejected');
  advance(1); await pool.failure(id, 'authentication_failed');
  assert.equal(pool.list().length, 4); assert.ok(!pool.available().some(c => c.id === id));
  assert.equal(store.data.keyRecords![id].status, 'retired');
  assert.equal(store.data.keyRecords![id].retiredAt, '2026-11-03T00:00:00.000Z');
  assert.notEqual(store.data.activeKeyId, id);
  assert.match(pool.panel('retired').text, /Key 1/); assert.match(pool.panel(id).text, /retired/);
  for (const key of keys) assert.ok(!JSON.stringify(pool.panel(id)).includes(key));
});

test('authentication success and different failures each restart the retirement clock', async () => {
  const { pool, advance } = await setup(); const id = pool.list()[0].id;
  await pool.failure(id, 'authentication_failed'); advance(47 * HOUR); await pool.success(id);
  await pool.failure(id, 'authentication_failed'); advance(2 * HOUR); await pool.failure(id, 'authentication_failed');
  assert.equal(pool.list()[0].status, 'rejected');
  advance(45 * HOUR); await pool.failure(id, 'network_error'); await pool.failure(id, 'authentication_failed');
  advance(2 * HOUR); await pool.failure(id, 'authentication_failed');
  assert.equal(pool.list()[0].status, 'rejected');
});

test('old last-success timestamps never retire a recovered key; a fresh probe is required', async () => {
  const { pool, store, advance } = await setup(); const id = pool.list()[0].id;
  await pool.success(id); await pool.failure(id, 'authentication_failed'); advance(72 * HOUR);
  assert.equal(pool.list()[0].status, 'rejected');
  await pool.checkDue(); assert.equal(store.data.keyRecords![id].status, 'healthy');
  assert.equal(store.data.keyRecords![id].authFailureSince, undefined);
});

test('retired keys survive restart with history but never route, check or resurrect', async () => {
  let calls = 0;
  const { pool, store, config, advance } = await setup(async () => { calls++; return { ok: false, kind: 'authentication_failed' }; });
  for (const r of pool.list()) await pool.failure(r.id, 'authentication_failed');
  advance(48 * HOUR); await pool.checkDue();
  assert.equal(calls, 5); assert.equal(pool.list().length, 0); assert.deepEqual(pool.available(), []);
  assert.equal(pool.selectedConfig(), undefined);
  const id = Object.keys(store.data.keyRecords!)[0]; await pool.success(id);
  assert.equal(store.data.keyRecords![id].status, 'retired');
  const reopened = new KeyPool(config, await StateStore.open(store.file), async () => { calls++; return { ok: true }; });
  await reopened.initialize(); await reopened.requestChecks(); await reopened.checkDue();
  assert.equal(calls, 5); assert.equal(reopened.list().length, 0);
  assert.match(reopened.panel('retired').text, /5/); assert.match(reopened.panel(id).text, /retired/);
});

test('legacy authentication history migrates only the current consecutive failure streak', async () => {
  const { pool, config, store, advance } = await setup(); const [first, second] = pool.list();
  await pool.failure(first.id, 'authentication_failed'); await pool.failure(second.id, 'authentication_failed');
  advance(47 * HOUR); await pool.failure(second.id, 'billing_error'); await pool.failure(second.id, 'authentication_failed');
  for (const r of Object.values(store.data.keyRecords!)) delete r.authFailureSince;
  advance(HOUR);
  const migrated = new KeyPool(config, store, async () => ({ ok: false, kind: 'authentication_failed' }), () => Date.parse('2026-11-03T00:00:00Z'));
  await migrated.initialize(); await migrated.checkDue();
  assert.equal(store.data.keyRecords![first.id].status, 'retired');
  assert.equal(store.data.keyRecords![second.id].status, 'rejected');
});

test('a retired primary key cannot make a legacy session resume under a different credential', async () => {
  const { pool, store, config, advance } = await setup(); const primary = pool.list()[0].id;
  await pool.failure(primary, 'authentication_failed'); advance(48 * HOUR); await pool.failure(primary, 'authentication_failed');
  let resumed: string | undefined = 'not called';
  const runner = new ResilientRunner(config, store, () => ({ async run(request) { resumed = request.session; assert.match(request.prompt, /Verified old work/); return { session: 'replacement', text: 'OK', cumulativeCost: 0 }; } }), 0, pool);
  await runner.run({ session: 'legacy-unmapped', prompt: 'Continue', resumeContext: 'Verified old work', cwd: '.' }, () => {}, new AbortController());
  assert.equal(resumed, undefined);
});

test('dead keys that are no longer configured are removed at start; configured and active keys never are', async () => {
  const { config, store, keys } = await setup();
  const ids = Object.keys(store.data.keyRecords!);
  // Key 5 is retired and gone from the env; key 4 is gone but only out of credit; key 3 is retired but still configured.
  store.data.keyRecords![ids[4]].status = 'retired'; store.data.keyRecords![ids[4]].retiredAt = '2026-11-02T00:00:00.000Z';
  store.data.keyRecords![ids[3]].status = 'no_credit';
  store.data.keyRecords![ids[2]].status = 'retired';
  store.data.activeKeyId = ids[0];
  const fewer = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: keys[0], ANTHROPIC_BACKUP_KEYS: JSON.stringify(keys.slice(1, 3)), DATA_DIR: config.dataDir });
  const pool = new KeyPool(fewer, store, async () => ({ ok: true })); await pool.initialize();
  assert.equal(store.data.keyRecords![ids[4]], undefined, 'retired + unconfigured is removed');
  assert.ok(store.data.keyRecords![ids[3]], 'an unconfigured no-credit key waits for the owner');
  assert.ok(store.data.keyRecords![ids[2]], 'a configured key is never removed automatically');
  assert.ok(store.data.keyRecords![ids[0]]); assert.equal(store.data.activeKeyId, ids[0]);
  assert.deepEqual(store.data.removedKeys!.map(k => [k.label, k.reason]), [['Key 5', 'retired and no longer configured']]);
  assert.ok(!JSON.stringify(store.data).includes('sk-ant-five'), 'no key in state');
  // The owner's Remove button: retired or unconfigured keys only.
  const view = pool.panel('retired');
  assert.deepEqual(view.buttons.flat().filter(b => b.callback_data.startsWith('keyremove ')).map(b => b.callback_data).sort(), [`keyremove ${ids[2]}`, `keyremove ${ids[3]}`].sort());
  await pool.remove(ids[3]); assert.equal(store.data.keyRecords![ids[3]], undefined);
  await assert.rejects(pool.remove(ids[0]), /Only retired or unconfigured keys/);
  await assert.rejects(pool.remove(ids[1]), /Only retired or unconfigured keys/);
  assert.equal(store.data.removedKeys!.length, 2);
  assert.equal((await StateStore.open(store.file)).data.removedKeys!.length, 2);
});

test('the Remove button works from Telegram for the owner only', async () => {
  const { Controller } = await import('../src/controller.js');
  const { config, store } = await setup();
  const ids = Object.keys(store.data.keyRecords!); store.data.keyRecords![ids[1]].status = 'retired';
  const panels: string[] = [];
  const messenger = { async send(_c: number, t: string) { panels.push(t); }, async panel(_c: number, t: string) { panels.push(t); }, async temporary() { return 1; }, async edit() {}, async remove() {}, async typing() {}, async acknowledge() {} };
  const pool = new KeyPool(config, store, async () => ({ ok: true }));
  const bot = new Controller(config, store, messenger as never, { async run() { throw new Error('unused'); } }, undefined, undefined, pool);
  const tap = (from: number) => bot.callback({ id: 'k', from: { id: from }, message: { from: { id: 123 }, chat: { id: 123, type: 'private' }, text: '', message_id: 5 }, data: 'keyremove ' + ids[1] });
  await tap(999); assert.ok(store.data.keyRecords![ids[1]], 'not the owner');
  await tap(123); assert.equal(store.data.keyRecords![ids[1]], undefined); assert.match(panels.at(-1)!, /Key removed/);
});

test('W48-09: recheckSoon brings every key check forward while the queue waits, never later than planned', async () => {
  let probes = 0;
  const { pool, advance } = await setup(async () => { probes++; return { ok: true }; });
  for (const r of pool.list()) await pool.success(r.id);
  const wait = () => pool.list().map(r => Date.parse(r.nextCheckAt) - Date.parse(r.lastSuccessAt!));
  assert.ok(wait().every(ms => ms === 6 * 60 * 60_000), 'healthy keys normally wait 6 hours');
  await pool.recheckSoon(10 * 60_000);
  assert.ok(wait().every(ms => ms === 10 * 60_000));
  await pool.recheckSoon(60 * 60_000); assert.ok(wait().every(ms => ms === 10 * 60_000), 'never moved later');
  advance(10 * 60_000); await pool.checkDue(); assert.equal(probes, pool.list().length);
});
