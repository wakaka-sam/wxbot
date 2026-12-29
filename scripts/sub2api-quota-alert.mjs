#!/usr/bin/env node
// Lightweight monitor for Sub2API OpenAI OAuth 5h/7d rate-limit windows.
// Designed to run every 10 minutes via systemd timer on the sg server.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createMailer } from '../src/platform/mailer.js';

const STATE_FILE = process.env.SUB2API_ALERT_STATE_FILE || '/var/tmp/sub2api-quota-alert.state.json';
const STATUS_FILE = process.env.SUB2API_STATUS_FILE || '/var/tmp/sub2api-quota-alert.status.json';
const WARN_5H = Number(process.env.SUB2API_WARN_5H_PCT || 80);
const WARN_7D = Number(process.env.SUB2API_WARN_7D_PCT || 85);
const COOLDOWN_MS = Number(process.env.SUB2API_ALERT_COOLDOWN_MS || 2 * 3600 * 1000);
const ALERT_TO = (process.env.SUB2API_ALERT_EMAIL || process.env.PLATFORM_ADMIN_ALERT_EMAIL || '').trim();

function loadState() {
  try {
    if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {}
  return {};
}

function saveState(state) {
  try {
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
  } catch {}
}

function queryAccounts() {
  const sql = `
    SELECT json_agg(t) FROM (
      SELECT id, name, status, schedulable,
        COALESCE((extra->>'codex_5h_used_percent')::numeric, 0) AS pct5h,
        COALESCE((extra->>'codex_7d_used_percent')::numeric, 0) AS pct7d,
        COALESCE(extra->>'codex_5h_reset_at', '') AS reset5h,
        COALESCE(extra->>'codex_7d_reset_at', '') AS reset7d
      FROM accounts
      WHERE deleted_at IS NULL AND platform='openai' AND status='active'
      ORDER BY id
    ) t;
  `;
  const raw = execFileSync('sudo', ['-u', 'postgres', 'psql', '-t', '-A', '-d', 'sub2api', '-c', sql], {
    encoding: 'utf8',
    timeout: 10000,
  }).trim();
  if (!raw || raw === 'null') return [];
  return JSON.parse(raw);
}

function resolveAlertRecipient() {
  if (ALERT_TO) return ALERT_TO;
  try {
    const dbPath = `${process.env.PLATFORM_DATA_DIR || '/root/.local/share/wxbot-platform'}/platform.sqlite`;
    const out = execFileSync(process.execPath, [
      '--input-type=module', '-e',
      `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true }); const r = db.prepare("SELECT email FROM users WHERE role='admin' AND email IS NOT NULL LIMIT 1").get(); console.log(r?.email || '');`,
    ], { encoding: 'utf8', timeout: 5000 }).trim();
    if (out) return out;
  } catch {}
  return (process.env.PLATFORM_SMTP_USER || '').trim();
}

function saveStatus(accounts) {
  try {
    writeFileSync(STATUS_FILE, JSON.stringify({
      checkedAt: new Date().toISOString(),
      warn5hPct: WARN_5H,
      warn7dPct: WARN_7D,
      accounts: accounts.map(a => ({
        id: a.id,
        name: a.name,
        status: a.status,
        schedulable: Boolean(a.schedulable),
        pct5h: Number(a.pct5h) || 0,
        pct7d: Number(a.pct7d) || 0,
        reset5h: a.reset5h || '',
        reset7d: a.reset7d || '',
      })),
    }, null, 2), { mode: 0o600 });
  } catch {}
}

async function main() {
  const accounts = queryAccounts();
  saveStatus(accounts);
  if (!accounts.length) return;
  const state = loadState();
  const now = Date.now();
  const alerts = [];

  for (const a of accounts) {
    const p5 = Number(a.pct5h) || 0;
    const p7 = Number(a.pct7d) || 0;
    const triggers = [];
    if (p5 >= WARN_5H) {
      const k = `a${a.id}:5h:${a.reset5h || 'cur'}`;
      if (!state[k] || now - state[k] >= COOLDOWN_MS) {
        triggers.push(`5小时窗口已用 ${p5}%（预计 ${a.reset5h || '未知'} 重置）`);
        state[k] = now;
      }
    }
    if (p7 >= WARN_7D) {
      const k = `a${a.id}:7d:${a.reset7d || 'cur'}`;
      if (!state[k] || now - state[k] >= COOLDOWN_MS) {
        triggers.push(`7天窗口已用 ${p7}%（预计 ${a.reset7d || '未知'} 重置）`);
        state[k] = now;
      }
    }
    if (triggers.length) {
      alerts.push(`账号 #${a.id}（${a.name}）：${triggers.join('；')}`);
    }
  }

  if (!alerts.length) return;
  const to = resolveAlertRecipient();
  const mailer = createMailer();
  if (!to || !mailer.configured) {
    console.error('[sub2api-quota-alert] Alerts triggered but SMTP/recipient not configured:', alerts.join(' | '));
    return;
  }

  const subject = `【Sub2API 水位告警】OpenAI 账号触发高水位（${alerts.length} 项）`;
  const bodyLines = [
    '检测到 Sub2API 上游 OpenAI 账号额度接近或达到上限，请及时检查号池负载或扩容：',
    '',
    ...alerts.map(line => `· ${line}`),
    '',
    '建议：避免个人高耗流量与 wxbot 共用单号；若线上付费用户增长，请及时补充第 2 个 Pro 账号做负载分担。',
  ];
  await mailer.sendBrandedEmail({
    to,
    subject,
    heading: 'Sub2API 上游账号水位告警',
    bodyText: bodyLines.join('\n'),
    ctaText: '打开 wxbot 运营看板',
    ctaUrl: process.env.PLATFORM_PUBLIC_URL ? `${process.env.PLATFORM_PUBLIC_URL.replace(/\/+$/, '')}/dashboard` : '',
    footer: '由 sg 服务器 sub2api-quota-alert.timer 自动监测发送（同类告警冷却期 2 小时）。',
  });
  saveState(state);
  console.log('[sub2api-quota-alert] Alert email sent to', to, 'items:', alerts.length);
}

main().catch(err => {
  console.error('[sub2api-quota-alert] Error:', err.message);
  process.exit(1);
});
