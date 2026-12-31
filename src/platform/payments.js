import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import QRCode from 'qrcode';
import { AppError } from './store.js';
import { AlipayClient, loadAlipayConfigFromEnv, formatFenToYuan } from './alipay.js';
import {
  DEFAULT_FREE_DAILY_USD,
  DEFAULT_MAX_WEEKLY_USD,
  DEFAULT_PRO_WEEKLY_USD,
  MICRO_USD_PER_USD,
  PLAN_TIER_LABELS,
  formatUsd,
  microToUsd,
  resolveQuotaPolicy,
  usdToMicro,
} from './credits.js';

export const DEFAULT_FREE_TRIAL_DAYS = 0;
export const DEFAULT_WECHAT_TRIAL_DAYS = 3;
export const DEFAULT_ORDER_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_PENDING_ORDERS = 3;
export const DEFAULT_BILLING_TOKEN_TTL_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_RECHARGE_PLANS = Object.freeze([
  {
    id: 'pro_month',
    kind: 'membership',
    tier: 'pro',
    name: '标准月卡 Pro（30 天）',
    priceFen: 2900,
    priceYuan: '29.00',
    durationDays: 30,
    weeklyUsd: DEFAULT_PRO_WEEKLY_USD,
    topupUsd: 0,
    topupMicroUsd: 0,
    credits: 30,
    badge: '推荐',
    note: '¥29 / 月 · 每周 $20.00 额度（首次使用起 7 天重置）· 解锁 Luna / Terra / Sol',
  },
  {
    id: 'max_month',
    kind: 'membership',
    tier: 'max',
    name: '旗舰月卡 Max（30 天）',
    priceFen: 6000,
    priceYuan: '60.00',
    durationDays: 30,
    weeklyUsd: DEFAULT_MAX_WEEKLY_USD,
    topupUsd: 0,
    topupMicroUsd: 0,
    credits: 30,
    badge: '旗舰',
    note: '¥60 / 月 · 每周 $50.00 额度（首次使用起 7 天重置）· 全模型含旗舰 Astra',
  },
  {
    id: 'pack_15',
    kind: 'topup',
    tier: null,
    name: '永久加油包（$15）',
    priceFen: 1500,
    priceYuan: '15.00',
    durationDays: 0,
    weeklyUsd: 0,
    topupUsd: 15,
    topupMicroUsd: 15 * MICRO_USD_PER_USD,
    credits: 15,
    badge: '永不过期',
    note: '¥15 / 份 · +$15.00 永久额度 · 周期额度用尽后自动顺延抵扣（模型权限跟随当前套餐）',
  },
]);

const REDEEM_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const nowIso = () => new Date().toISOString();

export function formatShanghaiExpiry(ms) {
  if (!ms || !Number.isFinite(Number(ms))) return '未开通';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(Number(ms)));
}

export function generateRedeemCode() {
  const bytes = randomBytes(12);
  let raw = '';
  for (let i = 0; i < 12; i += 1) {
    raw += REDEEM_ALPHABET[bytes[i] % REDEEM_ALPHABET.length];
  }
  return `WX-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

export function extractRedeemCode(input) {
  const text = String(input || '').toUpperCase();
  const hyphenated = text.match(/WX[-_\s]?([2-9A-HJ-NP-Z]{4})[-_\s]?([2-9A-HJ-NP-Z]{4})[-_\s]?([2-9A-HJ-NP-Z]{4})/);
  if (!hyphenated) return null;
  return `WX-${hyphenated[1]}-${hyphenated[2]}-${hyphenated[3]}`;
}

export function hashRedeemCode(code) {
  return createHash('sha256').update(String(code || '').trim().toUpperCase()).digest('hex');
}

export function previewRedeemCode(code) {
  return `${code.slice(0, 7)}…${code.slice(-4)}`;
}

export function formatXianyuDeliveryLine(code, { planName, kind, durationDays, topupUsd }) {
  if (kind === 'topup') {
    return `您的永久加油包兑换码：${code}（${planName} · +${formatUsd(topupUsd)} 永不过期），请回到助手发送 /redeem ${code}，或在充值页粘贴兑换即可秒到账。`;
  }
  return `您的月卡兑换码：${code}（${planName} · ${Number(durationDays || 30)} 天），请回到助手发送 /redeem ${code}，或在充值页粘贴兑换即可立即生效。`;
}

function readTokenInput(inlineValue, filePath) {
  const inline = typeof inlineValue === 'string' ? inlineValue.trim() : '';
  if (inline) return inline;
  const path = typeof filePath === 'string' ? filePath.trim() : '';
  if (!path) return '';
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

function safeUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function generateOrderId(now = Date.now()) {
  const d = new Date(now + 8 * 3600 * 1000);
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  const rand = randomBytes(5).toString('hex').toUpperCase();
  return `WX${stamp}${rand}`;
}

export function loadRechargePlans(raw = process.env.PLATFORM_PAYMENT_PLANS) {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return DEFAULT_RECHARGE_PLANS;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.length) return DEFAULT_RECHARGE_PLANS;
    const plans = [];
    for (const item of parsed) {
      const id = String(item?.id || '').trim();
      const name = String(item?.name || '').trim();
      const priceFen = Number(item?.priceFen);
      const kind = item?.kind === 'topup' || Number(item?.topupUsd) > 0 ? 'topup' : 'membership';
      const tier = kind === 'membership' ? (item?.tier === 'pro' ? 'pro' : 'max') : null;
      const durationDays = kind === 'membership' ? Number(item?.durationDays ?? item?.days ?? item?.credits ?? 30) : 0;
      const topupUsd = kind === 'topup' ? Number(item?.topupUsd ?? item?.usd ?? 0) : 0;
      if (!id || !name || !Number.isInteger(priceFen) || priceFen <= 0) continue;
      if (kind === 'membership' && (!Number.isInteger(durationDays) || durationDays <= 0)) continue;
      if (kind === 'topup' && (!Number.isFinite(topupUsd) || topupUsd <= 0)) continue;
      plans.push({
        id,
        kind,
        tier,
        name,
        priceFen,
        priceYuan: formatFenToYuan(priceFen),
        durationDays,
        weeklyUsd: Number(item?.weeklyUsd) || (tier === 'pro' ? DEFAULT_PRO_WEEKLY_USD : tier === 'max' ? DEFAULT_MAX_WEEKLY_USD : 0),
        topupUsd,
        topupMicroUsd: usdToMicro(topupUsd),
        credits: kind === 'topup' ? Math.round(topupUsd) : durationDays,
        badge: item.badge ? String(item.badge).trim() : '',
        note: item.note ? String(item.note).trim() : '',
      });
    }
    return plans.length ? Object.freeze(plans) : DEFAULT_RECHARGE_PLANS;
  } catch {
    return DEFAULT_RECHARGE_PLANS;
  }
}

function normalizePlanAlias(planId) {
  const id = String(planId || '').trim();
  if (id === 'month_1') return 'max_month';
  return id;
}

export class Payments {
  constructor(store, { alipay, publicUrl, plans, wechatTrialDays, onOrderCompleted, onRedeemCompleted, env = process.env } = {}) {
    this.store = store;
    this.db = store.db;
    this.publicUrl = String(publicUrl || '').replace(/\/+$/, '');
    this.env = env;
    this.wechatTrialDaysOption = Number.isInteger(wechatTrialDays) && wechatTrialDays >= 0 ? wechatTrialDays : null;
    this.alipay = alipay || new AlipayClient(loadAlipayConfigFromEnv(env, { publicUrl: this.publicUrl }));
    this.plans = plans || loadRechargePlans(env.PLATFORM_PAYMENT_PLANS);
    this.onOrderCompleted = onOrderCompleted || null;
    this.onRedeemCompleted = onRedeemCompleted || null;
    this.orderTtlMs = Math.max(60_000, Number(env.PLATFORM_PAYMENT_ORDER_TTL_MS) || DEFAULT_ORDER_TTL_MS);
    this.maxPendingOrders = Math.max(1, Math.min(20, Number(env.PLATFORM_PAYMENT_MAX_PENDING) || DEFAULT_MAX_PENDING_ORDERS));
    this.reconciling = false;
    this.lastReconcileAt = 0;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wallets(
        user_id TEXT PRIMARY KEY REFERENCES users(id),
        balance INTEGER NOT NULL DEFAULT 0,
        total_recharged INTEGER NOT NULL DEFAULT 0,
        total_spent INTEGER NOT NULL DEFAULT 0,
        grant_received INTEGER NOT NULL DEFAULT 0,
        plan_expires_at INTEGER,
        plan_tier TEXT NOT NULL DEFAULT 'free',
        total_days_added INTEGER NOT NULL DEFAULT 0,
        topup_micro_usd INTEGER NOT NULL DEFAULT 0,
        total_topup_micro_usd INTEGER NOT NULL DEFAULT 0,
        total_topup_spent_micro_usd INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS credit_ledger(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id),
        delta INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        kind TEXT NOT NULL,
        ref_id TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        meta TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE(kind, ref_id)
      );
      CREATE INDEX IF NOT EXISTS credit_ledger_user ON credit_ledger(user_id, seq DESC);
      CREATE TABLE IF NOT EXISTS payment_orders(
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        assistant_id TEXT REFERENCES assistants(id),
        provider TEXT NOT NULL DEFAULT 'alipay',
        plan_id TEXT NOT NULL,
        plan_kind TEXT NOT NULL DEFAULT 'membership',
        plan_tier TEXT,
        plan_name TEXT NOT NULL,
        amount_fen INTEGER NOT NULL,
        credits INTEGER NOT NULL,
        duration_days INTEGER NOT NULL DEFAULT 30,
        topup_micro_usd INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        pay_mode TEXT,
        qr_code TEXT,
        pay_url TEXT,
        deep_link TEXT,
        provider_trade_no TEXT,
        notify_verified INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL,
        paid_at TEXT,
        completed_at TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS payment_orders_user ON payment_orders(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS payment_orders_status ON payment_orders(status, expires_at);
      CREATE TABLE IF NOT EXISTS billing_access_tokens(
        hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        assistant_id TEXT NOT NULL REFERENCES assistants(id),
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS billing_access_tokens_user ON billing_access_tokens(user_id, created_at);
      CREATE TABLE IF NOT EXISTS redeem_codes(
        id TEXT PRIMARY KEY,
        hash TEXT UNIQUE NOT NULL,
        code_preview TEXT NOT NULL,
        plan_id TEXT,
        plan_kind TEXT NOT NULL DEFAULT 'membership',
        plan_tier TEXT,
        plan_name TEXT NOT NULL,
        credits INTEGER NOT NULL,
        duration_days INTEGER NOT NULL DEFAULT 30,
        topup_micro_usd INTEGER NOT NULL DEFAULT 0,
        batch_id TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'xianyu',
        external_order_id TEXT,
        note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        created_by TEXT,
        used_by TEXT REFERENCES users(id),
        used_at TEXT,
        expires_at INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS redeem_codes_batch ON redeem_codes(batch_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS redeem_codes_status ON redeem_codes(status, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS redeem_codes_external_order ON redeem_codes(channel, external_order_id) WHERE external_order_id IS NOT NULL AND external_order_id != '';
      CREATE TABLE IF NOT EXISTS wechat_trial_grants(
        wechat_user_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        assistant_id TEXT,
        days INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT 'wechat_bind',
        granted_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS wechat_trial_grants_user ON wechat_trial_grants(user_id);
    `);

    // Backwards-compatible migrations for existing databases
    for (const [table, cols] of Object.entries({
      wallets: {
        plan_expires_at: 'INTEGER',
        plan_tier: "TEXT NOT NULL DEFAULT 'free'",
        total_days_added: 'INTEGER NOT NULL DEFAULT 0',
        topup_micro_usd: 'INTEGER NOT NULL DEFAULT 0',
        total_topup_micro_usd: 'INTEGER NOT NULL DEFAULT 0',
        total_topup_spent_micro_usd: 'INTEGER NOT NULL DEFAULT 0',
      },
      payment_orders: {
        duration_days: 'INTEGER NOT NULL DEFAULT 30',
        plan_kind: "TEXT NOT NULL DEFAULT 'membership'",
        plan_tier: 'TEXT',
        topup_micro_usd: 'INTEGER NOT NULL DEFAULT 0',
      },
      redeem_codes: {
        duration_days: 'INTEGER NOT NULL DEFAULT 30',
        plan_kind: "TEXT NOT NULL DEFAULT 'membership'",
        plan_tier: 'TEXT',
        topup_micro_usd: 'INTEGER NOT NULL DEFAULT 0',
      },
    })) {
      const existing = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
      for (const [col, def] of Object.entries(cols)) {
        if (!existing.has(col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      }
    }

    // Smoothly migrate existing active legacy monthly-pass members to Flagship Max
    this.db.prepare(
      "UPDATE wallets SET plan_tier='max' WHERE plan_expires_at IS NOT NULL AND plan_expires_at > ? AND (plan_tier IS NULL OR plan_tier='' OR plan_tier='free')"
    ).run(Date.now());
  }

  quotaPolicy() {
    return resolveQuotaPolicy(this.store, this.env);
  }

  plansWithPolicy() {
    const pol = this.quotaPolicy();
    return this.plans.map(p => {
      if (p.kind === 'membership' && p.tier === 'pro') {
        return {
          ...p,
          weeklyUsd: pol.proWeeklyUsd,
          note: `¥${p.priceYuan.replace(/\.00$/, '')} / ${p.durationDays} 天 · 每周 ${formatUsd(pol.proWeeklyUsd)} 额度（首次使用起 7 天重置）· 解锁 Luna / Terra / Sol`,
        };
      }
      if (p.kind === 'membership' && p.tier === 'max') {
        return {
          ...p,
          weeklyUsd: pol.maxWeeklyUsd,
          note: `¥${p.priceYuan.replace(/\.00$/, '')} / ${p.durationDays} 天 · 每周 ${formatUsd(pol.maxWeeklyUsd)} 额度（首次使用起 7 天重置）· 全模型含旗舰 Astra`,
        };
      }
      return p;
    });
  }

  billingMode() {
    const stored = this.store.get('billing:mode');
    if (stored === 'enforced' || stored === 'beta_free') return stored;
    const envMode = String(this.env.PLATFORM_BILLING_MODE || 'beta_free').trim().toLowerCase();
    return envMode === 'enforced' ? 'enforced' : 'beta_free';
  }

  isEnforced() {
    return this.billingMode() === 'enforced';
  }

  freeTrialDays() {
    const stored = this.store.get('billing:free-trial-days');
    if (Number.isInteger(stored) && stored >= 0) return stored;
    const raw = this.env.PLATFORM_FREE_TRIAL_DAYS;
    if (raw !== undefined && String(raw).trim() !== '') {
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 0) return n;
    }
    return DEFAULT_FREE_TRIAL_DAYS;
  }

  wechatTrialDays() {
    const stored = this.store.get('billing:wechat-trial-days');
    if (Number.isInteger(stored) && stored >= 0) return stored;
    if (this.wechatTrialDaysOption !== null) return this.wechatTrialDaysOption;
    const raw = this.env.PLATFORM_WECHAT_TRIAL_DAYS;
    if (raw !== undefined && String(raw).trim() !== '') {
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 0) return n;
    }
    return DEFAULT_WECHAT_TRIAL_DAYS;
  }

  wechatTrialConfig() {
    const pol = this.quotaPolicy();
    return {
      naturalDays: this.wechatTrialDays(),
      capUsd: pol.trialMaxWeeklyUsd,
    };
  }

  isExempt(user) {
    if (!user) return false;
    if (user.role === 'admin') return true;
    return this.store.get(`billing:exempt:${user.id}`) === true;
  }

  ensureWallet(userId) {
    const fast = this.db.prepare('SELECT * FROM wallets WHERE user_id=?').get(userId);
    if (fast) return fast;
    return this.store.tx(() => {
      const existing = this.db.prepare('SELECT * FROM wallets WHERE user_id=?').get(userId);
      if (existing) return existing;
      const trialDays = this.freeTrialDays();
      const ts = nowIso();
      const expiresAt = trialDays > 0 ? Date.now() + trialDays * DAY_MS : null;
      const tier = trialDays > 0 ? 'pro' : 'free';
      this.db.prepare(
        'INSERT INTO wallets(user_id,balance,total_recharged,total_spent,grant_received,plan_expires_at,plan_tier,total_days_added,topup_micro_usd,total_topup_micro_usd,total_topup_spent_micro_usd,updated_at) VALUES(?,0,0,0,0,?,?,?,0,0,0,?)'
      ).run(userId, expiresAt, tier, trialDays, ts);
      if (trialDays > 0) {
        this.db.prepare(
          'INSERT OR IGNORE INTO credit_ledger(id,user_id,delta,balance_after,kind,ref_id,note,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
        ).run(randomUUID(), userId, trialDays, trialDays, 'grant', `trial:${userId}`, `新用户赠送 ${trialDays} 天标准月卡 Pro 体验`, JSON.stringify({ expiresAt, tier }), ts);
      }
      return this.db.prepare('SELECT * FROM wallets WHERE user_id=?').get(userId);
    });
  }

  activeTierOf(wallet, now = Date.now()) {
    const expiresAt = Number(wallet?.plan_expires_at) || 0;
    if (!expiresAt || expiresAt <= now) return 'free';
    if (wallet.plan_tier === 'trial_max') return 'trial_max';
    return wallet.plan_tier === 'pro' ? 'pro' : 'max';
  }

  applyMembershipInTx(userId, days, { tier = 'max', kind, refId, note, meta = {}, now = Date.now() }) {
    const wallet = this.ensureWallet(userId);
    const targetTier = ['pro', 'trial_max', 'max'].includes(tier) ? tier : 'max';
    const currentExp = Number(wallet.plan_expires_at) || 0;
    const currentActive = currentExp > now;
    const currentTier = this.activeTierOf(wallet, now);

    let nextTier = targetTier;
    let nextExp;
    let effectiveDaysAdded = days;
    let conversionNote = '';

    if (days < 0) {
      const base = Math.max(now, currentExp);
      nextExp = base + days * DAY_MS;
      if (nextExp <= now) {
        nextExp = null;
        nextTier = 'free';
      } else {
        nextTier = currentTier === 'free' ? targetTier : currentTier;
      }
    } else if (targetTier === 'trial_max') {
      if (currentActive && (currentTier === 'pro' || currentTier === 'max')) {
        // Active paid member: extend existing paid membership without downgrading to trial_max
        nextExp = currentExp + days * DAY_MS;
        nextTier = currentTier;
        conversionNote = `（当前为${PLAN_TIER_LABELS[currentTier]}，已直接顺延 ${days} 天）`;
      } else {
        const base = currentActive && currentTier === 'trial_max' ? currentExp : now;
        nextExp = base + days * DAY_MS;
        nextTier = 'trial_max';
      }
    } else if (currentActive && currentTier === 'trial_max') {
      // Upgrading from free trial_max to paid Pro/Max: replace trial directly, never convert free trial days into paid days
      nextExp = now + days * DAY_MS;
      nextTier = targetTier;
      conversionNote = '（已从 Max 体验会员升级为正式月卡，并解锁外部 API Key）';
    } else if (!currentActive || currentTier === targetTier) {
      const base = Math.max(now, currentExp);
      nextExp = base + days * DAY_MS;
      nextTier = targetTier;
    } else if (currentTier === 'pro' && targetTier === 'max') {
      // Upgrade Pro -> Max: remaining Pro days convert at 2:1 (rounded up) + new Max days
      const remainingProDays = Math.ceil((currentExp - now) / DAY_MS);
      const convertedMaxDays = Math.ceil(remainingProDays / 2);
      nextExp = now + (convertedMaxDays + days) * DAY_MS;
      nextTier = 'max';
      effectiveDaysAdded = days;
      conversionNote = `（原剩余 ${remainingProDays} 天标准月卡按 2:1 折算为 ${convertedMaxDays} 天旗舰并合并）`;
    } else {
      // Active Max user redeems Pro: convert Pro days at 2:1 (rounded up) to extend Max without downgrading
      const convertedMaxDays = Math.ceil(days / 2);
      nextExp = currentExp + convertedMaxDays * DAY_MS;
      nextTier = 'max';
      effectiveDaysAdded = convertedMaxDays;
      conversionNote = `（当前为旗舰月卡，${days} 天标准月卡已按 2:1 折算顺延 ${convertedMaxDays} 天旗舰）`;
    }

    const nextTotalDays = Math.max(0, (Number(wallet.total_days_added) || 0) + (effectiveDaysAdded > 0 ? effectiveDaysAdded : 0));
    const remainingDays = nextExp && nextExp > now ? Math.ceil((nextExp - now) / DAY_MS) : 0;
    const ts = nowIso();
    this.db.prepare(
      'UPDATE wallets SET plan_expires_at=?,plan_tier=?,total_days_added=?,updated_at=? WHERE user_id=?'
    ).run(nextExp, nextTier, nextTotalDays, ts, userId);

    const finalNote = `${note}${conversionNote}`;
    this.db.prepare(
      'INSERT OR IGNORE INTO credit_ledger(id,user_id,delta,balance_after,kind,ref_id,note,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
    ).run(
      randomUUID(),
      userId,
      effectiveDaysAdded,
      remainingDays,
      kind,
      refId,
      finalNote,
      JSON.stringify({ ...meta, expiresAt: nextExp, days: effectiveDaysAdded, tier: nextTier, conversionNote }),
      ts
    );

    return {
      planTier: nextTier,
      planExpiresAt: nextExp,
      remainingDays,
      totalDaysAdded: nextTotalDays,
      effectiveDaysAdded,
      conversionNote,
    };
  }

  // Legacy alias
  extendMembershipInTx(userId, days, opts = {}) {
    return this.applyMembershipInTx(userId, days, { tier: opts.tier || 'max', ...opts });
  }

  hasReceivedWechatTrial(userId, wechatUserId = null) {
    if (wechatUserId) {
      const byWx = this.db.prepare('SELECT wechat_user_id FROM wechat_trial_grants WHERE wechat_user_id=?').get(wechatUserId);
      if (byWx) return true;
    }
    if (userId) {
      const byUser = this.db.prepare('SELECT wechat_user_id FROM wechat_trial_grants WHERE user_id=? LIMIT 1').get(userId);
      if (byUser) return true;
    }
    return false;
  }

  grantWechatBindTrial(userId, { wechatUserId, assistantId = null, days = null, emailConfigured = false, now = Date.now() } = {}) {
    const grantDays = days != null ? Math.max(0, Math.floor(Number(days) || 0)) : this.wechatTrialDays();
    if (!grantDays) return { granted: false, reason: 'disabled' };
    if (!userId || !wechatUserId) return { granted: false, reason: 'missing_identity' };
    const user = this.store.user(userId);
    if (!user || user.role === 'guest' || user.role === 'admin' || this.isExempt(user)) {
      return { granted: false, reason: 'ineligible_role' };
    }
    if (emailConfigured && !user.email) {
      return { granted: false, reason: 'email_required' };
    }
    const capUsd = this.quotaPolicy().trialMaxWeeklyUsd;
    return this.store.tx(() => {
      const dupWx = this.db.prepare('SELECT wechat_user_id FROM wechat_trial_grants WHERE wechat_user_id=?').get(wechatUserId);
      if (dupWx) return { granted: false, reason: 'duplicate_wechat' };
      const dupUser = this.db.prepare('SELECT wechat_user_id FROM wechat_trial_grants WHERE user_id=? LIMIT 1').get(userId);
      if (dupUser) return { granted: false, reason: 'already_granted_user' };

      const wallet = this.ensureWallet(userId);
      const currentTier = this.activeTierOf(wallet, now);
      if (currentTier === 'pro' || currentTier === 'max') {
        return { granted: false, reason: 'already_paid_member' };
      }

      const ts = nowIso();
      this.db.prepare(
        'INSERT INTO wechat_trial_grants(wechat_user_id,user_id,assistant_id,days,source,granted_at) VALUES(?,?,?,?,?,?)'
      ).run(wechatUserId, userId, assistantId || null, grantDays, 'wechat_bind', ts);

      const applied = this.applyMembershipInTx(userId, grantDays, {
        tier: 'trial_max',
        kind: 'wechat_bind_trial',
        refId: `wechat-trial:${wechatUserId}`,
        note: `首次绑定微信新人礼：赠送 ${grantDays} 天 Max 体验会员（仅限 wxbot 站内，额度封顶 ${formatUsd(capUsd)}）`,
        meta: { wechatUserId, assistantId, capUsd, externalApiKeyAllowed: false },
        now,
      });

      this.store.audit(userId, 'wechat-bind-trial', `${wechatUserId}:+${grantDays}d:trial_max`);
      return {
        granted: true,
        userId,
        wechatUserId,
        assistantId,
        days: grantDays,
        tier: applied.planTier,
        capUsd,
        planExpiresAt: applied.planExpiresAt,
        planExpiresLabel: applied.planExpiresAt ? formatShanghaiExpiry(applied.planExpiresAt) : null,
        remainingDays: applied.remainingDays,
      };
    });
  }

  applyTopupInTx(userId, microUsd, { kind = 'topup_pack', refId, note, meta = {} }) {
    const amount = Math.round(Number(microUsd) || 0);
    if (!amount) throw new AppError(400, '加油包金额无效');
    const wallet = this.ensureWallet(userId);
    const cur = Math.max(0, Number(wallet.topup_micro_usd) || 0);
    const next = Math.max(0, cur + amount);
    const nextTotal = Math.max(0, (Number(wallet.total_topup_micro_usd) || 0) + (amount > 0 ? amount : 0));
    const ts = nowIso();
    this.db.prepare(
      'UPDATE wallets SET topup_micro_usd=?,total_topup_micro_usd=?,updated_at=? WHERE user_id=?'
    ).run(next, nextTotal, ts, userId);
    this.db.prepare(
      'INSERT OR IGNORE INTO credit_ledger(id,user_id,delta,balance_after,kind,ref_id,note,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
    ).run(
      randomUUID(),
      userId,
      amount,
      next,
      kind,
      refId,
      note,
      JSON.stringify({ ...meta, unit: 'micro_usd', usd: microToUsd(amount, 4), balanceUsd: microToUsd(next, 4) }),
      ts
    );
    return {
      topupMicroUsd: next,
      topupUsd: microToUsd(next, 4),
      addedMicroUsd: amount,
      addedUsd: microToUsd(amount, 4),
    };
  }

  deductTopupOverflow(userId, { usageSeq, overflowMicroUsd, model = '', harness = '', jobId = null } = {}) {
    const overflow = Math.max(0, Math.round(Number(overflowMicroUsd) || 0));
    if (!userId || !overflow || !usageSeq) return { deducted: false, amountMicroUsd: 0 };
    const refId = `usage:${usageSeq}`;
    return this.store.tx(() => {
      const exists = this.db.prepare('SELECT id FROM credit_ledger WHERE kind=? AND ref_id=?').get('topup_spend', refId);
      if (exists) return { deducted: false, amountMicroUsd: 0, duplicate: true };
      const wallet = this.ensureWallet(userId);
      const cur = Math.max(0, Number(wallet.topup_micro_usd) || 0);
      if (cur <= 0) return { deducted: false, amountMicroUsd: 0, reason: 'empty_topup' };
      const take = Math.min(cur, overflow);
      const next = cur - take;
      const nextSpent = (Number(wallet.total_topup_spent_micro_usd) || 0) + take;
      const ts = nowIso();
      this.db.prepare(
        'UPDATE wallets SET topup_micro_usd=?,total_topup_spent_micro_usd=?,updated_at=? WHERE user_id=?'
      ).run(next, nextSpent, ts, userId);
      this.db.prepare(
        'INSERT INTO credit_ledger(id,user_id,delta,balance_after,kind,ref_id,note,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
      ).run(
        randomUUID(),
        userId,
        -take,
        next,
        'topup_spend',
        refId,
        `加油包抵扣：${model || '模型对话'}（-${formatUsd(microToUsd(take, 4), { smallPrecision: true })}）`,
        JSON.stringify({ unit: 'micro_usd', model, harness, jobId, usd: microToUsd(take, 4) }),
        ts
      );
      return { deducted: true, amountMicroUsd: take, balanceMicroUsd: next };
    });
  }

  deductUsage() {
    return { deducted: false, amount: 0, reason: 'tiered_quota' };
  }

  checkAccess(user, now = Date.now()) {
    const billingMode = this.billingMode();
    const enforced = billingMode === 'enforced';
    if (!user) return { allowed: true, billingMode, enforced, exempt: false, active: true, tier: 'max', remainingDays: 0, planExpiresAt: null, topupMicroUsd: 0 };
    const exempt = this.isExempt(user);
    const wallet = this.ensureWallet(user.id);
    const expiresAt = Number(wallet.plan_expires_at) || null;
    const active = Boolean(expiresAt && expiresAt > now);
    const tier = exempt ? 'max' : (active ? this.activeTierOf(wallet, now) : 'free');
    const remainingDays = active ? Math.ceil((expiresAt - now) / DAY_MS) : 0;
    const topupMicroUsd = Math.max(0, Number(wallet.topup_micro_usd) || 0);
    const allowed = !enforced || exempt || active || topupMicroUsd > 0;
    return { allowed, billingMode, enforced, exempt, active, tier, remainingDays, planExpiresAt: expiresAt, topupMicroUsd };
  }

  formatWalletSummary(user, wallet, now, { billingMode, enforced, alipayConfigured, alipaySandbox }) {
    const exempt = this.isExempt(user);
    const planExpiresAt = Number(wallet.plan_expires_at) || null;
    const active = Boolean(planExpiresAt && planExpiresAt > now);
    const expired = Boolean(planExpiresAt && planExpiresAt <= now);
    const tier = exempt ? 'max' : (active ? this.activeTierOf(wallet, now) : 'free');
    const remainingDays = active ? Math.ceil((planExpiresAt - now) / DAY_MS) : 0;
    const topupMicroUsd = Math.max(0, Number(wallet.topup_micro_usd) || 0);
    const blocked = Boolean(enforced && !exempt && !active && topupMicroUsd <= 0);
    const expiringSoon = Boolean(active && remainingDays <= 3);
    return {
      planType: 'tiered_usd',
      billingMode,
      enforced,
      exempt,
      active,
      expired,
      blocked,
      expiringSoon,
      tier,
      tierLabel: exempt ? '白名单 / 管理员' : PLAN_TIER_LABELS[tier],
      isTrial: tier === 'trial_max',
      canUseExternalSubKey: Boolean(exempt || tier === 'pro' || tier === 'max'),
      planExpiresAt,
      planExpiresLabel: planExpiresAt ? formatShanghaiExpiry(planExpiresAt) : null,
      remainingDays,
      totalDaysAdded: Number(wallet.total_days_added) || 0,
      topupMicroUsd,
      topupUsd: microToUsd(topupMicroUsd, 4),
      totalTopupUsd: microToUsd(Number(wallet.total_topup_micro_usd) || 0, 2),
      totalTopupSpentUsd: microToUsd(Number(wallet.total_topup_spent_micro_usd) || 0, 2),
      // Backwards-compatible fields
      balance: remainingDays,
      totalRecharged: Number(wallet.total_days_added) || 0,
      alipayConfigured,
      alipaySandbox,
    };
  }

  walletSummary(userId, now = Date.now()) {
    const user = this.store.user(userId);
    const wallet = this.ensureWallet(userId);
    const billingMode = this.billingMode();
    return this.formatWalletSummary(user, wallet, now, {
      billingMode,
      enforced: billingMode === 'enforced',
      alipayConfigured: this.alipay.configured,
      alipaySandbox: this.alipay.publicConfig().sandbox,
    });
  }

  walletSummariesByUser(users, now = Date.now()) {
    const billingMode = this.billingMode();
    const ctx = {
      billingMode,
      enforced: billingMode === 'enforced',
      alipayConfigured: this.alipay.configured,
      alipaySandbox: this.alipay.publicConfig().sandbox,
    };
    const rows = new Map(this.db.prepare('SELECT * FROM wallets').all().map(w => [w.user_id, w]));
    const out = new Map();
    for (const u of users) {
      const wallet = rows.get(u.id) || this.ensureWallet(u.id);
      out.set(u.id, this.formatWalletSummary(u, wallet, now, ctx));
    }
    return out;
  }

  issueBillingToken(userId, assistantId, ttlMs = DEFAULT_BILLING_TOKEN_TTL_MS) {
    const token = randomBytes(24).toString('base64url');
    const hash = createHash('sha256').update(token).digest('hex');
    const expiresAt = Date.now() + ttlMs;
    const ts = nowIso();
    this.store.tx(() => {
      this.db.prepare('DELETE FROM billing_access_tokens WHERE expires_at<?').run(Date.now());
      this.db.prepare(
        'INSERT INTO billing_access_tokens(hash,user_id,assistant_id,expires_at,created_at) VALUES(?,?,?,?,?)'
      ).run(hash, userId, assistantId, expiresAt, ts);
    });
    return { token, expiresAt };
  }

  inspectBillingToken(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
    const hash = createHash('sha256').update(token).digest('hex');
    const row = this.db.prepare(`
      SELECT t.user_id, t.assistant_id, t.expires_at, u.username, u.role
      FROM billing_access_tokens t
      JOIN users u ON u.id = t.user_id
      WHERE t.hash=? AND t.expires_at>?
    `).get(hash, Date.now());
    if (!row) return null;
    return {
      userId: row.user_id,
      assistantId: row.assistant_id,
      username: row.username,
      role: row.role,
      expiresAt: row.expires_at,
    };
  }

  billingUrl(assistantId) {
    if (!this.publicUrl) return null;
    const a = this.store.assistant(assistantId);
    if (!a) return null;
    const { token } = this.issueBillingToken(a.user_id, a.id);
    return `${this.publicUrl}/billing?billing_token=${encodeURIComponent(token)}`;
  }

  async formatOrder(row, { includeQrDataUrl = true } = {}) {
    if (!row) return null;
    let qrDataUrl = null;
    if (includeQrDataUrl && row.qr_code && row.status === 'PENDING') {
      try {
        qrDataUrl = await QRCode.toDataURL(row.qr_code, { width: 280, margin: 2 });
      } catch {
        qrDataUrl = null;
      }
    }
    const planKind = row.plan_kind === 'topup' ? 'topup' : 'membership';
    const durationDays = planKind === 'topup' ? 0 : (Number(row.duration_days) || Number(row.credits) || 30);
    const topupMicroUsd = Number(row.topup_micro_usd) || 0;
    return {
      id: row.id,
      userId: row.user_id,
      assistantId: row.assistant_id,
      provider: row.provider,
      planId: row.plan_id,
      planKind,
      planTier: row.plan_tier || (planKind === 'membership' ? 'max' : null),
      planName: row.plan_name,
      amountFen: row.amount_fen,
      amountYuan: formatFenToYuan(row.amount_fen),
      durationDays,
      topupUsd: microToUsd(topupMicroUsd, 2),
      credits: planKind === 'topup' ? Math.round(microToUsd(topupMicroUsd, 0)) : durationDays,
      status: row.status,
      payMode: row.pay_mode,
      qrCode: row.status === 'PENDING' ? row.qr_code : null,
      qrDataUrl,
      payUrl: row.status === 'PENDING' ? row.pay_url : null,
      deepLink: row.status === 'PENDING' ? row.deep_link : null,
      providerTradeNo: row.provider_trade_no || null,
      expiresAt: row.expires_at,
      paidAt: row.paid_at || null,
      completedAt: row.completed_at || null,
      error: row.error || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listUserOrders(userId, { limit = 20 } = {}) {
    const n = Math.max(1, Math.min(100, Number(limit) || 20));
    return this.db.prepare('SELECT * FROM payment_orders WHERE user_id=? ORDER BY created_at DESC LIMIT ?').all(userId, n);
  }

  listUserLedger(userId, { limit = 30 } = {}) {
    const n = Math.max(1, Math.min(100, Number(limit) || 30));
    return this.db.prepare(
      'SELECT id,delta,balance_after,kind,ref_id,note,meta,created_at FROM credit_ledger WHERE user_id=? ORDER BY seq DESC LIMIT ?'
    ).all(userId, n).map(r => {
      let meta = {};
      try { meta = JSON.parse(r.meta || '{}'); } catch {}
      return {
        id: r.id,
        delta: r.delta,
        balanceAfter: r.balance_after,
        kind: r.kind,
        refId: r.ref_id,
        note: r.note,
        meta,
        createdAt: r.created_at,
      };
    });
  }

  xianyuConfig() {
    const stored = this.store.get('billing:xianyu');
    let envPlanLinks = {};
    if (this.env.PLATFORM_XIANYU_PLAN_LINKS) {
      try {
        const parsed = JSON.parse(this.env.PLATFORM_XIANYU_PLAN_LINKS);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) envPlanLinks = parsed;
      } catch {}
    }
    const base = {
      enabled: ['1', 'true', 'yes', 'on'].includes(String(this.env.PLATFORM_XIANYU_ENABLED || '').trim().toLowerCase()),
      storeUrl: safeUrl(this.env.PLATFORM_XIANYU_STORE_URL || ''),
      copyText: String(this.env.PLATFORM_XIANYU_COPY_TEXT || '').trim(),
      hint: String(this.env.PLATFORM_XIANYU_HINT || '').trim(),
      planLinks: envPlanLinks,
    };
    const merged = stored && typeof stored === 'object'
      ? {
          enabled: stored.enabled !== undefined ? Boolean(stored.enabled) : base.enabled,
          storeUrl: stored.storeUrl !== undefined ? safeUrl(stored.storeUrl) : base.storeUrl,
          copyText: stored.copyText !== undefined ? String(stored.copyText || '').trim() : base.copyText,
          hint: stored.hint !== undefined ? String(stored.hint || '').trim() : base.hint,
          planLinks: stored.planLinks && typeof stored.planLinks === 'object' ? stored.planLinks : base.planLinks,
        }
      : base;
    const cleanPlanLinks = {};
    for (const [planId, entry] of Object.entries(merged.planLinks || {})) {
      if (!entry || typeof entry !== 'object') continue;
      const url = safeUrl(entry.url || '');
      const copyText = String(entry.copyText || '').trim().slice(0, 400);
      if (url || copyText) cleanPlanLinks[planId] = { url, copyText };
    }
    const hasAnyGuide = Boolean(merged.storeUrl || merged.copyText || Object.keys(cleanPlanLinks).length);
    const pol = this.quotaPolicy();
    return {
      enabled: merged.enabled || hasAnyGuide,
      storeUrl: merged.storeUrl,
      copyText: merged.copyText.slice(0, 400),
      hint: merged.hint.slice(0, 500) || `在闲鱼拍下对应套餐（标准月卡 ¥29/每周 ${formatUsd(pol.proWeeklyUsd)} · 旗舰月卡 ¥60/每周 ${formatUsd(pol.maxWeeklyUsd)} · 永久加油包 ¥15/$15），自动发货后粘贴兑换码或在微信发送 /redeem 兑换码即可秒到账。`,
      planLinks: cleanPlanLinks,
    };
  }

  adminUpdateXianyuConfig(adminUser, patch = {}) {
    const current = this.xianyuConfig();
    const nextPlanLinks = { ...(current.planLinks || {}) };
    if (patch.planLinks && typeof patch.planLinks === 'object' && !Array.isArray(patch.planLinks)) {
      for (const [planId, entry] of Object.entries(patch.planLinks)) {
        if (!entry || (!entry.url && !entry.copyText)) {
          delete nextPlanLinks[planId];
          continue;
        }
        const rawUrl = String(entry.url || '').trim();
        const url = rawUrl ? safeUrl(rawUrl) : '';
        if (rawUrl && !url) throw new AppError(400, `套餐 ${planId} 的闲鱼链接格式无效（须为 http/https）`);
        nextPlanLinks[planId] = { url, copyText: String(entry.copyText || '').trim().slice(0, 400) };
      }
    }
    const rawStoreUrl = patch.storeUrl !== undefined ? String(patch.storeUrl || '').trim() : current.storeUrl;
    const storeUrl = rawStoreUrl ? safeUrl(rawStoreUrl) : '';
    if (rawStoreUrl && !storeUrl) throw new AppError(400, '闲鱼店铺/商品链接须为有效的 http/https 地址');
    const next = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
      storeUrl,
      copyText: patch.copyText !== undefined ? String(patch.copyText || '').trim().slice(0, 400) : current.copyText,
      hint: patch.hint !== undefined ? String(patch.hint || '').trim().slice(0, 500) : current.hint,
      planLinks: nextPlanLinks,
    };
    this.store.set('billing:xianyu', next);
    this.store.audit(adminUser.id, 'billing-xianyu-config', next.enabled ? 'enabled' : 'disabled');
    return this.xianyuConfig();
  }

  fulfillToken() {
    return readTokenInput(this.env.PLATFORM_FULFILL_TOKEN, this.env.PLATFORM_FULFILL_TOKEN_FILE);
  }

  verifyFulfillToken(candidate) {
    const expected = this.fulfillToken();
    const actual = String(candidate || '').trim();
    if (!expected || !actual) return false;
    const a = createHash('sha256').update(expected).digest();
    const b = createHash('sha256').update(actual).digest();
    return a.length === b.length && timingSafeEqual(a, b);
  }

  findPlan(rawPlanId) {
    const id = normalizePlanAlias(rawPlanId);
    return this.plans.find(p => p.id === id) || null;
  }

  resolveRedeemTarget({ planId, kind, tier, durationDays, days, topupUsd, credits, planName } = {}) {
    if (planId) {
      const plan = this.findPlan(planId);
      if (!plan) throw new AppError(400, `未找到套餐 ${planId}`, 'INVALID_PLAN');
      return {
        planId: plan.id,
        kind: plan.kind,
        tier: plan.tier,
        planName: plan.name,
        durationDays: plan.durationDays,
        topupUsd: plan.topupUsd || 0,
        topupMicroUsd: plan.topupMicroUsd || 0,
      };
    }
    if (kind === 'topup' || (topupUsd != null && Number(topupUsd) > 0)) {
      const usd = Number(topupUsd);
      if (!Number.isFinite(usd) || usd <= 0 || usd > 10000) {
        throw new AppError(400, '加油包金额须为 0.01–10000 美元');
      }
      return {
        planId: null,
        kind: 'topup',
        tier: null,
        planName: String(planName || '').trim().slice(0, 60) || `永久加油包（${formatUsd(usd)}）`,
        durationDays: 0,
        topupUsd: Math.round(usd * 100) / 100,
        topupMicroUsd: usdToMicro(usd),
      };
    }
    const n = Number(durationDays ?? days ?? credits);
    if (!Number.isInteger(n) || n < 1 || n > 3650) {
      throw new AppError(400, '请指定有效的 planId、加油包金额或天数（1–3650 整数）');
    }
    const resolvedTier = tier === 'pro' ? 'pro' : 'max';
    return {
      planId: null,
      kind: 'membership',
      tier: resolvedTier,
      planName: String(planName || '').trim().slice(0, 60) || `自定义 ${n} 天${resolvedTier === 'pro' ? '标准月卡 Pro' : '旗舰月卡 Max'}`,
      durationDays: n,
      topupUsd: 0,
      topupMicroUsd: 0,
    };
  }

  adminGenerateRedeemBatch(adminUser, { planId, kind, tier, durationDays, days, topupUsd, credits, planName, count, quantity, channel = 'xianyu', note = '', expiresInDays = null } = {}) {
    const qty = Number(count ?? quantity ?? 20);
    if (!Number.isInteger(qty) || qty < 1 || qty > 500) {
      throw new AppError(400, '单次生成数量须为 1–500 的整数');
    }
    const target = this.resolveRedeemTarget({ planId, kind, tier, durationDays, days, topupUsd, credits, planName });
    const cleanChannel = String(channel || 'xianyu').trim().toLowerCase().slice(0, 32) || 'xianyu';
    const cleanNote = String(note || '').trim().slice(0, 200);
    let expiresAt = null;
    if (expiresInDays !== null && expiresInDays !== undefined && String(expiresInDays).trim() !== '') {
      const d = Number(expiresInDays);
      if (!Number.isFinite(d) || d < 1 || d > 3650) throw new AppError(400, '卡密有效期须为 1–3650 天');
      expiresAt = Date.now() + Math.round(d * DAY_MS);
    }
    const batchId = `B${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}${randomBytes(2).toString('hex').toUpperCase()}`;
    const ts = nowIso();
    const codes = [];

    this.store.tx(() => {
      const stmt = this.db.prepare(`
        INSERT INTO redeem_codes(id,hash,code_preview,plan_id,plan_kind,plan_tier,plan_name,credits,duration_days,topup_micro_usd,batch_id,channel,external_order_id,note,status,created_by,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,'ACTIVE',?,?,?,?)
      `);
      const legacyCredits = target.kind === 'topup' ? Math.round(target.topupUsd) : target.durationDays;
      for (let i = 0; i < qty; i += 1) {
        const code = generateRedeemCode();
        stmt.run(
          randomUUID(),
          hashRedeemCode(code),
          previewRedeemCode(code),
          target.planId,
          target.kind,
          target.tier,
          target.planName,
          legacyCredits,
          target.durationDays,
          target.topupMicroUsd,
          batchId,
          cleanChannel,
          cleanNote,
          adminUser.id,
          expiresAt,
          ts,
          ts
        );
        codes.push(code);
      }
      const desc = target.kind === 'topup' ? `$${target.topupUsd}` : `${target.tier}:${target.durationDays}d`;
      this.store.audit(adminUser.id, 'redeem-batch-created', `${batchId}:${qty}x${desc}:${cleanChannel}`);
    });

    return {
      batchId,
      channel: cleanChannel,
      planId: target.planId,
      kind: target.kind,
      tier: target.tier,
      planName: target.planName,
      durationDays: target.durationDays,
      topupUsd: target.topupUsd,
      credits: target.kind === 'topup' ? Math.round(target.topupUsd) : target.durationDays,
      count: codes.length,
      expiresAt,
      codes,
      exportText: codes.join('\n'),
      exportDeliveryLines: codes.map(code => formatXianyuDeliveryLine(code, target)).join('\n'),
    };
  }

  issueFulfillRedeemCode({ externalOrderId, planId, kind, tier, durationDays, days, topupUsd, credits, planName, channel = 'xianyu', note = '', expiresInDays = null } = {}) {
    const extId = String(externalOrderId || '').trim().slice(0, 128);
    if (!extId) throw new AppError(400, '缺少 externalOrderId（闲鱼/外部订单号，用于防重出码）');
    const cleanChannel = String(channel || 'xianyu').trim().toLowerCase().slice(0, 32) || 'xianyu';
    const target = this.resolveRedeemTarget({ planId, kind, tier, durationDays, days, topupUsd, credits, planName });
    const cleanNote = String(note || '').trim().slice(0, 200);
    let expiresAt = null;
    if (expiresInDays !== null && expiresInDays !== undefined && String(expiresInDays).trim() !== '') {
      const d = Number(expiresInDays);
      if (!Number.isFinite(d) || d < 1 || d > 3650) throw new AppError(400, '卡密有效期须为 1–3650 天');
      expiresAt = Date.now() + Math.round(d * DAY_MS);
    }

    return this.store.tx(() => {
      const existing = this.db.prepare('SELECT * FROM redeem_codes WHERE channel=? AND external_order_id=?').get(cleanChannel, extId);
      if (existing) {
        const isTopup = existing.plan_kind === 'topup';
        const d = isTopup ? 0 : (Number(existing.duration_days) || Number(existing.credits) || 30);
        const tUsd = microToUsd(Number(existing.topup_micro_usd) || 0, 2);
        return {
          duplicate: true,
          alreadyIssued: true,
          id: existing.id,
          codePreview: existing.code_preview,
          planId: existing.plan_id,
          kind: existing.plan_kind || 'membership',
          tier: existing.plan_tier || (isTopup ? null : 'max'),
          planName: existing.plan_name,
          durationDays: d,
          topupUsd: tUsd,
          credits: isTopup ? Math.round(tUsd) : d,
          status: existing.status,
          externalOrderId: existing.external_order_id,
          message: '该外部订单已出过兑换码（为保障安全数据库不存明文）；如需补发请先在后台吊销原码或更换订单号。',
        };
      }
      const code = generateRedeemCode();
      const id = randomUUID();
      const ts = nowIso();
      const batchId = `API_${cleanChannel.toUpperCase()}`;
      const legacyCredits = target.kind === 'topup' ? Math.round(target.topupUsd) : target.durationDays;
      this.db.prepare(`
        INSERT INTO redeem_codes(id,hash,code_preview,plan_id,plan_kind,plan_tier,plan_name,credits,duration_days,topup_micro_usd,batch_id,channel,external_order_id,note,status,created_by,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'ACTIVE','fulfill-api',?,?,?)
      `).run(
        id,
        hashRedeemCode(code),
        previewRedeemCode(code),
        target.planId,
        target.kind,
        target.tier,
        target.planName,
        legacyCredits,
        target.durationDays,
        target.topupMicroUsd,
        batchId,
        cleanChannel,
        extId,
        cleanNote,
        expiresAt,
        ts,
        ts
      );
      const desc = target.kind === 'topup' ? `$${target.topupUsd}` : `${target.tier}:${target.durationDays}d`;
      this.store.audit('fulfill-api', 'redeem-code-issued', `${cleanChannel}:${extId}:${desc}`);
      return {
        duplicate: false,
        id,
        code,
        codePreview: previewRedeemCode(code),
        planId: target.planId,
        kind: target.kind,
        tier: target.tier,
        planName: target.planName,
        durationDays: target.durationDays,
        topupUsd: target.topupUsd,
        credits: legacyCredits,
        channel: cleanChannel,
        externalOrderId: extId,
        deliveryText: formatXianyuDeliveryLine(code, target),
      };
    });
  }

  adminListRedeemCodes({ status = '', batchId = '', limit = 50 } = {}) {
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    const where = [];
    const params = [];
    if (status && ['ACTIVE', 'USED', 'REVOKED'].includes(String(status).toUpperCase())) {
      where.push('r.status=?');
      params.push(String(status).toUpperCase());
    }
    if (batchId && String(batchId).trim()) {
      where.push('r.batch_id=?');
      params.push(String(batchId).trim());
    }
    const sql = `
      SELECT r.*, u.username AS used_by_username
      FROM redeem_codes r
      LEFT JOIN users u ON u.id = r.used_by
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY r.created_at DESC
      LIMIT ?
    `;
    const rows = this.db.prepare(sql).all(...params, n).map(r => {
      const isTopup = r.plan_kind === 'topup';
      const durationDays = isTopup ? 0 : (Number(r.duration_days) || Number(r.credits) || 30);
      const topupUsd = microToUsd(Number(r.topup_micro_usd) || 0, 2);
      return {
        id: r.id,
        codePreview: r.code_preview,
        planId: r.plan_id,
        kind: r.plan_kind || 'membership',
        tier: r.plan_tier || (isTopup ? null : 'max'),
        planName: r.plan_name,
        durationDays,
        topupUsd,
        credits: isTopup ? Math.round(topupUsd) : durationDays,
        batchId: r.batch_id,
        channel: r.channel,
        externalOrderId: r.external_order_id || null,
        note: r.note || '',
        status: r.status,
        usedBy: r.used_by || null,
        usedByUsername: r.used_by_username || null,
        usedAt: r.used_at || null,
        expiresAt: r.expires_at || null,
        createdAt: r.created_at,
      };
    });
    const summary = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status='ACTIVE' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status='USED' THEN 1 ELSE 0 END) AS used,
        SUM(CASE WHEN status='REVOKED' THEN 1 ELSE 0 END) AS revoked,
        COALESCE(SUM(CASE WHEN status='ACTIVE' AND plan_kind!='topup' THEN duration_days ELSE 0 END), 0) AS activeDays,
        COALESCE(SUM(CASE WHEN status='USED' AND plan_kind!='topup' THEN duration_days ELSE 0 END), 0) AS redeemedDays,
        COALESCE(SUM(CASE WHEN status='USED' AND plan_kind='topup' THEN topup_micro_usd ELSE 0 END), 0) AS redeemedTopupMicroUsd
      FROM redeem_codes
    `).get();
    const byPlan = this.db.prepare(`
      SELECT COALESCE(plan_id, plan_name) AS planKey, plan_name AS planName, plan_kind AS kind,
        SUM(CASE WHEN status='ACTIVE' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status='USED' THEN 1 ELSE 0 END) AS used
      FROM redeem_codes
      GROUP BY planKey, planName, kind
      ORDER BY used DESC, active DESC
    `).all();
    return {
      stats: {
        total: Number(summary.total) || 0,
        active: Number(summary.active) || 0,
        used: Number(summary.used) || 0,
        revoked: Number(summary.revoked) || 0,
        activeDays: Number(summary.activeDays) || 0,
        redeemedDays: Number(summary.redeemedDays) || 0,
        redeemedTopupUsd: microToUsd(Number(summary.redeemedTopupMicroUsd) || 0, 2),
        byPlan,
      },
      codes: rows,
    };
  }

  adminRevokeRedeemCode(adminUser, codeId) {
    const row = this.db.prepare('SELECT * FROM redeem_codes WHERE id=?').get(codeId);
    if (!row) throw new AppError(404, '兑换码不存在');
    if (row.status === 'USED') throw new AppError(409, '该兑换码已被使用，无法吊销');
    if (row.status === 'REVOKED') return { ok: true, id: row.id, status: 'REVOKED', alreadyRevoked: true };
    this.db.prepare("UPDATE redeem_codes SET status='REVOKED',updated_at=? WHERE id=? AND status='ACTIVE'")
      .run(nowIso(), codeId);
    this.store.audit(adminUser.id, 'redeem-code-revoked', `${row.id}:${row.code_preview}`);
    return { ok: true, id: row.id, status: 'REVOKED', alreadyRevoked: false };
  }

  redeemCode(user, rawInput, { source = 'web' } = {}) {
    if (!user) throw new AppError(401, '请先登录');
    if (user.role === 'guest') {
      throw new AppError(403, '游客账号请先绑定正式账号后再兑换，以免权益丢失', 'GUEST_BIND_REQUIRED');
    }
    const code = extractRedeemCode(rawInput);
    if (!code) {
      throw new AppError(400, '兑换码格式无效，请粘贴完整兑换码（如 WX-XXXX-XXXX-XXXX）', 'INVALID_REDEEM_CODE');
    }
    const hash = hashRedeemCode(code);

    const outcome = this.store.tx(() => {
      const row = this.db.prepare('SELECT * FROM redeem_codes WHERE hash=?').get(hash);
      if (!row) throw new AppError(404, '兑换码不存在，请核对后重试', 'REDEEM_CODE_NOT_FOUND');
      if (row.status === 'USED') {
        throw new AppError(409, row.used_by === user.id ? '该兑换码你已兑换过，请勿重复使用' : '该兑换码已被使用', 'REDEEM_CODE_USED');
      }
      if (row.status === 'REVOKED') {
        throw new AppError(410, '该兑换码已作废，请联系卖家处理', 'REDEEM_CODE_REVOKED');
      }
      if (row.expires_at && row.expires_at <= Date.now()) {
        throw new AppError(410, '该兑换码已过期', 'REDEEM_CODE_EXPIRED');
      }

      const ts = nowIso();
      const updated = this.db.prepare(
        "UPDATE redeem_codes SET status='USED',used_by=?,used_at=?,updated_at=? WHERE id=? AND status='ACTIVE'"
      ).run(user.id, ts, ts, row.id);
      if (updated.changes !== 1) {
        throw new AppError(409, '该兑换码已被使用', 'REDEEM_CODE_USED');
      }

      const isTopup = row.plan_kind === 'topup' || Number(row.topup_micro_usd) > 0;
      if (isTopup) {
        const topupMicro = Number(row.topup_micro_usd) || usdToMicro(Number(row.credits) || 15);
        const topupUsd = microToUsd(topupMicro, 2);
        const res = this.applyTopupInTx(user.id, topupMicro, {
          kind: 'redeem_topup',
          refId: `redeem:${row.id}`,
          note: `永久加油包兑换：${row.plan_name}（+${formatUsd(topupUsd)} · ${row.code_preview}）`,
          meta: { codeId: row.id, channel: row.channel, externalOrderId: row.external_order_id, source },
        });
        this.store.audit(user.id, 'redeem-topup-used', `${row.id}:+$${topupUsd}:${source}`);
        return {
          record: {
            id: row.id,
            codePreview: row.code_preview,
            planId: row.plan_id,
            kind: 'topup',
            tier: null,
            planName: row.plan_name,
            durationDays: 0,
            topupUsd,
            topupBalanceUsd: res.topupUsd,
            credits: Math.round(topupUsd),
            channel: row.channel,
            usedAt: ts,
          },
          userId: user.id,
          source,
        };
      }

      const durationDays = Number(row.duration_days) || Number(row.credits) || 30;
      // Legacy month_1 codes smoothly map to Flagship Max
      const targetTier = row.plan_tier === 'pro' ? 'pro' : 'max';
      const ext = this.applyMembershipInTx(user.id, durationDays, {
        tier: targetTier,
        kind: 'redeem',
        refId: `redeem:${row.id}`,
        note: `月卡兑换：${row.plan_name}（+${durationDays} 天 · ${row.code_preview}）`,
        meta: { codeId: row.id, channel: row.channel, externalOrderId: row.external_order_id, source },
      });
      this.store.audit(user.id, 'redeem-code-used', `${row.id}:${targetTier}:+${durationDays}d:${source}`);
      return {
        record: {
          id: row.id,
          codePreview: row.code_preview,
          planId: row.plan_id,
          kind: 'membership',
          tier: ext.planTier,
          planName: row.plan_name,
          durationDays,
          effectiveDaysAdded: ext.effectiveDaysAdded,
          conversionNote: ext.conversionNote,
          topupUsd: 0,
          credits: durationDays,
          channel: row.channel,
          planExpiresAt: ext.planExpiresAt,
          planExpiresLabel: formatShanghaiExpiry(ext.planExpiresAt),
          remainingDays: ext.remainingDays,
          usedAt: ts,
        },
        userId: user.id,
        source,
      };
    });

    const wallet = this.walletSummary(outcome.userId);
    if (this.onRedeemCompleted) {
      try {
        this.onRedeemCompleted(outcome.record, outcome.userId, wallet, { source: outcome.source });
      } catch {}
    }
    return { ok: true, redeemed: outcome.record, wallet };
  }

  async userBillingOverview(userId) {
    const user = this.store.user(userId);
    const wallet = this.walletSummary(userId);
    const rawOrders = this.listUserOrders(userId, { limit: 15 });
    const orders = [];
    for (const o of rawOrders) {
      orders.push(await this.formatOrder(o, { includeQrDataUrl: o.status === 'PENDING' && o.expires_at > Date.now() }));
    }
    return {
      username: user?.username || null,
      role: user?.role || 'user',
      wallet,
      quotaPolicy: this.quotaPolicy(),
      plans: this.plansWithPolicy(),
      orders,
      ledger: this.listUserLedger(userId, { limit: 20 }),
      alipay: this.alipay.publicConfig(),
      xianyu: this.xianyuConfig(),
    };
  }

  async createOrder(user, { planId, isMobile = false, assistantId = null } = {}) {
    if (!user) throw new AppError(401, '请先登录');
    if (user.role === 'guest') {
      throw new AppError(403, '游客账号请先绑定正式账号后再购买，以免权益丢失', 'GUEST_BIND_REQUIRED');
    }
    if (!this.alipay.configured) {
      throw new AppError(503, '支付宝直连通道尚未配置，请使用闲鱼兑换码', 'ALIPAY_NOT_CONFIGURED');
    }
    const plan = this.findPlan(planId);
    if (!plan) throw new AppError(400, '请选择有效的套餐或加油包', 'INVALID_PLAN');

    const resolvedAssistantId = assistantId || this.store.assistants(user.id)[0]?.id || null;
    const now = Date.now();
    const orderId = generateOrderId(now);
    const expiresAt = now + this.orderTtlMs;
    const ts = nowIso();

    this.store.tx(() => {
      this.ensureWallet(user.id);
      this.db.prepare("UPDATE payment_orders SET status='EXPIRED',updated_at=? WHERE user_id=? AND status='PENDING' AND expires_at<=?")
        .run(ts, user.id, now);
      const pendingCount = this.db.prepare("SELECT COUNT(*) n FROM payment_orders WHERE user_id=? AND status='PENDING'").get(user.id).n;
      if (pendingCount >= this.maxPendingOrders) {
        throw new AppError(429, `您已有 ${pendingCount} 笔未支付订单，请先完成支付或取消旧订单后再创建`, 'TOO_MANY_PENDING_ORDERS');
      }
      this.db.prepare(`
        INSERT INTO payment_orders(id,user_id,assistant_id,provider,plan_id,plan_kind,plan_tier,plan_name,amount_fen,credits,duration_days,topup_micro_usd,status,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'PENDING',?,?,?)
      `).run(orderId, user.id, resolvedAssistantId, 'alipay', plan.id, plan.kind, plan.tier, plan.name, plan.priceFen, plan.credits, plan.durationDays, plan.topupMicroUsd || 0, expiresAt, ts, ts);
      this.store.audit(user.id, 'payment-order-created', `${orderId}:${plan.id}:${plan.priceFen}`);
    });

    try {
      const paymentResult = await this.alipay.createPayment({
        orderId,
        amountFen: plan.priceFen,
        subject: `ClawBot ${plan.name}`,
        isMobile: Boolean(isMobile),
      });
      this.db.prepare(
        'UPDATE payment_orders SET pay_mode=?,qr_code=?,pay_url=?,deep_link=?,updated_at=? WHERE id=?'
      ).run(paymentResult.payMode, paymentResult.qrCode, paymentResult.payUrl, paymentResult.deepLink, nowIso(), orderId);
    } catch (error) {
      this.db.prepare("UPDATE payment_orders SET status='FAILED',error=?,updated_at=? WHERE id=?")
        .run(String(error.message || '下单失败').slice(0, 500), nowIso(), orderId);
      throw new AppError(502, `创建支付宝订单失败：${error.message}`, 'ALIPAY_CREATE_FAILED');
    }

    const row = this.db.prepare('SELECT * FROM payment_orders WHERE id=?').get(orderId);
    return {
      order: await this.formatOrder(row, { includeQrDataUrl: true }),
      wallet: this.walletSummary(user.id),
    };
  }

  fulfillPaidOrder(orderId, { tradeNo = null, amountFen = null, paidAt = null, source = 'notify' } = {}) {
    const outcome = this.store.tx(() => {
      const order = this.db.prepare('SELECT * FROM payment_orders WHERE id=?').get(orderId);
      if (!order) return { notFound: true };
      if (order.status === 'COMPLETED') {
        const wallet = this.ensureWallet(order.user_id);
        return { order, wallet, alreadyCompleted: true };
      }
      if (amountFen != null && Number(amountFen) !== order.amount_fen) {
        throw new AppError(400, `订单 ${orderId} 实付金额不匹配（期望 ${order.amount_fen} 分，实付 ${amountFen} 分）`, 'AMOUNT_MISMATCH');
      }
      if (!['PENDING', 'EXPIRED', 'PAID'].includes(order.status)) {
        return { order, wallet: this.ensureWallet(order.user_id), ignored: true };
      }

      const ts = nowIso();
      const verifiedFlag = source === 'notify' ? 1 : order.notify_verified;
      const updated = this.db.prepare(`
        UPDATE payment_orders
        SET status='COMPLETED',
            provider_trade_no=COALESCE(?,provider_trade_no),
            notify_verified=?,
            paid_at=COALESCE(?,paid_at,?),
            completed_at=?,
            updated_at=?
        WHERE id=? AND status IN ('PENDING','EXPIRED','PAID')
      `).run(tradeNo, verifiedFlag, paidAt, ts, ts, ts, orderId);

      if (updated.changes !== 1) {
        const latest = this.db.prepare('SELECT * FROM payment_orders WHERE id=?').get(orderId);
        return { order: latest, wallet: this.ensureWallet(order.user_id), alreadyCompleted: latest?.status === 'COMPLETED' };
      }

      const refId = `order:${order.id}`;
      const isTopup = order.plan_kind === 'topup' || Number(order.topup_micro_usd) > 0;
      if (isTopup) {
        const existingLedger = this.db.prepare('SELECT id FROM credit_ledger WHERE kind=? AND ref_id=?').get('topup_pack', refId);
        const topupMicro = Number(order.topup_micro_usd) || usdToMicro(Number(order.credits) || 15);
        if (!existingLedger) {
          this.applyTopupInTx(order.user_id, topupMicro, {
            kind: 'topup_pack',
            refId,
            note: `支付宝购买：${order.plan_name}（¥${formatFenToYuan(order.amount_fen)} · +${formatUsd(microToUsd(topupMicro, 2))}）`,
            meta: { orderId: order.id, tradeNo, source, amountFen: order.amount_fen },
          });
        }
        this.store.audit(order.user_id, 'payment-completed', `${order.id}:+$${microToUsd(topupMicro, 2)}:${source}`);
      } else {
        const existingLedger = this.db.prepare('SELECT id FROM credit_ledger WHERE kind=? AND ref_id=?').get('topup', refId);
        const durationDays = Number(order.duration_days) || Number(order.credits) || 30;
        const targetTier = order.plan_tier === 'pro' ? 'pro' : 'max';
        if (!existingLedger) {
          this.applyMembershipInTx(order.user_id, durationDays, {
            tier: targetTier,
            kind: 'topup',
            refId,
            note: `支付宝开通：${order.plan_name}（¥${formatFenToYuan(order.amount_fen)} · +${durationDays} 天）`,
            meta: { orderId: order.id, tradeNo, source, amountFen: order.amount_fen },
          });
        }
        this.store.audit(order.user_id, 'payment-completed', `${order.id}:${targetTier}:+${durationDays}d:${source}`);
      }

      return {
        order: this.db.prepare('SELECT * FROM payment_orders WHERE id=?').get(orderId),
        wallet: this.db.prepare('SELECT * FROM wallets WHERE user_id=?').get(order.user_id),
        alreadyCompleted: false,
      };
    });

    if (!outcome.notFound && !outcome.ignored && !outcome.alreadyCompleted && this.onOrderCompleted) {
      try {
        this.onOrderCompleted(outcome.order, this.walletSummary(outcome.order.user_id));
      } catch {}
    }
    return outcome;
  }

  handleAlipayNotify(rawBody) {
    const notification = this.alipay.verifyNotification(rawBody);
    const existing = this.db.prepare('SELECT * FROM payment_orders WHERE id=?').get(notification.orderId);
    if (!existing) {
      return { ack: 'success', ignored: true, reason: 'order_not_found', orderId: notification.orderId };
    }
    if (notification.status === 'PAID') {
      const result = this.fulfillPaidOrder(notification.orderId, {
        tradeNo: notification.tradeNo,
        amountFen: notification.amountFen,
        paidAt: notification.paidAt,
        source: 'notify',
      });
      return { ack: 'success', completed: true, alreadyCompleted: Boolean(result.alreadyCompleted), orderId: notification.orderId };
    }
    if (notification.status === 'CLOSED') {
      this.db.prepare("UPDATE payment_orders SET status='EXPIRED',provider_trade_no=COALESCE(?,provider_trade_no),updated_at=? WHERE id=? AND status='PENDING'")
        .run(notification.tradeNo, nowIso(), notification.orderId);
      return { ack: 'success', closed: true, orderId: notification.orderId };
    }
    return { ack: 'success', pending: true, orderId: notification.orderId };
  }

  async syncOrder(orderId, { userId = null, syncUpstream = true } = {}) {
    let row = this.db.prepare('SELECT * FROM payment_orders WHERE id=?').get(orderId);
    if (!row || (userId && row.user_id !== userId)) {
      throw new AppError(404, '订单不存在');
    }
    if (syncUpstream && this.alipay.configured && (row.status === 'PENDING' || row.status === 'EXPIRED')) {
      try {
        const queried = await this.alipay.queryOrder(row.id);
        if (queried.status === 'PAID') {
          this.fulfillPaidOrder(row.id, {
            tradeNo: queried.tradeNo,
            amountFen: queried.amountFen,
            paidAt: queried.paidAt,
            source: 'query',
          });
        } else if (queried.status === 'CLOSED' && row.status === 'PENDING') {
          this.db.prepare("UPDATE payment_orders SET status='EXPIRED',updated_at=? WHERE id=? AND status='PENDING'")
            .run(nowIso(), row.id);
        } else if (row.status === 'PENDING' && row.expires_at <= Date.now()) {
          await this.alipay.closeOrder(row.id).catch(() => {});
          this.db.prepare("UPDATE payment_orders SET status='EXPIRED',updated_at=? WHERE id=? AND status='PENDING'")
            .run(nowIso(), row.id);
        }
      } catch {}
      row = this.db.prepare('SELECT * FROM payment_orders WHERE id=?').get(orderId);
    }
    return {
      order: await this.formatOrder(row, { includeQrDataUrl: row.status === 'PENDING' }),
      wallet: this.walletSummary(row.user_id),
    };
  }

  async cancelOrder(orderId, userId) {
    const row = this.db.prepare('SELECT * FROM payment_orders WHERE id=?').get(orderId);
    if (!row || row.user_id !== userId) throw new AppError(404, '订单不存在');
    if (row.status !== 'PENDING') {
      return {
        order: await this.formatOrder(row, { includeQrDataUrl: false }),
        wallet: this.walletSummary(userId),
      };
    }

    if (this.alipay.configured) {
      try {
        const queried = await this.alipay.queryOrder(row.id);
        if (queried.status === 'PAID') {
          this.fulfillPaidOrder(row.id, {
            tradeNo: queried.tradeNo,
            amountFen: queried.amountFen,
            paidAt: queried.paidAt,
            source: 'cancel-guard',
          });
          const latest = this.db.prepare('SELECT * FROM payment_orders WHERE id=?').get(orderId);
          return {
            order: await this.formatOrder(latest, { includeQrDataUrl: false }),
            wallet: this.walletSummary(userId),
            paidInsteadOfCancelled: true,
          };
        }
      } catch {}
      await this.alipay.closeOrder(row.id).catch(() => {});
    }

    this.db.prepare("UPDATE payment_orders SET status='CANCELLED',updated_at=? WHERE id=? AND status='PENDING'")
      .run(nowIso(), orderId);
    this.store.audit(userId, 'payment-order-cancelled', orderId);
    const latest = this.db.prepare('SELECT * FROM payment_orders WHERE id=?').get(orderId);
    return {
      order: await this.formatOrder(latest, { includeQrDataUrl: false }),
      wallet: this.walletSummary(userId),
    };
  }

  async reconcilePendingOrders(now = Date.now()) {
    if (this.reconciling) return 0;
    if (now - this.lastReconcileAt < 30_000) return 0;
    this.reconciling = true;
    this.lastReconcileAt = now;
    let processed = 0;
    try {
      const rows = this.db.prepare(
        "SELECT * FROM payment_orders WHERE status='PENDING' ORDER BY created_at ASC LIMIT 20"
      ).all();
      for (const row of rows) {
        const ageMs = now - Date.parse(row.created_at);
        if (!this.alipay.configured) {
          if (row.expires_at <= now) {
            this.db.prepare("UPDATE payment_orders SET status='EXPIRED',updated_at=? WHERE id=? AND status='PENDING'")
              .run(nowIso(), row.id);
            processed += 1;
          }
          continue;
        }
        if (ageMs < 15_000 && row.expires_at > now) continue;
        try {
          const queried = await this.alipay.queryOrder(row.id);
          if (queried.status === 'PAID') {
            this.fulfillPaidOrder(row.id, {
              tradeNo: queried.tradeNo,
              amountFen: queried.amountFen,
              paidAt: queried.paidAt,
              source: 'reconcile',
            });
            processed += 1;
          } else if (queried.status === 'CLOSED' || row.expires_at <= now) {
            if (queried.status !== 'CLOSED') await this.alipay.closeOrder(row.id).catch(() => {});
            this.db.prepare("UPDATE payment_orders SET status='EXPIRED',updated_at=? WHERE id=? AND status='PENDING'")
              .run(nowIso(), row.id);
            processed += 1;
          }
        } catch {}
      }
    } finally {
      this.reconciling = false;
    }
    return processed;
  }

  adminUpdateConfig(adminUser, { billingMode, freeTrialDays, wechatTrialDays, freeDailyUsd, trialMaxWeeklyUsd, proWeeklyUsd, maxWeeklyUsd } = {}) {
    if (billingMode !== undefined) {
      if (!['beta_free', 'enforced'].includes(billingMode)) {
        throw new AppError(400, 'billingMode 仅支持 beta_free 或 enforced');
      }
      this.store.set('billing:mode', billingMode);
      this.store.audit(adminUser.id, 'billing-mode', billingMode);
    }
    if (freeTrialDays !== undefined) {
      const n = Number(freeTrialDays);
      if (!Number.isInteger(n) || n < 0 || n > 3650) {
        throw new AppError(400, '新用户体验天数须为 0–3650 的整数');
      }
      this.store.set('billing:free-trial-days', n);
      this.store.audit(adminUser.id, 'billing-free-trial-days', String(n));
    }
    if (wechatTrialDays !== undefined) {
      const n = Number(wechatTrialDays);
      if (!Number.isInteger(n) || n < 0 || n > 365) {
        throw new AppError(400, '绑定微信体验天数须为 0–365 的整数');
      }
      this.store.set('billing:wechat-trial-days', n);
      this.store.audit(adminUser.id, 'billing-wechat-trial-days', String(n));
    }
    if (freeDailyUsd !== undefined || trialMaxWeeklyUsd !== undefined || proWeeklyUsd !== undefined || maxWeeklyUsd !== undefined) {
      const cur = this.quotaPolicy();
      const next = {
        freeDailyUsd: freeDailyUsd !== undefined ? Number(freeDailyUsd) : cur.freeDailyUsd,
        trialMaxWeeklyUsd: trialMaxWeeklyUsd !== undefined ? Number(trialMaxWeeklyUsd) : cur.trialMaxWeeklyUsd,
        proWeeklyUsd: proWeeklyUsd !== undefined ? Number(proWeeklyUsd) : cur.proWeeklyUsd,
        maxWeeklyUsd: maxWeeklyUsd !== undefined ? Number(maxWeeklyUsd) : cur.maxWeeklyUsd,
      };
      for (const [k, v] of Object.entries(next)) {
        if (!Number.isFinite(v) || v < 0 || v > 10000) throw new AppError(400, `额度参数 ${k} 无效（须为 0–10000 美元）`);
        next[k] = Math.round(v * 100) / 100;
      }
      this.store.set('billing:quota-policy', next);
      this.store.audit(adminUser.id, 'billing-quota-policy', JSON.stringify(next));
    }
    return this.adminOverview();
  }

  adminAdjustWallet(adminUser, targetUserId, { days, delta, tier = 'max', topupUsd, clearExpiry = false, note = '', exempt } = {}) {
    const target = this.store.user(targetUserId);
    if (!target) throw new AppError(404, '用户不存在');
    if (exempt !== undefined) {
      this.store.set(`billing:exempt:${targetUserId}`, Boolean(exempt));
      this.store.audit(adminUser.id, 'billing-exempt', `${targetUserId}:${Boolean(exempt)}`);
    }
    let adjusted = false;
    if (clearExpiry) {
      this.store.tx(() => {
        this.ensureWallet(targetUserId);
        this.db.prepare("UPDATE wallets SET plan_expires_at=NULL,plan_tier='free',updated_at=? WHERE user_id=?").run(nowIso(), targetUserId);
        this.store.audit(adminUser.id, 'wallet-clear-expiry', targetUserId);
      });
      adjusted = true;
    }
    const rawDays = days !== undefined ? days : delta;
    if (rawDays !== undefined && rawDays !== null && rawDays !== 0) {
      const amount = Number(rawDays);
      if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 3650) {
        throw new AppError(400, '调整天数须为非零整数（绝对值不超过 3650 天）');
      }
      const targetTier = ['pro', 'trial_max', 'max'].includes(tier) ? tier : 'max';
      const cleanNote = String(note || '').trim().slice(0, 200) || (amount > 0 ? `管理员赠送 ${amount} 天${PLAN_TIER_LABELS[targetTier] || '旗舰月卡 Max'}` : `管理员扣减 ${Math.abs(amount)} 天`);
      this.store.tx(() => {
        this.applyMembershipInTx(targetUserId, amount, {
          tier: targetTier,
          kind: 'admin_adjust',
          refId: `admin:${randomUUID()}`,
          note: cleanNote,
          meta: { actorId: adminUser.id },
        });
        this.store.audit(adminUser.id, 'wallet-adjust', `${targetUserId}:${targetTier}:${amount > 0 ? '+' : ''}${amount}d`);
      });
      adjusted = true;
    }
    if (topupUsd !== undefined && topupUsd !== null && Number(topupUsd) !== 0) {
      const usd = Number(topupUsd);
      if (!Number.isFinite(usd) || Math.abs(usd) > 10000) {
        throw new AppError(400, '调整加油包金额须在 -10000 至 +10000 美元之间');
      }
      const micro = Math.round(usd * MICRO_USD_PER_USD);
      const cleanNote = String(note || '').trim().slice(0, 200) || (usd > 0 ? `管理员赠送永久加油包 +${formatUsd(usd)}` : `管理员扣减永久加油包 -${formatUsd(Math.abs(usd))}`);
      this.store.tx(() => {
        this.applyTopupInTx(targetUserId, micro, {
          kind: 'admin_topup',
          refId: `admin-topup:${randomUUID()}`,
          note: cleanNote,
          meta: { actorId: adminUser.id },
        });
        this.store.audit(adminUser.id, 'wallet-topup-adjust', `${targetUserId}:${usd > 0 ? '+' : ''}$${usd}`);
      });
      adjusted = true;
    }
    return {
      userId: targetUserId,
      adjusted,
      wallet: this.walletSummary(targetUserId),
    };
  }

  liabilitySummary(now = Date.now()) {
    const row = this.db.prepare(`
      SELECT
        SUM(CASE WHEN plan_expires_at > ? THEN 1 ELSE 0 END) AS activeMembers,
        SUM(CASE WHEN plan_expires_at > ? AND plan_tier='trial_max' THEN 1 ELSE 0 END) AS activeTrialMembers,
        SUM(CASE WHEN plan_expires_at > ? AND plan_tier='pro' THEN 1 ELSE 0 END) AS activeProMembers,
        SUM(CASE WHEN plan_expires_at > ? AND (plan_tier IS NULL OR plan_tier NOT IN ('pro','trial_max')) THEN 1 ELSE 0 END) AS activeMaxMembers,
        COALESCE(SUM(topup_micro_usd), 0) AS unspentTopupMicroUsd,
        COALESCE(SUM(total_topup_micro_usd), 0) AS totalTopupMicroUsd,
        COALESCE(SUM(total_topup_spent_micro_usd), 0) AS totalTopupSpentMicroUsd,
        SUM(CASE WHEN topup_micro_usd > 0 THEN 1 ELSE 0 END) AS topupHolders
      FROM wallets
    `).get(now, now, now, now);
    return {
      activeMembers: Number(row.activeMembers) || 0,
      activeTrialMembers: Number(row.activeTrialMembers) || 0,
      activeProMembers: Number(row.activeProMembers) || 0,
      activeMaxMembers: Number(row.activeMaxMembers) || 0,
      topupHolders: Number(row.topupHolders) || 0,
      unspentTopupMicroUsd: Number(row.unspentTopupMicroUsd) || 0,
      unspentTopupUsd: microToUsd(Number(row.unspentTopupMicroUsd) || 0, 2),
      totalTopupUsd: microToUsd(Number(row.totalTopupMicroUsd) || 0, 2),
      totalTopupSpentUsd: microToUsd(Number(row.totalTopupSpentMicroUsd) || 0, 2),
    };
  }

  adminOverview({ limit = 30 } = {}) {
    const n = Math.max(1, Math.min(100, Number(limit) || 30));
    const orders = this.db.prepare(`
      SELECT o.*, u.username
      FROM payment_orders o
      JOIN users u ON u.id = o.user_id
      ORDER BY o.created_at DESC
      LIMIT ?
    `).all(n).map(r => {
      const isTopup = r.plan_kind === 'topup';
      const durationDays = isTopup ? 0 : (Number(r.duration_days) || Number(r.credits) || 30);
      const topupUsd = microToUsd(Number(r.topup_micro_usd) || 0, 2);
      return {
        id: r.id,
        userId: r.user_id,
        username: r.username,
        planId: r.plan_id,
        planKind: r.plan_kind || 'membership',
        planTier: r.plan_tier || (isTopup ? null : 'max'),
        planName: r.plan_name,
        amountFen: r.amount_fen,
        amountYuan: formatFenToYuan(r.amount_fen),
        durationDays,
        topupUsd,
        credits: isTopup ? Math.round(topupUsd) : durationDays,
        status: r.status,
        providerTradeNo: r.provider_trade_no || null,
        createdAt: r.created_at,
        completedAt: r.completed_at || null,
      };
    });
    const stats = this.db.prepare(`
      SELECT
        COUNT(*) AS totalOrders,
        SUM(CASE WHEN status='COMPLETED' THEN 1 ELSE 0 END) AS completedOrders,
        COALESCE(SUM(CASE WHEN status='COMPLETED' THEN amount_fen ELSE 0 END), 0) AS revenueFen,
        COALESCE(SUM(CASE WHEN status='COMPLETED' AND plan_kind!='topup' THEN duration_days ELSE 0 END), 0) AS daysSold
      FROM payment_orders
    `).get();
    const liability = this.liabilitySummary();
    const redeemList = this.adminListRedeemCodes({ limit: 30 });
    return {
      planType: 'tiered_usd',
      billingMode: this.billingMode(),
      freeTrialDays: this.freeTrialDays(),
      quotaPolicy: this.quotaPolicy(),
      activeMembers: liability.activeMembers,
      activeProMembers: liability.activeProMembers,
      activeMaxMembers: liability.activeMaxMembers,
      liability,
      alipay: this.alipay.publicConfig(),
      xianyu: this.xianyuConfig(),
      fulfillConfigured: Boolean(this.fulfillToken()),
      plans: this.plansWithPolicy(),
      stats: {
        totalOrders: Number(stats.totalOrders) || 0,
        completedOrders: Number(stats.completedOrders) || 0,
        revenueFen: Number(stats.revenueFen) || 0,
        revenueYuan: ((Number(stats.revenueFen) || 0) / 100).toFixed(2),
        daysSold: Number(stats.daysSold) || 0,
      },
      redeemStats: redeemList.stats,
      redeemCodes: redeemList.codes,
      orders,
    };
  }
}
