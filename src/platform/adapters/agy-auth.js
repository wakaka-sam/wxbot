import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';

export const AGY_UNIFIED_AUTH_FILENAME = 'antigravity-oauth-token-unified';
export const AGY_UNIFIED_SESSION_FILENAME = 'antigravity-oauth-token-unified-session';
export const AGY_LEGACY_AUTH_FILENAME = 'antigravity-oauth-token';
export const AGY_AUTH_FILENAMES = [AGY_UNIFIED_AUTH_FILENAME, AGY_LEGACY_AUTH_FILENAME];

const locks = new Map();

export function deriveAgyHomeFromAuth(authFile) {
  if (!authFile) return null;
  for (const name of AGY_AUTH_FILENAMES) {
    const suffix = join('.gemini', 'antigravity-cli', name);
    if (authFile.endsWith(suffix)) {
      const root = authFile.slice(0, -suffix.length).replace(/\/+$/, '');
      return root || '/';
    }
  }
  return null;
}

export function resolveAgyAuthFile(configuredPath) {
  const input = configuredPath || `/root/.gemini/antigravity-cli/${AGY_UNIFIED_AUTH_FILENAME}`;
  if (existsSync(input)) {
    return { path: input, filename: basename(input) };
  }
  const base = basename(input);
  const dir = dirname(input);
  if (AGY_AUTH_FILENAMES.includes(base)) {
    for (const alt of AGY_AUTH_FILENAMES) {
      if (alt === base) continue;
      const altPath = join(dir, alt);
      if (existsSync(altPath)) {
        return { path: altPath, filename: alt };
      }
    }
  }
  return { path: input, filename: base };
}

async function readAuth(path, required = false) {
  if (!path) return null;
  try {
    const raw = await readFile(path, 'utf8');
    const data = JSON.parse(raw);
    const token = data?.token;
    if (!token || (!token.access_token && !token.refresh_token)) throw new Error('invalid');
    const account = typeof data.id_token_email === 'string' && data.id_token_email ? data.id_token_email : null;
    let expires = 0;
    if (token.expiry) {
      const parsed = Date.parse(token.expiry);
      if (Number.isFinite(parsed) && parsed > 0) expires = parsed;
    }
    return {
      raw,
      account,
      expires,
      hasRefresh: Boolean(token.refresh_token),
      version: createHash('sha256').update(raw).digest('hex'),
    };
  } catch {
    if (required) throw new Error('Agy 登录凭据不可用，请管理员检查平台模型登录配置');
    return null;
  }
}

async function replace(path, raw) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, raw, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

// Reconcile the freshest OAuth token for the same configured Google account
// across the canonical host file, an optional source file, and the assistant copy.
export async function syncAgyAuth(authFile, target, { sourceFile, now = Date.now() } = {}) {
  const key = resolve(authFile);
  const previous = locks.get(key) || Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    const canonical = await readAuth(authFile, true);
    const cached = await readAuth(target);
    const source = sourceFile && resolve(sourceFile) !== key ? await readAuth(sourceFile) : null;
    let selected = canonical;
    if (canonical.account) {
      for (const candidate of [cached, source]) {
        if (candidate?.account === canonical.account && candidate.expires > selected.expires) {
          selected = candidate;
        }
      }
    }
    if (!selected.hasRefresh && selected.expires && selected.expires <= now) {
      throw new Error('Agy 模型登录凭据已过期，请管理员更新平台的 Agy 登录；微信绑定和会话历史无需重建');
    }
    if (selected.version !== canonical.version) await replace(authFile, selected.raw);
    if (selected.version !== cached?.version) await replace(target, selected.raw);
    return selected.version;
  });
  locks.set(key, task);
  try { return await task; } finally { if (locks.get(key) === task) locks.delete(key); }
}

// Sync canonical Agy OAuth token (unified or legacy) into an assistant's .gemini/antigravity-cli dir,
// remove any stale sibling token filename, and mirror credential-user-scope if present on host.
export async function syncAgyAuthDir(configuredAuthFile, targetAgyDir, { sourceFile, now = Date.now() } = {}) {
  const resolved = resolveAgyAuthFile(configuredAuthFile);
  const resolvedSource = sourceFile ? resolveAgyAuthFile(sourceFile).path : undefined;
  const targetFilename = AGY_AUTH_FILENAMES.includes(resolved.filename)
    ? resolved.filename
    : AGY_LEGACY_AUTH_FILENAME;
  const targetPath = join(targetAgyDir, targetFilename);
  const version = await syncAgyAuth(resolved.path, targetPath, { sourceFile: resolvedSource, now });

  // Clean up stale sibling token file (e.g. old legacy token when switched to unified auth)
  for (const alt of AGY_AUTH_FILENAMES) {
    if (alt === targetFilename) continue;
    await rm(join(targetAgyDir, alt), { force: true }).catch(() => {});
  }

  // Mirror companion unified-session marker file (required by agy v1.6.5+ to activate unified auth)
  const hostSession = join(dirname(resolved.path), AGY_UNIFIED_SESSION_FILENAME);
  const targetSession = join(targetAgyDir, AGY_UNIFIED_SESSION_FILENAME);
  if (targetFilename === AGY_UNIFIED_AUTH_FILENAME) {
    if (existsSync(hostSession)) {
      const sessionRaw = await readFile(hostSession);
      const existingSession = existsSync(targetSession) ? await readFile(targetSession).catch(() => null) : null;
      if (!existingSession || !existingSession.equals(sessionRaw)) {
        await replace(targetSession, sessionRaw);
      }
    } else if (!existsSync(targetSession)) {
      await replace(targetSession, '');
    }
  } else {
    await rm(targetSession, { force: true }).catch(() => {});
  }

  // Mirror host credential-user-scope when available so unified OAuth scope matches
  const hostHome = deriveAgyHomeFromAuth(resolved.path);
  const targetHome = deriveAgyHomeFromAuth(targetPath);
  if (hostHome && targetHome && resolve(hostHome) !== resolve(targetHome)) {
    const hostScope = join(hostHome, '.config', 'antigravity', 'credential-user-scope');
    if (existsSync(hostScope)) {
      try {
        const scopeRaw = await readFile(hostScope, 'utf8');
        const targetScopeDir = join(targetHome, '.config', 'antigravity');
        const targetScope = join(targetScopeDir, 'credential-user-scope');
        const existingScope = existsSync(targetScope) ? await readFile(targetScope, 'utf8').catch(() => null) : null;
        if (existingScope !== scopeRaw) {
          await mkdir(targetScopeDir, { recursive: true, mode: 0o700 });
          await replace(targetScope, scopeRaw);
        }
      } catch {}
    }
  }

  return version;
}
