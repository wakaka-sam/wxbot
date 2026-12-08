import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { formatQuoteEntry, sanitizeQuoteFileName } from './quote-index.js';

const QUOTE_TEXT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const QUOTE_MEDIA_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const QUOTE_MAX_ENTRIES = 2048;
const QUOTE_MAX_BYTES = 4 * 1024 * 1024;
const QUOTE_MAX_ID_LEN = 256;

export class Store {
  constructor(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    this.db = new DatabaseSync(join(dir, 'clawbot.sqlite'));
    chmodSync(join(dir, 'clawbot.sqlite'), 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS send_receipts (
        id TEXT PRIMARY KEY, hash TEXT NOT NULL, status TEXT NOT NULL, error TEXT);
      CREATE TABLE IF NOT EXISTS codex_jobs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        scope TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quote_index (
        id TEXT PRIMARY KEY, text TEXT NOT NULL, media TEXT NOT NULL,
        stored_at INTEGER NOT NULL);`);
  }
  get(key) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : null;
  }
  set(key, value) {
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(key, JSON.stringify(value));
  }
  key(accountId, message) {
    const identifier = message.message_id ?? message.client_id ??
      createHash('sha256').update(JSON.stringify(message)).digest('hex');
    return `${accountId}:${message.from_user_id}:${identifier}`;
  }
  has(id) { return Boolean(this.db.prepare('SELECT 1 FROM seen WHERE id=?').get(id)); }
  ingest(messages, cursorKey, cursor, settings = [], jobs = []) {
    this.db.exec('BEGIN IMMEDIATE');
    const added = [];
    try {
      for (const message of messages) {
        const result = this.db.prepare('INSERT OR IGNORE INTO seen VALUES (?)').run(message.id);
        if (result.changes) {
          this.db.prepare('INSERT INTO messages (id,payload) VALUES (?,?)').run(message.id, JSON.stringify(message));
          added.push(message);
          const job = jobs.find(j => j.id === message.id);
          if (job) this.addCodexJob(job);
        }
      }
      if (typeof cursor === 'string') this.set(cursorKey, cursor);
      for (const [key, value] of settings) this.set(key, value);
      this.db.exec('COMMIT');
      return added;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  addCodexJob(job) {
    this.db.prepare('INSERT OR IGNORE INTO codex_jobs (id,scope,status,payload) VALUES (?,?,?,?)')
      .run(job.id, job.scope, job.status, JSON.stringify(job));
  }
  codexJob(id) {
    const row = this.db.prepare('SELECT seq,payload FROM codex_jobs WHERE id=?').get(id);
    return row ? { ...JSON.parse(row.payload), seq: row.seq } : null;
  }
  codexJobs(scope, limit = 20) {
    return this.db.prepare('SELECT seq,payload FROM codex_jobs WHERE scope=? ORDER BY seq DESC LIMIT ?')
      .all(scope, limit).reverse().map(row => ({ ...JSON.parse(row.payload), seq: row.seq }));
  }
  updateCodexJob(id, patch) {
    const current = this.codexJob(id);
    if (!current) return;
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    this.db.prepare('UPDATE codex_jobs SET status=?,payload=? WHERE id=?').run(next.status, JSON.stringify(next), id);
    return next;
  }
  recoverCodexJobs() {
    for (const row of this.db.prepare("SELECT id FROM codex_jobs WHERE status='running'").all()) {
      this.updateCodexJob(row.id, { status: 'replying', outcome: 'interrupted',
        reply: '上一次 Codex 执行因服务重启而中断。上下文已保留；请发送下一条指令继续。未自动重跑原任务。',
        activity: '上轮中断，等待下一条指令' });
    }
  }
  receipt(id) { return this.db.prepare('SELECT * FROM send_receipts WHERE id=?').get(id); }
  replyBudget(account, limit) {
    const prefix = `${account.id}:`;
    const latest = this.db.prepare(`SELECT seq, json_extract(payload,'$.receivedAt') AS receivedAt FROM messages
      WHERE substr(id,1,length(?))=? AND json_extract(payload,'$.sender')=?
      AND COALESCE(json_extract(payload,'$.direction'),'inbound')!='outbound'
      ORDER BY seq DESC LIMIT 1`)
      .get(prefix, prefix, account.userId);
    const epoch = latest?.seq || 0;
    const lastInboundAt = latest?.receivedAt || null;
    const key = `reply-budget:${account.id}:${account.userId}`, saved = this.get(key);
    // Bootstrap existing installations from receipts after the latest real input.
    const outbound = `out:${account.id}:`;
    const used = saved?.epoch === epoch ? saved.used : this.db.prepare(`SELECT COUNT(*) n FROM messages
      WHERE seq>? AND substr(id,1,length(?))=? AND json_extract(payload,'$.recipient')=?`)
      .get(epoch, outbound, outbound, account.userId).n;
    return { key, epoch, used, limit, remaining: Math.max(0, limit - used), lastInboundAt };
  }
  beginSend(message, hash, quota) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (quota) {
        const budget = this.replyBudget(quota.account, quota.limit);
        if (!budget.remaining) { this.db.exec('ROLLBACK'); return false; }
        if (budget.remaining === 1) message.text += quota.notice;
        this.set(budget.key, { epoch: budget.epoch, used: budget.used + 1 });
      }
      this.db.prepare('INSERT INTO send_receipts (id,hash,status) VALUES (?,?,?)').run(message.id, hash, 'sending');
      this.db.prepare('INSERT INTO messages (id,payload) VALUES (?,?)').run(message.id, JSON.stringify(message));
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  setSendAttachments(id, attachments) {
    const row = this.db.prepare('SELECT payload FROM messages WHERE id=?').get(id);
    if (row) this.db.prepare('UPDATE messages SET payload=? WHERE id=?')
      .run(JSON.stringify({ ...JSON.parse(row.payload), attachments }), id);
  }
  finishSend(id, status, error = null) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE send_receipts SET status=?, error=? WHERE id=?').run(status, error, id);
      const row = this.db.prepare('SELECT payload FROM messages WHERE id=?').get(id);
      if (row) {
        const message = { ...JSON.parse(row.payload), status, error };
        this.db.prepare('UPDATE messages SET payload=? WHERE id=?').run(JSON.stringify(message), id);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  recoverSends() {
    for (const row of this.db.prepare("SELECT id FROM send_receipts WHERE status='sending'").all()) {
      this.finishSend(row.id, 'unknown', '服务在发送期间重启，结果未知，请先在微信确认是否收到');
    }
  }
  messages(limit = 500) {
    return this.db.prepare('SELECT payload FROM messages ORDER BY seq DESC LIMIT ?')
      .all(limit).reverse().map(row => JSON.parse(row.payload));
  }
  count() { return this.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n; }
  clear() {
    // Keep deduplication receipts so a replay cannot resurrect cleared messages.
    this.db.exec('DELETE FROM messages; DELETE FROM codex_jobs;');
  }
  putQuote(scope, serverId, { text = '', media = [] } = {}, now = Date.now()) {
    const cleanScope = String(scope || '').trim();
    const cleanId = String(serverId || '').trim();
    if (!cleanScope || !cleanId) return;
    const key = `${cleanScope}:${cleanId}`;
    if (key.length > QUOTE_MAX_ID_LEN) return;
    const cleanText = String(text || '').trim();
    const cleanMedia = Array.isArray(media) ? media.slice(0, 20).map(md => ({
      kind: String(md?.kind || '').trim(),
      ...(sanitizeQuoteFileName(md?.name) ? { name: sanitizeQuoteFileName(md.name) } : {}),
      ...(Number.isSafeInteger(md?.size) && md.size > 0 ? { size: md.size } : {}),
    })).filter(md => md.kind) : [];
    if (!cleanText && !cleanMedia.length) return;
    const mediaJson = JSON.stringify(cleanMedia);
    if (Buffer.byteLength(key) + Buffer.byteLength(cleanText) + Buffer.byteLength(mediaJson) > QUOTE_MAX_BYTES) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR REPLACE INTO quote_index (id, text, media, stored_at) VALUES (?, ?, ?, ?)')
        .run(key, cleanText, mediaJson, Math.floor(now));
      this.#pruneQuotesLocked(Math.floor(now));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  lookupQuote(scope, serverId, now = Date.now()) {
    const cleanScope = String(scope || '').trim();
    const cleanId = String(serverId || '').trim();
    if (!cleanScope || !cleanId) return '';
    const key = `${cleanScope}:${cleanId}`;
    this.pruneQuotes(now);
    const row = this.db.prepare('SELECT text, media FROM quote_index WHERE id=?').get(key);
    if (!row) return '';
    let media = [];
    try { media = JSON.parse(row.media); } catch { media = []; }
    return formatQuoteEntry({ text: row.text, media });
  }
  pruneQuotes(now = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.#pruneQuotesLocked(Math.floor(now));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  #pruneQuotesLocked(now) {
    const rows = this.db.prepare('SELECT id, text, media, stored_at FROM quote_index ORDER BY stored_at ASC, id ASC').all();
    const kept = [];
    let totalBytes = 0;
    for (const row of rows) {
      const storedAt = row.stored_at > now ? now : row.stored_at;
      const age = now - storedAt;
      let text = row.text || '';
      let media = [];
      try { media = JSON.parse(row.media); } catch { media = []; }
      let changed = storedAt !== row.stored_at;
      if (text && age >= QUOTE_TEXT_TTL_MS) { text = ''; changed = true; }
      if (media.length && age >= QUOTE_MEDIA_TTL_MS) { media = []; changed = true; }
      if (!text && !media.length) {
        this.db.prepare('DELETE FROM quote_index WHERE id=?').run(row.id);
        continue;
      }
      const mediaJson = JSON.stringify(media);
      if (changed) {
        this.db.prepare('UPDATE quote_index SET text=?, media=?, stored_at=? WHERE id=?')
          .run(text, mediaJson, storedAt, row.id);
      }
      const bytes = Buffer.byteLength(row.id) + Buffer.byteLength(text) + Buffer.byteLength(mediaJson);
      totalBytes += bytes;
      kept.push({ id: row.id, bytes });
    }
    let idx = 0;
    while ((kept.length - idx) > QUOTE_MAX_ENTRIES || totalBytes > QUOTE_MAX_BYTES) {
      if (idx >= kept.length) break;
      const victim = kept[idx++];
      this.db.prepare('DELETE FROM quote_index WHERE id=?').run(victim.id);
      totalBytes -= victim.bytes;
    }
  }
  clearQuotes() {
    this.db.exec('DELETE FROM quote_index;');
  }
  close() { this.db.close(); }
}
