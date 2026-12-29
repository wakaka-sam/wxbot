import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { AppError } from './store.js';
import { CodexClient } from '../codex-client.js';
import { catalogConfig, loadCodexProviderConfig } from './adapters/codex-policy.js';
import { submitCommand } from './commands.js';
import { canTierUseModel, modelPricing, PLAN_TIER_LABELS } from './credits.js';

const exec = promisify(execFile);
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const modelCache = new Map(); // kind -> { models, fetchedAt }
const inFlight = new Map(); // kind -> Promise<Array<{id, name}>>

function parseAllowlist(raw) {
  const entries = new Set();
  for (const part of String(raw || '').split(/[\n,]+/)) {
    const item = part.trim();
    if (item) entries.add(item.toLowerCase());
  }
  return entries;
}

export function modelSwitchPolicy(raw = process.env.PLATFORM_MODEL_SWITCH_POLICY) {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'all') return 'all';
  if (val === 'authorized' || val === 'allowlist' || val === 'admin') return 'authorized';
  return 'registered';
}

export function canSwitchModel(store, user, {
  now = Date.now(),
  allowlist = process.env.PLATFORM_MODEL_SWITCH_USERS,
  policy = process.env.PLATFORM_MODEL_SWITCH_POLICY,
} = {}) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const mode = modelSwitchPolicy(policy);
  if (store?.get) {
    const grant = store.get(`feature:model-switch:${user.id}`);
    if (grant === false) return false;
    if (grant && typeof grant === 'object' && grant.enabled === false) return false;
    if (grant === true) return true;
    if (grant && typeof grant === 'object' && grant.enabled === true) {
      if (!grant.expiresAt) return true;
      const exp = typeof grant.expiresAt === 'number' ? grant.expiresAt : Date.parse(grant.expiresAt);
      if (Number.isFinite(exp) && exp > now) return true;
    }
  }
  if (mode === 'all') return true;
  if (mode === 'registered') return user.role !== 'guest';
  const allowed = parseAllowlist(allowlist);
  if (!allowed.size) return false;
  if (user.id && allowed.has(String(user.id).toLowerCase())) return true;
  if (user.role !== 'guest' && user.username && allowed.has(String(user.username).toLowerCase())) return true;
  return false;
}

export function canAssistantSwitchModel(store, assistantId, options = {}) {
  if (!store || !assistantId) return false;
  const assistant = store.assistant?.(assistantId);
  if (!assistant) return false;
  const user = store.user?.(assistant.user_id);
  return canSwitchModel(store, user, options);
}

export function setUserModelSwitchAccess(store, userId, enabled, { expiresAt = null, reset = false, policy = process.env.PLATFORM_MODEL_SWITCH_POLICY } = {}) {
  if (reset) {
    store.delete(`feature:model-switch:${userId}`);
    return canSwitchModel(store, store.user?.(userId), { policy });
  }
  if (!enabled) {
    const mode = modelSwitchPolicy(policy);
    const target = store.user?.(userId);
    const defaultAllowed = mode === 'all' || (mode === 'registered' && target && target.role !== 'guest');
    if (defaultAllowed) {
      store.set(`feature:model-switch:${userId}`, { enabled: false });
    } else {
      store.delete(`feature:model-switch:${userId}`);
    }
    return false;
  }
  if (expiresAt) {
    const ts = typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt);
    if (!Number.isFinite(ts) || ts <= Date.now()) {
      throw new AppError(400, '模型切换权限到期时间无效或已过期');
    }
    store.set(`feature:model-switch:${userId}`, { enabled: true, expiresAt: new Date(ts).toISOString() });
    return true;
  }
  store.set(`feature:model-switch:${userId}`, true);
  return true;
}

export function clearModelCache() {
  modelCache.clear();
  inFlight.clear();
}

export const SUPPORTED_HARNESSES = Object.freeze(['codex', 'agy']);

export function defaultHarnessKind(raw = process.env.PLATFORM_HARNESS) {
  return String(raw || '').trim().toLowerCase() === 'agy' ? 'agy' : 'codex';
}

export function userHarnessOverride(store, userId) {
  if (!store?.get || !userId) return null;
  const val = String(store.get(`user-harness:${userId}`) || '').trim().toLowerCase();
  return SUPPORTED_HARNESSES.includes(val) ? val : null;
}

export function resolveUserHarness(store, userId, rawDefault = process.env.PLATFORM_HARNESS) {
  return userHarnessOverride(store, userId) || defaultHarnessKind(rawDefault);
}

export function setUserHarnessOverride(store, userId, target, rawDefault = process.env.PLATFORM_HARNESS) {
  const def = defaultHarnessKind(rawDefault);
  const raw = target == null ? '' : String(target).trim().toLowerCase();
  if (!raw || ['default', 'reset', '默认'].includes(raw)) {
    store.delete(`user-harness:${userId}`);
    return { harness: def, override: null, defaultHarness: def };
  }
  if (!SUPPORTED_HARNESSES.includes(raw)) {
    throw new AppError(400, `不支持的执行器「${shortQuery(raw)}」，可选：codex、agy 或 default`);
  }
  store.set(`user-harness:${userId}`, raw);
  return { harness: raw, override: raw, defaultHarness: def };
}

export function harnessKindFor(runtime, store = null, assistantId = null) {
  if (runtime?.harness?.kind) return runtime.harness.kind;
  if (store && assistantId) {
    const assistant = store.assistant?.(assistantId);
    if (assistant?.user_id) return resolveUserHarness(store, assistant.user_id);
  }
  return defaultHarnessKind();
}

export const REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);
export const EFFORT_LABELS = Object.freeze({
  low: '低（快速省点）',
  medium: '中（均衡）',
  high: '高（深度思考）',
  xhigh: '极高（极限推理）',
});

const EFFORT_ALIASES = Object.freeze({
  low: 'low',
  l: 'low',
  低: 'low',
  medium: 'medium',
  med: 'medium',
  m: 'medium',
  中: 'medium',
  high: 'high',
  h: 'high',
  高: 'high',
  xhigh: 'xhigh',
  xh: 'xhigh',
  extra: 'xhigh',
  max: 'xhigh',
  极高: 'xhigh',
  超高: 'xhigh',
});

export function defaultReasoningEffort() {
  const raw = String(process.env.PLATFORM_CODEX_REASONING_EFFORT || 'high').trim().toLowerCase();
  return REASONING_EFFORTS.includes(raw) ? raw : 'high';
}

export function defaultScheduleEffort(raw = process.env.PLATFORM_SCHEDULE_EFFORT) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (!val) return 'medium';
  if (['inherit', 'same', 'default', 'none'].includes(val)) return null;
  return REASONING_EFFORTS.includes(val) ? val : 'medium';
}

export function defaultScheduleModel(kind, raw = kind === 'agy' ? process.env.PLATFORM_SCHEDULE_AGY_MODEL : process.env.PLATFORM_SCHEDULE_MODEL) {
  const val = String(raw || '').trim();
  return val || null;
}

export function formatEffortLabel(effort) {
  const e = String(effort || '').toLowerCase();
  return EFFORT_LABELS[e] ? `${e} · ${EFFORT_LABELS[e]}` : e || defaultReasoningEffort();
}

export function resolveEffortChoice(query) {
  const raw = String(query || '').trim();
  if (!raw) throw new AppError(400, '请选择思考强度：low（低）、medium（中）、high（高）、xhigh（极高）或 default（默认）');
  const lower = raw.toLowerCase();
  if (['default', 'reset', '默认'].includes(lower)) return { effort: defaultReasoningEffort(), isDefault: true };
  const mapped = EFFORT_ALIASES[lower] || EFFORT_ALIASES[raw];
  if (mapped) return { effort: mapped, isDefault: false };
  throw new AppError(400, `无效的思考强度「${shortQuery(raw)}」。可选：low（低）、medium（中）、high（高）、xhigh（极高）或 default（恢复默认）。`);
}

export function savedAssistantEffort(store, id, { enforceAccess = true } = {}) {
  if (enforceAccess && !canAssistantSwitchModel(store, id)) return null;
  const value = store.get(`assistant-effort:${id}`);
  if (typeof value !== 'string') return null;
  const norm = value.trim().toLowerCase();
  return REASONING_EFFORTS.includes(norm) ? norm : null;
}

export function assistantEffort(store, id, runtime) {
  const saved = savedAssistantEffort(store, id);
  if (saved) return saved;
  if (store?.get?.(`assistant-effort:${id}`) && !canAssistantSwitchModel(store, id)) {
    return defaultReasoningEffort();
  }
  const rtVal = String(runtime?.harness?.reasoningEffort || '').trim().toLowerCase();
  return REASONING_EFFORTS.includes(rtVal) ? rtVal : defaultReasoningEffort();
}

function applyRuntimeEffort(runtime, effort) {
  if (!runtime?.harness) return;
  if (typeof runtime.harness.setReasoningEffort === 'function') runtime.harness.setReasoningEffort(effort);
  else runtime.harness.reasoningEffort = effort;
}

export function defaultModel(kind) {
  return kind === 'agy'
    ? (process.env.PLATFORM_AGY_MODEL || 'gemini-4-neon-high')
    : (process.env.PLATFORM_MODEL || 'gpt-6-luna');
}

export function configuredModelsRawFor(kind, env = process.env) {
  const k = kind === 'agy' ? 'agy' : 'codex';
  const specific = k === 'agy' ? env.PLATFORM_AGY_MODELS : env.PLATFORM_CODEX_MODELS;
  if (specific && String(specific).trim()) return specific;
  if (defaultHarnessKind(env.PLATFORM_HARNESS) === k && env.PLATFORM_MODELS && String(env.PLATFORM_MODELS).trim()) {
    return env.PLATFORM_MODELS;
  }
  return '';
}

export function isModelAllowed(modelId, rawConfigured = undefined, kind = null) {
  const raw = rawConfigured !== undefined
    ? rawConfigured
    : (kind ? configuredModelsRawFor(kind) : process.env.PLATFORM_MODELS);
  const configured = parseConfiguredModels(raw);
  if (!configured.length) return true;
  const needle = String(modelId || '').trim().toLowerCase();
  return Boolean(needle && configured.some(m => m.id.toLowerCase() === needle));
}

export function savedAssistantModel(store, id, kind = null, { enforceAccess = true } = {}) {
  if (enforceAccess && !canAssistantSwitchModel(store, id)) return null;
  const value = store.get(`assistant-model:${id}`);
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  const effectiveKind = kind || harnessKindFor(null, store, id);
  if (!isModelAllowed(trimmed, undefined, effectiveKind)) return null;
  if (kind) {
    const savedKind = store.get(`assistant-model-harness:${id}`) || store.assistant?.(id)?.harness || null;
    if (savedKind && savedKind !== kind) return null;
  }
  return trimmed;
}

export function resolveUserTierAccess(engine, store, userId) {
  if (!userId) return { tier: 'free', exempt: false };
  const user = store?.user?.(userId);
  if (!user) return { tier: 'free', exempt: false };
  if (user.role === 'admin') return { tier: 'max', exempt: true };
  if (engine?.payments?.checkAccess) {
    const acc = engine.payments.checkAccess(user);
    return { tier: acc.tier || (acc.active ? 'max' : 'free'), exempt: Boolean(acc.exempt) };
  }
  return { tier: 'max', exempt: true };
}

export function assistantModel(store, id, runtime, { tier = null, exempt = false } = {}) {
  const kind = harnessKindFor(runtime, store, id);
  const def = defaultModel(kind);
  const saved = savedAssistantModel(store, id, kind);
  if (saved) {
    if (tier && !exempt && !canTierUseModel(tier, saved, { exempt })) return def;
    return saved;
  }
  if (store?.get?.(`assistant-model:${id}`)) {
    return def;
  }
  const rtModel = runtime?.harness?.model;
  if (rtModel && isModelAllowed(rtModel, undefined, kind)) {
    if (tier && !exempt && !canTierUseModel(tier, rtModel, { exempt })) return def;
    return rtModel;
  }
  return def;
}

export function normalizeModelList(items) {
  const list = [];
  const seen = new Set();
  for (const item of items || []) {
    if (!item) continue;
    const id = typeof item === 'string'
      ? item.trim()
      : String(item.id || item.modelId || item.model || '').trim();
    if (!id || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    const name = typeof item === 'string'
      ? id
      : String(item.name || item.displayName || id).trim() || id;
    list.push({ id, name });
  }
  return list;
}

export function parseConfiguredModels(raw) {
  if (!raw || !String(raw).trim()) return [];
  const items = [];
  for (const part of String(raw).split(/[\n,]+/)) {
    const entry = part.trim();
    if (!entry) continue;
    const sep = entry.search(/[:=]/);
    if (sep > 0) {
      items.push({ id: entry.slice(0, sep).trim(), name: entry.slice(sep + 1).trim() });
    } else {
      items.push({ id: entry, name: entry });
    }
  }
  return normalizeModelList(items);
}

export function parseAgyModelsOutput(output) {
  const items = [];
  for (const raw of String(output || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.includes('\t')) continue;
    const [idPart, ...rest] = line.split('\t');
    const id = idPart.trim();
    if (!id || /\s/.test(id)) continue;
    const name = rest.join(' ').trim() || id;
    items.push({ id, name });
  }
  return normalizeModelList(items);
}

function deriveAgyHome(authFile) {
  if (!authFile) return null;
  const suffix = join('.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  if (authFile.endsWith(suffix)) {
    const root = authFile.slice(0, -suffix.length).replace(/\/+$/, '');
    return root || '/';
  }
  return null;
}

async function fetchAgyModels(runtime) {
  const bin = runtime?.harness?.command || process.env.PLATFORM_AGY_BIN || '/root/.local/bin/agy';
  const authFile = runtime?.harness?.authFile || process.env.PLATFORM_AGY_AUTH || '/root/.gemini/antigravity-cli/antigravity-oauth-token';
  const derivedHome = deriveAgyHome(authFile);
  const env = {
    ...process.env,
    ...(derivedHome ? { HOME: derivedHome } : {}),
    ...(process.env.PLATFORM_AGY_GOMEMLIMIT ? { GOMEMLIMIT: process.env.PLATFORM_AGY_GOMEMLIMIT } : {}),
    ...(process.env.PLATFORM_AGY_GOGC ? { GOGC: process.env.PLATFORM_AGY_GOGC } : {}),
  };
  try {
    const { stdout } = await exec(bin, ['models'], { timeout: 15000, maxBuffer: 1024 * 1024, env });
    const parsed = parseAgyModelsOutput(stdout);
    if (parsed.length) return parsed;
  } catch (error) {
    const fromSession = normalizeModelList(runtime?.harness?.modelsInfo?.availableModels);
    if (fromSession.length) return fromSession;
    throw new AppError(503, `暂时无法获取模型列表，请稍后重试（${error.code === 'ENOENT' ? '未找到执行器' : '查询超时或失败'}）`);
  }
  const fromSession = normalizeModelList(runtime?.harness?.modelsInfo?.availableModels);
  if (fromSession.length) return fromSession;
  throw new AppError(503, '未获取到可用模型列表，请稍后重试。');
}

async function fetchCodexModels(runtime) {
  const liveClient = runtime?.harness?.kind === 'codex' && runtime.harness.client && !runtime.harness.client.dead
    ? runtime.harness.client
    : null;
  if (liveClient) {
    const result = await liveClient.request('model/list', { includeHidden: false });
    const parsed = normalizeModelList((result?.data || []).filter(m => !m.hidden));
    if (parsed.length) return parsed;
  }
  const command = runtime?.harness?.command || process.env.PLATFORM_CODEX_BIN || '/usr/bin/codex';
  const authFile = runtime?.harness?.authFile || process.env.PLATFORM_CODEX_AUTH || '/root/.codex/auth.json';
  const providerConfigFile = runtime?.harness?.providerConfigFile || process.env.PLATFORM_CODEX_PROVIDER_CONFIG;
  let codexHome = existsSync(authFile) ? dirname(authFile) : '/root/.codex';
  let tempHome = null;
  if (providerConfigFile) {
    try {
      const providerConfig = await loadCodexProviderConfig(providerConfigFile);
      if (providerConfig) {
        tempHome = await mkdtemp(join(tmpdir(), 'wxbot-codex-models-'));
        await writeFile(join(tempHome, 'config.toml'), catalogConfig(defaultModel('codex'), providerConfig), { mode: 0o600 });
        codexHome = tempHome;
      }
    } catch (error) {
      if (tempHome) await rm(tempHome, { recursive: true, force: true }).catch(() => {});
      throw new AppError(503, error.message || '暂时无法获取模型列表，请稍后重试。');
    }
  }
  const client = new CodexClient({
    command,
    requestTimeout: 15000,
    env: { ...process.env, CODEX_HOME: codexHome },
  });
  try {
    await client.initialize();
    const result = await client.request('model/list', { includeHidden: false });
    const parsed = normalizeModelList((result?.data || []).filter(m => !m.hidden));
    if (parsed.length) return parsed;
    throw new AppError(503, '未获取到可用模型列表，请稍后重试。');
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(503, '暂时无法获取模型列表，请稍后重试。');
  } finally {
    await client.close().catch(() => {});
    if (tempHome) await rm(tempHome, { recursive: true, force: true }).catch(() => {});
  }
}

export async function listHarnessModels(engine, id, { forceRefresh = false } = {}) {
  const runtime = engine.runtimes.get(id);
  const kind = harnessKindFor(runtime, engine.store, id);
  if (typeof engine.listModels === 'function') {
    const list = normalizeModelList(await engine.listModels({ assistantId: id, harnessKind: kind, runtime, forceRefresh }));
    if (list.length) return list;
    throw new AppError(503, '当前没有可用模型。');
  }
  if (typeof runtime?.harness?.listModels === 'function') {
    const list = normalizeModelList(await runtime.harness.listModels({ forceRefresh }));
    if (list.length) return list;
    throw new AppError(503, '当前没有可用模型。');
  }
  const configured = parseConfiguredModels(configuredModelsRawFor(kind));
  if (configured.length) return configured;

  const cached = modelCache.get(kind);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < MODEL_CACHE_TTL_MS) {
    return cached.models;
  }
  if (!forceRefresh && inFlight.has(kind)) {
    return inFlight.get(kind);
  }
  const fetcher = (async () => {
    try {
      const models = kind === 'agy' ? await fetchAgyModels(runtime) : await fetchCodexModels(runtime);
      modelCache.set(kind, { models, fetchedAt: Date.now() });
      return models;
    } catch (error) {
      if (cached?.models?.length) return cached.models;
      throw error;
    }
  })();
  inFlight.set(kind, fetcher);
  try {
    return await fetcher;
  } finally {
    if (inFlight.get(kind) === fetcher) inFlight.delete(kind);
  }
}

function shortQuery(value, max = 40) {
  const cleaned = String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ');
  return cleaned.length > max ? cleaned.slice(0, max) + '…' : cleaned;
}

export function resolveModelChoice(query, models) {
  const raw = String(query || '').trim();
  if (!raw || raw.length > 120 || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new AppError(400, '模型名称无效。请发送 /modellist 查看可用模型列表。');
  }
  const needle = raw.toLowerCase();
  const exactId = models.find(m => m.id.toLowerCase() === needle);
  if (exactId) return exactId;
  const exactName = models.find(m => m.name.toLowerCase() === needle);
  if (exactName) return exactName;

  if (/^[1-9]\d*$/.test(raw)) {
    const idx = Number(raw);
    if (!Number.isSafeInteger(idx) || idx < 1 || idx > models.length) {
      throw new AppError(400, `模型编号超出范围（1–${models.length}），请发送 /modellist 查看。`);
    }
    return models[idx - 1];
  }

  const prefix = models.filter(m => m.id.toLowerCase().startsWith(needle));
  if (prefix.length === 1) return prefix[0];
  if (prefix.length > 1) {
    const preview = prefix.slice(0, 8).map(m => m.id).join('、') + (prefix.length > 8 ? ' 等' : '');
    throw new AppError(400, `匹配到多个模型，请输入更完整的模型 ID 或编号：${preview}`);
  }

  const partial = models.filter(m => m.id.toLowerCase().includes(needle) || m.name.toLowerCase().includes(needle));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    const preview = partial.slice(0, 8).map(m => m.id).join('、') + (partial.length > 8 ? ' 等' : '');
    throw new AppError(400, `匹配到多个模型，请输入更完整的模型 ID 或编号：${preview}`);
  }

  throw new AppError(400, `未找到模型「${shortQuery(raw)}」。请发送 /modellist 查看可用模型列表。`);
}

function formatModelLabel(model) {
  return model.name && model.name !== model.id ? `${model.id} — ${model.name}` : model.id;
}

function mdCell(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').trim();
}

export function formatModelList(models, { current, defaultModelId, canSwitch = true, isGuest = false, userTier = 'max', exempt = false } = {}) {
  const currentLower = String(current || '').toLowerCase();
  const defaultLower = String(defaultModelId || '').toLowerCase();
  const curPricing = modelPricing(current);
  let hasLocked = false;
  const rows = models.map((m, i) => {
    const idLower = m.id.toLowerCase();
    const isCurrent = idLower === currentLower;
    const isDefault = idLower === defaultLower;
    const pricing = modelPricing(m.id);
    const allowed = canTierUseModel(userTier, m.id, { exempt });
    if (!allowed) hasLocked = true;
    const status = !allowed
      ? `🔒 ${pricing.requiredTierLabel}`
      : isCurrent && isDefault
        ? '当前·默认'
        : isCurrent
          ? '当前'
          : isDefault
            ? '默认'
            : '可用';
    return `| ${i + 1} | ${mdCell(formatModelLabel(m))} | ${mdCell(pricing.priceLabel)} | ${status} |`;
  });
  const header = `可选模型（共 ${models.length} 个 · 当前套餐：${exempt ? '白名单 / 管理员' : (PLAN_TIER_LABELS[userTier] || '免费版')}）\n当前模型：${current} [${curPricing.tierLabel} · ${curPricing.priceLabel}/1M]${currentLower === defaultLower ? '（默认）' : `（自定义，默认：${defaultModelId}）`}`;
  const table = [
    '| 编号 | 模型 | 单价（输入/输出 /1M） | 状态 |',
    '| --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
  const switchLine = canSwitch
    ? '切换：/model 模型ID 或 /model 编号（如 /model 1）；/model default 恢复默认。'
    : (isGuest
      ? '当前为游客账号，发送 /account 绑定正式账号后即可使用 /model 切换模型。'
      : '当前账号暂未开通切换模型权限，如需切换请联系管理员。');
  const unlockLine = hasLocked ? '\n🔒 Pro 需开通标准月卡（¥29/月，每周 $20）；🔒 Max 需开通旗舰月卡（¥60/月，每周 $50）；发送 /pay 立即解锁。' : '';
  const footer = `${switchLine}${unlockLine}\n单价按 OpenRouter 官方美元实时口径计算，发送 /quota 查看额度与用量。`;
  return `${header}\n${table}\n${footer}`;
}

function applyRuntimeModel(runtime, modelId) {
  if (!runtime?.harness) return;
  if (typeof runtime.harness.setModel === 'function') runtime.harness.setModel(modelId);
  else runtime.harness.model = modelId;
}

export function submitModelCommand(engine, id, text, source, key, command, attachments) {
  return engine.lock(`model-command:${id}`, async () => {
    const store = engine.store;
    const sourceKey = `${source}:${key}`;
    const canSwitch = canAssistantSwitchModel(store, id);
    const assistant = store.assistant?.(id);
    const owner = assistant && store.user?.(assistant.user_id);
    if (command.name !== 'modellist' && !canSwitch) {
      const grant = owner && store.get?.(`feature:model-switch:${owner.id}`);
      const explicitlyDenied = grant === false || (grant && typeof grant === 'object' && grant.enabled === false);
      if (modelSwitchPolicy() === 'registered' && owner?.role === 'guest' && !explicitlyDenied && !attachments.length) {
        const what = command.name === 'effort' ? '思考强度' : '模型';
        return submitCommand(engine, id, text, source, key, command, attachments, {
          text: `游客账号暂不支持切换${what}。\n发送 /account 获取专属绑定链接，或在网页端绑定正式账号后，即可免费使用 /model 和 /effort 自由切换模型与思考强度（保留原有对话、文件与微信连接）。`,
        });
      }
      return submitCommand(engine, id, text, source, key, command, attachments);
    }
    if (attachments.length || store.db.prepare('SELECT id FROM messages WHERE assistant_id=? AND source_key=?').get(id, sourceKey)) {
      return submitCommand(engine, id, text, source, key, command, attachments);
    }
    const runtime = engine.runtimes.get(id);
    const kind = harnessKindFor(runtime, store, id);
    const def = defaultModel(kind);
    const tierAccess = resolveUserTierAccess(engine, store, assistant?.user_id);
    const current = assistantModel(store, id, runtime, tierAccess);
    const isCustom = Boolean(savedAssistantModel(store, id, kind) && canTierUseModel(tierAccess.tier, savedAssistantModel(store, id, kind), { exempt: tierAccess.exempt }));
    let outcome;
    try {
      if (command.name === 'effort') {
        const defEffort = defaultReasoningEffort();
        const curEffort = assistantEffort(store, id, runtime);
        const isCustomEffort = Boolean(savedAssistantEffort(store, id));
        const arg = command.args.trim();
        if (!arg) {
          const opts = REASONING_EFFORTS.map(e => `${e}${e === curEffort ? ' [当前]' : ''}${e === defEffort ? ' [默认]' : ''} — ${EFFORT_LABELS[e]}`).join('\n');
          outcome = {
            text: `当前思考强度：${formatEffortLabel(curEffort)}${isCustomEffort ? `（自定义，默认：${defEffort}）` : '（默认）'}\n可选档位：\n${opts}\n切换：/effort low|medium|high|xhigh（支持中文 低/中/高/极高）；/effort default 恢复默认。`,
          };
        } else {
          const choice = resolveEffortChoice(arg);
          if (choice.isDefault) {
            const alreadyDefault = !isCustomEffort && curEffort === defEffort;
            outcome = {
              text: alreadyDefault
                ? `当前已在使用默认思考强度：${formatEffortLabel(defEffort)}。`
                : `已恢复默认思考强度：${formatEffortLabel(defEffort)}。\n${runtime?.active ? '当前回复不受影响，新设置将从下一轮对话开始生效，保留会话上下文。' : '将从下一轮对话开始生效，保留会话上下文。'}`,
              mutate: () => { store.delete(`assistant-effort:${id}`); },
              afterCommit: () => applyRuntimeEffort(engine.runtimes.get(id), defEffort),
            };
          } else {
            const alreadySame = curEffort === choice.effort && isCustomEffort;
            outcome = {
              text: alreadySame
                ? `当前已在使用思考强度：${formatEffortLabel(choice.effort)}。`
                : `已切换思考强度为：${formatEffortLabel(choice.effort)}。\n${runtime?.active ? '当前回复不受影响，新设置将从下一轮对话开始生效，保留会话上下文。' : '将从下一轮对话开始生效，保留会话上下文。'}`,
              mutate: () => { store.set(`assistant-effort:${id}`, choice.effort); },
              afterCommit: () => applyRuntimeEffort(engine.runtimes.get(id), choice.effort),
            };
          }
        }
      } else if (command.name === 'modellist') {
        const arg = command.args.trim().toLowerCase();
        if (arg && arg !== 'refresh' && arg !== '刷新') {
          throw new AppError(400, '用法：/modellist 或 /modellist refresh');
        }
        const models = await listHarnessModels(engine, id, { forceRefresh: Boolean(arg) });
        outcome = { text: formatModelList(models, { current, defaultModelId: def, canSwitch, isGuest: owner?.role === 'guest', userTier: tierAccess.tier, exempt: tierAccess.exempt }) };
      } else {
        const arg = command.args.trim();
        if (!arg) {
          const cached = modelCache.get(kind)?.models || [];
          const info = cached.find(m => m.id.toLowerCase() === current.toLowerCase());
          const label = info ? formatModelLabel(info) : current;
          const pricing = modelPricing(current);
          outcome = {
            text: `当前模型：${label} [${pricing.tierLabel}·${pricing.rateLabel}]${isCustom ? `（自定义，默认：${def}）` : '（默认）'}\n用法：/model <模型ID或编号> 切换模型；/model default 恢复默认；/modellist 查看全部可选模型与倍率；/quota 查看每周额度与用量。`,
          };
        } else if (/^(default|reset|默认)$/i.test(arg)) {
          const alreadyDefault = !isCustom && current.toLowerCase() === def.toLowerCase();
          const defPricing = modelPricing(def);
          outcome = {
            text: alreadyDefault
              ? `当前已在使用默认模型：${def} [${defPricing.tierLabel}·${defPricing.rateLabel}]。`
              : `已恢复默认模型：${def} [${defPricing.tierLabel}·${defPricing.rateLabel}]。\n${runtime?.active ? '当前回复不受影响，新模型将从下一轮对话开始生效，保留会话上下文。' : '将从下一轮对话开始生效，保留会话上下文。'}`,
            mutate: () => { store.delete(`assistant-model:${id}`); store.delete(`assistant-model-harness:${id}`); },
            afterCommit: () => applyRuntimeModel(engine.runtimes.get(id), def),
          };
        } else {
          const models = await listHarnessModels(engine, id);
          const chosen = resolveModelChoice(arg, models);
          const chosenPricing = modelPricing(chosen.id);
          if (!canTierUseModel(tierAccess.tier, chosen.id, { exempt: tierAccess.exempt })) {
            const needPlan = chosenPricing.requiredTier === 'max'
              ? '旗舰月卡 Max（¥60/月 · 每周 $50 额度）'
              : '标准月卡 Pro（¥29/月 · 每周 $20 额度）';
            throw new AppError(403, `模型「${formatModelLabel(chosen)}」需要开通 ${needPlan} 解锁。发送 /pay 查看月卡套餐与闲鱼购码。`, 'MODEL_TIER_REQUIRED', {
              requiredTier: chosenPricing.requiredTier,
              model: chosen.id,
            });
          }
          const alreadySame = current.toLowerCase() === chosen.id.toLowerCase() && isCustom;
          outcome = {
            text: alreadySame
              ? `当前已在使用模型：${formatModelLabel(chosen)} [${chosenPricing.tierLabel} · ${chosenPricing.priceLabel}/1M]。`
              : `已切换模型为：${formatModelLabel(chosen)} [${chosenPricing.tierLabel} · ${chosenPricing.priceLabel}/1M]。\n${runtime?.active ? '当前回复不受影响，新模型将从下一轮对话开始生效，保留会话上下文。' : '将从下一轮对话开始生效，保留会话上下文。'}`,
            mutate: () => { store.set(`assistant-model:${id}`, chosen.id); store.set(`assistant-model-harness:${id}`, kind); },
            afterCommit: () => applyRuntimeModel(engine.runtimes.get(id), chosen.id),
          };
        }
      }
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      outcome = { text: `命令未执行：${error.message}`, error: true };
    }
    return submitCommand(engine, id, text, source, key, command, attachments, outcome);
  });
}

export async function switchAssistantModel(engine, id, query) {
  if (!canAssistantSwitchModel(engine.store, id)) {
    const assistant = engine.store.assistant?.(id);
    const owner = assistant && engine.store.user?.(assistant.user_id);
    const msg = modelSwitchPolicy() === 'registered' && owner?.role === 'guest'
      ? '游客账号暂不支持切换模型，请先绑定正式账号'
      : '当前账号暂未开放模型切换权限';
    throw new AppError(403, msg, 'MODEL_SWITCH_FORBIDDEN');
  }
  const runtime = engine.runtimes.get(id);
  const kind = harnessKindFor(runtime, engine.store, id);
  const defModel = defaultModel(kind);
  const raw = String(query || '').trim();
  if (!raw) throw new AppError(400, '请选择要切换的模型');
  if (['default', 'reset', '默认'].includes(raw.toLowerCase())) {
    engine.store.delete(`assistant-model:${id}`);
    engine.store.delete(`assistant-model-harness:${id}`);
    runtime?.harness?.setModel?.(defModel);
    engine.store.audit(engine.store.assistant(id).user_id, 'model-switch', defModel);
    engine.publish(id, 'assistant', engine.snapshot(id));
    return { model: defModel, pricing: modelPricing(defModel), isDefault: true, assistant: engine.snapshot(id) };
  }
  const models = await listHarnessModels(engine, id);
  const chosen = resolveModelChoice(raw, models);
  const assistantRow = engine.store.assistant(id);
  const tierAccess = resolveUserTierAccess(engine, engine.store, assistantRow?.user_id);
  const chosenPricing = modelPricing(chosen.id);
  if (!canTierUseModel(tierAccess.tier, chosen.id, { exempt: tierAccess.exempt })) {
    const needPlan = chosenPricing.requiredTier === 'max'
      ? '旗舰月卡 Max（¥60/月 · 每周 $50 额度）'
      : '标准月卡 Pro（¥29/月 · 每周 $20 额度）';
    throw new AppError(403, `模型「${formatModelLabel(chosen)}」需要开通 ${needPlan} 解锁`, 'MODEL_TIER_REQUIRED', {
      requiredTier: chosenPricing.requiredTier,
      model: chosen.id,
    });
  }
  engine.store.set(`assistant-model:${id}`, chosen.id);
  engine.store.set(`assistant-model-harness:${id}`, kind);
  runtime?.harness?.setModel?.(chosen.id);
  engine.store.audit(assistantRow.user_id, 'model-switch', chosen.id);
  engine.publish(id, 'assistant', engine.snapshot(id));
  return { model: chosen.id, label: formatModelLabel(chosen), pricing: chosenPricing, isDefault: chosen.id === defModel, assistant: engine.snapshot(id) };
}

export function switchAssistantEffort(engine, id, query) {
  if (!canAssistantSwitchModel(engine.store, id)) {
    const assistant = engine.store.assistant?.(id);
    const owner = assistant && engine.store.user?.(assistant.user_id);
    const msg = modelSwitchPolicy() === 'registered' && owner?.role === 'guest'
      ? '游客账号暂不支持切换思考强度，请先绑定正式账号'
      : '当前账号暂未开放思考强度切换权限';
    throw new AppError(403, msg, 'MODEL_SWITCH_FORBIDDEN');
  }
  const runtime = engine.runtimes.get(id);
  const defEffort = defaultReasoningEffort();
  const choice = resolveEffortChoice(query);
  if (choice.isDefault) {
    engine.store.delete(`assistant-effort:${id}`);
    applyRuntimeEffort(runtime, defEffort);
    engine.store.audit(engine.store.assistant(id).user_id, 'effort-switch', defEffort);
    engine.publish(id, 'assistant', engine.snapshot(id));
    return { effort: defEffort, label: formatEffortLabel(defEffort), isDefault: true, assistant: engine.snapshot(id) };
  }
  engine.store.set(`assistant-effort:${id}`, choice.effort);
  applyRuntimeEffort(runtime, choice.effort);
  engine.store.audit(engine.store.assistant(id).user_id, 'effort-switch', choice.effort);
  engine.publish(id, 'assistant', engine.snapshot(id));
  return { effort: choice.effort, label: formatEffortLabel(choice.effort), isDefault: choice.effort === defEffort, assistant: engine.snapshot(id) };
}
