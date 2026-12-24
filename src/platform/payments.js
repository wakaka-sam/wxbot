import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import QRCode from 'qrcode';
import { AppError } from './store.js';
import { AlipayClient, loadAlipayConfigFromEnv, formatFenToYuan } from './alipay.js';

const REDEEM_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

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

export function formatXianyuDeliveryLine(code, { planName, credits }) {
  return `您的点数兑换码：${code}（${planName} · ${Number(credits || 0).toLocaleString('zh-CN')} 点），请回到助手发送 /redeem ${code}，或在充值页粘贴兑换。`;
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

export const DEFAULT_FREE_GRANT_CREDITS = 300;
export const DEFAULT_ORDER_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_PENDING_ORDERS = 3;
export const DEFAULT_BILLING_TOKEN_TTL_MS = 30 * 60 * 1000;

export const DEFAULT_RECHARGE_PLANS = Object.freeze([
  {
    id: 'pack_lite',
    name: '体验加油包',
    priceFen: 990,
    priceYuan: '9.90',
    credits: 1000,
    badge: '轻量体验',
    note: '约 100–140 轮经济模型，或按需调用标准 / 旗舰模型',
  },
  {
    id: 'pack_pro',
    name: '标准包 Pro',
    priceFen: 2900,
    priceYuan: '29.00',
    credits: 3000,
    badge: '推荐',
    note: '日常高频对话与自动任务，性价比首选',
  },
  {
    id: 'pack_max',
    name: '进阶包 Max',
    priceFen: 9900,
    priceYuan: '99.00',
    credits: 12000,
    badge: '约 8.2 折',
    note: '适合重度 Agent 与旗舰模型用户，多送 20% 点数',
  },
]);

const nowIso = () => new Date().toISOString();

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
      const credits = Number(item?.credits);
      if (!id || !name || !Number.isInteger(priceFen) || priceFen <= 0 || !Number.isInteger(credits) || credits <= 0) continue;
      plans.push({
        id,
        name,
        priceFen,
        priceYuan: formatFenToYuan(priceFen),
        credits,
        badge: item.badge ? String(item.badge).trim() : '',
        note: item.note ? String(item.note).trim() : '',
      });
    }
    return plans.length ? Object.freeze(plans) : DEFAULT_RECHARGE_PLANS;
  } catch {
    return DEFAULT_RECHARGE_PLANS;
  }
}

export class Payments {
  constructor(store, { alipay, publicUrl, plans, onOrderCompleted, onRedeemCompleted, env = process.env } = {}) {
    this.store = store;
    this.db = store.db;
    this.publicUrl = String(publicUrl || '').replace(/\/+$/, '');
    this.env = env;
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
        plan_name TEXT NOT NULL,
        amount_fen INTEGER NOT NULL,
        credits INTEGER NOT NULL,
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
        plan_name TEXT NOT NULL,
        credits INTEGER NOT NULL,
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
    `);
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

  freeGrantCredits() {
    const stored = this.store.get('billing:free-grant');
    if (Number.isInteger(stored) && stored >= 0) return stored;
    const raw = this.env.PLATFORM_FREE_GRANT_CREDITS;
    if (raw !== undefined && String(raw).trim() !== '') {
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 0) return n;
    }
    return DEFAULT_FREE_GRANT_CREDITS;
  }

  isExempt(user) {
    if (!user) return false;
    if (user.role === 'admin') return true;
    return this.store.get(`billing:exempt:${user.id}`) === true;
  }

  ensureWallet(userId) {
    return this.store.tx(() => {
      const existing = this.db.prepare('SELECT * FROM wallets WHERE user_id=?').get(userId);
      if (existing) return existing;
      const grant = this.freeGrantCredits();
      const ts = nowIso();
      this.db.prepare(
        'INSERT INTO wallets(user_id,balance,total_recharged,total_spent,grant_received,updated_at) VALUES(?,?,0,0,?,?)'
      ).run(userId, grant, grant, ts);
      if (grant > 0) {
        this.db.prepare(
          'INSERT OR IGNORE INTO credit_ledger(id,user_id,delta,balance_after,kind,ref_id,note,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
        ).run(randomUUID(), userId, grant, grant, 'grant', `initial:${userId}`, '初始赠送体验点数', '{}', ts);
      }
      return this.db.prepare('SELECT * FROM wallets WHERE user_id=?').get(userId);
    });
  }

  getWallet(userId) {
    return this.ensureWallet(userId);
  }

  checkAccess(user) {
    const billingMode = this.billingMode();
    const enforced = billingMode === 'enforced';
    if (!user) return { allowed: true, billingMode, enforced, exempt: false, balance: 0 };
    const exempt = this.isExempt(user);
    const wallet = this.ensureWallet(user.id);
    const allowed = !enforced || exempt || wallet.balance > 0;
    return { allowed, billingMode, enforced, exempt, balance: wallet.balance };
  }

  walletSummary(userId) {
    const user = this.store.user(userId);
    const wallet = this.ensureWallet(userId);
    const billingMode = this.billingMode();
    const enforced = billingMode === 'enforced';
    const exempt = this.isExempt(user);
    const blocked = Boolean(enforced && !exempt && wallet.balance <= 0);
    const lowBalance = Boolean(enforced && !exempt && wallet.balance > 0 && wallet.balance <= 100);
    return {
      billingMode,
      enforced,
      exempt,
      blocked,
      lowBalance,
      balance: wallet.balance,
      totalRecharged: wallet.total_recharged,
      totalSpent: wallet.total_spent,
      grantReceived: wallet.grant_received,
      alipayConfigured: this.alipay.configured,
      alipaySandbox: this.alipay.publicConfig().sandbox,
    };
  }

  deductUsage(assistantId, { usageSeq, credits, model = '', harness = '', jobId = null }) {
    const amount = Math.max(0, Math.round(Number(credits) || 0));
    if (!amount || !usageSeq) return { deducted: false, amount: 0 };
    if (!this.isEnforced()) return { deducted: false, amount: 0, reason: 'beta_free' };
    const assistant = this.store.assistant(assistantId);
    if (!assistant) return { deducted: false, amount: 0 };
    const user = this.store.user(assistant.user_id);
    if (!user || this.isExempt(user)) return { deducted: false, amount: 0, reason: 'exempt' };

    return this.store.tx(() => {
      const wallet = this.ensureWallet(user.id);
      const refId = `usage:${usageSeq}`;
      const existing = this.db.prepare('SELECT id FROM credit_ledger WHERE kind=? AND ref_id=?').get('usage', refId);
      if (existing) return { deducted: false, duplicate: true, balance: wallet.balance };
      const nextBalance = wallet.balance - amount;
      const ts = nowIso();
      this.db.prepare('UPDATE wallets SET balance=?,total_spent=total_spent+?,updated_at=? WHERE user_id=?')
        .run(nextBalance, amount, ts, user.id);
      this.db.prepare(
        'INSERT INTO credit_ledger(id,user_id,delta,balance_after,kind,ref_id,note,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
      ).run(
        randomUUID(),
        user.id,
        -amount,
        nextBalance,
        'usage',
        refId,
        `${model || '模型'} 消耗`,
        JSON.stringify({ assistantId, jobId, harness, model, usageSeq }),
        ts
      );
      return { deducted: true, amount, balance: nextBalance };
    });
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
    return {
      id: row.id,
      userId: row.user_id,
      assistantId: row.assistant_id,
      provider: row.provider,
      planId: row.plan_id,
      planName: row.plan_name,
      amountFen: row.amount_fen,
      amountYuan: formatFenToYuan(row.amount_fen),
      credits: row.credits,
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
      'SELECT id,delta,balance_after,kind,ref_id,note,created_at FROM credit_ledger WHERE user_id=? ORDER BY seq DESC LIMIT ?'
    ).all(userId, n).map(r => ({
      id: r.id,
      delta: r.delta,
      balanceAfter: r.balance_after,
      kind: r.kind,
      refId: r.ref_id,
      note: r.note,
      createdAt: r.created_at,
    }));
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
    return {
      enabled: merged.enabled || hasAnyGuide,
      storeUrl: merged.storeUrl,
      copyText: merged.copyText.slice(0, 400),
      hint: merged.hint.slice(0, 500) || '在闲鱼拍下对应点数套餐，自动发货收到兑换码后，粘贴到上方兑换或在微信发送 /redeem 兑换码即可秒到账。',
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

  resolveRedeemTarget({ planId, credits, planName } = {}) {
    if (planId) {
      const plan = this.plans.find(p => p.id === String(planId).trim());
      if (!plan) throw new AppError(400, `未找到套餐 ${planId}`, 'INVALID_PLAN');
      return { planId: plan.id, planName: plan.name, credits: plan.credits };
    }
    const n = Number(credits);
    if (!Number.isInteger(n) || n < 1 || n > 10_000_000) {
      throw new AppError(400, '请指定有效的 planId 或点数（1–10,000,000 整数）');
    }
    return {
      planId: null,
      planName: String(planName || '').trim().slice(0, 60) || `自定义 ${n} 点卡密`,
      credits: n,
    };
  }

  adminGenerateRedeemBatch(adminUser, { planId, credits, planName, count = 10, channel = 'xianyu', note = '', expiresInDays = null } = {}) {
    const qty = Number(count);
    if (!Number.isInteger(qty) || qty < 1 || qty > 500) {
      throw new AppError(400, '单次生成数量须为 1–500 的整数');
    }
    const target = this.resolveRedeemTarget({ planId, credits, planName });
    const cleanChannel = String(channel || 'xianyu').trim().toLowerCase().slice(0, 32) || 'xianyu';
    const cleanNote = String(note || '').trim().slice(0, 200);
    let expiresAt = null;
    if (expiresInDays !== null && expiresInDays !== undefined && String(expiresInDays).trim() !== '') {
      const days = Number(expiresInDays);
      if (!Number.isFinite(days) || days < 1 || days > 3650) throw new AppError(400, '有效天数须为 1–3650');
      expiresAt = Date.now() + Math.round(days * 86400 * 1000);
    }
    const batchId = `B${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}${randomBytes(2).toString('hex').toUpperCase()}`;
    const ts = nowIso();
    const codes = [];

    this.store.tx(() => {
      const stmt = this.db.prepare(`
        INSERT INTO redeem_codes(id,hash,code_preview,plan_id,plan_name,credits,batch_id,channel,external_order_id,note,status,created_by,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,NULL,?,'ACTIVE',?,?,?,?)
      `);
      for (let i = 0; i < qty; i += 1) {
        const code = generateRedeemCode();
        stmt.run(
          randomUUID(),
          hashRedeemCode(code),
          previewRedeemCode(code),
          target.planId,
          target.planName,
          target.credits,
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
      this.store.audit(adminUser.id, 'redeem-batch-created', `${batchId}:${qty}x${target.credits}:${cleanChannel}`);
    });

    return {
      batchId,
      channel: cleanChannel,
      planId: target.planId,
      planName: target.planName,
      credits: target.credits,
      count: codes.length,
      expiresAt,
      codes,
      exportText: codes.join('\n'),
      exportDeliveryLines: codes.map(code => formatXianyuDeliveryLine(code, target)).join('\n'),
    };
  }

  issueFulfillRedeemCode({ externalOrderId, planId, credits, planName, channel = 'xianyu', note = '', expiresInDays = null } = {}) {
    const extId = String(externalOrderId || '').trim().slice(0, 128);
    if (!extId) throw new AppError(400, '缺少 externalOrderId（闲鱼/外部订单号，用于防重出码）');
    const cleanChannel = String(channel || 'xianyu').trim().toLowerCase().slice(0, 32) || 'xianyu';
    const target = this.resolveRedeemTarget({ planId, credits, planName });
    const cleanNote = String(note || '').trim().slice(0, 200);
    let expiresAt = null;
    if (expiresInDays !== null && expiresInDays !== undefined && String(expiresInDays).trim() !== '') {
      const days = Number(expiresInDays);
      if (!Number.isFinite(days) || days < 1 || days > 3650) throw new AppError(400, '有效天数须为 1–3650');
      expiresAt = Date.now() + Math.round(days * 86400 * 1000);
    }

    return this.store.tx(() => {
      const existing = this.db.prepare('SELECT * FROM redeem_codes WHERE channel=? AND external_order_id=?').get(cleanChannel, extId);
      if (existing) {
        return {
          duplicate: true,
          alreadyIssued: true,
          id: existing.id,
          codePreview: existing.code_preview,
          planId: existing.plan_id,
          planName: existing.plan_name,
          credits: existing.credits,
          status: existing.status,
          externalOrderId: existing.external_order_id,
          message: '该外部订单已出过兑换码（为保障安全数据库不存明文）；如需补发请先在后台吊销原码或更换订单号。',
        };
      }
      const code = generateRedeemCode();
      const id = randomUUID();
      const ts = nowIso();
      const batchId = `API_${cleanChannel.toUpperCase()}`;
      this.db.prepare(`
        INSERT INTO redeem_codes(id,hash,code_preview,plan_id,plan_name,credits,batch_id,channel,external_order_id,note,status,created_by,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,'ACTIVE','fulfill-api',?,?,?)
      `).run(
        id,
        hashRedeemCode(code),
        previewRedeemCode(code),
        target.planId,
        target.planName,
        target.credits,
        batchId,
        cleanChannel,
        extId,
        cleanNote,
        expiresAt,
        ts,
        ts
      );
      this.store.audit('fulfill-api', 'redeem-code-issued', `${cleanChannel}:${extId}:${target.credits}`);
      return {
        duplicate: false,
        id,
        code,
        codePreview: previewRedeemCode(code),
        planId: target.planId,
        planName: target.planName,
        credits: target.credits,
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
    const rows = this.db.prepare(sql).all(...params, n).map(r => ({
      id: r.id,
      codePreview: r.code_preview,
      planId: r.plan_id,
      planName: r.plan_name,
      credits: r.credits,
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
    }));
    const summary = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status='ACTIVE' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status='USED' THEN 1 ELSE 0 END) AS used,
        SUM(CASE WHEN status='REVOKED' THEN 1 ELSE 0 END) AS revoked,
        COALESCE(SUM(CASE WHEN status='ACTIVE' THEN credits ELSE 0 END), 0) AS activeCredits,
        COALESCE(SUM(CASE WHEN status='USED' THEN credits ELSE 0 END), 0) AS redeemedCredits
      FROM redeem_codes
    `).get();
    return {
      stats: {
        total: Number(summary.total) || 0,
        active: Number(summary.active) || 0,
        used: Number(summary.used) || 0,
        revoked: Number(summary.revoked) || 0,
        activeCredits: Number(summary.activeCredits) || 0,
        redeemedCredits: Number(summary.redeemedCredits) || 0,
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
      throw new AppError(403, '游客账号请先绑定正式账号后再兑换点数，以免点数丢失', 'GUEST_BIND_REQUIRED');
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

      const wallet = this.ensureWallet(user.id);
      const nextBalance = wallet.balance + row.credits;
      this.db.prepare('UPDATE wallets SET balance=?,total_recharged=total_recharged+?,updated_at=? WHERE user_id=?')
        .run(nextBalance, row.credits, ts, user.id);
      const refId = `redeem:${row.id}`;
      this.db.prepare(
        'INSERT INTO credit_ledger(id,user_id,delta,balance_after,kind,ref_id,note,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
      ).run(
        randomUUID(),
        user.id,
        row.credits,
        nextBalance,
        'redeem',
        refId,
        `兑换码充值：${row.plan_name}（${row.code_preview}）`,
        JSON.stringify({ codeId: row.id, channel: row.channel, externalOrderId: row.external_order_id, source }),
        ts
      );
      this.store.audit(user.id, 'redeem-code-used', `${row.id}:+${row.credits}:${source}`);
      return {
        record: {
          id: row.id,
          codePreview: row.code_preview,
          planId: row.plan_id,
          planName: row.plan_name,
          credits: row.credits,
          channel: row.channel,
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
      plans: this.plans,
      orders,
      ledger: this.listUserLedger(userId, { limit: 20 }),
      alipay: this.alipay.publicConfig(),
      xianyu: this.xianyuConfig(),
    };
  }

  async createOrder(user, { planId, isMobile = false, assistantId = null } = {}) {
    if (!user) throw new AppError(401, '请先登录');
    if (user.role === 'guest') {
      throw new AppError(403, '游客账号请先绑定正式账号后再充值，以免点数丢失', 'GUEST_BIND_REQUIRED');
    }
    if (!this.alipay.configured) {
      throw new AppError(503, '支付宝支付通道尚未配置，请联系管理员完成商户配置', 'ALIPAY_NOT_CONFIGURED');
    }
    const plan = this.plans.find(p => p.id === String(planId || '').trim());
    if (!plan) throw new AppError(400, '请选择有效的充值套餐', 'INVALID_PLAN');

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
        INSERT INTO payment_orders(id,user_id,assistant_id,provider,plan_id,plan_name,amount_fen,credits,status,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,'PENDING',?,?,?)
      `).run(orderId, user.id, resolvedAssistantId, 'alipay', plan.id, plan.name, plan.priceFen, plan.credits, expiresAt, ts, ts);
      this.store.audit(user.id, 'payment-order-created', `${orderId}:${plan.id}:${plan.priceFen}`);
    });

    try {
      const paymentResult = await this.alipay.createPayment({
        orderId,
        amountFen: plan.priceFen,
        subject: `ClawBot ${plan.name}（${plan.credits} 点）`,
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

      const wallet = this.ensureWallet(order.user_id);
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
      const existingLedger = this.db.prepare('SELECT id FROM credit_ledger WHERE kind=? AND ref_id=?').get('topup', refId);
      let nextBalance = wallet.balance;
      if (!existingLedger) {
        nextBalance = wallet.balance + order.credits;
        this.db.prepare('UPDATE wallets SET balance=?,total_recharged=total_recharged+?,updated_at=? WHERE user_id=?')
          .run(nextBalance, order.credits, ts, order.user_id);
        this.db.prepare(
          'INSERT INTO credit_ledger(id,user_id,delta,balance_after,kind,ref_id,note,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
        ).run(
          randomUUID(),
          order.user_id,
          order.credits,
          nextBalance,
          'topup',
          refId,
          `支付宝充值：${order.plan_name}（¥${formatFenToYuan(order.amount_fen)}）`,
          JSON.stringify({ orderId: order.id, tradeNo, source, amountFen: order.amount_fen }),
          ts
        );
      }

      this.store.audit(order.user_id, 'payment-completed', `${order.id}:+${order.credits}:${source}`);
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
      // Unknown order: ack success so Alipay does not retry for 24h.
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
      } catch {
        // Keep current local state if upstream query transiently fails.
      }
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

    // Check upstream first so we never cancel an order that the user just paid!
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

  adminUpdateConfig(adminUser, { billingMode, freeGrantCredits } = {}) {
    if (billingMode !== undefined) {
      if (!['beta_free', 'enforced'].includes(billingMode)) {
        throw new AppError(400, 'billingMode 仅支持 beta_free 或 enforced');
      }
      this.store.set('billing:mode', billingMode);
      this.store.audit(adminUser.id, 'billing-mode', billingMode);
    }
    if (freeGrantCredits !== undefined) {
      const n = Number(freeGrantCredits);
      if (!Number.isInteger(n) || n < 0 || n > 1_000_000) {
        throw new AppError(400, '初始体验点数须为 0–1000000 的整数');
      }
      this.store.set('billing:free-grant', n);
      this.store.audit(adminUser.id, 'billing-free-grant', String(n));
    }
    return this.adminOverview();
  }

  adminAdjustWallet(adminUser, targetUserId, { delta, note = '', exempt } = {}) {
    const target = this.store.user(targetUserId);
    if (!target) throw new AppError(404, '用户不存在');
    if (exempt !== undefined) {
      this.store.set(`billing:exempt:${targetUserId}`, Boolean(exempt));
      this.store.audit(adminUser.id, 'billing-exempt', `${targetUserId}:${Boolean(exempt)}`);
    }
    let adjusted = false;
    if (delta !== undefined && delta !== null && delta !== 0) {
      const amount = Number(delta);
      if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 10_000_000) {
        throw new AppError(400, '调账点数须为非零整数（绝对值不超过 10,000,000）');
      }
      const cleanNote = String(note || '').trim().slice(0, 200) || (amount > 0 ? '管理员赠送/充值' : '管理员扣减调账');
      this.store.tx(() => {
        const wallet = this.ensureWallet(targetUserId);
        const nextBalance = wallet.balance + amount;
        const ts = nowIso();
        this.db.prepare(
          'UPDATE wallets SET balance=?,total_recharged=total_recharged+?,updated_at=? WHERE user_id=?'
        ).run(nextBalance, amount > 0 ? amount : 0, ts, targetUserId);
        const refId = `admin:${randomUUID()}`;
        this.db.prepare(
          'INSERT INTO credit_ledger(id,user_id,delta,balance_after,kind,ref_id,note,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
        ).run(randomUUID(), targetUserId, amount, nextBalance, 'admin_adjust', refId, cleanNote, JSON.stringify({ actorId: adminUser.id }), ts);
        this.store.audit(adminUser.id, 'wallet-adjust', `${targetUserId}:${amount > 0 ? '+' : ''}${amount}`);
      });
      adjusted = true;
    }
    return {
      userId: targetUserId,
      adjusted,
      wallet: this.walletSummary(targetUserId),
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
    `).all(n).map(r => ({
      id: r.id,
      userId: r.user_id,
      username: r.username,
      planId: r.plan_id,
      planName: r.plan_name,
      amountFen: r.amount_fen,
      amountYuan: formatFenToYuan(r.amount_fen),
      credits: r.credits,
      status: r.status,
      providerTradeNo: r.provider_trade_no || null,
      createdAt: r.created_at,
      completedAt: r.completed_at || null,
    }));
    const stats = this.db.prepare(`
      SELECT
        COUNT(*) AS totalOrders,
        SUM(CASE WHEN status='COMPLETED' THEN 1 ELSE 0 END) AS completedOrders,
        COALESCE(SUM(CASE WHEN status='COMPLETED' THEN amount_fen ELSE 0 END), 0) AS revenueFen,
        COALESCE(SUM(CASE WHEN status='COMPLETED' THEN credits ELSE 0 END), 0) AS creditsSold
      FROM payment_orders
    `).get();
    const redeemList = this.adminListRedeemCodes({ limit: 30 });
    return {
      billingMode: this.billingMode(),
      freeGrantCredits: this.freeGrantCredits(),
      alipay: this.alipay.publicConfig(),
      xianyu: this.xianyuConfig(),
      fulfillConfigured: Boolean(this.fulfillToken()),
      plans: this.plans,
      stats: {
        totalOrders: Number(stats.totalOrders) || 0,
        completedOrders: Number(stats.completedOrders) || 0,
        revenueFen: Number(stats.revenueFen) || 0,
        revenueYuan: ((Number(stats.revenueFen) || 0) / 100).toFixed(2),
        creditsSold: Number(stats.creditsSold) || 0,
      },
      redeemStats: redeemList.stats,
      redeemCodes: redeemList.codes,
      orders,
    };
  }
}
