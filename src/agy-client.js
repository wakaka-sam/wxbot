import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { detectRepetitionLoop, trimBrokenUrlTail } from './platform/wechat-split.js';

const ACTIVITY_LABELS = {
  execute: '正在执行命令…',
  edit: '正在修改工作文件…',
  read: '正在读取文件…',
  search: '正在搜索资料…',
  fetch: '正在查询网页…',
  think: '正在思考…',
  other: '正在调用工具…',
};

const UPSTREAM_WARNING_RE = /^⚠\s*(?:([A-Z][A-Z0-9_]*)\s*)?\((?:code|status|http)\s+(404|5\d\d)\)\s*(?::\s*(.+))?$/is;
const UPSTREAM_WARNING_PREFIX_RE = /^⚠(?:\s*(?:[A-Z][A-Z0-9_]*(?:\s*\([^)]*\)?)?|\([^)]*\)?))?(?:\s*:\s*.*)?\s*$/is;
const UPSTREAM_WARNING_MAX_LEN = 500;

export function parseUpstreamWarning(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed || trimmed.length > UPSTREAM_WARNING_MAX_LEN) return null;
  const match = UPSTREAM_WARNING_RE.exec(trimmed);
  if (!match) return null;
  return {
    status: (match[1] || '').toUpperCase(),
    code: Number(match[2]),
    detail: (match[3] || '').trim(),
  };
}

function couldBeUpstreamWarning(text) {
  const trimmedStart = String(text || '').trimStart();
  if (!trimmedStart) return true;
  if (trimmedStart.length > UPSTREAM_WARNING_MAX_LEN || trimmedStart.includes('\n\n')) return false;
  if (!trimmedStart.startsWith('⚠')) return false;
  return UPSTREAM_WARNING_PREFIX_RE.test(trimmedStart);
}

function mergeUsage(prev, next) {
  if (!prev) return next;
  if (!next) return prev;
  const merged = { ...prev, ...next };
  for (const key of Object.keys(next)) {
    if (typeof prev[key] === 'number' && typeof next[key] === 'number') {
      merged[key] = prev[key] + next[key];
    }
  }
  return merged;
}

function buildRetryPrompt(originalPrompt, hadTools, code) {
  if (!hadTools) return originalPrompt;
  return [{
    type: 'text',
    text: `上一步模型服务返回临时错误（HTTP ${code}）导致中断。请直接基于当前会话中已完成的步骤和工具输出继续完成本轮回复；不要重复执行已经成功的写操作或发送操作。`,
  }];
}

function formatUpstreamError(warning, retried) {
  const suffix = retried ? '，自动重试后仍未恢复，请稍后再试。' : '，请稍后再试。';
  return `模型服务临时异常（HTTP ${warning.code}）${suffix}`;
}

function toolFailed(update) {
  if (update.status === 'failed' || update.status === 'error') return true;
  const raw = update.rawOutput;
  if (!raw) return false;
  if (raw.isError || raw.error) return true;
  if (typeof raw.exitCode === 'number' && raw.exitCode !== 0) return true;
  const output = typeof raw === 'string' ? raw : typeof raw.output === 'string' ? raw.output : '';
  if (output && /Command exited with code [1-9]\d*\./.test(output)) return true;
  return false;
}

export class AgyClient {
  constructor({ command = 'agy', args = [], cwd, env, requestTimeout = 30000, turnTimeout = 20 * 60 * 1000, stallTimeout = 0, maxToolFailures = 0, upstreamMaxRetries = 1, upstreamRetryDelayMs = 1500, repetitionGuard = true } = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.active = null;
    this.dead = false;
    this.requestTimeout = requestTimeout;
    this.turnTimeout = turnTimeout;
    this.stallTimeout = stallTimeout;
    this.maxToolFailures = maxToolFailures;
    this.upstreamMaxRetries = upstreamMaxRetries;
    this.upstreamRetryDelayMs = upstreamRetryDelayMs;
    this.repetitionGuard = repetitionGuard;
    const finalArgs = args.length ? args : ['acp', '--stdio', '--dangerously-skip-permissions', '--disable-telemetry'];
    this.child = spawn(command, finalArgs, {
      cwd,
      env: env || process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines.on('line', line => {
      if (!line.trim()) return;
      try { this.handle(JSON.parse(line)); } catch {}
    });
    // Drain stderr without forwarding credentials or unrelated local configuration to the webpage.
    this.child.stderr.on('data', () => {});
    this.child.stdin.on('error', error => this.fail(new Error(`Agy 通信失败：${error.code || '管道已关闭'}`)));
    this.child.on('error', error => this.fail(new Error(error.code === 'ENOENT'
      ? '未找到 Agy CLI，请安装并配置 PLATFORM_AGY_BIN' : `Agy 启动失败：${error.code || error.message}`)));
    this.exited = new Promise(resolve => this.child.once('close', resolve));
    this.child.once('exit', (code, signal) => this.fail(new Error(`Agy 进程已退出（${signal || code}）`)));
  }

  write(payload) {
    if (this.dead) throw new Error('Agy 进程未连接');
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method, params, { timeout = this.requestTimeout } = {}) {
    if (this.dead) return Promise.reject(new Error('Agy 进程未连接'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeout > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Agy ${method} 响应超时`));
      }, timeout) : null;
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ jsonrpc: '2.0', id, method, params }); }
      catch (error) { if (timer) clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  notify(method, params) {
    if (this.dead) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  async initialize() {
    return await this.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  }

  async applyModel(sessionId, model, modelsInfo) {
    if (!model) return modelsInfo?.currentModelId || null;
    const available = modelsInfo?.availableModels || [];
    const needle = String(model).trim().toLowerCase();
    const matched = available.find(m => m.modelId?.toLowerCase() === needle || m.name?.toLowerCase() === needle);
    const targetId = matched?.modelId || model;
    if (modelsInfo?.currentModelId === targetId) return targetId;
    await this.request('session/set_model', { sessionId, modelId: targetId });
    if (modelsInfo) modelsInfo.currentModelId = targetId;
    return targetId;
  }

  async newSession({ cwd, systemPrompt, model }) {
    const params = {
      cwd,
      mcpServers: [],
      ...(systemPrompt ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
    };
    const result = await this.request('session/new', params);
    const sessionId = result?.sessionId;
    if (!sessionId) throw new Error('Agy 未返回会话 ID');
    const appliedModel = await this.applyModel(sessionId, model, result.models);
    return { sessionId, models: result.models, appliedModel };
  }

  async resumeSession({ sessionId, cwd, systemPrompt, model }) {
    const params = {
      sessionId,
      cwd,
      mcpServers: [],
      ...(systemPrompt ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
    };
    const result = await this.request('session/resume', params);
    const resolvedId = result?.sessionId || sessionId;
    const appliedModel = await this.applyModel(resolvedId, model, result.models);
    return { sessionId: resolvedId, models: result.models, appliedModel };
  }

  flushCurrentItem(active, phase) {
    const item = active.currentItem;
    if (!item || item.completed) return;
    item.completed = true;
    if (phase) item.phase = phase;
    active.currentItem = null;
    if (!item.text) return;
    if (item.buffered) {
      item.buffered = false;
      if (parseUpstreamWarning(item.text)) {
        item.suppressedWarning = true;
        return;
      }
    }
    active.onEvent?.({ type: 'message', itemId: item.id, text: item.text, phase: item.phase });
  }

  handle(message) {
    if (message.id != null && message.method) {
      if (message.method === 'session/request_permission') {
        this.write({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } });
      } else {
        this.write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'This bridge does not support this interactive request' } });
      }
      this.active?.onProgress?.({ activity: 'Agy 请求了额外交互；权限申请未自动放行。' });
      return;
    }
    if (message.id != null) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      if (pending.timer) clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message || 'Agy 请求失败'));
      else pending.resolve(message.result || {});
      return;
    }
    if (message.method !== 'session/update') return;
    const active = this.active, p = message.params || {};
    if (!active || (p.sessionId && p.sessionId !== active.sessionId)) return;
    active.lastActivity = Date.now();
    const u = p.update || {}, kind = u.sessionUpdate;
    if (kind === 'agent_thought_chunk') return;
    if (kind === 'agent_message_chunk') {
      const delta = u.content?.type === 'text' ? (u.content.text || '') : '';
      if (!delta) return;
      if (!active.currentItem) {
        const item = {
          id: `msg-${active.turnId}-${++active.itemSeq}`,
          text: '',
          phase: undefined,
          completed: false,
          buffered: couldBeUpstreamWarning(delta),
          lastLoopCheck: 0,
        };
        active.currentItem = item;
        active.items.push(item);
      }
      const item = active.currentItem;
      item.text += delta;
      if (this.repetitionGuard && item.text.length >= 1200 && (item.text.length - item.lastLoopCheck) >= 256) {
        item.lastLoopCheck = item.text.length;
        const loop = detectRepetitionLoop(item.text);
        if (loop) {
          const prefix = trimBrokenUrlTail(item.text.slice(0, loop.start)).trimEnd();
          item.text = prefix ? `${prefix}…` : '';
          item.buffered = false;
          item.completed = true;
          active.currentItem = null;
          active.onEvent?.({ type: 'message', itemId: item.id, text: item.text, phase: item.phase });
          this.abortTurn(Object.assign(
            new Error('模型输出出现异常重复循环，已自动中止；请重试或切换模型'),
            { code: 'repetition_loop', period: loop.period, repeats: loop.repeats }
          ));
          return;
        }
      }
      if (item.buffered) {
        if (couldBeUpstreamWarning(item.text)) return;
        item.buffered = false;
        active.onEvent?.({ type: 'delta', itemId: item.id, delta: item.text, phase: item.phase });
        active.onProgress?.({ draft: item.text.slice(-20000), activity: 'Agy 正在回复…', turnId: active.turnId });
        return;
      }
      active.onEvent?.({ type: 'delta', itemId: item.id, delta, phase: item.phase });
      active.onProgress?.({ draft: item.text.slice(-20000), activity: 'Agy 正在回复…', turnId: active.turnId });
      return;
    }
    if (kind === 'tool_call') {
      active.toolCallsCount++;
      if (u.toolCallId) active.inFlightTools.add(u.toolCallId);
      this.flushCurrentItem(active, 'commentary');
      const activity = ACTIVITY_LABELS[u.kind] || ACTIVITY_LABELS.other;
      active.onEvent?.({ type: 'activity', activityType: u.kind || u.name || 'tool', itemId: u.toolCallId, text: activity });
      active.onProgress?.({ activity });
      return;
    }
    if (kind === 'tool_call_update') {
      if (!['completed', 'failed', 'error'].includes(u.status)) return;
      const key = u.toolCallId || `tool-${active.settledTools.size + 1}`;
      if (u.toolCallId) active.inFlightTools.delete(u.toolCallId);
      if (active.settledTools.has(key)) return;
      active.settledTools.add(key);
      const failed = toolFailed(u);
      active.toolFailures = failed ? active.toolFailures + 1 : 0;
      if (this.maxToolFailures && active.toolFailures >= this.maxToolFailures) {
        this.abortTurn(new Error(`连续 ${this.maxToolFailures} 次工具执行失败，已停止反复尝试；请检查工具或调整请求后重试`));
      }
    }
  }

  async run({ sessionId, prompt, onProgress, onEvent }) {
    if (this.active) throw new Error('当前 Agy 轮次尚未结束');
    let timer, watchdog;
    const turnId = randomUUID();
    const maxRetries = this.upstreamMaxRetries ?? 1;
    const retryDelayMs = this.upstreamRetryDelayMs ?? 1500;
    let resolveDone, rejectDone;
    const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    done.catch(() => {});
    const active = {
      sessionId,
      turnId,
      itemSeq: 0,
      items: [],
      currentItem: null,
      settledTools: new Set(),
      inFlightTools: new Set(),
      toolCallsCount: 0,
      onProgress,
      onEvent,
      lastActivity: Date.now(),
      toolFailures: 0,
      retryTimer: null,
      interrupted: false,
      settled: false,
      resolve: value => { if (active.settled) return; active.settled = true; if (active.retryTimer) { clearTimeout(active.retryTimer); active.retryTimer = null; } resolveDone(value); },
      reject: error => { if (active.settled) return; active.settled = true; if (active.retryTimer) { clearTimeout(active.retryTimer); active.retryTimer = null; } rejectDone(error); },
    };
    this.active = active;
    timer = setTimeout(() => this.abortTurn(new Error('本轮达到执行时限，已停止；请检查执行结果后重试，避免重复操作')), this.turnTimeout);
    if (this.stallTimeout) {
      watchdog = setInterval(() => {
        if (this.active !== active) return;
        const limit = active.inFlightTools.size > 0
          ? Math.min(this.turnTimeout || this.stallTimeout * 2, this.stallTimeout * 2)
          : this.stallTimeout;
        if (Date.now() - active.lastActivity > limit) {
          this.abortTurn(new Error('执行器长时间没有响应，已停止本轮；请稍后重试'));
        }
      }, Math.min(1000, this.stallTimeout));
    }
    let totalUsage = null;
    const runAttempt = (attemptPrompt, attempt) => {
      if (active.settled) return;
      if (active.interrupted) {
        active.reject(Object.assign(new Error('Agy 本轮已停止'), { code: 'interrupted', usage: totalUsage || undefined }));
        return;
      }
      const attemptStartIdx = active.items.length;
      const attemptToolsBefore = active.toolCallsCount + active.settledTools.size;
      const rpc = this.request('session/prompt', { sessionId, prompt: attemptPrompt }, { timeout: 0 });
      rpc.then(result => {
        if (active.settled) return;
        totalUsage = mergeUsage(totalUsage, result?.usage);
        if (result?.stopReason === 'cancelled') {
          this.flushCurrentItem(active, 'final_answer');
          active.reject(Object.assign(new Error('Agy 本轮已停止'), { code: 'interrupted', usage: totalUsage || undefined }));
          return;
        }
        const warning = active.currentItem && parseUpstreamWarning(active.currentItem.text);
        if (warning) {
          const warnItem = active.currentItem;
          active.currentItem = null;
          warnItem.completed = true;
          warnItem.suppressedWarning = true;
          const idx = active.items.indexOf(warnItem);
          if (idx >= 0) active.items.splice(idx, 1);
          const attemptHadTools = (active.toolCallsCount + active.settledTools.size) > attemptToolsBefore;
          if (attempt < maxRetries && !active.interrupted && !this.dead) {
            active.lastActivity = Date.now();
            active.onProgress?.({ activity: `模型服务临时异常（HTTP ${warning.code}），正在自动重试…`, turnId });
            const nextPrompt = buildRetryPrompt(prompt, attemptHadTools || attempt > 0, warning.code);
            if (retryDelayMs > 0) {
              active.retryTimer = setTimeout(() => {
                active.retryTimer = null;
                if (active.settled) return;
                active.lastActivity = Date.now();
                runAttempt(nextPrompt, attempt + 1);
              }, retryDelayMs);
            } else {
              runAttempt(nextPrompt, attempt + 1);
            }
            return;
          }
          active.reject(Object.assign(
            new Error(formatUpstreamError(warning, attempt > 0)),
            { code: 'upstream_error', httpStatus: warning.code, upstreamStatus: warning.status, usage: totalUsage || undefined }
          ));
          return;
        }
        this.flushCurrentItem(active, 'final_answer');
        const attemptItems = active.items.slice(attemptStartIdx).filter(i => !i.suppressedWarning);
        const finals = attemptItems.filter(i => i.phase === 'final_answer' && i.text);
        const allFinals = active.items.filter(i => !i.suppressedWarning && i.phase === 'final_answer' && i.text);
        const text = (finals.length ? finals.map(i => i.text).join('\n\n')
          : allFinals.length ? allFinals.map(i => i.text).join('\n\n')
          : active.items.filter(i => !i.suppressedWarning).at(-1)?.text || '').trim();
        active.resolve({ text, turnId, usage: totalUsage || undefined });
      }, error => active.reject(error));
    };
    try {
      onEvent?.({ type: 'started', turnId });
      onProgress?.({ turnId, activity: 'Agy 正在处理…' });
      runAttempt(prompt, 0);
      return await done;
    } finally {
      clearTimeout(timer);
      clearInterval(watchdog);
      if (active.retryTimer) { clearTimeout(active.retryTimer); active.retryTimer = null; }
      if (this.active === active) this.active = null;
    }
  }

  abortTurn(error) {
    const active = this.active;
    if (!active) return;
    active.interrupted = true;
    void this.interrupt().catch(() => {});
    active.reject(error);
  }

  async interrupt() {
    if (this.active) {
      this.active.interrupted = true;
      if (this.active.retryTimer) {
        clearTimeout(this.active.retryTimer);
        this.active.retryTimer = null;
        this.active.reject(Object.assign(new Error('Agy 本轮已停止'), { code: 'interrupted' }));
        return;
      }
      if (!this.dead) {
        this.notify('session/cancel', { sessionId: this.active.sessionId });
      }
    }
  }

  fail(error) {
    this.dead = true;
    for (const p of this.pending.values()) { if (p.timer) clearTimeout(p.timer); p.reject(error); }
    this.pending.clear();
    this.active?.reject(error);
  }

  async close() {
    if (this.active && !this.dead) {
      try { this.notify('session/cancel', { sessionId: this.active.sessionId }); } catch {}
    }
    this.fail(new Error('Agy 执行已停止'));
    this.child.kill('SIGTERM');
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 3000);
    try { await this.exited; } finally { clearTimeout(timer); this.lines.close(); }
  }
}
