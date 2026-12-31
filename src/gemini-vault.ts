/** Strongly encrypted local vault (AES-256-GCM + HKDF-SHA256) for Gemini rotating keys.
 * Keys are NEVER stored in .env, Render env vars, git, logs, or tool outputs. */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { readFileSync, existsSync, lstatSync, mkdirSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import path from 'node:path';

export const GEMINI_VAULT_REL = path.join('bot', 'gemini-keys.enc');
const HEADER = 'MYRAGEM1';
const INFO = Buffer.from('myra-gemini-vault-v1', 'utf8');

function deriveKey(master: string, salt: Buffer): Buffer {
  const raw = /^[a-f0-9]{64}$/i.test(master.trim()) ? Buffer.from(master.trim(), 'hex') : Buffer.from(master.trim(), 'utf8');
  return Buffer.from(hkdfSync('sha256', raw, salt, INFO, 32));
}

export function encryptGeminiKeys(keys: string[], masterKey: string): string {
  if (!masterKey.trim()) throw new Error('BACKUP_ENCRYPTION_KEY is required to encrypt the Gemini vault.');
  const clean = [...new Set(keys.map(k => k.trim()).filter(Boolean))];
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(masterKey, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify({ v: 1, keys: clean }), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [HEADER, salt.toString('base64'), iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join('.');
}

export function decryptGeminiKeys(blob: string, masterKey: string): string[] {
  if (!masterKey.trim()) return [];
  const parts = blob.trim().split('.');
  if (parts.length !== 5 || parts[0] !== HEADER) return [];
  try {
    const salt = Buffer.from(parts[1], 'base64');
    const iv = Buffer.from(parts[2], 'base64');
    const tag = Buffer.from(parts[3], 'base64');
    const ct = Buffer.from(parts[4], 'base64');
    if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) return [];
    const key = deriveKey(masterKey, salt);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(pt) as { v?: number; keys?: unknown };
    if (parsed?.v !== 1 || !Array.isArray(parsed.keys)) return [];
    return [...new Set(parsed.keys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0).map(k => k.trim()))];
  } catch {
    return [];
  }
}

export function geminiVaultPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), GEMINI_VAULT_REL);
}

/** Blocks agent file/shell tools from inspecting the encrypted Gemini vault path. */
export function geminiVaultInput(input: unknown, dataDir: string): boolean {
  let text: string;
  try { text = (typeof input === 'string' ? input : JSON.stringify(input) ?? '').replace(/\\+/g, '/'); } catch { return false; }
  const full = geminiVaultPath(dataDir).replace(/\\+/g, '/');
  return text.includes(full) || /\bgemini-keys\.enc\b/i.test(text);
}

/** Saves the encrypted vault atomically with 0600 permissions. */
export function saveGeminiVault(dataDir: string, masterKey: string, keys: string[]): string {
  const file = geminiVaultPath(dataDir);
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const blob = encryptGeminiKeys(keys, masterKey);
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, blob, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch { /* Windows */ }
  return file;
}

/** Loads and decrypts the Gemini vault strictly in memory; returns [] if absent or unreadable. */
export function loadGeminiVault(dataDir: string, masterKey: string | undefined): string[] {
  if (!masterKey?.trim()) return [];
  const file = geminiVaultPath(dataDir);
  if (!existsSync(file)) return [];
  try {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile()) return [];
    const blob = readFileSync(file, 'utf8');
    return decryptGeminiKeys(blob, masterKey);
  } catch {
    return [];
  }
}
