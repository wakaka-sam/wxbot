// Unified credit metering & model tier pricing (Beta: visible, no hard enforcement yet).

export const BILLING_MODE = 'beta_free';

export const CREDIT_WEIGHTS = Object.freeze({
  input: 1,
  cachedRead: 0.1,
  cachedWrite: 1.25,
  output: 5,
});

export const WEIGHTED_TOKENS_PER_CREDIT = 10000;

export const TIER_LABELS = Object.freeze({
  light: '轻量',
  standard: '标准',
  pro: '进阶',
  flagship: '旗舰',
});

export const TIER_SUMMARY = Object.freeze([
  { tier: 'light', tierLabel: '轻量', multiplier: 0.5, rateLabel: '0.5x', examples: 'Hydrogen / Neon-Low / Carbon-Low / Mini / Flash' },
  { tier: 'standard', tierLabel: '标准', multiplier: 1, rateLabel: '1x', examples: 'GPT-6 Luna / Sol / Neon High / Carbon / Sonnet' },
  { tier: 'pro', tierLabel: '进阶', multiplier: 1.5, rateLabel: '1.5x', examples: 'GPT-6.3 Astra / Neon XHigh / Opus Low·Medium' },
  { tier: 'flagship', tierLabel: '旗舰', multiplier: 2.5, rateLabel: '2.5x', examples: 'Claude Opus 5.5 High' },
]);

export const SUGGESTED_PLANS = Object.freeze([
  { id: 'free', name: '免费版', monthlyPriceCny: 0, monthlyCredits: 300, note: '注册即可获得，适合日常轻量体验' },
  { id: 'pro', name: '标准版 Pro', monthlyPriceCny: 29, monthlyCredits: 3000, note: '主力模型约 150–400 轮/月，满足个人高频使用' },
  { id: 'max', name: '进阶版 Max', monthlyPriceCny: 89, monthlyCredits: 11000, note: '重度 Agent 与旗舰推理用户，折算约 8 折' },
]);

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

function tierForMultiplier(multiplier) {
  if (multiplier <= 0.65) return 'light';
  if (multiplier <= 1.15) return 'standard';
  if (multiplier <= 1.8) return 'pro';
  return 'flagship';
}

function formatMultiplier(multiplier) {
  const rounded = Math.round(multiplier * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : String(rounded)}x`;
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

function normalizeOverrideEntry(entry) {
  if (typeof entry === 'number' && Number.isFinite(entry) && entry > 0) {
    const tier = tierForMultiplier(entry);
    return { tier, tierLabel: TIER_LABELS[tier], multiplier: entry, rateLabel: formatMultiplier(entry) };
  }
  if (entry && typeof entry === 'object') {
    const mult = Number(entry.multiplier ?? entry.rate);
    if (Number.isFinite(mult) && mult > 0) {
      const tier = entry.tier && TIER_LABELS[entry.tier] ? entry.tier : tierForMultiplier(mult);
      const tierLabel = typeof entry.tierLabel === 'string' && entry.tierLabel.trim()
        ? entry.tierLabel.trim()
        : TIER_LABELS[tier];
      return { tier, tierLabel, multiplier: mult, rateLabel: formatMultiplier(mult) };
    }
  }
  return null;
}

function builtInPricing(idLower) {
  if (!idLower) return { tier: 'standard', multiplier: 1 };

  // Flagship & Pro Claude Opus
  if (idLower === 'claude-opus-5-5-high' || /^claude-opus.*-high$/.test(idLower)) {
    return { tier: 'flagship', multiplier: 2.5 };
  }
  if (idLower === 'claude-opus-5-5-low' || idLower === 'claude-opus-5-5-medium') {
    return { tier: 'pro', multiplier: 1.5 };
  }
  if (/^claude-opus/.test(idLower)) {
    return { tier: 'flagship', multiplier: 2 };
  }

  // Light tier (checked before generic xhigh so hydrogen-xhigh stays light)
  if (/^gemini-4-hydrogen/.test(idLower)) return { tier: 'light', multiplier: 0.5 };
  if (idLower === 'gemini-4-neon-low' || idLower === 'gemini-4-carbon-low') {
    return { tier: 'light', multiplier: 0.5 };
  }
  if (/^gpt-oss\b/.test(idLower) || /(?:^|[-_.])(mini|flash|haiku|nano|lite)(?:$|[-_.])/.test(idLower)) {
    return { tier: 'light', multiplier: 0.5 };
  }

  // Pro tier
  if (idLower === 'gpt-6.3-astra' || idLower === 'gemini-4-neon-xhigh') {
    return { tier: 'pro', multiplier: 1.5 };
  }
  if (/-xhigh$/.test(idLower) || /^o[134](?:-|$)/.test(idLower)) {
    return { tier: 'pro', multiplier: 1.5 };
  }

  // Standard tier (default fallback)
  return { tier: 'standard', multiplier: 1 };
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
        matched = normalizeOverrideEntry(val);
        break;
      }
      if (k.endsWith('*') && idLower.startsWith(k.slice(0, -1))) {
        matched = normalizeOverrideEntry(val);
      }
    }
    if (matched) return { model, ...matched };
  }
  const base = builtInPricing(idLower);
  return {
    model,
    tier: base.tier,
    tierLabel: TIER_LABELS[base.tier] || '标准',
    multiplier: base.multiplier,
    rateLabel: formatMultiplier(base.multiplier),
  };
}

export function calculateCredits(usage = {}, options = {}) {
  const n = v => Math.max(0, Number(v) || 0);
  const input = n(usage.inputTokens ?? usage.input_tokens);
  const cachedRead = n(usage.cachedReadTokens ?? usage.cached_read_tokens);
  const cachedWrite = n(usage.cachedWriteTokens ?? usage.cached_write_tokens);
  const output = n(usage.outputTokens ?? usage.output_tokens);
  const total = n(usage.totalTokens ?? usage.total_tokens);

  let weighted = (
    input * CREDIT_WEIGHTS.input
    + cachedRead * CREDIT_WEIGHTS.cachedRead
    + cachedWrite * CREDIT_WEIGHTS.cachedWrite
    + output * CREDIT_WEIGHTS.output
  );
  if (weighted <= 0 && total > 0) weighted = total * 0.5;
  if (weighted <= 0) return 0;

  const pricing = modelPricing(usage.model, options);
  const raw = (weighted / WEIGHTED_TOKENS_PER_CREDIT) * pricing.multiplier;
  return Math.max(1, Math.round(raw));
}

export function shanghaiBoundaries(now = Date.now()) {
  const shifted = new Date(now + SHANGHAI_OFFSET_MS);
  const todayKey = shifted.toISOString().slice(0, 10);
  const monthKey = todayKey.slice(0, 7);
  const todayStart = new Date(Date.parse(`${todayKey}T00:00:00.000Z`) - SHANGHAI_OFFSET_MS).toISOString();
  const monthStart = new Date(Date.parse(`${monthKey}-01T00:00:00.000Z`) - SHANGHAI_OFFSET_MS).toISOString();
  return { todayKey, monthKey, todayStart, monthStart };
}

function emptyBucket() {
  return { turns: 0, credits: 0, totalTokens: 0, inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 };
}

function addToBucket(bucket, row, credits) {
  bucket.turns += 1;
  bucket.credits += credits;
  bucket.totalTokens += Number(row.total_tokens) || 0;
  bucket.inputTokens += Number(row.input_tokens) || 0;
  bucket.cachedReadTokens += Number(row.cached_read_tokens) || 0;
  bucket.outputTokens += Number(row.output_tokens) || 0;
}

export function assistantCreditPreview(db, assistantId, { now = Date.now(), overrides } = {}) {
  const { todayKey, monthKey, todayStart, monthStart } = shanghaiBoundaries(now);
  const rows = db.prepare(
    'SELECT model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage WHERE assistant_id=? AND created_at>=?'
  ).all(assistantId, monthStart);
  let todayCredits = 0, monthCredits = 0, todayTurns = 0, monthTurns = 0;
  for (const row of rows) {
    const c = calculateCredits(row, { overrides });
    monthCredits += c;
    monthTurns += 1;
    if (row.created_at >= todayStart) {
      todayCredits += c;
      todayTurns += 1;
    }
  }
  return {
    billingMode: BILLING_MODE,
    todayKey,
    monthKey,
    todayCredits,
    monthCredits,
    todayTurns,
    monthTurns,
  };
}

export function summarizeAssistantCredits(db, assistantId, { now = Date.now(), overrides } = {}) {
  const { todayKey, monthKey, todayStart, monthStart } = shanghaiBoundaries(now);
  const rows = db.prepare(
    'SELECT model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage WHERE assistant_id=?'
  ).all(assistantId);
  const today = emptyBucket();
  const month = emptyBucket();
  const total = emptyBucket();
  const monthModelMap = new Map();

  for (const row of rows) {
    const credits = calculateCredits(row, { overrides });
    addToBucket(total, row, credits);
    if (row.created_at >= monthStart) {
      addToBucket(month, row, credits);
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
          turns: 0,
          credits: 0,
          totalTokens: 0,
        };
        monthModelMap.set(modelId, entry);
      }
      entry.turns += 1;
      entry.credits += credits;
      entry.totalTokens += Number(row.total_tokens) || 0;
    }
    if (row.created_at >= todayStart) {
      addToBucket(today, row, credits);
    }
  }

  const monthByModel = [...monthModelMap.values()]
    .sort((a, b) => b.credits - a.credits || b.turns - a.turns);

  return {
    billingMode: BILLING_MODE,
    todayKey,
    monthKey,
    today,
    month,
    total,
    monthByModel,
    tiers: TIER_SUMMARY,
    formula: {
      weights: CREDIT_WEIGHTS,
      weightedTokensPerCredit: WEIGHTED_TOKENS_PER_CREDIT,
    },
  };
}

export function summarizePlatformCredits(db, { todayStart, day7Start, day30Start, overrides } = {}) {
  const rows = db.prepare(
    'SELECT assistant_id, model, input_tokens, cached_read_tokens, cached_write_tokens, output_tokens, total_tokens, created_at FROM token_usage'
  ).all();
  let totalCredits = 0, todayCredits = 0, last7dCredits = 0, last30dCredits = 0;
  const byAssistant = new Map();
  const byModel = new Map();

  for (const row of rows) {
    const c = calculateCredits(row, { overrides });
    totalCredits += c;
    const isToday = todayStart && row.created_at >= todayStart;
    const is7d = day7Start && row.created_at >= day7Start;
    const is30d = day30Start && row.created_at >= day30Start;
    if (isToday) todayCredits += c;
    if (is7d) last7dCredits += c;
    if (is30d) last30dCredits += c;

    let a = byAssistant.get(row.assistant_id);
    if (!a) {
      a = { totalCredits: 0, todayCredits: 0, last7dCredits: 0 };
      byAssistant.set(row.assistant_id, a);
    }
    a.totalCredits += c;
    if (isToday) a.todayCredits += c;
    if (is7d) a.last7dCredits += c;

    const modelKey = String(row.model || 'unknown');
    let m = byModel.get(modelKey);
    if (!m) {
      m = { totalCredits: 0, todayCredits: 0, last7dCredits: 0 };
      byModel.set(modelKey, m);
    }
    m.totalCredits += c;
    if (isToday) m.todayCredits += c;
    if (is7d) m.last7dCredits += c;
  }

  return {
    totalCredits,
    todayCredits,
    last7dCredits,
    last30dCredits,
    byAssistant,
    byModel,
  };
}

export function formatCredits(count) {
  return `${Math.max(0, Math.round(Number(count) || 0)).toLocaleString('zh-CN')} 点`;
}

export function formatUsageCommandText(summary, { currentModel, isGuest = false, guestTurns = null } = {}) {
  const curPricing = modelPricing(currentModel);
  const lines = [
    '点数用量统计（公测期免费计点，暂不扣费）',
    `当前模型：${currentModel || '默认'} [${curPricing.tierLabel}·${curPricing.rateLabel}]`,
    `今日已用：${formatCredits(summary.today.credits)}（${summary.today.turns} 轮）`,
    `本月已用（${summary.monthKey}）：${formatCredits(summary.month.credits)}（${summary.month.turns} 轮）`,
    `历史累计：${formatCredits(summary.total.credits)}（${summary.total.turns} 轮）`,
  ];
  if (isGuest && guestTurns) {
    lines.push(`游客体验额度：已用 ${guestTurns.used}/${guestTurns.limit} 轮（剩余 ${guestTurns.remaining} 轮），绑定正式账号后解锁全模型切换。`);
  }
  if (summary.monthByModel.length) {
    lines.push('本月模型明细：');
    for (const item of summary.monthByModel.slice(0, 6)) {
      lines.push(`- ${item.model} [${item.tierLabel}·${item.rateLabel}]：${formatCredits(item.credits)}（${item.turns} 轮）`);
    }
  }
  lines.push('计点规则：加权 Token = 未缓存输入×1 + 缓存读取×0.1 + 输出×5，每 10,000 加权 Token = 1 点 × 模型倍率（有消耗时单轮最低 1 点）。');
  lines.push('档位倍率：轻量 0.5x｜标准 1x｜进阶 1.5x｜旗舰 2.5x。发送 /modellist 查看各模型倍率。');
  return lines.join('\n');
}
