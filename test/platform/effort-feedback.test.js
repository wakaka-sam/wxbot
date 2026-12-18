import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, register, create, until } from './helpers.js';
import { resolveEffortChoice, defaultReasoningEffort } from '../../src/platform/models.js';

const post = (client, id, text) => client.request(`/api/assistants/${id}/messages`, { text });

test('思考强度 /effort（别名 /think）、HTTP 接口、默认值 high、跨重启持久化与游客引导', async () => {
  const prevEffort = process.env.PLATFORM_CODEX_REASONING_EFFORT;
  delete process.env.PLATFORM_CODEX_REASONING_EFFORT;
  assert.equal(defaultReasoningEffort(), 'high');
  assert.equal(resolveEffortChoice('low').effort, 'low');
  assert.equal(resolveEffortChoice('极高').effort, 'xhigh');
  assert.equal(resolveEffortChoice('中').effort, 'medium');
  assert.equal(resolveEffortChoice('default').isDefault, true);
  assert.throws(() => resolveEffortChoice('turbo'), /无效的思考强度/);

  const f = await fixture();
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const guest = f.client();
    assert.equal((await guest.request('/api/guest', {})).status, 200);
    const gid = (await guest.request('/api/assistants')).data.assistants[0].id;

    // Default effort is high
    const snap0 = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(snap0.effort, 'high');
    assert.equal(snap0.defaultEffort, 'high');

    // /effort with no args shows current & options
    const showRes = await post(alice, aid, '/effort');
    assert.equal(showRes.status, 202);
    assert.match(showRes.data.reply.text, /当前思考强度：high/);
    assert.match(showRes.data.reply.text, /xhigh/);

    // Switch via /think alias with Chinese value
    const swRes = await post(alice, aid, '/think 极高');
    assert.equal(swRes.status, 202);
    assert.match(swRes.data.reply.text, /已切换思考强度为：xhigh/);
    assert.equal((await alice.request(`/api/assistants/${aid}`)).data.assistant.effort, 'xhigh');
    assert.equal(f.app.engine.runtimes.get(aid).harness.reasoningEffort, 'xhigh');

    // /settings reflects effort
    assert.match((await post(alice, aid, '/settings')).data.reply.text, /思考强度：xhigh/);

    // Switch via HTTP API POST /effort
    const apiRes = await alice.request(`/api/assistants/${aid}/effort`, { effort: 'low' });
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.data.effort, 'low');
    assert.equal(apiRes.data.assistant.effort, 'low');

    // Persists across restart
    await f.restart();
    assert.equal((await alice.request(`/api/assistants/${aid}`)).data.assistant.effort, 'low');

    // Reset to default (high)
    const resetRes = await post(alice, aid, '/effort default');
    assert.match(resetRes.data.reply.text, /已恢复默认思考强度：high/);
    assert.equal((await alice.request(`/api/assistants/${aid}`)).data.assistant.effort, 'high');

    // Guest gets bind prompt on /effort and 403 on HTTP API
    assert.match((await post(guest, gid, '/effort low')).data.reply.text, /绑定正式账号/);
    assert.equal((await guest.request(`/api/assistants/${gid}/effort`, { effort: 'low' })).status, 403);
  } finally {
    if (prevEffort === undefined) delete process.env.PLATFORM_CODEX_REASONING_EFFORT;
    else process.env.PLATFORM_CODEX_REASONING_EFFORT = prevEffort;
    await f.close();
  }
});

test('/feedback（别名 /fb）提交反馈落库、实时推送管理员微信并在看板与接口展示', async () => {
  const f = await fixture();
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const admin = f.client();
    assert.equal((await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);
    const adminAid = (await admin.request('/api/assistants')).data.assistants[0].id;

    // Pair admin's assistant with WeChat so feedback pushes in real time
    const adminRt = f.app.engine.runtimes.get(adminAid);
    await adminRt.channel.pair({ id: 'wx-admin', userId: 'u-admin' });
    const sentBefore = f.fake.sent.length;

    // Empty /feedback returns usage error
    const emptyRes = await post(alice, aid, '/feedback');
    assert.match(emptyRes.data.reply.text, /用法：\/feedback/);

    // Submit feedback via /fb alias
    const fbRes = await post(alice, aid, '/fb 希望支持按周查看点数报表');
    assert.equal(fbRes.status, 202);
    assert.match(fbRes.data.reply.text, /已收到你的反馈，已转达给管理员/);
    assert.match(fbRes.data.reply.text, /反馈编号：/);

    // Admin receives WeChat notification & message in admin assistant
    await until(() => f.fake.sent.length > sentBefore);
    const pushed = f.fake.sent.at(-1).text;
    assert.match(pushed, /收到用户反馈/);
    assert.match(pushed, /alice/);
    assert.match(pushed, /希望支持按周查看点数报表/);

    // Admin API & Dashboard include the feedback; normal user cannot access admin endpoint
    assert.equal((await alice.request('/api/admin/feedbacks')).status, 403);
    const listRes = await admin.request('/api/admin/feedbacks');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.total, 1);
    assert.equal(listRes.data.feedbacks[0].username, 'alice');
    assert.equal(listRes.data.feedbacks[0].content, '希望支持按周查看点数报表');
    assert.equal(listRes.data.feedbacks[0].notified_admin, 1);

    const dashRes = await admin.request('/api/admin/dashboard');
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.data.feedbacksTotal, 1);
    assert.equal(dashRes.data.recentFeedbacks[0].content, '希望支持按周查看点数报表');
  } finally {
    await f.close();
  }
});
