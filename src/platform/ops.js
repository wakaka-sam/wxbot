import { randomUUID, createHash } from 'node:crypto';
import { AppError } from './store.js';

const requestIdValid = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(id);
const timestamp = () => new Date().toISOString();

export function formatAdminNotice(title, content) {
  const cleanTitle = title.trim();
  const cleanContent = content.trim();
  return cleanTitle ? `【系统通知 · ${cleanTitle}】\n\n${cleanContent}` : `【系统通知】\n\n${cleanContent}`;
}

export class Operations {
  constructor(store) {
    this.store = store;
    this.db = store.db;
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
    `);
  }

  payloadHash({ scope, targetUserId, title, content, onlyConnected }) {
    return createHash('sha256')
      .update(JSON.stringify({ scope, targetUserId: targetUserId || null, title, content, onlyConnected: Boolean(onlyConnected) }))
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

    const allowed = ['requestId', 'scope', 'targetUserId', 'title', 'content', 'onlyConnected'];
    if (Object.keys(request).some(k => !allowed.includes(k))) throw new AppError(400, '请求包含不支持的字段');

    const scope = request.scope;
    if (!['user', 'all'].includes(scope)) throw new AppError(400, '发送范围须为 user（单个用户）或 all（全部用户）');

    const title = request.title == null ? '' : String(request.title).trim();
    if (title.length > 80) throw new AppError(400, '标题最多 80 个字符');

    if (typeof request.content !== 'string' || !request.content.trim() || request.content.trim().length > 3000) {
      throw new AppError(400, '正文须为 1–3000 个字符');
    }
    const content = request.content.trim();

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

    const incomingHash = this.payloadHash({ scope, targetUserId, title, content, onlyConnected });
    const prior = this.db.prepare('SELECT * FROM admin_notices WHERE request_id=?').get(requestId);
    if (prior) {
      const priorHash = this.payloadHash({
        scope: prior.scope,
        targetUserId: prior.target_user_id,
        title: prior.title,
        content: prior.content,
        onlyConnected: Boolean(prior.only_connected),
      });
      if (priorHash !== incomingHash) {
        throw new AppError(409, '同一 requestId 不能修改站内信内容或发送对象');
      }
      return { notice: this.summarizeNotice(prior, { includeRecipients: true }), duplicate: true };
    }

    const formattedText = formatAdminNotice(title, content);
    const assistantsByUser = new Map(this.store.assistants().map(a => [a.user_id, a]));

    let users;
    if (scope === 'user') {
      const target = this.store.user(targetUserId);
      if (!target) throw new AppError(404, '目标用户不存在');
      users = [target];
    } else {
      users = this.store.users();
    }

    const plan = users.map(u => {
      const assistant = assistantsByUser.get(u.id) || null;
      const runtime = assistant ? engine.runtimes.get(assistant.id) : null;
      const connection = runtime?.channel.snapshot() || null;
      const account = connection?.account || null;
      const linked = Boolean(account?.id && account?.userId);
      const connected = Boolean(assistant?.active && linked && connection?.phase === 'connected');

      if (!assistant) {
        return { user: u, assistant: null, status: 'skipped', reason: '用户尚无助手' };
      }
      if (!assistant.active) {
        return { user: u, assistant, status: 'skipped', reason: '助手未启用' };
      }
      if (!linked) {
        return { user: u, assistant, status: 'skipped', reason: '未绑定微信' };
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
    if (scope === 'user' && !queuedPlan.length) {
      throw new AppError(409, `无法发送：${plan[0]?.reason || '该用户暂不可投递'}`);
    }
    if (scope === 'all' && !queuedPlan.length) {
      throw new AppError(409, onlyConnected ? '当前没有微信在线的目标用户' : '当前没有已绑定微信的目标用户');
    }

    const noticeId = randomUUID();
    const createdAt = timestamp();
    const published = [];

    this.store.tx(() => {
      const existing = this.db.prepare('SELECT * FROM admin_notices WHERE request_id=?').get(requestId);
      if (existing) return;

      this.db.prepare(`
        INSERT INTO admin_notices(
          id, request_id, sender_id, scope, target_user_id, title, content, formatted_text,
          only_connected, total_targets, queued_count, skipped_count, created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        noticeId,
        requestId,
        adminUser.id,
        scope,
        targetUserId,
        title,
        content,
        formattedText,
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
        const deliveries = engine.textDeliveries(item.assistant.id, formattedText, sourceKey);
        const message = this.store.addMessage(item.assistant.id, {
          role: 'system',
          kind: 'notice',
          text: formattedText,
          source: 'admin-notice',
          sourceKey,
        });
        for (const d of deliveries) {
          this.store.queueDelivery(d.id, item.assistant.id, {
            ...d.payload,
            binding: item.binding,
            notice: 'admin',
            adminNoticeId: noticeId,
          });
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
          JSON.stringify(deliveries.map(d => d.id)),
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

    const saved = this.db.prepare('SELECT * FROM admin_notices WHERE request_id=?').get(requestId);
    return { notice: this.summarizeNotice(saved, { includeRecipients: true }), duplicate: saved.id !== noticeId };
  }
}
