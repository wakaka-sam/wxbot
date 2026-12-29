import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { RUNTIME_LIMITS } from '../../src/platform/runtime-limits.js';
import { AgyClient } from '../../src/agy-client.js';
import { fixture, register, create, until } from './helpers.js';

const MOCK_MODELS = [
  { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
  { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
];

test('Feature 1: stallTimeout is 5 minutes and AgyClient gives in-flight tool calls extended grace window', async () => {
  assert.equal(RUNTIME_LIMITS.stallTimeout, 5 * 60 * 1000);
  assert.equal(RUNTIME_LIMITS.turnTimeout, 20 * 60 * 1000);

  // Idle stall without in-flight tool aborts near 1x stallTimeout
  const idleClient = Object.create(AgyClient.prototype);
  let idleInterrupted = false;
  Object.assign(idleClient, {
    active: null,
    turnTimeout: 2000,
    stallTimeout: 40,
    maxToolFailures: 0,
    pending: new Map(),
    request: () => new Promise(() => {}),
    interrupt: async () => { idleInterrupted = true; },
  });
  const t0 = Date.now();
  await assert.rejects(idleClient.run({ sessionId: 's1', prompt: [] }), /没有响应/);
  assert.ok(idleInterrupted);
  assert.ok(Date.now() - t0 < 200, 'idle stall should abort promptly');

  // Active in-flight tool call survives past 1x stallTimeout and completes cleanly
  const toolClient = Object.create(AgyClient.prototype);
  let resolvePrompt;
  Object.assign(toolClient, {
    active: null,
    turnTimeout: 2000,
    stallTimeout: 60,
    maxToolFailures: 0,
    pending: new Map(),
    request: () => new Promise(res => { resolvePrompt = res; }),
    interrupt: async () => {},
  });
  const runPromise = toolClient.run({ sessionId: 's2', prompt: [] });
  // Simulate tool_call starting immediately
  toolClient.handle({
    method: 'session/update',
    params: { sessionId: 's2', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', kind: 'execute' } },
  });
  // Wait 90ms (> 1x stallTimeout=60ms, < 2x stallTimeout=120ms), then complete tool & prompt
  await new Promise(r => setTimeout(r, 90));
  toolClient.handle({
    method: 'session/update',
    params: { sessionId: 's2', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' } },
  });
  toolClient.handle({
    method: 'session/update',
    params: { sessionId: 's2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } },
  });
  resolvePrompt({ stopReason: 'end_turn' });
  const res = await runPromise;
  assert.equal(res.text, 'done');
});

test('Feature 2: /new command, POST /new-session, and GET/POST model endpoints work with user isolation', async () => {
  const f = await fixture();
  f.app.engine.listModels = async () => MOCK_MODELS;
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    f.app.store.set(`billing:exempt:${f.app.store.assistant(aid).user_id}`, true);
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });

    // Registered user can access GET /models and POST /model by default; guest cannot
    const guest = f.client();
    assert.equal((await guest.request('/api/guest', {})).status, 200);
    const gid = (await guest.request('/api/assistants')).data.assistants[0].id;
    assert.equal((await guest.request(`/api/assistants/${gid}/models`)).status, 403);
    assert.equal((await guest.request(`/api/assistants/${gid}/model`, { model: 'claude-opus-5-5-high' })).status, 403);

    // GET /models returns list with pricing metadata for registered user
    const listRes = await alice.request(`/api/assistants/${aid}/models`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.models.length, 3);
    assert.ok(listRes.data.models[0].rateLabel);

    // Admin readOnly cannot access GET /models or POST /model or POST /new-session
    assert.equal((await admin.request(`/api/assistants/${aid}/models`)).status, 403);
    assert.equal((await admin.request(`/api/assistants/${aid}/model`, { model: 'claude-opus-5-5-high' })).status, 404);
    assert.equal((await admin.request(`/api/assistants/${aid}/new-session`, {})).status, 404);

    // POST /model switches & persists model
    const swRes = await alice.request(`/api/assistants/${aid}/model`, { model: 'claude-opus-5-5-high' });
    assert.equal(swRes.status, 200);
    assert.equal(swRes.data.model, 'claude-opus-5-5-high');
    assert.equal(swRes.data.assistant.model, 'claude-opus-5-5-high');
    assert.equal(f.app.engine.runtimes.get(aid).harness.model, 'claude-opus-5-5-high');

    // Simulate existing thread_id, then reset via POST /new-session
    f.app.store.thread(aid, 'thread-old-1');
    assert.equal(f.app.store.assistant(aid).thread_id, 'thread-old-1');
    const resetRes = await alice.request(`/api/assistants/${aid}/new-session`, {});
    assert.equal(resetRes.status, 200);
    assert.equal(f.app.store.assistant(aid).thread_id, null);
    assert.match(resetRes.data.message.text, /已开启新对话/);

    // Also test /new command
    f.app.store.thread(aid, 'thread-old-2');
    const cmdRes = await alice.request(`/api/assistants/${aid}/messages`, { text: '/new', requestId: randomUUID() });
    assert.equal(cmdRes.status, 202);
    assert.equal(f.app.store.assistant(aid).thread_id, null);
    assert.match(cmdRes.data.reply.text, /已开启新对话/);
  } finally {
    await f.close();
  }
});

test('Feature 3 & 5: markdown.js served, /account works, and WeChat guest nudge fires once at 5th message', async () => {
  const f = await fixture();
  f.app.engine.publicUrl = 'https://wxbot.example.test';
  try {
    const mdRes = await fetch(`${f.base}/markdown.js`);
    assert.equal(mdRes.status, 200);
    assert.match(mdRes.headers.get('content-type') || '', /text\/javascript/);

    // Create a guest session
    const guestClient = f.client();
    const gRes = await guestClient.request('/api/guest', {});
    assert.equal(gRes.status, 200);
    const list = await guestClient.request('/api/assistants');
    const gid = list.data.assistants[0].id;

    // /account shows guest status and direct /register URL
    const accRes = await guestClient.request(`/api/assistants/${gid}/messages`, { text: '/account', requestId: randomUUID() });
    assert.equal(accRes.status, 202);
    assert.match(accRes.data.reply.text, /游客（尚未绑定）/);
    assert.match(accRes.data.reply.text, /https:\/\/wxbot\.example\.test\/register/);

    // Pair guest WeChat and send 4 messages -> NO nudge yet
    const r = f.app.engine.runtimes.get(gid);
    await r.channel.pair({ id: 'guest-nudge-bot', userId: 'guest-nudge-owner' });
    for (let i = 1; i <= 4; i++) {
      r.channel.input(`第${i}条消息`, `gn-${i}`);
      await until(() => f.fake.sent.filter(s => s.text.includes(`回答：第${i}条消息`)).length === 1);
    }
    assert.equal(f.fake.sent.filter(s => s.text.includes('温馨提示')).length, 0);

    // 5th WeChat message -> gentle guest binding nudge sent ONCE!
    r.channel.input('第5条消息', 'gn-5');
    await until(() => f.fake.sent.filter(s => s.text.includes('温馨提示')).length === 1);
    const nudge = f.fake.sent.find(s => s.text.includes('温馨提示'));
    assert.match(nudge.text, /https:\/\/wxbot\.example\.test\/register/);

    // 6th WeChat message -> does NOT repeat nudge!
    r.channel.input('第6条消息', 'gn-6');
    await until(() => f.fake.sent.filter(s => s.text.includes('回答：第6条消息')).length === 1);
    await new Promise(res => setTimeout(res, 100));
    assert.equal(f.fake.sent.filter(s => s.text.includes('温馨提示')).length, 1);

    // Formal user /account shows bound username
    const alice = await register(f, 'alice2');
    const aid = await create(alice, '正式助手');
    const aliceAcc = await alice.request(`/api/assistants/${aid}/messages`, { text: '/account', requestId: randomUUID() });
    assert.match(aliceAcc.data.reply.text, /当前账号：alice2/);
    assert.match(aliceAcc.data.reply.text, /正式账号/);
  } finally {
    await f.close();
  }
});
