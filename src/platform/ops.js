import { randomUUID, createHash } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_MEDIA_SIZE, describeMedia } from '../media.js';
import { normalizeAttachments, readChannelAttachment, MEDIA_ID } from './attachments.js';
import { AppError } from './store.js';

const requestIdValid = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(id);
const timestamp = () => new Date().toISOString();
const uuidFor = value => {
  const h = createHash('sha256').update(value).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};
const MAX_NOTICE_IMAGES = 5;
export const ACTIVE_USER_WINDOW_MS = 24 * 60 * 60 * 1000;

export function latestActivityAt(...values) {
  let best = null;
  let bestTs = -Infinity;
  for (const value of values) {
    if (!value) continue;
    const ts = Date.parse(value);
    if (Number.isFinite(ts) && ts > bestTs) {
      bestTs = ts;
      best = value;
    }
  }
  return best;
}

export function isActiveUser(lastMessageAt, nowMs = Date.now()) {
  if (!lastMessageAt) return false;
  const ts = Date.parse(lastMessageAt);
  return Number.isFinite(ts) && (nowMs - ts) <= ACTIVE_USER_WINDOW_MS;
}

export function formatAdminNotice(title = '', content = '') {
  const cleanTitle = String(title || '').trim();
  const cleanContent = String(content || '').trim();
  if (cleanTitle && cleanContent) return `【系统通知 · ${cleanTitle}】\n\n${cleanContent}`;
  if (cleanContent) return `【系统通知】\n\n${cleanContent}`;
  if (cleanTitle) return `【系统通知 · ${cleanTitle}】`;
  return '';
}

export class Operations {
  constructor(store, dir) {
    this.store = store;
    this.db = store.db;
    this.mediaRoot = dir ? join(dir, 'ops-media') : null;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS admin_notices(
        id TEXT PRIMARY KEY,
        request_id TEXT UNIQUE NOT NULL,
        sender_id TEXT NOT NULL REFERENCES users(id),
        scope TEXT NOT NULL,
        target_user_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        formatted_text TEXT NOT NULL,
        images TEXT NOT NULL DEFAULT '[]',
        only_connected INTEGER NOT NULL DEFAULT 0,
        total_targets INTEGER NOT NULL DEFAULT 0,
        queued_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS admin_notices_created ON admin_notices(created_at DESC);
      CREATE TABLE IF NOT EXISTS admin_notice_recipients(
        notice_id TEXT NOT NULL REFERENCES admin_notices(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        assistant_id TEXT,
        username TEXT NOT NULL,
        message_id TEXT,
        delivery_ids TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY(notice_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS admin_notice_recipients_notice ON admin_notice_recipients(notice_id);
      CREATE TABLE IF NOT EXISTS admin_notice_images(
        id TEXT PRIMARY KEY,
        uploader_id TEXT NOT NULL REFERENCES users(id),
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS admin_notice_images_state ON admin_notice_images(state, created_at);
    `);
    const noticeCols = new Set(this.db.prepare('PRAGMA table_info(admin_notices)').all().map(c => c.name));
    if (!noticeCols.has('images')) {
      this.db.exec("ALTER TABLE admin_notices ADD COLUMN images TEXT NOT NULL DEFAULT '[]'");
    }
  }

  hasImage(imageId) {
    if (typeof imageId !== 'string' || !MEDIA_ID.test(imageId)) return false;
    return Boolean(this.db.prepare("SELECT 1 FROM admin_notice_images WHERE id=? AND state IN ('ready','claimed')").get(imageId));
  }

  getImageMeta(imageId) {
    if (typeof imageId !== 'string' || !MEDIA_ID.test(imageId)) return null;
    const row = this.db.prepare("SELECT id,name,mime,size,state,created_at FROM admin_notice_images WHERE id=? AND state IN ('ready','claimed')").get(imageId);
    if (!row) return null;
    return { id: row.id, kind: 'image', name: row.name, mime: row.mime, size: row.size };
  }

  async readImage(imageId) {
    if (!this.mediaRoot || !this.hasImage(imageId)) throw new AppError(404, '图片不存在或已过期');
    return readChannelAttachment(this.mediaRoot, imageId);
  }

  async receiveImage(adminUser, name, stream) {
    if (!adminUser || adminUser.role !== 'admin') throw new AppError(403, '需要管理员权限');
    if (!this.mediaRoot) throw new AppError(500, '图片存储目录未初始化');
    const fileId = randomUUID();
    const created = Date.now();
    const max = MAX_MEDIA_SIZE;
    this.store.tx(() => {
      const pending = this.db.prepare(
        "SELECT COALESCE(SUM(size),0) bytes, COUNT(*) count FROM admin_notice_images WHERE uploader_id=? AND state IN ('uploading','ready')"
      ).get(adminUser.id);
      if (pending.bytes + max > 100 * 1024 * 1024 || pending.count >= 20) {
        throw new AppError(429, '待发送的图片过多，请先发送或移除部分图片后再上传');
      }
      this.db.prepare(
        "INSERT INTO admin_notice_images(id,uploader_id,name,mime,size,state,created_at) VALUES(?,?,?,'application/octet-stream',?,'uploading',?)"
      ).run(fileId, adminUser.id, 'upload', max, created);
    });

    const mediaDir = join(this.mediaRoot, 'media');
    const filePath = join(mediaDir, fileId);
    let file;
    let size = 0;
    let head = Buffer.alloc(0);
    try {
      await mkdir(mediaDir, { recursive: true, mode: 0o700 });
      file = await open(filePath, 'wx', 0o600);
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > max) throw new AppError(413, '每张图片最多 20 MB');
        if (head.length < 512) head = Buffer.concat([head, chunk.subarray(0, 512 - head.length)]);
        await file.writeFile(chunk);
      }
      if (!size) throw new AppError(400, '不能上传空图片');
      await file.close();
      file = null;

      const safeName = normalizeAttachments([{ id: fileId, name }])[0].name;
      let description;
      try {
        description = describeMedia(head, safeName, 'image');
      } catch (err) {
        throw new AppError(400, err.message);
      }
      const metadata = normalizeAttachments([{ id: fileId, name: safeName, size, ...description }])[0];
      this.db.prepare("UPDATE admin_notice_images SET name=?,mime=?,size=?,state='ready' WHERE id=?").run(
        metadata.name,
        metadata.mime,
        size,
        fileId
      );
      return metadata;
    } catch (error) {
      await file?.close();
      await unlink(filePath).catch(() => {});
      this.db.prepare('DELETE FROM admin_notice_images WHERE id=?').run(fileId);
      throw error;
    }
  }

  resolveImages(imageIds = []) {
    if (!Array.isArray(imageIds) || imageIds.length > MAX_NOTICE_IMAGES) {
      throw new AppError(400, `每条站内信最多附带 ${MAX_NOTICE_IMAGES} 张图片`);
    }
    if (new Set(imageIds).size !== imageIds.length) {
      throw new AppError(400, '同一张图片不能重复添加');
    }
    const resolved = imageIds.map(id => {
      if (typeof id !== 'string' || !MEDIA_ID.test(id)) throw new AppError(400, '图片标识无效');
      const meta = this.getImageMeta(id);
      if (!meta) throw new AppError(404, '图片不存在或已过期，请重新上传');
      return meta;
    });
    if (resolved.reduce((sum, img) => sum + img.size, 0) > MAX_MEDIA_SIZE) {
      throw new AppError(413, '单条站内信图片总大小不能超过 20 MB');
    }
    return resolved;
  }

  async cleanup({ recover = false } = {}) {
    if (!this.mediaRoot) return;
    const expired = this.db.prepare(
      "DELETE FROM admin_notice_images WHERE (state IN ('ready','uploading') AND created_at<?) OR (state='uploading' AND ?) RETURNING id"
    ).all(Date.now() - 86400000, recover ? 1 : 0);
    for (const row of expired) {
      await unlink(join(this.mediaRoot, 'media', row.id)).catch(() => {});
    }
  }

  payloadHash({ scope, targetUserId, segment = 'all', sendEmail = false, title, content, onlyConnected, imageIds = [] }) {
    return createHash('sha256')
      .update(JSON.stringify({
        scope,
        targetUserId: targetUserId || null,
        segment: segment || 'all',
        sendEmail: Boolean(sendEmail),
        title,
        content,
        onlyConnected: Boolean(onlyConnected),
        imageIds,
      }))
      .digest('hex');
  }

  recipientDeliveryState(row) {
    if (row.status === 'skipped') {
      return { deliveryState: 'skipped', deliveryError: row.reason || '已跳过' };
    }
    const ids = JSON.parse(row.delivery_ids || '[]');
    if (!ids.length) {
      return { deliveryState: 'skipped', deliveryError: row.reason || '无投递任务' };
    }
    const items = ids.map(id => this.store.delivery(id)).filter(Boolean);
    if (!items.length) {
      return { deliveryState: 'unknown', deliveryError: '投递记录缺失' };
    }
    const states = items.map(item => item.state);
    const firstError = items.find(item => item.error)?.error || null;
    if (states.every(s => s === 'sent')) return { deliveryState: 'sent', deliveryError: null };
    if (states.includes('failed')) return { deliveryState: 'failed', deliveryError: firstError || '微信发送失败' };
    if (states.includes('unknown')) return { deliveryState: 'unknown', deliveryError: firstError || '微信接收结果未确认' };
    if (states.includes('sending')) return { deliveryState: 'sending', deliveryError: firstError };
    if (states.includes('pending')) return { deliveryState: 'pending', deliveryError: firstError };
    return { deliveryState: 'skipped', deliveryError: firstError || '已跳过' };
  }

  summarizeNotice(row, { includeRecipients = false } = {}) {
    if (!row) return null;
    const sender = this.store.user(row.sender_id);
    const targetUser = row.target_user_id ? this.store.user(row.target_user_id) : null;
    const recipientRows = this.db.prepare(
      'SELECT * FROM admin_notice_recipients WHERE notice_id=? ORDER BY status ASC, username COLLATE NOCASE ASC'
    ).all(row.id);

    const stats = { total: recipientRows.length, queued: 0, sent: 0, pending: 0, sending: 0, failed: 0, unknown: 0, skipped: 0 };
    const recipients = recipientRows.map(r => {
      const live = this.recipientDeliveryState(r);
      if (r.status === 'queued') stats.queued++;
      if (Object.hasOwn(stats, live.deliveryState)) stats[live.deliveryState]++;
      return {
        userId: r.user_id,
        assistantId: r.assistant_id,
        username: r.username,
        status: live.deliveryState,
        reason: live.deliveryError,
        messageId: r.message_id,
        deliveryIds: JSON.parse(r.delivery_ids || '[]'),
      };
    });

    return {
      id: row.id,
      scope: row.scope,
      targetUserId: row.target_user_id,
      targetUsername: targetUser?.username || (row.scope === 'user' ? recipients[0]?.username || null : null),
      senderId: row.sender_id,
      senderUsername: sender?.username || 'admin',
      title: row.title,
      content: row.content,
      formattedText: row.formatted_text,
      images: JSON.parse(row.images || '[]'),
      onlyConnected: Boolean(row.only_connected),
      createdAt: row.created_at,
      stats,
      ...(includeRecipients ? { recipients } : {}),
    };
  }

  listNotices({ limit = 30 } = {}) {
    const safeLimit = Math.min(100, Math.max(1, Number.isInteger(limit) ? limit : 30));
    const rows = this.db.prepare('SELECT * FROM admin_notices ORDER BY created_at DESC, rowid DESC LIMIT ?').all(safeLimit);
    return rows.map(row => this.summarizeNotice(row));
  }

  getNotice(id) {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) throw new AppError(404, '站内信记录不存在');
    const row = this.db.prepare('SELECT * FROM admin_notices WHERE id=?').get(id);
    if (!row) throw new AppError(404, '站内信记录不存在');
    return this.summarizeNotice(row, { includeRecipients: true });
  }

  sendNotice(engine, adminUser, request) {
    if (!adminUser || adminUser.role !== 'admin') throw new AppError(403, '需要管理员权限');
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new AppError(400, '请求格式无效');

    const allowed = ['requestId', 'scope', 'targetUserId', 'segment', 'sendEmail', 'title', 'content', 'onlyConnected', 'imageIds'];
    if (Object.keys(request).some(k => !allowed.includes(k))) throw new AppError(400, '请求包含不支持的字段');

    const scope = request.scope;
    if (!['user', 'all'].includes(scope)) throw new AppError(400, '发送范围须为 user（单个用户）或 all（全部用户）');

    const validSegments = ['all', 'free', 'member', 'expiring_soon', 'unbound_email', 'inactive_7d'];
    const segment = request.segment == null || request.segment === '' ? 'all' : String(request.segment).trim();
    if (!validSegments.includes(segment)) {
      throw new AppError(400, `人群筛选不支持「${segment}」`);
    }
    const sendEmail = Boolean(request.sendEmail);

    const title = request.title == null ? '' : String(request.title).trim();
    if (title.length > 80) throw new AppError(400, '标题最多 80 个字符');

    if (request.content != null && typeof request.content !== 'string') {
      throw new AppError(400, '正文格式无效');
    }
    const content = String(request.content || '').trim();
    if (content.length > 3000) throw new AppError(400, '正文最多 3000 个字符');

    const imageIds = request.imageIds == null ? [] : request.imageIds;
    const images = this.resolveImages(imageIds);

    if (!content && !images.length) {
      throw new AppError(400, '请输入正文或至少上传一张图片');
    }

    if (request.onlyConnected !== undefined && typeof request.onlyConnected !== 'boolean') {
      throw new AppError(400, 'onlyConnected 须为布尔值');
    }
    const onlyConnected = Boolean(request.onlyConnected);

    let targetUserId = null;
    if (scope === 'user') {
      if (typeof request.targetUserId !== 'string' || !request.targetUserId.trim()) {
        throw new AppError(400, '单用户发送必须指定 targetUserId');
      }
      targetUserId = request.targetUserId.trim();
    } else if (request.targetUserId != null && request.targetUserId !== '') {
      throw new AppError(400, '全量发送无需指定 targetUserId');
    }

    const requestId = request.requestId == null ? randomUUID() : request.requestId;
    if (!requestIdValid(requestId)) {
      throw new AppError(400, 'requestId 须为 8–100 位字母、数字、下划线或连字符');
    }

    const incomingHash = this.payloadHash({ scope, targetUserId, segment, sendEmail, title, content, onlyConnected, imageIds });
    const prior = this.db.prepare('SELECT * FROM admin_notices WHERE request_id=?').get(requestId);
    if (prior) {
      const priorImages = JSON.parse(prior.images || '[]').map(i => i.id);
      const priorHash = this.payloadHash({
        scope: prior.scope,
        targetUserId: prior.target_user_id,
        segment,
        sendEmail,
        title: prior.title,
        content: prior.content,
        onlyConnected: Boolean(prior.only_connected),
        imageIds: priorImages,
      });
      if (priorHash !== incomingHash) {
        throw new AppError(409, '同一 requestId 不能修改站内信内容、图片或发送对象');
      }
      return { notice: this.summarizeNotice(prior, { includeRecipients: true }), duplicate: true };
    }

    const formattedText = formatAdminNotice(title, content);
    const assistantsByUser = new Map(this.store.assistants().map(a => [a.user_id, a]));
    const statsByAssistant = new Map(this.store.conversationStats().map(s => [s.assistant_id, s]));
    const nowMs = Date.now();

    let users;
    if (scope === 'user') {
      const target = this.store.user(targetUserId);
      if (!target) throw new AppError(404, '目标用户不存在');
      users = [target];
    } else {
      const allUsers = this.store.users();
      const walletsByUser = engine.payments?.walletSummariesByUser ? engine.payments.walletSummariesByUser(allUsers, nowMs) : new Map();
      users = allUsers.filter(u => {
        if (segment === 'all') return true;
        const w = walletsByUser.get(u.id);
        const asst = assistantsByUser.get(u.id);
        const lastUsedAt = statsByAssistant.get(asst?.id)?.lastUsedAt;
        if (segment === 'free') return u.role !== 'admin' && !w?.active;
        if (segment === 'member') return Boolean(w?.active);
        if (segment === 'expiring_soon') return Boolean(w?.expiringSoon);
        if (segment === 'unbound_email') return u.role === 'user' && !u.email;
        if (segment === 'inactive_7d') return u.role === 'user' && Boolean(lastUsedAt) && (nowMs - Date.parse(lastUsedAt)) >= 7 * 86400000;
        return true;
      });
    }

    const emailTargets = [];
    const plan = users.map(u => {
      const assistant = assistantsByUser.get(u.id) || null;
      const runtime = assistant ? engine.runtimes.get(assistant.id) : null;
      const connection = runtime?.channel.snapshot() || null;
      const account = connection?.account || null;
      const linked = Boolean(account?.id && account?.userId);
      const connected = Boolean(assistant?.active && linked && connection?.phase === 'connected');
      const lastActiveAt = latestActivityAt(
        statsByAssistant.get(assistant?.id)?.lastUsedAt,
        connection?.replyBudget?.lastInboundAt
      );
      const active24h = isActiveUser(lastActiveAt, nowMs);
      if (sendEmail && u.email && engine.mailer?.configured) {
        emailTargets.push({ user: u, email: u.email });
      }

      if (!assistant) {
        return { user: u, assistant: null, status: 'skipped', reason: '用户尚无助手' };
      }
      if (!assistant.active) {
        return { user: u, assistant, status: 'skipped', reason: '助手未启用' };
      }
      if (!linked) {
        return { user: u, assistant, status: 'skipped', reason: '未绑定微信' };
      }
      if (!active24h) {
        return { user: u, assistant, status: 'skipped', reason: sendEmail && u.email ? '近 24h 非活跃（已改走邮件触达）' : '近 24 小时未发过消息（非活跃用户）' };
      }
      if (onlyConnected && !connected) {
        return { user: u, assistant, status: 'skipped', reason: '当前微信未在线' };
      }
      return {
        user: u,
        assistant,
        binding: { accountId: account.id, userId: account.userId },
        status: 'queued',
        reason: null,
      };
    });

    const queuedPlan = plan.filter(item => item.status === 'queued');
    if (scope === 'user' && !queuedPlan.length && !emailTargets.length) {
      throw new AppError(409, `无法发送：${plan[0]?.reason || '该用户暂不可投递'}`);
    }
    if (scope === 'all' && !queuedPlan.length && !emailTargets.length) {
      throw new AppError(409, sendEmail ? '所选人群中既没有 24h 活跃微信用户，也没有已绑邮箱用户' : (onlyConnected ? '当前没有微信在线的近 24 小时活跃用户' : '当前没有已绑定微信的近 24 小时活跃用户'));
    }

    const noticeId = randomUUID();
    const createdAt = timestamp();
    const published = [];

    this.store.tx(() => {
      const existing = this.db.prepare('SELECT * FROM admin_notices WHERE request_id=?').get(requestId);
      if (existing) return;

      for (const img of images) {
        this.db.prepare("UPDATE admin_notice_images SET state='claimed' WHERE id=? AND state='ready'").run(img.id);
      }

      this.db.prepare(`
        INSERT INTO admin_notices(
          id, request_id, sender_id, scope, target_user_id, title, content, formatted_text, images,
          only_connected, total_targets, queued_count, skipped_count, created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        noticeId,
        requestId,
        adminUser.id,
        scope,
        targetUserId,
        title,
        content,
        formattedText,
        JSON.stringify(images),
        onlyConnected ? 1 : 0,
        plan.length,
        queuedPlan.length,
        plan.length - queuedPlan.length,
        createdAt
      );

      for (const item of plan) {
        if (item.status === 'skipped') {
          this.db.prepare(`
            INSERT INTO admin_notice_recipients(
              notice_id, user_id, assistant_id, username, message_id, delivery_ids, status, reason, created_at
            ) VALUES(?,?,?,?,?,?,?,?,?)
          `).run(noticeId, item.user.id, item.assistant?.id || null, item.user.username, null, '[]', 'skipped', item.reason, createdAt);
          continue;
        }

        const sourceKey = `admin-notice:${noticeId}:${item.user.id}`;
        const textDeliveries = formattedText ? engine.textDeliveries(item.assistant.id, formattedText, sourceKey) : [];
        const imageDeliveries = images.map((img, idx) => ({
          id: uuidFor(`${sourceKey}:img:${idx}:${img.id}`),
          payload: {
            text: '',
            binding: item.binding,
            attachment: img,
            attachmentSource: 'ops',
            notice: 'admin',
            adminNoticeId: noticeId,
          },
        }));
        const allDeliveryIds = [...textDeliveries.map(d => d.id), ...imageDeliveries.map(d => d.id)];

        const message = this.store.addMessage(item.assistant.id, {
          role: 'system',
          kind: 'notice',
          text: formattedText,
          source: 'admin-notice',
          sourceKey,
          attachments: images,
        });
        for (const d of textDeliveries) {
          this.store.queueDelivery(d.id, item.assistant.id, {
            ...d.payload,
            binding: item.binding,
            notice: 'admin',
            adminNoticeId: noticeId,
          });
        }
        for (const d of imageDeliveries) {
          this.store.queueDelivery(d.id, item.assistant.id, d.payload);
        }
        this.db.prepare(`
          INSERT INTO admin_notice_recipients(
            notice_id, user_id, assistant_id, username, message_id, delivery_ids, status, reason, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?)
        `).run(
          noticeId,
          item.user.id,
          item.assistant.id,
          item.user.username,
          message.id,
          JSON.stringify(allDeliveryIds),
          'queued',
          null,
          createdAt
        );
        published.push({ assistantId: item.assistant.id, message });
      }

      this.store.audit(adminUser.id, scope === 'all' ? 'admin-notice-broadcast' : 'admin-notice-direct', noticeId);
    });

    for (const entry of published) {
      engine.publish(entry.assistantId, 'message', entry.message);
      engine.deliver(entry.assistantId);
    }

    if (sendEmail && emailTargets.length && engine.mailer?.configured) {
      const subject = title ? `【ClawBot】${title}` : '【ClawBot】系统通知';
      const ctaUrl = engine.publicUrl ? `${engine.publicUrl.replace(/\/+$/, '')}/` : '';
      void (async () => {
        for (const item of emailTargets) {
          try {
            await engine.mailer.sendBrandedEmail({
              to: item.email,
              subject,
              heading: title || 'ClawBot 系统通知',
              bodyText: content || title,
              ctaText: ctaUrl ? '打开 ClawBot 工作台' : '',
              ctaUrl,
              footer: '此通知由管理员通过 ClawBot 运营平台发送。',
            });
          } catch {}
        }
      })();
    }

    const saved = this.db.prepare('SELECT * FROM admin_notices WHERE request_id=?').get(requestId);
    return { notice: this.summarizeNotice(saved, { includeRecipients: true }), duplicate: saved.id !== noticeId, emailQueued: emailTargets.length };
  }
}
