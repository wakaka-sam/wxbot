import { randomBytes, randomUUID } from 'node:crypto';
import { AppError } from './store.js';
import { MICRO_USD_PER_USD, formatUsd, microToUsd, shanghaiBoundaries, usdToMicro } from './credits.js';

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const nowIso = () => new Date().toISOString();

export const DEFAULT_REFERRAL_INVITER_USD = 3.00;
export const DEFAULT_REFERRAL_INVITEE_DAYS = 3;
export const DEFAULT_REFERRAL_MONTHLY_CAP = 10;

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
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS referrals_inviter ON referrals(inviter_user_id, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS referrals_wechat_rewarded ON referrals(wechat_user_id) WHERE wechat_user_id IS NOT NULL AND status='rewarded';
    `);
  }

  config() {
    const inviterUsd = Math.max(0, Number(this.env.PLATFORM_REFERRAL_INVITER_USD ?? DEFAULT_REFERRAL_INVITER_USD) || DEFAULT_REFERRAL_INVITER_USD);
    const inviteeDays = Math.max(0, Math.floor(Number(this.env.PLATFORM_REFERRAL_INVITEE_DAYS ?? DEFAULT_REFERRAL_INVITEE_DAYS) || DEFAULT_REFERRAL_INVITEE_DAYS));
    const monthlyCap = Math.max(1, Math.floor(Number(this.env.PLATFORM_REFERRAL_MONTHLY_CAP ?? DEFAULT_REFERRAL_MONTHLY_CAP) || DEFAULT_REFERRAL_MONTHLY_CAP));
    return {
      inviterUsd,
      inviterMicroUsd: usdToMicro(inviterUsd),
      inviteeDays,
      monthlyCap,
    };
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
        "INSERT INTO referrals(id,inviter_user_id,invitee_user_id,code,status,created_at) VALUES(?,?,?,?,'pending',?)"
      ).run(id, info.inviterUserId, inviteeUserId, info.code, ts);
      this.store.audit(inviteeUserId, 'referral-bound', `${info.code}:${info.inviterUserId}`);
      return this.db.prepare('SELECT * FROM referrals WHERE id=?').get(id);
    });
  }

  tryFulfillReferral(engine, inviteeUserId, { wechatUserId = null, now = Date.now() } = {}) {
    if (!inviteeUserId) return { rewarded: false, reason: 'no_user' };
    const invitee = this.store.user(inviteeUserId);
    if (!invitee || invitee.role === 'guest') return { rewarded: false, reason: 'guest' };
    if (engine.emailConfigured && !invitee.email) return { rewarded: false, reason: 'email_required' };

    // Resolve WeChat binding if not passed directly
    let resolvedWxId = wechatUserId;
    if (!resolvedWxId) {
      const asst = this.store.assistants(inviteeUserId)[0];
      const binding = asst && this.store.get(`assistant-binding:${asst.id}`);
      resolvedWxId = binding?.userId || null;
    }
    if (!resolvedWxId) return { rewarded: false, reason: 'wechat_required' };

    const cfg = this.config();
    const { monthStart } = shanghaiBoundaries(now);

    const outcome = this.store.tx(() => {
      const ref = this.db.prepare("SELECT * FROM referrals WHERE invitee_user_id=? AND status='pending'").get(inviteeUserId);
      if (!ref) return { rewarded: false, reason: 'no_pending_referral' };

      // Anti-abuse: same WeChat account can only trigger referral reward once
      const wxDup = this.db.prepare("SELECT id FROM referrals WHERE wechat_user_id=? AND status='rewarded'").get(resolvedWxId);
      if (wxDup) {
        this.db.prepare("UPDATE referrals SET status='rejected_duplicate_wechat',wechat_user_id=? WHERE id=?").run(resolvedWxId, ref.id);
        return { rewarded: false, reason: 'duplicate_wechat' };
      }

      // Check inviter monthly reward cap
      const inviterMonthCount = this.db.prepare(
        "SELECT COUNT(*) n FROM referrals WHERE inviter_user_id=? AND status='rewarded' AND rewarded_at>=?"
      ).get(ref.inviter_user_id, monthStart).n;
      const grantInviterMicro = inviterMonthCount < cfg.monthlyCap ? cfg.inviterMicroUsd : 0;

      const ts = nowIso();
      const updated = this.db.prepare(
        "UPDATE referrals SET status='rewarded',wechat_user_id=?,reward_inviter_micro_usd=?,reward_invitee_days=?,rewarded_at=? WHERE id=? AND status='pending'"
      ).run(resolvedWxId, grantInviterMicro, cfg.inviteeDays, ts, ref.id);
      if (updated.changes !== 1) return { rewarded: false, reason: 'race' };

      if (cfg.inviteeDays > 0) {
        engine.payments.applyMembershipInTx(inviteeUserId, cfg.inviteeDays, {
          tier: 'pro',
          kind: 'referral_bonus',
          refId: `referral-invitee:${ref.id}`,
          note: `好友邀请新人礼：赠送 ${cfg.inviteeDays} 天标准月卡 Pro 体验`,
          meta: { referralId: ref.id, inviterUserId: ref.inviter_user_id },
          now,
        });
      }

      if (grantInviterMicro > 0) {
        engine.payments.applyTopupInTx(ref.inviter_user_id, grantInviterMicro, {
          kind: 'referral_reward',
          refId: `referral-inviter:${ref.id}`,
          note: `邀请好友奖励（${invitee.username} 已连接微信）：+${formatUsd(cfg.inviterUsd)} 永久加油包`,
          meta: { referralId: ref.id, inviteeUserId },
        });
      }

      this.store.audit(ref.inviter_user_id, 'referral-rewarded', `${ref.id}:inviter+$${microToUsd(grantInviterMicro, 2)}:invitee+${cfg.inviteeDays}d`);
      return {
        rewarded: true,
        referralId: ref.id,
        inviterUserId: ref.inviter_user_id,
        inviteeUserId,
        inviteeUsername: invitee.username,
        inviterMicroUsd: grantInviterMicro,
        inviterUsd: microToUsd(grantInviterMicro, 2),
        inviteeDays: cfg.inviteeDays,
        capped: grantInviterMicro === 0,
      };
    });

    if (outcome.rewarded && engine.notifyReferralRewarded) {
      try { engine.notifyReferralRewarded(outcome); } catch {}
    }
    return outcome;
  }

  userSummary(user, publicUrl = '') {
    const cfg = this.config();
    if (!user || user.role === 'guest') {
      return { eligible: false, reason: '绑定正式账号后即可获取专属邀请链接', config: cfg };
    }
    const code = this.getOrCreateCode(user.id);
    const base = String(publicUrl || '').replace(/\/+$/, '');
    const inviteUrl = base ? `${base}/register?ref=${encodeURIComponent(code)}` : `/register?ref=${encodeURIComponent(code)}`;
    const { monthStart } = shanghaiBoundaries();
    const agg = this.db.prepare(`
      SELECT
        COUNT(*) AS totalInvited,
        SUM(CASE WHEN status='rewarded' THEN 1 ELSE 0 END) AS rewardedCount,
        SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pendingCount,
        COALESCE(SUM(CASE WHEN status='rewarded' THEN reward_inviter_micro_usd ELSE 0 END), 0) AS totalRewardMicroUsd,
        SUM(CASE WHEN status='rewarded' AND rewarded_at>=? THEN 1 ELSE 0 END) AS monthRewardedCount
      FROM referrals WHERE inviter_user_id=?
    `).get(monthStart, user.id);
    const recent = this.db.prepare(`
      SELECT r.status, r.reward_inviter_micro_usd, r.rewarded_at, r.created_at, u.username
      FROM referrals r
      JOIN users u ON u.id = r.invitee_user_id
      WHERE r.inviter_user_id=?
      ORDER BY r.created_at DESC LIMIT 10
    `).all(user.id).map(r => ({
      username: r.username,
      status: r.status,
      rewardUsd: microToUsd(Number(r.reward_inviter_micro_usd) || 0, 2),
      rewardedAt: r.rewarded_at || null,
      createdAt: r.created_at,
    }));
    return {
      eligible: true,
      code,
      inviteUrl,
      totalInvited: Number(agg.totalInvited) || 0,
      rewardedCount: Number(agg.rewardedCount) || 0,
      pendingCount: Number(agg.pendingCount) || 0,
      monthRewardedCount: Number(agg.monthRewardedCount) || 0,
      monthlyCap: cfg.monthlyCap,
      totalRewardUsd: microToUsd(Number(agg.totalRewardMicroUsd) || 0, 2),
      config: cfg,
      recent,
    };
  }

  adminSummary() {
    const agg = this.db.prepare(`
      SELECT
        COUNT(*) AS totalInvited,
        SUM(CASE WHEN status='rewarded' THEN 1 ELSE 0 END) AS rewardedCount,
        SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pendingCount,
        COALESCE(SUM(CASE WHEN status='rewarded' THEN reward_inviter_micro_usd ELSE 0 END), 0) AS totalRewardMicroUsd,
        COALESCE(SUM(CASE WHEN status='rewarded' THEN reward_invitee_days ELSE 0 END), 0) AS totalTrialDays
      FROM referrals
    `).get();
    return {
      totalInvited: Number(agg.totalInvited) || 0,
      rewardedCount: Number(agg.rewardedCount) || 0,
      pendingCount: Number(agg.pendingCount) || 0,
      totalRewardUsd: microToUsd(Number(agg.totalRewardMicroUsd) || 0, 2),
      totalTrialDays: Number(agg.totalTrialDays) || 0,
      config: this.config(),
    };
  }
}
