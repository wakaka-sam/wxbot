// Unified OpenRouter-calibrated credit metering & model tier pricing.
// Beta mode: transparent metering and display only, no hard deduction/blocking yet.

export const BILLING_MODE = 'beta_free';

// $1.00 OpenRouter list price = 1,000 credits (1 credit = $0.001, retail anchor ~¥0.01).
export const CREDITS_PER_USD = 1000;
export const BASE_INPUT_USD_PER_M = 0.10; // gpt-6-luna = 1x baseline

export const DEFAULT_CREDITS_SINCE = '2026-12-17'; // Asia/Shanghai 00:00:00
export const DEFAULT_CREDITS_HARNESS = 'codex';
export const DEFAULT_WEEKLY_CREDIT_LIMIT = 20000;
export const DEFAULT_MEMBER_WEEKLY_CREDIT_LIMIT = 200000;

export const TIER_LABELS = Object.freeze({
  light: '经济',
  standard: '标准',
  pro: '进阶',
  flagship: '旗舰',
});

// Built-in OpenRouter reference prices (USD per 1M tokens)
const MODEL_PRICE_TABLE = Object.freeze({
  'gpt-6-luna': { tier: 'light', inputUsdPerM: 0.10, cachedReadUsdPerM: 0.01, outputUsdPerM: 0.50 },
  'gpt-6.1-sol': { tier: 'standard', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.10, outputUsdPerM: 10.00 },
  'gpt-6.2-sol': { tier: 'standard', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.10, outputUsdPerM: 10.00 },
  'gpt-6.2-astra': { tier: 'flagship', inputUsdPerM: 8.00, cachedReadUsdPerM: 0.40, outputUsdPerM: 40.00 },
  'gpt-6.3-astra': { tier: 'flagship', inputUsdPerM: 8.00, cachedReadUsdPerM: 0.40, outputUsdPerM: 40.00 },
  'gpt-6-astra': { tier: 'flagship', inputUsdPerM: 10.00, cachedReadUsdPerM: 1.00, outputUsdPerM: 50.00 },
  'gpt-image-2.6-flare': { tier: 'standard', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.20, outputUsdPerM: 10.00 },
  'gpt-image-2.6-sunburst': { tier: 'standard', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.20, outputUsdPerM: 10.00 },
  'gpt-5.4-nano': { tier: 'light', inputUsdPerM: 0.20, cachedReadUsdPerM: 0.02, outputUsdPerM: 1.25 },
  'gpt-5-mini': { tier: 'light', inputUsdPerM: 0.25, cachedReadUsdPerM: 0.03, outputUsdPerM: 2.00 },
  'gpt-5.1-codex-mini': { tier: 'light', inputUsdPerM: 0.25, cachedReadUsdPerM: 0.03, outputUsdPerM: 2.00 },
  'gpt-5.4-mini': { tier: 'light', inputUsdPerM: 0.75, cachedReadUsdPerM: 0.075, outputUsdPerM: 4.50 },
  'gpt-5': { tier: 'standard', inputUsdPerM: 1.25, cachedReadUsdPerM: 0.125, outputUsdPerM: 10.00 },
  'gpt-5.1': { tier: 'standard', inputUsdPerM: 1.25, cachedReadUsdPerM: 0.125, outputUsdPerM: 10.00 },
  'gpt-5.1-codex': { tier: 'standard', inputUsdPerM: 1.25, cachedReadUsdPerM: 0.125, outputUsdPerM: 10.00 },
  'gpt-5.2': { tier: 'standard', inputUsdPerM: 1.75, cachedReadUsdPerM: 0.175, outputUsdPerM: 14.00 },
  'gpt-5.3-codex': { tier: 'standard', inputUsdPerM: 1.75, cachedReadUsdPerM: 0.175, outputUsdPerM: 14.00 },
  'gpt-5.4': { tier: 'standard', inputUsdPerM: 2.50, cachedReadUsdPerM: 0.25, outputUsdPerM: 15.00 },
  'gpt-5.4-pro': { tier: 'flagship', inputUsdPerM: 30.00, cachedReadUsdPerM: 3.00, outputUsdPerM: 180.00 },
});

const DEFAULT_FALLBACK_PRICE = Object.freeze({
  tier: 'standard',
  inputUsdPerM: 2.00,
  cachedReadUsdPerM: 0.10,
  outputUsdPerM: 10.00,
});

export const TIER_SUMMARY = Object.freeze([
  { tier: 'light', tierLabel: '经济', multiplier: 1, rateLabel: '1x', priceLabel: '$0.1/$0.5', examples: 'GPT-6 Luna（$0.10 输入 / $0.01 缓存 / $0.50 输出，每 1M）' },
  { tier: 'standard', tierLabel: '标准', multiplier: 20, rateLabel: '20x', priceLabel: '$2/$10', examples: 'GPT-6.1 Sol / GPT-6.2 Sol（$2.00 输入 / $0.10 缓存 / $10.00 输出）' },
  { tier: 'flagship', tierLabel: '旗舰', multiplier: 80, rateLabel: '80x–100x', priceLabel: '$8–$10/$40–$50', examples: 'GPT-6.2/6.3 Astra（$8/$40，80x）· GPT-6 Astra（$10/$50，100x）' },
]);

export const SUGGESTED_PLANS = Object.freeze([
  { id: 'free', name: '普通用户', monthlyPriceCny: 0, weeklyCredits: DEFAULT_WEEKLY_CREDIT_LIMIT, note: '默认享 20,000 点/周额度，每周一 00:00 自动重置' },
  { id: 'month_1', name: '月卡会员（30 天）', monthlyPriceCny: 60, weeklyCredits: DEFAULT_MEMBER_WEEKLY_CREDIT_LIMIT, note: '闲鱼可购买月卡，周额度为普通用户的 10 倍（200,000 点/周）；暂不支持季卡和年卡' },
]);

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

function trimNum(v) {
  const rounded = Math.round(v * 1000) / 1000;
  return String(rounded);
}

function formatMultiplier(multiplier) {
  const rounded = Math.round(multiplier * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : String(rounded)}x`;
}

function tierForInputPrice(inputUsdPerM) {
  if (inputUsdPerM < 1.0) return 'light';
  if (inputUsdPerM < 4.0) return 'standard';
  if (inputUsdPerM < 7.0) return 'pro';
  return 'flagship';
}

function parseOverrides(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function buildPricingRecord(model, { tier, tierLabel, inputUsdPerM, cachedReadUsdPerM, cachedWriteUsdPerM, outputUsdPerM }) {
  const inPrice = Math.max(0, Number(inputUsdPerM) || 0);
  const cacheRead = cachedReadUsdPerM != null ? Math.max(0, Number(cachedReadUsdPerM) || 0) : Math.round(inPrice * 0.1 * 10000) / 10000;
  const cacheWrite = cachedWriteUsdPerM != null ? Math.max(0, Number(cachedWriteUsdPerM) || 0) : Math.round(inPrice * 1.25 * 10000) / 10000;
  const outPrice = outputUsdPerM != null ? Math.max(0, Number(outputUsdPerM) || 0) : Math.round(inPrice * 5 * 10000) / 10000;
  const resolvedTier = tier && TIER_LABELS[tier] ? tier : tierForInputPrice(inPrice);
  const resolvedLabel = typeof tierLabel === 'string' && tierLabel.trim() ? tierLabel.trim() : TIER_LABELS[resolvedTier];
  const multiplier = Math.round((inPrice / BASE_INPUT_USD_PER_M) * 100) / 100;
  return {
    model,
    tier: resolvedTier,
    tierLabel: resolvedLabel,
    multiplier,
    rateLabel: formatMultiplier(multiplier),
    inputUsdPerM: inPrice,
    cachedReadUsdPerM: cacheRead,
    cachedWriteUsdPerM: cacheWrite,
    outputUsdPerM: outPrice,
    priceLabel: `$${trimNum(inPrice)}/$${trimNum(outPrice)}`,
  };
}

function normalizeOverrideEntry(model, entry) {
  if (typeof entry === 'number' && Number.isFinite(entry) && entry > 0) {
    // Simple multiplier relative to Luna baseline ($0.10 / $0.01 / $0.50)
    const inputUsdPerM = Math.round(BASE_INPUT_USD_PER_M * entry * 10000) / 10000;
    return buildPricingRecord(model, {
      inputUsdPerM,
      cachedReadUsdPerM: Math.round(0.01 * entry * 10000) / 10000,
      outputUsdPerM: Math.round(0.50 * entry * 10000) / 10000,
    });
  }
  if (entry && typeof entry === 'object') {
    const inUsd = Number(entry.inputUsdPerM ?? entry.input);
    if (Number.isFinite(inUsd) && inUsd > 0) {
      return buildPricingRecord(model, {
        tier: entry.tier,
        tierLabel: entry.tierLabel,
        inputUsdPerM: inUsd,
        cachedReadUsdPerM: entry.cachedReadUsdPerM ?? entry.cachedRead,
        cachedWriteUsdPerM: entry.cachedWriteUsdPerM ?? entry.cachedWrite,
        outputUsdPerM: entry.outputUsdPerM ?? entry.output,
      });
    }
    const mult = Number(entry.multiplier ?? entry.rate);
    if (Number.isFinite(mult) && mult > 0) {
      const inputUsdPerM = Math.round(BASE_INPUT_USD_PER_M * mult * 10000) / 10000;
      return buildPricingRecord(model, {
        tier: entry.tier,
        tierLabel: entry.tierLabel,
        inputUsdPerM,
        cachedReadUsdPerM: Math.round(0.01 * mult * 10000) / 10000,
        outputUsdPerM: Math.round(0.50 * mult * 10000) / 10000,
      });
    }
  }
  return null;
}

function builtInPrice(idLower) {
  if (!idLower) return DEFAULT_FALLBACK_PRICE;
  if (MODEL_PRICE_TABLE[idLower]) return MODEL_PRICE_TABLE[idLower];
  if (idLower.includes('luna')) return MODEL_PRICE_TABLE['gpt-6-luna'];
  if (idLower.includes('astra')) return MODEL_PRICE_TABLE['gpt-6.3-astra'];
  if (idLower.includes('sol')) return MODEL_PRICE_TABLE['gpt-6.1-sol'];
  if (/(?:^|[-_.])(nano|flash|lite)(?:$|[-_.])/.test(idLower)) return MODEL_PRICE_TABLE['gpt-5.4-nano'];
  if (/(?:^|[-_.])(mini|haiku)(?:$|[-_.])/.test(idLower)) return MODEL_PRICE_TABLE['gpt-5-mini'];
  if (/^gpt-oss\b/.test(idLower)) return { tier: 'light', inputUsdPerM: 0.15, cachedReadUsdPerM: 0.015, outputUsdPerM: 0.60 };
  if (/^claude-opus/.test(idLower)) return { tier: 'flagship', inputUsdPerM: 5.00, cachedReadUsdPerM: 0.50, outputUsdPerM: 25.00 };
  if (/^claude-sonnet/.test(idLower)) return { tier: 'standard', inputUsdPerM: 3.00, cachedReadUsdPerM: 0.30, outputUsdPerM: 15.00 };
  return DEFAULT_FALLBACK_PRICE;
}

export function modelPricing(modelId, { overrides = process.env.PLATFORM_MODEL_CREDIT_RATES } = {}) {
  const model = String(modelId || '').trim();
  const idLower = model.toLowerCase();
  const map = parseOverrides(overrides);
  if (map && idLower) {
    let matched = null;
    for (const [key, val] of Object.entries(map)) {
      const k = key.toLowerCase();
      if (k === idLower) {
        matched = normalizeOverrideEntry(model, val);
        break;
      }
      if (k.endsWith('*') && idLower.startsWith(k.slice(0, -1))) {
        matched = normalizeOverrideEntry(model, val);
      }
    }
    if (matched) return matched;
  }
  return buildPricingRecord(model, builtInPrice(idLower));
}

export function calculateCostUsd(usage = {}, options = {}) {
  const n = v => Math.max(0, Number(v) || 0);
  const input = n(usage.inputTokens ?? usage.input_tokens);
  const cachedRead = n(usage.cachedReadTokens ?? usage.cached_read_tokens);
  const cachedWrite = n(usage.cachedWriteTokens ?? usage.cached_write_tokens);
  const output = n(usage.outputTokens ?? usage.output_tokens);
  const total = n(usage.totalTokens ?? usage.total_tokens);
  const pricing = modelPricing(usage.model, options);

  let costUsd = (
    input * pricing.inputUsdPerM
    + cachedRead * pricing.cachedReadUsdPerM
    + cachedWrite * pricing.cachedWriteUsdPerM
    + output * pricing.outputUsdPerM
  ) / 1_000_000;

  if (costUsd <= 0 && total > 0) {
    costUsd = (total * pricing.inputUsdPerM * 0.5) / 1_000_000;
  }
  return costUsd;
}

export function calculateCredits(usage = {}, options = {}) {
  const costUsd = calculateCostUsd(usage, options);
  if (costUsd <= 0) return 0;
  return Math.max(1, Math.round(costUsd * CREDITS_PER_USD));
}

export function resolveCreditsScope({
  since = process.env.PLATFORM_CREDITS_SINCE,
  harness = process.env.PLATFORM_CREDITS_HARNESS,
} = {}) {
  const rawSince = since === undefined ? DEFAULT_CREDITS_SINCE : String(since || '').trim();
  let sinceIso = null;
  let sinceLabel = null;
  if (rawSince && rawSince.toLowerCase() !== 'all' && rawSince.toLowerCase() !== 'none') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawSince)) {
      const utcMidnight = Date.parse(`${rawSince}T00:00:00.000Z`);
      if (Number.isFinite(utcMidnight)) {
        sinceIso = new Date(utcMidnight - SHANGHAI_OFFSET_MS).toISOString();
        sinceLabel = rawSince;
      }
    } else {
      const parsed = Date.parse(rawSince);
      if (Number.isFinite(parsed)) {
        sinceIso = new Date(parsed).toISOString();
        sinceLabel = new Date(parsed + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
      }
    }
  }

  const rawHarness = harness === undefined ? DEFAULT_CREDITS_HARNESS : String(harness || '').trim();
  let harnesses = null; // null means all harnesses
  if (rawHarness && rawHarness.toLowerCase() !== 'all' && rawHarness !== '*') {
    const items = rawHarness.split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
    if (items.length) harnesses = new Set(items);
  }
  const harnessLabel = harnesses ? [...harnesses].join(',') : 'all';

  return { sinceIso, sinceLabel, harnesses, harnessLabel };
}

function matchesScope(row, scope) {
  if (scope.sinceIso && String(row.created_at || '') < scope.sinceIso) return false;
  if (scope.harnesses && !scope.harnesses.has(String(row.harness || '').toLowerCase())) return false;
  return true;
}

export function resolveWeeklyCreditLimit(raw = process.env.PLATFORM_WEEKLY_CREDIT_LIMIT) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_WEEKLY_CREDIT_LIMIT;
  const s = String(raw).trim().toLowerCase();
  if (['0', 'off', 'none', 'false', 'unlimited'].includes(s)) return 0;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_WEEKLY_CREDIT_LIMIT;
  return Math.floor(n);
}

export function resolveMemberWeeklyCreditLimit(raw = process.env.PLATFORM_MEMBER_WEEKLY_CREDIT_LIMIT) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_MEMBER_WEEKLY_CREDIT_LIMIT;
  const s = String(raw).trim().toLowerCase();
  if (['0', 'off', 'none', 'false', 'unlimited'].includes(s)) return 0;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_MEMBER_WEEKLY_CREDIT_LIMIT;
  return Math.floor(n);
}

export function resolveUserWeeklyCreditLimit({ member = false, baseLimit, memberLimit } = {}) {
  const base = baseLimit !== undefined ? resolveWeeklyCreditLimit(baseLimit) : resolveWeeklyCreditLimit();
  if (base <= 0) return 0;
  if (!member) return base;
  const m = memberLimit !== undefined ? resolveMemberWeeklyCreditLimit(memberLimit) : resolveMemberWeeklyCreditLimit();
  if (m <= 0) return 0;
  return Math.max(base, m);
}

export function resolveWeeklyQuotaSince(raw = process.env.PLATFORM_WEEKLY_QUOTA_SINCE) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s || ['all', 'none', 'off', '0'].includes(s.toLowerCase())) return null;
  let ms = NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const utcMidnight = Date.parse(`${s}T00:00:00.000Z`);
    if (Number.isFinite(utcMidnight)) ms = utcMidnight - SHANGHAI_OFFSET_MS;
  } else {
    ms = Date.parse(s);
  }
  if (!Number.isFinite(ms)) return null;
  const sinceIso = new Date(ms).toISOString();
  const sh = new Date(ms + SHANGHAI_OFFSET_MS).toISOString();
  const sinceLabel = `${sh.slice(5, 10)} ${sh.slice(11, 16)}`;
  return { sinceIso, sinceLabel };
}

export function shanghaiBoundaries(now = Date.now()) {
  const shifted = new Date(now + SHANGHAI_OFFSET_MS);
  const todayKey = shifted.toISOString().slice(0, 10);
  const monthKey = todayKey.slice(0, 7);
  const todayStartMs = Date.parse(`${todayKey}T00:00:00.000Z`) - SHANGHAI_OFFSET_MS;
  const todayStart = new Date(todayStartMs).toISOString();
  const monthStart = new Date(Date.parse(`${monthKey}-01T00:00:00.000Z`) - SHANGHAI_OFFSET_MS).toISOString();
  // Monday 00:00:00 Asia/Shanghai
  const daysSinceMonday = (shifted.getUTCDay() + 6) % 7;
  const weekStartMs = todayStartMs - daysSinceMonday * 86_400_000;
  const weekResetAt = weekStartMs + 7 * 86_400_000;
  const weekStart = new Date(weekStartMs).toISOString();
  const weekStartShifted = new Date(weekStartMs + SHANGHAI_OFFSET_MS);
  const weekEndShifted = new Date(weekResetAt - 1 + SHANGHAI_OFFSET_MS);
  const weekResetShifted = new Date(weekResetAt + SHANGHAI_OFFSET_MS);
  const weekRangeLabel = `${weekStartShifted.toISOString().slice(5, 10)} ~ ${weekEndShifted.toISOString().slice(5, 10)}`;
  const weekResetLabel = `${weekResetShifted.toISOString().slice(0, 10)} 00:00`;
  return { todayKey, monthKey, todayStart, monthStart, weekStart, weekResetAt, weekRangeLabel, weekResetLabel };
}

function emptyBucket() {
  return { turns: 0, credits: 0, costUsd: 0, totalTokens: 0, inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 };
}

function addToBucket(bucket, row, credits, costUsd) {
  bucket.turns += 1;
  bucket.credits += credits;
  bucket.costUsd = Math.round((bucket.costUsd + costUsd) * 10000) / 10000;
  bucket.totalTokens += Number(row.total_tokens) || 0;
  bucket.inputTokens += Number(row.input_tokens) || 0;
  bucket.cachedReadTokens += Number(row.cached_read_tokens) || 0;
  bucket.outputTokens += Number(row.output_tokens) || 0;
}

function resolveWeeklyQuotaWindow({ now = Date.now(), since, harness, quotaSince } = {}) {
  const { weekStart, weekResetAt, weekRangeLabel, weekResetLabel } = shanghaiBoundaries(now);
  const scope = resolveCreditsScope({ since, harness });
  const weeklySince = resolveWeeklyQuotaSince(quotaSince);
  let floorStart = weekStart;
  if (scope.sinceIso && scope.sinceIso > floorStart) floorStart = scope.sinceIso;
  const effectiveSinceLabel = weeklySince && weeklySince.sinceIso > floorStart ? weeklySince.sinceLabel : null;
  if (weeklySince && weeklySince.sinceIso > floorStart) floorStart = weeklySince.sinceIso;
  return { weekStart, weekResetAt, weekRangeLabel, weekResetLabel, scope, floorStart, effectiveSinceLabel };
}

export function buildWeeklyQuotaSummary(user, { used = 0, turns = 0, limit, exempt = false, member = false, window }) {
  const isMember = Boolean(member);
  const resolvedLimit = limit !== undefined
    ? Math.max(0, Math.floor(Number(limit) || 0))
    : resolveUserWeeklyCreditLimit({ member: isMember });
  const enabled = resolvedLimit > 0;
  const isExempt = Boolean(exempt || user?.role === 'admin');
  const remaining = enabled ? Math.max(0, resolvedLimit - used) : null;
  const percent = enabled && resolvedLimit > 0 ? Math.min(100, Math.round((used / resolvedLimit) * 100)) : 0;
  const exceeded = Boolean(enabled && !isExempt && used >= resolvedLimit);
  return {
    enabled,
    exempt: isExempt,
    member: isMember,
    limit: resolvedLimit,
    memberLimit: resolveMemberWeeklyCreditLimit(),
    used,
    turns,
    remaining,
    percent,
    exceeded,
    weekStart: window.weekStart,
    effectiveStart: window.floorStart,
    effectiveSinceLabel: window.effectiveSinceLabel,
    weekResetAt: window.weekResetAt,
    weekRangeLabel: window.weekRangeLabel,
    weekResetLabel: window.weekResetLabel,
  };
}

export function summarizeAllUsersWeeklyCredits(db, { now = Date.now(), overrides, since, harness, quotaSince } = {}) {
  const window = resolveWeeklyQuotaWindow({ now, since, harness, quotaSince });
  const byUser = new Map();
  const rows = db.prepare(`
    SELECT a.user_id, tu.harness, tu.model, tu.input_tokens, tu.cached_read_tokens, tu.cached_write_tokens, tu.output_tokens, tu.total_tokens, tu.created_at
    FROM token_usage tu
    JOIN assistants a ON a.id = tu.assistant_id
    WHERE tu.created_at >= ?
  `).all(window.floorStart);
  for (const row of rows) {
    if (!matchesScope(row, window.scope)) continue;
    let bucket = byUser.get(row.user_id);
    if (!bucket) { bucket = { used: 0, turns: 0 }; byUser.set(row.user_id, bucket); }
    bucket.used += calculateCredits(row, { overrides });
    bucket.turns += 1;
  }
  return { window, byUser };
}

export function summarizeUserWeeklyQuota(db, user, { now = Date.now(), limit, exempt = false, member = false, overrides, since, harness, quotaSince } = {}) {
  const window = resolveWeeklyQuotaWindow({ now, since, harness, quotaSince });
  let used = 0;
  let turns = 0;
  if (user?.id) {
    const rows = db.prepare(`
      SELECT tu.harness, tu.model, tu.input_tokens, tu.cached_read_tokens, tu.cached_write_tokens, tu.output_tokens, tu.total_tokens, tu.created_at
      FROM token_usage tu
      JOIN assistants a ON a.id = tu.assistant_id
      WHERE a.user_id = ? AND tu.created_at >= ?
    `).all(user.id, window.floorStart);
    for (const row of rows) {
      if (!matchesScope(row, window.scope)) continue;
      used += calculateCredits(row, { overrides });
      turns += 1;
    }
  }
  return buildWeeklyQuotaSummary(user, { used, turns, limit, exempt, member, window });
}

export function assistantCreditPreview(db, assistantId, { now = Date.now(), overrides, since, harness, quotaSince } = {}) {
  const { todayKey, monthKey, todayStart, monthStart, weekStart, weekRangeLabel, weekResetLabel } = shanghaiBoundaries(now);
  const scope = resolveCreditsScope({ since, harness });
  const weeklySince = resolveWeeklyQuotaSince(quotaSince);
  const weekEffectiveStart = weeklySince && weeklySince.sinceIso > weekStart ? weeklySince.sinceIso : weekStart;
  const weekEffectiveSinceLabel = weeklySince && weeklySince.sinceIso > weekStart ? weeklySince.sinceLabel : null;
  const earliestWindow = weekStart < monthStart ? weekStart : monthStart;
  const floorStart = scope.sinceIso && scope.sinceIso > earliestWindow ? scope.sinceIso : earliestWindow;
  const rows = db.prepare(
    'SELECT harness, model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage WHERE assistant_id=? AND created_at>=?'
  ).all(assistantId, floorStart);
  let todayCredits = 0, weekCredits = 0, monthCredits = 0, todayTurns = 0, weekTurns = 0, monthTurns = 0;
  for (const row of rows) {
    if (!matchesScope(row, scope)) continue;
    const c = calculateCredits(row, { overrides });
    if (row.created_at >= monthStart) {
      monthCredits += c;
      monthTurns += 1;
    }
    if (row.created_at >= weekEffectiveStart) {
      weekCredits += c;
      weekTurns += 1;
    }
    if (row.created_at >= todayStart) {
      todayCredits += c;
      todayTurns += 1;
    }
  }
  return {
    billingMode: BILLING_MODE,
    since: scope.sinceLabel,
    harness: scope.harnessLabel,
    todayKey,
    monthKey,
    weekRangeLabel,
    weekEffectiveSinceLabel,
    weekResetLabel,
    todayCredits,
    weekCredits,
    monthCredits,
    todayTurns,
    weekTurns,
    monthTurns,
  };
}

export function summarizeAssistantCredits(db, assistantId, { now = Date.now(), overrides, since, harness, quotaSince } = {}) {
  const { todayKey, monthKey, todayStart, monthStart, weekStart, weekRangeLabel, weekResetLabel } = shanghaiBoundaries(now);
  const scope = resolveCreditsScope({ since, harness });
  const weeklySince = resolveWeeklyQuotaSince(quotaSince);
  const weekEffectiveStart = weeklySince && weeklySince.sinceIso > weekStart ? weeklySince.sinceIso : weekStart;
  const weekEffectiveSinceLabel = weeklySince && weeklySince.sinceIso > weekStart ? weeklySince.sinceLabel : null;
  const rows = scope.sinceIso
    ? db.prepare(
      'SELECT harness, model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage WHERE assistant_id=? AND created_at>=?'
    ).all(assistantId, scope.sinceIso)
    : db.prepare(
      'SELECT harness, model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage WHERE assistant_id=?'
    ).all(assistantId);

  const today = emptyBucket();
  const week = emptyBucket();
  const month = emptyBucket();
  const total = emptyBucket();
  const monthModelMap = new Map();

  for (const row of rows) {
    if (!matchesScope(row, scope)) continue;
    const costUsd = calculateCostUsd(row, { overrides });
    const credits = costUsd > 0 ? Math.max(1, Math.round(costUsd * CREDITS_PER_USD)) : 0;
    addToBucket(total, row, credits, costUsd);
    if (row.created_at >= weekEffectiveStart) {
      addToBucket(week, row, credits, costUsd);
    }
    if (row.created_at >= monthStart) {
      addToBucket(month, row, credits, costUsd);
      const modelId = String(row.model || 'unknown');
      let entry = monthModelMap.get(modelId);
      if (!entry) {
        const p = modelPricing(modelId, { overrides });
        entry = {
          model: modelId,
          tier: p.tier,
          tierLabel: p.tierLabel,
          multiplier: p.multiplier,
          rateLabel: p.rateLabel,
          priceLabel: p.priceLabel,
          turns: 0,
          credits: 0,
          costUsd: 0,
          totalTokens: 0,
        };
        monthModelMap.set(modelId, entry);
      }
      entry.turns += 1;
      entry.credits += credits;
      entry.costUsd = Math.round((entry.costUsd + costUsd) * 10000) / 10000;
      entry.totalTokens += Number(row.total_tokens) || 0;
    }
    if (row.created_at >= todayStart) {
      addToBucket(today, row, credits, costUsd);
    }
  }

  const monthByModel = [...monthModelMap.values()]
    .sort((a, b) => b.credits - a.credits || b.turns - a.turns);

  return {
    billingMode: BILLING_MODE,
    scope: { since: scope.sinceLabel, harness: scope.harnessLabel },
    todayKey,
    monthKey,
    weekRangeLabel,
    weekEffectiveSinceLabel,
    weekResetLabel,
    today,
    week,
    month,
    total,
    monthByModel,
    tiers: TIER_SUMMARY,
    formula: {
      creditsPerUsd: CREDITS_PER_USD,
      pricingSource: 'OpenRouter',
    },
  };
}

export function summarizePlatformCredits(db, { todayStart, day7Start, day30Start, overrides, since, harness } = {}) {
  const scope = resolveCreditsScope({ since, harness });
  const rows = scope.sinceIso
    ? db.prepare(
      'SELECT assistant_id, harness, model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage WHERE created_at>=?'
    ).all(scope.sinceIso)
    : db.prepare(
      'SELECT assistant_id, harness, model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage'
    ).all();

  let totalCredits = 0, todayCredits = 0, last7dCredits = 0, last30dCredits = 0;
  let totalCostUsd = 0, todayCostUsd = 0, last7dCostUsd = 0, last30dCostUsd = 0;
  const byAssistant = new Map();
  const byModel = new Map();

  for (const row of rows) {
    if (!matchesScope(row, scope)) continue;
    const costUsd = calculateCostUsd(row, { overrides });
    const c = costUsd > 0 ? Math.max(1, Math.round(costUsd * CREDITS_PER_USD)) : 0;
    totalCredits += c;
    totalCostUsd += costUsd;
    const isToday = todayStart && row.created_at >= todayStart;
    const is7d = day7Start && row.created_at >= day7Start;
    const is30d = day30Start && row.created_at >= day30Start;
    if (isToday) { todayCredits += c; todayCostUsd += costUsd; }
    if (is7d) { last7dCredits += c; last7dCostUsd += costUsd; }
    if (is30d) { last30dCredits += c; last30dCostUsd += costUsd; }

    let a = byAssistant.get(row.assistant_id);
    if (!a) {
      a = { totalCredits: 0, todayCredits: 0, last7dCredits: 0, totalCostUsd: 0, todayCostUsd: 0, last7dCostUsd: 0 };
      byAssistant.set(row.assistant_id, a);
    }
    a.totalCredits += c;
    a.totalCostUsd += costUsd;
    if (isToday) { a.todayCredits += c; a.todayCostUsd += costUsd; }
    if (is7d) { a.last7dCredits += c; a.last7dCostUsd += costUsd; }

    const modelKey = String(row.model || 'unknown');
    let m = byModel.get(modelKey);
    if (!m) {
      m = { totalCredits: 0, todayCredits: 0, last7dCredits: 0, totalCostUsd: 0 };
      byModel.set(modelKey, m);
    }
    m.totalCredits += c;
    m.totalCostUsd += costUsd;
    if (isToday) m.todayCredits += c;
    if (is7d) m.last7dCredits += c;
  }

  const roundUsd = v => Math.round(v * 100) / 100;

  return {
    scope: { since: scope.sinceLabel, harness: scope.harnessLabel },
    totalCredits,
    todayCredits,
    last7dCredits,
    last30dCredits,
    totalCostUsd: roundUsd(totalCostUsd),
    todayCostUsd: roundUsd(todayCostUsd),
    last7dCostUsd: roundUsd(last7dCostUsd),
    last30dCostUsd: roundUsd(last30dCostUsd),
    byAssistant,
    byModel,
  };
}

export function formatCredits(count) {
  return `${Math.max(0, Math.round(Number(count) || 0)).toLocaleString('zh-CN')} 点`;
}

function mdCell(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').trim();
}

export function formatUsageCommandText(summary, { currentModel, isGuest = false, guestTurns = null, membershipLine = '', weeklyQuota = null } = {}) {
  const curPricing = modelPricing(currentModel);
  const lines = [
    '点数用量统计',
    `当前模型：${currentModel || '默认'} [${curPricing.tierLabel}·${curPricing.rateLabel} · ${curPricing.priceLabel}]`,
  ];
  if (weeklyQuota?.enabled) {
    const sincePart = weeklyQuota.effectiveSinceLabel ? `${weeklyQuota.effectiveSinceLabel} 起计，` : '';
    const memberPart = weeklyQuota.member ? '月卡专享，' : '';
    if (weeklyQuota.exempt) {
      lines.push(`每周额度：本周已用 ${formatCredits(weeklyQuota.used)}（管理员 / 白名单不限额，${sincePart}重置时间：${weeklyQuota.weekResetLabel} 北京时间）`);
    } else if (weeklyQuota.exceeded) {
      lines.push(`每周额度：已用 ${formatCredits(weeklyQuota.used)} / ${formatCredits(weeklyQuota.limit)}（${memberPart}已达上限，${sincePart}将于 ${weeklyQuota.weekResetLabel} 北京时间自动重置）`);
    } else {
      lines.push(`每周额度：已用 ${formatCredits(weeklyQuota.used)} / ${formatCredits(weeklyQuota.limit)}（${memberPart}剩余 ${formatCredits(weeklyQuota.remaining)} · ${weeklyQuota.percent}%，${sincePart}${weeklyQuota.weekResetLabel} 北京时间重置）`);
    }
  }
  lines.push(
    '| 周期 | 已用点数 | 对话轮数 |',
    '| --- | --- | --- |',
    `| 今日（${mdCell(summary.todayKey)}） | ${mdCell(formatCredits(summary.today.credits))} | ${summary.today.turns} 轮 |`,
    ...(summary.week ? [`| 本周（${mdCell(summary.weekEffectiveSinceLabel ? `${summary.weekEffectiveSinceLabel} 起` : summary.weekRangeLabel)}） | ${mdCell(formatCredits(summary.week.credits))} | ${summary.week.turns} 轮 |`] : []),
    `| 本月（${mdCell(summary.monthKey)}） | ${mdCell(formatCredits(summary.month.credits))} | ${summary.month.turns} 轮 |`,
    `| 累计 | ${mdCell(formatCredits(summary.total.credits))} | ${summary.total.turns} 轮 |`,
  );
  if (isGuest && guestTurns) {
    lines.push(`游客体验额度：已用 ${guestTurns.used}/${guestTurns.limit} 轮（剩余 ${guestTurns.remaining} 轮），绑定正式账号后解锁全模型切换。`);
  }
  if (summary.monthByModel.length) {
    lines.push('本月模型明细');
    lines.push('| 模型 | 档位/倍率 | 已用点数 | 轮数 |');
    lines.push('| --- | --- | --- | --- |');
    for (const item of summary.monthByModel.slice(0, 6)) {
      lines.push(`| ${mdCell(item.model)} | ${mdCell(`${item.tierLabel}·${item.rateLabel}`)} | ${mdCell(formatCredits(item.credits))} | ${item.turns} 轮 |`);
    }
  }
  if (membershipLine) lines.push(membershipLine);
  lines.push('发送 /modellist 查看全部模型倍率。');
  return lines.join('\n');
}
