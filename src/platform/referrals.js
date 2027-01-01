import { randomBytes, randomUUID } from 'node:crypto';
import { AppError } from './store.js';
import {
  DEFAULT_TRIAL_MAX_WEEKLY_USD,
  PLAN_TIER_LABELS,
  formatUsd,
  microToUsd,
  shanghaiBoundaries,
  usdToMicro,
} from './credits.js';
import { DEFAULT_WECHAT_TRIAL_DAYS } from './payments.js';

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const nowIso = () => new Date().toISOString();

// Stage 1 (activation: bind WeChat + >=3 valid WeChat chat turns)
export const DEFAULT_REFERRAL_INVITEE_TOTAL_DAYS = 7;
export const DEFAULT_REFERRAL_INVITER_DAYS = 5;
export const DEFAULT_REFERRAL_MIN_WECHAT_TURNS = 3;
export const DEFAULT_REFERRAL_MONTHLY_CAP = 5;

// Stage 2 (first paid Pro / Max monthly pass purchase -> permanent top-up for both)
export const DEFAULT_REFERRAL_PURCHASE_PRO_USD = 8.00;
export const DEFAULT_REFERRAL_PURCHASE_MAX_USD = 15.00;
export const DEFAULT_REFERRAL_PURCHASE_MONTHLY_CAP = 30;

// Backwards-compatible exports
export const DEFAULT_REFERRAL_INVITER_USD = DEFAULT_REFERRAL_PURCHASE_MAX_USD;
export const DEFAULT_REFERRAL_INVITEE_DAYS = DEFAULT_REFERRAL_INVITEE_TOTAL_DAYS;

function generateInviteCode() {
  const bytes = randomBytes(6);
  let body = '';
  for (let i = 0; i < 6; i += 1) body += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `INV-${body}`;
}

export function normalizeInviteCode(raw) {
  const clean = String(raw || '').trim().toUpperCase();
  if (!clean) return null;
  const m = clean.match(/INV[-_\s]?([2-9A-HJ-NP-Z]{6})/);
  if (m) return `INV-${m[1]}`;
  if (/^[2-9A-HJ-NP-Z]{6}$/.test(clean)) return `INV-${clean}`;
  return null;
}

export function inviteCodeSlug(raw) {
  const norm = normalizeInviteCode(raw);
  if (!norm) return '';
  return norm.replace(/^INV-/, '').toLowerCase();
}

function parseNonNegInt(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseNonNegUsd(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : fallback;
}

export class Referrals {
  constructor(store, { env = process.env } = {}) {
    this.store = store;
    this.db = store.db;
    this.env = env;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS referral_codes(
        user_id TEXT PRIMARY KEY REFERENCES users(id),
        code TEXT UNIQUE NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS referrals(
        id TEXT PRIMARY KEY,
        inviter_user_id TEXT NOT NULL REFERENCES users(id),
        invitee_user_id TEXT UNIQUE NOT NULL REFERENCES users(id),
        code TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        wechat_user_id TEXT,
        reward_inviter_micro_usd INTEGER NOT NULL DEFAULT 0,
        reward_invitee_days INTEGER NOT NULL DEFAULT 0,
        rewarded_at TEXT,
        activation_status TEXT NOT NULL DEFAULT 'pending',
        activation_rewarded_at TEXT,
        reward_inviter_days INTEGER NOT NULL DEFAULT 0,
        reward_inviter_tier TEXT,
        purchase_status TEXT NOT NULL DEFAULT 'pending',
        purchase_plan_tier TEXT,
        purchase_order_ref TEXT,
        reward_purchase_inviter_micro_usd INTEGER NOT NULL DEFAULT 0,
        reward_purchase_invitee_micro_usd INTEGER NOT NULL DEFAULT 0,
        purchase_rewarded_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS referrals_inviter ON referrals(inviter_user_id, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS referrals_wechat_rewarded ON referrals(wechat_user_id) WHERE wechat_user_id IS NOT NULL AND status='rewarded';
    `);

    // Smooth migration for existing databases created before two-stage referrals
    const existingCols = new Set(this.db.prepare('PRAGMA table_info(referrals)').all().map(c => c.name));
    for (const [col, def] of Object.entries({
      activation_status: "TEXT NOT NULL DEFAULT 'pending'",
      activation_rewarded_at: 'TEXT',
      reward_inviter_days: 'INTEGER NOT NULL DEFAULT 0',
      reward_inviter_tier: 'TEXT',
      purchase_status: "TEXT NOT NULL DEFAULT 'pending'",
      purchase_plan_tier: 'TEXT',
      purchase_order_ref: 'TEXT',
      reward_purchase_inviter_micro_usd: 'INTEGER NOT NULL DEFAULT 0',
      reward_purchase_invitee_micro_usd: 'INTEGER NOT NULL DEFAULT 0',
      purchase_rewarded_at: 'TEXT',
    })) {
      if (!existingCols.has(col)) this.db.exec(`ALTER TABLE referrals ADD COLUMN ${col} ${def}`);
    }

    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS referrals_wechat_purchase_rewarded
      ON referrals(wechat_user_id)
      WHERE wechat_user_id IS NOT NULL AND purchase_status='rewarded';
    `);

    // Backfill legacy rewarded rows into activation_status
    this.db.prepare(
      "UPDATE referrals SET activation_status='rewarded', activation_rewarded_at=COALESCE(activation_rewarded_at, rewarded_at) WHERE status='rewarded' AND activation_status='pending'"
    ).run();
    this.db.prepare(
      "UPDATE referrals SET activation_status=status WHERE status LIKE 'rejected_%' AND activation_status='pending'"
    ).run();
  }

  config() {
    const storedWechatDays = this.store.get('billing:wechat-trial-days');
    const naturalTrialDays = Number.isInteger(storedWechatDays) && storedWechatDays >= 0
      ? storedWechatDays
      : parseNonNegInt(this.env.PLATFORM_WECHAT_TRIAL_DAYS, DEFAULT_WECHAT_TRIAL_DAYS);
    const invitedTrialTotalDays = parseNonNegInt(
      this.env.PLATFORM_REFERRAL_INVITEE_TOTAL_DAYS ?? this.env.PLATFORM_REFERRAL_INVITEE_DAYS,
      DEFAULT_REFERRAL_INVITEE_TOTAL_DAYS
    );
    const inviteeBonusDays = Math.max(0, invitedTrialTotalDays - naturalTrialDays);
    const storedQuota = this.store.get('billing:quota-policy');
    const trialMaxCapUsd = storedQuota && typeof storedQuota.trialMaxWeeklyUsd === 'number' && storedQuota.trialMaxWeeklyUsd >= 0
      ? storedQuota.trialMaxWeeklyUsd
      : parseNonNegUsd(this.env.PLATFORM_TRIAL_MAX_WEEKLY_USD, DEFAULT_TRIAL_MAX_WEEKLY_USD);
    const minWechatTurns = parseNonNegInt(this.env.PLATFORM_REFERRAL_MIN_WECHAT_TURNS, DEFAULT_REFERRAL_MIN_WECHAT_TURNS);
    const inviterActivationDays = parseNonNegInt(this.env.PLATFORM_REFERRAL_INVITER_DAYS, DEFAULT_REFERRAL_INVITER_DAYS);
    const monthlyCap = Math.max(1, parseNonNegInt(this.env.PLATFORM_REFERRAL_MONTHLY_CAP, DEFAULT_REFERRAL_MONTHLY_CAP) || DEFAULT_REFERRAL_MONTHLY_CAP);
    const purchaseProUsd = parseNonNegUsd(this.env.PLATFORM_REFERRAL_PURCHASE_PRO_USD, DEFAULT_REFERRAL_PURCHASE_PRO_USD);
    const purchaseMaxUsd = parseNonNegUsd(this.env.PLATFORM_REFERRAL_PURCHASE_MAX_USD, DEFAULT_REFERRAL_PURCHASE_MAX_USD);
    const purchaseMonthlyCap = parseNonNegInt(this.env.PLATFORM_REFERRAL_PURCHASE_MONTHLY_CAP, DEFAULT_REFERRAL_PURCHASE_MONTHLY_CAP);
    return {
      naturalTrialDays,
      invitedTrialTotalDays,
      inviteeBonusDays,
      trialMaxCapUsd,
      minWechatTurns,
      inviterActivationDays,
      monthlyCap,
      purchaseProUsd,
      purchaseProMicroUsd: usdToMicro(purchaseProUsd),
      purchaseMaxUsd,
      purchaseMaxMicroUsd: usdToMicro(purchaseMaxUsd),
      purchaseMonthlyCap,
      // Legacy compatibility aliases
      inviteeDays: invitedTrialTotalDays,
      inviterUsd: purchaseMaxUsd,
      inviterMicroUsd: usdToMicro(purchaseMaxUsd),
    };
  }

  userWechatBinding(userId) {
    if (!userId) return null;
    for (const asst of this.store.assistants(userId)) {
      const binding = this.store.get(`assistant-binding:${asst.id}`);
      if (binding?.userId) return binding.userId;
    }
    return null;
  }

  countQualifyingWechatTurns(userId) {
    if (!userId) return 0;
    const row = this.db.prepare(`
      SELECT COUNT(*) AS n
      FROM jobs j
      JOIN assistants a ON a.id = j.assistant_id
      JOIN messages m ON m.id = j.message_id
      WHERE a.user_id = ?
        AND j.kind = 'chat'
        AND j.state = 'done'
        AND m.role = 'user'
        AND m.kind = 'chat'
        AND m.source = 'wechat'
    `).get(userId);
    return Number(row?.n) || 0;
  }

  pendingReferralFor(inviteeUserId) {
    if (!inviteeUserId) return null;
    return this.db.prepare(
      "SELECT * FROM referrals WHERE invitee_user_id=? AND activation_status='pending' AND status='pending'"
    ).get(inviteeUserId) || null;
  }

  referralForInvitee(inviteeUserId) {
    if (!inviteeUserId) return null;
    return this.db.prepare('SELECT * FROM referrals WHERE invitee_user_id=?').get(inviteeUserId) || null;
  }

  getOrCreateCode(userId) {
    const existing = this.db.prepare('SELECT code FROM referral_codes WHERE user_id=?').get(userId);
    if (existing) return existing.code;
    return this.store.tx(() => {
      const again = this.db.prepare('SELECT code FROM referral_codes WHERE user_id=?').get(userId);
      if (again) return again.code;
      const ts = nowIso();
      for (let i = 0; i < 10; i += 1) {
        const code = generateInviteCode();
        try {
          this.db.prepare('INSERT INTO referral_codes(user_id,code,created_at) VALUES(?,?,?)').run(userId, code, ts);
          return code;
        } catch {}
      }
      throw new AppError(500, '生成邀请码失败，请稍后重试');
    });
  }

  inspectCode(rawCode) {
    const code = normalizeInviteCode(rawCode);
    if (!code) return null;
    const row = this.db.prepare(`
      SELECT rc.code, rc.user_id, u.username, u.role
      FROM referral_codes rc
      JOIN users u ON u.id = rc.user_id
      WHERE rc.code=?
    `).get(code);
    if (!row || row.role === 'guest') return null;
    return {
      code: row.code,
      inviterUserId: row.user_id,
      inviterUsername: row.username,
    };
  }

  recordPendingReferral(inviteeUserId, rawCode) {
    const info = this.inspectCode(rawCode);
    if (!info) return null;
    if (info.inviterUserId === inviteeUserId) return null;
    return this.store.tx(() => {
      const existing = this.db.prepare('SELECT * FROM referrals WHERE invitee_user_id=?').get(inviteeUserId);
      if (existing) return existing;
      const id = randomUUID();
      const ts = nowIso();
      this.db.prepare(
        "INSERT INTO referrals(id,inviter_user_id,invitee_user_id,code,status,activation_status,purchase_status,created_at) VALUES(?,?,?,?,'pending','pending','pending',?)"
      ).run(id, info.inviterUserId, inviteeUserId, info.code, ts);
      this.store.audit(inviteeUserId, 'referral-bound', `${info.code}:${info.inviterUserId}`);
      return this.db.prepare('SELECT * FROM referrals WHERE id=?').get(id);
    });
  }

  // Stage 1: Invitee binds a fresh WeChat + completes >= minWechatTurns real WeChat chat turns.
  // Rewards:
  //   - Invitee: upgraded/extended to total 7 days trial_max (+4 days on top of natural 3-day WeChat trial; in-app only, $20 cap)
  //   - Inviter: +5 days membership extension (extends paid Pro/Max if active, otherwise grants 5 days in-app trial_max)
  tryFulfillActivation(engine, inviteeUserId, { wechatUserId = null, now = Date.now() } = {}) {
    if (!inviteeUserId) return { rewarded: false, reason: 'no_user' };
    const invitee = this.store.user(inviteeUserId);
    if (!invitee || invitee.role === 'guest') return { rewarded: false, reason: 'guest' };
    if (engine.emailConfigured && !invitee.email) return { rewarded: false, reason: 'email_required' };

    const resolvedWxId = wechatUserId || this.userWechatBinding(inviteeUserId);
    if (!resolvedWxId) return { rewarded: false, reason: 'wechat_required' };

    const cfg = this.config();
    const turns = this.countQualifyingWechatTurns(inviteeUserId);
    if (turns < cfg.minWechatTurns) {
      return { rewarded: false, reason: 'turns_required', turns, required: cfg.minWechatTurns };
    }

    const { monthStart } = shanghaiBoundaries(now);
    const outcome = this.store.tx(() => {
      const ref = this.db.prepare(
        "SELECT * FROM referrals WHERE invitee_user_id=? AND activation_status='pending' AND status='pending'"
      ).get(inviteeUserId);
      if (!ref) return { rewarded: false, reason: 'no_pending_referral' };

      // Anti-abuse 1: same WeChat account can only trigger activation reward once across all accounts
      const wxDup = this.db.prepare(
        "SELECT id FROM referrals WHERE wechat_user_id=? AND (activation_status='rewarded' OR status='rewarded')"
      ).get(resolvedWxId);
      if (wxDup) {
        this.db.prepare(
          "UPDATE referrals SET status='rejected_duplicate_wechat', activation_status='rejected_duplicate_wechat', wechat_user_id=? WHERE id=?"
        ).run(resolvedWxId, ref.id);
        return { rewarded: false, reason: 'duplicate_wechat' };
      }

      // Anti-abuse 2: inviter must also be a formal user with WeChat bound, and not the same WeChat human
      const inviter = this.store.user(ref.inviter_user_id);
      if (!inviter || inviter.role === 'guest') {
        return { rewarded: false, reason: 'inviter_ineligible' };
      }
      const inviterWxId = this.userWechatBinding(ref.inviter_user_id);
      if (!inviterWxId) {
        return { rewarded: false, reason: 'inviter_wechat_required' };
      }
      if (inviterWxId === resolvedWxId) {
        this.db.prepare(
          "UPDATE referrals SET status='rejected_self_wechat', activation_status='rejected_self_wechat', wechat_user_id=? WHERE id=?"
        ).run(resolvedWxId, ref.id);
        return { rewarded: false, reason: 'self_wechat' };
      }

      // Check inviter Stage-1 monthly cap
      const inviterMonthCount = this.db.prepare(
        "SELECT COUNT(*) AS n FROM referrals WHERE inviter_user_id=? AND activation_status='rewarded' AND reward_inviter_days>0 AND COALESCE(activation_rewarded_at, rewarded_at)>=?"
      ).get(ref.inviter_user_id, monthStart).n;
      const grantInviterDays = inviterMonthCount < cfg.monthlyCap ? cfg.inviterActivationDays : 0;

      // Determine invitee bonus days: if natural WeChat bind trial was already granted, add the +4d delta (total 7d);
      // otherwise grant the full invitedTrialTotalDays (7d).
      const hasNaturalTrial = engine.payments.hasReceivedWechatTrial(inviteeUserId, resolvedWxId);
      const inviteeGrantDays = hasNaturalTrial ? cfg.inviteeBonusDays : cfg.invitedTrialTotalDays;

      let inviteeApplied = null;
      if (inviteeGrantDays > 0) {
        inviteeApplied = engine.payments.applyMembershipInTx(inviteeUserId, inviteeGrantDays, {
          tier: 'trial_max',
          kind: 'referral_bonus',
          refId: `referral-invitee:${ref.id}`,
          note: hasNaturalTrial
            ? `好友邀请激活加赠：额外 +${inviteeGrantDays} 天 Max 体验会员（累计 ${cfg.invitedTrialTotalDays} 天，仅限 wxbot 站内，封顶 ${formatUsd(cfg.trialMaxCapUsd)}）`
            : `好友邀请新人礼：赠送 ${inviteeGrantDays} 天 Max 体验会员（仅限 wxbot 站内，封顶 ${formatUsd(cfg.trialMaxCapUsd)}）`,
          meta: { referralId: ref.id, inviterUserId: ref.inviter_user_id, stage: 'activation', externalApiKeyAllowed: false },
          now,
        });
      }

      let inviterApplied = null;
      if (grantInviterDays > 0) {
        const inviterWallet = engine.payments.ensureWallet(ref.inviter_user_id);
        const inviterCurTier = engine.payments.activeTierOf(inviterWallet, now);
        const isPaidInviter = inviterCurTier === 'pro' || inviterCurTier === 'max';
        const inviterTargetTier = isPaidInviter ? inviterCurTier : 'trial_max';
        inviterApplied = engine.payments.applyMembershipInTx(ref.inviter_user_id, grantInviterDays, {
          tier: inviterTargetTier,
          kind: 'referral_activation_reward',
          refId: `referral-inviter-act:${ref.id}`,
          note: isPaidInviter
            ? `邀请好友激活奖励（${invitee.username} 已在微信完成 ${turns} 轮对话）：${PLAN_TIER_LABELS[inviterTargetTier]} 顺延 +${grantInviterDays} 天`
            : `邀请好友激活奖励（${invitee.username} 已在微信完成 ${turns} 轮对话）：赠送 +${grantInviterDays} 天 Max 体验会员（仅限 wxbot 站内，封顶 ${formatUsd(cfg.trialMaxCapUsd)}）`,
          meta: { referralId: ref.id, inviteeUserId, stage: 'activation', turns },
          now,
        });
      }

      const ts = nowIso();
      const updated = this.db.prepare(`
        UPDATE referrals
        SET status='rewarded',
            activation_status='rewarded',
            wechat_user_id=?,
            reward_invitee_days=?,
            reward_inviter_days=?,
            reward_inviter_tier=?,
            activation_rewarded_at=?,
            rewarded_at=?
        WHERE id=? AND activation_status='pending'
      `).run(
        resolvedWxId,
        inviteeGrantDays,
        grantInviterDays,
        inviterApplied?.planTier || null,
        ts,
        ts,
        ref.id
      );
      if (updated.changes !== 1) return { rewarded: false, reason: 'race' };

      this.store.audit(
        ref.inviter_user_id,
        'referral-activation-rewarded',
        `${ref.id}:inviter+${grantInviterDays}d(${inviterApplied?.planTier || 'capped'}):invitee+${inviteeGrantDays}d(${inviteeApplied?.planTier || 'none'})`
      );
      return {
        rewarded: true,
        stage: 'activation',
        referralId: ref.id,
        inviterUserId: ref.inviter_user_id,
        inviteeUserId,
        inviteeUsername: invitee.username,
        inviterDays: grantInviterDays,
        inviterTier: inviterApplied?.planTier || null,
        inviterTierLabel: inviterApplied?.planTier ? PLAN_TIER_LABELS[inviterApplied.planTier] : null,
        inviterRemainingDays: inviterApplied?.remainingDays || 0,
        inviteeDays: inviteeGrantDays,
        inviteeTotalDays: cfg.invitedTrialTotalDays,
        inviteeTier: inviteeApplied?.planTier || null,
        inviteeRemainingDays: inviteeApplied?.remainingDays || 0,
        trialCapUsd: cfg.trialMaxCapUsd,
        turns,
        capped: grantInviterDays === 0,
        // Legacy compatibility field
        inviterUsd: 0,
      };
    });

    if (outcome.rewarded && engine.notifyReferralRewarded) {
      try { engine.notifyReferralRewarded(outcome); } catch {}
    }
    return outcome;
  }

  // Backwards-compatible alias
  tryFulfillReferral(engine, inviteeUserId, opts = {}) {
    return this.tryFulfillActivation(engine, inviteeUserId, opts);
  }

  // Stage 2: Invitee completes their FIRST paid Pro (¥29) or Max (¥60) monthly pass purchase/redemption.
  // Rewards: BOTH inviter and invitee receive permanent top-up ($8 for Pro, $15 for Max; syncs to Sub2API balance).
  tryFulfillPurchase(engine, inviteeUserId, { planTier, orderRef = '', now = Date.now() } = {}) {
    if (!inviteeUserId) return { rewarded: false, reason: 'no_user' };
    if (planTier !== 'pro' && planTier !== 'max') return { rewarded: false, reason: 'not_paid_membership' };
    const invitee = this.store.user(inviteeUserId);
    if (!invitee || invitee.role === 'guest') return { rewarded: false, reason: 'guest' };

    const cfg = this.config();
    const rewardUsd = planTier === 'max' ? cfg.purchaseMaxUsd : cfg.purchaseProUsd;
    const rewardMicroUsd = usdToMicro(rewardUsd);
    if (rewardMicroUsd <= 0) return { rewarded: false, reason: 'disabled' };

    const { monthStart } = shanghaiBoundaries(now);
    const resolvedWxId = this.userWechatBinding(inviteeUserId);

    const outcome = this.store.tx(() => {
      const ref = this.db.prepare(
        "SELECT * FROM referrals WHERE invitee_user_id=? AND purchase_status='pending'"
      ).get(inviteeUserId);
      if (!ref) return { rewarded: false, reason: 'no_pending_purchase_referral' };
      if (String(ref.status || '').startsWith('rejected_') || String(ref.activation_status || '').startsWith('rejected_')) {
        return { rewarded: false, reason: 'referral_rejected' };
      }

      const inviter = this.store.user(ref.inviter_user_id);
      if (!inviter || inviter.role === 'guest') return { rewarded: false, reason: 'inviter_ineligible' };

      const effectiveWxId = ref.wechat_user_id || resolvedWxId || null;
      const inviterWxId = this.userWechatBinding(ref.inviter_user_id);
      if (effectiveWxId && inviterWxId && effectiveWxId === inviterWxId) {
        return { rewarded: false, reason: 'self_wechat' };
      }
      if (effectiveWxId) {
        const dupPurchaseWx = this.db.prepare(
          "SELECT id FROM referrals WHERE wechat_user_id=? AND purchase_status='rewarded'"
        ).get(effectiveWxId);
        if (dupPurchaseWx) return { rewarded: false, reason: 'duplicate_wechat_purchase' };
      }

      const inviterMonthPurchased = cfg.purchaseMonthlyCap > 0
        ? this.db.prepare(
          "SELECT COUNT(*) AS n FROM referrals WHERE inviter_user_id=? AND purchase_status='rewarded' AND reward_purchase_inviter_micro_usd>0 AND purchase_rewarded_at>=?"
        ).get(ref.inviter_user_id, monthStart).n
        : 0;
      const grantInviterMicro = (cfg.purchaseMonthlyCap === 0 || inviterMonthPurchased < cfg.purchaseMonthlyCap) ? rewardMicroUsd : 0;
      const grantInviteeMicro = rewardMicroUsd;

      const planLabel = PLAN_TIER_LABELS[planTier] || planTier;
      const ts = nowIso();
      const updated = this.db.prepare(`
        UPDATE referrals
        SET purchase_status='rewarded',
            purchase_plan_tier=?,
            purchase_order_ref=?,
            wechat_user_id=COALESCE(wechat_user_id, ?),
            reward_purchase_inviter_micro_usd=?,
            reward_purchase_invitee_micro_usd=?,
            purchase_rewarded_at=?
        WHERE id=? AND purchase_status='pending'
      `).run(planTier, String(orderRef || ''), effectiveWxId, grantInviterMicro, grantInviteeMicro, ts, ref.id);
      if (updated.changes !== 1) return { rewarded: false, reason: 'race' };

      if (grantInviterMicro > 0) {
        engine.payments.applyTopupInTx(ref.inviter_user_id, grantInviterMicro, {
          kind: 'referral_purchase_reward',
          refId: `referral-purchase-inviter:${ref.id}`,
          note: `好友首充成交奖（${invitee.username} 首次开通${planLabel}）：+${formatUsd(rewardUsd)} 永久加油包`,
          meta: { referralId: ref.id, inviteeUserId, planTier, orderRef, stage: 'purchase' },
        });
      }
      if (grantInviteeMicro > 0) {
        engine.payments.applyTopupInTx(inviteeUserId, grantInviteeMicro, {
          kind: 'referral_purchase_reward',
          refId: `referral-purchase-invitee:${ref.id}`,
          note: `受邀首充加赠（首次开通${planLabel}）：+${formatUsd(rewardUsd)} 永久加油包`,
          meta: { referralId: ref.id, inviterUserId: ref.inviter_user_id, planTier, orderRef, stage: 'purchase' },
        });
      }

      this.store.audit(
        ref.inviter_user_id,
        'referral-purchase-rewarded',
        `${ref.id}:${planTier}:inviter+$${microToUsd(grantInviterMicro, 2)}:invitee+$${microToUsd(grantInviteeMicro, 2)}`
      );
      return {
        rewarded: true,
        stage: 'purchase',
        referralId: ref.id,
        inviterUserId: ref.inviter_user_id,
        inviteeUserId,
        inviteeUsername: invitee.username,
        planTier,
        planLabel,
        inviterUsd: microToUsd(grantInviterMicro, 2),
        inviteeUsd: microToUsd(grantInviteeMicro, 2),
        capped: grantInviterMicro === 0,
      };
    });

    if (outcome.rewarded && engine.notifyReferralPurchaseRewarded) {
      try { engine.notifyReferralPurchaseRewarded(outcome); } catch {}
    }
    return outcome;
  }

  buildShareText(code, inviteUrl, cfg = this.config()) {
    return [
      `推荐我一直在用的微信 AI 助手，直接在微信里就能用旗舰大模型查资料、读文档、写代码、设定时提醒，不用折腾 API。`,
      `点我专属链接注册并绑定微信，在微信里聊满 ${cfg.minWechatTurns} 轮立享 ${cfg.invitedTrialTotalDays} 天 Max 旗舰体验（$${cfg.trialMaxCapUsd} 站内额度），首充月卡双方最高再各得 $${cfg.purchaseMaxUsd} 永久加油包：`,
      inviteUrl,
      `（也可在注册页填写邀请码：${code}）`,
    ].join('\n');
  }

  userSummary(user, publicUrl = '') {
    const cfg = this.config();
    if (!user || user.role === 'guest') {
      return { eligible: false, reason: '绑定正式账号后即可获取专属邀请链接', config: cfg };
    }
    const code = this.getOrCreateCode(user.id);
    const slug = inviteCodeSlug(code);
    const base = String(publicUrl || '').replace(/\/+$/, '');
    const inviteUrl = base ? `${base}/c/${encodeURIComponent(slug)}` : `/c/${encodeURIComponent(slug)}`;
    const wechatBound = Boolean(this.userWechatBinding(user.id));
    const { monthStart } = shanghaiBoundaries();
    const agg = this.db.prepare(`
      SELECT
        COUNT(*) AS totalInvited,
        SUM(CASE WHEN activation_status='rewarded' THEN 1 ELSE 0 END) AS rewardedCount,
        SUM(CASE WHEN purchase_status='rewarded' THEN 1 ELSE 0 END) AS purchasedCount,
        SUM(CASE WHEN activation_status='pending' THEN 1 ELSE 0 END) AS pendingCount,
        COALESCE(SUM(CASE WHEN activation_status='rewarded' THEN reward_inviter_days ELSE 0 END), 0) AS totalRewardDays,
        COALESCE(SUM(CASE WHEN status='rewarded' THEN reward_inviter_micro_usd ELSE 0 END), 0)
          + COALESCE(SUM(CASE WHEN purchase_status='rewarded' THEN reward_purchase_inviter_micro_usd ELSE 0 END), 0) AS totalRewardMicroUsd,
        SUM(CASE WHEN activation_status='rewarded' AND reward_inviter_days>0 AND COALESCE(activation_rewarded_at, rewarded_at)>=? THEN 1 ELSE 0 END) AS monthRewardedCount
      FROM referrals WHERE inviter_user_id=?
    `).get(monthStart, user.id);

    const recent = this.db.prepare(`
      SELECT r.status, r.activation_status, r.purchase_status, r.purchase_plan_tier,
             r.reward_inviter_micro_usd, r.reward_inviter_days, r.reward_inviter_tier,
             r.reward_purchase_inviter_micro_usd, r.rewarded_at, r.activation_rewarded_at,
             r.purchase_rewarded_at, r.created_at, r.invitee_user_id, u.username
      FROM referrals r
      JOIN users u ON u.id = r.invitee_user_id
      WHERE r.inviter_user_id=?
      ORDER BY r.created_at DESC LIMIT 10
    `).all(user.id).map(r => {
      const wechatLinked = Boolean(this.userWechatBinding(r.invitee_user_id));
      const turns = r.activation_status === 'pending' && wechatLinked ? this.countQualifyingWechatTurns(r.invitee_user_id) : null;
      return {
        username: r.username,
        status: r.status,
        activationStatus: r.activation_status,
        purchaseStatus: r.purchase_status,
        purchasePlanTier: r.purchase_plan_tier || null,
        inviteeWechatBound: wechatLinked,
        inviteeTurns: turns,
        rewardDays: Number(r.reward_inviter_days) || 0,
        rewardTier: r.reward_inviter_tier || null,
        rewardUsd: microToUsd((Number(r.reward_inviter_micro_usd) || 0) + (Number(r.reward_purchase_inviter_micro_usd) || 0), 2),
        purchaseRewardUsd: microToUsd(Number(r.reward_purchase_inviter_micro_usd) || 0, 2),
        rewardedAt: r.activation_rewarded_at || r.rewarded_at || null,
        purchaseRewardedAt: r.purchase_rewarded_at || null,
        createdAt: r.created_at,
      };
    });

    return {
      eligible: true,
      wechatBound,
      code,
      inviteUrl,
      shareText: this.buildShareText(code, inviteUrl, cfg),
      totalInvited: Number(agg.totalInvited) || 0,
      rewardedCount: Number(agg.rewardedCount) || 0,
      purchasedCount: Number(agg.purchasedCount) || 0,
      pendingCount: Number(agg.pendingCount) || 0,
      monthRewardedCount: Number(agg.monthRewardedCount) || 0,
      monthlyCap: cfg.monthlyCap,
      totalRewardDays: Number(agg.totalRewardDays) || 0,
      totalRewardUsd: microToUsd(Number(agg.totalRewardMicroUsd) || 0, 2),
      config: cfg,
      recent,
    };
  }

  adminSummary() {
    const agg = this.db.prepare(`
      SELECT
        COUNT(*) AS totalInvited,
        SUM(CASE WHEN activation_status='rewarded' THEN 1 ELSE 0 END) AS rewardedCount,
        SUM(CASE WHEN purchase_status='rewarded' THEN 1 ELSE 0 END) AS purchasedCount,
        SUM(CASE WHEN activation_status='pending' THEN 1 ELSE 0 END) AS pendingCount,
        COALESCE(SUM(CASE WHEN status='rewarded' THEN reward_inviter_micro_usd ELSE 0 END), 0)
          + COALESCE(SUM(CASE WHEN purchase_status='rewarded' THEN reward_purchase_inviter_micro_usd + reward_purchase_invitee_micro_usd ELSE 0 END), 0) AS totalRewardMicroUsd,
        COALESCE(SUM(CASE WHEN activation_status='rewarded' THEN reward_invitee_days + reward_inviter_days ELSE 0 END), 0) AS totalTrialDays
      FROM referrals
    `).get();
    const trials = this.db.prepare('SELECT COUNT(*) AS n FROM wechat_trial_grants').get();
    return {
      totalInvited: Number(agg.totalInvited) || 0,
      rewardedCount: Number(agg.rewardedCount) || 0,
      purchasedCount: Number(agg.purchasedCount) || 0,
      pendingCount: Number(agg.pendingCount) || 0,
      totalRewardUsd: microToUsd(Number(agg.totalRewardMicroUsd) || 0, 2),
      totalTrialDays: Number(agg.totalTrialDays) || 0,
      wechatTrialsGranted: Number(trials?.n) || 0,
      config: this.config(),
    };
  }
}
