import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { UsageLedger } from '../src/usage.js';

const usage = (cost: number, input = 100, output = 20) => ({ inputTokens: input, outputTokens: output,
  cacheReadInputTokens: 30, cacheCreationInputTokens: 40, costUSD: cost, webSearchRequests: 0 });
async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-usage-'));
  return { dir, ledger: await UsageLedger.open(path.join(dir, 'usage.jsonl')) };
}

test('cumulative sessions are replaced, models stay separate and restarts retain totals', async () => {
  const { dir, ledger } = await setup();
  await ledger.recordResult('s1', 'r1', { 'claude-sonnet-5-5': usage(1) }, 1);
  await ledger.recordResult('s1', 'r2', { 'claude-sonnet-5-5': usage(2, 200, 40), 'claude-opus-5-5': usage(4) }, 6);
  await ledger.recordResult('s1', 'r2', { 'claude-sonnet-5-5': usage(2, 200, 40), 'claude-opus-5-5': usage(4) }, 6);
  await ledger.recordResult('s2', 'r3', { 'claude-opus-5-5': usage(3) }, 3);
  const reopened = await UsageLedger.open(path.join(dir, 'usage.jsonl'));
  const totals = reopened.totals();
  assert.equal(totals.costUSD, 9);
  assert.equal(totals.models['claude-sonnet-5-5'].inputTokens, 200);
  assert.equal(totals.models['claude-opus-5-5'].costUSD, 7);
});

test('zero crash results cannot erase prior spend; streaming requests survive before a result', async () => {
  const { ledger } = await setup();
  await ledger.recordStep('s1', 'msg1', 'claude-opus-5-5', { input_tokens: 100, output_tokens: 25, speed: 'fast' }, true);
  await ledger.recordStep('s1', 'msg1', 'claude-opus-5-5', { input_tokens: 100, output_tokens: 25, speed: 'fast' }, true);
  assert.equal(ledger.totals().models['claude-opus-5-5'].outputTokens, 25);
  assert.ok(ledger.totals().costUSD > 0);
  await ledger.recordResult('s1', 'r1', { 'claude-opus-5-5': usage(1, 100, 25) }, 1);
  await ledger.recordResult('s1', 'r2', {}, 0);
  assert.equal(ledger.totals().costUSD, 1);
  assert.equal(ledger.totals().models['claude-opus-5-5'].outputTokens, 25);
});

test('history import reads accounting metadata, deduplicates, and never saves message contents', async () => {
  const { dir, ledger } = await setup();
  const history = path.join(dir, 'claude', 'projects', '-data-workspaces-default');
  await mkdir(history, { recursive: true });
  await writeFile(path.join(history, 'session-old.jsonl'), [
    { type: 'assistant', sessionId: 'session-old', message: { id: 'old-msg', model: 'claude-sonnet-5-5', usage: { input_tokens: 50, output_tokens: 1 }, content: [{ type: 'text', text: 'PRIVATE BILL CONTENT' }] } },
    { type: 'cost-state', sessionId: 'session-old', totalCostUSD: 0.5, modelUsage: { 'claude-sonnet-5-5': usage(0.5, 50, 30) } },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  await ledger.importHistory(path.join(dir, 'claude', 'projects'));
  await ledger.importHistory(path.join(dir, 'claude', 'projects'));
  assert.equal(ledger.totals().costUSD, 0.5);
  assert.equal(ledger.totals().models['claude-sonnet-5-5'].outputTokens, 30);
  assert.ok(!(await readFile(path.join(dir, 'usage.jsonl'), 'utf8')).includes('PRIVATE BILL CONTENT'));
});

test('streaming usage replaces placeholders and earlier deltas even after reopening', async () => {
  const { dir, ledger } = await setup();
  await ledger.recordStep('s1', 'msg1', 'claude-opus-5-5', { input_tokens: 100, output_tokens: 1, speed: 'fast' }, false);
  await ledger.recordStep('s1', 'msg1', 'claude-opus-5-5', { input_tokens: 100, output_tokens: 10, speed: 'fast' }, true);
  await ledger.recordStep('s1', 'msg1', 'claude-opus-5-5', { input_tokens: 100, output_tokens: 30, speed: 'fast' }, true);
  const reopened = await UsageLedger.open(path.join(dir, 'usage.jsonl'));
  assert.equal(reopened.totals().models['claude-opus-5-5'].inputTokens, 100);
  assert.equal(reopened.totals().models['claude-opus-5-5'].outputTokens, 30);
  assert.ok(Math.abs(reopened.totals().costUSD - 0.002) < 1e-9);
});

test('historical subagent rows are covered by their parent cost snapshot, regardless of file order', async () => {
  const { dir, ledger } = await setup();
  const history = path.join(dir, 'history');
  await mkdir(history);
  await writeFile(path.join(history, 'a.jsonl'), JSON.stringify({ type: 'cost-state', sessionId: 's1', totalCostUSD: 1, modelUsage: { 'claude-opus-5-5': usage(1) } }) + '\n');
  await writeFile(path.join(history, 'z.jsonl'), JSON.stringify({ type: 'assistant', sessionId: 's1', message: { id: 'sub', model: 'claude-opus-5-5', usage: { input_tokens: 50, output_tokens: 1 } } }) + '\n');
  await ledger.importHistory(history);
  assert.equal(ledger.totals().models['claude-opus-5-5'].inputTokens, 100);
  assert.equal(ledger.totals().costUSD, 1);
});

test('history keeps partial requests written after the last cost-state snapshot', async () => {
  const { dir, ledger } = await setup();
  const history = path.join(dir, 'history'); await mkdir(history);
  await writeFile(path.join(history, 's1.jsonl'), [
    { type: 'cost-state', sessionId: 's1', totalCostUSD: 1, modelUsage: { 'claude-opus-5-5': usage(1) } },
    { type: 'assistant', sessionId: 's1', message: { id: 'after-crash', model: 'claude-opus-5-5', usage: { input_tokens: 50, output_tokens: 1 } } },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  await ledger.importHistory(history);
  assert.equal(ledger.totals().models['claude-opus-5-5'].inputTokens, 150);
  assert.equal(ledger.totals().partial, true);
});

test('partial final journal write is recovered; R2-5: interior corruption is skipped with a warning, never refusing to start', async () => {
  const { dir, ledger } = await setup();
  await ledger.recordResult('s1', 'r1', { 'claude-opus-5-5': usage(1) }, 1);
  const file = path.join(dir, 'usage.jsonl');
  const before = await readFile(file, 'utf8');
  await writeFile(file, before + '{"broken');
  const recovered = await UsageLedger.open(file);
  assert.equal(recovered.totals().costUSD, 1);
  await recovered.recordResult('s2', 'r2', { 'claude-opus-5-5': usage(2) }, 2);
  assert.equal((await UsageLedger.open(file)).totals().costUSD, 3);
  const warnings: string[] = []; const original = console.warn; console.warn = (m: string) => { warnings.push(m); };
  let damaged;
  try { await writeFile(file, '{"broken\n' + before + '{"kind":"result","id":"x"}\n'); damaged = await UsageLedger.open(file); }
  finally { console.warn = original; }
  assert.equal(damaged.totals().costUSD, 1); assert.equal(damaged.totals().partial, true);
  assert.ok(warnings.some(w => /skipped 2 unreadable record/.test(w)) && !warnings.some(w => w.includes('broken')), 'warns without echoing the record');
  assert.match(await readFile(file + '.damaged', 'utf8'), /broken/, 'the damaged original is kept for repair');
  assert.doesNotMatch(await readFile(file, 'utf8'), /broken/, 'the compacted journal is clean');
  assert.equal((await UsageLedger.open(file)).totals().costUSD, 1);
});

test('R2-5: startup compaction keeps one snapshot per session plus uncovered steps, and /cost and /token stay identical', async () => {
  const { dir, ledger } = await setup(); const file = path.join(dir, 'usage.jsonl');
  for (let i = 1; i <= 20; i++) await ledger.recordResult('s1', 'r' + i, { 'claude-opus-5-5': usage(i * 0.5, 100 * i, 10 * i) }, i * 0.5);
  await ledger.recordStep('s1', 'later', 'claude-opus-5-5', { input_tokens: 70, output_tokens: 7 }, true);
  await ledger.recordStep('s2', 'm1', 'claude-sonnet-5-5', { input_tokens: 10, output_tokens: 1 }, false);
  await ledger.recordStep('s2', 'm1', 'claude-sonnet-5-5', { input_tokens: 10, output_tokens: 5 }, true);
  await ledger.recordResult('s3', 'zero', {}, 0);
  await ledger.recordResult('s4', 'a', { 'claude-sonnet-5-5': usage(1) }, 1); await ledger.recordResult('s4', 'b', { 'claude-sonnet-5-5': usage(0.5) }, 0.5);
  const lines = (await readFile(file, 'utf8')).trim().split('\n').length;
  const expected = { cost: ledger.report('cost'), tokens: ledger.report('tokens'), totals: ledger.totals() };
  const reopened = await UsageLedger.open(file);
  const compacted = (await readFile(file, 'utf8')).trim().split('\n');
  assert.ok(compacted.length < lines && compacted.length === 6, `compacted ${lines} -> ${compacted.length}`);
  assert.equal(reopened.report('cost'), expected.cost); assert.equal(reopened.report('tokens'), expected.tokens); assert.deepEqual(reopened.totals(), expected.totals);
  // Later records still apply on top; the next start compacts the newly covered step away.
  await reopened.recordResult('s1', 'r21', { 'claude-opus-5-5': usage(11, 2200, 220) }, 11);
  const again = await UsageLedger.open(file);
  assert.equal(again.totals().models['claude-opus-5-5'].inputTokens, 2200); assert.equal(again.totals().partial, true);
  assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 5);
  const settled = await UsageLedger.open(file); assert.deepEqual(settled.totals(), again.totals());
});

test('R2-5: a failed append (ENOSPC) is truncated back, so the journal never keeps a torn interior line', async () => {
  const { dir, ledger } = await setup(); const file = path.join(dir, 'usage.jsonl');
  await ledger.recordResult('s1', 'r1', { 'claude-opus-5-5': usage(1) }, 1);
  const before = await readFile(file, 'utf8');
  const { open } = await import('node:fs/promises');
  const probe = await open(file, 'r'); const proto = Object.getPrototypeOf(probe) as { writeFile: (data: string) => Promise<void> }; await probe.close();
  const original = proto.writeFile;
  proto.writeFile = async function (this: unknown, data: string) { await original.call(this, String(data).slice(0, 12)); throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); };
  try { await assert.rejects(ledger.recordResult('s2', 'r2', { 'claude-opus-5-5': usage(2) }, 2), /no space/); }
  finally { proto.writeFile = original; }
  assert.equal(await readFile(file, 'utf8'), before, 'the partial line was removed');
  assert.equal(ledger.totals().costUSD, 1, 'a failed record is not counted');
  await ledger.recordResult('s3', 'r3', { 'claude-opus-5-5': usage(4) }, 4);
  const warnings: string[] = []; const warn = console.warn; console.warn = (m: string) => { warnings.push(m); };
  try { assert.equal((await UsageLedger.open(file)).totals().costUSD, 5); } finally { console.warn = warn; }
  assert.deepEqual(warnings, []);
});

test('R2-4: a live-steer fork records only its own usage, not the parent cumulative it inherits', async () => {
  const { forkOwnUsage } = await import('../src/usage.js');
  const { ledger } = await setup();
  await ledger.recordResult('parent', 'p1', { 'claude-opus-5-5': usage(5, 1000, 200) }, 5);
  const parent = ledger.cumulative('parent');
  // The fork's cumulative = parent snapshot + its own short reply.
  await ledger.recordFork('fork-1', 'f1', { 'claude-opus-5-5': usage(5.25, 1100, 230) }, 5.25, parent);
  const totals = ledger.totals();
  assert.equal(totals.costUSD, 5.25); assert.equal(totals.models['claude-opus-5-5'].inputTokens, 1100); assert.equal(totals.models['claude-opus-5-5'].outputTokens, 230);
  assert.equal(totals.models['claude-opus-5-5'].cacheReadInputTokens, 30, 'inherited cache counts are not double counted');
  // A fork that did not inherit the parent totals keeps its own numbers; a lower field is clamped at 0, never negative.
  const plain = (x: unknown) => JSON.parse(JSON.stringify(x));
  assert.deepEqual(plain(forkOwnUsage({ 'claude-opus-5-5': usage(0.1, 50, 5) }, 0.1, parent)), { models: { 'claude-opus-5-5': usage(0.1, 50, 5) }, cost: 0.1 });
  assert.equal(forkOwnUsage({ 'claude-opus-5-5': usage(6, 1200, 250), 'claude-haiku-4-5': usage(0.01) }, 6.01, parent).models['claude-haiku-4-5'].costUSD, 0.01);
  assert.ok(Math.abs(forkOwnUsage({ 'claude-opus-5-5': usage(6, 1200, 250) }, 6, parent).cost - 1) < 1e-9);
  assert.deepEqual(plain(forkOwnUsage({ m: usage(1) }, 1, undefined)), { models: { m: usage(1) }, cost: 1 });
});
