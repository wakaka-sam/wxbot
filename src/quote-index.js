import { createHash } from 'node:crypto';
import { basename } from 'node:path';

export function normalizeServerId(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'bigint') return value.toString();
  return '';
}

export function extractServerMessageId(msg) {
  const direct = normalizeServerId(msg?.message_id);
  if (direct) return direct;
  for (const item of msg?.item_list || []) {
    const itemId = normalizeServerId(item?.msg_id);
    if (itemId) return itemId;
  }
  return '';
}

export function quoteAccountScope(account) {
  if (!account?.id || !account?.userId) return '';
  return createHash('sha256').update(`${account.id}\0${account.userId}`).digest('hex');
}

function quoteBody(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.type === 1 && typeof item.text_item?.text === 'string') return item.text_item.text;
  if (item.type === 3 && typeof item.voice_item?.text === 'string') return item.voice_item.text;
  return '';
}

export function extractQuoteMeta(item) {
  const ref = item?.ref_msg;
  if (!ref || typeof ref !== 'object') return null;
  const parts = [];
  const title = typeof ref.title === 'string' ? ref.title.trim() : '';
  if (title) parts.push(title);
  const body = quoteBody(ref.message_item);
  if (body.trim()) parts.push(body);
  const inline = parts.join('\n').trim();
  let quoteId = '';
  if (!body.trim()) {
    quoteId = normalizeServerId(ref.svr_id);
    if (!quoteId && ref.message_item) quoteId = normalizeServerId(ref.message_item.msg_id);
  }
  const p = ref.partial_text;
  const partial = p && typeof p === 'object' ? {
    start: typeof p.start === 'string' ? p.start : '',
    end: typeof p.end === 'string' ? p.end : '',
    startIndex: Number.isInteger(p.startindex) ? p.startindex : Number.isInteger(p.startIndex) ? p.startIndex : -1,
    endIndex: Number.isInteger(p.endindex) ? p.endindex : Number.isInteger(p.endIndex) ? p.endIndex : -1,
    quoteMd5: typeof p.quotemd5 === 'string' ? p.quotemd5 : typeof p.quoteMd5 === 'string' ? p.quoteMd5 : '',
  } : null;
  if (!inline && !quoteId) return null;
  return { inline, quoteId, partial };
}

function nthIndexOf(text, value, occurrence, from) {
  if (!value || occurrence < 0 || from < 0 || from > text.length) return -1;
  let position = from;
  for (let current = 0; current <= occurrence; current++) {
    const relative = text.indexOf(value, position);
    if (relative < 0) return -1;
    position = relative;
    if (current < occurrence) position += value.length;
  }
  return position;
}

function partialCandidate(full, partial, relative) {
  const start = nthIndexOf(full, partial.start, partial.startIndex, 0);
  if (start < 0) return '';
  const from = relative ? start + partial.start.length : 0;
  const end = nthIndexOf(full, partial.end, partial.endIndex, from);
  if (end < start) return '';
  return full.slice(start, end + partial.end.length);
}

// Resolves WeChat's partial_text selection against cached full text; quotemd5 disambiguates repeats.
export function resolvePartialQuote(full, partial) {
  if (!full || !partial || !partial.start || !partial.end || partial.startIndex < 0 || partial.endIndex < 0) {
    return { text: '', ok: false };
  }
  const candidates = [partialCandidate(full, partial, false), partialCandidate(full, partial, true)];
  if (!partial.quoteMd5) {
    for (const candidate of candidates) {
      if (candidate) return { text: candidate, ok: true };
    }
    return { text: '', ok: false };
  }
  const want = partial.quoteMd5.toLowerCase();
  for (const candidate of candidates) {
    if (!candidate) continue;
    const digest = createHash('md5').update(candidate, 'utf8').digest('hex');
    if (digest === want) return { text: candidate, ok: true };
  }
  return { text: '', ok: false };
}

export function joinQuote(inline, restored) {
  if (!restored) return inline || '';
  if (!inline) return restored;
  if (inline === restored) return inline;
  return `${inline}\n${restored}`;
}

export function sanitizeQuoteFileName(raw) {
  if (typeof raw !== 'string') return '';
  const normalized = raw.trim().replaceAll('\\', '/');
  if (!normalized) return '';
  const base = basename(normalized).replace(/[\x00-\x1f\x7f/\\]/g, '').trim();
  if (!base || base === '.' || base === '..') return '';
  return base.slice(0, 240);
}

export function quoteMediaSummary(md) {
  const labels = { image: '图片', file: '文件', video: '视频', voice: '语音' };
  let label = labels[md?.kind] || '媒体';
  const name = sanitizeQuoteFileName(md?.name);
  if (name) label += `: ${name}`;
  if (Number.isSafeInteger(md?.size) && md.size > 0) label += ` (${md.size} bytes)`;
  return `[${label}]`;
}

export function formatQuoteEntry(entry) {
  const parts = [];
  if (entry?.text) parts.push(entry.text);
  for (const md of entry?.media || []) parts.push(quoteMediaSummary(md));
  return parts.join('\n');
}
