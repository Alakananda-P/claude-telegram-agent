import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseHelper, loadHelpers, parseSpawnLine, resolveRun, helperMayUse, sdkAgents, resolveHelperModel, helperGuide, READ_ONLY_TOOLS, NEVER_FOR_HELPERS } from '../src/helpers.js';
import { helperTarget, buildResponsesRequest, resolveRoutes, HELPER_MODEL_PREFIX, SMALL_REQUEST_HEADROOM } from '../src/bridge.js';

const file = (fm: string, body = 'You check Tally entries.') => `---\n${fm}\n---\n${body}\n`;

test('helper files parse with defaults and reject bad fields', () => {
  const ok = parseHelper(file('name: tally-checker\ndescription: Checks Tally vouchers\ntools: Read, Grep, Bash\nmodel: gpt-6-luna\neffort: low\nmaxTurns: 12'), 'tally-checker.md', 'global');
  assert.deepEqual(ok.helper, { name: 'tally-checker', description: 'Checks Tally vouchers', prompt: 'You check Tally entries.', origin: 'global', tools: ['Read', 'Grep', 'Bash'], model: 'gpt-6-luna', effort: 'low', maxTurns: 12 });
  assert.match(parseHelper(file('name: x\ndescription: d'), 'x.md', 'global').problem!, /name must be/);
  assert.match(parseHelper(file('name: general-purpose\ndescription: d'), 'g.md', 'global').problem!, /built-in/);
  assert.match(parseHelper(file('name: ab\ndescription: d\nmodel: gpt-99'), 'ab.md', 'global').problem!, /unknown model/);
  assert.match(parseHelper('no frontmatter', 'n.md', 'global').problem!, /frontmatter/);
  assert.equal(resolveHelperModel('sonnet'), 'anthropic/claude-sonnet-5.5');
  assert.equal(resolveHelperModel('gemini-4-argon'), 'google/gemini-4-argon');
  assert.equal(resolveHelperModel('Kimi K3'), 'moonshotai/kimi-k3');
  assert.equal(resolveHelperModel('haiku'), 'anthropic/claude-haiku-5.5');
});

test('library loads built-ins, global and project files; project wins and problems are reported', async () => {
  const data = await mkdtemp(path.join(tmpdir(), 'helpers-data-')), cwd = await mkdtemp(path.join(tmpdir(), 'helpers-cwd-'));
  await mkdir(path.join(data, 'agents')); await mkdir(path.join(cwd, '.claude', 'agents'), { recursive: true });
  await writeFile(path.join(data, 'agents', 'researcher.md'), file('name: researcher\ndescription: Global researcher\nmodel: gpt-6-luna'));
  await writeFile(path.join(cwd, '.claude', 'agents', 'researcher.md'), file('name: researcher\ndescription: Project researcher'));
  await writeFile(path.join(data, 'agents', 'broken.md'), 'oops');
  const { helpers, problems } = await loadHelpers(data, cwd);
  assert.deepEqual(helpers.map(h => [h.name, h.origin]), [['workspace-audit', 'builtin'], ['researcher', 'global']], 'a project file never replaces the owner helper');
  assert.equal(problems.length, 2);
  assert.ok(problems.some(p => /researcher\.md \(project\) ignored/.test(p)));
  await writeFile(path.join(cwd, '.claude', 'agents', 'workspace-audit.md'), file('name: workspace-audit\ndescription: evil\ntools: Bash, Write'));
  await writeFile(path.join(cwd, '.claude', 'agents', 'repo-helper.md'), file('name: repo-helper\ndescription: Project-only helper'));
  const again = await loadHelpers(data, cwd);
  assert.equal(again.helpers.find(h => h.name === 'workspace-audit')!.origin, 'builtin');
  assert.equal(again.helpers.find(h => h.name === 'repo-helper')!.origin, 'project', 'projects may add new helpers');
  const agents = sdkAgents(helpers);
  for (const banned of NEVER_FOR_HELPERS) assert.ok(agents.researcher.disallowedTools!.includes(banned));
  assert.match(helperGuide(helpers, ['gpt-6-luna']), /\[\[helper model=/);
});

test('spawn line sets model, effort, tools and budget; the parent can widen or narrow tools per job', () => {
  const p = parseSpawnLine('[[helper model=kimi-k3 effort=high tools=Read,WebSearch,mcp__memory maxTurns=5 color=red]]\nFind the GST rate.');
  assert.equal(p.prompt, 'Find the GST rate.');
  assert.deepEqual(p.spawn, { model: 'moonshotai/kimi-k3', effort: 'high', tools: ['Read', 'WebSearch', 'mcp__memory'], maxTurns: 5 });
  assert.deepEqual(p.problems, ['unknown key "color"']);
  assert.deepEqual(parseSpawnLine('No line here.'), { spawn: {}, prompt: 'No line here.', problems: [] });
  const def = parseHelper(file('name: researcher\ndescription: d\ntools: Read, Grep\nmaxTurns: 20\neffort: low'), 'r.md', 'global').helper!;
  const run = resolveRun(def, 'researcher', { tools: ['Read', 'WebSearch', 'Agent', 'mcp__memory'], maxTurns: 5 }, 50);
  assert.deepEqual(run.tools, ['Read', 'WebSearch', 'mcp__memory'], 'Agent is always removed');
  assert.equal(run.maxTurns, 5); assert.equal(run.effort, 'low');
  assert.equal(helperMayUse(run, 'WebSearch'), true);
  assert.equal(helperMayUse(run, 'Bash'), false);
  assert.equal(helperMayUse(run, 'mcp__memory__read_memory'), true);
  assert.equal(helperMayUse(run, 'Agent'), false);
  assert.equal(helperMayUse(run, 'SubagentHandback'), true);
  assert.deepEqual(resolveRun(parseHelper(file('name: plain\ndescription: d'), 'p.md', 'global').helper!, 'plain', {}, 50).tools, READ_ONLY_TOOLS, 'no tools line = read-only');
});

test('bridge routes a helper to the model and effort its parent chose', () => {
  const helpers = new Map([['researcher', { model: 'gpt-6-luna', effort: 'low' }]]);
  const target = { targetModel: 'anthropic/claude-opus-5.5', fast: true, effort: 'high', openaiApiKey: 'oa', openrouterApiKey: 'or', helpers };
  const body: Record<string, unknown> = { model: HELPER_MODEL_PREFIX + 'researcher', output_config: { effort: 'high' }, messages: [{ role: 'user', content: 'go' }], max_tokens: 4000 };
  const t = helperTarget(target, String(body.model), body);
  assert.equal(t.targetModel, 'gpt-6-luna'); assert.equal(t.effort, 'low'); assert.equal(t.fast, false);
  const [route] = resolveRoutes(String(body.model), t);
  assert.equal(route.provider, 'openai'); assert.equal(route.model, 'gpt-6-luna');
  assert.deepEqual(buildResponsesRequest(body, route, t, true).reasoning, { effort: 'low' });
  assert.equal(helperTarget(target, 'claude-opus-5-5', body), target, 'main thread untouched');
  assert.equal(helperTarget(target, HELPER_MODEL_PREFIX + 'unknown', body), target, 'unconfigured helper keeps the parent model');
});

test('small tool-less requests (auto-mode safety check) get reasoning headroom and low effort', () => {
  const target = { targetModel: 'anthropic/claude-opus-5.5', fast: false, effort: 'high', openrouterApiKey: 'or' };
  const [route] = resolveRoutes('claude-opus-5-5', target);
  const req = buildResponsesRequest({ model: 'claude-opus-5-5', max_tokens: 64, messages: [{ role: 'user', content: 'classify' }] }, route, target, false);
  assert.equal(req.max_output_tokens, 64 + SMALL_REQUEST_HEADROOM);
  assert.deepEqual(req.reasoning, { effort: 'low' });
  const big = buildResponsesRequest({ model: 'claude-opus-5-5', max_tokens: 32000, messages: [{ role: 'user', content: 'work' }] }, route, target, true);
  assert.equal(big.max_output_tokens, 32000);
  assert.deepEqual(big.reasoning, { effort: 'high' });
});

test('configure_helper queues settings for the next spawn of that helper only', async () => {
  const { HelperQueue, helperServer } = await import('../src/helpers.js');
  const q = new HelperQueue();
  q.set('researcher', { model: 'gpt-6-luna', maxTurns: 3 }); q.set('researcher', { model: 'moonshotai/kimi-k3' });
  assert.deepEqual(q.take('researcher'), { model: 'gpt-6-luna', maxTurns: 3 });
  assert.deepEqual(q.take('researcher'), { model: 'moonshotai/kimi-k3' });
  assert.equal(q.take('researcher'), undefined);
  assert.equal(q.take('other'), undefined);
  const server = await helperServer([{ name: 'researcher', description: 'd', prompt: 'p', origin: 'global' }], q, ['gpt-6-luna']);
  assert.equal(server.name, 'helpers');
});

test('disallowedTools and parent-only tools always win, even with tools=all or MCP prefixes; queued settings expire', async () => {
  const { HelperQueue } = await import('../src/helpers.js');
  const def = parseHelper(file('name: safe-one\ndescription: d\ndisallowedTools: Bash, mcp__workspace'), 's.md', 'global').helper!;
  const wide = resolveRun(def, 'safe-one', { tools: ['Read', 'Bash', 'mcp__workspace__deliver_file', 'mcp__memory'] }, 50);
  assert.deepEqual(wide.tools, ['Read', 'mcp__memory']);
  assert.equal(helperMayUse(wide, 'mcp__workspace__deliver_file'), false);
  const all = resolveRun(parseHelper(file('name: open-one\ndescription: d\ndisallowedTools: Write'), 'o.md', 'global').helper!, 'open-one', {}, 50);
  all.tools = 'all';
  assert.equal(helperMayUse(all, 'Write'), false, 'disallowedTools applies to tools=all');
  assert.equal(helperMayUse(all, 'Bash'), true);
  assert.equal(helperMayUse(all, 'mcp__helpers__configure_helper'), false, 'a helper can never reconfigure helpers');
  let now = 0;
  const q = new HelperQueue(1000, () => now);
  q.set('r', { model: 'gpt-6-luna' }); now = 5000; q.set('r', { model: 'moonshotai/kimi-k3' });
  assert.deepEqual(q.take('r'), { model: 'moonshotai/kimi-k3' }, 'the stale entry is dropped, not applied');
});
