import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

const locks = new Map();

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
