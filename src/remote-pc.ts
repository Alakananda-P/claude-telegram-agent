/** Remote PC Agent host engine: connects via WebSocket (e.g. cloudflared Quick Tunnel or local ws://)
 * to pc-agent/myra-pc-agent.mjs, gates risky actions behind tracked inline Telegram approvals, and exposes
 * snapshot-based revert controls. */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { button, type Buttons } from './ui.js';

export class RemotePcError extends Error {}

export const REMOTE_PC_TTL_MS = 30 * 60_000;
/** Host-only callback data: 16-hex token is never exposed in approval buttons directly to the model. */
export const REMOTE_PC_CALLBACK = /^rpc(ok|no|rev) ([a-f0-9]{16})$/;

export interface RemotePcHost {
  panel(text: string, buttons: Buttons, scope: string, ttlMs: number): Promise<number | undefined>;
  dismiss(scope: string): Promise<void>;
  say(text: string): Promise<void>;
}

export interface RemotePcSavedSession {
  url: string;
  sessionId: string;
  pin: string;
  host?: string;
  platform?: string;
  connectedAt: string;
}

export interface RevertEntry {
  actionId: string;
  kind: string;
  path: string;
  existed: boolean;
  timestamp: string;
  status: 'applied' | 'reverted';
  revertedAt?: string;
}

interface PendingAction {
  token: string;
  scope: string;
  expires: number;
  panelId?: number;
  summary: string;
  execute: () => Promise<{ message: string; revertActionId?: string; targetPath?: string }>;
}

interface PendingRevert {
  token: string;
  scope: string;
  expires: number;
  panelId?: number;
  actionId: string;
  targetPath: string;
}

/** Conservative check: read-only inspection commands run directly; mutating, piped, redirected, or system commands require Approve. */
const RISKY_COMMAND_RE = /(?:^|[\s;|&(])(del|erase|rmdir|rd|rm|remove-item|ri|set-content|sc|add-content|out-file|copy-item|cp|move-item|mv|rename-item|ren|mkdir|md|new-item|ni|clear-content|format|diskpart|bcdedit|shutdown|restart-computer|stop-computer|taskkill|stop-process|kill|reg|net|netsh|icacls|takeown|attrib|cipher|sfc|dism|set-executionpolicy|invoke-expression|iex|invoke-webrequest|iwr|curl|wget|powershell|pwsh|cmd)(?=$|[\s;|&(])|[><|]|&&|\|\|/i;

export function isRiskyCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return true;
  if (trimmed.length > 1000) return true;
  return RISKY_COMMAND_RE.test(trimmed);
}

function normalizeWsUrl(raw: string): string {
  const trimmed = raw.trim();
  let u: URL;
  try { u = new URL(trimmed); } catch { throw new RemotePcError('Give a valid wss:// or ws:// URL.'); }
  if (u.protocol === 'https:') u.protocol = 'wss:';
  else if (u.protocol === 'http:') u.protocol = 'ws:';
  if (u.protocol !== 'wss:' && u.protocol !== 'ws:') {
    throw new RemotePcError('Remote PC URL must use wss://, ws://, https://, or http://.');
  }
  return u.toString().replace(/\/$/, '');
}

export class RemotePcService {
  private ws?: WebSocket;
  private inflight = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private saved?: RemotePcSavedSession;
  private connectedInfo?: { host: string; platform: string; sessionId: string; url: string };
  private pending = new Map<string, PendingAction>();
  private reverts = new Map<string, PendingRevert>();

  constructor(private dataDir: string, private host: RemotePcHost, private now: () => number = Date.now) {}

  private stateFile(): string {
    return path.join(this.dataDir, 'bot', 'remote-pc.json');
  }

  private prune(): void {
    const t = this.now();
    for (const [token, req] of this.pending) {
      if (req.expires <= t) {
        this.pending.delete(token);
        void this.host.dismiss(req.scope).catch(() => {});
      }
    }
    for (const [token, rev] of this.reverts) {
      if (rev.expires <= t) {
        this.reverts.delete(token);
        void this.host.dismiss(rev.scope).catch(() => {});
      }
    }
  }

  async resume(): Promise<void> {
    try {
      const raw = await readFile(this.stateFile(), 'utf8');
      const parsed = JSON.parse(raw) as RemotePcSavedSession;
      if (parsed?.url && parsed?.sessionId && parsed?.pin) {
        this.saved = parsed;
        await this.connect(parsed.url, parsed.sessionId, parsed.pin, { silent: true }).catch(() => {});
      }
    } catch {
      // No saved connection yet or tunnel already closed; stay disconnected cleanly.
    }
  }

  async stop(): Promise<void> {
    this.closeSocket('Shutting down.');
  }

  private closeSocket(reason = 'Disconnected'): void {
    for (const [id, entry] of this.inflight) {
      clearTimeout(entry.timer);
      entry.reject(new RemotePcError(reason));
      this.inflight.delete(id);
    }
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = undefined;
    }
    this.connectedInfo = undefined;
  }

  async connect(url: string, sessionId: string, pin: string, options: { silent?: boolean } = {}): Promise<{ connected: true; sessionId: string; host: string; platform: string; url: string }> {
    const wsUrl = normalizeWsUrl(url);
    const sid = sessionId.trim();
    const cleanPin = pin.trim();
    if (!sid || !cleanPin) throw new RemotePcError('Give both sessionId and PIN.');

    this.closeSocket('Reconnecting.');

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try { socket.close(); } catch {}
        reject(new RemotePcError('Timed out connecting to Remote PC agent.'));
      }, 15_000);

      socket.addEventListener('open', () => {
        clearTimeout(timer);
        this.ws = socket;
        resolve();
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new RemotePcError('Could not connect to Remote PC URL. Check that the PC agent is running.'));
      });
      socket.addEventListener('message', (event) => {
        this.onMessage(typeof event.data === 'string' ? event.data : String(event.data));
      });
      socket.addEventListener('close', () => {
        if (this.ws === socket) this.closeSocket('Remote PC connection closed.');
      });
    });

    try {
      const auth = await this.rpc<{ authenticated: boolean; sessionId: string; host: string; platform: string }>('auth', { sessionId: sid, pin: cleanPin });
      this.connectedInfo = { host: auth.host, platform: auth.platform, sessionId: auth.sessionId, url: wsUrl };
      this.saved = { url: wsUrl, sessionId: auth.sessionId, pin: cleanPin, host: auth.host, platform: auth.platform, connectedAt: new Date(this.now()).toISOString() };
      await mkdir(path.dirname(this.stateFile()), { recursive: true });
      await writeFile(this.stateFile(), JSON.stringify(this.saved, null, 2), 'utf8');
      return { connected: true, ...this.connectedInfo };
    } catch (err) {
      this.closeSocket('Authentication failed.');
      if (!options.silent) throw err instanceof RemotePcError ? err : new RemotePcError(err instanceof Error ? err.message : 'Authentication failed.');
      throw err;
    }
  }

  async disconnect(clearSaved = true): Promise<{ disconnected: true }> {
    this.closeSocket('Disconnected by owner.');
    if (clearSaved) {
      this.saved = undefined;
      await rm(this.stateFile(), { force: true }).catch(() => {});
    }
    return { disconnected: true };
  }

  async status(): Promise<{ connected: boolean; host?: string; platform?: string; sessionId?: string; url?: string; pendingApprovals: number; savedSession: boolean }> {
    this.prune();
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.connectedInfo) {
      try {
        await this.rpc('ping', {}, 5_000);
        return { connected: true, ...this.connectedInfo, pendingApprovals: this.pending.size, savedSession: Boolean(this.saved) };
      } catch {
        this.closeSocket('Ping failed.');
      }
    }
    return { connected: false, pendingApprovals: this.pending.size, savedSession: Boolean(this.saved) };
  }

  private async ensureConnected(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.connectedInfo) return;
    if (this.saved) {
      await this.connect(this.saved.url, this.saved.sessionId, this.saved.pin);
      return;
    }
    throw new RemotePcError('No Remote PC is connected. Ask the owner for the PC connect line (`pc connect <url> <id> <pin>`) and call pc_connect.');
  }

  private onMessage(raw: string): void {
    let msg: { id?: string; ok?: boolean; result?: unknown; error?: string };
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg?.id) return;
    const entry = this.inflight.get(msg.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.inflight.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new RemotePcError(msg.error || 'Remote PC RPC failed.'));
  }

  private async rpc<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new RemotePcError('Remote PC socket is not open.');
    }
    const id = randomBytes(8).toString('hex');
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.inflight.delete(id);
        reject(new RemotePcError(`Remote PC ${method} timed out.`));
      }, timeoutMs);
      this.inflight.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        this.ws!.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.inflight.delete(id);
        reject(new RemotePcError(err instanceof Error ? err.message : 'Failed to send RPC.'));
      }
    });
  }

  // -------------------------------------------------------------------------
  // Direct (Safe) Operations
  // -------------------------------------------------------------------------
  async screenshot(projectRoot: string): Promise<{ file: string; width: number; height: number }> {
    await this.ensureConnected();
    const res = await this.rpc<{ width: number; height: number; base64: string }>('screenshot', {}, 25_000);
    const relDir = path.join('tmp', 'pc');
    await mkdir(path.join(projectRoot, relDir), { recursive: true });
    const name = `screen-${Date.now()}.png`;
    const rel = path.posix.join('tmp', 'pc', name);
    await writeFile(path.join(projectRoot, relDir, name), Buffer.from(res.base64, 'base64'));
    return { file: rel, width: res.width, height: res.height };
  }

  async mouse(params: { action: 'move' | 'click' | 'double_click' | 'right_click' | 'scroll'; x?: number; y?: number; delta?: number }): Promise<unknown> {
    await this.ensureConnected();
    return await this.rpc('mouse', params);
  }

  async keyboard(params: { action: 'type' | 'key'; text?: string; key?: string }): Promise<unknown> {
    await this.ensureConnected();
    return await this.rpc('keyboard', params);
  }

  async listDir(targetPath?: string): Promise<unknown> {
    await this.ensureConnected();
    return await this.rpc('list_dir', { path: targetPath ?? '' });
  }

  async readFile(targetPath: string, maxBytes?: number): Promise<unknown> {
    await this.ensureConnected();
    return await this.rpc('read_file', { path: targetPath, ...(maxBytes ? { maxBytes } : {}) });
  }

  async revertList(limit = 20): Promise<{ actions: RevertEntry[] }> {
    await this.ensureConnected();
    return await this.rpc('revert_list', { limit });
  }

  async revert(actionId?: string): Promise<unknown> {
    await this.ensureConnected();
    return await this.rpc('revert', actionId ? { actionId } : {});
  }

  // -------------------------------------------------------------------------
  // Risk-Gated Operations (Inline Approve / Cancel + 1-Tap Revert)
  // -------------------------------------------------------------------------
  private async stageAction(summary: string, details: string, execute: PendingAction['execute']): Promise<{ approvalRequested: true; summary: string; expiresInMinutes: number; note: string }> {
    await this.ensureConnected();
    this.prune();
    if (this.pending.size >= 5) {
      throw new RemotePcError('Five Remote PC approvals are already pending. Wait for the owner to decide or let them expire.');
    }
    const token = randomBytes(8).toString('hex');
    const scope = 'rpc-' + token.slice(0, 8);
    const text = `Remote PC action requires approval:\n\n${details}\n\nNothing runs on the PC until you tap Approve. Expires in 30 minutes.`;
    const buttons: Buttons = [[button('✅ Approve', 'rpcok ' + token), button('❌ Cancel', 'rpcno ' + token)]];
    const req: PendingAction = { token, scope, expires: this.now() + REMOTE_PC_TTL_MS, summary, execute };
    this.pending.set(token, req);

    try { req.panelId = await this.host.panel(text, buttons, scope, REMOTE_PC_TTL_MS); }
    catch { this.pending.delete(token); throw new RemotePcError('Could not send approval panel to Telegram.'); }

    if (req.panelId === undefined) {
      this.pending.delete(token);
      await this.host.dismiss(scope).catch(() => {});
      throw new RemotePcError('Approval panel could not be tracked; nothing was staged.');
    }

    return {
      approvalRequested: true,
      summary,
      expiresInMinutes: REMOTE_PC_TTL_MS / 60_000,
      note: 'Staged only. Nothing happened on the PC yet. Wait for the owner to tap Approve in Telegram.',
    };
  }

  async writeFile(targetPath: string, content: string, encoding: 'utf8' | 'base64' = 'utf8', reason = 'Write file on PC'): Promise<unknown> {
    const preview = encoding === 'utf8' ? content.slice(0, 200) + (content.length > 200 ? '…' : '') : `(${content.length} base64 chars)`;
    return await this.stageAction(
      `Write ${targetPath}`,
      `• Action: Write / overwrite file\n• Path: ${targetPath}\n• Reason: ${reason}\n• Preview: ${preview}\n• Reversible: Yes (pre-write snapshot saved automatically)`,
      async () => {
        const res = await this.rpc<{ path: string; bytes: number; actionId: string; existedBefore: boolean }>('write_file', { path: targetPath, content, encoding });
        return {
          message: `✅ Wrote ${res.bytes} bytes to ${res.path}${res.existedBefore ? ' (previous file snapshotted)' : ' (new file)'}.`,
          revertActionId: res.actionId,
          targetPath: res.path,
        };
      }
    );
  }

  async deleteFile(targetPath: string, reason = 'Delete file on PC'): Promise<unknown> {
    return await this.stageAction(
      `Delete ${targetPath}`,
      `• Action: Delete file\n• Path: ${targetPath}\n• Reason: ${reason}\n• Reversible: Yes (original bytes snapshotted before delete)`,
      async () => {
        const res = await this.rpc<{ path: string; actionId: string }>('delete_file', { path: targetPath });
        return {
          message: `🗑 Deleted ${res.path} (original file backed up for revert).`,
          revertActionId: res.actionId,
          targetPath: res.path,
        };
      }
    );
  }

  async exec(command: string, shell: 'powershell' | 'cmd' = 'powershell', reason = 'Run command on PC'): Promise<unknown> {
    await this.ensureConnected();
    if (!isRiskyCommand(command)) {
      return await this.rpc('exec', { command, shell });
    }
    return await this.stageAction(
      `Run ${shell}: ${command.slice(0, 60)}`,
      `• Action: Run risky ${shell} command\n• Command: ${command.slice(0, 500)}\n• Reason: ${reason}\n• Note: External command side-effects are not snapshot-reversible.`,
      async () => {
        const res = await this.rpc<{ exitCode: number; stdout: string; stderr: string }>('exec', { command, shell }, 60_000);
        const output = (res.stdout || res.stderr || '(no output)').slice(0, 1500);
        return { message: `💻 Command finished (exit ${res.exitCode}):\n${output}` };
      }
    );
  }

  async decide(data: string, messageId: number | undefined): Promise<void> {
    const match = REMOTE_PC_CALLBACK.exec(data);
    if (!match) return;
    const [, verb, token] = match;

    if (verb === 'rev') {
      const rev = this.reverts.get(token);
      if (!rev) return this.host.say('That Revert button expired or was already used. Use `pc_revert` to undo any older action.');
      if (rev.panelId === undefined || rev.panelId !== messageId) return this.host.say('Ignored: button does not match active panel.');
      this.reverts.delete(token);
      await this.host.dismiss(rev.scope).catch(() => {});
      if (rev.expires <= this.now()) return this.host.say('That Revert button expired. Ask Myra to run `pc_revert`.');
      try {
        const out = await this.revert(rev.actionId) as { path: string; restoredPreviousFile: boolean; removedCreatedFile: boolean };
        await this.host.say(`↩️ Reverted ${out.path}: ${out.restoredPreviousFile ? 'restored previous file contents' : 'removed newly created file'}.`);
      } catch (err) {
        await this.host.say(`Revert failed: ${err instanceof Error ? err.message : 'unknown error'}.`);
      }
      return;
    }

    const req = this.pending.get(token);
    if (!req) return this.host.say('This Remote PC approval expired or was already used.');
    if (req.panelId === undefined || req.panelId !== messageId) return this.host.say('That button does not match the active approval panel.');
    this.pending.delete(token);
    await this.host.dismiss(req.scope).catch(() => {});
    if (req.expires <= this.now()) return this.host.say('This Remote PC approval expired. Ask Myra to propose it again.');
    if (verb === 'no') return this.host.say(`❌ Cancelled: ${req.summary}`);

    try {
      const outcome = await req.execute();
      if (outcome.revertActionId && outcome.targetPath) {
        const revToken = randomBytes(8).toString('hex');
        const revScope = 'rpc-' + revToken.slice(0, 8);
        const revEntry: PendingRevert = {
          token: revToken,
          scope: revScope,
          expires: this.now() + REMOTE_PC_TTL_MS,
          actionId: outcome.revertActionId,
          targetPath: outcome.targetPath,
        };
        this.reverts.set(revToken, revEntry);
        try {
          revEntry.panelId = await this.host.panel(
            `${outcome.message}\n\nAction ID: ${outcome.revertActionId}`,
            [[button('↩️ Revert this change', 'rpcrev ' + revToken)]],
            revScope,
            REMOTE_PC_TTL_MS
          );
        } catch {
          this.reverts.delete(revToken);
          await this.host.say(outcome.message);
        }
      } else {
        await this.host.say(outcome.message);
      }
    } catch (err) {
      await this.host.say(`Remote PC action failed: ${err instanceof Error ? err.message : 'unknown error'}.`);
    }
  }
}
