const CN_SENTENCE_END = new Set(['。', '！', '？', '；']);
const EN_SENTENCE_END = new Set(['.', '!', '?']);
const CLAUSE_BREAK = new Set(['，', '、', '：', ',', ';', '—', '…']);
const CLOSING_PUNCT = new Set(['”', '’', '」', '』', '）', '】', '》', '〉', ')', ']', '}', '"', "'", '»']);
const WHITESPACE = new Set([' ', '\t', '\u3000']);

function isWs(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\u3000';
}

function findProtectedSpans(points) {
  // Find URL spans (https://... or http://...) and fenced code block ranges (in codepoint indices).
  const str = points.join('');
  // Map UTF-16 code unit index -> codepoint index
  const cuToCp = new Int32Array(str.length + 1);
  let cp = 0;
  for (let cu = 0; cu < str.length; ) {
    cuToCp[cu] = cp;
    const step = points[cp].length;
    if (step === 2) cuToCp[cu + 1] = cp;
    cu += step;
    cp++;
  }
  cuToCp[str.length] = cp;

  const urls = [];
  const urlRe = /https?:\/\/[^\s<>"'`）)】」》]+/g;
  let m;
  while ((m = urlRe.exec(str)) !== null) {
    urls.push([cuToCp[m.index], cuToCp[m.index + m[0].length]]);
  }

  const fences = [];
  let lineStart = 0;
  let openStart = -1;
  for (let i = 0; i <= points.length; i++) {
    if (i === points.length || points[i] === '\n') {
      const line = points.slice(lineStart, i).join('').trimStart();
      if (line.startsWith('```')) {
        if (openStart < 0) {
          openStart = lineStart;
        } else {
          fences.push([openStart, Math.min(i + 1, points.length)]);
          openStart = -1;
        }
      }
      lineStart = i + 1;
    }
  }
  if (openStart >= 0) fences.push([openStart, points.length]);

  return { urls, fences };
}

function insideAny(pos, spans) {
  for (const [a, b] of spans) {
    if (pos > a && pos < b) return [a, b];
  }
  return null;
}

function isHeadingLine(lineText) {
  const t = lineText.trim();
  if (!t || t.length > 60) return false;
  if (/^#{1,6}\s+/.test(t)) return true;
  if (/^\*\*[^*]{1,40}\*\*[:：]?$/.test(t)) return true;
  if (/^(?:[一二三四五六七八九十]+、|第[一二三四五六七八九十\d]+[部分章节步点条]|（[一二三四五六七八九十\d]+）)/.test(t) && !/[。！？!?]$/.test(t)) return true;
  return false;
}

function pullBeforeOrphanHeading(points, cut, start, minPos) {
  // If the last non-empty line before `cut` is a heading, pull cut before that heading so it stays with its body.
  let end = cut;
  while (end > start && isWs(points[end - 1])) end--;
  if (end <= start) return cut;
  let lineStart = end;
  while (lineStart > start && points[lineStart - 1] !== '\n') lineStart--;
  const lastLine = points.slice(lineStart, end).join('');
  if (lineStart > minPos && isHeadingLine(lastLine)) {
    return lineStart;
  }
  return cut;
}

function includeClosingPunct(points, pos, limit) {
  let p = pos;
  while (p < limit && CLOSING_PUNCT.has(points[p])) p++;
  return p;
}

function chooseCut(points, start, maxLen, spans) {
  const limit = Math.min(points.length, start + maxLen);
  if (limit >= points.length) return points.length;

  // 0. If limit lands inside a fenced code block that started comfortably after start, break before the fence.
  const fence = insideAny(limit, spans.fences);
  if (fence && fence[0] > start + Math.floor(maxLen * 0.25)) {
    return pullBeforeOrphanHeading(points, fence[0], start, start + Math.floor(maxLen * 0.2));
  }

  // 1. Paragraph break (\n\n)
  const minPara = start + Math.floor(maxLen * 0.35);
  for (let i = limit; i > minPara; i--) {
    if (points[i - 1] === '\n' && i >= 2 && points[i - 2] === '\n' && !insideAny(i, spans.urls)) {
      return pullBeforeOrphanHeading(points, i, start, start + Math.floor(maxLen * 0.25));
    }
  }

  // 2. Single newline (\n)
  const minLine = start + Math.floor(maxLen * 0.5);
  for (let i = limit; i > minLine; i--) {
    if (points[i - 1] === '\n' && !insideAny(i, spans.urls)) {
      return pullBeforeOrphanHeading(points, i, start, start + Math.floor(maxLen * 0.35));
    }
  }

  // 3. Sentence-ending punctuation
  const minSentence = start + Math.floor(maxLen * 0.5);
  for (let i = limit; i > minSentence; i--) {
    const ch = points[i - 1];
    if (insideAny(i, spans.urls)) continue;
    if (CN_SENTENCE_END.has(ch)) {
      const cut = includeClosingPunct(points, i, limit);
      return cut;
    }
    if (EN_SENTENCE_END.has(ch)) {
      const next = points[i];
      const prev = i >= 2 ? points[i - 2] : '';
      // Avoid splitting decimals (3.14), filenames (a.pdf), or ellipses (...)
      const isDecimalOrFile = ch === '.' && /[0-9A-Za-z]/.test(prev) && next && /[0-9A-Za-z]/.test(next);
      const isEllipsis = ch === '.' && (prev === '.' || next === '.');
      if (!isDecimalOrFile && !isEllipsis && (!next || isWs(next) || CLOSING_PUNCT.has(next))) {
        const cut = includeClosingPunct(points, i, limit);
        return cut;
      }
    }
  }

  // 4. Clause punctuation
  const minClause = start + Math.floor(maxLen * 0.65);
  for (let i = limit; i > minClause; i--) {
    const ch = points[i - 1];
    if (insideAny(i, spans.urls)) continue;
    if (CLAUSE_BREAK.has(ch)) {
      if ((ch === ',' || ch === ';') && points[i] && !isWs(points[i])) continue;
      return includeClosingPunct(points, i, limit);
    }
  }

  // 5. Whitespace boundary (don't chop English words or URLs)
  const minSpace = start + Math.floor(maxLen * 0.72);
  for (let i = limit; i > minSpace; i--) {
    if (WHITESPACE.has(points[i - 1]) && !insideAny(i, spans.urls)) {
      return i;
    }
  }

  // If limit lands inside a URL that started reasonably late, break right before the URL
  const urlSpan = insideAny(limit, spans.urls);
  if (urlSpan && urlSpan[0] > start + Math.floor(maxLen * 0.35)) {
    return urlSpan[0];
  }

  // 6. Fallback: hard codepoint cut
  return limit;
}

export function splitWechatText(text, maxLen = 1200, { preserveExact = false } = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) return [];
  const points = Array.from(raw);
  if (points.length <= maxLen) return [preserveExact ? raw : raw.trim()];

  const spans = findProtectedSpans(points);
  const chunks = [];
  let start = 0;

  while (start < points.length) {
    if (!preserveExact) {
      while (start < points.length && (points[start] === '\n' || points[start] === '\r')) start++;
      if (start >= points.length) break;
    }
    if (points.length - start <= maxLen) {
      const tail = points.slice(start).join('');
      const out = preserveExact ? tail : tail.trimEnd();
      if (preserveExact ? out.length > 0 : out.trim().length > 0) chunks.push(out);
      break;
    }
    let cut = chooseCut(points, start, maxLen, spans);
    if (cut <= start) cut = Math.min(points.length, start + maxLen);

    const piece = points.slice(start, cut).join('');
    if (preserveExact) {
      chunks.push(piece);
    } else {
      const cleaned = piece.replace(/[\r\n]+$/, '').trimEnd();
      if (cleaned.trim()) chunks.push(cleaned);
    }
    start = cut;
  }

  return chunks;
}

function distinctCodepoints(str) {
  const seen = new Set();
  for (const ch of str) {
    seen.add(ch);
    if (seen.size >= 3) return seen.size;
  }
  return seen.size;
}

function findPeriodicRunAt(text, anchor, maxPeriod, minChars, minRepeats, singleCharMinChars = 6000) {
  const len = text.length;
  for (let p = 1; p <= maxPeriod; p++) {
    if (anchor - p < 0 || text[anchor - 1] !== text[anchor - 1 - p]) continue;
    let start = anchor - p;
    while (start > 0 && text[start - 1] === text[start - 1 + p]) start--;
    let end = anchor;
    while (end < len && text[end] === text[end - p]) end++;
    const span = end - start;
    const repeats = Math.floor(span / p);
    if (span < minChars || repeats < minRepeats) continue;
    const unit = text.slice(start, start + p);
    const simpleUnit = p < 4 || distinctCodepoints(unit) < 3;
    if (simpleUnit && span < singleCharMinChars) continue;
    return { start, end, period: p, repeats, span };
  }
  return null;
}

export function trimBrokenUrlTail(prefix) {
  const s = String(prefix ?? '');
  // Trim trailing broken markdown link URL or bare URL immediately preceding a repetition loop.
  const mdLink = s.match(/^(.*)\[([^\]\n]{1,120})\]\(https?:\/\/[^\s)]*$/s);
  if (mdLink) return mdLink[1] + mdLink[2];
  const bareUrl = s.match(/^(.*)https?:\/\/[^\s<>"'`）)】」》]*$/s);
  if (bareUrl) return bareUrl[1];
  return s;
}

export function detectRepetitionLoop(text, { minChars = 1200, minRepeats = 12, maxPeriod = 160 } = {}) {
  const raw = String(text ?? '');
  if (raw.length < minChars) return null;
  const maxP = Math.min(maxPeriod, Math.floor(raw.length / Math.max(2, minRepeats)));
  if (maxP < 1) return null;
  return findPeriodicRunAt(raw, raw.length, maxP, minChars, minRepeats);
}

export function collapseRepetitiveSpans(text, {
  minChars = 800,
  minRepeats = 10,
  maxPeriod = 160,
  marker = '…[检测到异常重复输出已自动折叠]',
} = {}) {
  const raw = String(text ?? '');
  if (raw.length < minChars) return { text: raw, collapsed: false, removedChars: 0 };
  const step = Math.max(128, Math.min(256, Math.floor(minChars / 4)));
  let out = '';
  let cursor = 0;
  let removedChars = 0;
  let collapsed = false;

  for (let probe = minChars; probe <= raw.length; probe += step) {
    if (probe <= cursor) continue;
    const match = findPeriodicRunAt(raw, probe, maxPeriod, minChars, minRepeats);
    if (!match) continue;
    const safeStart = Math.max(cursor, match.start);
    const before = trimBrokenUrlTail(raw.slice(cursor, safeStart));
    out += before + marker;
    removedChars += (match.end - safeStart) + (raw.slice(cursor, safeStart).length - before.length);
    cursor = match.end;
    collapsed = true;
    probe = cursor;
  }

  if (!collapsed) return { text: raw, collapsed: false, removedChars: 0 };
  out += raw.slice(cursor);
  return { text: out, collapsed: true, removedChars };
}

export function capWechatChunks(chunks, { maxChunks = 20, totalChars = 0 } = {}) {
  if (!Array.isArray(chunks) || !maxChunks || maxChunks < 2 || chunks.length <= maxChunks) return chunks;
  const kept = chunks.slice(0, maxChunks - 1);
  const approx = totalChars || chunks.reduce((sum, c) => sum + Array.from(String(c)).length, 0);
  kept.push(`……（本条回复内容过长，共约 ${approx} 字，为避免微信连续刷屏已自动折叠后续内容；完整内容请前往网页端查看，或让我整理为精简版/文件发送。）`);
  return kept;
}
