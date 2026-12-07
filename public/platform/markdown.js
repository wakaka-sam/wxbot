export async function copyText(text) {
  const value = String(text ?? '');
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {}
  }
  const ta = document.createElement('textarea');
  ta.value = value;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  return ok;
}

function safeWorkspacePath(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('file:///workspace/')) return null;
  let rel = rawUrl.slice('file:///workspace/'.length);
  try { rel = decodeURIComponent(rel); } catch {}
  rel = rel.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!rel || rel.split('/').some(seg => !seg || seg === '.' || seg === '..')) return null;
  return rel;
}

function safeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  } catch {}
  return null;
}

function appendInline(parent, text, opts = {}) {
  const str = String(text || '');
  // Tokenize inline code, markdown links, bold, strike, italic, and bare https/http URLs
  const re = /`([^`\n]+)`|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*|(https?:\/\/[^\s<>"'`）)】」》]+)/g;
  let last = 0;
  let match;
  while ((match = re.exec(str)) !== null) {
    if (match.index > last) parent.append(document.createTextNode(str.slice(last, match.index)));
    if (match[1] !== undefined) {
      const code = document.createElement('code');
      code.textContent = match[1];
      parent.append(code);
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2], target = match[3];
      const wsPath = safeWorkspacePath(target);
      const httpUrl = safeHttpUrl(target);
      if (wsPath && opts.onWorkspaceFile) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'md-file-chip';
        btn.title = `/workspace/${wsPath}`;
        btn.textContent = `📄 ${label}`;
        btn.onclick = () => opts.onWorkspaceFile(wsPath);
        parent.append(btn);
      } else if (httpUrl) {
        const a = document.createElement('a');
        a.href = httpUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = label;
        parent.append(a);
      } else {
        parent.append(document.createTextNode(label));
      }
    } else if (match[4] !== undefined) {
      const strong = document.createElement('strong');
      appendInline(strong, match[4], opts);
      parent.append(strong);
    } else if (match[5] !== undefined) {
      const del = document.createElement('del');
      appendInline(del, match[5], opts);
      parent.append(del);
    } else if (match[6] !== undefined) {
      const em = document.createElement('em');
      appendInline(em, match[6], opts);
      parent.append(em);
    } else if (match[7] !== undefined) {
      let url = match[7], trail = '';
      while (/[.,;:!?。，；：！？]$/.test(url)) {
        trail = url.slice(-1) + trail;
        url = url.slice(0, -1);
      }
      const httpUrl = safeHttpUrl(url);
      if (httpUrl) {
        const a = document.createElement('a');
        a.href = httpUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = url;
        parent.append(a);
      } else {
        parent.append(document.createTextNode(url));
      }
      if (trail) parent.append(document.createTextNode(trail));
    }
    last = re.lastIndex;
  }
  if (last < str.length) parent.append(document.createTextNode(str.slice(last)));
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map(c => c.trim());
}

function isTableDivider(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length >= 2 && cells.every(c => /^:?-{3,}:?$/.test(c));
}

export function renderMarkdown(text, opts = {}) {
  const frag = document.createDocumentFragment();
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) { i++; continue; }

    // Fenced code block
    const fence = line.match(/^\s*```([a-zA-Z0-9_+#.-]*)\s*$/);
    if (fence) {
      const lang = fence[1] || '';
      const codeLines = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const codeText = codeLines.join('\n');
      const wrap = document.createElement('div');
      wrap.className = 'md-code-block';
      const head = document.createElement('div');
      head.className = 'md-code-head';
      const langEl = document.createElement('span');
      langEl.textContent = lang || 'code';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'md-code-copy';
      copyBtn.textContent = '复制代码';
      copyBtn.onclick = async () => {
        if (await copyText(codeText)) {
          copyBtn.textContent = '已复制';
          setTimeout(() => { copyBtn.textContent = '复制代码'; }, 1500);
        }
      };
      head.append(langEl, copyBtn);
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = codeText;
      pre.append(code);
      wrap.append(head, pre);
      frag.append(wrap);
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      frag.append(document.createElement('hr'));
      i++;
      continue;
    }

    // Heading
    const heading = line.match(/^\s*(#{1,4})\s+(.+?)\s*#*$/);
    if (heading) {
      const level = Math.min(heading[1].length + 2, 6);
      const h = document.createElement(`h${level}`);
      h.className = `md-h md-h${heading[1].length}`;
      appendInline(h, heading[2], opts);
      frag.append(h);
      i++;
      continue;
    }

    // Table
    if (line.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const wrap = document.createElement('div');
      wrap.className = 'md-table-wrap';
      const table = document.createElement('table');
      table.className = 'md-table';
      const thead = document.createElement('thead');
      const trHead = document.createElement('tr');
      for (const h of headers) {
        const th = document.createElement('th');
        appendInline(th, h, opts);
        trHead.append(th);
      }
      thead.append(trHead);
      const tbody = document.createElement('tbody');
      for (const r of rows) {
        const tr = document.createElement('tr');
        for (let c = 0; c < headers.length; c++) {
          const td = document.createElement('td');
          appendInline(td, r[c] || '', opts);
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(thead, tbody);
      wrap.append(table);
      frag.append(wrap);
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      const bq = document.createElement('blockquote');
      bq.append(renderMarkdown(quoteLines.join('\n'), opts));
      frag.append(bq);
      continue;
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const ul = document.createElement('ul');
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const li = document.createElement('li');
        appendInline(li, lines[i].replace(/^\s*[-*•]\s+/, ''), opts);
        ul.append(li);
        i++;
      }
      frag.append(ul);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement('ol');
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = document.createElement('li');
        appendInline(li, lines[i].replace(/^\s*\d+\.\s+/, ''), opts);
        ol.append(li);
        i++;
      }
      frag.append(ol);
      continue;
    }

    // Paragraph (consume lines until blank line or block start)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^\s*#{1,4}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    const p = document.createElement('p');
    paraLines.forEach((pl, idx) => {
      if (idx > 0) p.append(document.createElement('br'));
      appendInline(p, pl, opts);
    });
    frag.append(p);
  }
  return frag;
}
