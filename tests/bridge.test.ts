import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, configSecrets } from '../src/config.js';
import { ResponsesBridge, routeLogWriter, MAX_BRIDGE_BODY_BYTES, buildResponsesRequest, resolveRoutes, documentPart, MAX_OUTPUT_TOKENS, OPENAI_SEARCH_MODEL, OPENROUTER_SEARCH_MODEL, parseOpenAiSearch, anthropicUsage, isContextOverflow, FAILOVER_MODEL, failoverWorthy } from '../src/bridge.js';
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
  OPENROUTER_API_KEY: 'sk-or-v1-test-openrouter-secret-1234567890',
};

test('bridge config loads without ANTHROPIC_API_KEY, defaults to Opus 5.5, and redacts OpenAI/OpenRouter keys', () => {
  const cfg = loadConfig(baseEnv);
  assert.equal(cfg.apiKey, '');
  assert.equal(cfg.model, DEFAULT_BRAIN_MODEL);
  assert.equal(cfg.openaiApiKey, baseEnv.OPENAI_API_KEY);
  assert.equal(cfg.openrouterApiKey, baseEnv.OPENROUTER_API_KEY);
  const secrets = configSecrets(cfg);
  assert.ok(secrets.includes(baseEnv.OPENAI_API_KEY));
  assert.ok(secrets.includes(baseEnv.OPENROUTER_API_KEY));

  assert.equal(BRAIN_MODELS.length, 14);
  for (const m of BRAIN_MODELS) {
    assert.equal(validSettings({ model: m.id, effort: 'high', fast: false }), true, m.id);
  }
});

test('route resolution puts Direct OpenAI first with OpenRouter fallback and routes internal Haiku calls', () => {
  const oaRoutes = resolveRoutes('claude-opus-5-5', {
    targetModel: 'gpt-6.2-sol',
    fast: true,
    effort: 'high',
    openaiApiKey: 'oa-key',
    openrouterApiKey: 'or-key',
  });
  assert.equal(oaRoutes.length, 2);
  assert.equal(oaRoutes[0].provider, 'openai');
  assert.equal(oaRoutes[0].model, 'gpt-6.2-sol');
  assert.equal(oaRoutes[1].provider, 'openrouter');
  assert.equal(oaRoutes[1].model, 'openai/gpt-6.2-sol');

  const haikuRoutes = resolveRoutes('claude-haiku-5-5', {
    targetModel: 'gpt-6.2-sol',
    fast: false,
    effort: 'low',
    openaiApiKey: 'oa-key',
    openrouterApiKey: 'or-key',
  });
  assert.equal(haikuRoutes[0].provider, 'openrouter');
  assert.equal(haikuRoutes[0].model, 'anthropic/claude-haiku-5.5');
  assert.equal(haikuRoutes[1].provider, 'openai');
  assert.equal(haikuRoutes[1].model, 'gpt-6-luna');
});

test('buildResponsesRequest strips thinking blocks, sanitizes schemas, omits deepseek reasoning, and sets fast tier', () => {
  const target = { targetModel: 'gpt-6.2-sol', fast: true, effort: 'high', openaiApiKey: 'oa', openrouterApiKey: 'or' };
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

  const dsTarget = { targetModel: 'deepseek/deepseek-v4-pro-0813', fast: false, effort: 'high', openrouterApiKey: 'or' };
  const [dsRoute] = resolveRoutes('claude-opus-5-5', dsTarget);
  const dsReq = buildResponsesRequest({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'Hi' }] }, dsRoute, dsTarget, true);
  assert.equal('reasoning' in dsReq, false);
});

test('ResponsesBridge translates streaming tool calls and automatically falls back from OpenAI to OpenRouter', async t => {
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

  const reg = bridge.register({ targetModel: 'gpt-6.2-sol', fast: true, effort: 'high', openaiApiKey: 'oa', openrouterApiKey: 'or' });
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': reg.key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'Time?' }], max_tokens: 128, stream: true }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.deepEqual(seenUrls, ['https://api.openai.com/v1/responses', 'https://openrouter.ai/api/v1/responses']);
  assert.deepEqual(seenModels, ['gpt-6.2-sol', 'openai/gpt-6.2-sol']);
  assert.match(text, /"type":"tool_use"/);
  assert.match(text, /"name":"clock"/);
  assert.match(text, /"stop_reason":"tool_use"/);
  reg.release();
});

test('Controller /model menu lists all 14 OpenAI + OpenRouter models, handles selection, and maps legacy Claude state', async () => {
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

test('non-stream request without stream field returns JSON, handles reasoning rules for OpenRouter/Anthropic tools, and logs redacted upstream errors', async t => {
  const seenBodies: Record<string, unknown>[] = [];
  const warns: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warns.push(args); };
  t.after(() => { console.warn = origWarn; });

  let callCount = 0;
  const bridge = new ResponsesBridge(async (_url, init) => {
    callCount++;
    seenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (callCount === 1) {
      return new Response(JSON.stringify({ error: { message: 'Bad request with sk-or-v1-secretkey123456789012345' } }), { status: 400 });
    }
    return new Response(JSON.stringify({
      id: 'resp_nonstream_1',
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{"allow":true}' }] }],
      usage: { input_tokens: 15, output_tokens: 4 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const baseUrl = await bridge.start();
  t.after(() => bridge.stop());

  const reg = bridge.register({
    targetModel: 'google/gemini-4-hydrogen',
    fast: false,
    effort: 'high',
    openrouterApiKey: 'sk-or-v1-secretkey123456789012345',
  });
  t.after(() => reg.release());

  const schema = { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { allow: { type: 'boolean' } } };
  const payload = {
    model: 'claude-opus-5-5',
    messages: [{ role: 'user', content: 'Check safety' }],
    tools: [{ name: 'classify', input_schema: schema }],
    tool_choice: { type: 'tool', name: 'classify' },
    thinking: { type: 'disabled' },
    max_tokens: 64,
  };

  // Call 1: upstream returns 400 -> verify redacted bridge_upstream_error warning
  const errRes = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': reg.key, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(errRes.status, 400);
  assert.equal(warns.length, 1);
  assert.equal(warns[0][0], 'bridge_upstream_error');
  const warnText = String(warns[0][1]);
  assert.equal(warnText.includes('sk-or-v1-secretkey'), false);
  assert.match(warnText, /\[REDACTED\]/);

  // Call 2: upstream succeeds -> verify JSON (non-SSE), no reasoning, stream=false
  const okRes = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': reg.key, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(okRes.status, 200);
  assert.match(okRes.headers.get('content-type') ?? '', /^application\/json/);
  const json = await okRes.json() as { type: string; content: { type: string; text?: string }[] };
  assert.equal(json.type, 'message');
  assert.equal(json.content[0].text, '{"allow":true}');

  const upstream = seenBodies[1];
  assert.equal(upstream.stream, false);
  assert.equal('reasoning' in upstream, false);

  // Forced tool on non-Anthropic OpenRouter model without thinking:disabled skips reasoning
  const target = { targetModel: 'google/gemini-4-hydrogen', fast: false, effort: 'high', openrouterApiKey: 'or' };
  const [orRoute] = resolveRoutes('claude-opus-5-5', target);
  const orForced = buildResponsesRequest({
    model: 'claude-opus-5-5',
    messages: [{ role: 'user', content: 'Classify' }],
    tools: [{ name: 'classify', input_schema: { type: 'object' } }],
    tool_choice: 'any',
  }, orRoute, target, false);
  assert.equal('reasoning' in orForced, false);

  // Anthropic on OpenRouter requires reasoning and converts forced tool_choice to auto
  const claudeTarget = { targetModel: 'anthropic/claude-opus-5.5', fast: false, effort: 'high', openrouterApiKey: 'or' };
  const [claudeRoute] = resolveRoutes('claude-opus-5-5', claudeTarget);
  const claudeReq = buildResponsesRequest({
    model: 'claude-opus-5-5',
    messages: [{ role: 'user', content: 'Classify' }],
    tools: [{ name: 'classify', input_schema: { type: 'object' } }],
    tool_choice: 'any',
  }, claudeRoute, claudeTarget, false);
  assert.equal(claudeReq.tool_choice, 'auto');
  assert.deepEqual(claudeReq.reasoning, { effort: 'high' });
});

test('bridge forwards PDF documents (message and tool result), JSON-schema output, and the 128k output cap', () => {
  const target = { targetModel: 'anthropic/claude-opus-5.5', fast: false, effort: 'high', openrouterApiKey: 'or' };
  const [route] = resolveRoutes('claude-opus-5-5', target);
  const pdf = { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQK' };
  const req = buildResponsesRequest({
    model: 'claude-opus-5-5',
    max_tokens: 500_000,
    output_config: { format: { type: 'json_schema', schema: { $schema: 'x', type: 'object', properties: { ok: { type: 'boolean' } } } } },
    messages: [
      { role: 'user', content: [{ type: 'document', title: 'bill', source: pdf }, { type: 'text', text: 'Read it' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: 'a.pdf' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_r', content: [{ type: 'document', source: pdf }] }] },
    ],
  }, route, target, false);
  assert.equal(req.max_output_tokens, MAX_OUTPUT_TOKENS);
  assert.deepEqual(req.text, { format: { type: 'json_schema', name: 'output', schema: { type: 'object', properties: { ok: { type: 'boolean' } } }, strict: false } });
  const input = req.input as { type: string; role?: string; output?: string; content?: Record<string, unknown>[] }[];
  assert.deepEqual(input[0].content![0], { type: 'input_file', filename: 'bill.pdf', file_data: 'data:application/pdf;base64,JVBERi0xLjQK' });
  const out = input.find(i => i.type === 'function_call_output')!;
  assert.equal(out.output, 'Attached below as a separate message.');
  const attached = input.at(-1)!;
  assert.equal(attached.role, 'user');
  assert.equal(attached.content![0].text, 'File(s) returned by the tool above:');
  assert.equal(attached.content![1].type, 'input_file');
  assert.equal(documentPart({ type: 'document', title: 'notes', source: { type: 'text', media_type: 'text/plain', data: 'hello' } })?.text, 'Document: notes\nhello');
});

test('bridge answers the CLI WebSearch side query with OpenRouter Search and never sends server tools upstream', async t => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const bridge = new ResponsesBridge(async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(JSON.stringify({
      output: [
        { type: 'openrouter:web_search', action: { type: 'search', query: 'qwen4 release', sources: [{ type: 'url', url: 'https://huggingface.co/blog/qwen4' }] } },
        { type: 'message', content: [{ type: 'output_text', text: 'Qwen4 35B A3B released', annotations: [{ type: 'url_citation', url: 'https://huggingface.co/blog/qwen4', title: 'Qwen4 blog' }] }] },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const baseUrl = await bridge.start();
  t.after(() => bridge.stop());
  const reg = bridge.register({ targetModel: 'anthropic/claude-opus-5.5', fast: false, effort: 'high', openrouterApiKey: 'or' });
  t.after(() => reg.release());
  const body = {
    model: 'claude-opus-5-5', stream: true, max_tokens: 4096,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Perform a web search for the query: qwen4 release' }] }],
    tools: [{ type: 'web_search_20250305', name: 'web_search', blocked_domains: ['spam.example'], max_uses: 8 }],
    tool_choice: { type: 'tool', name: 'web_search' },
  };
  const res = await fetch(`${baseUrl}/v1/messages`, { method: 'POST', headers: { 'x-api-key': reg.key, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/responses');
  assert.equal(calls[0].body.model, OPENROUTER_SEARCH_MODEL);
  assert.match(text, /"type":"server_tool_use"/);
  assert.match(text, /"type":"web_search_tool_result"/);
  assert.match(text, /"url":"https:\/\/huggingface.co\/blog\/qwen4"/);
  assert.match(text, /Qwen4 35B A3B released/);

  // A normal request that merely lists a server tool next to function tools drops the server tool.
  const target = { targetModel: 'gpt-6.2-sol', fast: false, effort: 'high', openaiApiKey: 'oa' };
  const [oaRoute] = resolveRoutes('claude-opus-5-5', target);
  const req = buildResponsesRequest({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }, { name: 'Bash', input_schema: { type: 'object', properties: {} } }] }, oaRoute, target, true);
  assert.deepEqual((req.tools as { name: string }[]).map(x => x.name), ['Bash']);
});

test('bridge turns a mid-stream provider failure into an Anthropic error event and response.incomplete into max_tokens', async t => {
  let mode = 'failed';
  const bridge = new ResponsesBridge(async () => {
    const events = mode === 'failed'
      ? [{ type: 'response.output_text.delta', delta: 'Hal' }, { type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'boom sk-or-v1-abcdefghijklmnopqrstuvwxyz' } } }]
      : [{ type: 'response.output_text.delta', delta: 'Long' }, { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 5, output_tokens: 9 } } }];
    return new Response(events.map(e => 'data: ' + JSON.stringify(e)).join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });
  const warns: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warns.push(args); };
  t.after(() => { console.warn = origWarn; });
  const baseUrl = await bridge.start();
  t.after(() => bridge.stop());
  const outcomes: boolean[] = [];
  const reg = bridge.register({ targetModel: 'anthropic/claude-opus-5.5', fast: false, effort: 'high', openrouterApiKey: 'sk-or-v1-abcdefghijklmnopqrstuvwxyz', onOutcome: o => outcomes.push(o.ok) });
  t.after(() => reg.release());
  const post = () => fetch(`${baseUrl}/v1/messages`, { method: 'POST', headers: { 'x-api-key': reg.key, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-opus-5-5', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }) });
  const failed = await (await post()).text();
  assert.match(failed, /event: error\ndata: \{"type":"error","error":\{"type":"api_error"/);
  assert.equal(failed.includes('message_stop'), false);
  assert.equal(failed.includes('sk-or-v1-abcdefghijklmnopqrstuvwxyz'), false);
  assert.deepEqual(outcomes, [false]);
  assert.equal(warns.length, 1);
  mode = 'incomplete';
  const incomplete = await (await post()).text();
  assert.match(incomplete, /"stop_reason":"max_tokens"/);
  assert.match(incomplete, /"output_tokens":9/);
});

test('bridge mode resumes the same chat when /model switches between OpenAI and OpenRouter credentials', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-bridge-resume-'));
  const store = await StateStore.open(path.join(dir, 'state.json'));
  const cfg = loadConfig({ ...baseEnv, DATA_DIR: dir });
  const pool = new KeyPool(cfg, store, async () => ({ ok: true }));
  const seen: (string | undefined)[] = [];
  const runner: Runner = { async run(req, emit) { seen.push(req.session); await emit({ type: 'session', id: req.session ?? 'chat-1' }); return { text: 'OK', session: req.session ?? 'chat-1', cumulativeCost: 0 }; } };
  const resilient = new ResilientRunner(cfg, store, () => runner, 0, pool);
  const abort = new AbortController();
  await resilient.run({ prompt: 'one', cwd: dir, settings: { model: 'anthropic/claude-opus-5.5', effort: 'high', fast: false } }, () => {}, abort);
  await resilient.run({ prompt: 'two', cwd: dir, session: 'chat-1', resumeContext: 'old', settings: { model: 'gpt-6.2-sol', effort: 'high', fast: false } }, () => {}, abort);
  await resilient.run({ prompt: 'three', cwd: dir, session: 'chat-1', resumeContext: 'old', settings: { model: 'anthropic/claude-opus-5.5', effort: 'high', fast: false } }, () => {}, abort);
  assert.deepEqual(seen, [undefined, 'chat-1', 'chat-1']);
});

test('bridge WebSearch falls back to OpenAI web_search when OpenRouter is missing or failing', async t => {
  const calls: string[] = [];
  let orDown = true;
  const openAiReply = {
    output: [
      { type: 'web_search_call', action: { type: 'search', query: 'q', sources: [{ url: 'https://github.com/QwenLM/Qwen4' }, { url: 'https://example.org/b' }] } },
      { type: 'message', content: [{ type: 'output_text', text: 'Released 4 Dec ([github.com](https://github.com/QwenLM/Qwen4?utm_source=openai))', annotations: [{ type: 'url_citation', url: 'https://github.com/QwenLM/Qwen4?utm_source=openai', title: 'QwenLM/Qwen4' }] }] },
    ],
  };
  const bridge = new ResponsesBridge(async (url, init) => {
    calls.push(String(url));
    if (String(url).includes('openrouter')) return orDown ? new Response('{"error":"out of credits"}', { status: 402 }) : new Response('{"output":[]}', { status: 200 });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.equal(body.model, OPENAI_SEARCH_MODEL);
    assert.deepEqual(body.tools, [{ type: 'web_search', filters: { allowed_domains: ['github.com'] } }]);
    return new Response(JSON.stringify(openAiReply), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const origWarn = console.warn; console.warn = () => {}; t.after(() => { console.warn = origWarn; });
  const baseUrl = await bridge.start();
  t.after(() => bridge.stop());
  const search = async (target: Parameters<typeof bridge.register>[0]) => {
    const reg = bridge.register(target);
    try {
      const res = await fetch(`${baseUrl}/v1/messages`, { method: 'POST', headers: { 'x-api-key': reg.key, 'content-type': 'application/json' }, body: JSON.stringify({
        model: 'claude-opus-5-5', max_tokens: 1000, messages: [{ role: 'user', content: 'Perform a web search for the query: qwen4' }],
        tools: [{ type: 'web_search_20250305', name: 'web_search', allowed_domains: ['github.com'] }], tool_choice: { type: 'tool', name: 'web_search' } }) });
      return { status: res.status, json: await res.json() as { content: { type: string; content?: { url: string }[]; text?: string }[] } };
    } finally { reg.release(); }
  };
  // OpenAI-only setup (no OpenRouter key)
  const onlyOa = await search({ targetModel: 'gpt-6.2-sol', fast: false, effort: 'high', openaiApiKey: 'oa' });
  assert.equal(onlyOa.status, 200);
  assert.deepEqual(calls, ['https://api.openai.com/v1/responses']);
  const urls = onlyOa.json.content[1].content!.map(r => r.url);
  assert.deepEqual(urls, ['https://github.com/QwenLM/Qwen4', 'https://example.org/b']);
  assert.match(onlyOa.json.content[2].text!, /OpenAI web search/);
  assert.equal(onlyOa.json.content[2].text!.includes('utm_source'), false);
  // OpenRouter out of credits -> OpenAI takes over
  calls.length = 0;
  const failover = await search({ targetModel: 'anthropic/claude-opus-5.5', fast: false, effort: 'high', openaiApiKey: 'oa', openrouterApiKey: 'or' });
  assert.equal(failover.status, 200);
  assert.deepEqual(calls, ['https://openrouter.ai/api/v1/responses', 'https://api.openai.com/v1/responses']);
  // Neither key -> clear error
  const none = await search({ targetModel: 'anthropic/claude-opus-5.5', fast: false, effort: 'high' });
  assert.equal(none.status, 401);
  assert.deepEqual(parseOpenAiSearch({}).hits, []);
});

test('bridge usage never double-counts cached tokens (Responses input_tokens includes cache reads and writes)', () => {
  assert.deepEqual(anthropicUsage({ input_tokens: 12539, output_tokens: 4, input_tokens_details: { cache_creation_input_tokens: 0, cache_read_input_tokens: 12535, cached_tokens: 12535 } }), { input: 4, output: 4, cacheRead: 12535, cacheWrite: 0 });
  assert.deepEqual(anthropicUsage({ input_tokens: 12539, output_tokens: 4, input_tokens_details: { cache_creation_input_tokens: 12535, cache_read_input_tokens: 0, cached_tokens: 0 } }), { input: 4, output: 4, cacheRead: 0, cacheWrite: 12535 });
  assert.deepEqual(anthropicUsage({ input_tokens: 7513, output_tokens: 5, input_tokens_details: { cached_tokens: 7000, cache_write_tokens: 0 } }), { input: 513, output: 5, cacheRead: 7000, cacheWrite: 0 });
  assert.deepEqual(anthropicUsage({}), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test('bridge reports a context overflow in Anthropic wording so the CLI compacts and retries', async t => {
  assert.equal(isContextOverflow(400, '{"error":{"code":"context_length_exceeded"}}', 'openai', 10), true);
  assert.equal(isContextOverflow(400, '{"error":{"message":"invalid request"}}', 'openrouter', 200_000), true);
  assert.equal(isContextOverflow(400, '{"error":{"message":"invalid request"}}', 'openrouter', 5_000), false);
  assert.equal(isContextOverflow(429, 'context_length_exceeded', 'openai', 10), false);
  const bridge = new ResponsesBridge(async () => new Response('{"error":{"code":"context_length_exceeded","message":"Your input exceeds the context window"}}', { status: 400 }));
  const origWarn = console.warn; console.warn = () => {}; t.after(() => { console.warn = origWarn; });
  const baseUrl = await bridge.start(); t.after(() => bridge.stop());
  const reg = bridge.register({ targetModel: 'gpt-6.2-sol', fast: false, effort: 'high', openaiApiKey: 'oa' }); t.after(() => reg.release());
  const res = await fetch(`${baseUrl}/v1/messages`, { method: 'POST', headers: { 'x-api-key': reg.key, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'x'.repeat(4000) }] }) });
  assert.equal(res.status, 400);
  const json = await res.json() as { error: { type: string; message: string } };
  assert.equal(json.error.type, 'invalid_request_error');
  assert.match(json.error.message, /^prompt is too long: \d+ tokens > \d+ maximum$/);
});

test('OpenRouter-routed models fail over to GPT 6.2 Sol on OpenAI when OpenRouter is out, but never on a plain bad request', async t => {
  const target = { targetModel: 'google/gemini-4-hydrogen', fast: false, effort: 'high', openaiApiKey: 'oa', openrouterApiKey: 'or' };
  const routes = resolveRoutes('claude-opus-5-5', target);
  assert.deepEqual(routes.map(r => [r.provider, r.model, !!r.failover]), [['openrouter', 'google/gemini-4-hydrogen', false], ['openai', FAILOVER_MODEL, true]]);
  assert.equal(failoverWorthy(402, ''), true);
  assert.equal(failoverWorthy(400, '{"error":"insufficient credits"}'), true);
  assert.equal(failoverWorthy(503, ''), true);
  assert.equal(failoverWorthy(400, '{"error":"invalid request"}'), false);

  let orStatus = 402;
  const seen: string[] = [];
  const bridge = new ResponsesBridge(async (url, init) => {
    const b = JSON.parse(String(init?.body)) as { model: string };
    seen.push(`${String(url).includes('openai') ? 'openai' : 'openrouter'}:${b.model}`);
    if (String(url).includes('openrouter')) return new Response('{"error":{"message":"x"}}', { status: orStatus });
    return new Response(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'from gpt' }] }], usage: { input_tokens: 3, output_tokens: 2 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const warns: unknown[][] = []; const ow = console.warn; console.warn = (...a: unknown[]) => { warns.push(a); }; t.after(() => { console.warn = ow; });
  const baseUrl = await bridge.start(); t.after(() => bridge.stop());
  const failovers: { from: string; to: string; status: number; helper?: string; unreachable?: boolean }[] = [];
  const post = async (tg: typeof target) => {
    const reg = bridge.register({ ...tg, onFailover: f => failovers.push(f) });
    try {
      const r = await fetch(`${baseUrl}/v1/messages`, { method: 'POST', headers: { 'x-api-key': reg.key, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }) });
      return { status: r.status, json: await r.json() as { content?: { text: string }[] } };
    } finally { reg.release(); }
  };
  const out = await post(target);
  assert.equal(out.status, 200);
  assert.equal(out.json.content![0].text, 'from gpt');
  assert.deepEqual(seen, ['openrouter:google/gemini-4-hydrogen', 'openai:gpt-6.2-sol']);
  assert.deepEqual(failovers, [{ from: 'google/gemini-4-hydrogen', to: 'gpt-6.2-sol', status: 402 }]);
  assert.ok(warns.some(w => w[0] === 'bridge_failover'));

  seen.length = 0; failovers.length = 0; orStatus = 400;
  const bad = await post(target);
  assert.equal(bad.status, 400);
  assert.deepEqual(seen, ['openrouter:google/gemini-4-hydrogen']);
  assert.deepEqual(failovers, []);

  seen.length = 0;
  const noOr = await post({ ...target, openrouterApiKey: undefined as unknown as string });
  assert.equal(noOr.status, 200);
  assert.deepEqual(seen, ['openai:gpt-6.2-sol']);
  assert.equal((failovers as { status: number }[])[0].status, 0);
  // A helper request names the helper; a network failure says OpenRouter could not be reached.
  seen.length = 0; orStatus = 500;
  const helperFailovers: { from: string; to: string; status: number; helper?: string; unreachable?: boolean }[] = [];
  const reg = bridge.register({ ...target, onFailover: f => helperFailovers.push(f) });
  try { await fetch(`${baseUrl}/v1/messages`, { method: 'POST', headers: { 'x-api-key': reg.key, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-helper-code-reviewer', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }) }).then(r => r.json()); } finally { reg.release(); }
  assert.deepEqual(helperFailovers, [{ from: 'google/gemini-4-hydrogen', to: 'gpt-6.2-sol', status: 500, helper: 'code-reviewer' }]);
});

test('runner uses the OpenAI credential for an OpenRouter model when the OpenRouter key is out of credit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-bridge-failover-'));
  const store = await StateStore.open(path.join(dir, 'state.json'));
  const cfg = loadConfig({ ...baseEnv, DATA_DIR: dir });
  const pool = new KeyPool(cfg, store, async () => ({ ok: true }));
  const orCred = pool.list().find(k => k.label === 'OpenRouter')!;
  await pool.failure(orCred.id, 'billing_error');
  const configs: { openai?: string; openrouter?: string }[] = [];
  const runner: Runner = { async run() { return { text: 'OK', session: 's', cumulativeCost: 0 }; } };
  const resilient = new ResilientRunner(cfg, store, c => { configs.push({ openai: c.openaiApiKey, openrouter: c.openrouterApiKey }); return runner; }, 0, pool);
  await resilient.run({ prompt: 'hi', cwd: dir, settings: { model: 'anthropic/claude-opus-5.5', effort: 'high', fast: false } }, () => {}, new AbortController());
  assert.deepEqual(configs, [{ openai: baseEnv.OPENAI_API_KEY, openrouter: undefined }]);
});

test('bridge route log records which upstream model answered a helper request, and rotates past its size cap', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-bridge-routes-'));
  const file = path.join(dir, 'routes.jsonl');
  const write = routeLogWriter(file, 400);
  const bridge = new ResponsesBridge(async () => new Response(JSON.stringify({ id: 'r1', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 3, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } }), write);
  const baseUrl = await bridge.start();
  t.after(() => bridge.stop());
  const reg = bridge.register({ targetModel: 'anthropic/claude-opus-5.5', fast: false, effort: 'high', openrouterApiKey: 'sk-or-v1-abcdefghijklmnopqrstuvwxyz', helpers: new Map([['researcher', { model: 'google/gemini-4-hydrogen' }]]) });
  t.after(() => reg.release());
  const res = await fetch(`${baseUrl}/v1/messages`, { method: 'POST', headers: { 'x-api-key': reg.key, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-helper-researcher', max_tokens: 2048, messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal(res.status, 200);
  await res.text();
  const lines = (await readFile(file, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].cliModel, 'claude-helper-researcher');
  assert.equal(lines[0].model, 'google/gemini-4-hydrogen');
  assert.equal(lines[0].provider, 'openrouter');
  assert.equal(lines[0].ok, true);
  assert.equal(JSON.stringify(lines).includes('sk-or-v1-'), false);
  for (let i = 0; i < 5; i++) write({ at: 'x', cliModel: 'c', provider: 'openai', model: 'm', ok: true, status: 200 });
  assert.ok((await stat(file)).size <= 400);
  assert.ok((await stat(file + '.1')).size > 0);
});

test('fix 1: a stream that ends without a terminal event is an error, never a clean end_turn; a complete one still succeeds', async t => {
  let complete = false;
  const bridge = new ResponsesBridge(async () => {
    const events: unknown[] = [{ type: 'response.output_text.delta', delta: 'Half an ans' }];
    if (complete) events.push({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 2, output_tokens: 3 } } });
    return new Response(events.map(e => 'data: ' + JSON.stringify(e)).join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });
  const origWarn = console.warn; console.warn = () => {}; t.after(() => { console.warn = origWarn; });
  const baseUrl = await bridge.start(); t.after(() => bridge.stop());
  const outcomes: boolean[] = [];
  const reg = bridge.register({ targetModel: 'anthropic/claude-opus-5.5', fast: false, effort: 'high', openrouterApiKey: 'sk-or-v1-abcdefghijklmnopqrstuvwxyz', onOutcome: o => outcomes.push(o.ok) });
  t.after(() => reg.release());
  const post = () => fetch(`${baseUrl}/v1/messages`, { method: 'POST', headers: { 'x-api-key': reg.key, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-opus-5-5', stream: true, max_tokens: 2048, messages: [{ role: 'user', content: 'hi' }] }) });
  const cut = await (await post()).text();
  assert.match(cut, /event: error/); assert.equal(cut.includes('message_stop'), false); assert.match(cut, /ended before the answer was complete/);
  complete = true;
  const whole = await (await post()).text();
  assert.match(whole, /"stop_reason":"end_turn"/); assert.match(whole, /message_stop/);
  assert.deepEqual(outcomes, [false, true]);
});

test('fix 6: the bridge refuses an oversized body with 413 before buffering it', async t => {
  let called = 0;
  const bridge = new ResponsesBridge(async () => { called++; return new Response('{}'); });
  const baseUrl = await bridge.start(); t.after(() => bridge.stop());
  const reg = bridge.register({ targetModel: 'gpt-6.2-sol', fast: false, effort: 'high', openaiApiKey: 'sk-test-abcdefghijklmnop' }); t.after(() => reg.release());
  const res = await fetch(`${baseUrl}/v1/messages`, { method: 'POST', headers: { 'x-api-key': reg.key, 'content-type': 'application/json', 'content-length': String(MAX_BRIDGE_BODY_BYTES + 1) }, body: 'x'.repeat(10), duplex: 'half' } as RequestInit).catch(e => e);
  if (res instanceof Response) assert.equal(res.status, 413);
  assert.equal(called, 0, 'no upstream call');
});
