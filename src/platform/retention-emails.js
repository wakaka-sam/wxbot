import { formatUsd, shanghaiBoundaries, summarizeAssistantCredits } from './credits.js';

const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const nowIso = () => new Date().toISOString();

function escHtml(text) {
  return String(text || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export class RetentionMailer {
  constructor(store, { mailer, publicUrl = '', env = process.env } = {}) {
    this.store = store;
    this.db = store.db;
    this.mailer = mailer;
    this.publicUrl = String(publicUrl || '').replace(/\/+$/, '');
    this.env = env;
    this.lastTickAt = 0;
    this.running = false;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS email_dispatch_log(
        dedupe_key TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        email TEXT NOT NULL,
        sent_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS email_dispatch_user ON email_dispatch_log(user_id, sent_at DESC);
    `);
  }

  enabled() {
    if (!this.mailer?.configured) return false;
    const raw = String(this.env.PLATFORM_RETENTION_EMAILS ?? 'auto').trim().toLowerCase();
    if (['0', 'false', 'off', 'no'].includes(raw)) return false;
    if (['1', 'true', 'on', 'yes'].includes(raw)) return true;
    // In automated tests (no real SMTP host unless explicitly enabled), keep auto off unless real SMTP is configured
    return Boolean(this.env.PLATFORM_SMTP_HOST);
  }

  alreadySent(dedupeKey) {
    return Boolean(this.db.prepare('SELECT 1 FROM email_dispatch_log WHERE dedupe_key=?').get(dedupeKey));
  }

  markSent(dedupeKey, userId, kind, email) {
    this.db.prepare(
      'INSERT OR IGNORE INTO email_dispatch_log(dedupe_key,user_id,kind,email,sent_at) VALUES(?,?,?,?,?)'
    ).run(dedupeKey, userId, kind, email, nowIso());
  }

  async sendTracked({ dedupeKey, userId, kind, email, subject, heading, bodyLines, ctaText, ctaUrl }) {
    if (!email || this.alreadySent(dedupeKey)) return false;
    // Claim dedupe key before SMTP send to prevent double sends across concurrent ticks
    this.markSent(dedupeKey, userId, kind, email);
    const text = [
      ...bodyLines,
      ...(ctaUrl ? ['', `${ctaText || '立即前往'}：${ctaUrl}`] : []),
      '',
      '— ClawBot 私人助手',
    ].join('\n');
    const bodyHtml = bodyLines.map(line => `<p style="margin:0 0 12px;font-size:14px;line-height:1.7;">${escHtml(line)}</p>`).join('');
    try {
      await this.mailer.sendBrandedEmail({
        to: email,
        subject,
        heading,
        bodyText: text,
        bodyHtml,
        ctaText,
        ctaUrl,
        footer: '此邮件由 ClawBot 自动发送，如需退订或反馈可在助手内发送 /feedback 告知我们。',
      });
      this.store.audit(userId, `retention-email-${kind}`, email);
      return true;
    } catch {
      // Remove claim so next tick can retry transient SMTP error
      this.db.prepare('DELETE FROM email_dispatch_log WHERE dedupe_key=?').run(dedupeKey);
      return false;
    }
  }

  async tick(engine, now = Date.now(), { force = false } = {}) {
    if (!force && !this.enabled()) return { sent: 0, skipped: true };
    if (this.running) return { sent: 0, skipped: true };
    if (!force && now - this.lastTickAt < 15 * 60 * 1000) return { sent: 0, skipped: true };
    this.running = true;
    this.lastTickAt = now;
    let sent = 0;

    try {
      const shDate = new Date(now + SHANGHAI_OFFSET_MS);
      const shHour = shDate.getUTCHours();
      const shDow = shDate.getUTCDay(); // 1 = Monday
      const { monthKey, weekKey } = shanghaiBoundaries(now);
      const users = this.store.users().filter(u => u.role === 'user' && u.email);
      const assistantsByUser = new Map(this.store.assistants().map(a => [a.user_id, a]));
      const statsByAssistant = new Map(this.store.conversationStats().map(s => [s.assistant_id, s]));
      const walletsByUser = engine.payments.walletSummariesByUser(users, now);
      const billingPageUrl = this.publicUrl ? `${this.publicUrl}/billing` : '';
      const homeUrl = this.publicUrl ? `${this.publicUrl}/` : '';

      for (const u of users) {
        if (sent >= 20) break; // gentle per-tick batch cap
        const w = walletsByUser.get(u.id);
        const asst = assistantsByUser.get(u.id);

        // 1. Membership expiring reminder (3 days before & final day)
        if (w?.active && !w.exempt && w.planExpiresAt) {
          const expDay = new Date(w.planExpiresAt + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
          if (w.remainingDays <= 3 && w.remainingDays > 1) {
            const ok = await this.sendTracked({
              dedupeKey: `expiry_3d:${u.id}:${expDay}`,
              userId: u.id,
              kind: 'expiry_3d',
              email: u.email,
              subject: `【ClawBot】你的${w.tierLabel}将在 ${w.remainingDays} 天后到期`,
              heading: '月卡即将到期提醒',
              bodyLines: [
                `你好 ${u.username}：`,
                `你的「${w.tierLabel}」将于 ${w.planExpiresLabel}（北京时间）到期，目前还剩 ${w.remainingDays} 天。`,
                '到期后账号将自动恢复为免费版（每日 $1.00 额度，仅限 GPT-6 Luna），历史对话、文件与定时任务均完整保留。',
                '如需无缝续期保留高阶模型与每周大额度，可在闲鱼购买兑换码后发送 /redeem 兑换，或在工作台充值页一键续期。',
              ],
              ctaText: '前往续费 / 兑换月卡',
              ctaUrl: billingPageUrl,
            });
            if (ok) sent += 1;
          } else if (w.remainingDays <= 1) {
            const ok = await this.sendTracked({
              dedupeKey: `expiry_1d:${u.id}:${expDay}`,
              userId: u.id,
              kind: 'expiry_1d',
              email: u.email,
              subject: `【ClawBot】最后提醒：你的${w.tierLabel}即将到期`,
              heading: '月卡最后 24 小时提醒',
              bodyLines: [
                `你好 ${u.username}：`,
                `你的「${w.tierLabel}」将于 ${w.planExpiresLabel}（北京时间）到期。`,
                '现在续费将自动顺延 30 天，不中断已配置的高阶模型与自动任务。',
              ],
              ctaText: '立即续期 30 天',
              ctaUrl: billingPageUrl,
            });
            if (ok) sent += 1;
          }
        }

        // 2. Weekly value digest (Monday 09:00–12:00 CST for active users)
        if (asst && (force || (shDow === 1 && shHour >= 9 && shHour < 12))) {
          const prevWeekStart = new Date(now - 7 * DAY_MS).toISOString();
          const prevTurns = this.db.prepare(
            'SELECT COUNT(*) n FROM token_usage WHERE assistant_id=? AND created_at>=?'
          ).get(asst.id, prevWeekStart).n;
          if (prevTurns > 0) {
            const summary = engine.assistantCreditsFor ? engine.assistantCreditsFor(asst.id, { now }) : summarizeAssistantCredits(this.store.db, asst.id, { now });
            const q = engine.quotaForUser(u, now);
            const topModel = summary.monthByModel[0]?.model || 'gpt-6-luna';
            const ok = await this.sendTracked({
              dedupeKey: `weekly_digest:${u.id}:${weekKey}`,
              userId: u.id,
              kind: 'weekly_digest',
              email: u.email,
              subject: `【ClawBot】你的本周助手账单：本月已用 ${formatUsd(summary.month.costUsd)} 官方等值算力`,
              heading: '你的 ClawBot 效率周报',
              bodyLines: [
                `你好 ${u.username}：`,
                `过去一周你的助手完成了 ${prevTurns} 轮对话/任务，本月累计使用约 ${formatUsd(summary.month.costUsd)} 官方 API 等值算力（最常用模型：${topModel}）。`,
                `当前套餐：${q.tierLabel}（${q.periodLabel}额度 ${formatUsd(q.limitUsd)}${q.topupUsd > 0 ? `，永久加油包余额 ${formatUsd(q.topupUsd)}` : ''}）。`,
                '新的一周额度已自动重置，欢迎随时在微信里发消息、传文件或用 /templates 开启每日自动简报！',
              ],
              ctaText: '打开我的工作台',
              ctaUrl: homeUrl,
            });
            if (ok) sent += 1;
          }
        }

        // 3. 7-day inactive wakeup (max once per calendar month, send during daytime 10:00–19:00 CST)
        if (asst && (force || (shHour >= 10 && shHour < 19))) {
          const lastUsedAt = statsByAssistant.get(asst.id)?.lastUsedAt;
          if (lastUsedAt) {
            const idleMs = now - Date.parse(lastUsedAt);
            if (idleMs >= 7 * DAY_MS && idleMs <= 30 * DAY_MS) {
              const ok = await this.sendTracked({
                dedupeKey: `inactive_7d:${u.id}:${monthKey}`,
                userId: u.id,
                kind: 'inactive_7d',
                email: u.email,
                subject: '【ClawBot】你每天的 $1.00 免费算力额度正在等你使用',
                heading: '好久不见，你的私人助手随时待命',
                bodyLines: [
                  `你好 ${u.username}：`,
                  '已经有几天没在微信里见到你啦。你的免费账号每天 00:00 都会自动刷新 $1.00 官方口径算力额度（可畅聊百余轮 GPT-6 Luna）。',
                  '最近我们还上线了全新的任务模板（财经/行业日报、每日待办汇总、网页巡检）与美元透明计价，欢迎回微信直接发一句“帮我建一个每天 8:30 的 AI 早报”体验！',
                ],
                ctaText: '回到 ClawBot 工作台',
                ctaUrl: homeUrl,
              });
              if (ok) sent += 1;
            }
          }
        }
      }
    } finally {
      this.running = false;
    }
    return { sent, skipped: false };
  }
}
