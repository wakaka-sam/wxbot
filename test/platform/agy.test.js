import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, stat, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { syncAgyAuth, syncAgyAuthDir, resolveAgyAuthFile, deriveAgyHomeFromAuth } from '../../src/platform/adapters/agy-auth.js';
import { AgyClient, parseUpstreamWarning } from '../../src/agy-client.js';
import { AgyHarness } from '../../src/platform/adapters/agy.js';
import { PlatformStore } from '../../src/platform/store.js';
import { Engine } from '../../src/platform/engine.js';
import { mocks, until } from './helpers.js';

const agyAuth = (expiry, { email = 'user@example.com', refresh = 'r-tok' } = {}) => JSON.stringify({
  token: { access_token: `tok-${expiry}`, token_type: 'Bearer', ...(refresh ? { refresh_token: refresh } : {}), expiry, expires_in: 3600 },
  auth_method: 'oauth-personal',
  id_token_email: email,
});

const fakeAcpScript = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let activePrompt = null;
const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", line => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  }
  if (m.method === "session/new") {
    return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "agy-sess-1", models: { currentModelId: "gemini-4-neon-high", availableModels: [{ modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" }] } } });
  }
  if (m.method === "session/resume") {
    if (m.params.sessionId === "bad-id") {
      return send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "not found" } });
    }
    return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: m.params.sessionId, models: { currentModelId: "gemini-4-neon-medium", availableModels: [] } } });
  }
  if (m.method === "session/set_model") {
    return send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
  if (m.method === "session/cancel") {
    if (activePrompt) {
      const id = activePrompt;
      activePrompt = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (m.method === "session/prompt") {
    const sid = m.params.sessionId;
    const text = m.params.prompt[0]?.text || "";
    if (text.includes("FAIL_TOOLS")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t1", kind: "execute" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { output: "Command exited with code 1." } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t2", kind: "execute" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "t2", status: "failed" } } });
      return;
    }
    if (text.includes("HANG")) {
      activePrompt = m.id;
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "SECRET_THOUGHT" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "先查一下…" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "c1", kind: "execute" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput: { output: "Command exited with code 0." } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "完成！" } } } });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  }
});
`;

test('syncAgyAuth 同步同账号更新凭据，拒绝不同账号替换，无 refresh_token 且过期时报错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-agy-auth-'));
  try {
    const root = join(dir, 'canonical'), target = join(dir, 'assistant'), source = join(dir, 'source');
    await writeFile(root, agyAuth('2026-11-25T10:00:00Z'));
    await writeFile(target, agyAuth('2026-11-25T10:00:00Z'));
    await writeFile(source, agyAuth('2026-11-25T12:00:00Z'));
    await syncAgyAuth(root, target, { sourceFile: source, now: Date.parse('2026-11-25T11:00:00Z') });
    assert.equal(await readFile(target, 'utf8'), agyAuth('2026-11-25T12:00:00Z'));
    assert.equal(await readFile(root, 'utf8'), agyAuth('2026-11-25T12:00:00Z'));
    assert.equal((await stat(target)).mode & 0o777, 0o600);

    // Different email must not override
    await writeFile(source, agyAuth('2026-11-25T20:00:00Z', { email: 'other@example.com' }));
    await syncAgyAuth(root, target, { sourceFile: source, now: Date.parse('2026-11-25T11:00:00Z') });
    assert.equal(await readFile(target, 'utf8'), agyAuth('2026-11-25T12:00:00Z'));

    // Expired without refresh_token fails cleanly without leaking secret
    await writeFile(root, agyAuth('2026-11-25T09:00:00Z', { refresh: '' }));
    await writeFile(target, agyAuth('2026-11-25T09:00:00Z', { refresh: '' }));
    await assert.rejects(
      syncAgyAuth(root, target, { now: Date.parse('2026-11-25T11:00:00Z') }),
      e => e.message.includes('已过期') && !e.message.includes('tok-')
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('syncAgyAuthDir 自动兼容 unified 新文件名、清理旧凭据并同步 credential-user-scope', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-agy-unified-'));
  try {
    const hostHome = join(dir, 'host');
    const hostAgy = join(hostHome, '.gemini', 'antigravity-cli');
    const hostCfg = join(hostHome, '.config', 'antigravity');
    const asstHome = join(dir, 'asst');
    const asstAgy = join(asstHome, '.gemini', 'antigravity-cli');
    await mkdir(hostAgy, { recursive: true });
    await mkdir(hostCfg, { recursive: true });
    await mkdir(asstAgy, { recursive: true });

    const unifiedToken = agyAuth('2026-12-30T10:00:00Z', { email: 'new@example.com' });
    const oldToken = agyAuth('2026-12-29T10:00:00Z', { email: 'old@example.com' });
    await writeFile(join(hostAgy, 'antigravity-oauth-token-unified'), unifiedToken);
    await writeFile(join(hostAgy, 'antigravity-oauth-token-unified-session'), '');
    await writeFile(join(hostCfg, 'credential-user-scope'), 'u1234567890abcdef');
    await writeFile(join(asstAgy, 'antigravity-oauth-token'), oldToken);

    // Configured with legacy path still auto-resolves to unified sibling
    const legacyCfgPath = join(hostAgy, 'antigravity-oauth-token');
    assert.equal(resolveAgyAuthFile(legacyCfgPath).filename, 'antigravity-oauth-token-unified');
    assert.equal(deriveAgyHomeFromAuth(join(hostAgy, 'antigravity-oauth-token-unified')), hostHome);

    await syncAgyAuthDir(legacyCfgPath, asstAgy, { now: Date.parse('2026-12-29T12:00:00Z') });
    assert.equal(existsSync(join(asstAgy, 'antigravity-oauth-token')), false);
    assert.equal(await readFile(join(asstAgy, 'antigravity-oauth-token-unified'), 'utf8'), unifiedToken);
    assert.equal(existsSync(join(asstAgy, 'antigravity-oauth-token-unified-session')), true);
    assert.equal(await readFile(join(asstHome, '.config', 'antigravity', 'credential-user-scope'), 'utf8'), 'u1234567890abcdef');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('AgyClient 流式分段、隐藏思考、工具失败熔断与中断取消', async () => {
  const client = new AgyClient({
    command: process.execPath,
    args: ['-e', fakeAcpScript],
    maxToolFailures: 2,
    stallTimeout: 5000,
  });
  try {
    await client.initialize();
    const s = await client.newSession({ cwd: '/workspace', systemPrompt: 'test', model: 'gemini-4-neon-medium' });
    assert.equal(s.sessionId, 'agy-sess-1');

    const events = [];
    const res = await client.run({
      sessionId: s.sessionId,
      prompt: [{ type: 'text', text: 'hi' }],
      onEvent: e => events.push(e),
    });
    assert.equal(res.text, '完成！');
    assert(!JSON.stringify(events).includes('SECRET_THOUGHT'));
    const messages = events.filter(e => e.type === 'message');
    assert.equal(messages.length, 2);
    assert.equal(messages[0].phase, 'commentary');
    assert.equal(messages[0].text, '先查一下…');
    assert.equal(messages[1].phase, 'final_answer');
    assert.equal(messages[1].text, '完成！');

    // Consecutive tool failure circuit breaker
    await assert.rejects(
      client.run({ sessionId: s.sessionId, prompt: [{ type: 'text', text: 'FAIL_TOOLS' }] }),
      /连续 2 次工具执行失败/
    );

    // Interrupt via session/cancel
    const hanging = client.run({ sessionId: s.sessionId, prompt: [{ type: 'text', text: 'HANG' }] });
    await delay(50);
    await client.interrupt();
    await assert.rejects(hanging, e => e.code === 'interrupted');
  } finally {
    await client.close();
  }
});

test('AgyHarness 空闲超时自动 close()，且正确编码图片输入', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-agy-harness-'));
  try {
    let closed = 0, receivedPrompt = null;
    const h = new AgyHarness({ dir, idleTimeoutMs: 60, goMemLimit: '192MiB' });
    h.cwd = '/workspace';
    h.threadId = 'agy-s1';
    h.client = {
      dead: false,
      run: async ({ prompt }) => { receivedPrompt = prompt; return { text: 'ok' }; },
      close: async () => { closed++; },
    };
    const img = Buffer.from('89504e470d0a1a0a', 'hex');
    await h.run({ text: '看图', images: [{ id: randomUUID(), name: 'a.png', mime: 'image/png', bytes: img }], onEvent: () => {} });
    assert.equal(receivedPrompt.length, 2);
    assert.equal(receivedPrompt[1].type, 'image');
    assert.equal(receivedPrompt[1].mimeType, 'image/png');
    assert.equal(receivedPrompt[1].data, img.toString('base64'));
    assert.equal(closed, 0);
    await until(() => closed === 1, 1500);
    assert.equal(h.client, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Engine 从 codex 切到 agy 时忽略旧 thread_id、注入近期对话历史并更新 harness 字段', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-agy-migrate-'));
  const m = mocks();
  const store = new PlatformStore(dir);
  const seenPrepares = [], seenPrompts = [];
  const engine = new Engine(store, dir, {
    channelFactory: m.options.channelFactory,
    harnessFactory: o => ({
      kind: 'agy',
      model: 'gemini-4-neon-high',
      async prepare({ threadId, onThread }) { seenPrepares.push(threadId); onThread('agy-new-session'); },
      async stageAttachment() { return { path: '/workspace/incoming/a' }; },
      async run({ text, onEvent }) {
        seenPrompts.push(text);
        onEvent({ type: 'started', turnId: 't1' });
        onEvent({ type: 'message', itemId: 'm1', text: '已衔接', phase: 'final_answer' });
        return { text: '已衔接' };
      },
      async interrupt() {},
      async close() {},
    }),
  });
  try {
    const user = store.addUser('alice', 'hash');
    const a = store.assistants(user.id)[0];
    // Simulate existing Codex assistant with thread_id and chat history
    store.thread(a.id, 'codex-old-thread-999');
    store.addMessage(a.id, { role: 'user', kind: 'chat', text: '帮我记住项目代号：蓝鲸', source: 'wechat' });
    store.addMessage(a.id, { role: 'assistant', kind: 'chat', text: '好的，已记住项目代号蓝鲸。', source: 'harness' });

    await engine.init();
    const ch = engine.runtimes.get(a.id).channel;
    await ch.pair({ id: 'wx1', userId: 'u1' });

    engine.submit(a.id, '刚才说的项目代号是什么？', 'web', 'k1');
    await until(() => seenPrompts.length === 1, 3000);
    await until(() => store.assistant(a.id).harness === 'agy', 3000);

    assert.equal(seenPrepares[0], null);
    assert.match(seenPrompts[0], /切换.*近期历史对话记录/);
    assert.match(seenPrompts[0], /蓝鲸/);
    assert.equal(store.assistant(a.id).thread_id, 'agy-new-session');

    // Second turn should resume agy-new-session without re-injecting migrated history
    engine.submit(a.id, '第二轮测试', 'web', 'k2');
    await until(() => seenPrompts.length === 2, 3000);
    assert.equal(seenPrepares[1], 'agy-new-session');
    assert(!seenPrompts[1].includes('近期历史对话记录'));
  } finally {
    await engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('AgyClient 捕获上游 ⚠ 404/5xx 告警：静默拦截、按是否跑过工具自动重试一次，失败转友好中文提示且不误伤正常 ⚠ 回复', async () => {
  assert.deepEqual(
    parseUpstreamWarning('\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n'),
    { status: 'NOT_FOUND', code: 404, detail: 'Requested entity was not found.' }
  );
  assert.equal(parseUpstreamWarning('⚠ UNAVAILABLE (code 503): Service unavailable')?.code, 503);
  assert.equal(parseUpstreamWarning('⚠ (HTTP 502): Bad Gateway')?.code, 502);
  assert.equal(parseUpstreamWarning('⚠ 注意：第 404 页有错别字'), null);
  assert.equal(parseUpstreamWarning('⚠ WARNING: 请先备份再操作'), null);

  const warningAcpScript = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");
const counts = {};
const seenPrompts = [];
rl.on("line", line => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-warn" } });
  if (m.method === "session/prompt") {
    const sid = m.params.sessionId;
    const text = m.params.prompt[0]?.text || "";
    seenPrompts.push(text);
    if (text.includes("RETRY_PLAIN_404")) {
      counts.plain = (counts.plain || 0) + 1;
      if (counts.plain === 1) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n⚠ NOT_FOUND (code 404): Requested entity was not found.\\n" } } } });
        return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      }
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "重试后成功返回" } } } });
      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
    if (text.includes("RETRY_AFTER_TOOL_404")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t1", kind: "execute" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { output: "ok" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n⚠ NOT_FOUND " } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "(code 404): Requested entity was not found.\\n" } } } });
      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
    if (text.includes("请直接基于当前会话中已完成的步骤和工具输出继续完成本轮回复")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "基于已有工具结果续写完成" } } } });
      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
    if (text.includes("ALWAYS_503")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ UNAVAILABLE (code 503): Service unavailable" } } } });
      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
    if (text.includes("NORMAL_WARN_PREFIX")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ WARNING: 请先备份数据" } } } });
      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
    if (text.includes("INTERRUPT_BACKOFF")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ INTERNAL (code 500): Internal error" } } } });
      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const client = new AgyClient({
    command: process.execPath,
    args: ['-e', warningAcpScript],
    upstreamMaxRetries: 1,
    upstreamRetryDelayMs: 20,
  });
  try {
    await client.initialize();
    const s = await client.newSession({ cwd: '/workspace' });

    // 1. Plain 404 before any tool call -> retries original prompt and succeeds cleanly without leaking raw warning
    const ev1 = [];
    const r1 = await client.run({ sessionId: s.sessionId, prompt: [{ type: 'text', text: 'RETRY_PLAIN_404' }], onEvent: e => ev1.push(e) });
    assert.equal(r1.text, '重试后成功返回');
    assert.ok(!JSON.stringify(ev1).includes('NOT_FOUND'));

    // 2. 404 after tool call -> sends safe continuation prompt (not re-running tool) and succeeds
    const ev2 = [];
    const r2 = await client.run({ sessionId: s.sessionId, prompt: [{ type: 'text', text: 'RETRY_AFTER_TOOL_404' }], onEvent: e => ev2.push(e) });
    assert.equal(r2.text, '基于已有工具结果续写完成');
    assert.ok(!JSON.stringify(ev2).includes('NOT_FOUND'));

    // 3. Persistent 503 after retry -> rejects with friendly Chinese error, zero raw English leaked
    const ev3 = [];
    await assert.rejects(
      client.run({ sessionId: s.sessionId, prompt: [{ type: 'text', text: 'ALWAYS_503' }], onEvent: e => ev3.push(e) }),
      err => err.code === 'upstream_error' && err.httpStatus === 503 && err.message.includes('模型服务临时异常（HTTP 503）') && err.message.includes('自动重试后仍未恢复')
    );
    assert.ok(!JSON.stringify(ev3).includes('UNAVAILABLE'));

    // 4. Normal reply starting with ⚠ is preserved intact
    const ev4 = [];
    const r4 = await client.run({ sessionId: s.sessionId, prompt: [{ type: 'text', text: 'NORMAL_WARN_PREFIX' }], onEvent: e => ev4.push(e) });
    assert.equal(r4.text, '⚠ WARNING: 请先备份数据');
    assert.ok(ev4.some(e => e.type === 'message' && e.text === '⚠ WARNING: 请先备份数据'));

    // 5. Interrupt during retry backoff cancels cleanly
    client.upstreamRetryDelayMs = 5000;
    const p5 = client.run({ sessionId: s.sessionId, prompt: [{ type: 'text', text: 'INTERRUPT_BACKOFF' }] });
    await delay(50);
    await client.interrupt();
    await assert.rejects(p5, err => err.code === 'interrupted');
  } finally {
    await client.close();
  }
});

test('AgyClient 流式检测到异常重复循环时立即熔断、清理乱码并取消子进程本轮输出', async () => {
  const loopAcpScript = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");
let cancelled = false;
rl.on("line", line => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-loop" } });
  if (m.method === "session/cancel") { cancelled = true; return; }
  if (m.method === "session/prompt") {
    const sid = m.params.sessionId;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "前半段正常分析。参考[条例](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ" } } } });
    const unit = "XOxTt1XnnF6wLTDTG9PYy4rW-qpJUhLbsZh";
    let n = 0;
    const timer = setInterval(() => {
      if (cancelled || n >= 200) { clearInterval(timer); return; }
      n++;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: unit.repeat(4) } } } });
    }, 5);
  }
});
`;
  const client = new AgyClient({
    command: process.execPath,
    args: ['-e', loopAcpScript],
  });
  try {
    await client.initialize();
    const s = await client.newSession({ cwd: '/workspace' });
    const events = [];
    await assert.rejects(
      client.run({ sessionId: s.sessionId, prompt: [{ type: 'text', text: 'LOOP' }], onEvent: e => events.push(e) }),
      err => err.code === 'repetition_loop' && err.message.includes('异常重复循环')
    );
    const finalMsg = events.filter(e => e.type === 'message').at(-1);
    assert.ok(finalMsg, 'should emit trimmed message event before aborting');
    assert.ok(finalMsg.text.includes('前半段正常分析'));
    assert.ok(finalMsg.text.includes('参考条例'));
    assert.ok(!finalMsg.text.includes('XOxTt1XnnF6wLTDTG9PYy4rW-qpJUhLbsZh'));
    assert.ok(!finalMsg.text.includes('grounding-api-redirect'));
  } finally {
    await client.close();
  }
});
