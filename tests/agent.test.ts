import { HELPER_TOOL_NAMES } from '../src/helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SDKMessage, Options } from '@anthropic-ai/claude-agent-sdk';
import { agentEnvironment, ClaudeRunner, failoverNotice, type AgentEvent, type QueryFactory } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StateStore } from '../src/state.js';
import { ChatArchive } from '../src/chats.js';
import { SessionCatalog, SESSION_TOOL_NAMES } from '../src/sessions.js';
import { MEMORY_TOOL_NAMES } from '../src/memory-tools.js';
import { SteeringInput } from '../src/steering.js';
import { Automation } from '../src/automation.js';
import { ProjectCatalog } from '../src/projects.js';
import { PROJECT_TOOL_NAMES, type ProjectToolContext } from '../src/project-tools.js';

const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only-not-real' });

test('OAuth configuration uses Claude Code OAuth only and cannot be mixed with API-key routing', () => {
  const oauth = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', CLAUDE_CODE_OAUTH_TOKEN: 'test-oauth-token' });
  const env = agentEnvironment(oauth);
  assert.equal(oauth.apiKey, ''); assert.equal(oauth.oauthToken, 'test-oauth-token');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'test-oauth-token'); assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'api', CLAUDE_CODE_OAUTH_TOKEN: 'oauth' }), /exactly one/);
});

test('runner uses an open input stream for conversational steering', async () => {
  const make: QueryFactory = ({ prompt }) => {
    assert.notEqual(typeof prompt, 'string');
    return { async *[Symbol.asyncIterator]() { yield init as SDKMessage; yield result as unknown as SDKMessage; }, close() {} };
  };
  await new ClaudeRunner(config, make).run({ prompt: 'Hello', cwd: '/work' }, () => {}, new AbortController());
});

test('owner cancellation still reaches the isolated SDK attempt', async () => {
  const owner = new AbortController(); let cancelled = false;
  const make: QueryFactory = ({ options }) => ({ async *[Symbol.asyncIterator]() {
    yield init as SDKMessage;
    owner.abort(); cancelled = options.abortController!.signal.aborted;
    yield result as unknown as SDKMessage;
  }, close() { options.abortController!.abort(); } });
  await assert.rejects(new ClaudeRunner(config, make).run({ prompt: 'Work', cwd: '/work' }, () => {}, owner));
  assert.equal(cancelled, true);
});

test('ordinary assistant progress is emitted while raw reasoning and subagent text stay private', async () => {
  const events: AgentEvent[] = [];
  const assistant = { type: 'assistant', uuid: 'msg-1', session_id: 'session-1', parent_tool_use_id: null, message: { id: 'msg-1', model: config.model, content: [{ type: 'thinking', thinking: 'PRIVATE REASONING' }, { type: 'text', text: 'I found the totals; checking the dates next.' }, { type: 'tool_use', name: 'Read', id: 'tool-1', input: {} }] } };
  await new ClaudeRunner(config, factory([init, assistant, assistant, { ...assistant, parent_tool_use_id: 'subagent' }, result])).run({ prompt: 'Check bills', cwd: '/work' }, e => { events.push(e); }, new AbortController());
  // Text written next to a tool call was said before the tool answered: saved as interim, never a Telegram bubble.
  assert.equal(events.filter(e => e.type === 'commentary').length, 0);
  assert.equal(events.filter(e => e.type === 'interim').length, 1);
  assert.ok(JSON.stringify(events).includes('checking the dates')); assert.ok(!JSON.stringify(events).includes('PRIVATE REASONING'));
});

test('text without a tool call is still published; text before a tool never is (no "it failed" then "it worked")', async () => {
  const events: AgentEvent[] = [];
  const before = { type: 'assistant', uuid: 'a1', session_id: 'session-1', parent_tool_use_id: null, message: { id: 'a1', model: config.model, content: [{ type: 'text', text: 'The status tool is not available right now.' }, { type: 'tool_use', name: 'mcp__workspace__wa_status', id: 't1', input: {} }] } };
  const after = { type: 'assistant', uuid: 'a2', session_id: 'session-1', parent_tool_use_id: null, message: { id: 'a2', model: config.model, content: [{ type: 'text', text: 'WhatsApp is connected.' }] } };
  await new ClaudeRunner(config, factory([init, before, after, { ...result, result: 'WhatsApp is connected.' }])).run({ prompt: 'status', cwd: '/work' }, e => { events.push(e); }, new AbortController());
  const sent = events.filter(e => e.type === 'commentary').map(e => (e as { text: string }).text);
  assert.deepEqual(sent, ['WhatsApp is connected.']);
  assert.ok(!sent.some(t => /not available/.test(t)));
});
const init = { type: 'system', subtype: 'init', model: 'claude-opus-5-5', permissionMode: 'auto', effort: 'high', fast_mode_state: 'on',
  session_id: 'session-1', uuid: 'uuid-1', apiKeySource: 'env', claude_code_version: '2.1.314', cwd: '/work',
  tools: ['Bash', 'Read', 'Edit', 'Write'], mcp_servers: [], slash_commands: [], output_style: 'default', skills: [], plugins: [] };
const result = { type: 'result', subtype: 'success', is_error: false, duration_ms: 100, duration_api_ms: 90,
  num_turns: 1, result: 'Created hello.py', stop_reason: 'end_turn', total_cost_usd: 0.1,
  usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    server_tool_use: null, service_tier: 'standard', cache_creation: null, inference_geo: null, iterations: null, speed: 'standard' },
  modelUsage: {}, permission_denials: [], uuid: 'uuid-2', session_id: 'session-1' };

function factory(messages: unknown[], capture: (o: Options) => void = () => {}): QueryFactory {
  return ({ options }) => {
    capture(options);
    return { async *[Symbol.asyncIterator]() { for (const m of messages) yield m as SDKMessage; }, close() {} };
  };
}

test('project tools use normal auto permissions and pause execution while a real folder change is pending', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-agent-projects-')), store = await StateStore.open(path.join(dir, 'bot/state.json'));
  const catalog = new ProjectCatalog(dir, store); let pending = true, options!: Options;
  const projects: ProjectToolContext = { catalog, currentProject: 'default', pending: () => pending,
    requestSwitch: async () => {}, cancelSwitch: async () => {}, requestClose: async () => {}, requestPermanentDelete: async () => {} };
  await new ClaudeRunner({ ...config, dataDir: dir }, factory([init, result], o => { options = o; })).run({ prompt: 'Manage projects', cwd: '/work', projects }, () => {}, new AbortController());
  assert.ok(options.mcpServers!.projects); assert.ok(PROJECT_TOOL_NAMES.every(name => options.allowedTools!.includes(name)));
  const hook = options.hooks!.PreToolUse![0].hooks[0];
  const check = (tool_name: string) => hook({ hook_event_name: 'PreToolUse', tool_name, tool_input: {}, tool_use_id: 'change', session_id: 'session-1', transcript_path: '', cwd: '/work' }, undefined, { signal: new AbortController().signal });
  for (const name of ['Bash', 'Write', 'Edit', 'Agent', 'mcp__workspace__start_background_job', 'mcp__projects__create_project']) {
    const denied = await check(name); assert.equal((denied as any).hookSpecificOutput?.permissionDecision, 'deny');
  }
  for (const name of ['Read', 'mcp__projects__get_project', 'mcp__projects__list_project_files', 'mcp__projects__cancel_project_switch']) assert.deepEqual(await check(name), {});
  pending = false; assert.deepEqual(await check('Write'), {});
});

for (const resultBeforeSnapshot of [false, true]) test(`background helpers survive the parent reply and accept steering (completion result before snapshot: ${resultBeforeSnapshot})`, async () => {
  const steering = new SteeringInput(), events: AgentEvent[] = []; let closed = 0, completed = false;
  const make: QueryFactory = ({ prompt, options }) => {
    assert.equal(options.agentProgressSummaries, true);
    assert.ok(options.agents!['workspace-audit'].disallowedTools!.includes('Agent'), 'helpers can never start helpers');
    return { async *[Symbol.asyncIterator]() {
      const incoming = (prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
      const first = (await incoming.next()).value!; yield init as SDKMessage;
      yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'helper', run_id: 'run-1', task_type: 'local_agent', description: 'Audit files' }] } as unknown as SDKMessage;
      yield { ...result, result: 'Audit is running.', user_message_uuids: [first.uuid] } as unknown as SDKMessage;
      assert.equal(closed, 0); assert.equal(steering.accepting, true);
      const update = steering.add('Also check dates'); const next = (await incoming.next()).value!;
      yield { ...result, result: 'Checking dates too.', user_message_uuids: [next.uuid] } as unknown as SDKMessage;
      assert.equal(update.answered, true);
      yield { type: 'system', subtype: 'task_progress', task_id: 'helper', run_id: 'run-1', description: 'Audit files', summary: 'Checked dates; password: "do not show this"', usage: { total_tokens: 12, tool_uses: 1, duration_ms: 100 } } as unknown as SDKMessage;
      yield { type: 'system', subtype: 'task_notification', task_id: 'helper', run_id: 'run-1', status: 'completed', summary: 'Audit complete' } as unknown as SDKMessage;
      const empty = { type: 'system', subtype: 'background_tasks_changed', tasks: [] } as unknown as SDKMessage;
      if (!resultBeforeSnapshot) yield empty;
      completed = true;
      yield { ...result, result: 'Audit complete: dates verified.', origin: { kind: 'task-notification', runId: 'run-1' }, user_message_uuids: ['notification'] } as unknown as SDKMessage;
      if (resultBeforeSnapshot) yield empty;
    }, close() { closed++; } };
  };
  const answer = await new ClaudeRunner(config, make).run({ prompt: 'Audit files', cwd: '/work', steering }, e => { events.push(e); }, new AbortController());
  assert.equal(completed, true); assert.equal(closed, 1); assert.match(answer.text, /dates verified/);
  assert.ok(JSON.stringify(events).includes('Checked dates'));
  assert.ok(!JSON.stringify(events).includes('do not show this'));
  assert.equal(events.filter(e => e.type === 'usage').length, 3);
});

test('a helper completion cannot be consumed by an unrelated owner reply', async () => {
  const steering = new SteeringInput(); let handbackConsumed = false;
  const make: QueryFactory = ({ prompt }) => ({ async *[Symbol.asyncIterator]() {
    const incoming = (prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
    const first = (await incoming.next()).value!; yield init as SDKMessage;
    yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'audit', run_id: 'run-1', task_type: 'local_agent', description: 'Audit' }] } as unknown as SDKMessage;
    yield { ...result, result: 'Helper is running.', origin: { kind: 'human' }, user_message_uuids: [first.uuid] } as unknown as SDKMessage;
    const update = steering.add('Quote the helper result when it arrives.'); const next = (await incoming.next()).value!;
    yield { type: 'system', subtype: 'task_notification', task_id: 'audit', run_id: 'run-1', status: 'completed', summary: 'Report delivered by SubagentHandback.' } as unknown as SDKMessage;
    yield { type: 'system', subtype: 'background_tasks_changed', tasks: [] } as unknown as SDKMessage;
    yield { ...result, result: 'I will quote it once its report arrives.', origin: { kind: 'human' }, user_message_uuids: [next.uuid] } as unknown as SDKMessage;
    assert.equal(update.answered, true); assert.equal(steering.accepting, true);
    handbackConsumed = true;
    yield { ...result, result: 'Verified marker: VERIFY_WEEKLY_42', origin: { kind: 'peer', from: 'audit', senderTaskId: 'audit' } } as unknown as SDKMessage;
  }, close() {} });
  const answer = await new ClaudeRunner(config, make).run({ prompt: 'Audit', cwd: '/work', steering }, () => {}, new AbortController());
  assert.equal(handbackConsumed, true); assert.match(answer.text, /VERIFY_WEEKLY_42/);
});

for (const kind of ['peer', 'task-notification'] as const) test(`a ${kind} completion drains only its own native helper`, async () => {
  let delivered = 0;
  const origin = (id: string) => kind === 'peer' ? { kind, from: id, senderTaskId: id } : { kind, runId: 'run-' + id };
  const messages = [init,
    { type: 'system', subtype: 'background_tasks_changed', tasks: ['a', 'b'].map(id => ({ task_id: id, run_id: 'run-' + id, task_type: 'local_agent', description: 'Audit ' + id })) },
    { ...result, result: 'Both audits are running.', origin: { kind: 'human' } },
    ...['a', 'b'].map(id => ({ type: 'system', subtype: 'task_notification', task_id: id, run_id: 'run-' + id, status: 'completed', summary: 'Audit done' })),
    { type: 'system', subtype: 'background_tasks_changed', tasks: [] },
  ];
  const make: QueryFactory = () => ({ async *[Symbol.asyncIterator]() {
    for (const event of messages) yield event as SDKMessage;
    for (const id of ['a', 'b']) { delivered++; yield { ...result, result: 'Audit ' + id + ' report', origin: origin(id) } as unknown as SDKMessage; }
  }, close() {} });
  const answer = await new ClaudeRunner(config, make).run({ prompt: 'Run two audits', cwd: '/work' }, () => {}, new AbortController());
  assert.equal(delivered, 2); assert.equal(answer.text, 'Audit b report');
});

test('ambient watchers never hold the owner turn open and a dropped helper stream is not reported complete', async () => {
  const ambient = { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'watcher', task_type: 'local_bash', description: 'Watcher', ambient: true }] };
  assert.equal((await new ClaudeRunner(config, factory([init, ambient, result])).run({ prompt: 'Hello', cwd: '/work' }, () => {}, new AbortController())).text, result.result);
  const active = { ...ambient, tasks: [{ task_id: 'audit', task_type: 'local_agent', description: 'Audit' }] };
  await assert.rejects(new ClaudeRunner(config, factory([init, active, result])).run({ prompt: 'Audit', cwd: '/work' }, () => {}, new AbortController()), /background work.*ended|ended.*background work/i);
});

test('late steering survives the first result and finishes in the same SDK conversation', async () => {
  const steering = new SteeringInput(); let sends = 0; let closed = 0; const events: AgentEvent[] = [];
  const make: QueryFactory = ({ prompt }) => ({ async *[Symbol.asyncIterator]() {
    assert.notEqual(typeof prompt, 'string'); const incoming = (prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
    const first = (await incoming.next()).value!; sends++; yield init as SDKMessage;
    const release = steering.reserve(); assert.ok(release);
    const update = steering.add('Use CSV instead'); release();
    yield { ...result, user_message_uuids: [first.uuid], queued_turn_count: 1 } as unknown as SDKMessage;
    const second = (await incoming.next()).value!; sends++; assert.equal(second.uuid, update.id); assert.equal(second.priority, 'next');
    yield { ...result, uuid: 'result-two', result: 'CSV ready', user_message_uuids: [second.uuid], total_cost_usd: 0.15, queued_turn_count: 0 } as unknown as SDKMessage;
  }, close() { closed++; } });
  const output = await new ClaudeRunner(config, make).run({ prompt: 'Make Excel', cwd: '/work', steering }, e => { events.push(e); }, new AbortController());
  assert.equal(output.text, 'CSV ready'); assert.equal(sends, 2); assert.equal(closed, 1); assert.equal(steering.messages[0].answered, true);
  assert.deepEqual(events.filter(e => e.type === 'usage').map(e => e.cost), [0.1, 0.15]);
});

test('a result that keeps the turn open reports why, without any message text', async () => {
  const steering = new SteeringInput(); const events: AgentEvent[] = [];
  const make: QueryFactory = ({ prompt }) => ({ async *[Symbol.asyncIterator]() {
    const incoming = (prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
    const first = (await incoming.next()).value!; yield init as SDKMessage;
    // An owner follow-up arrives after the first turn started; the result answers only the first prompt.
    const release = steering.reserve()!; const later = steering.add('private follow-up'); release();
    yield { ...result, result: 'Private answer', user_message_uuids: [first.uuid] } as unknown as SDKMessage;
    await incoming.next();
    yield { ...result, uuid: 'result-two', result: 'Private second answer', user_message_uuids: [later.id] } as unknown as SDKMessage;
  }, close() {} });
  const output = await new ClaudeRunner(config, make).run({ prompt: 'Private request', cwd: '/work', steering }, e => { events.push(e); }, new AbortController());
  assert.equal(output.text, 'Private second answer');
  const held = events.filter(e => e.type === 'held_open');
  assert.deepEqual(held, [{ type: 'held_open', initialAnswered: true, helpers: 0, unanswered: 1, preparing: 0, ackIds: 1, initialInAck: true }]);
  assert.doesNotMatch(JSON.stringify(held), /Private/);
});

test('a steer folded into the first turn also acknowledges the first prompt and closes the turn', async () => {
  const steering = new SteeringInput(); const events: AgentEvent[] = [];
  const make: QueryFactory = ({ prompt }) => ({ async *[Symbol.asyncIterator]() {
    const incoming = (prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
    await incoming.next(); yield init as SDKMessage;
    const release = steering.reserve()!; const folded = steering.add('also add totals'); release();
    // The SDK reports only the latest consumed uuid for a folded turn.
    yield { ...result, result: 'Done with totals', user_message_uuids: [folded.id] } as unknown as SDKMessage;
  }, close() {} });
  const output = await new ClaudeRunner(config, make).run({ prompt: 'Make the sheet', cwd: '/work', steering }, e => { events.push(e); }, new AbortController());
  assert.equal(output.text, 'Done with totals');
  assert.equal(steering.accepting, false);
  assert.deepEqual(events.filter(e => e.type === 'held_open'), []);
});

test('a helper hand-back consumed by a later non-notification result stops holding the turn open', async () => {
  const steering = new SteeringInput();
  const make: QueryFactory = ({ prompt }) => ({ async *[Symbol.asyncIterator]() {
    const incoming = (prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
    const first = (await incoming.next()).value!; yield init as SDKMessage;
    yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'audit', run_id: 'run-1', task_type: 'local_agent', description: 'Audit' }] } as unknown as SDKMessage;
    yield { ...result, result: 'Helper is running.', origin: { kind: 'human' }, user_message_uuids: [first.uuid] } as unknown as SDKMessage;
    const update = steering.add('Status?'); const next = (await incoming.next()).value!;
    yield { type: 'system', subtype: 'task_notification', task_id: 'audit', run_id: 'run-1', status: 'completed', summary: 'Audit done' } as unknown as SDKMessage;
    yield { type: 'system', subtype: 'background_tasks_changed', tasks: [] } as unknown as SDKMessage;
    // This turn was already running when the hand-back was queued.
    yield { ...result, uuid: 'r2', result: 'Still waiting for the audit.', origin: { kind: 'human' }, user_message_uuids: [next.uuid] } as unknown as SDKMessage;
    assert.equal(update.answered, true); assert.equal(steering.accepting, true);
    // The SDK folds the hand-back into a later turn whose origin is not task-notification.
    yield { ...result, uuid: 'r3', result: 'Audit report: all good', origin: { kind: 'human' } } as unknown as SDKMessage;
  }, close() {} });
  const answer = await new ClaudeRunner(config, make).run({ prompt: 'Audit', cwd: '/work', steering }, () => {}, new AbortController());
  assert.equal(answer.text, 'Audit report: all good'); assert.equal(steering.accepting, false);
});

const fastIdle = { answerMs: 20, helperMs: 80 };
const forever = () => new Promise<never>(() => {});

test('idle watchdog closes a silent turn after the answer when a helper never reports, and says so', async () => {
  const events: AgentEvent[] = []; const steering = new SteeringInput();
  const make: QueryFactory = ({ prompt }) => ({ async *[Symbol.asyncIterator]() {
    const incoming = (prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
    const first = (await incoming.next()).value!; yield init as SDKMessage;
    yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'audit', run_id: 'run-1', task_type: 'local_agent', description: 'Audit' }] } as unknown as SDKMessage;
    yield { ...result, result: 'Main answer', user_message_uuids: [first.uuid] } as unknown as SDKMessage;
    await forever(); // The SDK goes silent and never ends the stream.
  }, close() {} });
  const started = Date.now();
  const output = await new ClaudeRunner(config, make, fastIdle).run({ prompt: 'Audit', cwd: '/work', steering }, e => { events.push(e); }, new AbortController());
  assert.equal(output.text, 'Main answer'); assert.equal(steering.accepting, false);
  assert.ok(Date.now() - started >= fastIdle.helperMs, 'pending helpers get the longer wait');
  assert.deepEqual(events.filter(e => e.type === 'idle_closed'), [{ type: 'idle_closed', helpers: 1 }]);
  assert.ok(events.some(e => e.type === 'notice' && /did not report back/.test(e.text)));
  assert.ok(!events.some(e => e.type === 'commentary' && /did not report back/.test(e.text)), 'the notice is not an answer bubble');
});

test('a foreground task (long Bash or MCP call) never holds the turn open after the answer (W48-06)', async () => {
  const events: AgentEvent[] = []; const steering = new SteeringInput();
  const make: QueryFactory = ({ prompt }) => ({ async *[Symbol.asyncIterator]() {
    const incoming = (prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
    const first = (await incoming.next()).value!; yield init as SDKMessage;
    yield { type: 'system', subtype: 'task_started', task_id: 'bash-1', run_id: 'run-1', task_type: 'local_bash', description: 'python make_payment.py', is_backgrounded: false } as unknown as SDKMessage;
    yield { type: 'system', subtype: 'task_notification', task_id: 'bash-1', run_id: 'run-1', status: 'completed', summary: 'done' } as unknown as SDKMessage;
    yield { ...result, result: 'Voucher ready', origin: { kind: 'human' }, user_message_uuids: [first.uuid] } as unknown as SDKMessage;
    await forever(); // The SDK stays silent after the answer.
  }, close() {} });
  const started = Date.now();
  const output = await new ClaudeRunner(config, make, fastIdle).run({ prompt: 'Make voucher', cwd: '/work', steering }, e => { events.push(e); }, new AbortController());
  assert.equal(output.text, 'Voucher ready');
  assert.ok(Date.now() - started < fastIdle.helperMs, 'no helper wait for a foreground task');
  assert.ok(!events.some(e => e.type === 'notice'), 'no false helper notice');
  assert.ok(!events.some(e => e.type === 'helpers' && e.count > 0));
});

test('idle watchdog never closes a task that is waiting for a plan approval', async () => {
  const events: AgentEvent[] = []; let options!: Options;
  const make: QueryFactory = request => { options = request.options; return { async *[Symbol.asyncIterator]() {
    const incoming = (request.prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
    const first = (await incoming.next()).value!; yield init as SDKMessage;
    yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'audit', run_id: 'run-1', task_type: 'local_agent', description: 'Audit' }] } as unknown as SDKMessage;
    yield { ...result, result: 'Plan drafted', user_message_uuids: [first.uuid] } as unknown as SDKMessage;
    // The approval prompt stays open longer than both idle limits.
    const decision = await options.canUseTool!('ExitPlanMode', { plan: 'Step 1' }, { signal: new AbortController().signal, toolUseID: 't', requestId: 'r' });
    assert.equal(decision?.behavior, 'allow');
    yield { type: 'system', subtype: 'task_notification', task_id: 'audit', run_id: 'run-1', status: 'completed', summary: 'done' } as unknown as SDKMessage;
    yield { type: 'system', subtype: 'background_tasks_changed', tasks: [] } as unknown as SDKMessage;
    yield { ...result, uuid: 'r2', result: 'Approved and done', origin: { kind: 'task-notification', runId: 'run-1' } } as unknown as SDKMessage;
  }, close() {} }; };
  const output = await new ClaudeRunner(config, make, fastIdle).run({ prompt: 'Plan it', cwd: '/work',
    planApproval: () => new Promise(resolve => setTimeout(() => resolve({ approved: true }), fastIdle.helperMs * 3)) }, e => { events.push(e); }, new AbortController());
  assert.equal(output.text, 'Approved and done');
  assert.deepEqual(events.filter(e => e.type === 'idle_closed'), []);
});

test('idle watchdog never closes while an owner message is unanswered or the main turn is still running', async () => {
  const steering = new SteeringInput(); const events: AgentEvent[] = [];
  const make: QueryFactory = ({ prompt }) => ({ async *[Symbol.asyncIterator]() {
    const incoming = (prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
    const first = (await incoming.next()).value!; yield init as SDKMessage;
    const release = steering.reserve()!; const later = steering.add('one more thing'); release();
    yield { ...result, result: 'First answer', user_message_uuids: [first.uuid] } as unknown as SDKMessage;
    await new Promise(resolve => setTimeout(resolve, 60)); // Silent, but the owner message is still pending.
    await incoming.next();
    yield { type: 'stream_event', parent_tool_use_id: null, session_id: 'session-1', uuid: 's1', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } } as unknown as SDKMessage;
    await new Promise(resolve => setTimeout(resolve, 60)); // A long tool run inside the open main turn.
    yield { ...result, uuid: 'r2', result: 'Second answer', user_message_uuids: [later.id] } as unknown as SDKMessage;
  }, close() {} });
  const output = await new ClaudeRunner(config, make, fastIdle).run({ prompt: 'Start', cwd: '/work', steering }, e => { events.push(e); }, new AbortController());
  assert.equal(output.text, 'Second answer'); assert.deepEqual(events.filter(e => e.type === 'idle_closed'), []);
});

test('a notification-only completion cannot finish the pending human turn', async () => {
  const make: QueryFactory = ({ prompt }) => ({ async *[Symbol.asyncIterator]() {
    const incoming = (prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
    const first = (await incoming.next()).value!; yield init as SDKMessage;
    yield { ...result, origin: { kind: 'task-notification' }, result: '', user_message_uuids: ['background-only'] } as unknown as SDKMessage;
    yield { ...result, uuid: 'human-reply', result: 'Your job is still running.', user_message_uuids: [first.uuid] } as unknown as SDKMessage;
  }, close() {} });
  const answer = await new ClaudeRunner(config, make).run({ prompt: 'Kam ho rha h?', cwd: '/work' }, () => {}, new AbortController());
  assert.equal(answer.text, 'Your job is still running.');
});

test('a merged notification placeholder triggers one same-session response correction without replaying actions', async () => {
  const steering = new SteeringInput(); const seen: AgentEvent[] = []; let options!: Options;
  const make: QueryFactory = request => { options = request.options; return { async *[Symbol.asyncIterator]() {
    const incoming = (request.prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
    const first = (await incoming.next()).value!; yield init as SDKMessage;
    const owner = steering.add('Kam ho rha h?'); const sent = (await incoming.next()).value!; assert.equal(sent.uuid, owner.id);
    yield { type: 'assistant', parent_tool_use_id: null, uuid: 'placeholder', session_id: 'session-1', message: { id: 'placeholder', model: config.model, content: [{ type: 'text', text: 'No response requested.' }] } } as unknown as SDKMessage;
    yield { ...result, result: 'No response requested.', origin: { kind: 'task-notification' }, user_message_uuids: [first.uuid, owner.id] } as unknown as SDKMessage;
    assert.equal(owner.answered, undefined);
    const reminder = (await incoming.next()).value!;
    assert.equal(reminder.isSynthetic, true); assert.equal(reminder.client_composed, true); assert.equal(reminder.origin, undefined);
    assert.match(String(reminder.message.content), /do not repeat completed actions/i);
    const hook = options.hooks!.PreToolUse![0].hooks[0];
    const permission = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {}, tool_use_id: 'unsafe', session_id: 'session-1', transcript_path: '', cwd: '/work' }, undefined, { signal: new AbortController().signal });
    assert.equal((permission as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision, 'deny');
    yield { ...result, uuid: 'fixed', result: 'Haan, job is running. The last check was successful.', user_message_uuids: [reminder.uuid] } as unknown as SDKMessage;
  }, close() {} }; };
  const answer = await new ClaudeRunner(config, make).run({ prompt: 'Monitor job', cwd: '/work', steering }, e => { seen.push(e); }, new AbortController());
  assert.match(answer.text, /job is running/); assert.equal(steering.messages[0].answered, true);
  assert.ok(!seen.some(e => e.type === 'commentary' && /No response requested/.test(e.text)));
});

test('repeated empty human completions fail clearly instead of silently consuming the instruction', async () => {
  const make: QueryFactory = ({ prompt }) => ({ async *[Symbol.asyncIterator]() {
    const incoming = (prompt as AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>)[Symbol.asyncIterator]();
    const first = (await incoming.next()).value!; yield init as SDKMessage;
    yield { ...result, result: 'No response requested.', user_message_uuids: [first.uuid] } as unknown as SDKMessage;
    const reminder = (await incoming.next()).value!;
    yield { ...result, uuid: 'empty-twice', result: '', user_message_uuids: [reminder.uuid] } as unknown as SDKMessage;
  }, close() {} });
  await assert.rejects(new ClaudeRunner(config, make).run({ prompt: 'Please answer', cwd: '/work' }, () => {}, new AbortController()), /did not answer|unanswered/i);
});

test('a failed input preparation racing with the last result cannot leave the conversation open', async () => {
  const steering = new SteeringInput(); const settled = steering.settled.bind(steering); let raced = false;
  steering.settled = async signal => { await settled(signal); if (!raced) { raced = true; queueMicrotask(() => { const release = steering.reserve()!; setTimeout(release, 10); }); } };
  await new ClaudeRunner(config, factory([init, result])).run({ prompt: 'Task', cwd: '/work', steering }, () => {}, new AbortController());
  assert.equal(steering.accepting, false);
});

test('Claude-only: a non-Claude model id from old settings never reaches the SDK; the default Claude model runs', async () => {
  for (const model of ['grok-4.7', 'openai/gpt-6.2-sol', 'gemini-4-neon', 'MiniMax-M3.1-Flash', 'anthropic/claude-opus-5.5']) {
    let options!: Options;
    const output = await new ClaudeRunner(config, factory([init, result], o => { options = o; })).run({ prompt: 'x', cwd: '/work', settings: { model, effort: 'high', fast: true } }, () => {}, new AbortController());
    assert.equal(options.model, config.model); assert.equal(options.model, 'claude-opus-5-5'); assert.equal(options.effort, 'high');
    assert.equal(output.text, result.result);
  }
});

test('a plan-mode request starts the SDK in plan mode and the init guard follows the requested mode', async () => {
  let options!: Options;
  const planned = await new ClaudeRunner(config, factory([{ ...init, permissionMode: 'plan' }, result], o => { options = o; })).run({ prompt: 'x', cwd: '/work', planMode: true }, () => {}, new AbortController());
  assert.equal(options.permissionMode, 'plan'); assert.equal(planned.text, result.result);
  await assert.rejects(new ClaudeRunner(config, factory([init, result])).run({ prompt: 'x', cwd: '/work', planMode: true }, () => {}, new AbortController()), /configuration/i);
  await assert.rejects(new ClaudeRunner(config, factory([{ ...init, permissionMode: 'plan' }, result])).run({ prompt: 'x', cwd: '/work' }, () => {}, new AbortController()), /configuration/i);
});

test('runner passes exact requested settings, resume, limits and the full child environment minus the bot token name, DATA_DIR and NODE_ENV', async () => {
  const events: AgentEvent[] = [];
  let options!: Options;
  const runner = new ClaudeRunner(config, factory([init, result], o => { options = o; }));
  const saved = { DATA_DIR: process.env.DATA_DIR, NODE_ENV: process.env.NODE_ENV, TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN, R2_PASSTHROUGH: process.env.R2_PASSTHROUGH };
  Object.assign(process.env, { DATA_DIR: '/data', NODE_ENV: 'production', TELEGRAM_BOT_TOKEN: config.token, R2_PASSTHROUGH: 'kept' });
  let output;
  try { output = await runner.run({ prompt: 'Write code', cwd: '/work', session: 'old-session' }, e => { events.push(e); }, new AbortController()); }
  finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  // Owner decision (ab3efb7): full access, so every other variable passes through.
  assert.equal(options.env?.R2_PASSTHROUGH, 'kept'); assert.equal(options.env?.PATH, process.env.PATH);
  // R2-1: the token only under a non-standard name (no accidental getUpdates poller), no live DATA_DIR, no NODE_ENV=production.
  assert.ok('TELEGRAM_BOT_TOKEN' in options.env! && options.env!.TELEGRAM_BOT_TOKEN === undefined, 'TELEGRAM_BOT_TOKEN is removed');
  assert.ok(options.env?.MYRA_TELEGRAM_BOT_TOKEN === config.token, 'the bot token is exposed as MYRA_TELEGRAM_BOT_TOKEN');
  assert.ok(options.env!.DATA_DIR === undefined && options.env!.NODE_ENV === undefined, 'DATA_DIR and NODE_ENV are removed');
  assert.ok(!Object.entries(options.env!).some(([k, v]) => k !== 'MYRA_TELEGRAM_BOT_TOKEN' && v === config.token), 'no other variable carries the bot token');
  assert.match((options.systemPrompt as { append: string }).append, /MYRA_TELEGRAM_BOT_TOKEN.*never call getUpdates, setWebhook/);
  assert.match((options.systemPrompt as { append: string }).append, /render_env_change/);
  assert.equal(options.model, 'claude-opus-5-5');
  assert.deepEqual(options.settings, { fastMode: true });
  assert.equal(options.includePartialMessages, true);
  assert.equal(options.effort, 'high');
  assert.equal(options.permissionMode, 'auto');
  assert.equal(options.resume, 'old-session');
  assert.equal(options.maxBudgetUsd, undefined);
  assert.equal(options.maxTurns, 50);
  assert.equal(options.allowDangerouslySkipPermissions, undefined);
  assert.equal(options.env?.ANTHROPIC_API_KEY, 'test-only-not-real');
  assert.equal(options.env?.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.strictMcpConfig, true);
  assert.equal(output!.text, 'Created hello.py');
  assert.equal(output!.session, 'session-1');
  assert.ok(events.some(e => e.type === 'session' && e.id === 'session-1'));
});

test('runner rejects model or permission fallback and incomplete streams', async () => {
  for (const changed of [{ model: 'claude-sonnet-5' }, { permissionMode: 'default' }, { effort: 'low' }]) {
    const runner = new ClaudeRunner(config, factory([{ ...init, ...changed }, result]));
    await assert.rejects(runner.run({ prompt: 'x', cwd: '/work' }, () => {}, new AbortController()), /configuration/i);
  }
  await assert.rejects(new ClaudeRunner(config, factory([init])).run({ prompt: 'x', cwd: '/work' }, () => {}, new AbortController()), /result/i);
});

test('plan mode is the only permission change that keeps the job alive', async () => {
  const status = (permissionMode: string) => ({ type: 'system', subtype: 'status', status: null, permissionMode, session_id: 'session-1', uuid: 'status-' + permissionMode });
  const planned = new ClaudeRunner(config, factory([init, status('plan'), status('auto'), result]));
  assert.equal((await planned.run({ prompt: 'x', cwd: '/work' }, () => {}, new AbortController())).text, result.result);
  for (const mode of ['bypassPermissions', 'acceptEdits', 'default', 'dontAsk']) {
    const runner = new ClaudeRunner(config, factory([init, status('plan'), status(mode), result]));
    await assert.rejects(runner.run({ prompt: 'x', cwd: '/work' }, () => {}, new AbortController()), /changed away from auto/i);
  }
});

test('runner reports SDK failures without exposing raw error text', async () => {
  const seen: AgentEvent[] = [];
  const failure = { ...result, subtype: 'error_during_execution', is_error: true, errors: ['secret-value'], result: undefined };
  await assert.rejects(new ClaudeRunner(config, factory([init, failure])).run({ prompt: 'x', cwd: '/work' }, e => { seen.push(e); }, new AbortController()), /error_during_execution/);
  assert.ok(seen.some(e => e.type === 'usage' && e.cost === 0.1));
});

test('a run that hits MAX_TURNS says so plainly instead of blaming account access', async () => {
  const hit = { ...result, subtype: 'error_max_turns', is_error: true, errors: [], result: undefined };
  await assert.rejects(new ClaudeRunner(config, factory([init, hit])).run({ prompt: 'x', cwd: '/work' }, () => {}, new AbortController()),
    (error: Error) => new RegExp(`all ${config.maxTurns} steps allowed \\(MAX_TURNS\\)`).test(error.message) && !/account access/.test(error.message));
});

test('synthetic API failures report authentication or billing instead of a false model change, and keep accounting', async () => {
  for (const [error, text, expected] of [
    ['authentication_failed', 'private upstream error', /API key.*rejected/i],
    ['billing_error', 'private upstream error', /billing|credit/i],
    ['invalid_request', 'Your credit balance is too low to access the Anthropic API.', /credit/i],
    ['rate_limit', 'private upstream error', /rate limit/i],
    [undefined, 'private upstream error', /API request failed/i],
  ] as const) {
    const seen: AgentEvent[] = [];
    const synthetic = { type: 'assistant', error, parent_tool_use_id: null, session_id: 'session-1', uuid: 'synthetic',
      message: { id: 'error-message', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }], usage: result.usage } };
    const failedResult = { ...result, subtype: 'error_during_execution', is_error: true, errors: ['private upstream error'] };
    await assert.rejects(new ClaudeRunner(config, factory([init, synthetic, failedResult])).run({ prompt: 'x', cwd: '/work' }, e => { seen.push(e); }, new AbortController()),
      e => e instanceof Error && expected.test(e.message) && !e.message.includes('private upstream error') && !e.message.includes('model changed'));
    assert.ok(seen.some(e => e.type === 'usage' && e.cost === 0.1));
  }
});

test('SDK stream errors after a synthetic error retain the safe root cause', async () => {
  const makeQuery: QueryFactory = () => ({ async *[Symbol.asyncIterator]() {
    yield init as SDKMessage;
    yield { type: 'assistant', error: 'authentication_failed', parent_tool_use_id: null,
      message: { model: '<synthetic>', content: [] }, session_id: 'session-1' } as unknown as SDKMessage;
    throw new Error('private raw SDK error');
  }, close() {} });
  await assert.rejects(new ClaudeRunner(config, makeQuery).run({ prompt: 'x', cwd: '/work' }, () => {}, new AbortController()), /API key.*rejected/i);
});

test('streaming records actual output counts without forwarding hidden reasoning', async () => {
  const seen: AgentEvent[] = [];
  const frame = (event: unknown) => ({ type: 'stream_event', session_id: 'session-1', parent_tool_use_id: null, uuid: 'frame', event });
  const messages = [init,
    frame({ type: 'message_start', message: { id: 'msg-real', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 1, speed: 'fast' } } }),
    frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'PRIVATE REASONING' } }),
    frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 123 } }),
    { ...result, fast_mode_state: 'on' }];
  await new ClaudeRunner(config, factory(messages)).run({ prompt: 'x', cwd: '/work' }, e => { seen.push(e); }, new AbortController());
  assert.ok(seen.some(e => e.type === 'step' && e.complete && e.usage.output_tokens === 123 && e.usage.speed === 'fast'));
  assert.ok(!JSON.stringify(seen).includes('PRIVATE REASONING'));
});

test('unresolved prompts deny instead of disabling auto safeguards', async () => {
  let options!: Options;
  await new ClaudeRunner(config, factory([init, result], o => { options = o; })).run({ prompt: 'x', cwd: '/work' }, () => {}, new AbortController());
  const decision = await options.canUseTool!('Bash', { command: 'anything' }, { signal: new AbortController().signal, toolUseID: '1', requestId: '1' });
  assert.equal(decision?.behavior, 'deny');
});

test('ExitPlanMode waits for the owner: approval switches back to auto, rejection returns the feedback', async () => {
  const asked: string[] = []; const decisions = [{ approved: true as const }, { approved: false as const, feedback: 'Use CSV, not Excel' }, { approved: false as const }];
  let options!: Options;
  await new ClaudeRunner(config, factory([init, result], o => { options = o; })).run({ prompt: 'x', cwd: '/work',
    planApproval: async plan => { asked.push(plan); return decisions.shift()!; } }, () => {}, new AbortController());
  const ask = async () => (await options.canUseTool!('ExitPlanMode', { plan: '1. Read bills\n2. Build sheet' }, { signal: new AbortController().signal, toolUseID: '1', requestId: '1' })) as { behavior: string; message?: string; updatedPermissions?: unknown };
  const approved = await ask();
  assert.equal(approved.behavior, 'allow');
  assert.deepEqual(approved.updatedPermissions, [{ type: 'setMode', mode: 'auto', destination: 'session' }]);
  const rejected = await ask();
  assert.equal(rejected.behavior, 'deny'); assert.match(rejected.message ?? '', /Use CSV, not Excel/);
  const kept = await ask();
  assert.equal(kept.behavior, 'deny'); assert.match(kept.message ?? '', /keep planning/i);
  assert.deepEqual(asked, ['1. Read bills\n2. Build sheet', '1. Read bills\n2. Build sheet', '1. Read bills\n2. Build sheet']);
  // Without an owner channel (scheduled runs), the plan is never auto-approved.
  await new ClaudeRunner(config, factory([init, result], o => { options = o; })).run({ prompt: 'x', cwd: '/work' }, () => {}, new AbortController());
  assert.equal((await ask()).behavior, 'deny');
});

test('runner rejects a main-agent model change after initialization', async () => {
  const changed = { type: 'assistant', parent_tool_use_id: null, message: {
    id: 'msg-test', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [],
    stop_reason: 'end_turn', stop_sequence: null, usage: result.usage,
  }, session_id: 'session-1', uuid: 'uuid-3' };
  await assert.rejects(new ClaudeRunner(config, factory([init, changed, result])).run({ prompt: 'x', cwd: '/work' }, () => {}, new AbortController()), /model/i);
});

test('only registered session and enabled memory tools receive automatic approval', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-agent-tools-'));
  const store = await StateStore.open(path.join(dataDir, 'state.json'));
  const sessions = new SessionCatalog(store, new ChatArchive(path.join(dataDir, 'chats'), []), []);
  for (const memoryEnabled of [true, false]) {
    let options!: Options;
    await new ClaudeRunner({ ...config, dataDir }, factory([init, result], o => { options = o; }))
      .run({ prompt: 'x', cwd: '/work', sessions, memoryEnabled }, () => {}, new AbortController());
    assert.ok(options.mcpServers!.sessions);
    assert.equal(Boolean(options.mcpServers!.memory), memoryEnabled);
    // The built-in workspace-audit helper always exists, so the helper library tools are always approved too.
    const expected = [...HELPER_TOOL_NAMES, ...SESSION_TOOL_NAMES, ...(memoryEnabled ? MEMORY_TOOL_NAMES : [])];
    assert.ok(options.mcpServers!.helpers);
    assert.deepEqual(options.allowedTools, expected);
    const toolOptions = { signal: new AbortController().signal, toolUseID: '1', requestId: '1' };
    for (const name of expected) assert.equal((await options.canUseTool!(name, {}, toolOptions))?.behavior, 'allow');
    for (const name of ['Bash', 'mcp__sessions__delete_all', ...(memoryEnabled ? [] : MEMORY_TOOL_NAMES)]) {
      assert.equal((await options.canUseTool!(name, {}, toolOptions))?.behavior, 'deny');
    }
  }
});

test('background script execution stays available but never receives a blanket permission bypass', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'background-permission-')); const store = await StateStore.open(path.join(root, 'state.json'));
  let options!: Options;
  await new ClaudeRunner(config, factory([init, result], o => { options = o; })).run({ prompt: 'Monitor work', cwd: root, workspace: { root, project: 'default', automation: new Automation(store), deliver: async () => {}, backup: async () => {} } }, () => {}, new AbortController());
  assert.ok(!options.allowedTools!.includes('mcp__workspace__start_background_job'));
  assert.ok(options.allowedTools!.includes('mcp__workspace__read_background_job'));
  assert.equal(options.permissionMode, 'auto');
  const decision = await options.canUseTool!('mcp__workspace__start_background_job', { script: 'monitor.py' }, { signal: new AbortController().signal, toolUseID: 'bg', requestId: 'bg' });
  assert.equal(decision?.behavior, 'deny'); assert.equal(options.allowDangerouslySkipPermissions, undefined);
  await options.canUseTool!('Bash', { command: 'denied command' }, { signal: new AbortController().signal, toolUseID: 'shell', requestId: 'shell' });
  const hook = options.hooks!.PreToolUse![0].hooks[0];
  const denied = await hook({ hook_event_name: 'PreToolUse', tool_name: 'mcp__workspace__start_background_job', tool_input: {}, tool_use_id: 'bypass', session_id: 'session-1', transcript_path: '', cwd: root }, undefined, { signal: new AbortController().signal });
  assert.equal((denied as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision, 'deny');
});


test('structured safety refusal and SDK fallback stop cleanly without accepting another model or leaking provider explanation', async () => {
  for (const frame of [
    { type: 'system', subtype: 'model_refusal_fallback', scope: 'session', original_model: config.model, fallback_model: 'claude-sonnet-5-5', api_refusal_category: 'cyber', api_refusal_explanation: 'PRIVATE DETAIL', session_id: 'session-1', uuid: 'refusal' },
    { ...result, stop_reason: 'refusal', result: 'PRIVATE DETAIL' }
  ]) {
    const events: AgentEvent[] = [];
    await assert.rejects(new ClaudeRunner(config, factory([init, frame, result])).run({ prompt: 'Hello', cwd: '/work' }, e => { events.push(e); }, new AbortController()), (e: any) => { assert.equal(e.name,'AgentSafetyError'); assert.match(e.message, /safety/i); assert.doesNotMatch(e.message,/PRIVATE DETAIL|model changed unexpectedly/); return true; });
    assert.ok(!JSON.stringify(events).includes('PRIVATE DETAIL'));
  }
});


test('refused stream retains usage accounting and never publishes refused text', async () => {
  const events: AgentEvent[]=[];
  const assistant={type:'assistant',uuid:'refused',session_id:'session-1',parent_tool_use_id:null,message:{id:'m',model:config.model,stop_reason:'refusal',content:[{type:'text',text:'PRIVATE REFUSED TEXT'}]}};
  await assert.rejects(new ClaudeRunner(config,factory([init,assistant,{...result,stop_reason:'refusal'}])).run({prompt:'x',cwd:'/work'},e=>{events.push(e);},new AbortController()),/safety/);
  assert.equal(events.filter(e=>e.type==='usage').length,1);assert.ok(!JSON.stringify(events).includes('PRIVATE REFUSED TEXT'));
});


test('local subagent refusal does not misclassify the main task as refused', async () => {
  const frames = [init,{type:'stream_event',parent_tool_use_id:'subtask',session_id:'session-1',uuid:'sub-refusal',event:{type:'message_delta',delta:{stop_reason:'refusal'},usage:{output_tokens:1}}},{type:'system',subtype:'model_refusal_fallback',scope:'local',session_id:'session-1',uuid:'local',api_refusal_category:'cyber'},result];
  const response = await new ClaudeRunner(config,factory(frames)).run({prompt:'Task',cwd:'/work'},()=>{},new AbortController());assert.equal(response.text,result.result);
});

test('fix 4: each helper copy keeps its own grant; a second live copy of the same helper is refused; built-in sub-agents get limits too', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-agent-helper-bind-'));
  let options!: Options;
  await new ClaudeRunner({ ...config, dataDir: dir, maxTurns: 3 }, factory([init, result], o => { options = o; })).run({ prompt: 'Audit', cwd: dir }, () => {}, new AbortController());
  const signal = { signal: new AbortController().signal };
  const base = { session_id: 'session-1', transcript_path: '', cwd: dir };
  const pre = options.hooks!.PreToolUse![0].hooks[0], start = options.hooks!.SubagentStart![0].hooks[0], stop = options.hooks!.SubagentStop![0].hooks[0];
  const decision = (out: unknown) => (out as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision;
  const spawn = (prompt: string) => pre({ ...base, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'workspace-audit', prompt }, tool_use_id: 'spawn' }, undefined, signal);
  const inside = (agent_id: string, agent_type: string, tool_name: string) => pre({ ...base, hook_event_name: 'PreToolUse', tool_name, tool_input: {}, tool_use_id: 't', agent_id, agent_type } as never, undefined, signal);
  assert.notEqual(decision(await spawn('[[helper tools=Read,Bash maxTurns=2]] look')), 'deny');
  assert.equal(decision(await spawn('[[helper tools=Read]] second copy')), 'deny', 'only one live copy per helper');
  await start({ ...base, hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'workspace-audit' }, undefined, signal);
  assert.notEqual(decision(await inside('a1', 'workspace-audit', 'Bash')), 'deny', 'the copy got its own Bash grant at start');
  assert.equal(decision(await inside('a1', 'workspace-audit', 'Write')), 'deny');
  assert.notEqual(decision(await inside('a1', 'workspace-audit', 'Read')), 'deny');
  assert.equal(decision(await inside('a1', 'workspace-audit', 'Read')), 'deny', 'maxTurns=2 is enforced');
  await stop({ ...base, hook_event_name: 'SubagentStop', agent_id: 'a1', agent_type: 'workspace-audit', stop_hook_active: false, agent_transcript_path: '' } as never, undefined, signal);
  assert.notEqual(decision(await spawn('[[helper tools=Read]] next')), 'deny', 'after it stopped, a new copy may start');
  for (const tool of ['Agent', 'AskUserQuestion']) assert.equal(decision(await inside('g1', 'general-purpose', tool)), 'deny', 'built-in sub-agents get the helper limits');
  await inside('g1', 'general-purpose', 'Read'); await inside('g1', 'general-purpose', 'Read'); await inside('g1', 'general-purpose', 'Read');
  assert.equal(decision(await inside('g1', 'general-purpose', 'Read')), 'deny', 'and the turn budget');
});

test('failover notice says whose model failed over, why, and that it is per request', () => {
  const helper = failoverNotice({ from: 'anthropic/claude-sonnet-5.5', to: 'gpt-6.2-sol', status: 503, helper: 'code-reviewer', unreachable: true });
  assert.match(helper, /^OpenRouter could not be reached, so one request from the code-reviewer helper \(its own model Claude Sonnet 5\.5; your chat model is unchanged\) was answered by .+ through OpenAI instead\. Every new request tries OpenRouter first again/);
  const chat = failoverNotice({ from: 'anthropic/claude-opus-5.5', to: 'gpt-6.2-sol', status: 500 });
  assert.match(chat, /^OpenRouter returned HTTP 500, so one request from your chat model Claude Opus 5\.5 was answered by/);
  assert.match(failoverNotice({ from: 'anthropic/claude-opus-5.5', to: 'gpt-6.2-sol', status: 0 }), /^No OpenRouter key is available.*Add an OpenRouter key/);
});

test('streaming shape: text and its tool call arrive as separate assistant messages; the text is interim, the final text is sent once', async () => {
  const events: AgentEvent[] = [];
  const msg = (uuid: string, id: string, block: unknown) => ({ type: 'assistant', uuid, session_id: 'session-1', parent_tool_use_id: null, message: { id, model: config.model, stop_reason: null, content: [block] } });
  const stream = (id: string, stop: string) => [
    { type: 'stream_event', session_id: 'session-1', parent_tool_use_id: null, event: { type: 'message_start', message: { id, model: config.model, usage: {} } } },
    { type: 'stream_event', session_id: 'session-1', parent_tool_use_id: null, event: { type: 'message_delta', delta: { stop_reason: stop }, usage: {} } },
  ];
  const [startA, endA] = stream('A', 'tool_use'), [startB, endB] = stream('B', 'end_turn');
  await new ClaudeRunner(config, factory([init,
    startA, msg('u1', 'A', { type: 'text', text: 'The status tool is not available right now.' }), msg('u2', 'A', { type: 'tool_use', name: 'mcp__workspace__wa_status', id: 't1', input: {} }), endA,
    startB, msg('u3', 'B', { type: 'text', text: 'WhatsApp is connected.' }), endB,
    { ...result, result: 'WhatsApp is connected.' }])).run({ prompt: 'status', cwd: '/work' }, e => { events.push(e); }, new AbortController());
  assert.deepEqual(events.filter(e => e.type === 'commentary').map(e => (e as { text: string }).text), ['WhatsApp is connected.']);
  assert.deepEqual(events.filter(e => e.type === 'interim').map(e => (e as { text: string }).text), ['The status tool is not available right now.']);
});

test('streaming shape without stream events: the next API message or the result releases held text', async () => {
  const events: AgentEvent[] = [];
  const msg = (uuid: string, id: string, block: unknown) => ({ type: 'assistant', uuid, session_id: 'session-1', parent_tool_use_id: null, message: { id, model: config.model, stop_reason: null, content: [block] } });
  await new ClaudeRunner(config, factory([init,
    msg('u1', 'A', { type: 'text', text: 'Checking now.' }), msg('u2', 'A', { type: 'tool_use', name: 'Read', id: 't1', input: {} }),
    msg('u3', 'B', { type: 'text', text: 'First part of the answer.' }), msg('u4', 'C', { type: 'text', text: 'Second part.' }),
    { ...result, result: 'First part of the answer.\n\nSecond part.' }])).run({ prompt: 'x', cwd: '/work' }, e => { events.push(e); }, new AbortController());
  assert.deepEqual(events.filter(e => e.type === 'commentary').map(e => (e as { text: string }).text), ['First part of the answer.', 'Second part.']);
  assert.deepEqual(events.filter(e => e.type === 'interim').map(e => (e as { text: string }).text), ['Checking now.']);
});

test('held text survives an early stop as interim (saved, not sent); a subagent stream never releases main text', async () => {
  const events: AgentEvent[] = [];
  const msg = (uuid: string, id: string, block: unknown, parent: string | null = null) => ({ type: 'assistant', uuid, session_id: 'session-1', parent_tool_use_id: parent, message: { id, model: config.model, stop_reason: null, content: [block] } });
  const sub = { type: 'stream_event', session_id: 'session-1', parent_tool_use_id: 'agent-1', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} } };
  const make: QueryFactory = () => ({ async *[Symbol.asyncIterator]() {
    yield init as SDKMessage;
    yield { type: 'stream_event', session_id: 'session-1', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'A', model: config.model, usage: {} } } } as unknown as SDKMessage;
    yield msg('u1', 'A', { type: 'text', text: 'Half-done guess.' }) as unknown as SDKMessage;
    yield sub as unknown as SDKMessage;
    assert.ok(!events.some(e => e.type === 'commentary' || e.type === 'interim'), 'a subagent stream did not release the main text');
    throw new Error('stream broke');
  }, close() {} });
  await assert.rejects(new ClaudeRunner(config, make).run({ prompt: 'x', cwd: '/work' }, e => { events.push(e); }, new AbortController()));
  assert.deepEqual(events.filter(e => e.type === 'interim').map(e => (e as { text: string }).text), ['Half-done guess.']);
  assert.equal(events.filter(e => e.type === 'commentary').length, 0);
});

test('live case: a text-only message whose own stop_reason is tool_use is interim even when its tool_use arrives under another id', async () => {
  const events: AgentEvent[] = [];
  const text = { type: 'assistant', uuid: 'u1', session_id: 'session-1', parent_tool_use_id: null, message: { id: 'A', model: config.model, stop_reason: 'tool_use', content: [{ type: 'text', text: 'Dev ko "konsi" abhi nahi gaya, tool nahi chala.' }] } };
  const tool = { type: 'assistant', uuid: 'u2', session_id: 'session-1', parent_tool_use_id: null, message: { id: 'B', model: config.model, stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'mcp__workspace__wa_send_text', id: 't1', input: {} }] } };
  const final = { type: 'assistant', uuid: 'u3', session_id: 'session-1', parent_tool_use_id: null, message: { id: 'C', model: config.model, stop_reason: 'end_turn', content: [{ type: 'text', text: 'Panel ban gaya hai.' }] } };
  await new ClaudeRunner(config, factory([init, text, tool, final, { ...result, result: 'Panel ban gaya hai.' }])).run({ prompt: 'x', cwd: '/work' }, e => { events.push(e); }, new AbortController());
  assert.deepEqual(events.filter(e => e.type === 'commentary').map(e => (e as { text: string }).text), ['Panel ban gaya hai.']);
  assert.deepEqual(events.filter(e => e.type === 'interim').map(e => (e as { text: string }).text), ['Dev ko "konsi" abhi nahi gaya, tool nahi chala.']);
});
