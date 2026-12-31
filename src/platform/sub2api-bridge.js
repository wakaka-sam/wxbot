import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AppError } from './store.js';
import { microToUsd, usdToMicro } from './credits.js';

const nowIso = (ms = Date.now()) => new Date(ms).toISOString();
const LIVE_CACHE_TTL_MS = 5000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function formatShanghaiDateTime(ms) {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  const iso = shifted.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function formatShanghaiMonthDay(ms) {
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(5, 10);
}

function sqlStr(value) {
  if (value === null || value === undefined) return 'NULL';
  return `'${String(value).replace(/'/g, "''")}'`;
}

function sqlNum(value, decimals = 8) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return n.toFixed(decimals);
}

function sqlInt(value) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) throw new Error(`Invalid integer SQL value: ${value}`);
  return String(n);
}

function generateSub2ApiKey() {
  return `sk-${randomBytes(32).toString('hex')}`;
}

function maskKey(key) {
  if (!key || key.length < 12) return key || '';
  return `${key.slice(0, 8)}…${key.slice(-6)}`;
}

let cachedPostgresIds = null;
function getPostgresIds() {
  if (cachedPostgresIds !== null) return cachedPostgresIds;
  try {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const uid = Number(execFileSync('id', ['-u', 'postgres'], { encoding: 'utf8', timeout: 2000 }).trim());
      const gid = Number(execFileSync('id', ['-g', 'postgres'], { encoding: 'utf8', timeout: 2000 }).trim());
      if (Number.isInteger(uid) && Number.isInteger(gid)) {
        cachedPostgresIds = { uid, gid };
        return cachedPostgresIds;
      }
    }
  } catch {}
  cachedPostgresIds = false;
  return cachedPostgresIds;
}

function defaultPgRunner(sql, { dbName = 'sub2api', timeoutMs = 10000 } = {}) {
  const pgIds = getPostgresIds();
  const baseOpts = { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, input: String(sql || '') };
  const out = pgIds
    ? execFileSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-d', dbName], { ...baseOpts, uid: pgIds.uid, gid: pgIds.gid })
    : execFileSync('sudo', ['-u', 'postgres', 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-d', dbName], baseOpts);
  return String(out || '').trim();
}

function defaultRedisEvictor(keys = []) {
  const redisKeys = [...new Set(keys.filter(Boolean).map(k => `apikey:auth:${createHash('sha256').update(String(k)).digest('hex')}`))];
  if (!redisKeys.length) return;
  try {
    execFileSync('redis-cli', ['DEL', ...redisKeys], { encoding: 'utf8', timeout: 2000, stdio: 'ignore' });
  } catch {}
}

function parseIntList(raw, fallback = []) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  return String(raw)
    .split(',')
    .map(s => Number(s.trim()))
    .filter(n => Number.isInteger(n) && n > 0);
}

function parseBoolDefaultTrue(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return true;
  return !['0', 'false', 'no', 'off'].includes(String(raw).trim().toLowerCase());
}

function parseGroupConfig(env = process.env) {
  const extGuardTrip5hPercent = Math.max(0, Math.min(100, Number(env.PLATFORM_SUB2API_EXT_GUARD_5H_PCT ?? 90)));
  const extGuardTrip7dPercent = Math.max(0, Math.min(100, Number(env.PLATFORM_SUB2API_EXT_GUARD_7D_PCT ?? 90)));
  const extGuardRecover5hPercent = Math.max(0, Math.min(extGuardTrip5hPercent, Number(env.PLATFORM_SUB2API_EXT_GUARD_RECOVER_5H_PCT ?? Math.max(0, extGuardTrip5hPercent - 5))));
  const extGuardRecover7dPercent = Math.max(0, Math.min(extGuardTrip7dPercent, Number(env.PLATFORM_SUB2API_EXT_GUARD_RECOVER_7D_PCT ?? Math.max(0, extGuardTrip7dPercent - 5))));
  return {
    freeGroupId: Math.max(1, Number(env.PLATFORM_SUB2API_FREE_GROUP_ID) || 16),
    proGroupId: Math.max(1, Number(env.PLATFORM_SUB2API_PRO_GROUP_ID) || 17),
    maxGroupId: Math.max(1, Number(env.PLATFORM_SUB2API_MAX_GROUP_ID) || 18),
    trialMaxGroupId: Math.max(1, Number(env.PLATFORM_SUB2API_TRIAL_MAX_GROUP_ID) || Number(env.PLATFORM_SUB2API_MAX_GROUP_ID) || 18),
    balanceGroupId: Math.max(1, Number(env.PLATFORM_SUB2API_BALANCE_GROUP_ID) || 8),
    extProWeeklyCapUsd: Math.max(0, Number(env.PLATFORM_SUB2API_EXT_PRO_WEEKLY_USD ?? 0)),
    extMaxWeeklyCapUsd: Math.max(0, Number(env.PLATFORM_SUB2API_EXT_MAX_WEEKLY_USD ?? 0)),
    extGuardEnabled: parseBoolDefaultTrue(env.PLATFORM_SUB2API_EXT_GUARD),
    extGuardTrip5hPercent,
    extGuardTrip7dPercent,
    extGuardRecover5hPercent,
    extGuardRecover7dPercent,
    extGuardIntervalMs: Math.max(5000, Number(env.PLATFORM_SUB2API_EXT_GUARD_INTERVAL_MS ?? 15000)),
    extGuardExemptGroupIds: parseIntList(env.PLATFORM_SUB2API_EXT_GUARD_EXEMPT_GROUP_IDS, [15]),
    publicBaseUrl: String(env.PLATFORM_SUB2API_PUBLIC_URL || 'https://sub2api.wakaka007.cn').replace(/\/+$/, ''),
    dbName: String(env.PLATFORM_SUB2API_DB || 'sub2api').trim() || 'sub2api',
  };
}

export class Sub2ApiBridge {
  constructor(store, { env = process.env, pgRunner = null, redisEvictor = null } = {}) {
    this.store = store;
    this.db = store.db;
    this.env = env;
    this.pgRunner = pgRunner || defaultPgRunner;
    this.redisEvictor = redisEvictor || (pgRunner ? () => {} : defaultRedisEvictor);
    this.liveCache = new Map(); // userId -> { state, fetchedAt }
    this.batchLiveCache = null; // { map, fetchedAt }
    this.managedUsageCache = new Map(); // cacheKey -> { data, fetchedAt }
    this.extGuardTimer = null;
    this.initSchema();
  }

  evictKeys(keys = []) {
    try {
      this.redisEvictor(keys);
    } catch {}
  }

  get enabled() {
    const raw = String(this.env.PLATFORM_SUB2API_SYNC || '').trim().toLowerCase();
    return ['1', 'true', 'yes', 'on'].includes(raw);
  }

  config() {
    return parseGroupConfig(this.env);
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sub2api_links(
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        sub2api_user_id INTEGER NOT NULL UNIQUE,
        sub2api_email TEXT NOT NULL,
        sub_key TEXT NOT NULL,
        ext_sub_key TEXT NOT NULL,
        bal_key TEXT NOT NULL,
        active_tier TEXT NOT NULL DEFAULT 'free',
        active_group_id INTEGER NOT NULL,
        synced_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sub2api_sync_ledger(
        ref_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        sub2api_user_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        amount_usd REAL NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sub2api_ext_guard_paused(
        api_key_id INTEGER PRIMARY KEY,
        api_key TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        key_name TEXT NOT NULL,
        group_id INTEGER,
        reason TEXT NOT NULL,
        paused_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sub2api_ext_guard_state(
        id INTEGER PRIMARY KEY CHECK (id = 1),
        tripped INTEGER NOT NULL DEFAULT 0,
        reason TEXT,
        used_5h_pct REAL,
        reset_5h_at TEXT,
        used_7d_pct REAL,
        reset_7d_at TEXT,
        checked_at TEXT,
        tripped_at TEXT,
        recovered_at TEXT
      );
    `);
  }

  runSql(sql) {
    const cfg = this.config();
    return this.pgRunner(sql, { dbName: cfg.dbName });
  }

  queryJson(sql) {
    const raw = this.runSql(sql);
    if (!raw || raw === 'null') return null;
    try {
      return JSON.parse(raw);
    } catch {
      // psql may output multiple lines if transaction/notice present; take last JSON line
      const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith('{') || lines[i].startsWith('[')) {
          return JSON.parse(lines[i]);
        }
      }
      return null;
    }
  }

  getLink(userId) {
    if (!userId) return null;
    return this.db.prepare('SELECT * FROM sub2api_links WHERE user_id=?').get(userId) || null;
  }

  invalidateCache(userId) {
    if (userId) this.liveCache.delete(userId);
    else this.liveCache.clear();
    this.batchLiveCache = null;
    this.managedUsageCache.clear();
  }

  isExternalSubTier(tier) {
    return tier === 'pro' || tier === 'max';
  }

  groupIdForTier(tier) {
    const cfg = this.config();
    if (tier === 'max') return cfg.maxGroupId;
    if (tier === 'pro') return cfg.proGroupId;
    if (tier === 'trial_max') return cfg.trialMaxGroupId;
    return cfg.freeGroupId;
  }

  extWeeklyCapForTier(tier) {
    const cfg = this.config();
    if (tier === 'max') return cfg.extMaxWeeklyCapUsd;
    if (tier === 'pro') return cfg.extProWeeklyCapUsd;
    return 0;
  }

  tierForGroupId(groupId) {
    const cfg = this.config();
    const id = Number(groupId);
    if (id === cfg.maxGroupId) return 'max';
    if (id === cfg.proGroupId) return 'pro';
    if (id === cfg.trialMaxGroupId) return 'trial_max';
    return 'free';
  }

  summaryCounts() {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM sub2api_links').get();
    return {
      enabled: this.enabled,
      linkedUsers: Number(row?.n) || 0,
      baseUrl: `${this.config().publicBaseUrl}/v1`,
      extGuard: this.getExternalQuotaGuardStatus(),
    };
  }

  getExternalQuotaGuardStatus() {
    const cfg = this.config();
    let row = null;
    let pausedCount = 0;
    try {
      row = this.db.prepare('SELECT * FROM sub2api_ext_guard_state WHERE id = 1').get() || null;
      pausedCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM sub2api_ext_guard_paused').get()?.n) || 0;
    } catch {
      row = null;
      pausedCount = 0;
    }
    const r5 = row?.reset_5h_at ? Date.parse(row.reset_5h_at) : NaN;
    const r7 = row?.reset_7d_at ? Date.parse(row.reset_7d_at) : NaN;
    return {
      enabled: Boolean(this.enabled && cfg.extGuardEnabled),
      tripped: Boolean(row?.tripped),
      reason: row?.reason || null,
      pausedKeys: pausedCount,
      used5hPct: row?.used_5h_pct != null ? Number(row.used_5h_pct) : null,
      reset5hAt: Number.isFinite(r5) ? row.reset_5h_at : null,
      reset5hLabel: Number.isFinite(r5) ? formatShanghaiDateTime(r5) : null,
      used7dPct: row?.used_7d_pct != null ? Number(row.used_7d_pct) : null,
      reset7dAt: Number.isFinite(r7) ? row.reset_7d_at : null,
      reset7dLabel: Number.isFinite(r7) ? formatShanghaiDateTime(r7) : null,
      trip5hPct: cfg.extGuardTrip5hPercent,
      trip7dPct: cfg.extGuardTrip7dPercent,
      checkedAt: row?.checked_at || null,
      trippedAt: row?.tripped_at || null,
      recoveredAt: row?.recovered_at || null,
    };
  }

  isExternalQuotaGuardTripped() {
    try {
      const row = this.db.prepare('SELECT tripped FROM sub2api_ext_guard_state WHERE id = 1').get();
      return Boolean(row?.tripped);
    } catch {
      return false;
    }
  }

  isKeyPausedByGuard(apiKey) {
    if (!apiKey) return false;
    try {
      const row = this.db.prepare('SELECT 1 FROM sub2api_ext_guard_paused WHERE api_key = ? LIMIT 1').get(apiKey);
      return Boolean(row);
    } catch {
      return false;
    }
  }

  saveGuardStateRow({ tripped, reason, used5hPct, reset5hAt, used7dPct, reset7dAt, checkedAt, trippedAt, recoveredAt }) {
    this.db.prepare(`
      INSERT INTO sub2api_ext_guard_state(
        id, tripped, reason, used_5h_pct, reset_5h_at, used_7d_pct, reset_7d_at, checked_at, tripped_at, recovered_at
      )
      VALUES(1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        tripped = excluded.tripped,
        reason = excluded.reason,
        used_5h_pct = excluded.used_5h_pct,
        reset_5h_at = excluded.reset_5h_at,
        used_7d_pct = excluded.used_7d_pct,
        reset_7d_at = excluded.reset_7d_at,
        checked_at = excluded.checked_at,
        tripped_at = excluded.tripped_at,
        recovered_at = excluded.recovered_at
    `).run(
      tripped ? 1 : 0,
      reason || null,
      used5hPct ?? null,
      reset5hAt || null,
      used7dPct ?? null,
      reset7dAt || null,
      checkedAt || nowIso(),
      trippedAt || null,
      recoveredAt || null,
    );
  }

  reconcileExternalQuotaGuard({ now = Date.now(), logger = console } = {}) {
    const cfg = this.config();
    if (!this.enabled || !cfg.extGuardEnabled) {
      return { skipped: true, tripped: false };
    }

    const accounts = this.queryJson(`
      SELECT coalesce(json_agg(json_build_object(
        'id', a.id,
        'name', a.name,
        'used_5h', NULLIF(a.extra->>'codex_5h_used_percent', '')::numeric,
        'reset_5h', a.extra->>'codex_5h_reset_at',
        'used_7d', NULLIF(a.extra->>'codex_7d_used_percent', '')::numeric,
        'reset_7d', a.extra->>'codex_7d_reset_at'
      )), '[]'::json)
      FROM accounts a
      WHERE a.platform = 'openai'
        AND a.status = 'active'
        AND a.schedulable = true
        AND a.deleted_at IS NULL;
    `);
    if (!Array.isArray(accounts) || !accounts.length) {
      return { skipped: true, reason: 'no_openai_accounts', tripped: this.isExternalQuotaGuardTripped() };
    }

    const evaluated = accounts.map(a => {
      const r5 = a.reset_5h ? Date.parse(a.reset_5h) : NaN;
      const r7 = a.reset_7d ? Date.parse(a.reset_7d) : NaN;
      const expired5h = Number.isFinite(r5) && r5 <= now;
      const expired7d = Number.isFinite(r7) && r7 <= now;
      const used5h = expired5h ? 0 : Math.max(0, Number(a.used_5h) || 0);
      const used7d = expired7d ? 0 : Math.max(0, Number(a.used_7d) || 0);
      return {
        id: Number(a.id),
        used5h,
        reset5hMs: !expired5h && Number.isFinite(r5) ? r5 : null,
        used7d,
        reset7dMs: !expired7d && Number.isFinite(r7) ? r7 : null,
      };
    });

    const min5h = Math.min(...evaluated.map(a => a.used5h));
    const min7d = Math.min(...evaluated.map(a => a.used7d));
    const reset5hCandidates = evaluated.map(a => a.reset5hMs).filter(v => Number.isFinite(v));
    const reset7dCandidates = evaluated.map(a => a.reset7dMs).filter(v => Number.isFinite(v));
    const nextReset5hAt = reset5hCandidates.length ? new Date(Math.min(...reset5hCandidates)).toISOString() : null;
    const nextReset7dAt = reset7dCandidates.length ? new Date(Math.min(...reset7dCandidates)).toISOString() : null;

    const prev = this.db.prepare('SELECT * FROM sub2api_ext_guard_state WHERE id = 1').get() || null;
    const wasTripped = Boolean(prev?.tripped);
    const thresh5h = wasTripped ? cfg.extGuardRecover5hPercent : cfg.extGuardTrip5hPercent;
    const thresh7d = wasTripped ? cfg.extGuardRecover7dPercent : cfg.extGuardTrip7dPercent;
    const hit5h = cfg.extGuardTrip5hPercent > 0 && min5h >= thresh5h;
    const hit7d = cfg.extGuardTrip7dPercent > 0 && min7d >= thresh7d;
    const shouldTrip = hit5h || hit7d;
    const reason = hit5h && hit7d ? 'upstream_5h_and_7d_high' : hit5h ? 'upstream_5h_high' : hit7d ? 'upstream_7d_high' : null;
    const ts = nowIso(now);

    if (shouldTrip) {
      const exemptClause = cfg.extGuardExemptGroupIds.length
        ? `AND k.group_id NOT IN (${cfg.extGuardExemptGroupIds.map(sqlInt).join(',')})`
        : '';
      const pausedRows = this.queryJson(`
        WITH paused AS (
          UPDATE api_keys k
          SET status = 'inactive', updated_at = now()
          FROM users u, groups g
          WHERE k.user_id = u.id
            AND k.group_id = g.id
            AND k.deleted_at IS NULL
            AND k.status = 'active'
            AND u.deleted_at IS NULL
            AND u.role <> 'admin'
            AND g.deleted_at IS NULL
            AND g.platform = 'openai'
            AND k.name <> 'wxbot-internal-sub'
            ${exemptClause}
          RETURNING k.id, k.key, k.user_id, k.name, k.group_id
        )
        SELECT coalesce(json_agg(json_build_object(
          'id', id,
          'key', key,
          'user_id', user_id,
          'name', name,
          'group_id', group_id
        )), '[]'::json)
        FROM paused;
      `) || [];

      if (pausedRows.length) {
        const stmt = this.db.prepare(`
          INSERT INTO sub2api_ext_guard_paused(api_key_id, api_key, user_id, key_name, group_id, reason, paused_at)
          VALUES(?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(api_key_id) DO UPDATE SET
            api_key = excluded.api_key,
            user_id = excluded.user_id,
            key_name = excluded.key_name,
            group_id = excluded.group_id,
            reason = excluded.reason,
            paused_at = excluded.paused_at
        `);
        for (const row of pausedRows) {
          stmt.run(Number(row.id), String(row.key), Number(row.user_id), String(row.name || ''), row.group_id != null ? Number(row.group_id) : null, reason, ts);
        }
        this.evictKeys(pausedRows.map(r => r.key));
      }

      this.saveGuardStateRow({
        tripped: true,
        reason,
        used5hPct: min5h,
        reset5hAt: nextReset5hAt,
        used7dPct: min7d,
        reset7dAt: nextReset7dAt,
        checkedAt: ts,
        trippedAt: wasTripped && prev?.tripped_at ? prev.tripped_at : ts,
        recoveredAt: prev?.recovered_at || null,
      });

      if (!wasTripped || pausedRows.length) {
        this.invalidateCache();
        logger?.log?.(`[sub2api-ext-guard] TRIPPED (${reason}): 5h=${min5h}%, 7d=${min7d}%, paused=${pausedRows.length} key(s), reset5h=${nextReset5hAt || 'n/a'}`);
      }
      return { tripped: true, reason, used5hPct: min5h, used7dPct: min7d, newlyPaused: pausedRows.length };
    }

    // Not tripped: recover any keys previously paused by the guard
    const pausedList = this.db.prepare('SELECT * FROM sub2api_ext_guard_paused').all();
    let recoveredCount = 0;
    if (wasTripped || pausedList.length) {
      const eligibleIds = [];
      const keysToEvict = [];
      for (const rec of pausedList) {
        if (rec.key_name === 'wxbot-external-sub') {
          const link = this.db.prepare('SELECT active_tier FROM sub2api_links WHERE ext_sub_key = ? LIMIT 1').get(rec.api_key);
          if (link && !this.isExternalSubTier(link.active_tier)) {
            continue;
          }
        }
        eligibleIds.push(Number(rec.api_key_id));
        keysToEvict.push(String(rec.api_key));
      }

      if (eligibleIds.length) {
        const restored = this.queryJson(`
          WITH restored AS (
            UPDATE api_keys
            SET status = 'active', updated_at = now()
            WHERE id IN (${eligibleIds.map(sqlInt).join(',')})
              AND status = 'inactive'
              AND deleted_at IS NULL
            RETURNING id, key
          )
          SELECT coalesce(json_agg(json_build_object('id', id, 'key', key)), '[]'::json)
          FROM restored;
        `) || [];
        recoveredCount = restored.length;
        this.evictKeys([...keysToEvict, ...restored.map(r => r.key)]);
      }

      this.db.prepare('DELETE FROM sub2api_ext_guard_paused').run();
      this.saveGuardStateRow({
        tripped: false,
        reason: null,
        used5hPct: min5h,
        reset5hAt: nextReset5hAt,
        used7dPct: min7d,
        reset7dAt: nextReset7dAt,
        checkedAt: ts,
        trippedAt: prev?.tripped_at || null,
        recoveredAt: ts,
      });
      this.invalidateCache();
      logger?.log?.(`[sub2api-ext-guard] RECOVERED: 5h=${min5h}%, 7d=${min7d}%, restored=${recoveredCount} key(s)`);
      return { tripped: false, recovered: recoveredCount, used5hPct: min5h, used7dPct: min7d };
    }

    this.saveGuardStateRow({
      tripped: false,
      reason: null,
      used5hPct: min5h,
      reset5hAt: nextReset5hAt,
      used7dPct: min7d,
      reset7dAt: nextReset7dAt,
      checkedAt: ts,
      trippedAt: prev?.tripped_at || null,
      recoveredAt: prev?.recovered_at || null,
    });
    return { tripped: false, used5hPct: min5h, used7dPct: min7d };
  }

  startExternalQuotaGuard({ logger = console } = {}) {
    const cfg = this.config();
    if (!this.enabled || !cfg.extGuardEnabled) return;
    if (this.extGuardTimer) return;
    const tick = () => {
      try {
        this.reconcileExternalQuotaGuard({ logger });
      } catch (err) {
        logger?.error?.('[sub2api-ext-guard] check failed:', err?.message || err);
      }
    };
    tick();
    this.extGuardTimer = setInterval(tick, cfg.extGuardIntervalMs);
    this.extGuardTimer.unref?.();
  }

  stopExternalQuotaGuard() {
    if (this.extGuardTimer) {
      clearInterval(this.extGuardTimer);
      this.extGuardTimer = null;
    }
  }

  effectiveTierFor(wxUser, wallet = null) {
    if (wxUser?.role === 'admin' || wallet?.exempt) return 'max';
    if (!wallet?.active) return 'free';
    if (wallet.tier === 'trial_max') return 'trial_max';
    return wallet.tier === 'pro' ? 'pro' : 'max';
  }

  // Ensure a registered wxbot user has a linked sub2api user, 3 managed keys, and active subscription row.
  ensureUserLinked(wxUser, wallet = null, { forceSync = false } = {}) {
    if (!this.enabled) return null;
    if (!wxUser || wxUser.role === 'guest') return null;

    const cfg = this.config();
    const tier = this.effectiveTierFor(wxUser, wallet);
    const targetGroupId = this.groupIdForTier(tier);
    const expiresIso = wallet?.active && wallet.planExpiresAt
      ? new Date(Number(wallet.planExpiresAt)).toISOString()
      : new Date(Date.now() + 3650 * 86400000).toISOString();

    const existing = this.getLink(wxUser.id);
    if (existing && !forceSync && existing.active_tier === tier && existing.active_group_id === targetGroupId) {
      return existing;
    }

    let sub2UserId = existing?.sub2api_user_id || null;
    let sub2Email = existing?.sub2api_email || '';

    // 1. Find or create sub2api user
    if (!sub2UserId) {
      const normalizedEmail = typeof wxUser.email === 'string' && wxUser.email.trim()
        ? wxUser.email.trim().toLowerCase()
        : '';
      if (normalizedEmail) {
        const found = this.queryJson(`
          SELECT row_to_json(t) FROM (
            SELECT id, email FROM users WHERE deleted_at IS NULL AND lower(email) = ${sqlStr(normalizedEmail)} LIMIT 1
          ) t;
        `);
        if (found?.id) {
          // Avoid colliding with another wxbot user already bound to this sub2api user
          const owner = this.db.prepare('SELECT user_id FROM sub2api_links WHERE sub2api_user_id=?').get(Number(found.id));
          if (!owner || owner.user_id === wxUser.id) {
            sub2UserId = Number(found.id);
            sub2Email = String(found.email);
          }
        }
      }
      if (!sub2UserId) {
        const synthEmail = normalizedEmail || `wxbot-${wxUser.id.slice(0, 12)}@wxbot.local`;
        // Ensure uniqueness if synth email somehow collided
        const created = this.queryJson(`
          INSERT INTO users (email, password_hash, role, balance, concurrency, status, username, notes, signup_source, created_at, updated_at)
          VALUES (
            ${sqlStr(synthEmail)},
            ${sqlStr('!wxbot-managed-' + randomUUID())},
            'user',
            0,
            5,
            'active',
            ${sqlStr(String(wxUser.username || '').slice(0, 80))},
            ${sqlStr(`wxbot auto-provisioned user ${wxUser.id}`)},
            'email',
            now(),
            now()
          )
          ON CONFLICT (email) WHERE deleted_at IS NULL DO UPDATE SET updated_at = now()
          RETURNING json_build_object('id', id, 'email', email);
        `);
        if (!created?.id) throw new Error('创建 Sub2API 关联账号失败');
        sub2UserId = Number(created.id);
        sub2Email = String(created.email);
      }
    }

    // 2. Ensure 3 API keys exist in sub2api
    const subKey = existing?.sub_key || generateSub2ApiKey();
    const extSubKey = existing?.ext_sub_key || generateSub2ApiKey();
    const balKey = existing?.bal_key || generateSub2ApiKey();
    const guardTripped = this.isExternalQuotaGuardTripped();
    const extAllowed = this.isExternalSubTier(tier);
    const extStatus = !extAllowed || guardTripped ? 'inactive' : 'active';
    const balStatus = guardTripped ? 'inactive' : 'active';
    const extWeeklyCap = this.extWeeklyCapForTier(tier);

    const allWxGroups = [...new Set([cfg.freeGroupId, cfg.proGroupId, cfg.maxGroupId, cfg.trialMaxGroupId])];
    const otherWxGroups = allWxGroups.filter(gid => gid !== targetGroupId);

    this.runSql(`
      BEGIN;

      -- Grant allowed groups (active subscription group + balance group #8)
      INSERT INTO user_allowed_groups (user_id, group_id)
      VALUES (${sqlInt(sub2UserId)}, ${sqlInt(targetGroupId)}), (${sqlInt(sub2UserId)}, ${sqlInt(cfg.balanceGroupId)})
      ON CONFLICT DO NOTHING;

      -- Deactivate other wxbot tier subscriptions so only the current tier is active
      UPDATE user_subscriptions
      SET status = 'expired', updated_at = now()
      WHERE user_id = ${sqlInt(sub2UserId)}
        AND group_id IN (${otherWxGroups.map(sqlInt).join(',')})
        AND deleted_at IS NULL
        AND status = 'active';

      -- Upsert active subscription for current tier
      INSERT INTO user_subscriptions (user_id, group_id, starts_at, expires_at, status, notes, assigned_at, created_at, updated_at)
      VALUES (${sqlInt(sub2UserId)}, ${sqlInt(targetGroupId)}, now(), ${sqlStr(expiresIso)}::timestamptz, 'active', ${sqlStr(`wxbot:${tier}`)}, now(), now(), now())
      ON CONFLICT (user_id, group_id) WHERE deleted_at IS NULL
      DO UPDATE SET
        expires_at = GREATEST(user_subscriptions.expires_at, EXCLUDED.expires_at),
        status = 'active',
        notes = EXCLUDED.notes,
        updated_at = now();

      -- Ensure internal wxbot subscription key
      INSERT INTO api_keys (user_id, key, name, group_id, status, created_at, updated_at)
      SELECT ${sqlInt(sub2UserId)}, ${sqlStr(subKey)}, 'wxbot-internal-sub', ${sqlInt(targetGroupId)}, 'active', now(), now()
      WHERE NOT EXISTS (SELECT 1 FROM api_keys WHERE key = ${sqlStr(subKey)} AND deleted_at IS NULL);

      UPDATE api_keys
      SET group_id = ${sqlInt(targetGroupId)}, status = 'active', updated_at = now()
      WHERE key = ${sqlStr(subKey)} AND user_id = ${sqlInt(sub2UserId)} AND deleted_at IS NULL;

      -- Ensure external subscription key (capped weekly for Pro/Max; inactive for Free)
      INSERT INTO api_keys (user_id, key, name, group_id, status, rate_limit_7d, created_at, updated_at)
      SELECT ${sqlInt(sub2UserId)}, ${sqlStr(extSubKey)}, 'wxbot-external-sub', ${sqlInt(targetGroupId)}, ${sqlStr(extStatus)}, ${sqlNum(extWeeklyCap, 8)}, now(), now()
      WHERE NOT EXISTS (SELECT 1 FROM api_keys WHERE key = ${sqlStr(extSubKey)} AND deleted_at IS NULL);

      UPDATE api_keys
      SET group_id = ${sqlInt(targetGroupId)},
          status = ${sqlStr(extStatus)},
          rate_limit_7d = ${sqlNum(extWeeklyCap, 8)},
          updated_at = now()
      WHERE key = ${sqlStr(extSubKey)} AND user_id = ${sqlInt(sub2UserId)} AND deleted_at IS NULL;

      -- Ensure permanent balance key (codex group #8, uncapped)
      INSERT INTO api_keys (user_id, key, name, group_id, status, created_at, updated_at)
      SELECT ${sqlInt(sub2UserId)}, ${sqlStr(balKey)}, 'wxbot-balance', ${sqlInt(cfg.balanceGroupId)}, ${sqlStr(balStatus)}, now(), now()
      WHERE NOT EXISTS (SELECT 1 FROM api_keys WHERE key = ${sqlStr(balKey)} AND deleted_at IS NULL);

      UPDATE api_keys
      SET group_id = ${sqlInt(cfg.balanceGroupId)}, status = ${sqlStr(balStatus)}, updated_at = now()
      WHERE key = ${sqlStr(balKey)} AND user_id = ${sqlInt(sub2UserId)} AND deleted_at IS NULL;

      COMMIT;
    `);

    // Keep paused-key tracking aligned if user synced/upgraded/downgraded while guard is tripped
    if (!extAllowed) {
      try {
        this.db.prepare('DELETE FROM sub2api_ext_guard_paused WHERE api_key = ?').run(extSubKey);
      } catch {}
    }
    if (guardTripped) {
      try {
        const keysToTrack = !extAllowed ? [balKey] : [extSubKey, balKey];
        const rows = this.queryJson(`
          SELECT coalesce(json_agg(json_build_object('id', id, 'key', key, 'user_id', user_id, 'name', name, 'group_id', group_id)), '[]'::json)
          FROM api_keys
          WHERE key IN (${keysToTrack.map(sqlStr).join(',')}) AND deleted_at IS NULL;
        `) || [];
        const guardReason = this.getExternalQuotaGuardStatus()?.reason || 'upstream_quota_guard';
        const trackTs = nowIso();
        const stmt = this.db.prepare(`
          INSERT INTO sub2api_ext_guard_paused(api_key_id, api_key, user_id, key_name, group_id, reason, paused_at)
          VALUES(?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(api_key_id) DO UPDATE SET
            group_id = excluded.group_id,
            reason = excluded.reason,
            paused_at = excluded.paused_at
        `);
        for (const r of rows) {
          stmt.run(Number(r.id), String(r.key), Number(r.user_id), String(r.name || ''), r.group_id != null ? Number(r.group_id) : null, guardReason, trackTs);
        }
      } catch {}
    }

    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO sub2api_links(user_id, sub2api_user_id, sub2api_email, sub_key, ext_sub_key, bal_key, active_tier, active_group_id, synced_at, created_at, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET
        sub2api_user_id=excluded.sub2api_user_id,
        sub2api_email=excluded.sub2api_email,
        sub_key=excluded.sub_key,
        ext_sub_key=excluded.ext_sub_key,
        bal_key=excluded.bal_key,
        active_tier=excluded.active_tier,
        active_group_id=excluded.active_group_id,
        synced_at=excluded.synced_at,
        updated_at=excluded.updated_at
    `).run(wxUser.id, sub2UserId, sub2Email, subKey, extSubKey, balKey, tier, targetGroupId, ts, existing?.created_at || ts, ts);

    // Migrate any pre-existing unspent wxbot local top-up balance once (idempotent)
    const localTopupUsd = Number(wallet?.topupUsd) || 0;
    if (localTopupUsd > 0) {
      this.syncCreditBalance(wxUser, {
        addUsd: localTopupUsd,
        refId: `migrate-topup:${wxUser.id}`,
        note: '迁移 wxbot 存量永久加油包余额至 Sub2API',
      });
    }

    this.evictKeys([subKey, extSubKey, balKey]);
    this.invalidateCache(wxUser.id);
    return this.getLink(wxUser.id);
  }

  // Bind a wxbot user to an EXISTING sub2api account by proving ownership with one of its active sk-... keys.
  bindByExistingApiKey(wxUser, rawApiKey, wallet = null) {
    if (!this.enabled) throw new AppError(503, 'Sub2API 额度互通尚未启用');
    if (!wxUser || wxUser.role === 'guest') {
      throw new AppError(403, '游客账号请先绑定正式账号后再关联 Sub2API', 'GUEST_BIND_REQUIRED');
    }
    const key = String(rawApiKey || '').trim();
    if (!key.startsWith('sk-') || key.length < 20) {
      throw new AppError(400, '请输入有效的 Sub2API API Key（以 sk- 开头）', 'INVALID_SUB2API_KEY');
    }

    const found = this.queryJson(`
      SELECT row_to_json(t) FROM (
        SELECT u.id AS user_id, u.email, u.status AS user_status, k.status AS key_status
        FROM api_keys k
        JOIN users u ON u.id = k.user_id
        WHERE k.key = ${sqlStr(key)} AND k.deleted_at IS NULL AND u.deleted_at IS NULL
        LIMIT 1
      ) t;
    `);
    if (!found?.user_id) {
      throw new AppError(404, '未在 Sub2API 找到该 API Key，请确认复制完整且未删除', 'SUB2API_KEY_NOT_FOUND');
    }
    if (found.user_status !== 'active' || found.key_status !== 'active') {
      throw new AppError(403, '该 Sub2API 账号或 Key 当前未处于启用状态');
    }

    const targetSub2UserId = Number(found.user_id);
    const conflict = this.db.prepare('SELECT user_id FROM sub2api_links WHERE sub2api_user_id=?').get(targetSub2UserId);
    if (conflict && conflict.user_id !== wxUser.id) {
      throw new AppError(409, '该 Sub2API 账号已绑定到其他 wxbot 账号，如需迁移请联系管理员', 'SUB2API_ALREADY_BOUND');
    }

    const prev = this.getLink(wxUser.id);
    // If previously auto-created a synthetic @wxbot.local user, merge any remaining balance cleanly into the real target user
    if (prev && prev.sub2api_user_id !== targetSub2UserId) {
      const prevBal = this.queryJson(`SELECT row_to_json(t) FROM (SELECT email, balance FROM users WHERE id = ${sqlInt(prev.sub2api_user_id)} AND deleted_at IS NULL) t;`);
      const carry = Number(prevBal?.balance) || 0;
      if (prevBal?.email?.endsWith('@wxbot.local') && carry > 0) {
        this.runSql(`
          BEGIN;
          UPDATE users SET balance = 0, updated_at = now() WHERE id = ${sqlInt(prev.sub2api_user_id)};
          UPDATE users SET balance = balance + ${sqlNum(carry, 8)}, total_recharged = total_recharged + ${sqlNum(carry, 8)}, updated_at = now() WHERE id = ${sqlInt(targetSub2UserId)};
          COMMIT;
        `);
      }
      if (prevBal?.email?.endsWith('@wxbot.local')) {
        this.runSql(`
          UPDATE api_keys SET status = 'inactive', updated_at = now()
          WHERE user_id = ${sqlInt(prev.sub2api_user_id)} AND deleted_at IS NULL;
        `);
        this.evictKeys([prev.sub_key, prev.ext_sub_key, prev.bal_key]);
      }
      // Remove old managed link so ensureUserLinked provisions clean keys on the real targetSub2UserId
      this.db.prepare('DELETE FROM sub2api_links WHERE user_id=?').run(wxUser.id);
    }

    // Pre-insert link pointing to targetSub2UserId with fresh managed keys, then run ensureUserLinked(forceSync=true)
    const ts = nowIso();
    const cfg = this.config();
    const tier = this.effectiveTierFor(wxUser, wallet);
    const targetGroupId = this.groupIdForTier(tier);
    const existingAfter = this.getLink(wxUser.id);
    if (!existingAfter) {
      this.db.prepare(`
        INSERT INTO sub2api_links(user_id, sub2api_user_id, sub2api_email, sub_key, ext_sub_key, bal_key, active_tier, active_group_id, synced_at, created_at, updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        wxUser.id,
        targetSub2UserId,
        String(found.email || ''),
        generateSub2ApiKey(),
        generateSub2ApiKey(),
        generateSub2ApiKey(),
        tier,
        targetGroupId,
        ts,
        ts,
        ts
      );
    }
    this.ensureUserLinked(wxUser, wallet, { forceSync: true });
    this.store.audit(wxUser.id, 'sub2api-bound', `sub2api_user:${targetSub2UserId}`);
    return this.getLiveState(wxUser, wallet, { forceRefresh: true });
  }

  rotateManagedKey(wxUser, kind = 'ext_sub', wallet = null) {
    if (!this.enabled) throw new AppError(503, '外部 API Key 通道尚未启用');
    if (!wxUser || wxUser.role === 'guest') {
      throw new AppError(403, '游客账号请先绑定正式账号后再管理 API Key', 'GUEST_BIND_REQUIRED');
    }
    const targetKind = kind === 'balance' ? 'balance' : 'ext_sub';
    let link = this.getLink(wxUser.id);
    const expectedTier = this.effectiveTierFor(wxUser, wallet);
    if (!link || link.active_tier !== expectedTier) {
      link = this.ensureUserLinked(wxUser, wallet, { forceSync: true });
    }
    if (!link) throw new AppError(503, '暂时无法初始化 API Key，请稍后重试');
    if (targetKind === 'ext_sub' && !this.isExternalSubTier(link.active_tier)) {
      const msg = link.active_tier === 'trial_max'
        ? 'Max 体验会员仅限在 wxbot 内使用，升级正式月卡 Pro / Max 后即可解锁外部 API Key'
        : '月卡直连 API Key 仅支持 Pro / Max 订阅用户，请先升级套餐';
      throw new AppError(403, msg, 'SUBSCRIPTION_REQUIRED');
    }

    const oldKey = targetKind === 'balance' ? link.bal_key : link.ext_sub_key;
    const col = targetKind === 'balance' ? 'bal_key' : 'ext_sub_key';
    const newKey = generateSub2ApiKey();
    const ts = nowIso();

    const updated = this.queryJson(`
      UPDATE api_keys
      SET key = ${sqlStr(newKey)}, updated_at = now()
      WHERE key = ${sqlStr(oldKey)}
        AND user_id = ${sqlInt(link.sub2api_user_id)}
        AND deleted_at IS NULL
      RETURNING row_to_json(api_keys);
    `);
    if (!updated?.id) {
      // Key row missing upstream; re-provision cleanly and retry rotation once.
      link = this.ensureUserLinked(wxUser, wallet, { forceSync: true });
      const retryOld = targetKind === 'balance' ? link.bal_key : link.ext_sub_key;
      const retryUpdated = this.queryJson(`
        UPDATE api_keys
        SET key = ${sqlStr(newKey)}, updated_at = now()
        WHERE key = ${sqlStr(retryOld)}
          AND user_id = ${sqlInt(link.sub2api_user_id)}
          AND deleted_at IS NULL
        RETURNING row_to_json(api_keys);
      `);
      if (!retryUpdated?.id) throw new AppError(502, '重置 API Key 失败，请稍后重试');
    }

    this.db.prepare(`UPDATE sub2api_links SET ${col}=?, updated_at=? WHERE user_id=?`).run(newKey, ts, wxUser.id);
    try {
      this.db.prepare('UPDATE sub2api_ext_guard_paused SET api_key=? WHERE api_key=?').run(newKey, oldKey);
    } catch {}

    this.evictKeys([oldKey, newKey]);
    this.invalidateCache(wxUser.id);
    this.store.audit(wxUser.id, 'sub2api-key-rotated', `${targetKind}:${maskKey(newKey)}`);
    return this.getLiveState(wxUser, wallet, { forceRefresh: true });
  }

  syncRedeemMembership(wxUser, { tier, planExpiresAt }) {
    if (!this.enabled || !wxUser || wxUser.role === 'guest') return null;
    const resolvedTier = ['pro', 'max', 'trial_max'].includes(tier) ? tier : 'max';
    const wallet = {
      active: Boolean(planExpiresAt && Number(planExpiresAt) > Date.now()),
      tier: resolvedTier,
      planExpiresAt: Number(planExpiresAt),
    };
    return this.ensureUserLinked(wxUser, wallet, { forceSync: true });
  }

  syncCreditBalance(wxUser, { addUsd, refId, note = '', wallet = null } = {}) {
    if (!this.enabled || !wxUser || wxUser.role === 'guest') return { synced: false };
    const amount = Math.round((Number(addUsd) || 0) * 10000) / 10000;
    if (amount <= 0) return { synced: false };
    const ref = String(refId || `credit:${randomUUID()}`);

    const dup = this.db.prepare('SELECT ref_id FROM sub2api_sync_ledger WHERE ref_id=?').get(ref);
    if (dup) return { synced: false, duplicate: true };

    const link = this.ensureUserLinked(wxUser, wallet);
    if (!link) return { synced: false };

    this.runSql(`
      UPDATE users
      SET balance = balance + ${sqlNum(amount, 8)},
          total_recharged = total_recharged + ${sqlNum(amount, 8)},
          updated_at = now()
      WHERE id = ${sqlInt(link.sub2api_user_id)} AND deleted_at IS NULL;
    `);
    this.db.prepare(
      'INSERT OR IGNORE INTO sub2api_sync_ledger(ref_id, user_id, sub2api_user_id, kind, amount_usd, note, created_at) VALUES(?,?,?,?,?,?,?)'
    ).run(ref, wxUser.id, link.sub2api_user_id, 'credit_balance', amount, String(note || ''), nowIso());

    this.evictKeys([link.sub_key, link.ext_sub_key, link.bal_key]);
    this.invalidateCache(wxUser.id);
    return { synced: true, amountUsd: amount, sub2apiUserId: link.sub2api_user_id };
  }

  // Record external usage (e.g. from botmux / Feishu) directly into Sub2API's unified ledger:
  // consumes active subscription period quota first, then overflows into users.balance atomically and idempotently.
  syncExternalUsage(wxUser, { costUsd, refId, note = '', wallet = null } = {}) {
    if (!this.enabled || !wxUser || wxUser.role === 'guest' || wxUser.role === 'admin') {
      return { synced: false };
    }
    const amount = Math.round((Number(costUsd) || 0) * 1e6) / 1e6;
    if (amount <= 0) return { synced: false };
    const ref = String(refId || `ext-usage:${randomUUID()}`);

    const dup = this.db.prepare('SELECT ref_id FROM sub2api_sync_ledger WHERE ref_id=?').get(ref);
    if (dup) return { synced: false, duplicate: true };

    const link = this.ensureUserLinked(wxUser, wallet);
    if (!link) return { synced: false };

    const isDaily = link.active_tier === 'free';
    const res = this.queryJson(`
      WITH day_bound AS (
        SELECT (date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai') AS day_start
      ),
      sub_state AS (
        SELECT
          s.id AS sub_id,
          s.user_id,
          CASE WHEN s.daily_window_start IS NULL OR s.daily_window_start < (SELECT day_start FROM day_bound)
               THEN 0::numeric ELSE s.daily_usage_usd END AS cur_daily,
          CASE WHEN s.weekly_window_start IS NULL OR s.weekly_window_start + interval '7 days' <= now()
               THEN 0::numeric ELSE s.weekly_usage_usd END AS cur_weekly,
          CASE WHEN s.weekly_window_start IS NULL OR s.weekly_window_start + interval '7 days' <= now()
               THEN now() ELSE s.weekly_window_start END AS next_weekly_start,
          COALESCE(g.daily_limit_usd, 0)::numeric AS daily_limit,
          COALESCE(g.weekly_limit_usd, 0)::numeric AS weekly_limit,
          u.balance::numeric AS cur_balance
        FROM user_subscriptions s
        JOIN groups g ON g.id = s.group_id
        JOIN users u ON u.id = s.user_id
        WHERE s.user_id = ${sqlInt(link.sub2api_user_id)}
          AND s.group_id = ${sqlInt(link.active_group_id)}
          AND s.deleted_at IS NULL
        LIMIT 1
        FOR UPDATE OF s, u
      ),
      calc AS (
        SELECT
          sub_id,
          user_id,
          cur_daily,
          cur_weekly,
          next_weekly_start,
          cur_balance,
          LEAST(${sqlNum(amount, 8)}::numeric,
                GREATEST(0::numeric, ${isDaily ? '(daily_limit - cur_daily)' : '(weekly_limit - cur_weekly)'})) AS sub_charge,
          GREATEST(0::numeric,
                   ${sqlNum(amount, 8)}::numeric - LEAST(${sqlNum(amount, 8)}::numeric,
                     GREATEST(0::numeric, ${isDaily ? '(daily_limit - cur_daily)' : '(weekly_limit - cur_weekly)'}))) AS overflow_amt
        FROM sub_state
      ),
      upd_sub AS (
        UPDATE user_subscriptions s
        SET daily_usage_usd = c.cur_daily + c.sub_charge,
            weekly_usage_usd = c.cur_weekly + c.sub_charge,
            daily_window_start = (SELECT day_start FROM day_bound),
            weekly_window_start = c.next_weekly_start,
            updated_at = now()
        FROM calc c
        WHERE s.id = c.sub_id
        RETURNING s.daily_usage_usd, s.weekly_usage_usd
      ),
      upd_usr AS (
        UPDATE users u
        SET balance = GREATEST(0::numeric, u.balance - LEAST(GREATEST(0::numeric, u.balance), c.overflow_amt)),
            updated_at = now()
        FROM calc c
        WHERE u.id = c.user_id AND c.overflow_amt > 0
        RETURNING u.balance
      )
      SELECT json_build_object(
        'sub_charge', c.sub_charge,
        'bal_charge', LEAST(GREATEST(0::numeric, c.cur_balance), c.overflow_amt),
        'balance_after', COALESCE((SELECT balance FROM upd_usr), c.cur_balance),
        'daily_usage_usd', (SELECT daily_usage_usd FROM upd_sub),
        'weekly_usage_usd', (SELECT weekly_usage_usd FROM upd_sub)
      )
      FROM calc c;
    `);

    const subChargeUsd = Math.round((Number(res?.sub_charge) || 0) * 1e6) / 1e6;
    const balChargeUsd = Math.round((Number(res?.bal_charge) || 0) * 1e6) / 1e6;
    const detailNote = `${String(note || '').trim()} (sub:$${subChargeUsd} bal:$${balChargeUsd})`.trim();
    this.db.prepare(
      'INSERT OR IGNORE INTO sub2api_sync_ledger(ref_id, user_id, sub2api_user_id, kind, amount_usd, note, created_at) VALUES(?,?,?,?,?,?,?)'
    ).run(ref, wxUser.id, link.sub2api_user_id, 'external_usage', amount, detailNote, nowIso());

    this.evictKeys([link.sub_key, link.ext_sub_key, link.bal_key]);
    this.invalidateCache(wxUser.id);
    return {
      synced: true,
      sub2apiUserId: link.sub2api_user_id,
      amountUsd: amount,
      subChargeUsd,
      balChargeUsd,
      balanceAfterUsd: Math.round((Number(res?.balance_after) || 0) * 10000) / 10000,
    };
  }

  getLiveState(wxUser, wallet = null, { forceRefresh = false } = {}) {
    const cfg = this.config();
    if (!this.enabled || !wxUser || wxUser.role === 'guest') {
      return {
        enabled: this.enabled,
        linked: false,
        baseUrl: `${cfg.publicBaseUrl}/v1`,
        portalUrl: cfg.publicBaseUrl,
      };
    }

    const link = this.getLink(wxUser.id);
    if (!link) {
      return {
        enabled: true,
        linked: false,
        baseUrl: `${cfg.publicBaseUrl}/v1`,
        portalUrl: cfg.publicBaseUrl,
        extCaps: { proWeeklyUsd: cfg.extProWeeklyCapUsd, maxWeeklyUsd: cfg.extMaxWeeklyCapUsd },
      };
    }

    const cached = this.liveCache.get(wxUser.id);
    if (!forceRefresh && cached && (Date.now() - cached.fetchedAt) < LIVE_CACHE_TTL_MS) {
      return cached.state;
    }

    let row = null;
    try {
      row = this.queryJson(`
        SELECT json_build_object(
          'email', u.email,
          'balance', u.balance,
          'status', u.status,
          'sub', (
            SELECT json_build_object(
              'group_id', s.group_id,
              'status', s.status,
              'expires_at', s.expires_at,
              'daily_usage_usd', CASE WHEN s.daily_window_start IS NOT NULL AND s.daily_window_start < (date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai') THEN 0 ELSE s.daily_usage_usd END,
              'weekly_usage_usd', CASE WHEN s.weekly_window_start IS NOT NULL AND s.weekly_window_start + interval '7 days' <= now() THEN 0 ELSE s.weekly_usage_usd END,
              'weekly_window_start', s.weekly_window_start,
              'daily_limit_usd', g.daily_limit_usd,
              'weekly_limit_usd', g.weekly_limit_usd
            )
            FROM user_subscriptions s
            JOIN groups g ON g.id = s.group_id
            WHERE s.user_id = u.id AND s.group_id = ${sqlInt(link.active_group_id)} AND s.deleted_at IS NULL
            LIMIT 1
          ),
          'ext_key', (
            SELECT json_build_object(
              'status', k.status,
              'rate_limit_7d', k.rate_limit_7d,
              'usage_7d', k.usage_7d,
              'group_id', k.group_id
            )
            FROM api_keys k
            WHERE k.key = ${sqlStr(link.ext_sub_key)} AND k.deleted_at IS NULL
            LIMIT 1
          )
        )
        FROM users u
        WHERE u.id = ${sqlInt(link.sub2api_user_id)} AND u.deleted_at IS NULL
        LIMIT 1;
      `);
    } catch {
      row = null;
    }

    const balanceUsd = Math.max(0, Math.round((Number(row?.balance) || 0) * 10000) / 10000);
    const sub = row?.sub || null;
    const isDaily = link.active_tier === 'free';
    const subUsedUsd = Math.max(0, Number(isDaily ? sub?.daily_usage_usd : sub?.weekly_usage_usd) || 0);
    const subLimitUsd = Math.max(0, Number(isDaily ? sub?.daily_limit_usd : sub?.weekly_limit_usd) || 0);
    const parsedWeeklyStart = !isDaily && sub?.weekly_window_start ? Date.parse(sub.weekly_window_start) : NaN;
    const weeklyWindowActive = Number.isFinite(parsedWeeklyStart) && (parsedWeeklyStart + SEVEN_DAYS_MS) > Date.now();
    const weeklyResetAt = weeklyWindowActive ? parsedWeeklyStart + SEVEN_DAYS_MS : null;
    const weeklyResetLabel = weeklyResetAt ? formatShanghaiDateTime(weeklyResetAt) : null;
    const weeklyRangeLabel = weeklyWindowActive
      ? `${formatShanghaiMonthDay(parsedWeeklyStart)} ~ ${formatShanghaiMonthDay(weeklyResetAt)}`
      : null;
    const extKeyInfo = row?.ext_key || null;
    const extGuard = this.getExternalQuotaGuardStatus();
    const extAllowed = this.isExternalSubTier(link.active_tier);
    const extSubKeyPausedByGuard = Boolean(extAllowed && extGuard.tripped && this.isKeyPausedByGuard(link.ext_sub_key));
    const extActive = Boolean(extAllowed && (extKeyInfo?.status === 'active' || extSubKeyPausedByGuard));

    const state = {
      enabled: true,
      linked: true,
      reachable: Boolean(row),
      sub2apiUserId: link.sub2api_user_id,
      sub2apiEmail: row?.email || link.sub2api_email,
      isSyntheticEmail: String(row?.email || link.sub2api_email || '').endsWith('@wxbot.local'),
      baseUrl: `${cfg.publicBaseUrl}/v1`,
      portalUrl: cfg.publicBaseUrl,
      activeTier: link.active_tier,
      isTrial: link.active_tier === 'trial_max',
      activeGroupId: link.active_group_id,
      balanceUsd,
      balanceMicroUsd: usdToMicro(balanceUsd),
      subscription: {
        period: isDaily ? 'daily' : 'weekly',
        usedUsd: Math.round(subUsedUsd * 10000) / 10000,
        usedMicroUsd: usdToMicro(subUsedUsd),
        limitUsd: Math.round(subLimitUsd * 100) / 100,
        expiresAt: sub?.expires_at || null,
        status: sub?.status || 'active',
        windowStart: weeklyWindowActive ? new Date(parsedWeeklyStart).toISOString() : null,
        resetAt: weeklyResetAt,
        resetLabel: weeklyResetLabel,
        rangeLabel: weeklyRangeLabel,
      },
      balKey: link.bal_key,
      balKeyMasked: maskKey(link.bal_key),
      extSubKey: extActive ? link.ext_sub_key : null,
      extSubKeyMasked: extActive ? maskKey(link.ext_sub_key) : null,
      extSubKeyActive: extActive,
      extSubKeyPausedByGuard,
      extSubKeyLimit7dUsd: extKeyInfo?.rate_limit_7d != null ? Number(extKeyInfo.rate_limit_7d) : this.extWeeklyCapForTier(link.active_tier),
      extSubKeyUsed7dUsd: Math.round((Number(extKeyInfo?.usage_7d) || 0) * 10000) / 10000,
      extCaps: { proWeeklyUsd: cfg.extProWeeklyCapUsd, maxWeeklyUsd: cfg.extMaxWeeklyCapUsd },
      extGuard,
    };

    this.liveCache.set(wxUser.id, { state, fetchedAt: Date.now() });
    return state;
  }

  // Batch-read live subscription usage and balance for all linked wxbot users in ONE Postgres query.
  // Used by adminUsers() and dashboard so ops/admin views share the exact same SSOT as quotaForUser().
  getBatchLiveState({ now = Date.now(), forceRefresh = false } = {}) {
    const empty = new Map();
    if (!this.enabled) return empty;
    if (!forceRefresh && this.batchLiveCache && (Date.now() - this.batchLiveCache.fetchedAt) < LIVE_CACHE_TTL_MS) {
      return this.batchLiveCache.map;
    }
    const links = this.db.prepare('SELECT user_id, sub2api_user_id, sub2api_email, active_tier, active_group_id FROM sub2api_links').all();
    if (!links.length) {
      this.batchLiveCache = { map: empty, fetchedAt: Date.now() };
      return empty;
    }
    const bySubId = new Map();
    for (const l of links) bySubId.set(Number(l.sub2api_user_id), l);
    const idList = [...bySubId.keys()].map(id => sqlInt(id)).join(',');

    let rows = null;
    try {
      rows = this.queryJson(`
        SELECT coalesce(json_agg(t), '[]'::json) FROM (
          SELECT
            u.id AS sub2api_user_id,
            u.email,
            u.balance,
            u.status,
            (
              SELECT coalesce(json_agg(json_build_object(
                'group_id', s.group_id,
                'status', s.status,
                'expires_at', s.expires_at,
                'daily_usage_usd', CASE WHEN s.daily_window_start IS NOT NULL AND s.daily_window_start < (date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai') THEN 0 ELSE s.daily_usage_usd END,
                'weekly_usage_usd', CASE WHEN s.weekly_window_start IS NOT NULL AND s.weekly_window_start + interval '7 days' <= now() THEN 0 ELSE s.weekly_usage_usd END,
                'weekly_window_start', s.weekly_window_start,
                'daily_limit_usd', g.daily_limit_usd,
                'weekly_limit_usd', g.weekly_limit_usd
              )), '[]'::json)
              FROM user_subscriptions s
              JOIN groups g ON g.id = s.group_id
              WHERE s.user_id = u.id AND s.deleted_at IS NULL
            ) AS subs
          FROM users u
          WHERE u.id IN (${idList}) AND u.deleted_at IS NULL
        ) t;
      `);
    } catch {
      rows = null;
    }
    if (!Array.isArray(rows)) return empty;

    const map = new Map();
    for (const row of rows) {
      const link = bySubId.get(Number(row.sub2api_user_id));
      if (!link) continue;
      const balanceUsd = Math.max(0, Math.round((Number(row.balance) || 0) * 10000) / 10000);
      const subs = Array.isArray(row.subs) ? row.subs : (row.sub ? [row.sub] : []);
      const sub = subs.find(s => Number(s.group_id) === Number(link.active_group_id))
        || subs.find(s => s.status === 'active')
        || subs[0]
        || null;
      const isDaily = link.active_tier === 'free';
      const subUsedUsd = Math.max(0, Number(isDaily ? sub?.daily_usage_usd : sub?.weekly_usage_usd) || 0);
      const subLimitUsd = Math.max(0, Number(isDaily ? sub?.daily_limit_usd : sub?.weekly_limit_usd) || 0);
      const parsedWeeklyStart = !isDaily && sub?.weekly_window_start ? Date.parse(sub.weekly_window_start) : NaN;
      const weeklyWindowActive = Number.isFinite(parsedWeeklyStart) && (parsedWeeklyStart + SEVEN_DAYS_MS) > now;
      const weeklyResetAt = weeklyWindowActive ? parsedWeeklyStart + SEVEN_DAYS_MS : null;
      const weeklyResetLabel = weeklyResetAt ? formatShanghaiDateTime(weeklyResetAt) : null;
      const weeklyRangeLabel = weeklyWindowActive
        ? `${formatShanghaiMonthDay(parsedWeeklyStart)} ~ ${formatShanghaiMonthDay(weeklyResetAt)}`
        : null;
      map.set(link.user_id, {
        enabled: true,
        linked: true,
        reachable: true,
        sub2apiUserId: link.sub2api_user_id,
        sub2apiEmail: row.email || link.sub2api_email,
        activeTier: link.active_tier,
        activeGroupId: link.active_group_id,
        balanceUsd,
        balanceMicroUsd: usdToMicro(balanceUsd),
        subscription: {
          period: isDaily ? 'daily' : 'weekly',
          usedUsd: Math.round(subUsedUsd * 10000) / 10000,
          usedMicroUsd: usdToMicro(subUsedUsd),
          limitUsd: Math.round(subLimitUsd * 100) / 100,
          expiresAt: sub?.expires_at || null,
          status: sub?.status || 'active',
          windowStart: weeklyWindowActive ? new Date(parsedWeeklyStart).toISOString() : null,
          resetAt: weeklyResetAt,
          resetLabel: weeklyResetLabel,
          rangeLabel: weeklyRangeLabel,
        },
      });
    }
    this.batchLiveCache = { map, fetchedAt: Date.now() };
    return map;
  }

  // Read Sub2API usage_logs strictly for wxbot-managed keys (wxbot-internal-sub, wxbot-external-sub, wxbot-balance).
  // Excludes unrelated pre-existing personal keys on bound Sub2API accounts.
  getManagedUsageRows({ sinceIso = null, userId = null, forceRefresh = false } = {}) {
    const empty = { reachable: false, rows: [], linkedAtByUser: new Map(), linkedAtByAssistant: new Map() };
    if (!this.enabled) return empty;
    const cacheKey = `${userId || '*'}|${sinceIso || ''}`;
    const cached = this.managedUsageCache.get(cacheKey);
    if (!forceRefresh && cached && (Date.now() - cached.fetchedAt) < LIVE_CACHE_TTL_MS) {
      return cached.data;
    }

    const links = userId
      ? this.db.prepare('SELECT user_id, sub2api_user_id, sub_key, ext_sub_key, bal_key, created_at FROM sub2api_links WHERE user_id=?').all(userId)
      : this.db.prepare('SELECT user_id, sub2api_user_id, sub_key, ext_sub_key, bal_key, created_at FROM sub2api_links').all();
    if (!links.length) {
      const data = { reachable: true, rows: [], linkedAtByUser: new Map(), linkedAtByAssistant: new Map() };
      this.managedUsageCache.set(cacheKey, { data, fetchedAt: Date.now() });
      return data;
    }

    const assistantByUser = new Map();
    for (const a of this.db.prepare('SELECT id, user_id FROM assistants ORDER BY created_at ASC').all()) {
      if (!assistantByUser.has(a.user_id)) assistantByUser.set(a.user_id, a.id);
    }

    const keyMeta = new Map();
    const linkedAtByUser = new Map();
    const linkedAtByAssistant = new Map();
    const keyLiterals = [];
    for (const l of links) {
      const aid = assistantByUser.get(l.user_id) || null;
      linkedAtByUser.set(l.user_id, l.created_at);
      if (aid) linkedAtByAssistant.set(aid, l.created_at);
      for (const [k, channel] of [[l.sub_key, 'internal'], [l.ext_sub_key, 'external'], [l.bal_key, 'balance']]) {
        if (!k) continue;
        keyMeta.set(k, { userId: l.user_id, assistantId: aid, channel });
        keyLiterals.push(sqlStr(k));
      }
    }
    if (!keyLiterals.length) {
      const data = { reachable: true, rows: [], linkedAtByUser, linkedAtByAssistant };
      this.managedUsageCache.set(cacheKey, { data, fetchedAt: Date.now() });
      return data;
    }

    const sinceClause = sinceIso ? `AND ul.created_at >= ${sqlStr(sinceIso)}::timestamptz` : '';
    let rawRows = null;
    try {
      rawRows = this.queryJson(`
        SELECT coalesce(json_agg(t), '[]'::json) FROM (
          SELECT
            k.key AS api_key,
            ul.model,
            ul.input_tokens,
            ul.cache_read_tokens,
            ul.cache_creation_tokens,
            ul.output_tokens,
            ul.actual_cost,
            to_char(ul.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
          FROM usage_logs ul
          JOIN api_keys k ON k.id = ul.api_key_id
          WHERE k.key IN (${keyLiterals.join(',')})
            ${sinceClause}
        ) t;
      `);
    } catch {
      rawRows = null;
    }
    if (!Array.isArray(rawRows)) return empty;

    const rows = [];
    for (const r of rawRows) {
      const meta = keyMeta.get(r.api_key);
      if (!meta) continue;
      const inp = Math.max(0, Number(r.input_tokens) || 0);
      const cr = Math.max(0, Number(r.cache_read_tokens) || 0);
      const cw = Math.max(0, Number(r.cache_creation_tokens) || 0);
      const outp = Math.max(0, Number(r.output_tokens) || 0);
      const costMicro = Math.max(0, Math.round((Number(r.actual_cost) || 0) * 1_000_000));
      rows.push({
        user_id: meta.userId,
        assistant_id: meta.assistantId,
        harness: 'sub2api',
        channel: meta.channel,
        model: String(r.model || 'unknown'),
        input_tokens: inp,
        cached_read_tokens: cr,
        cached_write_tokens: cw,
        output_tokens: outp,
        thought_tokens: 0,
        total_tokens: inp + cr + cw + outp,
        cost_micro_usd: costMicro,
        created_at: String(r.created_at || ''),
      });
    }
    const data = { reachable: true, rows, linkedAtByUser, linkedAtByAssistant };
    this.managedUsageCache.set(cacheKey, { data, fetchedAt: Date.now() });
    return data;
  }

  // Decide which Sub2API key CodexHarness should use for this user's next turn.
  resolveCodexApiKey(wxUser, wallet = null, quota = null) {
    if (!this.enabled || !wxUser || wxUser.role === 'guest' || wxUser.role === 'admin') {
      return null;
    }
    let link = this.getLink(wxUser.id);
    if (!link) {
      try {
        link = this.ensureUserLinked(wxUser, wallet);
      } catch {
        return null;
      }
    }
    if (!link) return null;

    // Keep tier group in sync if membership changed or expired
    const desiredTier = this.effectiveTierFor(wxUser, wallet);
    if (link.active_tier !== desiredTier) {
      try {
        link = this.ensureUserLinked(wxUser, wallet, { forceSync: true }) || link;
      } catch {}
    }

    const live = this.getLiveState(wxUser, wallet);
    const periodExhausted = Boolean(
      (quota && Number(quota.periodRemainingMicroUsd) <= 0)
      || (live.subscription?.limitUsd > 0 && live.subscription.usedUsd >= live.subscription.limitUsd)
    );
    if (periodExhausted && live.balanceUsd > 0) {
      return {
        key: link.bal_key,
        mode: 'balance',
        groupId: this.config().balanceGroupId,
        keyHash: createHash('sha256').update(link.bal_key).digest('hex').slice(0, 16),
      };
    }
    return {
      key: link.sub_key,
      mode: 'subscription',
      groupId: link.active_group_id,
      keyHash: createHash('sha256').update(link.sub_key).digest('hex').slice(0, 16),
    };
  }
}
