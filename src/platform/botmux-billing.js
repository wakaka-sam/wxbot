import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { AppError } from './store.js';
import { calculateCostMicroUsd, microToUsd } from './credits.js';

const nowIso = (ms = Date.now()) => new Date(ms).toISOString();

function readSecretToken(directValue, filePath) {
  const direct = String(directValue || '').trim();
  if (direct) return direct;
  const path = String(filePath || '').trim();
  if (!path) return '';
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (!left.length || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function normalizeNonNegInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function normalizeIsoTimestamp(raw, fallbackMs = Date.now()) {
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return nowIso(fallbackMs);
}

export class BotmuxBilling {
  constructor(engine, { env = process.env } = {}) {
    this.engine = engine;
    this.store = engine.store;
    this.db = engine.store.db;
    this.env = env;
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS botmux_bindings (
        lark_app_id TEXT NOT NULL,
        caller_open_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id),
        display_name TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (lark_app_id, caller_open_id)
      );
      CREATE INDEX IF NOT EXISTS botmux_bindings_user ON botmux_bindings(user_id);
      CREATE TABLE IF NOT EXISTS botmux_usage_events (
        record_id TEXT PRIMARY KEY,
        lark_app_id TEXT NOT NULL,
        caller_open_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id),
        assistant_id TEXT NOT NULL,
        usage_seq INTEGER,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_read_tokens INTEGER NOT NULL DEFAULT 0,
        cached_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_micro_usd INTEGER NOT NULL DEFAULT 0,
        session_id TEXT,
        chat_id TEXT,
        event_ts TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS botmux_usage_events_user ON botmux_usage_events(user_id, created_at);
    `);
  }

  syncToken() {
    return readSecretToken(this.env.PLATFORM_BOTMUX_SYNC_TOKEN, this.env.PLATFORM_BOTMUX_SYNC_TOKEN_FILE);
  }

  verifySyncToken(rawToken) {
    const expected = this.syncToken();
    if (!expected) return false;
    return safeEqual(String(rawToken || '').trim(), expected);
  }

  resolveUser({ userId, username }) {
    if (userId) {
      const u = this.store.user(String(userId).trim());
      if (u) return u;
    }
    if (username) {
      const u = this.db.prepare('SELECT id,username,role,created_at,email,email_verified_at FROM users WHERE lower(username)=lower(?)').get(String(username).trim());
      if (u) return u;
    }
    throw new AppError(404, '未找到对应的 wxbot 用户', 'USER_NOT_FOUND');
  }

  upsertBinding({ larkAppId, callerOpenId, userId, username, displayName = '', enabled = true }) {
    const appId = String(larkAppId || '').trim();
    const openId = String(callerOpenId || '').trim();
    if (!appId || appId.length > 128) throw new AppError(400, '缺少有效的 larkAppId');
    if (!openId || !openId.startsWith('ou_') || openId.length > 128) throw new AppError(400, '缺少有效的飞书 callerOpenId');
    const user = this.resolveUser({ userId, username });
    const ts = nowIso();
    const name = String(displayName || '').trim().slice(0, 120);
    const active = enabled ? 1 : 0;
    this.db.prepare(`
      INSERT INTO botmux_bindings (lark_app_id, caller_open_id, user_id, display_name, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(lark_app_id, caller_open_id) DO UPDATE SET
        user_id = excluded.user_id,
        display_name = CASE WHEN excluded.display_name <> '' THEN excluded.display_name ELSE botmux_bindings.display_name END,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `).run(appId, openId, user.id, name, active, ts, ts);
    const row = this.db.prepare('SELECT * FROM botmux_bindings WHERE lark_app_id=? AND caller_open_id=?').get(appId, openId);
    return this.formatBindingState(row);
  }

  deleteBinding({ larkAppId, callerOpenId }) {
    const appId = String(larkAppId || '').trim();
    const openId = String(callerOpenId || '').trim();
    if (!appId || !openId) throw new AppError(400, '缺少 larkAppId 或 callerOpenId');
    const info = this.db.prepare('DELETE FROM botmux_bindings WHERE lark_app_id=? AND caller_open_id=?').run(appId, openId);
    return { deleted: Number(info.changes) > 0, larkAppId: appId, callerOpenId: openId };
  }

  bindingRows(larkAppId = null, { onlyEnabled = false } = {}) {
    if (larkAppId) {
      const sql = onlyEnabled
        ? 'SELECT * FROM botmux_bindings WHERE lark_app_id=? AND enabled=1 ORDER BY created_at ASC'
        : 'SELECT * FROM botmux_bindings WHERE lark_app_id=? ORDER BY created_at ASC';
      return this.db.prepare(sql).all(String(larkAppId).trim());
    }
    const sql = onlyEnabled
      ? 'SELECT * FROM botmux_bindings WHERE enabled=1 ORDER BY created_at ASC'
      : 'SELECT * FROM botmux_bindings ORDER BY created_at ASC';
    return this.db.prepare(sql).all();
  }

  formatBindingState(row, now = Date.now()) {
    const user = this.store.user(row.user_id);
    if (!user) {
      return {
        larkAppId: row.lark_app_id,
        callerOpenId: row.caller_open_id,
        displayName: row.display_name || '',
        userId: row.user_id,
        username: null,
        enabled: Boolean(row.enabled),
        shouldBlock: false,
        reason: 'user_missing',
      };
    }
    const quota = this.engine.quotaForUser(user, now);
    const wallet = this.engine.payments.walletSummary(user.id, now);
    const shouldBlock = Boolean(row.enabled && quota?.enabled && !quota.exempt && quota.exceeded);
    const publicBase = String(this.engine.publicUrl || '').replace(/\/+$/, '');
    return {
      larkAppId: row.lark_app_id,
      callerOpenId: row.caller_open_id,
      displayName: row.display_name || '',
      userId: user.id,
      username: user.username,
      enabled: Boolean(row.enabled),
      shouldBlock,
      reason: shouldBlock ? 'quota_exceeded' : 'ok',
      tier: quota?.tier || wallet?.tier || 'free',
      tierLabel: quota?.tierLabel || wallet?.tierLabel || '免费版',
      period: quota?.period || 'daily',
      periodLabel: quota?.periodLabel || '今日',
      periodKey: quota?.periodKey || null,
      usedUsd: quota?.usedUsd ?? 0,
      limitUsd: quota?.limitUsd ?? 0,
      periodRemainingUsd: quota?.periodRemainingUsd ?? 0,
      topupUsd: quota?.topupUsd ?? 0,
      totalRemainingUsd: quota?.totalRemainingUsd ?? 0,
      percent: quota?.percent ?? 0,
      resetAt: quota?.resetAt ?? null,
      resetLabel: quota?.resetLabel || '',
      payUrl: publicBase ? `${publicBase}/billing` : '',
      updatedAt: row.updated_at,
    };
  }

  listBindings(larkAppId = null, now = Date.now()) {
    return this.bindingRows(larkAppId, { onlyEnabled: false }).map(r => this.formatBindingState(r, now));
  }

  quotaStates(larkAppId, now = Date.now()) {
    const appId = String(larkAppId || '').trim();
    if (!appId) throw new AppError(400, '缺少 larkAppId');
    const users = this.bindingRows(appId, { onlyEnabled: true }).map(r => this.formatBindingState(r, now));
    return {
      ok: true,
      larkAppId: appId,
      serverTime: nowIso(now),
      users,
    };
  }

  createBillingLink({ larkAppId, callerOpenId }) {
    const appId = String(larkAppId || '').trim();
    const openId = String(callerOpenId || '').trim();
    const row = this.db.prepare('SELECT * FROM botmux_bindings WHERE lark_app_id=? AND caller_open_id=?').get(appId, openId);
    const publicBase = String(this.engine.publicUrl || '').replace(/\/+$/, '');
    const fallback = publicBase ? `${publicBase}/billing` : '';
    if (!row) return { ok: true, url: fallback, direct: false };
    const assistant = this.store.assistants(row.user_id)[0];
    const directUrl = assistant ? this.engine.payments.billingUrl(assistant.id) : null;
    return { ok: true, url: directUrl || fallback, direct: Boolean(directUrl) };
  }

  ingestUsage({ larkAppId, events = [] }, now = Date.now()) {
    const appId = String(larkAppId || '').trim();
    if (!appId) throw new AppError(400, '缺少 larkAppId');
    if (!Array.isArray(events)) throw new AppError(400, 'events 必须是数组');
    if (events.length > 500) throw new AppError(400, '单批最多提交 500 条 usage 记录');

    const bindings = new Map(this.bindingRows(appId, { onlyEnabled: true }).map(r => [r.caller_open_id, r]));
    let ingested = 0;
    let duplicates = 0;
    let ignoredUnbound = 0;
    let ignoredEmpty = 0;
    let missingAssistant = 0;
    let ingestedMicroUsd = 0;

    for (const ev of events) {
      if (!ev || typeof ev !== 'object') {
        ignoredEmpty += 1;
        continue;
      }
      const recordId = String(ev.recordId || '').trim();
      const callerOpenId = String(ev.callerOpenId || '').trim();
      if (!recordId || !callerOpenId) {
        ignoredEmpty += 1;
        continue;
      }
      const binding = bindings.get(callerOpenId);
      if (!binding) {
        ignoredUnbound += 1;
        continue;
      }
      const inputTokens = normalizeNonNegInt(ev.inputTokens);
      const outputTokens = normalizeNonNegInt(ev.outputTokens);
      const cachedReadTokens = normalizeNonNegInt(ev.cacheReadTokens ?? ev.cachedReadTokens);
      const cachedWriteTokens = normalizeNonNegInt(ev.cacheCreateTokens ?? ev.cachedWriteTokens);
      const totalTokens = inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens;
      if (totalTokens <= 0) {
        ignoredEmpty += 1;
        continue;
      }
      const user = this.store.user(binding.user_id);
      const assistant = user ? this.store.assistants(user.id)[0] : null;
      if (!user || !assistant) {
        missingAssistant += 1;
        continue;
      }
      const model = String(ev.model || 'gpt-6.2-sol').trim() || 'gpt-6.2-sol';
      const eventTs = normalizeIsoTimestamp(ev.ts, now);
      const sessionId = typeof ev.sessionId === 'string' ? ev.sessionId.slice(0, 128) : null;
      const chatId = typeof ev.chatId === 'string' ? ev.chatId.slice(0, 128) : null;
      const usage = { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, totalTokens };
      const costMicroUsd = calculateCostMicroUsd({ model, ...usage });
      const jobId = `botmux:${recordId}`;
      const insertedAt = nowIso(now);

      const outcome = this.store.tx(() => {
        const info = this.db.prepare(`
          INSERT OR IGNORE INTO botmux_usage_events (
            record_id, lark_app_id, caller_open_id, user_id, assistant_id, usage_seq,
            model, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
            cost_micro_usd, session_id, chat_id, event_ts, created_at
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          recordId, appId, callerOpenId, user.id, assistant.id,
          model, inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens,
          costMicroUsd, sessionId, chatId, eventTs, insertedAt
        );
        if (!info.changes) return { duplicate: true };
        const usageSeq = this.store.recordTokenUsage(assistant.id, {
          jobId,
          harness: 'codex',
          model,
          inputTokens,
          outputTokens,
          cachedReadTokens,
          cachedWriteTokens,
          thoughtTokens: 0,
          totalTokens,
          createdAt: eventTs,
        });
        this.db.prepare('UPDATE botmux_usage_events SET usage_seq=? WHERE record_id=?').run(usageSeq, recordId);
        return { duplicate: false, usageSeq };
      });

      if (outcome.duplicate) {
        duplicates += 1;
        continue;
      }
      ingested += 1;
      ingestedMicroUsd += costMicroUsd;
      if (this.engine.sub2api?.enabled && costMicroUsd > 0) {
        try {
          const wallet = this.engine.payments.walletSummary(user.id, now);
          this.engine.sub2api.syncExternalUsage(user, {
            costUsd: costMicroUsd / 1e6,
            refId: `botmux:${recordId}`,
            note: `botmux:${model}`,
            wallet,
          });
        } catch {}
      }
      if (outcome.usageSeq) {
        this.engine.settleTurnQuota(assistant.id, user, {
          usageSeq: outcome.usageSeq,
          usedModel: model,
          usedHarness: 'codex',
          jobId,
          usage,
        });
      }
    }

    return {
      ok: true,
      larkAppId: appId,
      ingested,
      duplicates,
      ignoredUnbound,
      ignoredEmpty,
      missingAssistant,
      ingestedMicroUsd,
      ingestedUsd: microToUsd(ingestedMicroUsd, 4),
      users: this.quotaStates(appId, now).users,
    };
  }
}
