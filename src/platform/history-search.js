import { AppError } from './store.js';
import { validateHistoryRequest } from '../history-protocol.js';

function formatHistoryMessage(m, maxChars = 4000) {
  const raw = String(m.text || '');
  const truncated = raw.length > maxChars;
  const files = (m.attachments || []).map(a => a.name).filter(Boolean);
  return {
    seq: m.seq,
    role: m.role,
    kind: m.kind,
    created_at: m.created_at,
    text: truncated ? raw.slice(0, maxChars) + '…[已截断]' : raw,
    ...(files.length ? { attachments: files } : {}),
  };
}

export function searchMessages(store, id, { q = '', before = Number.MAX_SAFE_INTEGER, limit = 10 } = {}) {
  q = typeof q === 'string' ? q.trim() : '';
  if (!q || q.length > 100) throw new AppError(400, '搜索关键词须为 1–100 个字符');
  if (!Number.isSafeInteger(before) || before < 1 || !Number.isInteger(limit) || limit < 1 || limit > 20) throw new AppError(400, '搜索分页参数无效');
  const rows = store.db.prepare("SELECT seq,role,kind,text,created_at FROM messages WHERE assistant_id=? AND seq<? AND kind!='command' AND instr(lower(text),lower(?))>0 ORDER BY seq DESC LIMIT ?").all(id, before, q, limit + 1);
  const more = rows.length > limit;
  rows.length = Math.min(rows.length, limit);
  return {
    q,
    results: rows.map(m => {
      const at = m.text.toLowerCase().indexOf(q.toLowerCase()), start = Math.max(0, at - 60);
      return { ...m, text: undefined, excerpt: (start ? '…' : '') + m.text.slice(start, start + 260) + (m.text.length > start + 260 ? '…' : '') };
    }),
    nextBefore: more ? rows.at(-1).seq : null,
  };
}

export function messageContext(store, id, seq) {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new AppError(400, '消息编号无效');
  if (!store.db.prepare('SELECT seq FROM messages WHERE assistant_id=? AND seq=?').get(id, seq)) throw new AppError(404, '找不到自己的这条消息');
  const before = store.db.prepare('SELECT seq FROM messages WHERE assistant_id=? AND seq<=? ORDER BY seq DESC LIMIT 6').all(id, seq).at(-1).seq;
  return { seq, messages: store.db.prepare('SELECT id FROM messages WHERE assistant_id=? AND seq>=? ORDER BY seq LIMIT 11').all(id, before).map(r => store.message(r.id)) };
}

export function executeHistoryQuery(store, id, rawRequest) {
  let req;
  try {
    req = validateHistoryRequest(rawRequest);
  } catch (error) {
    throw new AppError(400, error.message);
  }
  if (req.action === 'search') {
    return searchMessages(store, id, { q: req.q, before: req.before, limit: req.limit });
  }
  if (req.action === 'context') {
    const ctx = messageContext(store, id, req.seq);
    return { seq: ctx.seq, messages: ctx.messages.map(m => formatHistoryMessage(m)) };
  }
  if (req.action === 'range') {
    const limit = req.limit || 20;
    const rows = store.db.prepare(
      "SELECT id FROM messages WHERE assistant_id=? AND seq>=? AND seq<=? AND kind!='command' AND role IN ('user','assistant') ORDER BY seq ASC LIMIT ?"
    ).all(id, req.fromSeq, req.toSeq, limit + 1);
    const truncated = rows.length > limit;
    rows.length = Math.min(rows.length, limit);
    return {
      fromSeq: req.fromSeq,
      toSeq: req.toSeq,
      truncated,
      messages: rows.map(r => formatHistoryMessage(store.message(r.id))),
    };
  }
  const limit = req.limit || 15;
  const before = req.before || Number.MAX_SAFE_INTEGER;
  const rows = store.db.prepare(
    "SELECT id FROM messages WHERE assistant_id=? AND seq<? AND kind!='command' AND role IN ('user','assistant') ORDER BY seq DESC LIMIT ?"
  ).all(id, before, limit + 1);
  const more = rows.length > limit;
  rows.length = Math.min(rows.length, limit);
  const messages = rows.reverse().map(r => formatHistoryMessage(store.message(r.id)));
  return {
    messages,
    nextBefore: more && messages.length ? messages[0].seq : null,
  };
}
