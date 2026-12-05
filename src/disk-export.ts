import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import https from 'node:https';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const CHUNK_BYTES = 32 * 1024 * 1024;
const RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];

interface ExportTarget {
  id: string;
  repo: string;
  releaseId: number;
  token: string;
}

function parseTarget(raw: string | undefined): ExportTarget | undefined {
  if (!raw?.trim()) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('Invalid DISK_EXPORT_TARGET JSON.'); }
  const t = parsed as Partial<ExportTarget> | null;
  if (!t || typeof t.id !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(t.id)) throw new Error('Invalid DISK_EXPORT_TARGET id.');
  if (typeof t.repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(t.repo)) throw new Error('Invalid DISK_EXPORT_TARGET repo.');
  if (typeof t.releaseId !== 'number' || !Number.isSafeInteger(t.releaseId) || t.releaseId <= 0) throw new Error('Invalid DISK_EXPORT_TARGET releaseId.');
  if (typeof t.token !== 'string' || t.token.trim().length < 10) throw new Error('Invalid DISK_EXPORT_TARGET token.');
  return { id: t.id, repo: t.repo, releaseId: t.releaseId, token: t.token.trim() };
}

function encryptPayload(key: Buffer, aad: string, plain: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

function httpsRequest(url: string, options: { method: string; headers: Record<string, string>; body?: Buffer; signal: AbortSignal; timeoutMs?: number }): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: options.method,
      headers: options.headers,
      timeout: options.timeoutMs ?? 180_000,
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    const onAbort = () => req.destroy(new Error('Aborted'));
    options.signal.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => req.destroy(new Error('HTTPS request timed out')));
    req.on('error', err => {
      options.signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => options.signal.removeEventListener('abort', onAbort));
    if (options.body) req.end(options.body);
    else req.end();
  });
}

function safeErrorText(error: unknown, token: string): string {
  const e = error as { code?: string; message?: string; cause?: { code?: string; message?: string } } | undefined;
  const parts = [e?.code, e?.message, e?.cause?.code, e?.cause?.message].filter(Boolean).join(' | ');
  return (parts || 'unknown error').split(token).join('[REDACTED]').slice(0, 300);
}

async function listReleaseAssets(target: ExportTarget, signal: AbortSignal): Promise<{ id: number; name: string; size: number }[]> {
  const res = await httpsRequest(`https://api.github.com/repos/${target.repo}/releases/${target.releaseId}/assets?per_page=100`, {
    method: 'GET',
    headers: { authorization: `Bearer ${target.token}`, accept: 'application/vnd.github+json', 'user-agent': 'private-telegram-agent' },
    signal,
    timeoutMs: 30_000,
  });
  if (res.status < 200 || res.status >= 300) throw new Error(`Asset list HTTP ${res.status}`);
  return JSON.parse(res.body) as { id: number; name: string; size: number }[];
}

async function uploadAsset(target: ExportTarget, name: string, bytes: Buffer, signal: AbortSignal): Promise<void> {
  const uploadUrl = `https://uploads.github.com/repos/${target.repo}/releases/${target.releaseId}/assets?name=${encodeURIComponent(name)}`;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const res = await httpsRequest(uploadUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${target.token}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'private-telegram-agent',
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.byteLength),
        },
        body: bytes,
        signal,
        timeoutMs: 180_000,
      });
      if (res.status >= 200 && res.status < 300) return;
      if (res.status === 422) {
        const assets = await listReleaseAssets(target, signal).catch(() => []);
        const existing = assets.find(a => a.name === name);
        if (existing) {
          if (existing.size === bytes.byteLength) return;
          await httpsRequest(`https://api.github.com/repos/${target.repo}/releases/assets/${existing.id}`, {
            method: 'DELETE',
            headers: { authorization: `Bearer ${target.token}`, accept: 'application/vnd.github+json', 'user-agent': 'private-telegram-agent' },
            signal,
            timeoutMs: 30_000,
          }).catch(() => {});
        }
      }
      const errMsg = `Upload ${name} HTTP ${res.status}: ${res.body.slice(0, 200)}`;
      if (attempt >= RETRY_DELAYS_MS.length || (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 422)) {
        throw new Error(errMsg);
      }
      console.warn(`Disk export retry (${attempt + 1}) for ${name}: ${errMsg}`);
    } catch (error) {
      if (signal.aborted) throw error;
      const msg = safeErrorText(error, target.token);
      if (attempt >= RETRY_DELAYS_MS.length) throw new Error(`${name}: ${msg}`);
      console.warn(`Disk export retry (${attempt + 1}) for ${name}: ${msg}`);
    }
    await delay(RETRY_DELAYS_MS[attempt], undefined, { signal });
  }
}

async function topLevelDiskUsage(dataDir: string): Promise<string[]> {
  try {
    const entries = await readdir(dataDir);
    if (!entries.length) return [];
    const { stdout } = await execFileAsync('du', ['-sh', '--', ...entries], { cwd: dataDir, timeout: 60_000, maxBuffer: 200_000 });
    return stdout.trim().split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

/** Streams an AES-256-GCM encrypted tar.gz copy of dataDir to the staging GitHub Release when DISK_EXPORT_TARGET is configured. */
export async function runDiskExport(dataDir: string, encryptionKeyHex: string | undefined, signal: AbortSignal): Promise<void> {
  const target = parseTarget(process.env.DISK_EXPORT_TARGET);
  delete process.env.DISK_EXPORT_TARGET;
  if (!target) return;
  if (!encryptionKeyHex || !/^[a-f0-9]{64}$/i.test(encryptionKeyHex)) {
    throw new Error('BACKUP_ENCRYPTION_KEY is required for disk export.');
  }
  const doneFile = path.join(dataDir, 'bot', 'disk-export-done.txt');
  const doneId = await readFile(doneFile, 'utf8').then(s => s.trim(), () => '');
  if (doneId === target.id) {
    console.log(`Disk export already completed for id=${target.id}.`);
    return;
  }
  const key = Buffer.from(encryptionKeyHex, 'hex');
  const du = await topLevelDiskUsage(dataDir);
  console.log(`Disk export starting: id=${target.id}; du=${du.join(', ')}`);

  const infoEncrypted = encryptPayload(key, `${target.id}:info`, Buffer.from(JSON.stringify({ id: target.id, du, startedAt: new Date().toISOString() })));
  await uploadAsset(target, `${target.id}-info.enc`, infoEncrypted, signal);

  const child = spawn('tar', ['--warning=no-file-changed', '--ignore-failed-read', '-czf', '-', '-C', dataDir, '.'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onAbort = () => child.kill('SIGTERM');
  signal.addEventListener('abort', onAbort, { once: true });

  let stderrTail = '';
  child.stderr.on('data', chunk => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });

  const rawHash = createHash('sha256');
  let totalRawBytes = 0;
  let seq = 0;
  let buffered: Buffer[] = [];
  let bufferedBytes = 0;

  const flushChunk = async () => {
    if (!bufferedBytes) return;
    const combined = Buffer.concat(buffered, bufferedBytes);
    buffered = [];
    bufferedBytes = 0;
    const plain = combined.subarray(0, CHUNK_BYTES);
    const overflow = combined.subarray(CHUNK_BYTES);
    if (overflow.length) {
      buffered.push(overflow);
      bufferedBytes = overflow.length;
    }
    rawHash.update(plain);
    totalRawBytes += plain.length;
    const currentSeq = seq++;
    const encrypted = encryptPayload(key, `${target.id}:${currentSeq}`, plain);
    const assetName = `${target.id}-chunk-${String(currentSeq).padStart(5, '0')}.enc`;
    await uploadAsset(target, assetName, encrypted, signal);
    if (currentSeq === 0 || seq % 5 === 0) {
      console.log(`Disk export progress: id=${target.id}; chunks=${seq}; rawMB=${(totalRawBytes / 1048576).toFixed(1)}.`);
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      let processing = false;
      let streamEnded = false;
      let tarExit: { code: number | null; sig: NodeJS.Signals | null } | undefined;

      const maybeFinish = async () => {
        if (processing || !streamEnded || !tarExit) return;
        processing = true;
        try {
          while (bufferedBytes >= CHUNK_BYTES) await flushChunk();
          if (bufferedBytes > 0) {
            const plain = Buffer.concat(buffered, bufferedBytes);
            buffered = [];
            bufferedBytes = 0;
            rawHash.update(plain);
            totalRawBytes += plain.length;
            const currentSeq = seq++;
            const encrypted = encryptPayload(key, `${target.id}:${currentSeq}`, plain);
            const assetName = `${target.id}-chunk-${String(currentSeq).padStart(5, '0')}.enc`;
            await uploadAsset(target, assetName, encrypted, signal);
          }
          if (tarExit.sig || (tarExit.code !== 0 && !(tarExit.code === 1 && totalRawBytes > 0))) {
            throw new Error(`tar exited with code=${tarExit.code} sig=${tarExit.sig}: ${stderrTail.slice(0, 300)}`);
          }
          resolve();
        } catch (err) {
          reject(err);
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        buffered.push(chunk);
        bufferedBytes += chunk.length;
        if (bufferedBytes >= CHUNK_BYTES && !processing) {
          child.stdout.pause();
          processing = true;
          flushChunk()
            .then(() => {
              processing = false;
              if (!streamEnded) child.stdout.resume();
              else void maybeFinish();
            })
            .catch(reject);
        }
      });

      child.stdout.on('end', () => {
        streamEnded = true;
        void maybeFinish();
      });

      child.stdout.on('error', reject);
      child.on('error', reject);
      child.on('exit', (code, sig) => {
        tarExit = { code, sig };
        void maybeFinish();
      });
    });

    const manifest = Buffer.from(JSON.stringify({
      id: target.id,
      totalChunks: seq,
      totalRawBytes,
      sha256: rawHash.digest('hex'),
      du,
      finishedAt: new Date().toISOString(),
    }));
    const encryptedManifest = encryptPayload(key, `${target.id}:manifest`, manifest);
    await uploadAsset(target, `${target.id}-manifest.enc`, encryptedManifest, signal);
    await mkdir(path.dirname(doneFile), { recursive: true, mode: 0o700 });
    await writeFile(doneFile, target.id + '\n', { mode: 0o600 });
    console.log(`Disk export complete: id=${target.id}; chunks=${seq}; rawMB=${(totalRawBytes / 1048576).toFixed(1)}.`);
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  }
}
