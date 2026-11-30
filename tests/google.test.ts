import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, stat, symlink, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GoogleService, authorizationRequest, extractAuthCode, parseClient, buildMime, parseAddresses, decodeHeader, driveExport, driveQuery, calendarWindow, eventTimes, toRfc3339, messageContent, htmlToText, saveProjectTmp, SCOPES, type GoogleHost } from '../src/google.js';
import { GOOGLE_TOOL_NAMES, GOOGLE_PROMPT } from '../src/google-tools.js';
import { GoogleSuite } from '../src/google-more.js';
import { workspaceServer, WORKSPACE_TOOL_NAMES, AUTO_WORKSPACE_TOOL_NAMES } from '../src/workspace-tools.js';
import { protectedInput, protectedPath, protectDirectory, googleSecretDir, safeFile, PathAccessError } from '../src/safety.js';
import { Controller } from '../src/controller.js';
import { loadConfig } from '../src/config.js';
import { StateStore } from '../src/state.js';
import { Automation } from '../src/automation.js';
import { Telegram } from '../src/telegram.js';
import type { Buttons } from '../src/ui.js';

const CLIENT_ID = '987654-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com', CLIENT_SECRET = 'GOCSPX-testsecret_abcdefghijkl';
const ACCESS = 'ya29.test-access-token-value-0001', REFRESH = '1//test-refresh-token-value-0001';
const GRANTED = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/calendar.events';
const clientJson = (kind = 'installed') => JSON.stringify({ [kind]: { client_id: CLIENT_ID, project_id: 'my-bot', auth_uri: 'https://accounts.google.com/o/oauth2/auth', token_uri: 'https://oauth2.googleapis.com/token', client_secret: CLIENT_SECRET, redirect_uris: ['http://localhost'] } });

type Call = { method: string; url: string; body: string; headers: Record<string, string> };
type Route = [RegExp, (call: Call) => Response | Promise<Response>];
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
function mockFetch(t: test.TestContext, routes: Route[]) {
  const calls: Call[] = [], original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const body = init.body == null ? '' : typeof init.body === 'string' ? init.body : Buffer.from(init.body as ArrayBuffer).toString('latin1');
    const call = { method: init.method ?? 'GET', url: String(input), body, headers: Object.fromEntries(new Headers(init.headers).entries()) };
    calls.push(call);
    for (const [pattern, handler] of routes) if (pattern.test(call.url)) return handler(call);
    return json({ error: { code: 404, message: 'no route for ' + call.url, status: 'NOT_FOUND' } }, 404);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  return calls;
}
function fakeHost() {
  const panels: { text: string; buttons: Buttons; scope: string; ttlMs: number }[] = [], says: string[] = [], dismissed: string[] = [], documents: { name: string; text: string }[] = [];
  const host: GoogleHost = { async panel(text, buttons, scope, ttlMs) { panels.push({ text, buttons, scope, ttlMs }); }, async dismiss(scope) { dismissed.push(scope); }, async say(text) { says.push(text); },
    async sendFile(name, bytes) { documents.push({ name, text: Buffer.from(bytes).toString('utf8') }); } };
  return { host, panels, says, dismissed, documents };
}
const tokenRoute = (overrides: Record<string, unknown> = {}): Route => [/oauth2\.googleapis\.com\/token$/, () => json({ access_token: ACCESS, expires_in: 3599, refresh_token: REFRESH, scope: GRANTED, token_type: 'Bearer', ...overrides })];
const userinfoRoute: Route = [/openidconnect\.googleapis\.com\/v1\/userinfo$/, () => json({ email: 'owner@example.com', email_verified: true })];

async function connected(t: test.TestContext, extra: Route[] = []) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-google-')), root = path.join(dataDir, 'workspaces', 'default');
  await mkdir(path.join(root, 'uploads'), { recursive: true }); await mkdir(path.join(dataDir, 'bot'), { recursive: true });
  await writeFile(path.join(root, 'uploads', 'a1-client_secret_987654.json'), clientJson());
  const routes: Route[] = [...extra, tokenRoute(), userinfoRoute];
  const calls = mockFetch(t, routes);
  const { host, panels, says, dismissed, documents } = fakeHost();
  const service = new GoogleSuite(dataDir, host, ['configured-secret-value']);
  service.sentLookupDelaysMs = [0];
  await service.setup(root, 'uploads/a1-client_secret_987654.json');
  await service.connect();
  const url = new URL((panels.at(-1)!.buttons[0][0] as unknown as { url: string }).url);
  await service.finish(`http://localhost/?state=${url.searchParams.get('state')}&code=4%2F0AbCdEfGhIjKlMnOp&scope=${encodeURIComponent(GRANTED)}`);
  calls.length = 0;
  return { dataDir, root, service, calls, routes, panels, says, dismissed, documents };
}

test('authorization URL uses PKCE S256, offline consent, all scopes and a loopback redirect', () => {
  const client = parseClient(JSON.parse(clientJson()));
  assert.equal(client.redirect_uri, 'http://localhost');
  const request = authorizationRequest(client, 'owner@example.com');
  const url = new URL(request.url), p = url.searchParams;
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(p.get('client_id'), CLIENT_ID); assert.equal(p.get('redirect_uri'), 'http://localhost'); assert.equal(p.get('response_type'), 'code');
  assert.equal(p.get('access_type'), 'offline'); assert.equal(p.get('prompt'), 'consent'); assert.equal(p.get('include_granted_scopes'), 'true');
  assert.equal(p.get('code_challenge_method'), 'S256'); assert.equal(p.get('login_hint'), 'owner@example.com');
  assert.deepEqual(p.get('scope')!.split(' '), SCOPES);
  assert.ok(SCOPES.includes('https://www.googleapis.com/auth/gmail.modify') && SCOPES.includes('https://www.googleapis.com/auth/drive') && SCOPES.includes('https://www.googleapis.com/auth/calendar.events'));
  assert.equal(p.get('code_challenge'), createHash('sha256').update(request.verifier).digest('base64url'));
  assert.match(request.verifier, /^[A-Za-z0-9_-]{43,128}$/); assert.match(p.get('state')!, /^[a-f0-9]{32}$/);
  assert.ok(!request.url.includes(request.verifier) && !request.url.includes(CLIENT_SECRET));
  assert.throws(() => parseClient(JSON.parse(clientJson('web'))), /Desktop app/);
  assert.throws(() => parseClient({ installed: { client_id: CLIENT_ID } }), /client_secret/);
  assert.throws(() => parseClient({ foo: 1 }), /not a Google OAuth client/);
});

test('pasted loopback addresses yield the code only when state matches', () => {
  const state = 'a'.repeat(32);
  assert.equal(extractAuthCode(`http://localhost/?state=${state}&code=4%2F0AbC_dEf-123456&scope=email`, state), '4/0AbC_dEf-123456');
  assert.equal(extractAuthCode(`localhost/?code=4/0AbCdEf123456&state=${state}`, state), '4/0AbCdEf123456');
  assert.equal(extractAuthCode('  4%2F0AbCdEf123456  ', state), '4/0AbCdEf123456');
  assert.throws(() => extractAuthCode(`http://localhost/?state=${'b'.repeat(32)}&code=4%2F0AbCdEf123456`, state), /state mismatch/);
  assert.throws(() => extractAuthCode('http://localhost/?code=4%2F0AbCdEf123456', state), /no state/);
  assert.throws(() => extractAuthCode(`http://localhost/?error=access_denied&state=${state}`, state), /cancelled or access was denied/);
  assert.throws(() => extractAuthCode('http://localhost/?state=x', state), /no code/);
  assert.throws(() => extractAuthCode('hello there friend', state), /Paste the full/);
});

test('setup stores a private client file, deletes the upload and never echoes the secret; finish exchanges the code with the verifier', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-google-setup-')), root = path.join(dataDir, 'workspaces', 'p');
  await mkdir(path.join(root, 'uploads'), { recursive: true });
  await writeFile(path.join(root, 'uploads', 'c.json'), clientJson());
  const calls = mockFetch(t, [tokenRoute(), userinfoRoute]);
  const { host, panels, dismissed } = fakeHost();
  const service = new GoogleService(dataDir, host);
  await assert.rejects(service.connect(), /not set up yet[\s\S]*Desktop app/);
  await assert.rejects(service.setup(root, '../c.json'), PathAccessError);
  const result = await service.setup(root, 'uploads/c.json');
  assert.ok(!JSON.stringify(result).includes(CLIENT_SECRET)); assert.equal(result.uploadedCopyDeleted, true);
  await assert.rejects(access(path.join(root, 'uploads', 'c.json')));
  const dir = path.join(dataDir, 'bot', 'google');
  assert.equal((await stat(dir)).mode & 0o777, 0o700); assert.equal((await stat(path.join(dir, 'client.json'))).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'client.json'), 'utf8')).client_secret, CLIENT_SECRET);

  const connect = await service.connect();
  assert.ok(!JSON.stringify(connect).includes('accounts.google.com'));
  const panel = panels.at(-1)!; assert.equal(panel.scope, 'google-connect'); assert.equal(panel.ttlMs, 15 * 60_000);
  assert.match(panel.text, /can't connect[\s\S]*address bar[\s\S]*paste/i);
  const link = new URL((panel.buttons[0][0] as unknown as { url: string }).url);
  await assert.rejects(service.finish(`http://localhost/?state=${'0'.repeat(32)}&code=4%2Fabcdefghijkl`), /state mismatch/);
  assert.equal(calls.length, 0);
  const done = await service.finish(`http://localhost/?state=${link.searchParams.get('state')}&code=4%2F0AbCdEfGhIjKlMnOp&scope=x`);
  assert.equal(done.connected, true); assert.equal(done.account, 'owner@example.com'); assert.deepEqual(done.missingScopes, ['youtube', 'photos-picker', 'photos-upload', 'photos-albums']);
  const exchange = new URLSearchParams(calls[0].body);
  assert.equal(exchange.get('grant_type'), 'authorization_code'); assert.equal(exchange.get('code'), '4/0AbCdEfGhIjKlMnOp');
  assert.equal(exchange.get('redirect_uri'), 'http://localhost'); assert.equal(exchange.get('client_secret'), CLIENT_SECRET);
  assert.equal(createHash('sha256').update(exchange.get('code_verifier')!).digest('base64url'), link.searchParams.get('code_challenge'));
  assert.equal(calls[1].headers.authorization, 'Bearer ' + ACCESS);
  assert.ok(dismissed.includes('google-connect'));
  const saved = JSON.parse(await readFile(path.join(dir, 'token.json'), 'utf8'));
  assert.equal(saved.refresh_token, REFRESH); assert.equal(saved.email, 'owner@example.com'); assert.equal((await stat(path.join(dir, 'token.json'))).mode & 0o777, 0o600);
  const status = await service.status(), text = JSON.stringify(status);
  assert.equal(status.connected, true); assert.deepEqual(status.grantedScopes.sort(), ['calendar', 'drive', 'email', 'gmail', 'openid']);
  for (const secret of [REFRESH, ACCESS, CLIENT_SECRET, CLIENT_ID]) assert.ok(!text.includes(secret), 'status leaked a credential');
  await assert.rejects(service.finish(`http://localhost/?state=${link.searchParams.get('state')}&code=4%2Fagain12345`), /No Google sign-in is waiting/);
});

test('access tokens are cached, refreshed before expiry and invalid_grant disconnects with the 7-day Testing hint', async t => {
  const { service, calls, routes, says, dataDir } = await connected(t, [[/gmail\/v1\/users\/me\/messages\?/, () => json({ messages: [], resultSizeEstimate: 0 })]]);
  await service.gmailSearch('is:unread', 5);
  assert.equal(calls.length, 1, 'cached access token reused'); assert.equal(calls[0].headers.authorization, 'Bearer ' + ACCESS);
  const now = Date.now(); service.now = () => now + 3600_000;
  await service.gmailSearch('', 5);
  const refresh = new URLSearchParams(calls[1].body);
  assert.match(calls[1].url, /oauth2\.googleapis\.com\/token$/); assert.equal(refresh.get('grant_type'), 'refresh_token'); assert.equal(refresh.get('refresh_token'), REFRESH);
  assert.equal((await service.status()).lastRefresh.ok, true);
  service.now = () => now + 3 * 3600_000;
  routes.splice(routes.length - 2, 1, [/oauth2\.googleapis\.com\/token$/, () => json({ error: 'invalid_grant', error_description: `Token has been expired or revoked. ${CLIENT_SECRET}` }, 400)]);
  await assert.rejects(service.gmailSearch('', 5), (error: Error) => /invalid_grant/.test(error.message) && /Testing/.test(error.message) && /7 days/.test(error.message) && /In production/.test(error.message));
  const status = await service.status();
  assert.equal(status.connected, false); assert.equal(status.lastRefresh.error, 'invalid_grant'); assert.match(status.next, /google_connect/);
  assert.ok(!(await readFile(path.join(dataDir, 'bot', 'google', 'token.json'), 'utf8')).includes(REFRESH));
  assert.match(says.at(-1)!, /Reconnect/);
  await assert.rejects(service.gmailSearch('', 5), /invalid_grant/);
});

test('token errors are redacted of the client secret and the code', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-google-redact-')), root = path.join(dataDir, 'w');
  await mkdir(root, { recursive: true }); await writeFile(path.join(root, 'c.json'), clientJson());
  mockFetch(t, [[/oauth2\.googleapis\.com\/token$/, () => json({ error: 'invalid_request', error_description: `bad client_secret=${CLIENT_SECRET} code 4/0SecretCodeValue99` }, 400)]]);
  const { host, panels } = fakeHost(); const service = new GoogleService(dataDir, host);
  await service.setup(root, 'c.json'); await service.connect();
  const state = new URL((panels[0].buttons[0][0] as unknown as { url: string }).url).searchParams.get('state');
  await assert.rejects(service.finish(`http://localhost/?state=${state}&code=4%2F0SecretCodeValue99`), (error: Error) => !error.message.includes(CLIENT_SECRET) && !error.message.includes('4/0SecretCodeValue99') && /invalid_request/.test(error.message));
});

test('gmail_send is staged with a full summary, sent only after Approve, and threads replies', async t => {
  const { service, root, calls, panels, says } = await connected(t, [
    [/messages\/orig1\?format=metadata/, () => json({ id: 'orig1', threadId: 'thread9', payload: { headers: [{ name: 'Message-ID', value: '<abc@mail.example>' }, { name: 'References', value: '<root@mail.example>' }, { name: 'Subject', value: 'Quarterly numbers' }] } })],
    [/upload\/gmail\/v1\/users\/me\/messages\/send\?uploadType=multipart$/, () => json({ id: 'sent1', threadId: 'thread9', labelIds: ['SENT'] })],
  ]);
  await writeFile(path.join(root, 'report.pdf'), Buffer.alloc(1500, 1));
  const staged = await service.gmailSend(root, { to: 'Asha Rao <asha@example.com>, bob@example.com', cc: ['cc@example.com'], bcc: 'hidden@example.com', body: 'Hello Asha,\n' + 'x'.repeat(900), attachments: ['report.pdf'], reply_to_message_id: 'orig1' });
  assert.equal(staged.approvalRequested, true); assert.match(staged.id, /^[a-f0-9]{8}$/);
  assert.ok(!calls.some(c => /messages\/send/.test(c.url)), 'nothing is sent before approval');
  const panel = panels.at(-1)!;
  assert.match(panel.text, /^Send this email from your Gmail\?\n\nGoogle account: owner@example\.com\nTo: /);
  assert.match(panel.text, /To: Asha Rao <asha@example\.com>, bob@example\.com/); assert.match(panel.text, /Cc: cc@example\.com/); assert.match(panel.text, /Bcc: hidden@example\.com/);
  assert.match(panel.text, /Subject: Re: Quarterly numbers/); assert.match(panel.text, /report\.pdf \(2 KB\)/); assert.match(panel.text, /Hello Asha/);
  assert.ok(panel.text.includes('Hello Asha,\n' + 'x'.repeat(900)), 'a body under ~3000 characters is shown in full'); assert.match(panel.text, /Body \(912 characters\):/);
  assert.deepEqual(panel.buttons[0].map(b => b.callback_data), ['googleok ' + staged.id, 'googleno ' + staged.id]);
  assert.equal(panel.scope, 'google-' + staged.id); assert.equal(panel.ttlMs, 30 * 60_000);
  assert.equal((await service.status()).approvals.pending.length, 1);

  await service.decide(staged.id, true);
  const send = calls.find(c => /messages\/send/.test(c.url))!;
  assert.ok(send, 'sent after approval'); assert.match(send.headers['content-type'], /^multipart\/related; boundary=/);
  assert.match(send.body, /\{"threadId":"thread9"\}/); assert.match(send.body, /Content-Type: message\/rfc822/);
  assert.match(send.body, /In-Reply-To: <abc@mail\.example>/); assert.match(send.body, /References: <root@mail\.example> <abc@mail\.example>/);
  assert.match(send.body, /Bcc: hidden@example\.com/); assert.match(send.body, /filename="report\.pdf"/);
  assert.match(says.at(-1)!, /Email sent to asha@example\.com, bob@example\.com, cc@example\.com, hidden@example\.com/);
  const status = await service.status(); assert.equal(status.approvals.pending.length, 0); assert.equal(status.approvals.recent[0].status, 'done');
  await service.decide(staged.id, true);
  assert.equal(calls.filter(c => /messages\/send/.test(c.url)).length, 1, 'a second tap never sends twice'); assert.match(says.at(-1)!, /expired or was already handled/);

  const cancelled = await service.gmailSend(root, { to: 'a@example.com', subject: 'Hi', body: 'x' });
  await service.decide(cancelled.id, false); assert.match(says.at(-1)!, /Cancelled/);
  const withdrawn = await service.gmailSend(root, { to: 'a@example.com', subject: 'Hi', body: 'x' });
  assert.deepEqual(await service.withdraw(withdrawn.id), { withdrawn: true, id: withdrawn.id });
  await service.decide(withdrawn.id, true);
  assert.equal(calls.filter(c => /messages\/send/.test(c.url)).length, 1);
});

test('approvals expire after 30 minutes and are never executed late', async t => {
  const { service, root, calls, says } = await connected(t, [[/messages\/send/, () => json({ id: 'late' })], [/calendar\/v3\/calendars\/primary\/events/, () => json({ id: 'ev1' })]]);
  const staged = await service.gmailSend(root, { to: 'a@example.com', subject: 'Later', body: 'text' });
  const invite = await service.calendarCreate({ summary: 'Sync', start: '2026-12-01T10:00', end: '2026-12-01T10:30', attendees: ['guest@example.com'] });
  assert.equal(invite.approvalRequested, true); assert.equal(calls.filter(c => /events/.test(c.url)).length, 0, 'invitations wait for approval');
  const now = Date.now(); service.now = () => now + 31 * 60_000;
  await service.decide(staged.id, true);
  assert.equal(calls.filter(c => /messages\/send/.test(c.url)).length, 0); assert.match(says.at(-1)!, /expired/);
  const status = await service.status();
  assert.equal(status.approvals.pending.length, 0); assert.ok(status.approvals.recent.some((r: { status: string }) => r.status === 'expired'));
});

test('Controller: only the owner tap on googleok runs a staged send', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-google-ctl-'));
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only', DATA_DIR: dataDir });
  const store = await StateStore.open(path.join(dataDir, 'bot', 'state.json'));
  const panels: { text: string; buttons: Buttons; scope?: string; ttl?: number; id: number }[] = [], replies: string[] = [];
  const sender = { async send(_c: number, text: string) { replies.push(text); }, async temporary() { return 1; }, async edit() {}, async remove() {}, async typing() {},
    async panel(_c: number, text: string, buttons: Buttons, _e?: number, scope?: string, ttl?: number) { panels.push({ text, buttons, scope, ttl, id: 100 + panels.length }); },
    panelMessageId(_c: number, scope: string) { return panels.findLast(p => p.scope === scope)?.id; }, async sendFile() {}, async download() { return Buffer.from(''); } };
  const bot = new Controller(config, store, sender, { async run() { return { text: '', session: 's', cumulativeCost: 0 }; } });
  const root = path.join(dataDir, 'proj'); await mkdir(root); await writeFile(path.join(root, 'client.json'), clientJson());
  const calls = mockFetch(t, [tokenRoute(), userinfoRoute, [/messages\/send/, () => json({ id: 'm1' })]]);
  const google = bot.googleContext(root)!;
  assert.ok(google && bot.googleContext(root)!.service === google.service);
  await google.service.setup(root, 'client.json'); await google.service.connect();
  const state = new URL((panels.at(-1)!.buttons[0][0] as unknown as { url: string }).url).searchParams.get('state');
  await google.service.finish(`http://localhost/?state=${state}&code=4%2Fabcdefghijkl`);
  const staged = await google.service.gmailSend(root, { to: 'a@example.com', subject: 'Hello', body: 'Body' });
  assert.equal(panels.at(-1)!.scope, 'google-' + staged.id); assert.equal(panels.at(-1)!.ttl, 30 * 60_000);
  const callback = (from: number, data: string, messageId = panels.at(-1)!.id) => bot.callback({ id: 'cb', from: { id: from }, message: { from: { id: from }, chat: { id: 123, type: 'private' }, text: '', message_id: messageId }, data });
  await callback(999, 'googleok ' + staged.id); await bot.idle();
  assert.equal(calls.filter(c => /messages\/send/.test(c.url)).length, 0, 'non-owner taps are ignored');
  await callback(123, 'googleok ' + staged.id, 9); await bot.idle();
  assert.equal(calls.filter(c => /messages\/send/.test(c.url)).length, 0, 'a button on any other message never approves');
  assert.match(replies.at(-1)!, /not on the current approval message/);
  await callback(123, 'googleok ' + staged.id); await bot.idle();
  assert.equal(calls.filter(c => /messages\/send/.test(c.url)).length, 1); assert.match(replies.at(-1)!, /Email sent to a@example\.com/);
  const disabled = new Controller({ ...config, googleTools: false }, store, sender, { async run() { return { text: '', session: 's', cumulativeCost: 0 }; } });
  assert.equal(disabled.googleContext(root), undefined);
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'x', GOOGLE_TOOLS: 'maybe' }), /GOOGLE_TOOLS/);
});

test('MIME: UTF-8 subject and names as RFC 2047 words, base64 body and attachments in multipart/mixed', () => {
  const subject = 'नमस्ते — quarterly report for the whole team, please review before Friday';
  const raw = buildMime({ to: parseAddresses('"Rao, Asha" <asha@example.com>; राहुल <rahul@example.com>'), subject, body: 'पहली पंक्ति\nsecond line', attachments: [{ name: 'रिपोर्ट.pdf', mimeType: 'application/pdf', bytes: Buffer.from([0, 1, 2, 250, 251]) }, { name: 'a.txt', mimeType: 'text/plain', bytes: Buffer.from('hello') }] }, 'BOUNDARY').toString();
  assert.ok(/^[\x00-\x7f]*$/.test(raw), 'the message is 7-bit clean');
  const head = raw.slice(0, raw.indexOf('\r\n\r\n'));
  const subjectHeader = /^Subject: ([\s\S]*?)\r\n(?! )/m.exec(head)![1];
  for (const word of subjectHeader.split(/\r\n /)) assert.ok(word.length <= 75 && /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/.test(word), word);
  assert.equal(decodeHeader(subjectHeader.replace(/\r\n /g, ' ')), subject);
  assert.match(head, /^To: "Rao, Asha" <asha@example\.com>, =\?UTF-8\?B\?[^?]+\?= <rahul@example\.com>$/m);
  assert.equal(decodeHeader(/=\?UTF-8\?B\?[^?]+\?=/.exec(head.split('\r\n')[0])![0]), 'राहुल');
  assert.match(head, /MIME-Version: 1\.0/); assert.match(head, /Content-Type: multipart\/mixed; boundary="BOUNDARY"/);
  const parts = raw.split('--BOUNDARY').slice(1, -1);
  assert.equal(parts.length, 3); assert.ok(raw.trimEnd().endsWith('--BOUNDARY--'));
  const decode = (part: string) => Buffer.from(part.slice(part.indexOf('\r\n\r\n') + 4).replace(/\s+/g, ''), 'base64');
  assert.match(parts[0], /Content-Type: text\/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64/);
  assert.equal(decode(parts[0]).toString('utf8'), 'पहली पंक्ति\r\nsecond line');
  assert.match(parts[1], /Content-Type: application\/pdf; name="=\?UTF-8\?B\?[^"]+\?="/); assert.match(parts[1], /Content-Disposition: attachment; filename="=\?UTF-8\?B\?[^"]+\?="/);
  assert.equal(decodeHeader(/filename="([^"]+)"/.exec(parts[1])![1]), 'रिपोर्ट.pdf');
  assert.deepEqual([...decode(parts[1])], [0, 1, 2, 250, 251]); assert.equal(decode(parts[2]).toString(), 'hello');
  const simple = buildMime({ to: parseAddresses('a@example.com'), subject: 'Plain', body: 'Hi' }).toString();
  assert.match(simple, /^To: a@example\.com\r\nSubject: Plain\r\nMIME-Version: 1\.0\r\nContent-Type: text\/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\nSGk=\r\n$/);
  assert.throws(() => parseAddresses('not-an-address'), /valid email/);
  assert.throws(() => parseAddresses('a@example.com\r\nBcc: evil@example.com'), /line breaks|valid email/);
  assert.match(buildMime({ to: parseAddresses('a@example.com'), subject: 'Hi\r\nBcc: evil@example.com', body: '' }).toString(), /^Subject: Hi Bcc: evil@example\.com\r\n/m);
});

test('attachment and upload paths stay inside the project and refuse credentials; downloads go to tmp/ only', async t => {
  const { service, root, calls } = await connected(t, [[/attachments\/att1$/, () => json({ size: 5, data: Buffer.from('hello').toString('base64url') })]]);
  await writeFile(path.join(root, '.env'), 'X=1'); await writeFile(path.join(root, 'leak.txt'), 'key configured-secret-value here');
  await mkdir(path.join(root, '..', 'outside'), { recursive: true }); await writeFile(path.join(root, '..', 'outside', 'o.txt'), 'o');
  await symlink(path.join(root, '..', 'outside', 'o.txt'), path.join(root, 'link.txt'));
  for (const bad of ['../outside/o.txt', '/etc/passwd', 'link.txt', 'missing.txt']) await assert.rejects(service.gmailSend(root, { to: 'a@example.com', subject: 's', body: 'b', attachments: [bad] }), PathAccessError, bad);
  await assert.rejects(service.gmailDraft(root, { to: 'a@example.com', subject: 's', body: 'b', attachments: ['leak.txt'] }), /API key, token or saved credential/);
  await assert.rejects(service.gmailSend(root, { to: 'a@example.com', subject: 's', body: 'my key sk-ant-api03-abcdefghijklmnop' }), /API key, token/);
  await assert.rejects(service.driveUpload(root, '../outside/o.txt'), PathAccessError);
  await assert.rejects(service.driveUpload(root, 'leak.txt'), /credential/);
  assert.equal(calls.filter(c => /upload/.test(c.url)).length, 0);
  const saved = await service.gmailAttachment(root, 'm1', 'att1', '../../evil/.env');
  assert.equal(saved.path, 'tmp/gmail/env'); assert.equal(await readFile(path.join(root, saved.path), 'utf8'), 'hello');
  const again = await service.gmailAttachment(root, 'm1', 'att1', 'credentials.json');
  assert.equal(again.path, 'tmp/gmail/credentials.json');
  const other = await mkdtemp(path.join(tmpdir(), 'tg-google-tmp-')); await mkdir(path.join(other, 'elsewhere'));
  await symlink(path.join(other, 'elsewhere'), path.join(other, 'tmp'));
  await assert.rejects(saveProjectTmp(other, 'drive', 'x.txt', Buffer.from('x')), /not a regular folder/);
});

test('the Google secret folder is denied to tool inputs, project transfers and listings', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-google-safety-'));
  const dir = googleSecretDir(dataDir);
  assert.equal(dir, path.join(dataDir, 'bot', 'google'));
  assert.equal(protectedPath(path.join(dir, 'token.json')), true); assert.equal(protectedPath(path.join(dataDir, 'bot', 'state.json')), false);
  for (const input of [{ command: 'cat ../../bot/google/token.json' }, { file_path: path.join(dir, 'client.json') }, { command: 'cd ~/.. && cat bot/google/client.json' }, { pattern: '*', path: path.join(dataDir, 'bot', 'google') }, { command: 'cd ../../bot && base64 google/token.json' }, 'type ..\\..\\bot\\google\\token.json'])
    assert.equal(protectedInput(input, dataDir), true, JSON.stringify(input));
  for (const input of [{ file_path: 'src/google.ts' }, { command: 'npm test' }, { file_path: 'my-bot/google-tools.ts' }, { command: 'grep -r bot/googlebot .' }]) assert.equal(protectedInput(input, dataDir), false, JSON.stringify(input));
  const root = await mkdtemp(path.join(tmpdir(), 'tg-google-root-')); await mkdir(path.join(root, 'vault')); await writeFile(path.join(root, 'vault', 'k.json'), '{}');
  assert.ok(await safeFile(root, 'vault/k.json'));
  protectDirectory(path.join(root, 'vault'));
  await assert.rejects(safeFile(root, 'vault/k.json'), /not allowed/);
});

test('Drive export mapping, query building and downloads into tmp/drive', async t => {
  assert.deepEqual(driveExport('application/vnd.google-apps.document'), { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', extension: 'docx' });
  assert.deepEqual(driveExport('application/vnd.google-apps.document', 'pdf'), { mimeType: 'application/pdf', extension: 'pdf' });
  assert.deepEqual(driveExport('application/vnd.google-apps.spreadsheet', 'csv'), { mimeType: 'text/csv', extension: 'csv' });
  assert.equal(driveExport('application/vnd.google-apps.spreadsheet')!.extension, 'xlsx');
  assert.equal(driveExport('application/vnd.google-apps.presentation')!.mimeType, 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
  assert.equal(driveExport('application/vnd.google-apps.presentation', 'pdf')!.mimeType, 'application/pdf');
  assert.equal(driveExport('application/pdf'), undefined); assert.equal(driveExport('image/png', 'pdf'), undefined);
  assert.throws(() => driveExport('application/vnd.google-apps.document', 'xlsx'), /docx, pdf/);
  assert.throws(() => driveExport('application/vnd.google-apps.folder'), /folder/);
  assert.throws(() => driveExport('application/vnd.google-apps.form'), /cannot be downloaded/);
  assert.equal(driveQuery("Asha's invoice"), "name contains 'Asha\\'s invoice' and trashed=false");
  assert.equal(driveQuery("fullText contains 'budget' and trashed = false"), "fullText contains 'budget' and trashed = false");
  assert.equal(driveQuery("'abc123' in parents"), "'abc123' in parents");
  const { service, root, calls } = await connected(t, [
    [/drive\/v3\/files\/doc1\?/, () => json({ id: 'doc1', name: 'Plan.gdoc', mimeType: 'application/vnd.google-apps.document' })],
    [/drive\/v3\/files\/doc1\/export\?/, () => new Response('PDFBYTES')],
    [/drive\/v3\/files\/big\?fields/, () => json({ id: 'big', name: 'big.zip', mimeType: 'application/zip', size: '60000000' })],
    [/drive\/v3\/files\?/, () => json({ files: [{ id: 'f1', name: 'Invoice.pdf', mimeType: 'application/pdf', modifiedTime: '2026-11-01T00:00:00Z', size: '1234', webViewLink: 'https://drive.google.com/f1' }] })],
  ]);
  const found = await service.driveSearch('invoice', 5);
  assert.equal(found.files[0].size, 1234); assert.equal(new URL(calls[0].url).searchParams.get('q'), "name contains 'invoice' and trashed=false");
  const pdf = await service.driveDownload(root, 'doc1', 'pdf');
  assert.equal(pdf.path, 'tmp/drive/Plan.pdf'); assert.equal(await readFile(path.join(root, pdf.path), 'utf8'), 'PDFBYTES');
  assert.equal(new URL(calls.at(-1)!.url).searchParams.get('mimeType'), 'application/pdf');
  await assert.rejects(service.driveDownload(root, 'big'), /50 MB/);
});

test('Calendar defaults to now..+7 days in India time; dates and naive times use +05:30', async t => {
  const now = Date.parse('2026-11-29T06:00:00Z');
  assert.deepEqual(calendarWindow(now), { timeMin: '2026-11-29T06:00:00.000Z', timeMax: '2026-12-06T06:00:00.000Z' });
  assert.deepEqual(calendarWindow(now, '2026-12-01', '2026-12-01'), { timeMin: '2026-11-30T18:30:00.000Z', timeMax: '2026-12-01T18:30:00.000Z' });
  assert.equal(calendarWindow(now, '2026-12-01T09:00').timeMax, '2026-12-08T03:30:00.000Z');
  assert.equal(toRfc3339('2026-12-01T15:30'), '2026-12-01T10:00:00.000Z'); assert.equal(toRfc3339('2026-12-01T15:30:00Z'), '2026-12-01T15:30:00.000Z');
  assert.throws(() => toRfc3339('next friday'), /Use a date/); assert.throws(() => calendarWindow(now, '2026-12-02', '2026-12-01T00:00'), /after/);
  assert.deepEqual(eventTimes('2026-12-01', '2026-12-01'), { start: { date: '2026-12-01' }, end: { date: '2026-12-02' } });
  assert.deepEqual(eventTimes('2026-12-01T10:00', '2026-12-01T11:00'), { start: { dateTime: '2026-12-01T04:30:00.000Z', timeZone: 'Asia/Kolkata' }, end: { dateTime: '2026-12-01T05:30:00.000Z', timeZone: 'Asia/Kolkata' } });
  assert.throws(() => eventTimes('2026-12-01T10:00', '2026-12-01T09:00'), /after its start/); assert.throws(() => eventTimes('2026-12-01', '2026-12-01T09:00'), /both/);
  const { service, calls, panels } = await connected(t, [[/calendar\/v3\/calendars\/primary\/events\?timeMin/, () => json({ items: [{ id: 'e1', summary: 'Standup', start: { dateTime: '2026-11-30T09:30:00+05:30' }, end: { dateTime: '2026-11-30T09:45:00+05:30' }, status: 'confirmed', htmlLink: 'https://calendar.google.com/e1' }] })],
    [/calendar\/v3\/calendars\/primary\/events$/, () => json({ id: 'new1', htmlLink: 'https://calendar.google.com/new1' })]]);
  service.now = () => now;
  const listed = await service.calendarList({ max: 10 });
  const params = new URL(calls[0].url).searchParams;
  assert.equal(params.get('timeMin'), '2026-11-29T06:00:00.000Z'); assert.equal(params.get('timeMax'), '2026-12-06T06:00:00.000Z');
  assert.equal(params.get('timeZone'), 'Asia/Kolkata'); assert.equal(params.get('singleEvents'), 'true'); assert.equal(params.get('orderBy'), 'startTime');
  assert.equal(listed.events[0].summary, 'Standup'); assert.equal(listed.timeZone, 'Asia/Kolkata');
  const before = panels.length;
  const created = await service.calendarCreate({ summary: 'Dentist', start: '2026-12-02T16:00', end: '2026-12-02T17:00' });
  assert.equal(created.created, true); assert.equal(panels.length, before, 'no approval without guests');
  assert.equal(JSON.parse(calls.at(-1)!.body).start.timeZone, 'Asia/Kolkata'); assert.ok(!calls.at(-1)!.url.includes('sendUpdates'));
});

test('Gmail read prefers text/plain, converts HTML-only mail, lists attachments and caps the body', async t => {
  const b64 = (s: string) => Buffer.from(s).toString('base64url');
  const html = messageContent({ mimeType: 'multipart/mixed', parts: [{ mimeType: 'text/html', headers: [{ name: 'Content-Type', value: 'text/html; charset=UTF-8' }], body: { data: b64('<html><head><style>p{}</style></head><body><p>Hello&nbsp;<b>Asha</b> &amp; team</p><a href="https://example.com/verify">Verify</a><script>alert(1)</script></body></html>') } }, { mimeType: 'application/pdf', filename: 'bill.pdf', body: { attachmentId: 'ATT1', size: 2048 } }] });
  assert.equal(html.text, 'Hello Asha & team\nVerify (https://example.com/verify)');
  assert.deepEqual(html.attachments, [{ id: 'ATT1', filename: 'bill.pdf', mimeType: 'application/pdf', size: 2048 }]);
  const both = messageContent({ mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', body: { data: b64('plain wins') } }, { mimeType: 'text/html', body: { data: b64('<p>html</p>') } }] });
  assert.equal(both.text, 'plain wins');
  const latin = messageContent({ mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="iso-8859-1"' }], body: { data: Buffer.from([0x63, 0x61, 0x66, 0xe9]).toString('base64url') } });
  assert.equal(latin.text, 'café');
  assert.equal(htmlToText('a<br>b<li>c</li>&#8377;5 &#x1F600;'), 'a\nb\n• c\n₹5 😀');
  const { service } = await connected(t, [[/messages\/big1\?format=full/, () => json({ id: 'big1', threadId: 't', labelIds: ['INBOX'], payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: '=?UTF-8?B?' + Buffer.from('नमस्ते').toString('base64') + '?=' }, { name: 'From', value: 'a@example.com' }], body: { data: b64('y'.repeat(25_000)) } } })]]);
  const message = await service.gmailRead('big1');
  assert.equal(message.subject, 'नमस्ते'); assert.equal(message.body.length, 20_000); assert.equal(message.truncated, true); assert.equal(message.from, 'a@example.com');
});

test('workspace server exposes Google tools only with a Google context; they are auto-allowed and the prompt note says Approve', async t => {
  assert.ok(GOOGLE_TOOL_NAMES.every(n => AUTO_WORKSPACE_TOOL_NAMES.includes(n)) && !GOOGLE_TOOL_NAMES.some(n => WORKSPACE_TOOL_NAMES.includes(n)));
  assert.match(GOOGLE_PROMPT, /Approve/); assert.match(GOOGLE_PROMPT, /gmail_send/);
  const { service, root } = await connected(t);
  const store = await StateStore.open(path.join(root, 'state.json'));
  for (const google of [undefined, { service, root }]) {
    const server = workspaceServer({ root, project: 'default', automation: new Automation(store), deliver: async () => {}, backup: async () => {}, google, secrets: ['configured-secret-value'] });
    const client = new Client({ name: 'google-test', version: '1' }), [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.instance.connect(b); await client.connect(a);
      const tools = (await client.listTools()).tools;
      assert.equal(tools.length, WORKSPACE_TOOL_NAMES.length + (google ? GOOGLE_TOOL_NAMES.length : 0));
      if (!google) continue;
      const status = await client.callTool({ name: 'google_status', arguments: {} });
      assert.ok(!status.isError); const text = JSON.stringify(status.content);
      assert.match(text, /owner@example\.com/); assert.ok(!text.includes(REFRESH) && !text.includes(ACCESS) && !text.includes(CLIENT_SECRET));
      const bad = await client.callTool({ name: 'gmail_send', arguments: { to: 'a@example.com', subject: 's', body: 'b', attachments: ['../x'] } });
      assert.equal(bad.isError, true); assert.match(JSON.stringify(bad.content), /not allowed|inside the current project/);
      const unknown = await client.callTool({ name: 'google_cancel', arguments: { id: 'deadbeef' } });
      assert.equal(unknown.isError, true); assert.match(JSON.stringify(unknown.content), /No pending Google approval/);
    } finally { await client.close(); await server.instance.close(); }
  }
});

test('disconnect revokes the refresh token, deletes it and cancels pending approvals', async t => {
  const { service, root, calls, dataDir, dismissed } = await connected(t, [[/oauth2\.googleapis\.com\/revoke$/, () => new Response('', { status: 200 })]]);
  const staged = await service.gmailSend(root, { to: 'a@example.com', subject: 's', body: 'b' });
  const result = await service.disconnect(true);
  assert.equal(result.revoked, true); assert.equal(new URLSearchParams(calls.find(c => /revoke/.test(c.url))!.body).get('token'), REFRESH);
  await assert.rejects(access(path.join(dataDir, 'bot', 'google', 'token.json'))); await assert.rejects(access(path.join(dataDir, 'bot', 'google', 'client.json')));
  assert.ok(dismissed.includes('google-' + staged.id));
  const status = await service.status(); assert.equal(status.connected, false); assert.equal(status.configured, false); assert.match(status.setup, /Desktop app/);
  assert.equal(status.approvals.recent[0].status, 'cancelled');
});

test('Telegram panels can outlive the default 5-minute UI lifetime for approvals', async t => {
  const server = createServer(async (req, res) => { for await (const _ of req) { /* drain */ } res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, result: { message_id: 77, chat: { id: 1 }, date: 1 } })); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-google-panel-'));
  const tg = new Telegram('123456:abcdefghijklmnopqrstuvwxyzABCDEFGHI', [], `http://127.0.0.1:${(server.address() as { port: number }).port}`);
  tg.timeline = await StateStore.open(path.join(dir, 'state.json'));
  const before = Date.now();
  await tg.panel(1, 'Approve?', [[{ text: 'Approve', callback_data: 'googleok 12345678' }]], undefined, 'google-12345678', 30 * 60_000);
  const record = tg.timeline.data.uiMessages!.find(m => m.scope === 'google-12345678')!;
  assert.ok(record.expiresAt >= before + 30 * 60_000 - 1000);
});

test('drive_upload: private uploads run directly (multipart, resumable over 5 MB); shared folders wait for Approve', async t => {
  const { service, root, calls, panels, says } = await connected(t, [
    [/drive\/v3\/files\/mine\?/, () => json({ id: 'mine', name: 'Reports', mimeType: 'application/vnd.google-apps.folder', ownedByMe: true, shared: false })],
    [/drive\/v3\/files\/theirs\?/, () => json({ id: 'theirs', name: 'Drop box', mimeType: 'application/vnd.google-apps.folder', ownedByMe: false, shared: true, owners: [{ emailAddress: 'stranger@example.com' }] })],
    [/upload\/drive\/v3\/files\?uploadType=multipart/, () => json({ id: 'up1', name: 'notes.txt', mimeType: 'text/plain', size: '5', webViewLink: 'https://drive.google.com/up1' })],
    [/upload\/drive\/v3\/files\?uploadType=resumable/, () => new Response('', { status: 200, headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=xyz' } })],
    [/upload_id=xyz/, () => json({ id: 'big1', name: 'big.bin', size: '6000000' })],
  ]);
  await writeFile(path.join(root, 'notes.txt'), 'hello'); await writeFile(path.join(root, 'big.bin'), Buffer.alloc(6_000_000, 7));
  const direct = await service.driveUpload(root, 'notes.txt', 'mine');
  assert.equal(direct.uploaded, true); assert.equal(direct.id, 'up1');
  const multipart = calls.find(c => /uploadType=multipart/.test(c.url))!;
  assert.match(multipart.body, /\{"name":"notes\.txt","parents":\["mine"\]\}/); assert.match(multipart.body, /Content-Type: text\/plain\r\n\r\nhello/);
  const big = await service.driveUpload(root, 'big.bin');
  assert.equal(big.id, 'big1'); assert.equal(calls.find(c => /upload_id=xyz/.test(c.url))!.method, 'PUT');
  const before = calls.filter(c => /uploadType=multipart/.test(c.url)).length;
  const staged = await service.driveUpload(root, 'notes.txt', 'theirs', 'shared.txt');
  assert.equal(staged.approvalRequested, true); assert.match(panels.at(-1)!.text, /Drop box[\s\S]*stranger@example\.com[\s\S]*Everyone with access/);
  assert.equal(calls.filter(c => /uploadType=multipart/.test(c.url)).length, before, 'nothing uploaded before approval');
  await service.decide(staged.id, true);
  assert.equal(calls.filter(c => /uploadType=multipart/.test(c.url)).length, before + 1); assert.match(says.at(-1)!, /Uploaded .* to shared Drive folder "Drop box"/);
});

test('a corrupt saved token never blocks google_disconnect, the documented recovery path', async t => {
  mockFetch(t, []);
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-google-corrupt-')), dir = path.join(dataDir, 'bot', 'google');
  await mkdir(dir, { recursive: true }); await writeFile(path.join(dir, 'token.json'), '{not json'); await writeFile(path.join(dir, 'client.json'), '{"client_id":');
  const service = new GoogleService(dataDir, fakeHost().host);
  await assert.rejects(service.status(), /could not be read[\s\S]*forget_client/);
  assert.equal((await service.disconnect(true)).disconnected, true);
  await assert.rejects(access(path.join(dir, 'token.json'))); await assert.rejects(access(path.join(dir, 'client.json')));
  assert.equal((await service.status()).configured, false);
});

test('gmail_send approval: ~3000 body characters with the total, the full email as a document, attachment sizes, first 10 recipients, panel under 3900', async t => {
  const { service, root, calls, panels, documents } = await connected(t, [[/messages\/send/, () => json({ id: 'sent-long' })]]);
  await writeFile(path.join(root, 'a.pdf'), Buffer.alloc(2_500_000, 1)); await writeFile(path.join(root, 'b.txt'), 'tiny');
  const to = Array.from({ length: 15 }, (_, i) => `person${i}@example.com`);
  const body = 'Start of the letter. ' + 'lorem ipsum '.repeat(1200) + 'THE-VERY-END';
  const staged = await service.gmailSend(root, { to, subject: 'Long one', body, attachments: ['a.pdf', 'b.txt'] });
  const panel = panels.at(-1)!;
  assert.ok(panel.text.length <= 3900, `panel is ${panel.text.length} characters`);
  assert.match(panel.text, /To: person0@example\.com, [^\n]*person9@example\.com and 5 more\n/); assert.ok(!panel.text.includes('person10@'));
  assert.match(panel.text, new RegExp(`Body \\(first 3,000 of ${body.length.toLocaleString('en-US')} characters; the full email is in the document above\\):`));
  assert.ok(panel.text.includes(body.slice(0, 3000)) && !panel.text.includes('THE-VERY-END'));
  assert.match(panel.text, /Attachments \(2, 2\.5 MB total\): a\.pdf \(2\.5 MB\), b\.txt \(1 KB\)/);
  assert.equal(documents.length, 1); assert.equal(documents[0].name, 'email-to-approve.txt');
  assert.ok(documents[0].text.includes(body) && documents[0].text.includes('person14@example.com'), 'the document has the whole body and every recipient');
  await service.decide(staged.id, true);
  assert.equal(calls.filter(c => /messages\/send/.test(c.url)).length, 1);
  // A short email needs no document.
  await service.gmailSend(root, { to: 'a@example.com', subject: 'Short', body: 'Hi' });
  assert.equal(documents.length, 1); assert.match(panels.at(-1)!.text, /Body \(2 characters\):\nHi/);
  const invite = await service.calendarCreate({ summary: 'All hands', start: '2026-12-01T10:00', end: '2026-12-01T11:00', attendees: Array.from({ length: 14 }, (_, i) => `guest${i}@example.com`) });
  assert.equal(invite.approvalRequested, true); assert.match(panels.at(-1)!.text, /Guests \(14\): guest0@example\.com, [^\n]*guest9@example\.com and 4 more\n/);
});

test('gmail_send: a Message-ID is set; after a lost answer Sent is checked, and an unconfirmed send says it may have been sent', async t => {
  let sendFails = true, inSent = false; const searches: string[] = [];
  const { service, root, calls, says } = await connected(t, [
    [/upload\/gmail\/v1\/users\/me\/messages\/send/, () => sendFails ? Promise.reject(new TypeError('fetch failed')) : json({ id: 'sent-ok' })],
    [/gmail\/v1\/users\/me\/messages\?/, call => { searches.push(new URL(call.url).searchParams.get('q')!); return json(inSent ? { messages: [{ id: 'found-in-sent' }] } : { resultSizeEstimate: 0 }); }],
  ]);
  const first = await service.gmailSend(root, { to: 'a@example.com', subject: 'Invoice', body: 'Attached.' });
  await service.decide(first.id, true);
  const raw = calls.find(c => /messages\/send/.test(c.url))!.body;
  const messageId = /\r\nMessage-ID: <([0-9a-f]{32}@example\.com)>\r\n/.exec(raw)?.[1];
  assert.ok(messageId, 'the MIME carries our own Message-ID');
  assert.deepEqual(searches, ['rfc822msgid:' + messageId]);
  assert.match(says.at(-1)!, /may have been sent/); assert.match(says.at(-1)!, /Check Gmail Sent before asking to send it again/); assert.doesNotMatch(says.at(-1)!, /try again/i);
  assert.equal((await service.status()).approvals.recent[0].status, 'uncertain');
  inSent = true;
  const second = await service.gmailSend(root, { to: 'a@example.com', subject: 'Invoice 2', body: 'Attached.' });
  await service.decide(second.id, true);
  assert.match(says.at(-1)!, /Email sent to a@example\.com: "Invoice 2" \(confirmed in Gmail Sent after a connection problem; Gmail message found-in-sent\)/);
  assert.equal((await service.status()).approvals.recent[0].status, 'done');
  sendFails = false;
  const third = await service.gmailSend(root, { to: 'a@example.com', subject: 'Invoice 3', body: 'x' });
  await service.decide(third.id, true); assert.match(says.at(-1)!, /Gmail message sent-ok/); assert.equal(searches.length, 2, 'a normal send needs no Sent lookup');
});

test('pending approvals: expired ones are dropped by a timer, and a staged send does not keep its attachment buffers', async t => {
  const { service, root, dismissed } = await connected(t, [[/messages\/send/, () => json({ id: 'm' })]]);
  // The gmail closure keeps only the MIME bytes: the attachment Buffer read for compose() is collectable while the approval waits.
  const v8 = await import('node:v8'), vm = await import('node:vm');
  v8.setFlagsFromString('--expose_gc'); const gc = vm.runInNewContext('gc') as () => void;
  await writeFile(path.join(root, 'big.bin'), Buffer.alloc(3_000_000, 3));
  const internals = service as unknown as { projectAttachments: (...args: unknown[]) => Promise<{ bytes: Buffer }[]> };
  const original = internals.projectAttachments.bind(service); let ref: WeakRef<Buffer> | undefined;
  internals.projectAttachments = async (...args) => { const out = await original(...args); if (out[0]) ref = new WeakRef(out[0].bytes); return out; };
  const kept = await service.gmailSend(root, { to: 'a@example.com', subject: 'With file', body: 'see file', attachments: ['big.bin'] });
  for (let i = 0; i < 10 && ref!.deref(); i++) { await new Promise(r => setImmediate(r)); gc(); }
  assert.ok(ref!.deref() === undefined, 'attachment bytes are released while the approval waits');
  await service.withdraw(kept.id);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const staged = await service.gmailSend(root, { to: 'a@example.com', subject: 'Later', body: 'text' });
  const start = Date.now(); service.now = () => start + 31 * 60_000;
  t.mock.timers.tick(30 * 60_000 + 1000);
  await new Promise(r => setImmediate(r));
  assert.ok(dismissed.includes('google-' + staged.id), 'the expired panel is removed without another Google call');
  const internalsMap = service as unknown as { approvals: Map<string, unknown> };
  assert.equal(internalsMap.approvals.size, 0);
  t.mock.timers.reset();
  assert.equal((await service.status()).approvals.recent[0].status, 'expired');
});

test('a token refresh still running when google_disconnect starts can never restore the deleted sign-in', async t => {
  let hold = false, release!: () => void, entered!: () => void; const gate = new Promise<void>(r => { release = r; }), refreshing = new Promise<void>(r => { entered = r; });
  const { service, dataDir } = await connected(t, [
    [/oauth2\.googleapis\.com\/token$/, async call => {
      if (!/grant_type=refresh_token/.test(call.body)) return json({ access_token: ACCESS, expires_in: 3599, refresh_token: REFRESH, scope: GRANTED });
      if (hold) { entered(); await gate; }
      return json({ access_token: 'ya29.refreshed-during-disconnect-0002', expires_in: 3599, scope: GRANTED });
    }],
    [/oauth2\.googleapis\.com\/revoke$/, () => new Response('', { status: 200 })],
    [/gmail\/v1\/users\/me\/messages\?/, () => json({ messages: [] })],
  ]);
  hold = true; const now = Date.now(); service.now = () => now + 3600_000;
  const search = service.gmailSearch('', 5).catch(error => error);
  await refreshing;
  const disconnecting = service.disconnect();
  await new Promise(r => setTimeout(r, 30)); release();
  await disconnecting; await search;
  await assert.rejects(access(path.join(dataDir, 'bot', 'google', 'token.json')), 'token.json stays deleted');
  const status = await service.status(); assert.equal(status.connected, false);
  await assert.rejects(service.gmailSearch('', 5), /not connected/);
});

test('interrupted downloads give a clear retry message and never save a partial or empty file', async t => {
  const broken = () => new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('{"size": 5, "data": "aGVs')); c.error(new TypeError('terminated')); } }));
  const { service, root } = await connected(t, [
    [/drive\/v3\/files\/f1\?alt=media/, () => new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.error(new TypeError('terminated')); } }))],
    [/drive\/v3\/files\/f1\?/, () => json({ id: 'f1', name: 'report.pdf', mimeType: 'application/pdf', size: '10' })],
    [/attachments\/cut$/, broken],
    [/attachments\/short$/, () => json({ size: 9, data: Buffer.from('hello').toString('base64url') })],
  ]);
  await assert.rejects(service.driveDownload(root, 'f1'), /Drive download: download interrupted; retry/);
  await assert.rejects(service.gmailAttachment(root, 'm1', 'cut', 'a.txt'), /Gmail attachment: download interrupted; retry/);
  await assert.rejects(service.gmailAttachment(root, 'm1', 'short', 'b.txt'), /download interrupted; retry/);
  await assert.rejects(access(path.join(root, 'tmp', 'drive', 'report.pdf'))); await assert.rejects(access(path.join(root, 'tmp', 'gmail', 'a.txt'))); await assert.rejects(access(path.join(root, 'tmp', 'gmail', 'b.txt')));
});

test('Controller: a Google approval runs off the polling loop and only from its tracked panel', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-google-bg-'));
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvw', TELEGRAM_OWNER_ID: '123', ANTHROPIC_API_KEY: 'test-only', DATA_DIR: dataDir });
  const store = await StateStore.open(path.join(dataDir, 'bot', 'state.json'));
  const panels: { scope?: string; id: number; text: string }[] = [], replies: string[] = [];
  const sender = { async send(_c: number, text: string) { replies.push(text); }, async temporary() { return 1; }, async edit() {}, async remove() {}, async typing() {},
    async panel(_c: number, text: string, _b: Buttons, editId?: number, scope = 'controls') { panels.push({ scope, id: editId ?? 300 + panels.length, text }); replies.push(text); },
    panelMessageId(_c: number, scope: string) { return panels.findLast(p => p.scope === scope)?.id; }, async sendFile() {}, async download() { return Buffer.from(''); } };
  const bot = new Controller(config, store, sender, { async run() { return { text: '', session: 's', cumulativeCost: 0 }; } });
  const root = path.join(dataDir, 'proj'); await mkdir(root); await writeFile(path.join(root, 'client.json'), clientJson());
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const calls = mockFetch(t, [tokenRoute(), userinfoRoute, [/messages\/send/, async () => { await gate; return json({ id: 'slow-send' }); }]]);
  const google = bot.googleContext(root)!;
  await google.service.setup(root, 'client.json'); await google.service.connect();
  const pending = (google.service as unknown as { pendingAuth: { state: string } }).pendingAuth.state;
  await google.service.finish(`http://localhost/?state=${pending}&code=4%2Fabcdefghijkl`);
  const staged = await google.service.gmailSend(root, { to: 'a@example.com', subject: 'Big', body: 'Body' });
  const panelId = sender.panelMessageId(123, 'google-' + staged.id)!;
  const tap = (data: string, messageId: number) => bot.callback({ id: 'cb', from: { id: 123 }, message: { from: { id: 123 }, chat: { id: 123, type: 'private' }, text: '', message_id: messageId }, data });
  await tap('googleok ' + staged.id, panelId + 1);
  await bot.idle(); assert.equal(calls.filter(c => /messages\/send/.test(c.url)).length, 0, 'a tap on another message never approves');
  assert.match(replies.at(-1)!, /not on the current approval message/);
  await tap('googleok ' + staged.id, panelId);
  for (let i = 0; i < 200 && !calls.some(c => /messages\/send/.test(c.url)); i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(calls.filter(c => /messages\/send/.test(c.url)).length, 1, 'the tap returned while Gmail is still sending');
  await bot.handle({ from: { id: 123 }, chat: { id: 123, type: 'private' }, text: '/status' });
  assert.match(replies.at(-1)!, /State: idle/, 'other owner commands are handled meanwhile');
  release(); await bot.idle();
  assert.match(replies.at(-1)!, /Email sent to a@example\.com/);
});
