import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, configSecrets } from '../src/config.js';
import { MiniMaxBridge } from '../src/minimax-bridge.js';
import { MINIMAX_BRAIN_MODELS, GEMINI_HELIUM_EFFORTS, DEFAULT_MINIMAX_MODEL, validSettings } from '../src/settings.js';
import { encryptGeminiKeys, decryptGeminiKeys, geminiVaultInput } from '../src/gemini-vault.js';
import { StateStore } from '../src/state.js';
import { Controller } from '../src/controller.js';
import { KeyPool } from '../src/key-pool.js';
import { ResilientRunner } from '../src/recovery.js';
import type { AgentRequest, Runner } from '../src/agent.js';
import type { Message, Callback } from '../src/safety.js';

const baseMiniMaxEnv = {
  TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw',
  TELEGRAM_OWNER_ID: '123',
  BRAIN_MODE: 'minimax',
  PERPLEXITY_API_KEY: 'pplx-should-be-disconnected',
  OPENAI_API_KEY: 'sk-proj-should-be-disconnected',
  CLAUDE_MODEL: 'anthropic/claude-opus-5-5',
  MINIMAX_API_KEY: 'mm-key-primary-secret-111',
  MINIMAX_API_KEYS: 'mm-key-primary-secret-111,mm-key-backup-secret-222',
};

test('BRAIN_MODE=minimax disconnects main brain credentials without deleting env vars and loads both MiniMax keys', () => {
  const cfg = loadConfig(baseMiniMaxEnv);
  assert.equal(cfg.brainMode, 'minimax');
  assert.equal(cfg.apiKey, '');
  assert.equal(cfg.oauthToken, undefined);
  assert.equal(cfg.perplexityApiKey, undefined);
  assert.equal(cfg.openaiApiKey, undefined);
  assert.equal(cfg.model, DEFAULT_MINIMAX_MODEL);
  assert.deepEqual(cfg.minimaxKeys, ['mm-key-primary-secret-111', 'mm-key-backup-secret-222']);
  const secrets = configSecrets(cfg);
  assert.ok(secrets.includes('mm-key-primary-secret-111'));
  assert.ok(secrets.includes('mm-key-backup-secret-222'));

  assert.deepEqual(MINIMAX_BRAIN_MODELS.map(m => m.id), ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'gemini-4-helium', 'gemini-3.8-flash', 'gemini-2.5-flash']);
  assert.deepEqual([...GEMINI_HELIUM_EFFORTS], ['low', 'medium', 'high', 'xhigh']);
  for (const m of MINIMAX_BRAIN_MODELS) {
    assert.equal(validSettings({ model: m.id, effort: 'high', fast: false }), true, m.id);
  }
});

test('Gemini vault encrypts with AES-256-GCM, blocks tool access, and MiniMaxBridge routes gemini-4-helium with rotation', async t => {
  const master = 'a'.repeat(64);
  const blob = encryptGeminiKeys(['gkey-1-secret', 'gkey-2-secret'], master);
  assert.ok(!blob.includes('gkey-1-secret'));
  assert.ok(!blob.includes('gkey-2-secret'));
  assert.deepEqual(decryptGeminiKeys(blob, master), ['gkey-1-secret', 'gkey-2-secret']);
  assert.deepEqual(decryptGeminiKeys(blob, 'b'.repeat(64)), [], 'wrong master key returns empty');
  assert.equal(geminiVaultInput({ file_path: '/data/bot/gemini-keys.enc' }, '/data'), true);

  const seenUrls: string[] = [];
  const seenLevels: string[] = [];
  const bridge = new MiniMaxBridge(async (url, init) => {
    seenUrls.push(String(url));
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { generationConfig?: { thinkingConfig?: { thinkingLevel?: string } } };
    seenLevels.push(String(parsed.generationConfig?.thinkingConfig?.thinkingLevel ?? ''));
    if (String(url).includes('gkey-1-secret')) {
      return new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 });
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Hello from Helium' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const baseUrl = await bridge.start();
  t.after(() => bridge.stop());
  const reg = bridge.register({ targetModel: 'gemini-4-helium', keys: [], geminiKeys: ['gkey-1-secret', 'gkey-2-secret'], effort: 'xhigh' });
  t.after(() => reg.release());
  const origWarn = console.warn; console.warn = () => {}; t.after(() => { console.warn = origWarn; });
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': reg.key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5-5', stream: true, messages: [{ role: 'user', content: 'hi' }], max_tokens: 64 }),
  });
  assert.equal(res.status, 200);
  const sse = await res.text();
  assert.match(sse, /Hello from Helium/);
  assert.match(sse, /"model":"claude-opus-5-5"/);
  assert.equal(seenUrls.length, 2, 'rotates past 429 key 1 to key 2');
  assert.deepEqual(seenLevels, ['xhigh', 'xhigh']);
});

test('MiniMaxBridge rotates across both keys, fails over on 402/429, maps Haiku to Flash, and streams SSE cleanly', async t => {
  const seenKeys: string[] = [];
  const seenModels: string[] = [];
  let failKey1 = false;

  const bridge = new MiniMaxBridge(async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const usedKey = headers['x-api-key'] ?? '';
    seenKeys.push(usedKey);
    const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; stream?: boolean };
    seenModels.push(String(body.model ?? ''));

    if (String(url).endsWith('/count_tokens')) {
      return new Response(JSON.stringify({ input_tokens: 42 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (failKey1 && usedKey === 'mm-key-primary-secret-111') {
      return new Response(JSON.stringify({ error: { message: 'insufficient balance on key 1' } }), { status: 402 });
    }
    if (body.stream) {
      const sse = [
        'event: message_start\ndata: ' + JSON.stringify({ type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', content: [], model: body.model } }),
        'event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello from MiniMax' } }),
        'event: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }),
      ].join('\n\n') + '\n\n';
      const mid = Math.floor(sse.indexOf('"model"') + 4);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse.slice(0, mid)));
          controller.enqueue(new TextEncoder().encode(sse.slice(mid)));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(JSON.stringify({ id: 'm1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const baseUrl = await bridge.start();
  t.after(() => bridge.stop());

  const rotated: { fromIndex: number; toIndex: number; status: number }[] = [];
  const reg = bridge.register({
    targetModel: 'MiniMax-M4',
    keys: ['mm-key-primary-secret-111', 'mm-key-backup-secret-222'],
    onRotate: r => rotated.push({ fromIndex: r.fromIndex, toIndex: r.toIndex, status: r.status }),
  });
  t.after(() => reg.release());

  // 1. Two non-stream calls rotate key1 -> key2 automatically and rewrite response model back to cliModel
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': reg.key, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 }),
    });
    assert.equal(r.status, 200);
    const json = await r.json() as { model?: string };
    assert.equal(json.model, 'claude-opus-5-5');
  }
  assert.deepEqual(seenKeys, ['mm-key-primary-secret-111', 'mm-key-backup-secret-222']);
  assert.deepEqual(seenModels, ['MiniMax-M4', 'MiniMax-M4']);

  // 2. When key1 returns 402, request immediately fails over to key2 cleanly; Haiku maps to Flash
  seenKeys.length = 0; seenModels.length = 0;
  failKey1 = true;
  const origWarn = console.warn; console.warn = () => {}; t.after(() => { console.warn = origWarn; });
  const r3 = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': reg.key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-haiku-5-5', stream: true, messages: [{ role: 'user', content: 'title' }], max_tokens: 16 }),
  });
  assert.equal(r3.status, 200);
  const sseText = await r3.text();
  assert.match(sseText, /Hello from MiniMax/);
  assert.match(sseText, /"model":"claude-haiku-5-5"/);
  assert.doesNotMatch(sseText, /"model":"MiniMax-M3\.1-Flash"/);
  assert.deepEqual(seenKeys, ['mm-key-primary-secret-111', 'mm-key-backup-secret-222']);
  assert.deepEqual(seenModels, ['MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash']);
  assert.deepEqual(rotated, [{ fromIndex: 0, toIndex: 1, status: 402 }]);

  // 3. count_tokens passes through cleanly
  const ct = await fetch(`${baseUrl}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'x-api-key': reg.key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(ct.status, 200);
  assert.deepEqual(await ct.json(), { input_tokens: 42 });
});

test('Controller Second Brain /model lists MiniMax-M4 and MiniMax-M3.1-Flash only and KeyPool registers both keys', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-minimax-ctrl-'));
  const store = await StateStore.open(path.join(dir, 'state.json'));
  store.data.settings = { model: 'anthropic/claude-opus-5.5', effort: 'high', fast: false };
  await store.save();

  const cfg = loadConfig({ ...baseMiniMaxEnv, DATA_DIR: dir });
  const pool = new KeyPool(cfg, store, async () => ({ ok: true }));
  assert.deepEqual(pool.list().map(k => k.label), ['MiniMax 1', 'MiniMax 2']);

  const panels: { text: string; buttons: unknown[][] }[] = [];
  const calls: AgentRequest[] = [];
  const runner: Runner = {
    async run(req, emit) {
      calls.push(req);
      await emit({ type: 'session', id: 's-mm-1' });
      return { text: 'OK', session: 's-mm-1', cumulativeCost: 0 };
    },
  };
  const sender = {
    async send() {}, async temporary() { return 1; }, async edit() {}, async remove() {}, async typing() {},
    async panel(_c: number, text: string, buttons: unknown[][]) { panels.push({ text, buttons }); },
    async sendFile() {}, async download() { return Buffer.from(''); },
  };
  const bot = new Controller(cfg, store, sender, new ResilientRunner(cfg, store, () => runner, 0, pool), undefined, undefined, pool);

  await bot.handle({ from: { id: 123 }, chat: { id: 123, type: 'private' }, text: '/model' } as Message);
  const modelButtons = panels.at(-1)!.buttons.flat() as { text: string; callback_data: string }[];
  assert.equal(modelButtons.some(b => b.callback_data === 'model MiniMax-M4'), true);
  assert.equal(modelButtons.some(b => b.callback_data === 'model MiniMax-M3.1-Flash'), true);
  assert.equal(modelButtons.some(b => b.callback_data.includes('opus-5')), false);

  await bot.callback({ id: 'cb-mm', from: { id: 123 }, data: 'model MiniMax-M3.1-Flash', message: { message_id: 10, chat: { id: 123, type: 'private' } } } as Callback);
  assert.equal(store.data.settings?.model, 'MiniMax-M3.1-Flash');

  await bot.handle({ from: { id: 123 }, chat: { id: 123, type: 'private' }, text: 'Hello' } as Message);
  await bot.idle();
  assert.equal(calls[0].settings?.model, 'MiniMax-M3.1-Flash');
});
