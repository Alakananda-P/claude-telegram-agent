import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { authorizationRequest, parseClient, saveProjectTmp, SCOPES, type GoogleHost } from '../src/google.js';
import { GoogleSuite, youtubeVideoId, youtubePlaylistId, parseDuration, mediaType, missingScopeText, MORE_SCOPES } from '../src/google-more.js';
import { GOOGLE_TOOL_NAMES, GOOGLE_PROMPT } from '../src/google-tools.js';
import { MORE_GOOGLE_NAMES } from '../src/google-more-tools.js';
import { workspaceServer, AUTO_WORKSPACE_TOOL_NAMES } from '../src/workspace-tools.js';
import { PathAccessError } from '../src/safety.js';
import { StateStore } from '../src/state.js';
import { Automation } from '../src/automation.js';
import type { Buttons } from '../src/ui.js';

const CLIENT_ID = '987654-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com', CLIENT_SECRET = 'GOCSPX-testsecret_abcdefghijkl';
const ACCESS = 'ya29.test-access-token-value-0001', REFRESH = '1//test-refresh-token-value-0001';
const A = 'https://www.googleapis.com/auth/';
/** The production grant today: openid, email, gmail.modify, drive, calendar.events. */
const OLD = `openid ${A}userinfo.email ${A}gmail.modify ${A}drive ${A}calendar.events`;
const ALL = `${OLD} ${A}youtube ${A}photospicker.mediaitems.readonly ${A}photoslibrary.appendonly ${A}photoslibrary.readonly.appcreateddata`;
const NEW_LABELS = ['youtube', 'photos-picker', 'photos-upload', 'photos-albums'];
const clientJson = () => JSON.stringify({ installed: { client_id: CLIENT_ID, project_id: 'my-bot', client_secret: CLIENT_SECRET, redirect_uris: ['http://localhost'] } });
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from('JFIF\0rest-of-jpeg')]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom\0\0\0\0isomiso2mp41-video-bytes')]);

type Call = { method: string; url: string; body: Buffer; headers: Record<string, string> };
type Route = [RegExp, (call: Call) => Response | Promise<Response>];
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
async function bodyBytes(body: unknown): Promise<Buffer> {
  if (body == null) return Buffer.alloc(0);
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new Error('unexpected body type');
}
function mockFetch(t: test.TestContext, routes: Route[]) {
  const calls: Call[] = [], original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call = { method: init.method ?? 'GET', url: String(input), body: await bodyBytes(init.body), headers: Object.fromEntries(new Headers(init.headers).entries()) };
    calls.push(call);
    for (const [pattern, handler] of routes) if (pattern.test(call.url)) return handler(call);
    return json({ error: { code: 404, message: 'no route for ' + call.url, status: 'NOT_FOUND' } }, 404);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  return calls;
}
function fakeHost() {
  const panels: { text: string; buttons: Buttons; scope: string; ttlMs: number }[] = [], says: string[] = [], dismissed: string[] = [];
  const host: GoogleHost = { async panel(text, buttons, scope, ttlMs) { panels.push({ text, buttons, scope, ttlMs }); }, async dismiss(scope) { dismissed.push(scope); }, async say(text) { says.push(text); } };
  return { host, panels, says, dismissed };
}
async function connected(t: test.TestContext, extra: Route[] = [], scope = ALL) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tg-gmore-')), root = path.join(dataDir, 'workspaces', 'default');
  await mkdir(path.join(root, 'uploads'), { recursive: true });
  await writeFile(path.join(root, 'uploads', 'client_secret_987654.json'), clientJson());
  const grant = { scope };
  const routes: Route[] = [...extra, [/oauth2\.googleapis\.com\/token$/, () => json({ access_token: ACCESS, expires_in: 3599, refresh_token: REFRESH, scope: grant.scope, token_type: 'Bearer' })], [/openidconnect\.googleapis\.com\/v1\/userinfo$/, () => json({ email: 'owner@example.com' })]];
  const calls = mockFetch(t, routes);
  const { host, panels, says, dismissed } = fakeHost();
  const service = new GoogleSuite(dataDir, host, ['configured-secret-value']);
  const signIn = async () => {
    await service.connect();
    const url = new URL((panels.at(-1)!.buttons[0][0] as unknown as { url: string }).url);
    return service.finish(`http://localhost/?state=${url.searchParams.get('state')}&code=4%2F0AbCdEfGhIjKlMnOp`);
  };
  await service.setup(root, 'uploads/client_secret_987654.json');
  await signIn();
  calls.length = 0;
  return { dataDir, root, service, calls, routes, panels, says, dismissed, grant, signIn };
}
const urlButton = (buttons: Buttons) => buttons[0][0] as unknown as { text: string; url: string };

test('scopes: connect asks for every old and new scope; status reports the new ones missing until the owner signs in again', async t => {
  for (const s of Object.values(MORE_SCOPES)) assert.ok(SCOPES.includes(s), s);
  assert.ok(SCOPES.includes(A + 'gmail.modify') && SCOPES.includes(A + 'drive') && SCOPES.includes(A + 'calendar.events'));
  assert.ok(!SCOPES.some(s => /tasks|spreadsheets|documents/.test(s)), 'no Sheets/Docs/Tasks scopes');
  const p = new URL(authorizationRequest(parseClient(JSON.parse(clientJson()))).url).searchParams;
  assert.deepEqual(p.get('scope')!.split(' '), SCOPES); assert.equal(p.get('include_granted_scopes'), 'true');

  const { service, calls, grant, signIn, panels } = await connected(t, [[/drive\/v3\/files\?/, () => json({ files: [] })]], OLD);
  const before = await service.status();
  assert.deepEqual(before.grantedScopes.sort(), ['calendar', 'drive', 'email', 'gmail', 'openid']);
  assert.deepEqual(before.missingScopes, NEW_LABELS);
  assert.match(before.next, /youtube, photos-picker[\s\S]*google_connect[\s\S]*keep working/);
  await service.driveSearch('invoice', 5);
  assert.equal(calls.filter(c => /drive\/v3/.test(c.url)).length, 1, 'tools needing only old scopes keep working before the re-login');

  grant.scope = ALL;
  const done = await signIn();
  assert.deepEqual(done.missingScopes, []);
  assert.match(panels.at(-1)!.text, /YouTube, Photos/);
  const after = await service.status();
  assert.deepEqual(after.missingScopes, []); assert.equal(after.next, undefined);
  for (const label of NEW_LABELS) assert.ok(after.grantedScopes.includes(label), label);
});

test('missing scopes: new tools refuse before any request and tell the model to call google_connect', async t => {
  const { service, root, calls } = await connected(t, [], OLD);
  await writeFile(path.join(root, 'a.jpg'), JPEG);
  const cases: [() => Promise<unknown>, string, string][] = [
    [() => service.youtubeSearch('lofi', 5), 'youtube_search', 'youtube'],
    [() => service.youtubePlaylistCreate({ title: 'Mix' }), 'youtube_playlist_create', 'youtube'],
    [() => service.photosPick(), 'photos_pick', 'photos-picker'],
    [() => service.photosPickDownload(root, 'sess1'), 'photos_pick_download', 'photos-picker'],
    [() => service.photosUpload(root, ['a.jpg']), 'photos_upload', 'photos-upload'],
    [() => service.photosAlbums(), 'photos_albums', 'photos-albums'],
  ];
  for (const [call, tool, label] of cases) await assert.rejects(call(), (e: Error) => e.message.startsWith(`${tool} needs the Google "${label}" permission`) && /Call google_connect/.test(e.message) && /all permissions, old and new/.test(e.message), tool);
  assert.equal(calls.length, 0, 'nothing was sent to Google');
  assert.match(missingScopeText('photos_pick', MORE_SCOPES.picker), /"photos-picker"[\s\S]*google_finish/);
});

test('YouTube IDs, links and ISO-8601 durations are parsed', () => {
  for (const input of ['dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s', 'youtube.com/watch?feature=share&v=dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ?si=abc', 'https://m.youtube.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com/embed/dQw4w9WgXcQ', 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ', 'https://music.youtube.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/live/dQw4w9WgXcQ'])
    assert.equal(youtubeVideoId(input), 'dQw4w9WgXcQ', input);
  for (const bad of ['https://evil.example.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=short', 'not a video', 'javascript://youtube.com/watch?v=dQw4w9WgXcQ']) assert.throws(() => youtubeVideoId(bad), /YouTube video ID/, bad);
  assert.equal(youtubePlaylistId('PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf'), 'PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf');
  assert.equal(youtubePlaylistId('https://www.youtube.com/playlist?list=PLabc_123-x'), 'PLabc_123-x');
  assert.throws(() => youtubePlaylistId('https://example.com/?list=PLabc'), /playlist ID/);
  assert.deepEqual(parseDuration('PT1H2M3S'), { seconds: 3723, text: '1:02:03' });
  assert.deepEqual(parseDuration('PT4M5S'), { seconds: 245, text: '4:05' });
  assert.deepEqual(parseDuration('PT45S'), { seconds: 45, text: '0:45' });
  assert.deepEqual(parseDuration('P1DT2H'), { seconds: 93_600, text: '26:00:00' });
  assert.deepEqual(parseDuration('P0D'), { seconds: 0, text: '0:00' });
  for (const bad of ['', 'P', 'PT', '1:02', 'PT1X']) assert.equal(parseDuration(bad), undefined, bad);
});

test('YouTube search, video details and comments return compact fields', async t => {
  const { service, calls } = await connected(t, [
    [/youtube\/v3\/search\?/, () => json({ items: [{ id: { kind: 'youtube#video', videoId: 'dQw4w9WgXcQ' }, snippet: { title: 'Rock &amp; Roll &#39;87', channelTitle: 'Rick', publishedAt: '2009-10-25T06:57:33Z' } }] })],
    [/youtube\/v3\/videos\?/, () => json({ items: [{ id: 'dQw4w9WgXcQ', snippet: { title: 'Never Gonna', channelTitle: 'Rick', channelId: 'UC1', publishedAt: '2009-10-25T06:57:33Z', description: 'd'.repeat(5000), tags: ['a', 'b'] }, contentDetails: { duration: 'PT3M33S' }, statistics: { viewCount: '1700000000', likeCount: '18000000', commentCount: '2400000' } }] })],
    [/youtube\/v3\/commentThreads\?/, () => json({ items: [{ snippet: { totalReplyCount: 3, topLevelComment: { snippet: { authorDisplayName: '@fan', textOriginal: 'c'.repeat(1500), likeCount: 12, publishedAt: '2024-01-01T00:00:00Z' } } } }] })],
  ]);
  const found = await service.youtubeSearch('rick astley', 5, 'video');
  const q = new URL(calls[0].url).searchParams;
  assert.equal(q.get('q'), 'rick astley'); assert.equal(q.get('maxResults'), '5'); assert.equal(q.get('type'), 'video'); assert.equal(q.get('part'), 'snippet');
  assert.deepEqual(found.results[0], { id: 'dQw4w9WgXcQ', title: "Rock & Roll '87", channel: 'Rick', publishedAt: '2009-10-25T06:57:33Z', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  const video = await service.youtubeVideo('https://youtu.be/dQw4w9WgXcQ');
  assert.equal(new URL(calls[1].url).searchParams.get('id'), 'dQw4w9WgXcQ');
  assert.equal(video.duration, '3:33'); assert.equal(video.durationSeconds, 213); assert.equal(video.views, 1_700_000_000); assert.equal(video.likes, 18_000_000); assert.equal(video.comments, 2_400_000);
  assert.equal(video.description.length, 3001); assert.deepEqual(video.tags, ['a', 'b']);
  const comments = await service.youtubeComments('dQw4w9WgXcQ', 10, 'time');
  const cq = new URL(calls[2].url).searchParams;
  assert.equal(cq.get('videoId'), 'dQw4w9WgXcQ'); assert.equal(cq.get('order'), 'time'); assert.equal(cq.get('textFormat'), 'plainText');
  assert.equal(comments.comments[0].author, '@fan'); assert.equal(comments.comments[0].text.length, 1001); assert.equal(comments.comments[0].replies, 3);
  await assert.rejects(service.youtubeSearch('my key sk-ant-api03-abcdefghijklmnop', 5), /API key, token/);
});

test('YouTube playlists: private ones are created directly; public/unlisted and removals wait for Approve', async t => {
  const { service, calls, panels, says } = await connected(t, [
    [/youtube\/v3\/playlists\?part=snippet,status$/, call => json({ id: 'PLnew' + JSON.parse(call.body.toString()).status.privacyStatus, snippet: JSON.parse(call.body.toString()).snippet })],
    [/youtube\/v3\/playlists\?part=snippet%2CcontentDetails%2Cstatus&mine=true/, () => json({ pageInfo: { totalResults: 1 }, items: [{ id: 'PL1', snippet: { title: 'Focus' }, contentDetails: { itemCount: 7 }, status: { privacyStatus: 'private' } }] })],
    [/youtube\/v3\/playlists\?part=snippet%2Cstatus&id=PL1$/, () => json({ items: [{ id: 'PL1', snippet: { title: 'Focus' }, status: { privacyStatus: 'private' } }] })],
    [/youtube\/v3\/playlistItems\?part=snippet$/, () => json({ id: 'UExitem1', snippet: { title: 'Never Gonna', position: 0 } })],
    [/youtube\/v3\/playlistItems\?part=snippet&id=UExitem1$/, () => json({ items: [{ id: 'UExitem1', snippet: { title: 'Never Gonna', playlistId: 'PL1', position: 2 } }] })],
    [/youtube\/v3\/playlistItems\?id=UExitem1$/, () => new Response(null, { status: 204 })],
  ]);
  const creates = () => calls.filter(c => c.method === 'POST' && /youtube\/v3\/playlists\?/.test(c.url));
  const mine = await service.youtubePlaylists(50);
  assert.deepEqual(mine.playlists[0], { id: 'PL1', title: 'Focus', itemCount: 7, privacy: 'private', url: 'https://www.youtube.com/playlist?list=PL1' });

  const before = panels.length;
  const priv = await service.youtubePlaylistCreate({ title: 'Study mix', description: 'calm' });
  assert.equal(priv.created, true); assert.equal(priv.privacy, 'private'); assert.equal(panels.length, before, 'private playlists need no approval');
  assert.deepEqual(JSON.parse(creates()[0].body.toString()), { snippet: { title: 'Study mix', description: 'calm' }, status: { privacyStatus: 'private' } });

  for (const privacy of ['public', 'unlisted'] as const) {
    const made = creates().length, staged = await service.youtubePlaylistCreate({ title: `Mix ${privacy}`, privacy });
    assert.equal(staged.approvalRequested, true);
    assert.equal(creates().length, made, `${privacy} playlist is not created before Approve`);
    const panel = panels.at(-1)!;
    assert.match(panel.text, new RegExp(`^Create a ${privacy} YouTube playlist\\?\\n\\nGoogle account: owner@example\\.com\\nTitle: Mix ${privacy}\\nPrivacy: ${privacy}`));
    assert.deepEqual(panel.buttons[0].map(b => b.callback_data), ['googleok ' + staged.id, 'googleno ' + staged.id]);
    await service.decide(staged.id, privacy === 'public');
  }
  assert.equal(creates().length, 2); assert.equal(JSON.parse(creates()[1].body.toString()).status.privacyStatus, 'public');
  assert.match(says.at(-1)!, /Cancelled: create unlisted YouTube playlist/);

  const added = await service.youtubePlaylistAdd('https://www.youtube.com/playlist?list=PL1', 'https://youtu.be/dQw4w9WgXcQ');
  assert.equal(added.added, true); assert.equal(added.playlistItemId, 'UExitem1');
  assert.deepEqual(JSON.parse(calls.at(-1)!.body.toString()), { snippet: { playlistId: 'PL1', resourceId: { kind: 'youtube#video', videoId: 'dQw4w9WgXcQ' } } });

  const removal = await service.youtubePlaylistRemove('UExitem1');
  assert.equal(removal.approvalRequested, true); assert.match(panels.at(-1)!.text, /Remove this video from your YouTube playlist\?[\s\S]*Never Gonna[\s\S]*Position: 3/);
  assert.ok(!calls.some(c => c.method === 'DELETE'), 'nothing removed before Approve');
  await service.decide(removal.id, true);
  assert.equal(calls.filter(c => c.method === 'DELETE' && /playlistItems\?id=UExitem1$/.test(c.url)).length, 1);
  assert.match(says.at(-1)!, /Removed "Never Gonna"/);
  await assert.rejects(service.youtubePlaylistCreate({ title: 'x', description: 'token ghp_abcdefghijklmnopqrstuvwxyz0123' }), /API key, token/);
});

test('Photos picker: session -> owner panel with a URL button -> status -> download (=d / =dv, bearer) -> session deleted', async t => {
  const expireTime = new Date(Date.now() + 3600_000).toISOString();
  const state = { set: false };
  const media = [
    { id: 'm1', createTime: '2026-11-01T10:00:00Z', type: 'PHOTO', mediaFile: { baseUrl: 'https://lh3.googleusercontent.com/ppa/p1', mimeType: 'image/jpeg', filename: 'IMG_1.jpg' } },
    { id: 'm2', type: 'VIDEO', mediaFile: { baseUrl: 'https://video-downloads.googleusercontent.com/v2', mimeType: 'video/mp4', filename: 'clip.mp4', mediaFileMetadata: { videoMetadata: { processingStatus: 'READY' } } } },
    { id: 'm3', type: 'PHOTO', mediaFile: { baseUrl: 'https://lh3.googleusercontent.com/ppa/p3', mimeType: 'image/jpeg', filename: '../IMG_1.jpg' } },
    { id: 'm4', type: 'PHOTO', mediaFile: { baseUrl: 'https://evil.example.com/steal', mimeType: 'image/jpeg', filename: 'evil.jpg' } },
    { id: 'm5', type: 'PHOTO', mediaFile: { baseUrl: 'https://lh3.googleusercontent.com/ppa/huge', mimeType: 'image/png', filename: 'huge.png' } },
  ];
  const { service, root, calls, panels, dismissed } = await connected(t, [
    [/photospicker\.googleapis\.com\/v1\/sessions$/, () => json({ id: 'sess-1234', pickerUri: 'https://photos.google.com/picker/abc123', pollingConfig: { pollInterval: '5s', timeoutIn: '1800s' }, expireTime, mediaItemsSet: false })],
    [/photospicker\.googleapis\.com\/v1\/sessions\/sess-1234$/, call => call.method === 'DELETE' ? json({}) : json({ id: 'sess-1234', expireTime, pollingConfig: { pollInterval: '5s' }, mediaItemsSet: state.set })],
    [/photospicker\.googleapis\.com\/v1\/mediaItems\?/, () => json({ mediaItems: media })],
    [/googleusercontent\.com\/ppa\/p1=d$/, () => new Response('JPEG-ONE')],
    [/googleusercontent\.com\/ppa\/p3=d$/, () => new Response('JPEG-THREE')],
    [/googleusercontent\.com\/v2=dv$/, () => new Response('MP4-VIDEO')],
    [/googleusercontent\.com\/ppa\/huge=d$/, () => new Response('x', { headers: { 'content-length': '60000000' } })],
  ]);
  const started = await service.photosPick(3);
  assert.deepEqual(JSON.parse(calls[0].body.toString()), { pickingConfig: { maxItemCount: '3' } });
  assert.equal(calls[0].headers.authorization, 'Bearer ' + ACCESS);
  assert.equal(started.session_id, 'sess-1234'); assert.equal(started.expiresAt, expireTime); assert.equal(started.pollIntervalSeconds, 5);
  assert.ok(!JSON.stringify(started).includes('photos.google.com'), 'the picker link goes to the owner panel, not the model');
  const panel = panels.at(-1)!;
  assert.equal(panel.scope, 'google-photos-sess-1234'); assert.deepEqual(urlButton(panel.buttons), { text: 'Open Google Photos', url: 'https://photos.google.com/picker/abc123' });
  assert.match(panel.text, /select the photos or videos[\s\S]*tap Done[\s\S]*only what you pick/);

  const waiting = await service.photosPickStatus('sess-1234');
  assert.equal(waiting.mediaItemsSet, false); assert.match(waiting.next, /not tapped Done/);
  await assert.rejects(service.photosPickDownload(root, 'sess-1234'), /not finished picking/);
  state.set = true;
  assert.equal((await service.photosPickStatus('sess-1234')).mediaItemsSet, true);

  calls.length = 0;
  const result = await service.photosPickDownload(root, 'sess-1234', 50);
  assert.equal(new URL(calls.find(c => /mediaItems\?/.test(c.url))!.url).searchParams.get('sessionId'), 'sess-1234');
  const media1 = calls.find(c => /p1=d$/.test(c.url))!, video = calls.find(c => /v2=dv$/.test(c.url))!;
  assert.equal(media1.headers.authorization, 'Bearer ' + ACCESS); assert.equal(video.headers.authorization, 'Bearer ' + ACCESS);
  assert.ok(!calls.some(c => /evil\.example\.com/.test(c.url)), 'the bearer token never goes to a non-Google host');
  assert.deepEqual(result.files.map((f: { path: string }) => f.path), ['tmp/photos/sess-1234/IMG_1.jpg', 'tmp/photos/sess-1234/clip.mp4', 'tmp/photos/sess-1234/IMG_1-1.jpg']);
  assert.equal(await readFile(path.join(root, 'tmp/photos/sess-1234/IMG_1.jpg'), 'utf8'), 'JPEG-ONE');
  assert.equal(await readFile(path.join(root, 'tmp/photos/sess-1234/IMG_1-1.jpg'), 'utf8'), 'JPEG-THREE');
  assert.equal(await readFile(path.join(root, 'tmp/photos/sess-1234/clip.mp4'), 'utf8'), 'MP4-VIDEO');
  assert.deepEqual(result.skipped.map((s: { name: string }) => s.name), ['evil.jpg', 'huge.png']); assert.match(result.skipped[1].reason, /larger than 50\.0 MB/);
  assert.equal(result.remaining, 0); assert.equal(result.sessionDeleted, true);
  assert.equal(calls.filter(c => c.method === 'DELETE' && /sessions\/sess-1234$/.test(c.url)).length, 1, 'session deleted after download');
  assert.ok(dismissed.includes('google-photos-sess-1234'));
  assert.deepEqual((await readdir(path.join(root, 'tmp'))).sort(), ['photos'], 'downloads stay under tmp/photos');

  const second = await service.photosPick();
  assert.equal(JSON.parse(calls.at(-1)!.body.toString()).pickingConfig, undefined);
  const cancelled = await service.photosPickCancel(second.session_id);
  assert.equal(cancelled.cancelled, true); assert.equal(calls.at(-1)!.method, 'DELETE');
  await assert.rejects(saveProjectTmp(root, 'photos/..', 'x.jpg', Buffer.from('x')), PathAccessError);
});

test('Photos picker: a refused Telegram panel cancels the session; a non-Google picker link is refused', async t => {
  const { service, calls } = await connected(t, [
    [/photospicker\.googleapis\.com\/v1\/sessions$/, () => json({ id: 'sess-evil', pickerUri: 'https://evil.example.com/picker', expireTime: new Date(Date.now() + 3600_000).toISOString() })],
    [/photospicker\.googleapis\.com\/v1\/sessions\/sess-evil$/, () => json({})],
  ]);
  await assert.rejects(service.photosPick(), /usable picker link/);
  assert.equal(calls.filter(c => c.method === 'DELETE').length, 1);
});

test('photos_upload: raw byte upload then one batchCreate; albums are app-created and reused by title', async t => {
  let n = 0;
  const { service, root, calls } = await connected(t, [
    [/photoslibrary\.googleapis\.com\/v1\/uploads$/, () => new Response(`upload-token-${++n}`)],
    [/photoslibrary\.googleapis\.com\/v1\/albums\?/, () => json({ albums: [{ id: 'alb1', title: 'Goa Trip', mediaItemsCount: '4', productUrl: 'https://photos.google.com/lr/album/alb1' }] })],
    [/photoslibrary\.googleapis\.com\/v1\/albums$/, call => json({ id: 'alb2', title: JSON.parse(call.body.toString()).album.title, productUrl: 'https://photos.google.com/lr/album/alb2' })],
    [/photoslibrary\.googleapis\.com\/v1\/mediaItems:batchCreate$/, call => json({ newMediaItemResults: JSON.parse(call.body.toString()).newMediaItems.map((m: { simpleMediaItem: { uploadToken: string } }, i: number) => i === 2 ? { uploadToken: m.simpleMediaItem.uploadToken, status: { code: 3, message: 'Failed: unsupported' } } : { uploadToken: m.simpleMediaItem.uploadToken, status: { message: 'Success' }, mediaItem: { id: 'item' + i, productUrl: 'https://photos.google.com/lr/photo/item' + i } }) })],
  ]);
  await mkdir(path.join(root, 'pics'));
  await writeFile(path.join(root, 'pics', 'beach.jpg'), JPEG); await writeFile(path.join(root, 'pics', 'waves.mp4'), MP4); await writeFile(path.join(root, 'pics', 'odd.JPG'), JPEG);
  const result = await service.photosUpload(root, ['pics/beach.jpg', 'pics/waves.mp4', 'pics/odd.JPG']);
  const uploads = calls.filter(c => /\/v1\/uploads$/.test(c.url));
  assert.equal(uploads.length, 3);
  assert.equal(uploads[0].method, 'POST'); assert.equal(uploads[0].headers['x-goog-upload-protocol'], 'raw'); assert.equal(uploads[0].headers['x-goog-upload-content-type'], 'image/jpeg');
  assert.equal(uploads[0].headers['content-type'], 'application/octet-stream'); assert.equal(uploads[0].headers.authorization, 'Bearer ' + ACCESS);
  assert.ok(uploads[0].body.equals(JPEG)); assert.ok(uploads[1].body.equals(MP4)); assert.equal(uploads[1].headers['x-goog-upload-content-type'], 'video/mp4');
  const batch = calls.find(c => /batchCreate$/.test(c.url))!;
  assert.ok(calls.indexOf(batch) > calls.indexOf(uploads[2]), 'batchCreate runs after the byte uploads');
  assert.deepEqual(JSON.parse(batch.body.toString()), { newMediaItems: [{ simpleMediaItem: { uploadToken: 'upload-token-1', fileName: 'beach.jpg' } }, { simpleMediaItem: { uploadToken: 'upload-token-2', fileName: 'waves.mp4' } }, { simpleMediaItem: { uploadToken: 'upload-token-3', fileName: 'odd.JPG' } }] });
  assert.equal(result.uploaded, 2); assert.equal(result.failed, 1); assert.equal(result.album, null);
  assert.deepEqual(result.items[0], { file: 'pics/beach.jpg', uploaded: true, id: 'item0', productUrl: 'https://photos.google.com/lr/photo/item0' });
  assert.match(result.items[2].error, /unsupported/);

  calls.length = 0;
  const reused = await service.photosUpload(root, ['pics/beach.jpg'], 'goa trip');
  assert.equal(reused.album.id, 'alb1'); assert.equal(reused.album.created, false);
  assert.ok(!calls.some(c => c.method === 'POST' && /v1\/albums$/.test(c.url)));
  assert.equal(new URL(calls.find(c => /albums\?/.test(c.url))!.url).searchParams.get('excludeNonAppCreatedData'), 'true');
  assert.equal(JSON.parse(calls.find(c => /batchCreate$/.test(c.url))!.body.toString()).albumId, 'alb1');
  calls.length = 0;
  const fresh = await service.photosUpload(root, ['pics/waves.mp4'], 'Diwali 2026');
  assert.equal(fresh.album.id, 'alb2'); assert.equal(fresh.album.created, true);
  assert.deepEqual(JSON.parse(calls.find(c => c.method === 'POST' && /v1\/albums$/.test(c.url))!.body.toString()), { album: { title: 'Diwali 2026' } });
  assert.equal(JSON.parse(calls.find(c => /batchCreate$/.test(c.url))!.body.toString()).albumId, 'alb2');

  const albums = await service.photosAlbums();
  assert.deepEqual(albums.albums, [{ id: 'alb1', title: 'Goa Trip', items: 4, productUrl: 'https://photos.google.com/lr/album/alb1' }]);
});

test('photos_upload path guard: only regular photo/video files inside the project; nothing is uploaded on refusal', async t => {
  const { service, root, calls } = await connected(t, [[/photoslibrary/, () => new Response('token')]]);
  await writeFile(path.join(root, '.env'), 'X=1'); await writeFile(path.join(root, 'notes.jpg'), 'my key is configured-secret-value');
  await writeFile(path.join(root, 'ok.jpg'), JPEG);
  await mkdir(path.join(root, '..', 'outside'), { recursive: true }); await writeFile(path.join(root, '..', 'outside', 'o.jpg'), JPEG);
  await symlink(path.join(root, '..', 'outside', 'o.jpg'), path.join(root, 'link.jpg'));
  for (const bad of ['../outside/o.jpg', '/etc/passwd', 'link.jpg', 'missing.jpg', 'uploads']) await assert.rejects(service.photosUpload(root, ['ok.jpg', bad]), PathAccessError, bad);
  await assert.rejects(service.photosUpload(root, ['ok.jpg', 'notes.jpg']), /notes\.jpg is not a photo or video/);
  await assert.rejects(service.photosUpload(root, ['ok.jpg'], 'album sk-ant-api03-abcdefghijklmnop'), /API key, token/);
  assert.equal(calls.length, 0, 'every file is checked before anything is uploaded');
  assert.equal(mediaType(JPEG), 'image/jpeg'); assert.equal(mediaType(MP4), 'video/mp4'); assert.equal(mediaType(Buffer.from('plain text file here')), undefined);
  assert.equal(mediaType(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic\0\0\0\0mif1heic')])), 'image/heic');
  assert.equal(mediaType(Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  \0\0\0\0qt  ')])), 'video/quicktime');
});

test('workspace server exposes the YouTube and Photos tools (auto-allowed); schema rejects unsafe session IDs; the prompt says Approve', async t => {
  assert.ok(MORE_GOOGLE_NAMES.every(n => GOOGLE_TOOL_NAMES.includes('mcp__workspace__' + n) && AUTO_WORKSPACE_TOOL_NAMES.includes('mcp__workspace__' + n)));
  assert.ok(!MORE_GOOGLE_NAMES.some(n => /^(?:sheets|docs|tasks)_/.test(n)));
  assert.match(GOOGLE_PROMPT, /YouTube and Photos/); assert.match(GOOGLE_PROMPT, /photos_pick/); assert.match(GOOGLE_PROMPT, /public\/unlisted YouTube playlists and youtube_playlist_remove/); assert.match(GOOGLE_PROMPT, /never done until google_status/);
  assert.doesNotMatch(GOOGLE_PROMPT, /Sheets|Docs|Tasks/);
  const { service, root } = await connected(t, [], OLD);
  const store = await StateStore.open(path.join(root, 'state.json'));
  const server = workspaceServer({ root, project: 'default', automation: new Automation(store), deliver: async () => {}, backup: async () => {}, google: { service, root }, secrets: ['configured-secret-value'] });
  const client = new Client({ name: 'gmore-test', version: '1' }), [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.instance.connect(b); await client.connect(a);
    const names = (await client.listTools()).tools.map(x => x.name);
    for (const n of MORE_GOOGLE_NAMES) assert.ok(names.includes(n), n);
    const missing = await client.callTool({ name: 'youtube_search', arguments: { query: 'lofi' } });
    assert.equal(missing.isError, true); assert.match(JSON.stringify(missing.content), /google_connect/);
    const traversal = await client.callTool({ name: 'photos_pick_download', arguments: { session_id: '../../etc' } });
    assert.equal(traversal.isError, true);
    const outside = await client.callTool({ name: 'photos_upload', arguments: { files: ['../x.jpg'] } });
    assert.equal(outside.isError, true); assert.match(JSON.stringify(outside.content), /google_connect|not allowed|inside the current project/);
  } finally { await client.close(); await server.instance.close(); }
});

test('disconnect drops open picker sessions and their buttons', async t => {
  const { service, dismissed } = await connected(t, [
    [/photospicker\.googleapis\.com\/v1\/sessions$/, () => json({ id: 'sess-9', pickerUri: 'https://photos.google.com/picker/x', expireTime: new Date(Date.now() + 3600_000).toISOString() })],
    [/oauth2\.googleapis\.com\/revoke$/, () => new Response('', { status: 200 })],
  ]);
  await service.photosPick();
  await service.disconnect();
  assert.ok(dismissed.includes('google-photos-sess-9'));
  await assert.rejects(service.photosPickStatus('sess-9'), /not connected/);
});

test('youtube_playlist_add: a private playlist is changed directly; a public or unlisted one waits for Approve', async t => {
  const privacy: Record<string, string> = { PLpriv: 'private', PLpub: 'public', PLunl: 'unlisted' };
  const { service, calls, panels, says } = await connected(t, [
    [/youtube\/v3\/playlists\?part=snippet%2Cstatus&id=/, call => { const id = new URL(call.url).searchParams.get('id')!; return json({ items: privacy[id] ? [{ id, snippet: { title: 'List ' + id }, status: { privacyStatus: privacy[id] } }] : [] }); }],
    [/youtube\/v3\/videos\?part=snippet&id=dQw4w9WgXcQ$/, () => json({ items: [{ id: 'dQw4w9WgXcQ', snippet: { title: 'Never Gonna' } }] })],
    [/youtube\/v3\/playlistItems\?part=snippet$/, call => json({ id: 'item-' + JSON.parse(call.body.toString()).snippet.playlistId, snippet: { title: 'Never Gonna', position: 4 } })],
  ]);
  const adds = () => calls.filter(c => c.method === 'POST' && /playlistItems/.test(c.url)), before = panels.length;
  const direct = await service.youtubePlaylistAdd('PLpriv', 'dQw4w9WgXcQ');
  assert.equal(direct.added, true); assert.equal(direct.privacy, 'private'); assert.equal(adds().length, 1); assert.equal(panels.length, before, 'a private playlist needs no approval');
  for (const id of ['PLpub', 'PLunl']) {
    const made = adds().length, staged = await service.youtubePlaylistAdd('https://www.youtube.com/playlist?list=' + id, 'https://youtu.be/dQw4w9WgXcQ');
    assert.equal(staged.approvalRequested, true); assert.equal(adds().length, made, `${id}: nothing added before Approve`);
    assert.match(panels.at(-1)!.text, new RegExp(`^Add this video to your ${privacy[id]} YouTube playlist\\?[\\s\\S]*Video: Never Gonna[\\s\\S]*Playlist: List ${id} \\(${privacy[id]}\\)`));
    assert.deepEqual(panels.at(-1)!.buttons[0].map(b => b.callback_data), ['googleok ' + staged.id, 'googleno ' + staged.id]);
    await service.decide(staged.id, id === 'PLpub');
  }
  assert.equal(adds().length, 2); assert.equal(JSON.parse(adds()[1].body.toString()).snippet.playlistId, 'PLpub');
  assert.match(says.at(-1)!, /Cancelled: add a video to unlisted YouTube playlist/);
  await assert.rejects(service.youtubePlaylistAdd('PLmissing', 'dQw4w9WgXcQ'), /No YouTube playlist has that ID/);
});

test('Photos picker download: an interrupted item is skipped with a retry note and the items already saved are returned', async t => {
  const expireTime = new Date(Date.now() + 3600_000).toISOString();
  const media = [
    { id: 'a1', type: 'PHOTO', mediaFile: { baseUrl: 'https://lh3.googleusercontent.com/ppa/ok1', mimeType: 'image/jpeg', filename: 'one.jpg' } },
    { id: 'a2', type: 'PHOTO', mediaFile: { baseUrl: 'https://lh3.googleusercontent.com/ppa/cut', mimeType: 'image/jpeg', filename: 'two.jpg' } },
    { id: 'a3', type: 'PHOTO', mediaFile: { baseUrl: 'https://lh3.googleusercontent.com/ppa/ok3', mimeType: 'image/jpeg', filename: 'three.jpg' } },
  ];
  let cut = true;
  const { service, root } = await connected(t, [
    [/photospicker\.googleapis\.com\/v1\/sessions$/, () => json({ id: 'sess-cut', pickerUri: 'https://photos.google.com/picker/x', expireTime })],
    [/photospicker\.googleapis\.com\/v1\/sessions\/sess-cut$/, call => call.method === 'DELETE' ? json({}) : json({ id: 'sess-cut', expireTime, mediaItemsSet: true })],
    [/photospicker\.googleapis\.com\/v1\/mediaItems\?/, () => json({ mediaItems: media })],
    [/ppa\/ok1=d$/, () => new Response('ONE')], [/ppa\/ok3=d$/, () => new Response('THREE')],
    [/ppa\/cut=d$/, () => cut ? new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.error(new TypeError('terminated')); } })) : new Response('TWO')],
  ]);
  await service.photosPick();
  const first = await service.photosPickDownload(root, 'sess-cut');
  assert.deepEqual(first.files.map((f: { name: string }) => f.name), ['one.jpg', 'three.jpg']);
  assert.deepEqual(first.skipped, [{ name: 'two.jpg', reason: 'Photos download: download interrupted; retry.' }]);
  assert.equal(first.sessionDeleted, false); assert.match(first.next, /again for the rest/);
  await assert.rejects(readFile(path.join(root, 'tmp/photos/sess-cut/two.jpg')));
  cut = false;
  const second = await service.photosPickDownload(root, 'sess-cut');
  assert.deepEqual(second.files.map((f: { name: string }) => f.name), ['two.jpg'], 'saved items are not downloaded twice');
  assert.equal(second.sessionDeleted, true); assert.equal(await readFile(path.join(root, 'tmp/photos/sess-cut/two.jpg'), 'utf8'), 'TWO');
});
