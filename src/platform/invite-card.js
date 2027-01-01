import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';

const execFileAsync = promisify(execFile);
const RENDER_SCRIPT = fileURLToPath(new URL('./render-invite-card.py', import.meta.url));
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;
const posterCache = new Map();

function maskInviterLabel(username) {
  const s = String(username || '').trim();
  if (!s) return '好友';
  const at = s.indexOf('@');
  if (at > 0) {
    const local = s.slice(0, at);
    if (local.length <= 3) return `${local[0] || '*'}***`;
    return `${local.slice(0, 3)}***`;
  }
  return s.length > 16 ? s.slice(0, 16) + '…' : s;
}

function siteLabelFromUrl(url) {
  try {
    return new URL(url).host;
  } catch {
    return 'wxbot.wakaka007.cn';
  }
}

function registerUrlFrom(url) {
  try {
    const u = new URL(url);
    return `${u.origin}/register`;
  } catch {
    return 'https://wxbot.wakaka007.cn/register';
  }
}

export async function renderPersonalInvitePoster({ code, inviteUrl, inviterName = '', config = {} }) {
  const safeCode = String(code || '').trim();
  const safeUrl = registerUrlFrom(String(inviteUrl || '').trim());
  if (!safeCode || !safeUrl) throw new Error('缺少邀请码或注册页链接');

  const inviterLabel = maskInviterLabel(inviterName);
  const cacheKey = JSON.stringify([
    safeCode,
    safeUrl,
    inviterLabel,
    config.naturalTrialDays,
    config.invitedTrialTotalDays,
    config.minWechatTurns,
    config.trialMaxCapUsd,
    config.purchaseProUsd,
    config.purchaseMaxUsd,
  ]);
  const cached = posterCache.get(cacheKey);
  if (cached && (Date.now() - cached.at) < CACHE_TTL_MS) {
    return cached.bytes;
  }

  const qrBytes = await QRCode.toBuffer(safeUrl, {
    type: 'png',
    width: 300,
    margin: 1,
    errorCorrectionLevel: 'M',
    color: { dark: '#0b2b20', light: '#ffffff' },
  });

  let finalBytes = qrBytes;
  try {
    const payload = JSON.stringify({
      code: safeCode,
      inviteUrl: safeUrl,
      inviterName: inviterLabel,
      siteLabel: siteLabelFromUrl(safeUrl),
      naturalTrialDays: config.naturalTrialDays ?? 3,
      invitedTrialTotalDays: config.invitedTrialTotalDays ?? 7,
      minWechatTurns: config.minWechatTurns ?? 3,
      trialMaxCapUsd: config.trialMaxCapUsd ?? 20,
      purchaseProUsd: config.purchaseProUsd ?? 8,
      purchaseMaxUsd: config.purchaseMaxUsd ?? 15,
      qrPngBase64: qrBytes.toString('base64'),
    });
    const { stdout } = await new Promise((resolve, reject) => {
      const child = execFile('python3', [RENDER_SCRIPT], {
        encoding: 'buffer',
        maxBuffer: 4 * 1024 * 1024,
        timeout: 8000,
      }, (err, out) => {
        if (err) reject(err);
        else resolve({ stdout: out });
      });
      child.stdin.end(payload);
    });
    if (Buffer.isBuffer(stdout) && stdout.length > 500) {
      finalBytes = stdout;
    }
  } catch {
    // Graceful fallback to pure QR PNG if python3 / Pillow is unavailable
    finalBytes = qrBytes;
  }

  if (posterCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = posterCache.keys().next().value;
    if (oldestKey) posterCache.delete(oldestKey);
  }
  posterCache.set(cacheKey, { bytes: finalBytes, at: Date.now() });
  return finalBytes;
}

export function clearInvitePosterCache() {
  posterCache.clear();
}
