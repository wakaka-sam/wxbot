import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { MAX_MEDIA_SIZE, describeMedia } from '../media.js';
import { MEDIA_ID, normalizeAttachments, readChannelAttachment } from './attachments.js';
import { AppError } from './store.js';

const MAX_WEBHOOKS_PER_ASSISTANT = 20;
const MAX_WEBHOOK_IMAGES = 5;
const MAX_TITLE_LENGTH = 80;
const MAX_CONTENT_LENGTH = 3000;
const MAX_IMAGE_REDIRECTS = 3;
const IMAGE_FETCH_TIMEOUT_MS = 15000;

const TOKEN_RE = /^wh_[A-Za-z0-9_-]{24,80}$/;
const UUID_RE = /^[a-f0-9-]{36}$/i;
const REQUEST_ID_RE = /^[a-zA-Z0-9_-]{8,100}$/;

const timestamp = () => new Date().toISOString();
const sha256 = value => createHash('sha256').update(value).digest('hex');
const uuidFor = value => {
  const h = sha256(value);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

export function isPrivateIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const clean = ip.trim().toLowerCase();
  if (clean.startsWith('::ffff:')) {
    const mapped = clean.slice(7);
    if (isIP(mapped) === 4) return isPrivateIp(mapped);
    // Hex-encoded IPv4-mapped IPv6 e.g. ::ffff:7f00:1
    const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return isPrivateIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
    }
    return true;
  }
  const version = isIP(clean);
  if (version === 4) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }
  if (version === 6) {
    if (clean === '::' || clean === '::1') return true;
    if (/^(fc|fd)/i.test(clean)) return true; // ULA fc00::/7
    if (/^fe[89ab]/i.test(clean)) return true; // Link-local fe80::/10
    if (/^ff/i.test(clean)) return true; // Multicast ff00::/8
    if (/^2001:db8/i.test(clean)) return true; // Documentation
    return false;
  }
  return true;
}

export async function assertSafeRemoteImageUrl(rawUrl, { lookupImpl = lookup } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new AppError(400, '图片链接格式无效');
  }
  if (parsed.protocol !== 'https:') {
    throw new AppError(400, '图片链接仅支持 HTTPS 协议');
  }
  if (parsed.username || parsed.password) {
    throw new AppError(400, '图片链接不允许包含认证信息');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new AppError(400, '图片链接仅支持默认 443 端口');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new AppError(400, '图片链接不允许指向本机或内网地址');
  }
  const bareHost = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (isIP(bareHost)) {
    if (isPrivateIp(bareHost)) throw new AppError(400, '图片链接不允许指向私有或保留 IP 地址');
    return parsed;
  }
  let records;
  try {
    records = await lookupImpl(bareHost, { all: true, verbatim: true });
  } catch {
    throw new AppError(400, '无法解析图片链接域名');
  }
  if (!Array.isArray(records) || !records.length) {
    throw new AppError(400, '图片链接域名未返回有效 IP');
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new AppError(400, '图片链接解析到内网或保留地址，已拒绝下载');
    }
  }
  return parsed;
}

export async function fetchSafeRemoteImage(rawUrl, { name = '', fetchImpl = fetch, lookupImpl = lookup } = {}) {
  let currentUrl = rawUrl;
  let response = null;
  for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop++) {
    const parsed = await assertSafeRemoteImageUrl(currentUrl, { lookupImpl });
    try {
      response = await fetchImpl(parsed.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
        headers: { 'User-Agent': 'ClawBot-Webhook/1.0' },
      });
    } catch (error) {
      throw new AppError(502, `下载远程图片失败：${error.message}`);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel?.().catch(() => {});
      const location = response.headers.get('location');
      if (!location || hop === MAX_IMAGE_REDIRECTS) {
        throw new AppError(400, '图片链接重定向次数过多或目标无效');
      }
      currentUrl = new URL(location, parsed).toString();
      continue;
    }
    break;
  }

  if (!response?.ok) {
    await response?.body?.cancel?.().catch(() => {});
    throw new AppError(502, `下载远程图片失败（HTTP ${response?.status || 'unknown'}）`);
  }

  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_MEDIA_SIZE) {
    await response.body?.cancel?.().catch(() => {});
    throw new AppError(413, '单张图片最多 20 MB');
  }

  const chunks = [];
  let total = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > MAX_MEDIA_SIZE) {
        throw new AppError(413, '单张图片最多 20 MB');
      }
      chunks.push(Buffer.from(chunk));
    }
  } else {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > MAX_MEDIA_SIZE) throw new AppError(413, '单张图片最多 20 MB');
    total = buf.length;
    chunks.push(buf);
  }
  if (!total) throw new AppError(400, '远程图片内容为空');

  const urlPathName = (() => {
    try {
      const seg = basename(new URL(currentUrl).pathname);
      return seg && seg !== '/' ? decodeURIComponent(seg) : '';
    } catch {
      return '';
    }
  })();

  return {
    bytes: Buffer.concat(chunks),
    name: String(name || urlPathName || 'image.png'),
  };
}

function decodeBase64Image(rawData, fallbackName = 'image.png') {
  if (typeof rawData !== 'string' || !rawData.trim()) {
    throw new AppError(400, '图片 base64 数据不能为空');
  }
  let encoded = rawData.trim();
  let extHint = '';
  const dataUri = encoded.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
  if (dataUri) {
    const mime = dataUri[1].toLowerCase();
    extHint = mime === 'image/jpeg' ? '.jpg' : mime === 'image/png' ? '.png' : mime === 'image/gif' ? '.gif' : mime === 'image/webp' ? '.webp' : '';
    encoded = dataUri[2].trim();
  }
  const compact = encoded.replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new AppError(400, '图片 base64 编码格式无效');
  }
  const estimatedBytes = Math.floor((compact.length * 3) / 4);
  if (estimatedBytes > MAX_MEDIA_SIZE + 4) {
    throw new AppError(413, '单张图片最多 20 MB');
  }
  const bytes = Buffer.from(compact, 'base64');
  if (!bytes.length) throw new AppError(400, '图片内容为空');
  if (bytes.length > MAX_MEDIA_SIZE) throw new AppError(413, '单张图片最多 20 MB');
  const name = fallbackName || `image${extHint || '.png'}`;
  return { bytes, name };
}

function defaultImageName(mime, index) {
  const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/gif' ? 'gif' : mime === 'image/webp' ? 'webp' : 'png';
  return `webhook-image-${index + 1}.${ext}`;
}

export function formatWebhookMessage({ webhookName = '', title = '', content = '', format = 'prefixed' }) {
  const cleanHook = String(webhookName || '').trim();
  const cleanTitle = String(title || '').trim();
  const cleanContent = String(content || '').trim();
  if (!cleanTitle && !cleanContent) return '';
  if (format === 'plain') {
    if (cleanTitle && cleanContent) return `${cleanTitle}\n\n${cleanContent}`;
    return cleanContent || cleanTitle;
  }
  const header = cleanTitle
    ? `【${cleanHook ? `${cleanHook} · ` : ''}${cleanTitle}】`
    : cleanHook
      ? `【${cleanHook}】`
      : '';
  if (header && cleanContent) return `${header}\n\n${cleanContent}`;
  return cleanContent || header;
}

export class Webhooks {
  constructor(store, dir, { fetchImpl = fetch, lookupImpl = lookup } = {}) {
    this.store = store;
    this.db = store.db;
    this.mediaRoot = dir ? join(dir, 'webhook-media') : null;
    this.fetchImpl = fetchImpl;
    this.lookupImpl = lookupImpl;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS webhooks(
        id TEXT PRIMARY KEY,
        assistant_id TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        token_prefix TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        bypass_quiet INTEGER NOT NULL DEFAULT 1,
        total_calls INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS webhooks_assistant ON webhooks(assistant_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS webhook_events(
        id TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
        assistant_id TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
        request_id TEXT,
        payload_hash TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        formatted_text TEXT NOT NULL DEFAULT '',
        images TEXT NOT NULL DEFAULT '[]',
        message_id TEXT,
        delivery_ids TEXT NOT NULL DEFAULT '[]',
        source_ip TEXT,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS webhook_events_idempotency
        ON webhook_events(webhook_id, request_id) WHERE request_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS webhook_events_assistant ON webhook_events(assistant_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS webhook_images(
        id TEXT PRIMARY KEY,
        assistant_id TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
        webhook_id TEXT REFERENCES webhooks(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS webhook_images_assistant ON webhook_images(assistant_id, created_at DESC);
    `);
  }

  hasImage(imageId) {
    if (typeof imageId !== 'string' || !MEDIA_ID.test(imageId)) return false;
    return Boolean(this.db.prepare('SELECT 1 FROM webhook_images WHERE id=?').get(imageId));
  }

  async readImage(imageId) {
    if (!this.mediaRoot || !this.hasImage(imageId)) throw new AppError(404, '图片不存在或已失效');
    return readChannelAttachment(this.mediaRoot, imageId);
  }

  issueToken() {
    const token = `wh_${randomBytes(24).toString('base64url')}`;
    return { token, hash: sha256(token), prefix: token.slice(0, 11) };
  }

  webhookUrl(publicUrl, token) {
    const base = String(publicUrl || '').replace(/\/+$/, '');
    return base ? `${base}/webhooks/${token}` : `/webhooks/${token}`;
  }

  serializeWebhook(row) {
    if (!row) return null;
    return {
      id: row.id,
      assistantId: row.assistant_id,
      name: row.name,
      tokenPrefix: row.token_prefix,
      enabled: Boolean(row.enabled),
      bypassQuiet: Boolean(row.bypass_quiet),
      totalCalls: Number(row.total_calls) || 0,
      lastUsedAt: row.last_used_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  eventDeliveryState(row) {
    const ids = JSON.parse(row.delivery_ids || '[]');
    if (!ids.length) return { status: 'skipped', error: '无投递任务' };
    const items = ids.map(id => this.store.delivery(id)).filter(Boolean);
    if (!items.length) return { status: 'unknown', error: '投递记录缺失' };
    const states = items.map(item => item.state);
    const firstError = items.find(item => item.error)?.error || null;
    if (states.every(s => s === 'sent')) return { status: 'sent', error: null };
    if (states.includes('failed')) return { status: 'failed', error: firstError || '微信发送失败' };
    if (states.includes('unknown')) return { status: 'unknown', error: firstError || '微信接收结果未确认' };
    if (states.includes('sending')) return { status: 'sending', error: firstError };
    if (states.includes('pending')) return { status: 'pending', error: firstError };
    return { status: 'skipped', error: firstError || '已跳过' };
  }

  serializeEvent(row, webhookNameMap = null) {
    const images = JSON.parse(row.images || '[]');
    const live = this.eventDeliveryState(row);
    const webhookName = webhookNameMap?.get(row.webhook_id) || row.webhook_name || 'Webhook';
    return {
      id: row.id,
      webhookId: row.webhook_id,
      webhookName,
      requestId: row.request_id || null,
      title: row.title,
      content: row.content,
      formattedText: row.formatted_text,
      images,
      imageCount: images.length,
      messageId: row.message_id,
      deliveryIds: JSON.parse(row.delivery_ids || '[]'),
      status: live.status,
      error: live.error,
      createdAt: row.created_at,
    };
  }

  validateName(name) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) {
      throw new AppError(400, 'Webhook 名称须为 1–60 个字符');
    }
    if (/[\x00-\x1f\x7f]/.test(name)) {
      throw new AppError(400, 'Webhook 名称包含无效字符');
    }
    return name.trim();
  }

  list(assistantId, { limit = 30 } = {}) {
    const hookRows = this.db.prepare(
      'SELECT * FROM webhooks WHERE assistant_id=? ORDER BY created_at DESC, rowid DESC'
    ).all(assistantId);
    const webhooks = hookRows.map(r => this.serializeWebhook(r));
    const nameMap = new Map(webhooks.map(w => [w.id, w.name]));
    const safeLimit = Math.min(100, Math.max(1, Number.isInteger(limit) ? limit : 30));
    const eventRows = this.db.prepare(
      'SELECT * FROM webhook_events WHERE assistant_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?'
    ).all(assistantId, safeLimit);
    return {
      webhooks,
      events: eventRows.map(r => this.serializeEvent(r, nameMap)),
      limit: MAX_WEBHOOKS_PER_ASSISTANT,
    };
  }

  getOwned(assistantId, webhookId) {
    if (typeof webhookId !== 'string' || !UUID_RE.test(webhookId)) {
      throw new AppError(404, 'Webhook 不存在');
    }
    const row = this.db.prepare('SELECT * FROM webhooks WHERE id=? AND assistant_id=?').get(webhookId, assistantId);
    if (!row) throw new AppError(404, 'Webhook 不存在');
    return row;
  }

  resolveByRef(assistantId, ref) {
    if (typeof ref !== 'string' || !/^[a-f0-9-]{8,36}$/i.test(ref.trim())) {
      throw new AppError(400, 'Webhook ID 无效；请先用 /webhook 查看完整 ID 或至少 8 位唯一前缀');
    }
    const rows = this.db.prepare(
      'SELECT * FROM webhooks WHERE assistant_id=? AND id LIKE ? LIMIT 2'
    ).all(assistantId, `${ref.trim().toLowerCase()}%`);
    if (!rows.length) throw new AppError(404, '找不到该 Webhook');
    if (rows.length > 1) throw new AppError(400, 'Webhook ID 前缀不唯一，请提供更长前缀或完整 ID');
    return rows[0];
  }

  create(assistantId, { name, bypassQuiet = true } = {}, { publicUrl = '', actorId = null } = {}) {
    const cleanName = this.validateName(name);
    if (typeof bypassQuiet !== 'boolean') throw new AppError(400, 'bypassQuiet 须为布尔值');
    const id = randomUUID();
    const { token, hash, prefix } = this.issueToken();
    const ts = timestamp();
    this.store.tx(() => {
      const count = this.db.prepare('SELECT COUNT(*) n FROM webhooks WHERE assistant_id=?').get(assistantId).n;
      if (count >= MAX_WEBHOOKS_PER_ASSISTANT) {
        throw new AppError(409, `最多可创建 ${MAX_WEBHOOKS_PER_ASSISTANT} 个 Webhook`);
      }
      this.db.prepare(`
        INSERT INTO webhooks(id,assistant_id,name,token_hash,token_prefix,enabled,bypass_quiet,total_calls,last_used_at,created_at,updated_at)
        VALUES(?,?,?,?,?,1,?,0,NULL,?,?)
      `).run(id, assistantId, cleanName, hash, prefix, bypassQuiet ? 1 : 0, ts, ts);
      if (actorId) this.store.audit(actorId, 'webhook-create', id);
    });
    const row = this.db.prepare('SELECT * FROM webhooks WHERE id=?').get(id);
    return {
      webhook: this.serializeWebhook(row),
      token,
      url: this.webhookUrl(publicUrl, token),
    };
  }

  update(assistantId, webhookId, patch = {}, { actorId = null } = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new AppError(400, '请求格式无效');
    }
    const allowed = ['name', 'enabled', 'bypassQuiet'];
    if (Object.keys(patch).some(k => !allowed.includes(k))) {
      throw new AppError(400, '包含不支持的更新字段');
    }
    const existing = this.getOwned(assistantId, webhookId);
    const nextName = patch.name !== undefined ? this.validateName(patch.name) : existing.name;
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
      throw new AppError(400, 'enabled 须为布尔值');
    }
    if (patch.bypassQuiet !== undefined && typeof patch.bypassQuiet !== 'boolean') {
      throw new AppError(400, 'bypassQuiet 须为布尔值');
    }
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
    const nextBypass = patch.bypassQuiet !== undefined ? (patch.bypassQuiet ? 1 : 0) : existing.bypass_quiet;
    const ts = timestamp();
    this.store.tx(() => {
      this.db.prepare(
        'UPDATE webhooks SET name=?, enabled=?, bypass_quiet=?, updated_at=? WHERE id=? AND assistant_id=?'
      ).run(nextName, nextEnabled, nextBypass, ts, webhookId, assistantId);
      if (actorId) this.store.audit(actorId, 'webhook-update', webhookId);
    });
    return { webhook: this.serializeWebhook(this.getOwned(assistantId, webhookId)) };
  }

  rotate(assistantId, webhookId, { publicUrl = '', actorId = null } = {}) {
    this.getOwned(assistantId, webhookId);
    const { token, hash, prefix } = this.issueToken();
    const ts = timestamp();
    this.store.tx(() => {
      this.db.prepare(
        'UPDATE webhooks SET token_hash=?, token_prefix=?, updated_at=? WHERE id=? AND assistant_id=?'
      ).run(hash, prefix, ts, webhookId, assistantId);
      if (actorId) this.store.audit(actorId, 'webhook-rotate', webhookId);
    });
    return {
      webhook: this.serializeWebhook(this.getOwned(assistantId, webhookId)),
      token,
      url: this.webhookUrl(publicUrl, token),
    };
  }

  remove(assistantId, webhookId, { actorId = null } = {}) {
    this.getOwned(assistantId, webhookId);
    this.store.tx(() => {
      this.db.prepare('DELETE FROM webhooks WHERE id=? AND assistant_id=?').run(webhookId, assistantId);
      if (actorId) this.store.audit(actorId, 'webhook-delete', webhookId);
    });
    return { ok: true, id: webhookId };
  }

  findByToken(token) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token.trim())) return null;
    return this.db.prepare('SELECT * FROM webhooks WHERE token_hash=?').get(sha256(token.trim())) || null;
  }

  async resolveIncomingImages(rawImages = []) {
    if (!Array.isArray(rawImages)) throw new AppError(400, 'images 须为数组');
    if (rawImages.length > MAX_WEBHOOK_IMAGES) {
      throw new AppError(400, `单次 Webhook 推送最多附带 ${MAX_WEBHOOK_IMAGES} 张图片`);
    }
    const resolved = [];
    let totalBytes = 0;

    for (let i = 0; i < rawImages.length; i++) {
      const item = rawImages[i];
      let bytes;
      let rawName = '';

      if (Buffer.isBuffer(item?.bytes)) {
        bytes = item.bytes;
        rawName = item.name || '';
      } else if (typeof item === 'string') {
        const trimmed = item.trim();
        if (/^https:\/\//i.test(trimmed)) {
          const downloaded = await fetchSafeRemoteImage(trimmed, {
            fetchImpl: this.fetchImpl,
            lookupImpl: this.lookupImpl,
          });
          bytes = downloaded.bytes;
          rawName = downloaded.name;
        } else if (/^data:image\//i.test(trimmed)) {
          const decoded = decodeBase64Image(trimmed);
          bytes = decoded.bytes;
          rawName = decoded.name;
        } else {
          throw new AppError(400, `第 ${i + 1} 张图片格式不支持，请使用 https:// 图片链接或 data:image/...;base64,...`);
        }
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const hasUrl = typeof item.url === 'string' && item.url.trim();
        const hasBase64 = typeof item.base64 === 'string' && item.base64.trim();
        const hasData = typeof item.data === 'string' && item.data.trim();
        if (hasUrl && (hasBase64 || hasData)) {
          throw new AppError(400, `第 ${i + 1} 张图片不能同时提供 url 与 base64/data`);
        }
        if (hasUrl) {
          const downloaded = await fetchSafeRemoteImage(item.url, {
            name: item.name || '',
            fetchImpl: this.fetchImpl,
            lookupImpl: this.lookupImpl,
          });
          bytes = downloaded.bytes;
          rawName = downloaded.name;
        } else if (hasBase64 || hasData) {
          const decoded = decodeBase64Image(hasBase64 ? item.base64 : item.data, item.name || '');
          bytes = decoded.bytes;
          rawName = decoded.name;
        } else {
          throw new AppError(400, `第 ${i + 1} 张图片缺少 url 或 base64/data 字段`);
        }
      } else {
        throw new AppError(400, `第 ${i + 1} 张图片参数无效`);
      }

      if (!bytes?.length) throw new AppError(400, `第 ${i + 1} 张图片内容为空`);
      if (bytes.length > MAX_MEDIA_SIZE) throw new AppError(413, '单张图片最多 20 MB');
      totalBytes += bytes.length;
      if (totalBytes > MAX_MEDIA_SIZE) {
        throw new AppError(413, '单次推送的图片总大小不能超过 20 MB');
      }

      const candidateName = normalizeAttachments([{ id: randomUUID(), name: rawName || `image-${i + 1}.png` }])[0].name;
      let description;
      try {
        description = describeMedia(bytes, candidateName, 'image');
      } catch (err) {
        throw new AppError(400, `第 ${i + 1} 张图片校验失败：${err.message}`);
      }
      const finalName = rawName ? description.name : defaultImageName(description.mime, i);
      resolved.push({
        bytes,
        hash: sha256(bytes),
        meta: { kind: 'image', name: finalName, mime: description.mime, size: bytes.length },
      });
    }

    return resolved;
  }

  async dispatch(engine, hook, input = {}, { sourceIp = null } = {}) {
    if (!hook) throw new AppError(404, 'Webhook 不存在或已失效', 'WEBHOOK_NOT_FOUND');
    if (!hook.enabled) throw new AppError(403, '该 Webhook 已被停用', 'WEBHOOK_DISABLED');

    const assistant = this.store.assistant(hook.assistant_id);
    if (!assistant || !assistant.active) {
      throw new AppError(409, '目标助手未启用，暂无法接收推送', 'ASSISTANT_INACTIVE');
    }
    const runtime = engine.runtimes.get(assistant.id);
    const connection = runtime?.channel.snapshot() || null;
    const account = connection?.account || this.store.get(`assistant-binding:${assistant.id}`);
    if (!account?.id || !account?.userId) {
      throw new AppError(409, '目标用户尚未绑定微信，请先在工作台连接微信', 'WECHAT_UNBOUND');
    }
    const binding = { accountId: account.id, userId: account.userId };

    if (input.title != null && typeof input.title !== 'string') throw new AppError(400, 'title 须为字符串');
    const title = String(input.title || '').trim();
    if (title.length > MAX_TITLE_LENGTH) throw new AppError(400, `标题最多 ${MAX_TITLE_LENGTH} 个字符`);

    const rawText = input.text !== undefined ? input.text : input.content !== undefined ? input.content : input.message;
    if (rawText != null && typeof rawText !== 'string') throw new AppError(400, '正文须为字符串');
    const content = String(rawText || '').trim();
    if (content.length > MAX_CONTENT_LENGTH) throw new AppError(400, `正文最多 ${MAX_CONTENT_LENGTH} 个字符`);

    const format = input.format == null || input.format === '' ? 'prefixed' : String(input.format).trim();
    if (!['prefixed', 'plain'].includes(format)) {
      throw new AppError(400, 'format 仅支持 prefixed 或 plain');
    }

    let requestId = input.requestId ?? input.idempotencyKey ?? null;
    if (requestId != null) {
      requestId = String(requestId).trim();
      if (!requestId) requestId = null;
      else if (!REQUEST_ID_RE.test(requestId)) {
        throw new AppError(400, 'requestId 须为 8–100 位字母、数字、下划线或连字符');
      }
    }

    const rawImages = [];
    if (input.images !== undefined) {
      if (!Array.isArray(input.images)) throw new AppError(400, 'images 须为数组');
      rawImages.push(...input.images);
    }
    if (input.image !== undefined && input.image !== null && input.image !== '') {
      rawImages.push(input.image);
    }

    if (!title && !content && !rawImages.length) {
      throw new AppError(400, '请至少提供文本（text/content/title）或图片（image/images）');
    }

    const resolvedImages = await this.resolveIncomingImages(rawImages);
    const payloadHash = sha256(JSON.stringify({
      title,
      content,
      format,
      images: resolvedImages.map(img => ({ hash: img.hash, name: img.meta.name })),
    }));

    if (requestId) {
      const prior = this.db.prepare(
        'SELECT * FROM webhook_events WHERE webhook_id=? AND request_id=?'
      ).get(hook.id, requestId);
      if (prior) {
        if (prior.payload_hash !== payloadHash) {
          throw new AppError(409, '同一 requestId 不能修改推送内容或图片', 'IDEMPOTENCY_CONFLICT');
        }
        return {
          ok: true,
          duplicate: true,
          wechatConnected: engine.connected(assistant.id),
          event: this.serializeEvent(prior, new Map([[hook.id, hook.name]])),
        };
      }
    }

    const savedImages = [];
    const writtenPaths = [];
    const mediaDir = this.mediaRoot ? join(this.mediaRoot, 'media') : null;
    try {
      if (resolvedImages.length) {
        if (!mediaDir) throw new AppError(500, 'Webhook 图片存储目录未初始化');
        await mkdir(mediaDir, { recursive: true, mode: 0o700 });
        for (const img of resolvedImages) {
          const imageId = randomUUID();
          const filePath = join(mediaDir, imageId);
          await writeFile(filePath, img.bytes, { mode: 0o600, flag: 'wx' });
          writtenPaths.push(filePath);
          savedImages.push(normalizeAttachments([{ id: imageId, ...img.meta }])[0]);
        }
      }

      const eventId = randomUUID();
      const createdAt = timestamp();
      const formattedText = formatWebhookMessage({
        webhookName: hook.name,
        title,
        content,
        format,
      });
      const noticeType = hook.bypass_quiet ? 'webhook-direct' : 'webhook';
      const sourceKey = `webhook:${hook.id}:${eventId}`;

      const textDeliveries = formattedText ? engine.textDeliveries(assistant.id, formattedText, sourceKey) : [];
      const imageDeliveries = savedImages.map((img, idx) => ({
        id: uuidFor(`${sourceKey}:img:${idx}:${img.id}`),
        payload: {
          text: '',
          binding,
          attachment: img,
          attachmentSource: 'webhook',
          notice: noticeType,
          webhookId: hook.id,
          webhookEventId: eventId,
        },
      }));
      const allDeliveryIds = [...textDeliveries.map(d => d.id), ...imageDeliveries.map(d => d.id)];

      let publishedMessage = null;
      let duplicateRow = null;
      const nowMs = Date.now();

      this.store.tx(() => {
        if (requestId) {
          const existing = this.db.prepare(
            'SELECT * FROM webhook_events WHERE webhook_id=? AND request_id=?'
          ).get(hook.id, requestId);
          if (existing) {
            if (existing.payload_hash !== payloadHash) {
              throw new AppError(409, '同一 requestId 不能修改推送内容或图片', 'IDEMPOTENCY_CONFLICT');
            }
            duplicateRow = existing;
            return;
          }
        }

        for (const img of savedImages) {
          this.db.prepare(
            'INSERT INTO webhook_images(id,assistant_id,webhook_id,name,mime,size,created_at) VALUES(?,?,?,?,?,?,?)'
          ).run(img.id, assistant.id, hook.id, img.name, img.mime, img.size, nowMs);
        }

        const message = this.store.addMessage(assistant.id, {
          role: 'system',
          kind: 'notice',
          text: formattedText,
          source: 'webhook',
          sourceKey,
          attachments: savedImages,
        });
        publishedMessage = message;

        for (const d of textDeliveries) {
          this.store.queueDelivery(d.id, assistant.id, {
            ...d.payload,
            binding,
            notice: noticeType,
            webhookId: hook.id,
            webhookEventId: eventId,
          });
        }
        for (const d of imageDeliveries) {
          this.store.queueDelivery(d.id, assistant.id, d.payload);
        }

        this.db.prepare(`
          INSERT INTO webhook_events(
            id,webhook_id,assistant_id,request_id,payload_hash,title,content,formatted_text,images,message_id,delivery_ids,source_ip,created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          eventId,
          hook.id,
          assistant.id,
          requestId,
          payloadHash,
          title,
          content,
          formattedText,
          JSON.stringify(savedImages),
          message.id,
          JSON.stringify(allDeliveryIds),
          sourceIp,
          createdAt
        );

        this.db.prepare(
          'UPDATE webhooks SET total_calls=total_calls+1, last_used_at=?, updated_at=? WHERE id=?'
        ).run(createdAt, createdAt, hook.id);
      });

      if (duplicateRow) {
        for (const filePath of writtenPaths) await unlink(filePath).catch(() => {});
        return {
          ok: true,
          duplicate: true,
          wechatConnected: engine.connected(assistant.id),
          event: this.serializeEvent(duplicateRow, new Map([[hook.id, hook.name]])),
        };
      }

      if (publishedMessage) {
        engine.publish(assistant.id, 'message', publishedMessage);
        engine.publish(assistant.id, 'webhooks', { webhookId: hook.id, eventId });
        engine.deliver(assistant.id);
      }

      const savedRow = this.db.prepare('SELECT * FROM webhook_events WHERE id=?').get(eventId);
      return {
        ok: true,
        duplicate: false,
        wechatConnected: engine.connected(assistant.id),
        event: this.serializeEvent(savedRow, new Map([[hook.id, hook.name]])),
      };
    } catch (error) {
      for (const filePath of writtenPaths) await unlink(filePath).catch(() => {});
      throw error;
    }
  }
}
