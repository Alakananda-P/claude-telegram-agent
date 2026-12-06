#!/usr/bin/env node
/**
 * Myra Remote PC Agent (Prototype)
 * Zero-dependency WebSocket JSON-RPC server + optional cloudflared Quick Tunnel.
 * Supports screen capture, mouse/keyboard control, file ops, shell exec, and snapshot-based revert.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function parseArgs(argv) {
  const out = { noTunnel: false, port: 0, pin: '', id: '', snapshotDir: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-tunnel') out.noTunnel = true;
    else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]) || 0;
    else if (a === '--pin' && argv[i + 1]) out.pin = String(argv[++i]);
    else if (a === '--id' && argv[i + 1]) out.id = String(argv[++i]);
    else if (a === '--snapshot-dir' && argv[i + 1]) out.snapshotDir = String(argv[++i]);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const SESSION_ID = args.id || `${crypto.randomInt(100, 999)}-${crypto.randomInt(100, 999)}`;
const PIN = args.pin || String(crypto.randomInt(100000, 999999));
const SNAPSHOT_ROOT = args.snapshotDir
  || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'MyraRemoteAgent', 'snapshots');

// ---------------------------------------------------------------------------
// Minimal RFC 6455 WebSocket Frame Codec (zero dependencies)
// ---------------------------------------------------------------------------
function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function attachWebSocket(socket, onMessage, onClose) {
  let buffer = Buffer.alloc(0);
  let fragments = [];
  let fragOpcode = 0;

  const sendText = (text) => {
    if (!socket.destroyed) socket.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8')));
  };
  const sendPong = (buf) => {
    if (!socket.destroyed) socket.write(encodeWsFrame(0xA, buf));
  };
  const close = () => {
    if (!socket.destroyed) {
      socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
      socket.end();
    }
  };

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        payloadLen = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;

      const mask = masked ? buffer.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
      buffer = buffer.subarray(offset + payloadLen);

      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }

      if (opcode === 0x8) {
        close();
        return;
      }
      if (opcode === 0x9) {
        sendPong(payload);
        continue;
      }
      if (opcode === 0xA) continue;

      if (opcode !== 0x0) {
        fragOpcode = opcode;
        fragments = [payload];
      } else {
        fragments.push(payload);
      }

      if (fin && (fragOpcode === 0x1 || fragOpcode === 0x2)) {
        const full = Buffer.concat(fragments);
        fragments = [];
        fragOpcode = 0;
        onMessage(full.toString('utf8'));
      }
    }
  });

  socket.on('close', () => onClose?.());
  socket.on('error', () => onClose?.());
  return { sendText, close };
}

// ---------------------------------------------------------------------------
// Pre-Mutation Snapshot & Revert Engine
// ---------------------------------------------------------------------------
async function ensureSnapshotRoot() {
  await fs.mkdir(SNAPSHOT_ROOT, { recursive: true });
}

function journalFile() {
  return path.join(SNAPSHOT_ROOT, 'journal.json');
}

async function loadJournal() {
  await ensureSnapshotRoot();
  try {
    const raw = await fs.readFile(journalFile(), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveJournal(entries) {
  await ensureSnapshotRoot();
  const capped = entries.slice(-100);
  await fs.writeFile(journalFile(), JSON.stringify(capped, null, 2), 'utf8');
}

async function snapshotBeforeFileMutation(kind, targetPath) {
  const absPath = path.resolve(targetPath);
  const actionId = crypto.randomBytes(6).toString('hex');
  const snapDir = path.join(SNAPSHOT_ROOT, actionId);
  await fs.mkdir(snapDir, { recursive: true });

  let existed = false;
  let snapshotFile = null;
  try {
    const st = await fs.stat(absPath);
    if (!st.isFile()) throw new Error('Only regular files are supported for mutation snapshot.');
    existed = true;
    snapshotFile = path.join(snapDir, 'original.bin');
    await fs.copyFile(absPath, snapshotFile);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const entry = {
    actionId,
    kind,
    path: absPath,
    existed,
    snapshotFile,
    timestamp: new Date().toISOString(),
    status: 'applied',
  };
  const journal = await loadJournal();
  journal.push(entry);
  await saveJournal(journal);
  return entry;
}

async function markEntryReverted(actionId) {
  const journal = await loadJournal();
  const item = journal.find((e) => e.actionId === actionId);
  if (item) {
    item.status = 'reverted';
    item.revertedAt = new Date().toISOString();
    await saveJournal(journal);
  }
  return item;
}

async function revertAction(requestedId) {
  const journal = await loadJournal();
  const candidates = journal.filter((e) => e.status === 'applied');
  const entry = requestedId && requestedId !== 'last'
    ? candidates.find((e) => e.actionId === requestedId)
    : candidates.at(-1);

  if (!entry) {
    throw new Error(requestedId ? `No revertable action found for id "${requestedId}".` : 'No revertable actions found.');
  }

  if (entry.existed) {
    if (!entry.snapshotFile) throw new Error('Snapshot data is missing for this action.');
    await fs.mkdir(path.dirname(entry.path), { recursive: true });
    await fs.copyFile(entry.snapshotFile, entry.path);
  } else {
    await fs.rm(entry.path, { force: true });
  }

  const updated = await markEntryReverted(entry.actionId);
  return {
    reverted: true,
    actionId: entry.actionId,
    kind: entry.kind,
    path: entry.path,
    restoredPreviousFile: entry.existed,
    removedCreatedFile: !entry.existed,
    revertedAt: updated?.revertedAt ?? new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// PowerShell Helpers (Windows Screen / Mouse / Keyboard)
// ---------------------------------------------------------------------------
async function runPowerShell(script, timeoutMs = 15000) {
  if (process.platform !== 'win32') {
    throw new Error('Screen/Mouse/Keyboard GUI controls require Windows.');
  }
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { timeout: timeoutMs, windowsHide: true, maxBuffer: 25 * 1024 * 1024 }
  );
  return stdout.trim();
}

async function captureScreenshot() {
  const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
$gfx.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$gfx.Dispose()
$bmp.Dispose()
$b64 = [Convert]::ToBase64String($ms.ToArray())
$ms.Dispose()
Write-Output ("$($bounds.Width)|$($bounds.Height)|$b64")
`;
  const out = await runPowerShell(script, 20000);
  const [w, h, base64] = out.split('|');
  return { width: Number(w), height: Number(h), mimeType: 'image/png', base64 };
}

async function controlMouse({ action, x, y, delta }) {
  const moveCode = (typeof x === 'number' && typeof y === 'number')
    ? `[WinMouse]::SetCursorPos(${Math.round(x)}, ${Math.round(y)}) | Out-Null`
    : '';
  let eventCode = '';
  if (action === 'click') {
    eventCode = '[WinMouse]::mouse_event(0x0002,0,0,0,0); [WinMouse]::mouse_event(0x0004,0,0,0,0);';
  } else if (action === 'double_click') {
    eventCode = '[WinMouse]::mouse_event(0x0002,0,0,0,0); [WinMouse]::mouse_event(0x0004,0,0,0,0); Start-Sleep -Milliseconds 60; [WinMouse]::mouse_event(0x0002,0,0,0,0); [WinMouse]::mouse_event(0x0004,0,0,0,0);';
  } else if (action === 'right_click') {
    eventCode = '[WinMouse]::mouse_event(0x0008,0,0,0,0); [WinMouse]::mouse_event(0x0010,0,0,0,0);';
  } else if (action === 'scroll') {
    eventCode = `[WinMouse]::mouse_event(0x0800,0,0,${Math.round(delta ?? -120)},0);`;
  }

  const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WinMouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, int dwExtraInfo);
}
"@
${moveCode}
${eventCode}
Write-Output "ok"
`;
  await runPowerShell(script, 10000);
  return { ok: true, action, x, y };
}

async function controlKeyboard({ action, text, key }) {
  const payload = action === 'type' ? String(text ?? '') : String(key ?? '');
  const escaped = payload.replace(/'/g, "''");
  const script = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${escaped}')
Write-Output "ok"
`;
  await runPowerShell(script, 10000);
  return { ok: true, action };
}

// ---------------------------------------------------------------------------
// JSON-RPC Method Dispatch
// ---------------------------------------------------------------------------
async function handleRpc(method, params = {}) {
  switch (method) {
    case 'ping':
      return { ok: true, sessionId: SESSION_ID, host: os.hostname(), platform: process.platform, time: new Date().toISOString() };

    case 'screenshot':
      return await captureScreenshot();

    case 'mouse':
      return await controlMouse(params);

    case 'keyboard':
      return await controlKeyboard(params);

    case 'list_dir': {
      const target = path.resolve(String(params.path || os.homedir()));
      const entries = await fs.readdir(target, { withFileTypes: true });
      const items = await Promise.all(entries.slice(0, 200).map(async (e) => {
        const full = path.join(target, e.name);
        let size = 0;
        let mtime = '';
        try {
          const st = await fs.stat(full);
          size = st.size;
          mtime = st.mtime.toISOString();
        } catch {}
        return { name: e.name, type: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other', size, mtime };
      }));
      return { path: target, count: items.length, truncated: entries.length > 200, items };
    }

    case 'read_file': {
      const target = path.resolve(String(params.path));
      const maxBytes = Math.min(Number(params.maxBytes) || 262144, 2 * 1024 * 1024);
      const buf = await fs.readFile(target);
      const slice = buf.subarray(0, maxBytes);
      const encoding = params.encoding === 'base64' ? 'base64' : 'utf8';
      return {
        path: target,
        size: buf.length,
        truncated: buf.length > maxBytes,
        encoding,
        content: slice.toString(encoding),
      };
    }

    case 'write_file': {
      const target = path.resolve(String(params.path));
      const encoding = params.encoding === 'base64' ? 'base64' : 'utf8';
      const data = Buffer.from(String(params.content ?? ''), encoding);
      const snap = await snapshotBeforeFileMutation('write_file', target);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, data);
      return { written: true, path: target, bytes: data.length, actionId: snap.actionId, existedBefore: snap.existed };
    }

    case 'delete_file': {
      const target = path.resolve(String(params.path));
      const st = await fs.stat(target);
      if (!st.isFile()) throw new Error('Only regular files can be deleted.');
      const snap = await snapshotBeforeFileMutation('delete_file', target);
      await fs.rm(target);
      return { deleted: true, path: target, actionId: snap.actionId };
    }

    case 'exec': {
      const command = String(params.command ?? '');
      const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 30000, 1000), 120000);
      const useCmd = params.shell === 'cmd' || process.platform !== 'win32';
      const bin = process.platform === 'win32'
        ? (useCmd ? 'cmd.exe' : 'powershell.exe')
        : '/bin/sh';
      const cmdArgs = process.platform === 'win32'
        ? (useCmd ? ['/c', command] : ['-NoProfile', '-NonInteractive', '-Command', command])
        : ['-c', command];

      try {
        const { stdout, stderr } = await execFileAsync(bin, cmdArgs, {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
        });
        return { exitCode: 0, stdout: stdout.slice(0, 32000), stderr: stderr.slice(0, 8000) };
      } catch (err) {
        return {
          exitCode: typeof err?.code === 'number' ? err.code : 1,
          stdout: String(err?.stdout ?? '').slice(0, 32000),
          stderr: String(err?.stderr ?? err?.message ?? 'Execution failed').slice(0, 8000),
        };
      }
    }

    case 'revert_list': {
      const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 100);
      const journal = await loadJournal();
      return { actions: journal.slice(-limit).reverse() };
    }

    case 'revert':
      return await revertAction(params.actionId ? String(params.actionId) : undefined);

    default:
      throw new Error(`Unknown RPC method: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket Server + cloudflared Quick Tunnel
// ---------------------------------------------------------------------------
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ service: 'myra-remote-pc-agent', sessionId: SESSION_ID }));
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  let authenticated = false;
  const ws = attachWebSocket(socket, async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const { id, method, params } = msg ?? {};
    const reply = (payload) => ws.sendText(JSON.stringify({ id, ...payload }));

    if (method === 'auth') {
      if (params?.sessionId === SESSION_ID && params?.pin === PIN) {
        authenticated = true;
        reply({ ok: true, result: { authenticated: true, sessionId: SESSION_ID, host: os.hostname(), platform: process.platform } });
      } else {
        reply({ ok: false, error: 'Invalid Session ID or PIN.' });
      }
      return;
    }

    if (!authenticated) {
      reply({ ok: false, error: 'Not authenticated. Call auth first.' });
      return;
    }

    try {
      const result = await handleRpc(method, params);
      reply({ ok: true, result });
    } catch (err) {
      reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
});

let tunnelProc;

function startCloudflared(port) {
  return new Promise((resolve, reject) => {
    const localExe = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), 'cloudflared.exe');
    const bin = process.platform === 'win32' ? 'cloudflared' : 'cloudflared';
    const spawnBin = async () => {
      try { await fs.access(localExe); return localExe; } catch { return bin; }
    };

    spawnBin().then((exe) => {
      const proc = spawn(exe, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      tunnelProc = proc;
      let resolved = false;
      const onData = (chunk) => {
        const text = chunk.toString('utf8');
        const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m && !resolved) {
          resolved = true;
          resolve(m[0]);
        }
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('error', (err) => {
        if (!resolved) reject(err);
      });
      proc.on('exit', (code) => {
        if (!resolved) reject(new Error(`cloudflared exited with code ${code}`));
      });
      setTimeout(() => {
        if (!resolved) reject(new Error('Timed out waiting for cloudflared tunnel URL.'));
      }, 25000);
    }).catch(reject);
  });
}

server.listen(args.port, '127.0.0.1', async () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : args.port;
  console.log(`\n[Myra Remote PC Agent] Listening on http://127.0.0.1:${port}`);
  console.log(`Session ID : ${SESSION_ID}`);
  console.log(`PIN        : ${PIN}`);
  console.log(`Snapshots  : ${SNAPSHOT_ROOT}`);

  if (args.noTunnel) {
    console.log(`Local WS   : ws://127.0.0.1:${port}`);
    console.log(`Telegram   : /pc connect ws://127.0.0.1:${port} ${SESSION_ID} ${PIN}\n`);
    return;
  }

  try {
    console.log('Starting cloudflared Quick Tunnel...');
    const url = await startCloudflared(port);
    const wss = url.replace(/^https:/, 'wss:');
    console.log(`\nTunnel Ready!`);
    console.log(`Paste this to Myra in Telegram:\n`);
    console.log(`  pc connect ${wss} ${SESSION_ID} ${PIN}\n`);
  } catch (err) {
    console.error(`\n[cloudflared error] ${err instanceof Error ? err.message : String(err)}`);
    console.error('Install cloudflared (`winget install Cloudflare.cloudflared`) or run with `--no-tunnel` for local testing.');
  }
});

function shutdown() {
  tunnelProc?.kill();
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
