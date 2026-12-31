import os from 'node:os';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assistantModel } from './models.js';
import { isShadowedBySub2Api, modelPricing, resolveCreditsScope, rowCostMicroUsd, summarizePlatformCredits } from './credits.js';
import { RUNTIME_LIMITS } from './runtime-limits.js';
import { resolveAgyAuthFile } from './adapters/agy-auth.js';

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

function shanghaiDayKey(ms) {
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

function shanghaiDayStartIso(dayKey) {
  const utcMidnight = Date.parse(`${dayKey}T00:00:00.000Z`);
  return new Date(utcMidnight - SHANGHAI_OFFSET_MS).toISOString();
}

function readMemInfo() {
  const total = os.totalmem();
  let available = os.freemem();
  let swapTotal = 0;
  let swapFree = 0;
  try {
    const raw = readFileSync('/proc/meminfo', 'utf8');
    const map = {};
    for (const line of raw.split('\n')) {
      const m = line.match(/^(\w+):\s+(\d+)\s+kB/);
      if (m) map[m[1]] = Number(m[2]) * 1024;
    }
    if (map.MemAvailable != null) available = map.MemAvailable;
    if (map.SwapTotal != null) swapTotal = map.SwapTotal;
    if (map.SwapFree != null) swapFree = map.SwapFree;
  } catch {}
  const used = Math.max(0, total - available);
  const swapUsed = Math.max(0, swapTotal - swapFree);
  return {
    totalBytes: total,
    usedBytes: used,
    availableBytes: available,
    usedPct: total ? Math.round((used / total) * 1000) / 10 : 0,
    swapTotalBytes: swapTotal,
    swapUsedBytes: swapUsed,
  };
}

function countMap(rows, keyField = 'k', valField = 'n') {
  const out = {};
  for (const r of rows) out[r[keyField]] = Number(r[valField]) || 0;
  return out;
}

function sanitizeError(text) {
  if (!text) return '';
  return String(text)
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [已脱敏]')
    .replace(/(?:sk-|ya29\.|eyJ)[A-Za-z0-9._-]{12,}/g, '[已脱敏]')
    .slice(0, 180);
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function maskEmailPrefix(email) {
  if (!email || typeof email !== 'string') return '';
  const at = email.indexOf('@');
  if (at <= 0) return email.slice(0, 24);
  const local = email.slice(0, at);
  const domain = email.slice(at + 1).split('.')[0] || '';
  return domain ? `${local} (${domain})` : local;
}

function readInfraTelemetry({ agyActiveUsers = 0 } = {}) {
  const sub2apiRaw = readJsonSafe(process.env.SUB2API_STATUS_FILE || '/var/tmp/sub2api-quota-alert.status.json');
  const sub2api = sub2apiRaw && Array.isArray(sub2apiRaw.accounts) ? sub2apiRaw : null;

  const housekeepingRaw = readJsonSafe(process.env.WXBOT_HOUSEKEEPING_REPORT || '/var/lib/wxbot-housekeeping/last-report.json');
  const disk = housekeepingRaw?.root_disk ? {
    checkedAt: housekeepingRaw.checked_at || null,
    rootDisk: housekeepingRaw.root_disk,
    assistantsTotalGb: housekeepingRaw.assistants_total_gb ?? null,
    freedMb: housekeepingRaw.freed_mb ?? 0,
    heavyAssistants: Array.isArray(housekeepingRaw.heavy_assistants) ? housekeepingRaw.heavy_assistants.slice(0, 5) : [],
  } : null;

  let backup = null;
  const backupRoot = process.env.WXBOT_BACKUP_DAILY_DIR || '/root/.local/share/wxbot-backups/daily';
  if (existsSync(backupRoot)) {
    try {
      const dirs = readdirSync(backupRoot).filter(d => !d.endsWith('.tmp')).sort();
      if (dirs.length) {
        const latestName = dirs[dirs.length - 1];
        const manifest = readJsonSafe(join(backupRoot, latestName, 'manifest.json'));
        backup = {
          keptCount: dirs.length,
          latestDir: latestName,
          createdAt: manifest?.created_at || null,
          databases: Array.isArray(manifest?.databases)
            ? manifest.databases.map(db => ({
              file: db.file,
              rawMb: Math.round((Number(db.raw_bytes) || 0) / 1048576 * 10) / 10,
              gzMb: Math.round((Number(db.gz_bytes) || 0) / 1048576 * 10) / 10,
              quickCheck: db.quick_check || 'unknown',
            }))
            : [],
        };
      }
    } catch {}
  }

  let agy = {
    configured: false,
    mode: 'none',
    accountLabel: '',
    defaultModel: process.env.PLATFORM_AGY_MODEL || 'gemini-helium-high',
    activeUsers: agyActiveUsers,
  };
  try {
    const resolved = resolveAgyAuthFile(process.env.PLATFORM_AGY_AUTH);
    if (resolved?.path && existsSync(resolved.path)) {
      const parsed = readJsonSafe(resolved.path);
      if (parsed?.token) {
        agy = {
          configured: true,
          mode: resolved.filename.includes('unified') ? 'unified' : 'legacy',
          accountLabel: maskEmailPrefix(parsed.id_token_email || ''),
          defaultModel: process.env.PLATFORM_AGY_MODEL || 'gemini-helium-high',
          activeUsers: agyActiveUsers,
        };
      }
    }
  } catch {}

  let xianyu = null;
  const manifestRaw = readJsonSafe(process.env.XIANYU_SKUS_MANIFEST || '/opt/ydisks-xianyu-helper/data/clawbot-skus.json');
  const guardState = readJsonSafe(process.env.XIANYU_GUARD_STATE || '/var/lib/xianyu-restock-guard/state.json');
  if (manifestRaw && Array.isArray(manifestRaw.items) && manifestRaw.items.length) {
    const skuStates = guardState?.skus || {};
    xianyu = {
      items: manifestRaw.items.map(it => {
        const st = skuStates[it.key] || {};
        return {
          key: it.key,
          name: it.name,
          planId: it.plan_id,
          itemId: it.item_id,
          url: it.url,
          qty: st.last_qty ?? null,
          cardStock: st.card_stock ?? null,
          restockCount: st.restock_count ?? 0,
          lastCheckAt: st.last_check_ts ? new Date(st.last_check_ts * 1000).toISOString() : null,
          lastError: st.last_error || null,
        };
      }),
    };
  }

  return { sub2api, disk, backup, agy, xianyu };
}

export function buildAdminDashboard(engine, { now = Date.now() } = {}) {
  const db = engine.store.db;
  const adminUsers = engine.adminUsers();
  const userByAssistant = new Map(adminUsers.filter(u => u.assistantId).map(u => [u.assistantId, u]));
  const mailOwnerId = process.env.PLATFORM_MAIL_USER_ID || null;

  const todayKey = shanghaiDayKey(now);
  const todayStart = shanghaiDayStartIso(todayKey);
  const day7Start = shanghaiDayStartIso(shanghaiDayKey(now - 6 * 86400000));
  const day14Start = shanghaiDayStartIso(shanghaiDayKey(now - 13 * 86400000));
  const day30Start = shanghaiDayStartIso(shanghaiDayKey(now - 29 * 86400000));

  // 1. Users & WeChat status
  const roles = { admin: 0, user: 0, guest: 0 };
  let wechatConnected = 0, wechatLinked = 0, wechatProblem = 0;
  let newToday = 0, new7d = 0, emailBound = 0;
  for (const u of adminUsers) {
    if (u.email) emailBound++;
    if (roles[u.role] != null) roles[u.role]++;
    else roles[u.role] = 1;
    if (u.wechat.connected) wechatConnected++;
    if (u.wechat.linked) wechatLinked++;
    if (['expired', 'error'].includes(u.wechat.phase)) wechatProblem++;
    if (u.created_at >= todayStart) newToday++;
    if (u.created_at >= day7Start) new7d++;
  }

  // 2 & 3. Active users (DAU / WAU / MAU) & Messages breakdown (consolidated scans)
  const msgAgg = db.prepare(`
    SELECT
      COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN role='user' THEN 1 ELSE 0 END), 0) AS userTotal,
      COALESCE(SUM(CASE WHEN role='assistant' THEN 1 ELSE 0 END), 0) AS assistantTotal,
      COALESCE(SUM(CASE WHEN created_at>=? THEN 1 ELSE 0 END), 0) AS todayTotal,
      COALESCE(SUM(CASE WHEN role='user' AND created_at>=? THEN 1 ELSE 0 END), 0) AS todayUser,
      COALESCE(SUM(CASE WHEN role='user' AND created_at>=? THEN 1 ELSE 0 END), 0) AS last7dUser,
      COUNT(DISTINCT CASE WHEN role='user' AND created_at>=? THEN assistant_id END) AS dau,
      COUNT(DISTINCT CASE WHEN role='user' AND created_at>=? THEN assistant_id END) AS wau,
      COUNT(DISTINCT CASE WHEN role='user' AND created_at>=? THEN assistant_id END) AS mau
    FROM messages
  `).get(todayStart, todayStart, day7Start, todayStart, day7Start, day30Start);
  const dau = Number(msgAgg.dau) || 0;
  const wau = Number(msgAgg.wau) || 0;
  const mau = Number(msgAgg.mau) || 0;
  const msgTotal = Number(msgAgg.total) || 0;
  const msgUserTotal = Number(msgAgg.userTotal) || 0;
  const msgAssistantTotal = Number(msgAgg.assistantTotal) || 0;
  const msgTodayUser = Number(msgAgg.todayUser) || 0;
  const msgTodayTotal = Number(msgAgg.todayTotal) || 0;
  const msg7dUser = Number(msgAgg.last7dUser) || 0;

  const msgBySource = {};
  const msgByKind = {};
  for (const row of db.prepare('SELECT role, source, kind, COUNT(*) n FROM messages GROUP BY role, source, kind').all()) {
    const n = Number(row.n) || 0;
    msgByKind[row.kind] = (msgByKind[row.kind] || 0) + n;
    if (row.role === 'user') msgBySource[row.source] = (msgBySource[row.source] || 0) + n;
  }

  // 4. Daily 14-day trend (Shanghai timezone) + 7-day per-assistant user message counts
  const dailyMap = new Map();
  for (let i = 13; i >= 0; i--) {
    const day = shanghaiDayKey(now - i * 86400000);
    dailyMap.set(day, {
      day,
      userMessages: 0,
      assistantMessages: 0,
      activeUsers: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      costUsd: 0,
      visitors: 0,
      pageViews: 0,
      _activeSet: new Set(),
    });
  }
  const msg7dByAssistant = {};
  const recentMsgs = db.prepare(
    "SELECT assistant_id, role, created_at FROM messages WHERE created_at>=? AND role IN ('user','assistant')"
  ).all(day14Start);
  for (const row of recentMsgs) {
    if (row.role === 'user' && row.created_at >= day7Start) {
      msg7dByAssistant[row.assistant_id] = (msg7dByAssistant[row.assistant_id] || 0) + 1;
    }
    const ms = Date.parse(row.created_at);
    if (!Number.isFinite(ms)) continue;
    const bucket = dailyMap.get(shanghaiDayKey(ms));
    if (!bucket) continue;
    if (row.role === 'user') {
      bucket.userMessages++;
      bucket._activeSet.add(row.assistant_id);
    } else if (row.role === 'assistant') {
      bucket.assistantMessages++;
    }
  }
  const creditScope = resolveCreditsScope();
  const sub2apiUsage = engine.managedUsageForPlatform?.({ sinceIso: creditScope.sinceIso }) || null;
  const allLocalTokenRows = db.prepare(
    'SELECT assistant_id, job_id, harness, model, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, thought_tokens, total_tokens, created_at FROM token_usage'
  ).all();
  const mergedTokenRows = [];
  for (const row of allLocalTokenRows) {
    if (isShadowedBySub2Api(row, sub2apiUsage)) continue;
    mergedTokenRows.push(row);
  }
  if (sub2apiUsage?.reachable) {
    for (const row of sub2apiUsage.rows) mergedTokenRows.push(row);
  }

  for (const row of mergedTokenRows) {
    if (String(row.created_at || '') < day14Start) continue;
    const ms = Date.parse(row.created_at);
    if (!Number.isFinite(ms)) continue;
    const bucket = dailyMap.get(shanghaiDayKey(ms));
    if (!bucket) continue;
    bucket.totalTokens += Number(row.total_tokens) || 0;
    bucket.inputTokens += Number(row.input_tokens) || 0;
    bucket.outputTokens += Number(row.output_tokens) || 0;
    bucket.cachedReadTokens += Number(row.cached_read_tokens) || 0;
    bucket.costUsd += rowCostMicroUsd(row) / 1_000_000;
  }
  const day14Key = shanghaiDayKey(now - 13 * 86400000);
  for (const row of db.prepare('SELECT day, COUNT(*) uv, COALESCE(SUM(views),0) pv FROM web_visits WHERE day>=? GROUP BY day').all(day14Key)) {
    const slot = dailyMap.get(row.day);
    if (slot) {
      slot.visitors = Number(row.uv) || 0;
      slot.pageViews = Number(row.pv) || 0;
    }
  }
  const daily = [...dailyMap.values()].map(({ _activeSet, ...rest }) => ({
    ...rest,
    costUsd: Math.round((rest.costUsd || 0) * 100) / 100,
    activeUsers: _activeSet.size,
  }));

  // 4b. Token usage summary, per-user and per-model breakdown (unified wxbot + Sub2API managed keys)
  const emptyTok = () => ({ turns: 0, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0 });
  const addTok = (dst, r) => {
    dst.turns += 1;
    dst.inputTokens += Number(r.input_tokens) || 0;
    dst.outputTokens += Number(r.output_tokens) || 0;
    dst.cachedReadTokens += Number(r.cached_read_tokens) || 0;
    dst.cachedWriteTokens += Number(r.cached_write_tokens) || 0;
    dst.thoughtTokens += Number(r.thought_tokens) || 0;
    dst.totalTokens += Number(r.total_tokens) || 0;
  };
  const aggTotal = emptyTok(), aggToday = emptyTok(), agg7d = emptyTok(), agg30d = emptyTok();
  const tokenRowsByAssistant = new Map();
  const modelAggMap = new Map();
  for (const r of mergedTokenRows) {
    const ts = String(r.created_at || '');
    const isToday = ts >= todayStart;
    const is7d = ts >= day7Start;
    const is30d = ts >= day30Start;
    addTok(aggTotal, r);
    if (isToday) addTok(aggToday, r);
    if (is7d) addTok(agg7d, r);
    if (is30d) addTok(agg30d, r);

    if (r.assistant_id) {
      let a = tokenRowsByAssistant.get(r.assistant_id);
      if (!a) {
        a = {
          assistant_id: r.assistant_id,
          turns: 0, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0,
          todayTurns: 0, todayInputTokens: 0, todayOutputTokens: 0, todayCachedReadTokens: 0, todayTokens: 0,
          last7dTurns: 0, last7dInputTokens: 0, last7dOutputTokens: 0, last7dCachedReadTokens: 0, last7dTokens: 0,
          lastUsageAt: null,
        };
        tokenRowsByAssistant.set(r.assistant_id, a);
      }
      addTok(a, r);
      if (isToday) {
        a.todayTurns += 1;
        a.todayInputTokens += Number(r.input_tokens) || 0;
        a.todayOutputTokens += Number(r.output_tokens) || 0;
        a.todayCachedReadTokens += Number(r.cached_read_tokens) || 0;
        a.todayTokens += Number(r.total_tokens) || 0;
      }
      if (is7d) {
        a.last7dTurns += 1;
        a.last7dInputTokens += Number(r.input_tokens) || 0;
        a.last7dOutputTokens += Number(r.output_tokens) || 0;
        a.last7dCachedReadTokens += Number(r.cached_read_tokens) || 0;
        a.last7dTokens += Number(r.total_tokens) || 0;
      }
      if (!a.lastUsageAt || ts > a.lastUsageAt) a.lastUsageAt = ts;
    }

    const mKey = String(r.model || 'unknown');
    let m = modelAggMap.get(mKey);
    if (!m) {
      m = { model: mKey, ...emptyTok(), todayTokens: 0, last7dTokens: 0 };
      modelAggMap.set(mKey, m);
    }
    addTok(m, r);
    if (isToday) m.todayTokens += Number(r.total_tokens) || 0;
    if (is7d) m.last7dTokens += Number(r.total_tokens) || 0;
  }

  const creditStats = summarizePlatformCredits(db, { todayStart, day7Start, day30Start, sub2apiUsage });
  const tokensTotal = { ...aggTotal, credits: creditStats.totalCredits, costUsd: creditStats.totalCostUsd };
  const tokensToday = { ...aggToday, credits: creditStats.todayCredits, costUsd: creditStats.todayCostUsd };
  const tokens7d = { ...agg7d, credits: creditStats.last7dCredits, costUsd: creditStats.last7dCostUsd };
  const tokens30d = { ...agg30d, credits: creditStats.last30dCredits, costUsd: creditStats.last30dCostUsd };
  const cacheDenominator = tokensTotal.inputTokens + tokensTotal.cachedReadTokens;
  const cacheHitRate = cacheDenominator
    ? Math.round((tokensTotal.cachedReadTokens / cacheDenominator) * 1000) / 10
    : 0;

  const tokensByModel = [...modelAggMap.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns)
    .map(r => {
    const cm = creditStats.byModel.get(String(r.model || 'unknown')) || { totalCredits: 0, todayCredits: 0, last7dCredits: 0 };
    const p = modelPricing(r.model);
    return {
      model: r.model,
      tier: p.tier,
      tierLabel: p.tierLabel,
      multiplier: p.multiplier,
      rateLabel: p.rateLabel,
      priceLabel: p.priceLabel,
      turns: Number(r.turns) || 0,
      inputTokens: Number(r.inputTokens) || 0,
      outputTokens: Number(r.outputTokens) || 0,
      cachedReadTokens: Number(r.cachedReadTokens) || 0,
      cachedWriteTokens: Number(r.cachedWriteTokens) || 0,
      thoughtTokens: Number(r.thoughtTokens) || 0,
      totalTokens: Number(r.totalTokens) || 0,
      todayTokens: Number(r.todayTokens) || 0,
      last7dTokens: Number(r.last7dTokens) || 0,
      credits: cm.totalCredits,
      todayCredits: cm.todayCredits,
      last7dCredits: cm.last7dCredits,
    };
  });

  // 5. Jobs & Outbox health
  const jobsAggRows = db.prepare(
    'SELECT state k, COUNT(*) n, COALESCE(SUM(CASE WHEN created_at>=? THEN 1 ELSE 0 END), 0) todayN FROM jobs GROUP BY state'
  ).all(todayStart);
  const jobsByState = countMap(jobsAggRows);
  const jobsDone = jobsByState.done || 0;
  const jobsFailed = jobsByState.failed || 0;
  const jobsInterrupted = jobsByState.interrupted || 0;
  const jobsPending = (jobsByState.pending || 0) + (jobsByState.running || 0);
  const jobsFinished = jobsDone + jobsFailed;
  const jobsSuccessRate = jobsFinished ? Math.round((jobsDone / jobsFinished) * 1000) / 10 : 100;
  const jobsToday = jobsAggRows.reduce((acc, r) => acc + (Number(r.todayN) || 0), 0);
  const jobsTodayFailed = Number(jobsAggRows.find(r => r.k === 'failed')?.todayN) || 0;

  const outboxByState = countMap(db.prepare('SELECT state k, COUNT(*) n FROM outbox GROUP BY state').all());
  const outboxSent = outboxByState.sent || 0;
  const outboxFailed = outboxByState.failed || 0;
  const outboxPending = (outboxByState.pending || 0) + (outboxByState.sending || 0);
  const outboxUnknown = outboxByState.unknown || 0;
  const outboxSettled = outboxSent + outboxFailed + outboxUnknown;
  const outboxSuccessRate = outboxSettled ? Math.round((outboxSent / outboxSettled) * 1000) / 10 : 100;

  // 6. Harness & Runtime status
  const harnessCounts = countMap(db.prepare('SELECT harness k, COUNT(*) n FROM assistants GROUP BY harness').all());
  const withThread = db.prepare('SELECT COUNT(*) n FROM assistants WHERE thread_id IS NOT NULL').get().n;
  let runningCount = 0;
  let liveProcesses = 0;
  const liveByKind = {};
  for (const r of engine.runtimes.values()) {
    if (r.active) runningCount++;
    const hasClient = Boolean(r.harness?.client && !r.harness.client.dead);
    if (hasClient) {
      liveProcesses++;
      const k = r.harness.kind || 'unknown';
      liveByKind[k] = (liveByKind[k] || 0) + 1;
    }
  }
  const activeHarness = process.env.PLATFORM_HARNESS === 'agy' ? 'agy' : 'codex';
  const activeModel = activeHarness === 'agy'
    ? (process.env.PLATFORM_AGY_MODEL || 'gemini-4-neon-high')
    : (process.env.PLATFORM_MODEL || 'gpt-6-luna');

  // 7. Features usage
  const schedulesByStatus = countMap(db.prepare('SELECT status k, COUNT(*) n FROM schedules GROUP BY status').all());
  const todosByStatus = countMap(db.prepare('SELECT status k, COUNT(*) n FROM todos GROUP BY status').all());
  const collectionsTotal = db.prepare('SELECT COUNT(*) n FROM collections').get().n;
  const uploadsRow = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(size), 0) bytes FROM uploads').get();

  // 8. Top 10 active users
  const harnessByAssistant = new Map(
    db.prepare('SELECT id, harness FROM assistants').all().map(r => [r.id, r.harness])
  );
  const topUsers = [...adminUsers]
    .sort((a, b) => (msg7dByAssistant[b.assistantId] || 0) - (msg7dByAssistant[a.assistantId] || 0)
      || b.messageCount - a.messageCount
      || (b.lastUsedAt || '').localeCompare(a.lastUsedAt || ''))
    .slice(0, 10)
    .map(u => {
      const tu = tokenRowsByAssistant.get(u.assistantId);
      const cu = creditStats.byAssistant.get(u.assistantId);
      return {
        id: u.id,
        username: u.username,
        role: u.role,
        assistantId: u.assistantId,
        harness: u.harnessOverride ? u.harness : (harnessByAssistant.get(u.assistantId) || u.harness || 'codex'),
        model: u.assistantId ? assistantModel(engine.store, u.assistantId, engine.runtimes.get(u.assistantId)) : activeModel,
        tier: u.wallet?.tier || 'free',
        tierLabel: u.wallet?.tierLabel || '免费版 Free',
        wechat: u.wechat,
        running: u.running,
        messageCount: u.messageCount,
        messages7d: msg7dByAssistant[u.assistantId] || 0,
        tokens7d: Number(tu?.last7dTokens) || 0,
        tokensTotal: Number(tu?.totalTokens) || 0,
        creditsToday: cu?.todayCredits || 0,
        credits7d: cu?.last7dCredits || 0,
        creditsTotal: cu?.totalCredits || 0,
        costTodayUsd: Math.round((cu?.todayCostUsd || 0) * 100) / 100,
        cost7dUsd: Math.round((cu?.last7dCostUsd || 0) * 100) / 100,
        costTotalUsd: Math.round((cu?.totalCostUsd || 0) * 100) / 100,
        lastUsedAt: u.lastUsedAt,
        active24h: Boolean(u.active24h),
      };
    });

  const allTokensByUser = adminUsers
    .filter(u => tokenRowsByAssistant.has(u.assistantId))
    .map(u => {
      const tu = tokenRowsByAssistant.get(u.assistantId);
      const cu = creditStats.byAssistant.get(u.assistantId) || { totalCredits: 0, todayCredits: 0, last7dCredits: 0 };
      return {
        id: u.id,
        username: u.username,
        role: u.role,
        assistantId: u.assistantId,
        harness: u.harnessOverride ? u.harness : (harnessByAssistant.get(u.assistantId) || u.harness || 'codex'),
        model: assistantModel(engine.store, u.assistantId, engine.runtimes.get(u.assistantId)),
        wechat: u.wechat,
        running: u.running,
        turns: Number(tu.turns) || 0,
        inputTokens: Number(tu.inputTokens) || 0,
        outputTokens: Number(tu.outputTokens) || 0,
        cachedReadTokens: Number(tu.cachedReadTokens) || 0,
        cachedWriteTokens: Number(tu.cachedWriteTokens) || 0,
        thoughtTokens: Number(tu.thoughtTokens) || 0,
        totalTokens: Number(tu.totalTokens) || 0,
        credits: cu.totalCredits,
        costUsd: Math.round((cu.totalCostUsd || 0) * 100) / 100,
        todayTurns: Number(tu.todayTurns) || 0,
        todayInputTokens: Number(tu.todayInputTokens) || 0,
        todayOutputTokens: Number(tu.todayOutputTokens) || 0,
        todayCachedReadTokens: Number(tu.todayCachedReadTokens) || 0,
        todayTokens: Number(tu.todayTokens) || 0,
        todayCredits: cu.todayCredits,
        todayCostUsd: Math.round((cu.todayCostUsd || 0) * 100) / 100,
        last7dTurns: Number(tu.last7dTurns) || 0,
        last7dInputTokens: Number(tu.last7dInputTokens) || 0,
        last7dOutputTokens: Number(tu.last7dOutputTokens) || 0,
        last7dCachedReadTokens: Number(tu.last7dCachedReadTokens) || 0,
        last7dTokens: Number(tu.last7dTokens) || 0,
        last7dCredits: cu.last7dCredits,
        last7dCostUsd: Math.round((cu.last7dCostUsd || 0) * 100) / 100,
        lastUsageAt: tu.lastUsageAt || null,
      };
    })
    .sort((a, b) => b.credits - a.credits || b.totalTokens - a.totalTokens || b.last7dTokens - a.last7dTokens);
  const topByTotal = allTokensByUser.slice(0, 20);
  const includedTokenIds = new Set(topByTotal.map(u => u.id));
  const extraActiveUsers = allTokensByUser.filter(u => (u.todayTokens > 0 || u.credits > 0) && !includedTokenIds.has(u.id));
  const tokensByUser = [...topByTotal, ...extraActiveUsers];

  // 9. Recent failures (sanitized & privacy-safe)
  const failedJobs = db.prepare(
    "SELECT id, assistant_id, kind, error, created_at, finished_at FROM jobs WHERE state='failed' ORDER BY seq DESC LIMIT 8"
  ).all().map(r => {
    const u = userByAssistant.get(r.assistant_id);
    const masked = mailOwnerId && u?.id === mailOwnerId;
    return {
      type: 'job',
      id: r.id,
      userId: masked ? null : (u?.id || null),
      username: masked ? '受保护账号' : (u?.username || '未知用户'),
      detail: r.kind === 'schedule' ? '定时任务失败' : '对话执行失败',
      error: masked ? '详情已隐藏' : sanitizeError(r.error || '未知错误'),
      at: r.finished_at || r.created_at,
    };
  });
  const failedOutbox = db.prepare(
    "SELECT id, assistant_id, state, error, created_at, updated_at FROM outbox WHERE state IN ('failed','unknown') ORDER BY seq DESC LIMIT 8"
  ).all().map(r => {
    const u = userByAssistant.get(r.assistant_id);
    const masked = mailOwnerId && u?.id === mailOwnerId;
    const isUnknown = r.state === 'unknown';
    return {
      type: 'outbox',
      id: r.id,
      state: r.state,
      userId: masked ? null : (u?.id || null),
      username: masked ? '受保护账号' : (u?.username || '未知用户'),
      detail: isUnknown ? '微信投递未确认' : '微信投递失败',
      error: masked ? '详情已隐藏' : sanitizeError(r.error || (isUnknown ? '发送结果未确认' : '投递失败')),
      at: r.updated_at || r.created_at,
    };
  });
  const recentFailures = [...failedJobs, ...failedOutbox]
    .sort((a, b) => (b.at || '').localeCompare(a.at || ''))
    .slice(0, 10);

  // 9b. Web traffic (PV/UV), conversion funnel & guest quota
  const day7Key = shanghaiDayKey(now - 6 * 86400000);
  const visitToday = db.prepare('SELECT COUNT(*) uv, COALESCE(SUM(views),0) pv, COALESCE(SUM(is_mobile),0) mobileUv FROM web_visits WHERE day=?').get(todayKey);
  const visit7d = db.prepare('SELECT COUNT(DISTINCT visitor_id) uv, COALESCE(SUM(views),0) pv FROM web_visits WHERE day>=?').get(day7Key);
  const visit14d = db.prepare('SELECT COUNT(DISTINCT visitor_id) uv, COALESCE(SUM(views),0) pv FROM web_visits WHERE day>=?').get(day14Key);
  const visitTotal = db.prepare('SELECT COUNT(DISTINCT visitor_id) uv, COALESCE(SUM(views),0) pv FROM web_visits').get();
  const visitMobileTotal = db.prepare('SELECT COUNT(DISTINCT visitor_id) uv FROM web_visits WHERE is_mobile=1').get().uv;
  const guestLimit = RUNTIME_LIMITS.guestTurnLimit || 30;
  let guestNearLimit = 0, guestReachedLimit = 0;
  for (const u of adminUsers) {
    if (u.role !== 'guest' || !u.assistantId) continue;
    const used = engine.store.guestTurnsUsed(u.assistantId);
    if (used >= guestLimit) guestReachedLimit++;
    else if (used >= Math.floor(guestLimit * 0.65)) guestNearLimit++;
  }
  const traffic = {
    todayUv: Number(visitToday?.uv) || 0,
    todayPv: Number(visitToday?.pv) || 0,
    todayMobileUv: Number(visitToday?.mobileUv) || 0,
    last7dUv: Number(visit7d?.uv) || 0,
    last7dPv: Number(visit7d?.pv) || 0,
    last14dUv: Number(visit14d?.uv) || 0,
    totalUv: Number(visitTotal?.uv) || 0,
    totalPv: Number(visitTotal?.pv) || 0,
    mobileSharePct: visitTotal?.uv ? Math.round((visitMobileTotal / visitTotal.uv) * 1000) / 10 : 0,
  };
  const todayUsers = adminUsers.filter(u => u.created_at >= todayStart);
  const funnel = {
    visitorsTotal: traffic.totalUv,
    visitors7d: traffic.last7dUv,
    usersTotal: adminUsers.length,
    wechatLinked,
    registered: (roles.user || 0) + (roles.admin || 0),
    emailBound,
    today: {
      visitors: traffic.todayUv,
      pageViews: traffic.todayPv,
      users: todayUsers.length,
      wechatLinked: todayUsers.filter(u => u.wechat.linked).length,
      registered: todayUsers.filter(u => u.role === 'user' || u.role === 'admin').length,
      emailBound: todayUsers.filter(u => Boolean(u.email)).length,
    },
  };
  const guestQuota = {
    limit: guestLimit,
    guests: roles.guest || 0,
    nearLimit: guestNearLimit,
    reachedLimit: guestReachedLimit,
  };

  const recentFeedbacks = engine.store.listFeedbacks({ limit: 20 });
  const feedbacksTotal = engine.store.feedbackCount();

  // 9c. Commercialization, Revenue/SKU Breakdown, Liability, Referrals, Retention Emails & Actionable Cohorts
  const liability = engine.payments?.liabilitySummary ? engine.payments.liabilitySummary(now) : {
    activeMembers: 0, activeProMembers: 0, activeMaxMembers: 0, topupHolders: 0, unspentTopupUsd: 0, totalTopupUsd: 0, totalTopupSpentUsd: 0,
  };
  const redeemSummary = engine.payments?.adminListRedeemCodes ? engine.payments.adminListRedeemCodes({ limit: 1 }).stats : { active: 0, used: 0, byPlan: [] };
  const referralSummary = engine.referrals?.adminSummary ? engine.referrals.adminSummary() : { totalInvited: 0, rewardedCount: 0, pendingCount: 0, totalRewardUsd: 0, totalTrialDays: 0 };

  // SKU breakdown & estimated revenue from redeem codes + direct paid orders
  const SKU_META = {
    pro_month: { name: '标准月卡 Pro（¥29）', priceCny: 29 },
    max_month: { name: '旗舰月卡 Max（¥60）', priceCny: 60 },
    pack_15: { name: '永久加油包 $15（¥15）', priceCny: 15 },
    month_1: { name: '老月卡批次（已升级 Max）', priceCny: 60 },
  };
  const skuBreakdown = [];
  let redeemedRevenueCny = 0;
  try {
    const skuRows = db.prepare(`
      SELECT plan_id,
        COUNT(*) AS totalCount,
        SUM(CASE WHEN status='ACTIVE' THEN 1 ELSE 0 END) AS activeCount,
        SUM(CASE WHEN status='USED' THEN 1 ELSE 0 END) AS usedCount
      FROM redeem_codes
      GROUP BY plan_id
      ORDER BY CASE plan_id WHEN 'pro_month' THEN 1 WHEN 'max_month' THEN 2 WHEN 'pack_15' THEN 3 ELSE 4 END
    `).all();
    for (const r of skuRows) {
      const meta = SKU_META[r.plan_id] || { name: r.plan_id, priceCny: 0 };
      const usedCount = Number(r.usedCount) || 0;
      const usedCny = usedCount * meta.priceCny;
      redeemedRevenueCny += usedCny;
      skuBreakdown.push({
        planId: r.plan_id,
        planName: meta.name,
        unitPriceCny: meta.priceCny,
        totalCount: Number(r.totalCount) || 0,
        activeCount: Number(r.activeCount) || 0,
        usedCount,
        redeemedCny: Math.round(usedCny * 100) / 100,
      });
    }
  } catch {}

  let directPaidCny = 0;
  let directPaidOrders = 0;
  try {
    const po = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_fen), 0) AS fen FROM payment_orders WHERE status IN ('PAID','COMPLETED')").get();
    directPaidOrders = Number(po?.n) || 0;
    directPaidCny = Math.round((Number(po?.fen) || 0)) / 100;
  } catch {}

  const estimatedMrrCny = (liability.activeProMembers || 0) * 29 + (liability.activeMaxMembers || 0) * 60;
  const estUpstreamCost7dCny = Math.round((tokens7d.costUsd || 0) * 0.5 * 100) / 100;
  const estUpstreamCost30dCny = Math.round((tokens30d.costUsd || 0) * 0.5 * 100) / 100;
  const revenue = {
    estimatedMrrCny,
    redeemedRevenueCny: Math.round(redeemedRevenueCny * 100) / 100,
    directPaidCny,
    directPaidOrders,
    totalEstimatedRevenueCny: Math.round((redeemedRevenueCny + directPaidCny) * 100) / 100,
    apiBurnTodayUsd: Math.round((tokensToday.costUsd || 0) * 100) / 100,
    apiBurn7dUsd: Math.round((tokens7d.costUsd || 0) * 100) / 100,
    apiBurn30dUsd: Math.round((tokens30d.costUsd || 0) * 100) / 100,
    estUpstreamCost7dCny,
    estUpstreamCost30dCny,
  };

  // Retention emails summary
  const retentionEmails = { totalSent: 0, byKind: {}, lastSentAt: null };
  try {
    const erows = db.prepare('SELECT kind, COUNT(*) AS n, MAX(sent_at) AS lastAt FROM email_dispatch_log GROUP BY kind').all();
    for (const r of erows) {
      const n = Number(r.n) || 0;
      retentionEmails.byKind[r.kind] = { count: n, lastSentAt: r.lastAt || null };
      retentionEmails.totalSent += n;
      if (r.lastAt && (!retentionEmails.lastSentAt || r.lastAt > retentionEmails.lastSentAt)) {
        retentionEmails.lastSentAt = r.lastAt;
      }
    }
  } catch {}

  // Recent referrals list
  let recentReferrals = [];
  try {
    const userById = new Map(adminUsers.map(u => [u.id, u.username]));
    recentReferrals = db.prepare(`
      SELECT inviter_user_id, invitee_user_id, code, status, activation_status, purchase_status, purchase_plan_tier,
             reward_inviter_micro_usd, reward_inviter_days, reward_inviter_tier, reward_invitee_days,
             reward_purchase_inviter_micro_usd, reward_purchase_invitee_micro_usd,
             created_at, rewarded_at, activation_rewarded_at, purchase_rewarded_at
      FROM referrals ORDER BY created_at DESC LIMIT 10
    `).all().map(r => ({
      inviter: userById.get(r.inviter_user_id) || r.inviter_user_id?.slice(0, 8) || '未知',
      invitee: userById.get(r.invitee_user_id) || r.invitee_user_id?.slice(0, 8) || '未知',
      code: r.code,
      status: r.status,
      activationStatus: r.activation_status || r.status,
      purchaseStatus: r.purchase_status || 'pending',
      purchasePlanTier: r.purchase_plan_tier || null,
      rewardDays: Number(r.reward_inviter_days) || 0,
      rewardTier: r.reward_inviter_tier || null,
      rewardUsd: Math.round((((Number(r.reward_inviter_micro_usd) || 0) + (Number(r.reward_purchase_inviter_micro_usd) || 0)) / 1e6) * 100) / 100,
      trialDays: Number(r.reward_invitee_days) || 0,
      createdAt: r.created_at,
      rewardedAt: r.activation_rewarded_at || r.rewarded_at || null,
      purchaseRewardedAt: r.purchase_rewarded_at || null,
    }));
  } catch {}

  const cohorts = {
    highIntentFree: [],
    expiringSoon: [],
    inactive7d: [],
    unboundEmail: [],
  };
  const userQuotaTable = [];
  for (const u of adminUsers) {
    const q = u.quota || u.weeklyQuota;
    const w = u.wallet;
    const cu = creditStats.byAssistant.get(u.assistantId);
    const effectiveHarness = u.harnessOverride ? u.harness : (harnessByAssistant.get(u.assistantId) || u.harness || 'codex');
    const effModel = u.assistantId ? assistantModel(engine.store, u.assistantId, engine.runtimes.get(u.assistantId)) : activeModel;
    userQuotaTable.push({
      id: u.id,
      username: u.username,
      role: u.role,
      emailBound: Boolean(u.email),
      assistantId: u.assistantId || null,
      harness: effectiveHarness,
      harnessOverride: u.harnessOverride || null,
      model: effModel,
      wechatConnected: Boolean(u.wechat?.connected),
      wechatLinked: Boolean(u.wechat?.linked),
      active24h: Boolean(u.active24h),
      tier: w?.exempt ? 'exempt' : (w?.tier || 'free'),
      tierLabel: w?.tierLabel || '免费版 Free',
      memberActive: Boolean(w?.active),
      remainingDays: Number(w?.remainingDays) || 0,
      planExpiresLabel: w?.planExpiresLabel || null,
      expiringSoon: Boolean(w?.expiringSoon),
      topupUsd: Math.round((Number(w?.topupUsd) || 0) * 100) / 100,
      quotaPeriod: q?.period || (w?.active ? 'weekly' : 'daily'),
      quotaUsedUsd: Math.round((Number(q?.usedUsd) || 0) * 1000) / 1000,
      quotaLimitUsd: Math.round((Number(q?.limitUsd) || 0) * 100) / 100,
      quotaPercent: Number(q?.percent) || 0,
      costTodayUsd: Math.round((cu?.todayCostUsd || 0) * 100) / 100,
      cost7dUsd: Math.round((cu?.last7dCostUsd || 0) * 100) / 100,
      costTotalUsd: Math.round((cu?.totalCostUsd || 0) * 100) / 100,
      messages7d: msg7dByAssistant[u.assistantId] || 0,
      lastUsedAt: u.lastUsedAt || null,
    });
    if (u.role === 'admin') continue;
    if (!w?.active && (q?.percent >= 70 || (msg7dByAssistant[u.assistantId] || 0) >= 10)) {
      cohorts.highIntentFree.push({ id: u.id, username: u.username, usedUsd: q?.usedUsd || 0, limitUsd: q?.limitUsd || 1, percent: q?.percent || 0, messages7d: msg7dByAssistant[u.assistantId] || 0 });
    }
    if (w?.expiringSoon) {
      cohorts.expiringSoon.push({ id: u.id, username: u.username, tierLabel: w.tierLabel, remainingDays: w.remainingDays, planExpiresLabel: w.planExpiresLabel, email: Boolean(u.email) });
    }
    if (u.role === 'user' && u.email && u.lastUsedAt && (now - Date.parse(u.lastUsedAt)) >= 7 * 86400000) {
      cohorts.inactive7d.push({ id: u.id, username: u.username, lastUsedAt: u.lastUsedAt, tierLabel: w?.tierLabel || '免费版' });
    }
    if (u.role === 'user' && !u.email) {
      cohorts.unboundEmail.push({ id: u.id, username: u.username, active24h: Boolean(u.active24h), messages7d: msg7dByAssistant[u.assistantId] || 0 });
    }
  }
  userQuotaTable.sort((a, b) =>
    Number(b.memberActive) - Number(a.memberActive)
    || b.topupUsd - a.topupUsd
    || b.cost7dUsd - a.cost7dUsd
    || b.messages7d - a.messages7d
    || (b.lastUsedAt || '').localeCompare(a.lastUsedAt || '')
  );

  const agyActiveUsers = adminUsers.filter(u => (u.harnessOverride || (u.assistantId && harnessByAssistant.get(u.assistantId))) === 'agy').length;
  const infra = readInfraTelemetry({ agyActiveUsers });

  const commercial = {
    quotaPolicy: engine.payments?.quotaPolicy ? engine.payments.quotaPolicy() : null,
    sub2api: engine.sub2api?.summaryCounts ? engine.sub2api.summaryCounts() : { enabled: false, linkedUsers: 0 },
    revenue,
    skuBreakdown,
    liability,
    redeemStats: redeemSummary,
    referrals: referralSummary,
    recentReferrals,
    retentionEmails,
    userQuotaTable,
    cohorts: {
      highIntentFreeCount: cohorts.highIntentFree.length,
      expiringSoonCount: cohorts.expiringSoon.length,
      inactive7dCount: cohorts.inactive7d.length,
      unboundEmailCount: cohorts.unboundEmail.length,
      highIntentFree: cohorts.highIntentFree.slice(0, 10),
      expiringSoon: cohorts.expiringSoon.slice(0, 10),
      inactive7d: cohorts.inactive7d.slice(0, 10),
      unboundEmail: cohorts.unboundEmail.slice(0, 10),
    },
  };

  // 10. System & Node process metrics
  const mem = readMemInfo();
  const procMem = process.memoryUsage();

  return {
    generatedAt: new Date(now).toISOString(),
    today: todayKey,
    users: {
      total: adminUsers.length,
      registered: roles.user || 0,
      guests: roles.guest || 0,
      admins: roles.admin || 0,
      emailBound,
      newToday,
      new7d,
      active24h: adminUsers.filter(u => u.active24h).length,
      dau,
      wau,
      mau,
      wechatConnected,
      wechatLinked,
      wechatProblem,
      wechatOffline: Math.max(0, adminUsers.length - wechatConnected),
    },
    messages: {
      total: msgTotal,
      userTotal: msgUserTotal,
      assistantTotal: msgAssistantTotal,
      todayTotal: msgTodayTotal,
      todayUser: msgTodayUser,
      last7dUser: msg7dUser,
      bySource: {
        wechat: msgBySource.wechat || 0,
        web: msgBySource.web || 0,
      },
      byKind: msgByKind,
    },
    jobs: {
      done: jobsDone,
      failed: jobsFailed,
      interrupted: jobsInterrupted,
      pending: jobsPending,
      today: jobsToday,
      todayFailed: jobsTodayFailed,
      successRate: jobsSuccessRate,
    },
    outbox: {
      sent: outboxSent,
      failed: outboxFailed,
      pending: outboxPending,
      unknown: outboxUnknown,
      successRate: outboxSuccessRate,
    },
    runtime: {
      defaultHarness: activeHarness,
      defaultModel: activeModel,
      idleTimeoutMs: activeHarness === 'agy' ? Number(process.env.PLATFORM_AGY_IDLE_MS ?? 1800000) : Number(process.env.PLATFORM_CODEX_IDLE_MS ?? 1800000),
      goMemLimit: activeHarness === 'agy' ? (process.env.PLATFORM_AGY_GOMEMLIMIT || '192MiB') : null,
      harnessCounts: {
        agy: harnessCounts.agy || 0,
        codex: harnessCounts.codex || 0,
      },
      withThread,
      runningCount,
      liveProcesses,
      liveByKind,
    },
    features: {
      schedulesActive: schedulesByStatus.active || 0,
      schedulesCompleted: schedulesByStatus.completed || 0,
      schedulesPaused: schedulesByStatus.paused || 0,
      schedulesCancelled: schedulesByStatus.cancelled || 0,
      todosOpen: todosByStatus.open || 0,
      todosDone: todosByStatus.done || 0,
      collectionsTotal,
      uploadsCount: uploadsRow.n || 0,
      uploadsBytes: uploadsRow.bytes || 0,
    },
    system: {
      memory: mem,
      loadAvg: os.loadavg().map(v => Math.round(v * 100) / 100),
      cpuCount: os.cpus().length,
      uptimeSeconds: Math.floor(process.uptime()),
      nodeRssBytes: procMem.rss,
    },
    traffic,
    funnel,
    guestQuota,
    daily,
    tokens: {
      total: tokensTotal,
      today: tokensToday,
      last7d: tokens7d,
      last30d: tokens30d,
      creditsScope: creditStats.scope,
      cacheHitRate,
      byUser: tokensByUser,
      byModel: tokensByModel,
    },
    topUsers,
    recentFailures,
    feedbacksTotal,
    recentFeedbacks,
    commercial,
    infra,
  };
}
