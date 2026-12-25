import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const TRIVIAL_USER_TEXT = /^(?:hi|hello|hey|ok|okay|yes|no|thx|thanks|good|nice|好的?|收到|谢谢|感谢|继续|嗯+|哦+|好滴|行|可以|明白|了解|知道了|你好|在吗|哈喽|早|晚安|1|2|3|。|！|\?|？|\.+)$/i;

function parseNonNegNumber(raw, fallback) {
  if (raw == null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function scheduleIsolationEnabled(raw = process.env.PLATFORM_SCHEDULE_ISOLATED_THREAD) {
  if (raw == null || String(raw).trim() === '') return true;
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

export function sessionRolloverConfig(env = process.env) {
  const staleHours = parseNonNegNumber(env.PLATFORM_SESSION_STALE_HOURS, 12);
  const staleMs = env.PLATFORM_SESSION_STALE_MS != null && String(env.PLATFORM_SESSION_STALE_MS).trim() !== ''
    ? parseNonNegNumber(env.PLATFORM_SESSION_STALE_MS, staleHours * 3600 * 1000)
    : staleHours * 3600 * 1000;
  return {
    staleMs,
    minContextTokens: parseNonNegNumber(env.PLATFORM_SESSION_ROLLOVER_MIN_TOKENS, 40000),
    minRolloutBytes: parseNonNegNumber(env.PLATFORM_SESSION_ROLLOVER_MIN_BYTES, 512 * 1024),
    minMessages: parseNonNegNumber(env.PLATFORM_SESSION_ROLLOVER_MIN_MESSAGES, 20),
    activeMaxContextTokens: parseNonNegNumber(env.PLATFORM_SESSION_ACTIVE_MAX_TOKENS, 120000),
    activeMaxRolloutBytes: parseNonNegNumber(env.PLATFORM_SESSION_ACTIVE_MAX_BYTES, 4 * 1024 * 1024),
    activeMaxTurns: parseNonNegNumber(env.PLATFORM_SESSION_ACTIVE_MAX_TURNS, 30),
    handoffMessages: parseNonNegNumber(env.PLATFORM_SESSION_HANDOFF_MESSAGES, 12) || 12,
    handoffBytes: parseNonNegNumber(env.PLATFORM_SESSION_HANDOFF_BYTES, 10240) || 10240,
  };
}

export async function findRolloutBytes(harnessDir, threadId) {
  if (!harnessDir || !threadId) return 0;
  const sessionsRoot = join(harnessDir, 'home', '.codex', 'sessions');
  const queue = [{ dir: sessionsRoot, depth: 0 }];
  let visited = 0;
  while (queue.length && visited < 200) {
    const { dir, depth } = queue.shift();
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (++visited > 200) break;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 3) queue.push({ dir: full, depth: depth + 1 });
      } else if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(threadId)) {
        try { return (await stat(full)).size; } catch { return 0; }
      }
    }
  }
  return 0;
}

export function getSessionMeta(store, id) {
  const raw = store.get(`session-meta:${id}`);
  return raw && typeof raw === 'object' ? raw : null;
}

export function setSessionMeta(store, id, meta) {
  if (!meta) store.delete(`session-meta:${id}`);
  else store.set(`session-meta:${id}`, meta);
}

export function getSessionTopics(store, id) {
  const raw = store.get(`session-topics:${id}`);
  return Array.isArray(raw) ? raw : [];
}

function cleanSnippet(text, maxChars = 28) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxChars ? s.slice(0, maxChars) + '…' : s;
}

function formatMonthDay(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const m = iso.match(/^\d{4}-(\d{2}-\d{2})/);
  return m ? m[1] : iso.slice(5, 10);
}

export function archiveSessionTopic(store, id, { fromSeq = 0, toSeq = Number.MAX_SAFE_INTEGER, maxEntries = 8 } = {}) {
  const rows = store.db.prepare(
    "SELECT seq, role, text, created_at FROM messages WHERE assistant_id=? AND seq>? AND seq<=? AND kind='chat' AND role IN ('user','assistant') AND text<>'' ORDER BY seq ASC"
  ).all(id, fromSeq, toSeq);
  if (!rows.length) return null;

  const actualFrom = rows[0].seq;
  const actualTo = rows.at(-1).seq;
  const userRows = rows.filter(r => r.role === 'user');
  const substantive = userRows.filter(r => {
    const t = String(r.text || '').trim();
    return t.length >= 2 && !TRIVIAL_USER_TEXT.test(t) && !t.startsWith('/');
  });
  const pool = substantive.length ? substantive : userRows;
  if (!pool.length) return null;

  const picks = [];
  const addPick = row => {
    const s = cleanSnippet(row.text, 28);
    if (s && !picks.includes(s)) picks.push(s);
  };
  addPick(pool[0]);
  if (pool.length >= 3) {
    const middle = pool.slice(1, -1).reduce((best, cur) => (cur.text.length > best.text.length ? cur : best), pool[1]);
    addPick(middle);
  }
  if (pool.length >= 2) addPick(pool.at(-1));
  if (!picks.length) return null;

  const entry = {
    fromSeq: actualFrom,
    toSeq: actualTo,
    fromDate: formatMonthDay(rows[0].created_at),
    toDate: formatMonthDay(rows.at(-1).created_at),
    turns: userRows.length,
    topics: picks.join('；'),
  };
  const existing = getSessionTopics(store, id).filter(t => !(t.fromSeq === entry.fromSeq && t.toSeq === entry.toSeq));
  existing.push(entry);
  const trimmed = existing.slice(-maxEntries);
  store.set(`session-topics:${id}`, trimmed);
  return entry;
}

export function formatTopicIndex(topics, { maxItems = 6 } = {}) {
  if (!Array.isArray(topics) || !topics.length) return '';
  const items = topics.slice(-maxItems).map(t => {
    const datePart = t.fromDate && t.toDate && t.fromDate !== t.toDate ? `${t.fromDate}~${t.toDate}` : (t.fromDate || '');
    return `- [${datePart ? datePart + ' ' : ''}#${t.fromSeq}-${t.toSeq}] ${t.topics}`;
  });
  return `[历史话题目录（用户提及早期事项、文件或决定而当前上下文缺失时，可用 wxbot-history 按关键词或 range #seq 检索原话）]\n${items.join('\n')}`;
}

export async function shouldRolloverSession(store, assistant, {
  now = Date.now(),
  harnessDir = null,
  excludeMessageIds = new Set(),
  config = sessionRolloverConfig(),
} = {}) {
  if (!config.staleMs || config.staleMs <= 0) return { rollover: false, reason: 'disabled' };
  if (!assistant?.thread_id) return { rollover: false, reason: 'no-thread' };

  const id = assistant.id;
  const meta = getSessionMeta(store, id);
  const metaMatches = Boolean(meta && meta.threadId === assistant.thread_id);

  // Find latest prior chat message (excluding current incoming turn messages)
  const recentRows = store.db.prepare(
    "SELECT id, seq, created_at FROM messages WHERE assistant_id=? AND kind='chat' AND role IN ('user','assistant') ORDER BY seq DESC LIMIT 30"
  ).all(id);
  const lastPrior = recentRows.find(r => !excludeMessageIds.has(r.id));
  const lastChatAtIso = (metaMatches && meta.lastChatAt) || lastPrior?.created_at || null;
  if (!lastChatAtIso) return { rollover: false, reason: 'no-prior-chat' };

  const lastChatMs = Date.parse(lastChatAtIso);
  if (!Number.isFinite(lastChatMs)) return { rollover: false, reason: 'invalid-timestamp' };
  const idleMs = Math.max(0, now - lastChatMs);

  const startSeq = metaMatches && Number.isInteger(meta.startSeq) ? meta.startSeq : 0;
  const lastPriorSeq = lastPrior?.seq || 0;
  const chatTurns = metaMatches && Number.isFinite(meta.chatTurns) ? meta.chatTurns : 0;

  let lastContextTokens = (metaMatches && Number.isFinite(meta.lastContextTokens)) ? meta.lastContextTokens : 0;
  if (!lastContextTokens) {
    const usage = store.db.prepare("SELECT input_tokens, cached_read_tokens FROM token_usage WHERE assistant_id=? ORDER BY seq DESC LIMIT 1").get(id);
    if (usage) lastContextTokens = (usage.input_tokens || 0) + (usage.cached_read_tokens || 0);
  }
  const rolloutBytes = await findRolloutBytes(harnessDir, assistant.thread_id);

  const hitActiveCap = (config.activeMaxContextTokens > 0 && lastContextTokens >= config.activeMaxContextTokens)
    || (config.activeMaxRolloutBytes > 0 && rolloutBytes >= config.activeMaxRolloutBytes)
    || (config.activeMaxTurns > 0 && chatTurns >= config.activeMaxTurns);

  if (hitActiveCap) {
    return {
      rollover: true,
      reason: 'active-cap',
      idleMs,
      rolloutBytes,
      lastContextTokens,
      chatTurns,
      startSeq,
      lastPriorSeq,
    };
  }

  if (idleMs < config.staleMs) return { rollover: false, reason: 'not-stale', idleMs };

  const threadMessages = lastPriorSeq > startSeq
    ? store.db.prepare("SELECT count(*) AS c FROM messages WHERE assistant_id=? AND seq>? AND seq<=? AND kind='chat' AND role IN ('user','assistant')").get(id, startSeq, lastPriorSeq).c
    : 0;

  const isHeavy = (config.minRolloutBytes > 0 && rolloutBytes >= config.minRolloutBytes)
    || (config.minContextTokens > 0 && lastContextTokens >= config.minContextTokens)
    || (config.minMessages > 0 && threadMessages >= config.minMessages);

  return {
    rollover: isHeavy,
    reason: isHeavy ? 'idle-heavy' : 'light-thread',
    idleMs,
    rolloutBytes,
    lastContextTokens,
    threadMessages,
    startSeq,
    lastPriorSeq,
  };
}

export function buildRolloverHandoff(store, id, excludeIds = new Set(), topics = [], { maxMessages = 12, maxBytes = 10240 } = {}) {
  const recent = store.db.prepare(
    "SELECT id FROM messages WHERE assistant_id=? AND kind='chat' AND role IN ('user','assistant') AND (text<>'' OR attachments<>'[]') ORDER BY seq DESC LIMIT ?"
  ).all(id, maxMessages + excludeIds.size + 4).reverse().map(r => store.message(r.id));

  const lines = [];
  let coveredMaxSeq = 0;
  for (const m of recent) {
    if (excludeIds.has(m.id)) continue;
    const role = m.role === 'user' ? '用户' : '助手';
    const files = (m.attachments || []).map(a => a.name).filter(Boolean);
    const body = [m.text?.trim(), files.length ? `[附件：${files.join(', ')}]` : ''].filter(Boolean).join(' ');
    if (!body) continue;
    const ts = m.created_at ? m.created_at.slice(5, 16).replace('T', ' ') : '';
    lines.push({ seq: m.seq, line: `[${role}${ts ? ' ' + ts : ''} #${m.seq}] ${body}` });
  }

  const kept = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0 && kept.length < maxMessages; i--) {
    const bytes = Buffer.byteLength(lines[i].line + '\n');
    if (kept.length && used + bytes > maxBytes) break;
    kept.push(lines[i].line);
    coveredMaxSeq = Math.max(coveredMaxSeq, lines[i].seq);
    used += bytes;
  }
  kept.reverse();

  const parts = [];
  const topicBlock = formatTopicIndex(topics);
  if (topicBlock) parts.push(topicBlock);
  if (kept.length) {
    parts.push(`[上一会话近期对话摘录（已因较长时间闲置自动切换为轻量新会话，保留最近对话并已清空旧过程噪音；若需更早记录请用 wxbot-history）]\n${kept.join('\n')}`);
  }
  return { text: parts.join('\n\n'), coveredMaxSeq };
}

export function recordSessionActivity(store, id, { threadId, lastChatAt = new Date().toISOString(), usage = null, startSeq = null } = {}) {
  if (!threadId) return;
  const prev = getSessionMeta(store, id);
  const sameThread = prev && prev.threadId === threadId;
  const contextTokens = usage
    ? Math.max(0, Number(usage.inputTokens || 0) + Number(usage.cachedReadTokens || 0))
    : (sameThread ? (prev.lastContextTokens || 0) : 0);
  const resolvedStartSeq = sameThread && Number.isInteger(prev.startSeq)
    ? prev.startSeq
    : (Number.isInteger(startSeq) ? startSeq : (store.db.prepare("SELECT coalesce(max(seq),0) AS s FROM messages WHERE assistant_id=?").get(id)?.s || 0));
  setSessionMeta(store, id, {
    threadId,
    startedAt: sameThread && prev.startedAt ? prev.startedAt : lastChatAt,
    startSeq: resolvedStartSeq,
    lastChatAt,
    lastContextTokens: contextTokens,
    chatTurns: (sameThread ? (prev.chatTurns || 0) : 0) + 1,
  });
}

// Scheduled task result bridge (for isolated scheduled threads)
export function getPendingScheduleBridge(store, id) {
  const raw = store.get(`pending-schedule-bridge:${id}`);
  return Array.isArray(raw) ? raw : [];
}

export function recordScheduleBridge(store, id, entry, { maxEntries = 10, maxTextChars = 1500 } = {}) {
  if (!entry) return;
  const rawText = String(entry.text || '').trim();
  const attachments = Array.isArray(entry.attachments) ? entry.attachments.filter(Boolean) : [];
  if (!rawText && !attachments.length) return;
  const text = rawText.length > maxTextChars ? rawText.slice(0, maxTextChars) + '…[完整内容见历史记录]' : rawText;
  const list = getPendingScheduleBridge(store, id).filter(item => item.jobId !== entry.jobId);
  list.push({
    jobId: entry.jobId,
    scheduleName: entry.scheduleName || '定时任务',
    finishedAt: entry.finishedAt || new Date().toISOString(),
    messageSeq: entry.messageSeq || null,
    text,
    ...(attachments.length ? { attachments } : {}),
  });
  store.set(`pending-schedule-bridge:${id}`, list.slice(-maxEntries));
}

export function clearScheduleBridge(store, id, upToJobIds = null) {
  if (!upToJobIds) {
    store.delete(`pending-schedule-bridge:${id}`);
    return;
  }
  const set = new Set(upToJobIds);
  const remaining = getPendingScheduleBridge(store, id).filter(item => !set.has(item.jobId));
  if (remaining.length) store.set(`pending-schedule-bridge:${id}`, remaining);
  else store.delete(`pending-schedule-bridge:${id}`);
}

export function formatScheduleBridge(entries, { excludeMaxSeq = 0, maxBytes = 6144 } = {}) {
  if (!Array.isArray(entries) || !entries.length) return { text: '', bridgedJobIds: [] };
  const pending = entries.filter(e => !excludeMaxSeq || !e.messageSeq || e.messageSeq > excludeMaxSeq);
  if (!pending.length) return { text: '', bridgedJobIds: entries.map(e => e.jobId) };

  const lines = [];
  const bridgedJobIds = entries.map(e => e.jobId);
  let used = 0;
  for (let i = pending.length - 1; i >= 0; i--) {
    const e = pending[i];
    const ts = e.finishedAt ? e.finishedAt.slice(5, 16).replace('T', ' ') : '';
    const seqTag = e.messageSeq ? ` #${e.messageSeq}` : '';
    const attTag = e.attachments?.length ? ` [附件：${e.attachments.join(', ')}]` : '';
    const line = `- 「${e.scheduleName}」(${ts}${seqTag})：${e.text}${attTag}`;
    const bytes = Buffer.byteLength(line + '\n');
    if (lines.length && used + bytes > maxBytes) break;
    lines.push(line);
    used += bytes;
  }
  lines.reverse();
  return {
    text: `[期间已送达的定时任务结果（供用户追问或后续操作参考）]\n${lines.join('\n')}`,
    bridgedJobIds,
  };
}
