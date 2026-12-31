// Unified OpenRouter-calibrated USD pricing & hybrid daily/weekly/top-up quota engine.

export const BILLING_MODE = 'usd_tiered';

export const MICRO_USD_PER_USD = 1_000_000;
export const CREDITS_PER_USD = 1000; // Legacy compatibility alias ($1 = 1,000 credits)
export const BASE_INPUT_USD_PER_M = 0.10; // gpt-6-luna = 1x reference

export const DEFAULT_CREDITS_SINCE = '2026-12-17'; // Asia/Shanghai 00:00:00
export const DEFAULT_CREDITS_HARNESS = 'all';

export const DEFAULT_FREE_DAILY_USD = 1.00;
export const DEFAULT_TRIAL_MAX_WEEKLY_USD = 20.00;
export const DEFAULT_PRO_WEEKLY_USD = 20.00;
export const DEFAULT_MAX_WEEKLY_USD = 50.00;

// Backwards-compatible exports
export const DEFAULT_WEEKLY_CREDIT_LIMIT = 1000;
export const DEFAULT_MEMBER_WEEKLY_CREDIT_LIMIT = 50000;

export const TIER_LABELS = Object.freeze({
  light: '经济',
  standard: '标准',
  pro: '进阶',
  flagship: '旗舰',
});

export const PLAN_TIER_ORDER = Object.freeze({
  free: 0,
  pro: 1,
  trial_max: 2,
  max: 2,
});

export const PLAN_TIER_LABELS = Object.freeze({
  free: '免费版',
  trial_max: 'Max 体验会员',
  pro: '标准月卡 Pro',
  max: '旗舰月卡 Max',
});

export const PLAN_TIER_SHORT = Object.freeze({
  free: '免费',
  trial_max: 'Max体验',
  pro: 'Pro',
  max: 'Max',
});

const LONG_CONTEXT_THRESHOLD = 272_000;

// Live OpenRouter API reference prices (USD per 1M tokens)
const MODEL_PRICE_TABLE = Object.freeze({
  // OpenAI GPT-6 series (Codex)
  'gpt-6-luna': { tier: 'light', requiredTier: 'free', longContext: true, inputUsdPerM: 0.10, cachedReadUsdPerM: 0.01, cachedWriteUsdPerM: 0.125, outputUsdPerM: 0.50 },
  'gpt-6-luna-pro': { tier: 'light', requiredTier: 'free', longContext: true, inputUsdPerM: 0.10, cachedReadUsdPerM: 0.01, cachedWriteUsdPerM: 0.125, outputUsdPerM: 0.50 },
  'gpt-6.1-terra': { tier: 'standard', requiredTier: 'pro', longContext: true, inputUsdPerM: 1.00, cachedReadUsdPerM: 0.05, cachedWriteUsdPerM: 1.25, outputUsdPerM: 5.00 },
  'gpt-6.1-terra-pro': { tier: 'standard', requiredTier: 'pro', longContext: true, inputUsdPerM: 1.00, cachedReadUsdPerM: 0.05, cachedWriteUsdPerM: 1.25, outputUsdPerM: 5.00 },
  'gpt-6-sol': { tier: 'standard', requiredTier: 'pro', longContext: true, inputUsdPerM: 2.00, cachedReadUsdPerM: 0.20, cachedWriteUsdPerM: 2.50, outputUsdPerM: 10.00 },
  'gpt-6-sol-pro': { tier: 'standard', requiredTier: 'pro', longContext: true, inputUsdPerM: 2.00, cachedReadUsdPerM: 0.20, cachedWriteUsdPerM: 2.50, outputUsdPerM: 10.00 },
  'gpt-6.1-sol': { tier: 'standard', requiredTier: 'pro', longContext: true, inputUsdPerM: 2.00, cachedReadUsdPerM: 0.10, cachedWriteUsdPerM: 2.50, outputUsdPerM: 10.00 },
  'gpt-6.1-sol-pro': { tier: 'standard', requiredTier: 'pro', longContext: true, inputUsdPerM: 2.00, cachedReadUsdPerM: 0.10, cachedWriteUsdPerM: 2.50, outputUsdPerM: 10.00 },
  'gpt-6.2-sol': { tier: 'standard', requiredTier: 'pro', longContext: true, inputUsdPerM: 2.00, cachedReadUsdPerM: 0.10, cachedWriteUsdPerM: 2.50, outputUsdPerM: 10.00 },
  'gpt-6.2-sol-pro': { tier: 'standard', requiredTier: 'pro', longContext: true, inputUsdPerM: 2.00, cachedReadUsdPerM: 0.10, cachedWriteUsdPerM: 2.50, outputUsdPerM: 10.00 },
  'gpt-6.2-astra': { tier: 'flagship', requiredTier: 'max', longContext: true, inputUsdPerM: 8.00, cachedReadUsdPerM: 0.40, cachedWriteUsdPerM: 10.00, outputUsdPerM: 40.00 },
  'gpt-6.2-astra-pro': { tier: 'flagship', requiredTier: 'max', longContext: true, inputUsdPerM: 8.00, cachedReadUsdPerM: 0.40, cachedWriteUsdPerM: 10.00, outputUsdPerM: 40.00 },
  'gpt-6.3-astra': { tier: 'flagship', requiredTier: 'max', longContext: true, inputUsdPerM: 8.00, cachedReadUsdPerM: 0.40, cachedWriteUsdPerM: 10.00, outputUsdPerM: 40.00 },
  'gpt-6-astra': { tier: 'flagship', requiredTier: 'max', longContext: true, inputUsdPerM: 10.00, cachedReadUsdPerM: 1.00, cachedWriteUsdPerM: 12.50, outputUsdPerM: 50.00 },
  'gpt-6-astra-pro': { tier: 'flagship', requiredTier: 'max', longContext: true, inputUsdPerM: 10.00, cachedReadUsdPerM: 1.00, cachedWriteUsdPerM: 12.50, outputUsdPerM: 50.00 },
  'gpt-6.2-cyber': { tier: 'flagship', requiredTier: 'max', longContext: true, inputUsdPerM: 40.00, cachedReadUsdPerM: 2.00, cachedWriteUsdPerM: 50.00, outputUsdPerM: 200.00 },

  // OpenAI Image & GPT-5 series
  'gpt-image-2.6-flare': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.20, cachedWriteUsdPerM: 0, outputUsdPerM: 10.00 },
  'gpt-image-2.6-sunburst': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.20, cachedWriteUsdPerM: 0, outputUsdPerM: 10.00 },
  'gpt-5.4-nano': { tier: 'light', requiredTier: 'free', inputUsdPerM: 0.20, cachedReadUsdPerM: 0.02, cachedWriteUsdPerM: 0, outputUsdPerM: 1.25 },
  'gpt-5-mini': { tier: 'light', requiredTier: 'free', inputUsdPerM: 0.25, cachedReadUsdPerM: 0.03, cachedWriteUsdPerM: 0, outputUsdPerM: 2.00 },
  'gpt-5.1-codex-mini': { tier: 'light', requiredTier: 'free', inputUsdPerM: 0.25, cachedReadUsdPerM: 0.03, cachedWriteUsdPerM: 0, outputUsdPerM: 2.00 },
  'gpt-5.4-mini': { tier: 'light', requiredTier: 'pro', inputUsdPerM: 0.75, cachedReadUsdPerM: 0.075, cachedWriteUsdPerM: 0, outputUsdPerM: 4.50 },
  'gpt-5': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 1.25, cachedReadUsdPerM: 0.125, cachedWriteUsdPerM: 0, outputUsdPerM: 10.00 },
  'gpt-5.1': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 1.25, cachedReadUsdPerM: 0.125, cachedWriteUsdPerM: 0, outputUsdPerM: 10.00 },
  'gpt-5.1-codex': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 1.25, cachedReadUsdPerM: 0.13, cachedWriteUsdPerM: 0, outputUsdPerM: 10.00 },
  'gpt-5.2': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 1.75, cachedReadUsdPerM: 0.175, cachedWriteUsdPerM: 0, outputUsdPerM: 14.00 },
  'gpt-5.2-codex': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 1.75, cachedReadUsdPerM: 0.175, cachedWriteUsdPerM: 0, outputUsdPerM: 14.00 },
  'gpt-5.3-codex': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 1.75, cachedReadUsdPerM: 0.175, cachedWriteUsdPerM: 0, outputUsdPerM: 14.00 },
  'gpt-5.4': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 2.50, cachedReadUsdPerM: 0.25, cachedWriteUsdPerM: 0, outputUsdPerM: 15.00 },
  'gpt-5.4-pro': { tier: 'flagship', requiredTier: 'max', inputUsdPerM: 30.00, cachedReadUsdPerM: 3.00, cachedWriteUsdPerM: 0, outputUsdPerM: 180.00 },

  // Google Gemini 4 & 3.x / 2.5 series (Agy, live OpenRouter USD/1M)
  'gemini-4-hydrogen': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 1.50, cachedReadUsdPerM: 0.075, cachedWriteUsdPerM: 0, outputUsdPerM: 7.50 },
  'gemini-helium': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 1.50, cachedReadUsdPerM: 0.075, cachedWriteUsdPerM: 0, outputUsdPerM: 7.50 },
  'gemini-4-neon': { tier: 'pro', requiredTier: 'pro', inputUsdPerM: 3.00, cachedReadUsdPerM: 0.15, cachedWriteUsdPerM: 0, outputUsdPerM: 15.00 },
  'gemini-4-carbon': { tier: 'flagship', requiredTier: 'max', inputUsdPerM: 4.00, cachedReadUsdPerM: 0.20, cachedWriteUsdPerM: 0, outputUsdPerM: 20.00 },
  'gemini-4-argon': { tier: 'flagship', requiredTier: 'max', inputUsdPerM: 4.00, cachedReadUsdPerM: 0.20, cachedWriteUsdPerM: 0, outputUsdPerM: 20.00 },
  'gemini-3.8-flash': { tier: 'light', requiredTier: 'pro', inputUsdPerM: 0.825, cachedReadUsdPerM: 0.0825, cachedWriteUsdPerM: 0.0417, outputUsdPerM: 4.125 },
  'gemini-3.7-flash': { tier: 'light', requiredTier: 'pro', inputUsdPerM: 0.75, cachedReadUsdPerM: 0.075, cachedWriteUsdPerM: 0.0417, outputUsdPerM: 3.75 },
  'gemini-3.6-flash': { tier: 'light', requiredTier: 'pro', inputUsdPerM: 0.75, cachedReadUsdPerM: 0.075, cachedWriteUsdPerM: 0.0417, outputUsdPerM: 3.75 },
  'gemini-3.5-flash': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 1.50, cachedReadUsdPerM: 0.15, cachedWriteUsdPerM: 0.0833, outputUsdPerM: 9.00 },
  'gemini-3.5-flash-lite': { tier: 'light', requiredTier: 'free', inputUsdPerM: 0.30, cachedReadUsdPerM: 0.03, cachedWriteUsdPerM: 0.0833, outputUsdPerM: 2.50 },
  'gemini-3.1-pro-preview': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.20, cachedWriteUsdPerM: 0.375, outputUsdPerM: 12.00 },
  'gemini-3.1-flash-lite': { tier: 'light', requiredTier: 'free', inputUsdPerM: 0.25, cachedReadUsdPerM: 0.025, cachedWriteUsdPerM: 0.0833, outputUsdPerM: 1.50 },
  'gemini-3-flash-preview': { tier: 'light', requiredTier: 'pro', inputUsdPerM: 0.50, cachedReadUsdPerM: 0.05, cachedWriteUsdPerM: 0.0833, outputUsdPerM: 3.00 },
  'gemini-2.5-flash-lite': { tier: 'light', requiredTier: 'free', inputUsdPerM: 0.10, cachedReadUsdPerM: 0.01, cachedWriteUsdPerM: 0.0833, outputUsdPerM: 0.40 },

  // Anthropic Claude 5.x series
  'claude-sonnet-5.6': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.10, cachedWriteUsdPerM: 2.50, outputUsdPerM: 10.00 },
  'claude-sonnet-5.5': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.10, cachedWriteUsdPerM: 2.50, outputUsdPerM: 10.00 },
  'claude-sonnet-5': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.20, cachedWriteUsdPerM: 2.50, outputUsdPerM: 10.00 },
  'claude-opus-5.6': { tier: 'flagship', requiredTier: 'max', inputUsdPerM: 4.00, cachedReadUsdPerM: 0.20, cachedWriteUsdPerM: 5.00, outputUsdPerM: 20.00 },
  'claude-opus-5.5': { tier: 'flagship', requiredTier: 'max', inputUsdPerM: 4.00, cachedReadUsdPerM: 0.20, cachedWriteUsdPerM: 5.00, outputUsdPerM: 20.00 },
  'claude-opus-5': { tier: 'flagship', requiredTier: 'max', inputUsdPerM: 5.00, cachedReadUsdPerM: 0.50, cachedWriteUsdPerM: 6.25, outputUsdPerM: 25.00 },

  // xAI Grok 4.x series
  'grok-4.7': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.50, cachedWriteUsdPerM: 0, outputUsdPerM: 6.00 },
  'grok-4.6': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.50, cachedWriteUsdPerM: 0, outputUsdPerM: 6.00 },
  'grok-4.5': { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 2.00, cachedReadUsdPerM: 0.30, cachedWriteUsdPerM: 0, outputUsdPerM: 6.00 },
});

const DEFAULT_FALLBACK_PRICE = Object.freeze({
  tier: 'standard',
  requiredTier: 'pro',
  inputUsdPerM: 2.00,
  cachedReadUsdPerM: 0.10,
  cachedWriteUsdPerM: 2.50,
  outputUsdPerM: 10.00,
});

export const TIER_SUMMARY = Object.freeze([
  { tier: 'light', tierLabel: '经济', requiredTier: 'free', priceLabel: '$0.10/$0.50', examples: 'GPT-6 Luna（免费可用 · $0.10 输入 / $0.01 缓存 / $0.50 输出）' },
  { tier: 'standard', tierLabel: '标准', requiredTier: 'pro', priceLabel: '$1–$2/$5–$10', examples: 'GPT-6.1 Terra（$1/$5）· GPT-6.2 Sol（$2/$10）· Pro 月卡解锁' },
  { tier: 'flagship', tierLabel: '旗舰', requiredTier: 'max', priceLabel: '$8/$40', examples: 'GPT-6.3 Astra（$8/$40）· Max 旗舰月卡解锁' },
]);

export const SUGGESTED_PLANS = Object.freeze([
  { id: 'free', name: '免费版 Free', monthlyPriceCny: 0, period: 'daily', dailyUsd: DEFAULT_FREE_DAILY_USD, note: '每日 $1.00 额度（00:00 重置），可使用 GPT-6 Luna' },
  { id: 'pro_month', name: '标准月卡 Pro（30 天）', monthlyPriceCny: 29, period: 'weekly', weeklyUsd: DEFAULT_PRO_WEEKLY_USD, note: '¥29 / 月 · 每周 $20.00 额度（首次使用起 7 天重置）· 解锁 Luna / Terra / Sol' },
  { id: 'max_month', name: '旗舰月卡 Max（30 天）', monthlyPriceCny: 60, period: 'weekly', weeklyUsd: DEFAULT_MAX_WEEKLY_USD, note: '¥60 / 月 · 每周 $50.00 额度（首次使用起 7 天重置）· 全模型含旗舰 Astra' },
  { id: 'pack_15', name: '永久加油包（$15）', monthlyPriceCny: 15, period: 'permanent', topupUsd: 15, note: '¥15 / 份 · +$15.00 永不过期 · 周期额度用完后自动抵扣' },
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
  if (inputUsdPerM < 3.0) return 'standard';
  if (inputUsdPerM < 5.0) return 'pro';
  return 'flagship';
}

function requiredTierForPrice(inputUsdPerM, tier) {
  if (tier === 'light' && inputUsdPerM <= 0.35) return 'free';
  if (tier === 'flagship' || inputUsdPerM >= 4.0) return 'max';
  return 'pro';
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

function buildPricingRecord(model, { tier, tierLabel, requiredTier, longContext = false, inputUsdPerM, cachedReadUsdPerM, cachedWriteUsdPerM, outputUsdPerM }) {
  const inPrice = Math.max(0, Number(inputUsdPerM) || 0);
  const cacheRead = cachedReadUsdPerM != null ? Math.max(0, Number(cachedReadUsdPerM) || 0) : Math.round(inPrice * 0.1 * 10000) / 10000;
  const cacheWrite = cachedWriteUsdPerM != null ? Math.max(0, Number(cachedWriteUsdPerM) || 0) : 0;
  const outPrice = outputUsdPerM != null ? Math.max(0, Number(outputUsdPerM) || 0) : Math.round(inPrice * 5 * 10000) / 10000;
  const resolvedTier = tier && TIER_LABELS[tier] ? tier : tierForInputPrice(inPrice);
  const resolvedLabel = typeof tierLabel === 'string' && tierLabel.trim() ? tierLabel.trim() : TIER_LABELS[resolvedTier];
  const reqTier = ['free', 'pro', 'max'].includes(requiredTier) ? requiredTier : requiredTierForPrice(inPrice, resolvedTier);
  const multiplier = Math.round((inPrice / BASE_INPUT_USD_PER_M) * 100) / 100;
  return {
    model,
    tier: resolvedTier,
    tierLabel: resolvedLabel,
    requiredTier: reqTier,
    requiredTierLabel: reqTier === 'free' ? '免费' : PLAN_TIER_SHORT[reqTier],
    longContext: Boolean(longContext),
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
    const inputUsdPerM = Math.round(BASE_INPUT_USD_PER_M * entry * 10000) / 10000;
    return buildPricingRecord(model, {
      inputUsdPerM,
      cachedReadUsdPerM: Math.round(0.01 * entry * 10000) / 10000,
      cachedWriteUsdPerM: Math.round(0.125 * entry * 10000) / 10000,
      outputUsdPerM: Math.round(0.50 * entry * 10000) / 10000,
    });
  }
  if (entry && typeof entry === 'object') {
    const inUsd = Number(entry.inputUsdPerM ?? entry.input);
    if (Number.isFinite(inUsd) && inUsd > 0) {
      return buildPricingRecord(model, {
        tier: entry.tier,
        tierLabel: entry.tierLabel,
        requiredTier: entry.requiredTier,
        longContext: entry.longContext,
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
        requiredTier: entry.requiredTier,
        inputUsdPerM,
        cachedReadUsdPerM: Math.round(0.01 * mult * 10000) / 10000,
        cachedWriteUsdPerM: Math.round(0.125 * mult * 10000) / 10000,
        outputUsdPerM: Math.round(0.50 * mult * 10000) / 10000,
      });
    }
  }
  return null;
}

function builtInPrice(idLower) {
  if (!idLower) return DEFAULT_FALLBACK_PRICE;
  const clean = idLower.replace(/^(?:openai|google|anthropic|x-ai)\//, '');
  if (MODEL_PRICE_TABLE[clean]) return MODEL_PRICE_TABLE[clean];
  // Strip trailing effort suffixes like -low / -medium / -high / -xhigh
  const stripped = clean.replace(/-(?:low|medium|high|xhigh)$/, '');
  if (MODEL_PRICE_TABLE[stripped]) return MODEL_PRICE_TABLE[stripped];
  if (clean.includes('cyber')) return MODEL_PRICE_TABLE['gpt-6.2-cyber'];
  if (clean.includes('luna')) return MODEL_PRICE_TABLE['gpt-6-luna'];
  if (clean.includes('terra')) return MODEL_PRICE_TABLE['gpt-6.1-terra'];
  if (clean.includes('astra')) return MODEL_PRICE_TABLE['gpt-6.3-astra'];
  if (clean.includes('sol')) return MODEL_PRICE_TABLE['gpt-6.2-sol'];
  if (clean.includes('gemini-4-neon') || clean.includes('orchestrator-neon')) return MODEL_PRICE_TABLE['gemini-4-neon'];
  if (clean.includes('gemini-4-carbon') || clean.includes('gemini-4-argon') || clean.includes('pro-orchestrator')) return MODEL_PRICE_TABLE['gemini-4-carbon'];
  if (clean.includes('gemini-4-hydrogen') || clean.includes('gemini-helium')) return MODEL_PRICE_TABLE['gemini-4-hydrogen'];
  if (/^claude-opus-5[.-][56]/.test(clean)) return MODEL_PRICE_TABLE['claude-opus-5.6'];
  if (/^claude-opus/.test(clean)) return MODEL_PRICE_TABLE['claude-opus-5'];
  if (/^claude-sonnet-5/.test(clean)) return MODEL_PRICE_TABLE['claude-sonnet-5.6'];
  if (/^claude-sonnet/.test(clean)) return { tier: 'standard', requiredTier: 'pro', inputUsdPerM: 3.00, cachedReadUsdPerM: 0.30, cachedWriteUsdPerM: 3.75, outputUsdPerM: 15.00 };
  if (/(?:^|[-_.])(nano|flash-lite|lite)(?:$|[-_.])/.test(clean)) return MODEL_PRICE_TABLE['gpt-5.4-nano'];
  if (/(?:^|[-_.])(mini|haiku)(?:$|[-_.])/.test(clean)) return MODEL_PRICE_TABLE['gpt-5-mini'];
  if (/^gpt-oss\b/.test(clean)) return { tier: 'light', requiredTier: 'free', inputUsdPerM: 0.15, cachedReadUsdPerM: 0.015, cachedWriteUsdPerM: 0, outputUsdPerM: 0.60 };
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

export function requiredTierForModel(modelId, options = {}) {
  return modelPricing(modelId, options).requiredTier || 'pro';
}

export function canTierUseModel(userTier, modelId, { exempt = false, overrides } = {}) {
  if (exempt) return true;
  const required = requiredTierForModel(modelId, { overrides });
  const userRank = PLAN_TIER_ORDER[userTier] ?? 0;
  const reqRank = PLAN_TIER_ORDER[required] ?? 1;
  return userRank >= reqRank;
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

export function calculateCostMicroUsd(usage = {}, options = {}) {
  const costUsd = calculateCostUsd(usage, options);
  if (costUsd <= 0) return 0;
  return Math.max(1, Math.round(costUsd * MICRO_USD_PER_USD));
}

export function calculateCredits(usage = {}, options = {}) {
  const costUsd = calculateCostUsd(usage, options);
  if (costUsd <= 0) return 0;
  return Math.max(1, Math.round(costUsd * CREDITS_PER_USD));
}

export function microToUsd(microUsd, decimals = 4) {
  const factor = 10 ** decimals;
  return Math.round(((Number(microUsd) || 0) / MICRO_USD_PER_USD) * factor) / factor;
}

export function usdToMicro(usd) {
  const n = Number(usd);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * MICRO_USD_PER_USD);
}

export function formatUsd(usd, { smallPrecision = false } = {}) {
  const v = Math.max(0, Number(usd) || 0);
  if (v === 0) return '$0.00';
  if (smallPrecision && v < 0.01) {
    return `$${v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`;
  }
  return `$${v.toFixed(2)}`;
}

export function formatMicroUsd(microUsd, opts = {}) {
  return formatUsd((Number(microUsd) || 0) / MICRO_USD_PER_USD, opts);
}

export function formatCredits(count) {
  // Legacy helper kept for compatibility; formats USD when passed small decimals or integer credits
  return `${Math.max(0, Math.round(Number(count) || 0)).toLocaleString('zh-CN')} 点`;
}

function parseSinceSpec(raw) {
  const s = String(raw || '').trim();
  if (!s || ['all', 'none', 'off', '0'].includes(s.toLowerCase())) return { iso: null, label: null };
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const utcMidnight = Date.parse(`${s}T00:00:00.000Z`);
    if (Number.isFinite(utcMidnight)) {
      return { iso: new Date(utcMidnight - SHANGHAI_OFFSET_MS).toISOString(), label: s };
    }
  } else {
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed)) {
      return {
        iso: new Date(parsed).toISOString(),
        label: new Date(parsed + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10),
      };
    }
  }
  return { iso: null, label: null };
}

export function resolveCreditsScope({
  since = process.env.PLATFORM_CREDITS_SINCE,
  agySince = process.env.PLATFORM_AGY_CREDITS_SINCE,
  harness = process.env.PLATFORM_CREDITS_HARNESS,
} = {}) {
  const rawSince = since === undefined ? DEFAULT_CREDITS_SINCE : String(since || '').trim();
  const { iso: sinceIso, label: sinceLabel } = parseSinceSpec(rawSince);
  const { iso: parsedAgyIso, label: parsedAgyLabel } = parseSinceSpec(agySince);
  const agySinceIso = parsedAgyIso && (!sinceIso || parsedAgyIso > sinceIso) ? parsedAgyIso : sinceIso;
  const agySinceLabel = parsedAgyIso ? parsedAgyLabel : sinceLabel;

  const rawHarness = harness === undefined ? DEFAULT_CREDITS_HARNESS : String(harness || '').trim();
  let harnesses = null;
  if (rawHarness && rawHarness.toLowerCase() !== 'all' && rawHarness !== '*') {
    const items = rawHarness.split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
    if (items.length) harnesses = new Set(items);
  }
  const harnessLabel = harnesses ? [...harnesses].join(',') : 'all';

  return { sinceIso, sinceLabel, agySinceIso, agySinceLabel, harnesses, harnessLabel };
}

function matchesScope(row, scope) {
  const h = String(row.harness || '').toLowerCase();
  if (h === 'sub2api') {
    if (scope.harnesses && !scope.harnesses.has('codex') && !scope.harnesses.has('sub2api')) return false;
    if (scope.sinceIso && String(row.created_at || '') < scope.sinceIso) return false;
    return true;
  }
  if (scope.harnesses && !scope.harnesses.has(h)) return false;
  const floorIso = h === 'agy' ? (scope.agySinceIso || scope.sinceIso) : scope.sinceIso;
  if (floorIso && String(row.created_at || '') < floorIso) return false;
  return true;
}

// Local SQLite Codex turns (excluding botmux) executed after a user was linked to Sub2API
// are already billed verbatim in Sub2API managed-key usage_logs; skip them when merging
// Sub2API managed rows so every request is counted exactly once.
export function isShadowedBySub2Api(row, sub2apiUsage) {
  if (!sub2apiUsage?.reachable) return false;
  if (String(row.harness || '').toLowerCase() !== 'codex') return false;
  if (String(row.job_id || '').startsWith('botmux:')) return false;
  const linkedAt = (row.assistant_id && sub2apiUsage.linkedAtByAssistant?.get(row.assistant_id))
    || (row.user_id && sub2apiUsage.linkedAtByUser?.get(row.user_id))
    || null;
  if (!linkedAt) return false;
  return String(row.created_at || '') >= linkedAt;
}

export function rowCostMicroUsd(row, options = {}) {
  if (row && typeof row.cost_micro_usd === 'number' && Number.isFinite(row.cost_micro_usd)) {
    return Math.max(0, Math.round(row.cost_micro_usd));
  }
  return calculateCostMicroUsd(row, options);
}

function parseUsdEnv(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (['0', 'off', 'none', 'false', 'unlimited'].includes(s)) return 0;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n * 100) / 100;
}

export function resolveQuotaPolicy(store = null, env = process.env) {
  const stored = store?.get?.('billing:quota-policy');
  const baseFree = parseUsdEnv(env.PLATFORM_FREE_DAILY_USD, DEFAULT_FREE_DAILY_USD);
  const baseTrialMax = parseUsdEnv(env.PLATFORM_TRIAL_MAX_WEEKLY_USD, DEFAULT_TRIAL_MAX_WEEKLY_USD);
  const basePro = parseUsdEnv(env.PLATFORM_PRO_WEEKLY_USD, DEFAULT_PRO_WEEKLY_USD);
  const baseMax = parseUsdEnv(env.PLATFORM_MAX_WEEKLY_USD, DEFAULT_MAX_WEEKLY_USD);
  const freeDailyUsd = stored && typeof stored.freeDailyUsd === 'number' && stored.freeDailyUsd >= 0 ? stored.freeDailyUsd : baseFree;
  const trialMaxWeeklyUsd = stored && typeof stored.trialMaxWeeklyUsd === 'number' && stored.trialMaxWeeklyUsd >= 0 ? stored.trialMaxWeeklyUsd : baseTrialMax;
  const proWeeklyUsd = stored && typeof stored.proWeeklyUsd === 'number' && stored.proWeeklyUsd >= 0 ? stored.proWeeklyUsd : basePro;
  const maxWeeklyUsd = stored && typeof stored.maxWeeklyUsd === 'number' && stored.maxWeeklyUsd >= 0 ? stored.maxWeeklyUsd : baseMax;
  return {
    freeDailyUsd,
    trialMaxWeeklyUsd,
    proWeeklyUsd,
    maxWeeklyUsd,
    freeDailyMicroUsd: usdToMicro(freeDailyUsd),
    trialMaxWeeklyMicroUsd: usdToMicro(trialMaxWeeklyUsd),
    proWeeklyMicroUsd: usdToMicro(proWeeklyUsd),
    maxWeeklyMicroUsd: usdToMicro(maxWeeklyUsd),
  };
}

// Legacy helpers kept for backwards compatibility
export function resolveWeeklyCreditLimit(raw = process.env.PLATFORM_WEEKLY_CREDIT_LIMIT) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return Math.round(parseUsdEnv(process.env.PLATFORM_FREE_DAILY_USD, DEFAULT_FREE_DAILY_USD) * CREDITS_PER_USD);
  const s = String(raw).trim().toLowerCase();
  if (['0', 'off', 'none', 'false', 'unlimited'].includes(s)) return 0;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_WEEKLY_CREDIT_LIMIT;
}

export function resolveMemberWeeklyCreditLimit(raw = process.env.PLATFORM_MEMBER_WEEKLY_CREDIT_LIMIT) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return Math.round(parseUsdEnv(process.env.PLATFORM_MAX_WEEKLY_USD, DEFAULT_MAX_WEEKLY_USD) * CREDITS_PER_USD);
  const s = String(raw).trim().toLowerCase();
  if (['0', 'off', 'none', 'false', 'unlimited'].includes(s)) return 0;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MEMBER_WEEKLY_CREDIT_LIMIT;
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
  const tomorrowResetAt = todayStartMs + 86_400_000;
  const tomorrowShifted = new Date(tomorrowResetAt + SHANGHAI_OFFSET_MS);
  const tomorrowResetLabel = `${tomorrowShifted.toISOString().slice(0, 10)} 00:00`;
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
  const weekKey = weekStartShifted.toISOString().slice(0, 10);
  return {
    todayKey,
    monthKey,
    todayStart,
    tomorrowResetAt,
    tomorrowResetLabel,
    monthStart,
    weekStart,
    weekKey,
    weekResetAt,
    weekRangeLabel,
    weekResetLabel,
  };
}

function emptyBucket() {
  return { turns: 0, microUsd: 0, costUsd: 0, credits: 0, totalTokens: 0, inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 };
}

function addToBucket(bucket, row, microUsd) {
  bucket.turns += 1;
  bucket.microUsd += microUsd;
  bucket.costUsd = microToUsd(bucket.microUsd, 4);
  bucket.credits = Math.round(bucket.microUsd / 1000);
  bucket.totalTokens += Number(row.total_tokens) || 0;
  bucket.inputTokens += Number(row.input_tokens) || 0;
  bucket.cachedReadTokens += Number(row.cached_read_tokens) || 0;
  bucket.outputTokens += Number(row.output_tokens) || 0;
}

export function resolveQuotaWindows({ now = Date.now(), since, harness, quotaSince } = {}) {
  const boundaries = shanghaiBoundaries(now);
  const scope = resolveCreditsScope({ since, harness });
  const weeklySince = resolveWeeklyQuotaSince(quotaSince);

  let dailyFloor = boundaries.todayStart;
  if (scope.sinceIso && scope.sinceIso > dailyFloor) dailyFloor = scope.sinceIso;
  if (weeklySince && weeklySince.sinceIso > dailyFloor) dailyFloor = weeklySince.sinceIso;

  let weeklyFloor = boundaries.weekStart;
  if (scope.sinceIso && scope.sinceIso > weeklyFloor) weeklyFloor = scope.sinceIso;
  const effectiveSinceLabel = weeklySince && weeklySince.sinceIso > weeklyFloor ? weeklySince.sinceLabel : null;
  if (weeklySince && weeklySince.sinceIso > weeklyFloor) weeklyFloor = weeklySince.sinceIso;

  return { boundaries, scope, dailyFloor, weeklyFloor, effectiveSinceLabel };
}

export function buildQuotaSummary(user, {
  tier = 'free',
  dailyUsedMicroUsd = 0,
  dailyTurns = 0,
  weeklyUsedMicroUsd = 0,
  weeklyTurns = 0,
  topupMicroUsd = 0,
  exempt = false,
  policy,
  windows,
} = {}) {
  const resolvedTier = ['free', 'trial_max', 'pro', 'max'].includes(tier) ? tier : 'free';
  const isMember = resolvedTier !== 'free';
  const isTrial = resolvedTier === 'trial_max';
  const isExempt = Boolean(exempt || user?.role === 'admin');
  const pol = policy || resolveQuotaPolicy();
  const win = windows || resolveQuotaWindows();
  const b = win.boundaries;

  const period = isMember ? 'weekly' : 'daily';
  const periodLabel = isTrial ? '体验期' : (isMember ? '本周' : '今日');
  const periodKey = isMember ? `week:${b.weekKey}` : `day:${b.todayKey}`;
  const limitMicroUsd = resolvedTier === 'max'
    ? pol.maxWeeklyMicroUsd
    : resolvedTier === 'trial_max'
      ? pol.trialMaxWeeklyMicroUsd
      : resolvedTier === 'pro'
        ? pol.proWeeklyMicroUsd
        : pol.freeDailyMicroUsd;
  const usedMicroUsd = isMember ? Math.max(0, Math.round(weeklyUsedMicroUsd)) : Math.max(0, Math.round(dailyUsedMicroUsd));
  const turns = isMember ? weeklyTurns : dailyTurns;
  const topup = Math.max(0, Math.round(Number(topupMicroUsd) || 0));

  const enabled = limitMicroUsd > 0;
  const periodRemainingMicroUsd = enabled ? Math.max(0, limitMicroUsd - usedMicroUsd) : null;
  const totalRemainingMicroUsd = enabled ? periodRemainingMicroUsd + topup : null;
  const percent = enabled && limitMicroUsd > 0 ? Math.min(100, Math.round((usedMicroUsd / limitMicroUsd) * 100)) : 0;
  const exceeded = Boolean(enabled && !isExempt && totalRemainingMicroUsd <= 0);
  const usingTopup = Boolean(enabled && !isExempt && periodRemainingMicroUsd === 0 && topup > 0);
  const nearLimit = Boolean(enabled && !isExempt && !exceeded && percent >= 80);

  const resetAt = isMember ? b.weekResetAt : b.tomorrowResetAt;
  const resetLabel = isMember ? b.weekResetLabel : b.tomorrowResetLabel;

  return {
    unit: 'usd',
    enabled,
    exempt: isExempt,
    tier: resolvedTier,
    tierLabel: PLAN_TIER_LABELS[resolvedTier],
    member: isMember,
    isTrial,
    period,
    periodLabel,
    periodKey,
    limitMicroUsd,
    limitUsd: microToUsd(limitMicroUsd, 2),
    usedMicroUsd,
    usedUsd: microToUsd(usedMicroUsd, 4),
    periodRemainingMicroUsd,
    periodRemainingUsd: periodRemainingMicroUsd == null ? null : microToUsd(periodRemainingMicroUsd, 4),
    topupMicroUsd: topup,
    topupUsd: microToUsd(topup, 4),
    totalRemainingMicroUsd,
    totalRemainingUsd: totalRemainingMicroUsd == null ? null : microToUsd(totalRemainingMicroUsd, 4),
    turns,
    percent,
    nearLimit,
    usingTopup,
    exceeded,
    resetAt,
    resetLabel,
    // Policy summary for UI
    freeDailyUsd: pol.freeDailyUsd,
    trialMaxWeeklyUsd: pol.trialMaxWeeklyUsd,
    proWeeklyUsd: pol.proWeeklyUsd,
    maxWeeklyUsd: pol.maxWeeklyUsd,
    // Backwards-compatible fields
    limit: Math.round(limitMicroUsd / 1000),
    memberLimit: Math.round(pol.maxWeeklyMicroUsd / 1000),
    used: Math.round(usedMicroUsd / 1000),
    remaining: totalRemainingMicroUsd == null ? null : Math.round(totalRemainingMicroUsd / 1000),
    weekStart: b.weekStart,
    effectiveStart: isMember ? win.weeklyFloor : win.dailyFloor,
    effectiveSinceLabel: isMember ? win.effectiveSinceLabel : null,
    weekResetAt: resetAt,
    weekRangeLabel: isMember ? b.weekRangeLabel : b.todayKey,
    weekResetLabel: resetLabel,
  };
}

// Backwards-compatible alias
export function buildWeeklyQuotaSummary(user, opts = {}) {
  const tier = opts.tier || (opts.member ? 'max' : 'free');
  const usedMicro = opts.usedMicroUsd != null ? opts.usedMicroUsd : (Number(opts.used) || 0) * 1000;
  return buildQuotaSummary(user, {
    tier,
    dailyUsedMicroUsd: tier === 'free' ? usedMicro : (opts.dailyUsedMicroUsd || 0),
    dailyTurns: tier === 'free' ? (opts.turns || 0) : (opts.dailyTurns || 0),
    weeklyUsedMicroUsd: tier !== 'free' ? usedMicro : (opts.weeklyUsedMicroUsd || 0),
    weeklyTurns: tier !== 'free' ? (opts.turns || 0) : (opts.weeklyTurns || 0),
    topupMicroUsd: opts.topupMicroUsd || 0,
    exempt: opts.exempt,
    policy: opts.policy,
    windows: opts.windows,
  });
}

export function summarizeAllUsersQuota(db, { now = Date.now(), overrides, since, harness, quotaSince } = {}) {
  const windows = resolveQuotaWindows({ now, since, harness, quotaSince });
  const earliest = windows.weeklyFloor < windows.dailyFloor ? windows.weeklyFloor : windows.dailyFloor;
  const byUser = new Map();
  const rows = db.prepare(`
    SELECT a.user_id, tu.harness, tu.model, tu.input_tokens, tu.cached_read_tokens, tu.cached_write_tokens, tu.output_tokens, tu.total_tokens, tu.created_at
    FROM token_usage tu
    JOIN assistants a ON a.id = tu.assistant_id
    WHERE tu.created_at >= ?
  `).all(earliest);
  for (const row of rows) {
    if (!matchesScope(row, windows.scope)) continue;
    const microUsd = calculateCostMicroUsd(row, { overrides });
    let bucket = byUser.get(row.user_id);
    if (!bucket) {
      bucket = { dailyUsedMicroUsd: 0, dailyTurns: 0, weeklyUsedMicroUsd: 0, weeklyTurns: 0 };
      byUser.set(row.user_id, bucket);
    }
    if (row.created_at >= windows.weeklyFloor) {
      bucket.weeklyUsedMicroUsd += microUsd;
      bucket.weeklyTurns += 1;
    }
    if (row.created_at >= windows.dailyFloor) {
      bucket.dailyUsedMicroUsd += microUsd;
      bucket.dailyTurns += 1;
    }
  }
  return { windows, byUser };
}

export function summarizeUserQuota(db, user, {
  now = Date.now(),
  tier = 'free',
  exempt = false,
  topupMicroUsd = 0,
  policy,
  overrides,
  since,
  harness,
  quotaSince,
} = {}) {
  const windows = resolveQuotaWindows({ now, since, harness, quotaSince });
  const isMember = tier === 'pro' || tier === 'max' || tier === 'trial_max';
  const floorStart = isMember ? windows.weeklyFloor : windows.dailyFloor;
  let usedMicroUsd = 0;
  let turns = 0;
  if (user?.id) {
    const rows = db.prepare(`
      SELECT tu.harness, tu.model, tu.input_tokens, tu.cached_read_tokens, tu.cached_write_tokens, tu.output_tokens, tu.total_tokens, tu.created_at
      FROM token_usage tu
      JOIN assistants a ON a.id = tu.assistant_id
      WHERE a.user_id = ? AND tu.created_at >= ?
    `).all(user.id, floorStart);
    for (const row of rows) {
      if (!matchesScope(row, windows.scope)) continue;
      usedMicroUsd += calculateCostMicroUsd(row, { overrides });
      turns += 1;
    }
  }
  return buildQuotaSummary(user, {
    tier,
    dailyUsedMicroUsd: isMember ? 0 : usedMicroUsd,
    dailyTurns: isMember ? 0 : turns,
    weeklyUsedMicroUsd: isMember ? usedMicroUsd : 0,
    weeklyTurns: isMember ? turns : 0,
    topupMicroUsd,
    exempt,
    policy,
    windows,
  });
}

// Backwards-compatible aliases
export const summarizeAllUsersWeeklyCredits = summarizeAllUsersQuota;
export const summarizeUserWeeklyQuota = (db, user, opts = {}) => {
  const tier = opts.tier || (opts.member ? 'max' : 'free');
  return summarizeUserQuota(db, user, { ...opts, tier });
};

export function assistantCreditPreview(db, assistantId, { now = Date.now(), overrides, since, harness, quotaSince, sub2apiUsage = null } = {}) {
  const { todayKey, monthKey, todayStart, monthStart, weekStart, weekRangeLabel, weekResetLabel, tomorrowResetLabel } = shanghaiBoundaries(now);
  const scope = resolveCreditsScope({ since, harness });
  const weeklySince = resolveWeeklyQuotaSince(quotaSince);
  const weekEffectiveStart = weeklySince && weeklySince.sinceIso > weekStart ? weeklySince.sinceIso : weekStart;
  const weekEffectiveSinceLabel = weeklySince && weeklySince.sinceIso > weekStart ? weeklySince.sinceLabel : null;
  const earliestWindow = weekStart < monthStart ? weekStart : monthStart;
  const floorStart = scope.sinceIso && scope.sinceIso > earliestWindow ? scope.sinceIso : earliestWindow;
  const localRows = db.prepare(
    'SELECT assistant_id, job_id, harness, model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage WHERE assistant_id=? AND created_at>=?'
  ).all(assistantId, floorStart);
  const extraRows = sub2apiUsage?.reachable
    ? sub2apiUsage.rows.filter(r => r.assistant_id === assistantId && String(r.created_at || '') >= floorStart)
    : [];
  let todayMicro = 0, weekMicro = 0, monthMicro = 0, todayTurns = 0, weekTurns = 0, monthTurns = 0;
  for (const row of [...localRows, ...extraRows]) {
    if (isShadowedBySub2Api(row, sub2apiUsage)) continue;
    if (!matchesScope(row, scope)) continue;
    const micro = rowCostMicroUsd(row, { overrides });
    if (row.created_at >= monthStart) {
      monthMicro += micro;
      monthTurns += 1;
    }
    if (row.created_at >= weekEffectiveStart) {
      weekMicro += micro;
      weekTurns += 1;
    }
    if (row.created_at >= todayStart) {
      todayMicro += micro;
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
    tomorrowResetLabel,
    todayMicroUsd: todayMicro,
    weekMicroUsd: weekMicro,
    monthMicroUsd: monthMicro,
    todayUsd: microToUsd(todayMicro, 4),
    weekUsd: microToUsd(weekMicro, 4),
    monthUsd: microToUsd(monthMicro, 4),
    // Legacy compatibility fields
    todayCredits: Math.round(todayMicro / 1000),
    weekCredits: Math.round(weekMicro / 1000),
    monthCredits: Math.round(monthMicro / 1000),
    todayTurns,
    weekTurns,
    monthTurns,
  };
}

export function summarizeAssistantCredits(db, assistantId, { now = Date.now(), overrides, since, harness, quotaSince, sub2apiUsage = null } = {}) {
  const { todayKey, monthKey, todayStart, monthStart, weekStart, weekRangeLabel, weekResetLabel, tomorrowResetLabel } = shanghaiBoundaries(now);
  const scope = resolveCreditsScope({ since, harness });
  const weeklySince = resolveWeeklyQuotaSince(quotaSince);
  const weekEffectiveStart = weeklySince && weeklySince.sinceIso > weekStart ? weeklySince.sinceIso : weekStart;
  const weekEffectiveSinceLabel = weeklySince && weeklySince.sinceIso > weekStart ? weeklySince.sinceLabel : null;
  const localRows = scope.sinceIso
    ? db.prepare(
      'SELECT assistant_id, job_id, harness, model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage WHERE assistant_id=? AND created_at>=?'
    ).all(assistantId, scope.sinceIso)
    : db.prepare(
      'SELECT assistant_id, job_id, harness, model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage WHERE assistant_id=?'
    ).all(assistantId);
  const extraRows = sub2apiUsage?.reachable
    ? sub2apiUsage.rows.filter(r => r.assistant_id === assistantId && (!scope.sinceIso || String(r.created_at || '') >= scope.sinceIso))
    : [];

  const today = emptyBucket();
  const week = emptyBucket();
  const month = emptyBucket();
  const total = emptyBucket();
  const monthModelMap = new Map();

  for (const row of [...localRows, ...extraRows]) {
    if (isShadowedBySub2Api(row, sub2apiUsage)) continue;
    if (!matchesScope(row, scope)) continue;
    const microUsd = rowCostMicroUsd(row, { overrides });
    addToBucket(total, row, microUsd);
    if (row.created_at >= weekEffectiveStart) {
      addToBucket(week, row, microUsd);
    }
    if (row.created_at >= monthStart) {
      addToBucket(month, row, microUsd);
      const modelId = String(row.model || 'unknown');
      let entry = monthModelMap.get(modelId);
      if (!entry) {
        const p = modelPricing(modelId, { overrides });
        entry = {
          model: modelId,
          tier: p.tier,
          tierLabel: p.tierLabel,
          requiredTier: p.requiredTier,
          requiredTierLabel: p.requiredTierLabel,
          multiplier: p.multiplier,
          rateLabel: p.rateLabel,
          priceLabel: p.priceLabel,
          turns: 0,
          microUsd: 0,
          costUsd: 0,
          credits: 0,
          totalTokens: 0,
        };
        monthModelMap.set(modelId, entry);
      }
      entry.turns += 1;
      entry.microUsd += microUsd;
      entry.costUsd = microToUsd(entry.microUsd, 4);
      entry.credits = Math.round(entry.microUsd / 1000);
      entry.totalTokens += Number(row.total_tokens) || 0;
    }
    if (row.created_at >= todayStart) {
      addToBucket(today, row, microUsd);
    }
  }

  const monthByModel = [...monthModelMap.values()]
    .sort((a, b) => b.microUsd - a.microUsd || b.turns - a.turns);

  return {
    billingMode: BILLING_MODE,
    scope: { since: scope.sinceLabel, harness: scope.harnessLabel },
    todayKey,
    monthKey,
    weekRangeLabel,
    weekEffectiveSinceLabel,
    weekResetLabel,
    tomorrowResetLabel,
    today,
    week,
    month,
    total,
    monthByModel,
    tiers: TIER_SUMMARY,
    formula: {
      unit: 'USD',
      pricingSource: 'OpenRouter',
    },
  };
}

export function summarizePlatformCredits(db, { todayStart, day7Start, day30Start, overrides, since, harness, sub2apiUsage = null } = {}) {
  const scope = resolveCreditsScope({ since, harness });
  const localRows = scope.sinceIso
    ? db.prepare(
      'SELECT assistant_id, job_id, harness, model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage WHERE created_at>=?'
    ).all(scope.sinceIso)
    : db.prepare(
      'SELECT assistant_id, job_id, harness, model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage'
    ).all();
  const extraRows = sub2apiUsage?.reachable
    ? sub2apiUsage.rows.filter(r => !scope.sinceIso || String(r.created_at || '') >= scope.sinceIso)
    : [];

  let totalMicro = 0, todayMicro = 0, last7dMicro = 0, last30dMicro = 0;
  const byAssistant = new Map();
  const byModel = new Map();

  for (const row of [...localRows, ...extraRows]) {
    if (isShadowedBySub2Api(row, sub2apiUsage)) continue;
    if (!matchesScope(row, scope)) continue;
    const micro = rowCostMicroUsd(row, { overrides });
    totalMicro += micro;
    const isToday = todayStart && row.created_at >= todayStart;
    const is7d = day7Start && row.created_at >= day7Start;
    const is30d = day30Start && row.created_at >= day30Start;
    if (isToday) todayMicro += micro;
    if (is7d) last7dMicro += micro;
    if (is30d) last30dMicro += micro;

    let a = byAssistant.get(row.assistant_id);
    if (!a) {
      a = {
        totalMicroUsd: 0, todayMicroUsd: 0, last7dMicroUsd: 0,
        totalCredits: 0, todayCredits: 0, last7dCredits: 0,
        totalCostUsd: 0, todayCostUsd: 0, last7dCostUsd: 0,
      };
      byAssistant.set(row.assistant_id, a);
    }
    a.totalMicroUsd += micro;
    a.totalCostUsd = microToUsd(a.totalMicroUsd, 4);
    a.totalCredits = Math.round(a.totalMicroUsd / 1000);
    if (isToday) {
      a.todayMicroUsd += micro;
      a.todayCostUsd = microToUsd(a.todayMicroUsd, 4);
      a.todayCredits = Math.round(a.todayMicroUsd / 1000);
    }
    if (is7d) {
      a.last7dMicroUsd += micro;
      a.last7dCostUsd = microToUsd(a.last7dMicroUsd, 4);
      a.last7dCredits = Math.round(a.last7dMicroUsd / 1000);
    }

    const modelKey = String(row.model || 'unknown');
    let m = byModel.get(modelKey);
    if (!m) {
      m = {
        totalMicroUsd: 0, todayMicroUsd: 0, last7dMicroUsd: 0,
        totalCredits: 0, todayCredits: 0, last7dCredits: 0,
        totalCostUsd: 0, todayCostUsd: 0, last7dCostUsd: 0,
      };
      byModel.set(modelKey, m);
    }
    m.totalMicroUsd += micro;
    m.totalCostUsd = microToUsd(m.totalMicroUsd, 4);
    m.totalCredits = Math.round(m.totalMicroUsd / 1000);
    if (isToday) {
      m.todayMicroUsd += micro;
      m.todayCostUsd = microToUsd(m.todayMicroUsd, 4);
      m.todayCredits = Math.round(m.todayMicroUsd / 1000);
    }
    if (is7d) {
      m.last7dMicroUsd += micro;
      m.last7dCostUsd = microToUsd(m.last7dMicroUsd, 4);
      m.last7dCredits = Math.round(m.last7dMicroUsd / 1000);
    }
  }

  return {
    scope: { since: scope.sinceLabel, harness: scope.harnessLabel },
    totalCredits: Math.round(totalMicro / 1000),
    todayCredits: Math.round(todayMicro / 1000),
    last7dCredits: Math.round(last7dMicro / 1000),
    last30dCredits: Math.round(last30dMicro / 1000),
    totalCostUsd: microToUsd(totalMicro, 2),
    todayCostUsd: microToUsd(todayMicro, 2),
    last7dCostUsd: microToUsd(last7dMicro, 2),
    last30dCostUsd: microToUsd(last30dMicro, 2),
    byAssistant,
    byModel,
  };
}

function mdCell(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').trim();
}

export function formatUsageCommandText(summary, { currentModel, isGuest = false, guestTurns = null, membershipLine = '', weeklyQuota = null, quota = null } = {}) {
  const q = quota || weeklyQuota;
  const curPricing = modelPricing(currentModel);
  const lines = [
    'API 额度与用量统计（美元 · OpenRouter 口径）',
    `当前模型：${currentModel || '默认'} [${curPricing.tierLabel} · ${curPricing.priceLabel}/1M]`,
  ];
  if (q?.enabled) {
    const periodTitle = q.period === 'daily'
      ? '每日免费额度'
      : q.tier === 'trial_max'
        ? 'Max 体验会员额度（仅限 wxbot 站内）'
        : `${q.tierLabel}每周额度`;
    if (q.exempt) {
      lines.push(`${periodTitle}：${q.periodLabel}已用 ${formatUsd(q.usedUsd, { smallPrecision: true })}（管理员 / 白名单不限额）`);
    } else if (q.exceeded) {
      lines.push(`${periodTitle}：${q.periodLabel}已用 ${formatUsd(q.usedUsd, { smallPrecision: true })} / ${formatUsd(q.limitUsd)}（已达上限，将于 ${q.resetLabel} 北京时间自动重置）`);
    } else if (q.usingTopup) {
      lines.push(`${periodTitle}：${q.periodLabel}已用完（${formatUsd(q.limitUsd)}），正在使用永久加油包（剩余 ${formatUsd(q.topupUsd)}）`);
    } else {
      const resetText = q.resetAt ? `${q.resetLabel} 重置` : '首次使用起 7 天重置';
      lines.push(`${periodTitle}：${q.periodLabel}已用 ${formatUsd(q.usedUsd, { smallPrecision: true })} / ${formatUsd(q.limitUsd)}（剩余 ${formatUsd(q.periodRemainingUsd, { smallPrecision: true })} · ${q.percent}%，${resetText}）`);
    }
    if (!q.exempt && q.topupUsd > 0 && !q.usingTopup) {
      lines.push(`永久加油包余额：${formatUsd(q.topupUsd)}（永不过期，周期额度用尽后自动抵扣）`);
    }
  }
  lines.push(
    '| 周期 | 已用金额（USD） | 对话轮数 |',
    '| --- | --- | --- |',
    `| 今日（${mdCell(summary.todayKey)}） | ${mdCell(formatUsd(summary.today.costUsd, { smallPrecision: true }))} | ${summary.today.turns} 轮 |`,
    ...(summary.week ? [`| 本周（${mdCell(summary.weekEffectiveSinceLabel ? `${summary.weekEffectiveSinceLabel} 起` : summary.weekRangeLabel)}） | ${mdCell(formatUsd(summary.week.costUsd, { smallPrecision: true }))} | ${summary.week.turns} 轮 |`] : []),
    `| 本月（${mdCell(summary.monthKey)}） | ${mdCell(formatUsd(summary.month.costUsd, { smallPrecision: true }))} | ${summary.month.turns} 轮 |`,
    `| 累计 | ${mdCell(formatUsd(summary.total.costUsd, { smallPrecision: true }))} | ${summary.total.turns} 轮 |`,
  );
  if (isGuest && guestTurns) {
    lines.push(`游客体验额度：已用 ${guestTurns.used}/${guestTurns.limit} 轮（剩余 ${guestTurns.remaining} 轮），绑定正式账号可永久保留资料。`);
  }
  if (summary.monthByModel.length) {
    lines.push('本月模型明细');
    lines.push('| 模型 | 单价（/1M） | 已用金额 | 轮数 |');
    lines.push('| --- | --- | --- | --- |');
    for (const item of summary.monthByModel.slice(0, 6)) {
      lines.push(`| ${mdCell(item.model)} | ${mdCell(item.priceLabel)} | ${mdCell(formatUsd(item.costUsd, { smallPrecision: true }))} | ${item.turns} 轮 |`);
    }
  }
  if (membershipLine) lines.push(membershipLine);
  lines.push('发送 /modellist 查看模型与单价，/pay 查看月卡与加油包。');
  return lines.join('\n');
}
