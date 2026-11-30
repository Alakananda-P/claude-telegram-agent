import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StateStore } from '../src/state.js';
import { loadConfig, configSecrets } from '../src/config.js';
import { Controller } from '../src/controller.js';
import { UsageLedger } from '../src/usage.js';
import { PriceBook } from '../src/pricing.js';
import type { AgentRequest, Runner } from '../src/agent.js';
import type { Message } from '../src/safety.js';
import { LEGACY_EXTERNAL_MODELS, MODELS, claudeSettings, isClaudeModel, modelLabel, settingsFamily, validSettings } from '../src/settings.js';

// State written by the multi-provider version (Gemini/Gemma, OpenRouter, Grok, MiniMax, GPT, DeepSeek):
// 45 old tasks with external model ids, providerHealth, 28 provider-* chats, model list and notices.
const FIXTURE = path.join(import.meta.dirname, 'fixtures-legacy-provider-state-2026-11-30.json');
const message = (text: string): Message => ({ from: { id: 123 }, chat: { id: 123, type: 'private' }, text });

async function legacyState(): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-legacy-provider-'));
  await mkdir(path.join(dir, 'bot'), { recursive: true });
  const file = path.join(dir, 'bot', 'state.json');
  await copyFile(FIXTURE, file);
  return { dir, file };
}
const countBy = (values: string[]) => values.reduce<Record<string, number>>((all, v) => ({ ...all, [v]: (all[v] ?? 0) + 1 }), {});

test('Claude-only: state from the multi-provider version loads without quarantine and keeps every record', async () => {
  const { dir, file } = await legacyState();
  const store = await StateStore.open(file);
  assert.equal(store.quarantinedAtStart, undefined);
  assert.ok(!(await readdir(path.join(dir, 'bot'))).some(f => f.includes('quarantine')), 'no quarantine file');
  assert.deepEqual(store.data.settings, { model: 'claude-opus-5-5', effort: 'xhigh', fast: true });
  assert.equal(store.data.tasks!.length, 45, 'no task is dropped');
  assert.deepEqual(countBy(store.data.tasks!.map(t => t.settings!.model)), { 'grok-4.7': 21, 'MiniMax-M3.1-Flash': 11, 'openai/gpt-6.2-sol': 8, 'gemini-4-neon': 5 });
  assert.equal(store.data.conversations!.filter(c => c.id.startsWith('provider-')).length, 28);
  assert.ok(store.data.sessions.default.startsWith('provider-'));
  assert.equal(store.data.modelCatalog!.models.length, 3);
  assert.deepEqual(store.data.modelNotices, { opus: 'claude-opus-5-5', fable: 'claude-fable-5-2' });
  assert.equal(store.interruptedAtStart.length, 1, 'the task running at the crash is marked interrupted as usual');
  // The removed router's health records are dropped on load (memory and disk).
  assert.equal((store.data as unknown as Record<string, unknown>).providerHealth, undefined);
  assert.ok(!('providerHealth' in JSON.parse(await readFile(file, 'utf8'))));
  // Reopening the saved file works too, and an old external choice in top-level settings is still accepted.
  for (const model of LEGACY_EXTERNAL_MODELS) {
    store.data.settings = { model, effort: 'high', fast: false }; await store.save();
    const again = await StateStore.open(file);
    assert.equal(again.quarantinedAtStart, undefined); assert.equal(again.data.tasks!.length, 45); assert.equal(again.data.settings!.model, model);
  }
});

test('Claude-only: legacy queued, saved and retried tasks run the default Claude model and never resume a provider-* chat', async () => {
  const { dir, file } = await legacyState();
  const store = await StateStore.open(file);
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only', DATA_DIR: dir });
  const calls: AgentRequest[] = [];
  const runner: Runner = { async run(request, emit) {
    calls.push(request); const session = 'claude-run-' + calls.length; await emit({ type: 'session', id: session });
    return { text: 'Done', session, cumulativeCost: 0 };
  } };
  const replies: string[] = [];
  const sender = { async send(_c: number, t: string) { replies.push(t); }, async temporary() { return 9; }, async edit() {}, async remove() {}, async typing() {},
    async panel(_c: number, t: string) { replies.push(t); }, async sendFile() {}, async download() { return Buffer.from(''); } };
  const bot = new Controller(config, store, sender, runner);
  await bot.tick(); await bot.idle();
  assert.equal(calls.length, 2, 'the queued task and the task saved for an API retry run');
  const failed = store.data.tasks!.find(t => t.status === 'failed' && t.settings!.model === 'gemini-4-neon')!;
  await bot.automation.retryTask(failed.id); await bot.tick(); await bot.idle();
  await bot.handle(message('/menu')); await bot.handle(message('A new message in the old provider chat')); await bot.idle();
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.ok(isClaudeModel(call.settings!.model), call.settings!.model);
    assert.equal(call.settings!.model, MODELS.opus);
    assert.ok(!call.session?.startsWith('provider-'), 'a provider-* id is never resumed');
  }
  assert.ok(!replies.some(t => /Grok|MiniMax|GPT|Gemini|OpenRouter|DeepSeek/i.test(t)), replies.join(' | '));
});

test('Claude-only: settings helpers accept old external ids for validation only and map them to Claude', () => {
  assert.equal(LEGACY_EXTERNAL_MODELS.length, 14); assert.ok(Object.isFrozen(LEGACY_EXTERNAL_MODELS));
  for (const model of LEGACY_EXTERNAL_MODELS) {
    const old = { model, effort: 'max' as const, fast: true };
    assert.equal(validSettings(old), true, model);
    assert.deepEqual(claudeSettings(old), { model: MODELS.opus, effort: 'max', fast: true });
    assert.deepEqual(claudeSettings({ ...old, family: 'opus' }, { model: MODELS.opus, family: 'haiku' }), { model: MODELS.opus, family: 'haiku', effort: 'max', fast: true });
    assert.equal(settingsFamily(claudeSettings(old)), 'opus');
    assert.equal(modelLabel(model), model, 'no special label for removed models');
  }
  assert.equal(validSettings({ model: 'some-new-external-model', effort: 'high', fast: false }), false);
  assert.deepEqual(claudeSettings({ model: 'unknown/model', effort: 'low', fast: false }), { model: MODELS.opus, effort: 'low', fast: false });
  const claude = { model: 'claude-sonnet-5-5', effort: 'high' as const, fast: false };
  assert.equal(claudeSettings(claude), claude);
  assert.equal(modelLabel('claude-opus-5-5'), 'Opus 5.5');
});

test('Claude-only: provider env keys are no longer read, and config secrets still cover every remaining credential', () => {
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'sk-ant-primary', ANTHROPIC_BACKUP_KEYS: '["sk-ant-backup"]',
    ELEVENLABS_API_KEY: 'eleven-key', BACKUP_ENCRYPTION_KEY: 'a'.repeat(64), BOT_UPGRADE_GITHUB_TOKEN: 'gh-upgrade', BOT_UPGRADE_RENDER_API_KEY: 'render-upgrade', RENDER_API_KEY: 'render-key', GITHUB_TOKEN: 'gh-key',
    GEMINI_API_KEYS: 'gem-1', XAI_API_KEYS: 'xai-1', MINIMAX_API_KEYS: 'mm-1', OPENROUTER_API_KEYS: 'or-1' });
  assert.ok(!('providers' in config));
  const secrets = configSecrets(config);
  for (const secret of ['123456:abcdefghijklmnopqrstuvw', 'sk-ant-primary', 'sk-ant-backup', 'eleven-key', 'a'.repeat(64), 'gh-upgrade', 'render-upgrade', 'render-key', 'gh-key']) assert.ok(secrets.includes(secret));
  assert.ok(!secrets.some(s => ['gem-1', 'xai-1', 'mm-1', 'or-1'].includes(s)), 'unused provider keys are not part of the config');
});

test('Claude-only: old usage rows with external models stay unpriced and do not break /cost or /token', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-legacy-usage-'));
  const ledger = await UsageLedger.open(path.join(dir, 'bot', 'usage.jsonl'));
  const counts = { inputTokens: 1000, outputTokens: 200, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, webSearchRequests: 0 };
  const external = ['grok-4.7', 'MiniMax-M3.1-Flash', 'openai/gpt-6.2-sol', 'gemini-4-neon', 'deepseek/deepseek-v4.1-flash-1017', 'anthropic/claude-opus-5.5', 'google/gemma-4-31b-it:free'];
  for (const [i, model] of external.entries()) {
    await ledger.recordResult('provider-' + i, 'r' + i, { [model]: counts }, 0);
    await ledger.recordStep('provider-step-' + i, 's' + i, model, { input_tokens: 10, output_tokens: 5, speed: 'fast' }, true);
  }
  await ledger.recordResult('claude-1', 'c1', { 'claude-opus-5-5': { ...counts, costUSD: 0.5 } }, 0.5);
  const prices = new PriceBook();
  for (const model of external) { assert.equal(prices.price(model), undefined, model); assert.equal(prices.fastPrice(model), undefined, model); }
  const reopened = await UsageLedger.open(ledger.file);
  const cost = reopened.report('cost'); const tokens = reopened.report('tokens');
  for (const model of external) { assert.ok(cost.includes(model + ': $0.0000'), model); assert.ok(tokens.includes(model)); }
  assert.match(cost, /Opus 5\.5: \$0\.5000/); assert.match(cost, /≈ \$0\.5000 USD/);
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only', DATA_DIR: dir });
  const store = await StateStore.open(path.join(dir, 'bot', 'state.json'));
  const replies: string[] = [];
  const sender = { async send(_c: number, t: string) { replies.push(t); }, async temporary() { return 9; }, async edit() {}, async remove() {}, async typing() {},
    async panel(_c: number, t: string) { replies.push(t); }, async sendFile() {}, async download() { return Buffer.from(''); } };
  const bot = new Controller(config, store, sender, { async run() { throw new Error('unused'); } }, reopened);
  await bot.handle(message('/cost')); await bot.handle(message('/token'));
  assert.ok(replies.some(r => /grok-4\.7: \$0\.0000/.test(r)), replies.join(' | '));
  assert.ok(replies.some(r => /openai\/gpt-6\.2-sol\nInput: 1,010/.test(r)), replies.join(' | '));
});
