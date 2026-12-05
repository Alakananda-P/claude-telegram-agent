import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, configSecrets } from '../src/config.js';
import { ResponsesBridge, buildResponsesRequest, resolveRoutes } from '../src/bridge.js';
import { BRAIN_MODELS, DEFAULT_BRAIN_MODEL, validSettings } from '../src/settings.js';
import { StateStore } from '../src/state.js';
import { Controller } from '../src/controller.js';
import { KeyPool } from '../src/key-pool.js';
import { ResilientRunner } from '../src/recovery.js';
import type { AgentRequest, Runner } from '../src/agent.js';
import type { Message, Callback } from '../src/safety.js';

const baseEnv = {
  TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw',
  TELEGRAM_OWNER_ID: '123',
  OPENAI_API_KEY: 'sk-proj-test-openai-secret-12345',
  PERPLEXITY_API_KEY: 'pplx-test-perplexity-secret-1234567890',
};

test('bridge config loads without ANTHROPIC_API_KEY, defaults to Opus 5.5, and redacts OpenAI/Perplexity keys', () => {
  const cfg = loadConfig(baseEnv);
  assert.equal(cfg.apiKey, '');
  assert.equal(cfg.model, DEFAULT_BRAIN_MODEL);
  assert.equal(cfg.openaiApiKey, baseEnv.OPENAI_API_KEY);
  assert.equal(cfg.perplexityApiKey, baseEnv.PERPLEXITY_API_KEY);
  const secrets = configSecrets(cfg);
  assert.ok(secrets.includes(baseEnv.OPENAI_API_KEY));
  assert.ok(secrets.includes(baseEnv.PERPLEXITY_API_KEY));

  assert.equal(BRAIN_MODELS.length, 14);
  for (const m of BRAIN_MODELS) {
    assert.equal(validSettings({ model: m.id, effort: 'high', fast: false }), true, m.id);
  }
});

test('route resolution puts Direct OpenAI first with Perplexity fallback and routes internal Haiku calls', () => {
  const oaRoutes = resolveRoutes('claude-opus-5-5', {
    targetModel: 'gpt-6.2-sol',
    fast: true,
    effort: 'high',
    openaiApiKey: 'oa-key',
    perplexityApiKey: 'px-key',
  });
  assert.equal(oaRoutes.length, 2);
  assert.equal(oaRoutes[0].provider, 'openai');
  assert.equal(oaRoutes[0].model, 'gpt-6.2-sol');
  assert.equal(oaRoutes[1].provider, 'perplexity');
  assert.equal(oaRoutes[1].model, 'openai/gpt-6.2-sol');

  const haikuRoutes = resolveRoutes('claude-haiku-5-5', {
    targetModel: 'gpt-6.2-sol',
    fast: false,
    effort: 'low',
    openaiApiKey: 'oa-key',
    perplexityApiKey: 'px-key',
  });
  assert.equal(haikuRoutes[0].provider, 'perplexity');
  assert.equal(haikuRoutes[0].model, 'anthropic/claude-haiku-5-5');
  assert.equal(haikuRoutes[1].provider, 'openai');
  assert.equal(haikuRoutes[1].model, 'gpt-6-luna');
});

test('buildResponsesRequest strips thinking blocks, sanitizes schemas, omits deepseek reasoning, and sets fast tier', () => {
  const target = { targetModel: 'gpt-6.2-sol', fast: true, effort: 'high', openaiApiKey: 'oa', perplexityApiKey: 'px' };
  const [oaRoute] = resolveRoutes('claude-opus-5-5', target);
  const req = buildResponsesRequest({
    model: 'claude-opus-5-5',
    system: [{ type: 'text', text: 'Be concise.' }],
    messages: [
      { role: 'user', content: 'Check clock' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret', signature: 'sig' }, { type: 'tool_use', id: 'toolu_1', name: 'clock', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '12:00 IST' }] },
    ],
    tools: [{ name: 'clock', description: 'Get time', input_schema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', defer_loading: true } }],
    output_config: { effort: 'high' },
  }, oaRoute, target, true);

  assert.equal(req.instructions, 'Be concise.');
  assert.equal(req.service_tier, 'fast');
  assert.deepEqual(req.reasoning, { effort: 'high' });
  assert.equal((req.tools as Record<string, unknown>[])[0].strict, false);
  const params = (req.tools as { parameters: Record<string, unknown> }[])[0].parameters;
  assert.equal('$schema' in params, false);
  assert.equal('defer_loading' in params, false);
  assert.deepEqual(params.properties, {});
  const input = req.input as { type: string; call_id?: string }[];
  assert.equal(input.some(i => i.type === 'function_call' && i.call_id === 'toolu_1'), true);
  assert.equal(input.some(i => i.type === 'function_call_output' && i.call_id === 'toolu_1'), true);

  const dsTarget = { targetModel: 'perplexity/deepseek-v4-pro-0813', fast: false, effort: 'high', perplexityApiKey: 'px' };
  const [dsRoute] = resolveRoutes('claude-opus-5-5', dsTarget);
  const dsReq = buildResponsesRequest({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'Hi' }] }, dsRoute, dsTarget, true);
  assert.equal('reasoning' in dsReq, false);
});

test('ResponsesBridge translates streaming tool calls and automatically falls back from OpenAI to Perplexity', async t => {
  const seenUrls: string[] = [];
  const seenModels: string[] = [];
  const bridge = new ResponsesBridge(async (url, init) => {
    seenUrls.push(String(url));
    const parsed = JSON.parse(String(init?.body)) as { model: string };
    seenModels.push(parsed.model);
    if (String(url).includes('api.openai.com')) {
      return new Response(JSON.stringify({ error: { message: 'Rate limit' } }), { status: 429 });
    }
    const sse = [
      'data: ' + JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_abc', name: 'clock', arguments: '' } }),
      'data: ' + JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"timezone":"Asia/Kolkata"}' }),
      'data: ' + JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_abc', name: 'clock', arguments: '{"timezone":"Asia/Kolkata"}' } }),
      'data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 20, output_tokens: 10 } } }),
      'data: [DONE]',
      '',
    ].join('\n\n');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });
  const baseUrl = await bridge.start();
  t.after(() => bridge.stop());

  const reg = bridge.register({ targetModel: 'gpt-6.2-sol', fast: true, effort: 'high', openaiApiKey: 'oa', perplexityApiKey: 'px' });
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': reg.key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'Time?' }], max_tokens: 128, stream: true }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.deepEqual(seenUrls, ['https://api.openai.com/v1/responses', 'https://api.perplexity.ai/v1/responses']);
  assert.deepEqual(seenModels, ['gpt-6.2-sol', 'openai/gpt-6.2-sol']);
  assert.match(text, /"type":"tool_use"/);
  assert.match(text, /"name":"clock"/);
  assert.match(text, /"stop_reason":"tool_use"/);
  reg.release();
});

test('Controller /model menu lists all 14 OpenAI + Perplexity models, handles selection, and maps legacy Claude state', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-bridge-ctrl-'));
  const store = await StateStore.open(path.join(dir, 'state.json'));
  store.data.settings = { model: 'claude-opus-5-5', effort: 'high', fast: true };
  await store.save();

  const cfg = loadConfig({ ...baseEnv, DATA_DIR: dir });
  const panels: { text: string; buttons: unknown[][] }[] = [];
  const calls: AgentRequest[] = [];
  const runner: Runner = {
    async run(req, emit) {
      calls.push(req);
      await emit({ type: 'session', id: 's-1' });
      return { text: 'OK', session: 's-1', cumulativeCost: 0 };
    },
  };
  const sender = {
    async send() {}, async temporary() { return 1; }, async edit() {}, async remove() {}, async typing() {},
    async panel(_c: number, text: string, buttons: unknown[][]) { panels.push({ text, buttons }); },
    async sendFile() {}, async download() { return Buffer.from(''); },
  };
  const pool = new KeyPool(cfg, store, async () => ({ ok: true }));
  const bot = new Controller(cfg, store, sender, new ResilientRunner(cfg, store, () => runner, 0, pool), undefined, undefined, pool);

  await bot.handle({ from: { id: 123 }, chat: { id: 123, type: 'private' }, text: '/model' } as Message);
  const modelButtons = panels.at(-1)!.buttons.flat() as { text: string; callback_data: string }[];
  for (const m of BRAIN_MODELS) {
    assert.ok(modelButtons.some(b => b.callback_data === 'model ' + m.id), 'missing button for ' + m.id);
  }

  await bot.callback({ id: 'cb1', from: { id: 123 }, data: 'model google/gemini-4-hydrogen', message: { message_id: 10, chat: { id: 123, type: 'private' } } } as Callback);
  assert.equal(store.data.settings?.model, 'google/gemini-4-hydrogen');

  await bot.handle({ from: { id: 123 }, chat: { id: 123, type: 'private' }, text: 'Hello' } as Message);
  await bot.idle();
  assert.equal(calls[0].settings?.model, 'google/gemini-4-hydrogen');
  assert.equal(calls[0].settings?.fast, false);
});
