import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, register, create, until } from './helpers.js';

test('admin dashboard enforces admin-only access and reports accurate platform metrics', async () => {
  const f = await fixture();
  try {
    const anon = f.client();
    const guest = f.client();
    await guest.request('/api/guest', {});
    const alice = await register(f, 'alice');
    const aliceAssistantId = await create(alice, '爱丽丝助手');
    const admin = f.client();

    // Access control: anonymous 401, guest 403, regular user 403, POST 405
    assert.equal((await anon.request('/api/admin/dashboard')).status, 401);
    assert.equal((await guest.request('/api/admin/dashboard')).status, 403);
    assert.equal((await alice.request('/api/admin/dashboard')).status, 403);

    assert.equal((await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);
    assert.equal((await admin.request('/api/admin/dashboard', {})).status, 405);

    // Seed live WeChat connection, harness migration, messages, jobs, outbox, schedules, todos
    const ch = f.app.engine.runtimes.get(aliceAssistantId).channel;
    await ch.pair({ id: 'bot-secret', userId: 'owner-secret', token: 'secret-token-xyz' });
    f.app.store.setHarness(aliceAssistantId, 'agy', 'agy-thread-1');

    f.app.store.addMessage(aliceAssistantId, { role: 'user', kind: 'chat', text: '今天天气如何', source: 'wechat' });
    f.app.store.addMessage(aliceAssistantId, { role: 'assistant', kind: 'chat', text: '晴天', source: 'harness' });
    f.app.store.addMessage(aliceAssistantId, { role: 'user', kind: 'chat', text: '网页消息', source: 'web' });

    const job1 = f.app.store.db.prepare(
      "INSERT INTO jobs(id,assistant_id,prompt,kind,state,created_at) VALUES(?,?,?,?,?,?)"
    );
    const nowIso = new Date().toISOString();
    job1.run('job-ok', aliceAssistantId, 'p1', 'chat', 'done', nowIso);
    job1.run('job-fail', aliceAssistantId, 'p2', 'chat', 'failed', nowIso);
    f.app.store.db.prepare('UPDATE jobs SET error=? WHERE id=?').run('upstream Bearer sk-secret1234567890abcd failed', 'job-fail');

    const res = await admin.request('/api/admin/dashboard');
    assert.equal(res.status, 200);
    const d = res.data;

    // Verify no secrets leaked
    const serialized = JSON.stringify(d);
    assert.doesNotMatch(serialized, /secret-token-xyz|sk-secret1234567890abcd|Admin-test-password/);

    // Verify users & WeChat
    assert.equal(d.users.total, 3); // admin + guest + alice
    assert.equal(d.users.admins, 1);
    assert.equal(d.users.guests, 1);
    assert.equal(d.users.registered, 1);
    assert.equal(d.users.wechatConnected, 1);
    assert.equal(d.users.dau, 1);
    assert.equal(d.users.wau, 1);
    assert.equal(d.funnel.today.users, 3);
    assert.equal(d.funnel.today.wechatLinked, 1);
    assert.equal(d.funnel.today.registered, 2);

    // Verify messages & source split
    assert.equal(d.messages.userTotal, 2);
    assert.equal(d.messages.assistantTotal, 1);
    assert.equal(d.messages.bySource.wechat, 1);
    assert.equal(d.messages.bySource.web, 1);

    // Verify 14-day series
    assert.equal(d.daily.length, 14);
    assert.equal(d.daily.at(-1).userMessages, 2);
    assert.equal(d.daily.at(-1).activeUsers, 1);
    assert.equal(typeof d.daily.at(-1).costUsd, 'number');

    // Verify commercial & infra extensions
    assert.ok(d.commercial && typeof d.commercial.revenue === 'object');
    assert.ok(Array.isArray(d.commercial.skuBreakdown));
    assert.ok(Array.isArray(d.commercial.userQuotaTable));
    assert.equal(d.commercial.userQuotaTable.length, 3);
    assert.equal(typeof d.commercial.cohorts.unboundEmailCount, 'number');
    assert.ok(d.infra && typeof d.infra.agy === 'object');

    // Verify harness migration & jobs
    assert.equal(d.runtime.harnessCounts.agy, 1);
    assert.equal(d.runtime.harnessCounts.codex, 2);
    assert.equal(d.jobs.done, 1);
    assert.equal(d.jobs.failed, 1);
    assert.equal(d.jobs.successRate, 50);

    // Verify topUsers & sanitized recentFailures
    assert.equal(d.topUsers[0].username, 'alice');
    assert.equal(d.topUsers[0].harness, 'agy');
    assert.equal(d.topUsers[0].messages7d, 2);
    assert.equal(d.recentFailures.length, 1);
    assert.match(d.recentFailures[0].error, /已脱敏/);

    // Verify static asset /dashboard.js serves cleanly
    const asset = await fetch(`${f.base}/dashboard.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') || '', /text\/javascript/);
  } finally {
    await f.close();
  }
});

test('agy 对话自动记录每轮 token 用量并在管理员看板按用户、模型和日期准确汇总', async () => {
  const f = await fixture();
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const bob = await register(f, 'bob');
    const bid = await create(bob, 'Bob助手');
    const admin = f.client();
    assert.equal((await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);

    // Pair Alice and mock agy harness returning usage
    const rAlice = f.app.engine.runtimes.get(aid);
    rAlice.harness.kind = 'agy';
    rAlice.harness.model = 'gemini-4-neon-high';
    const origRun = rAlice.harness.run.bind(rAlice.harness);
    rAlice.harness.run = async opts => {
      const res = await origRun(opts);
      return {
        ...res,
        harness: 'agy',
        model: 'gemini-4-neon-high',
        usage: {
          inputTokens: 2000,
          outputTokens: 300,
          cachedReadTokens: 6000,
          cachedWriteTokens: 0,
          thoughtTokens: 120,
          totalTokens: 8300,
        },
      };
    };
    await rAlice.channel.pair({ id: 'wx-alice', userId: 'u-alice' });
    await alice.request(`/api/assistants/${aid}/messages`, { text: '测试 token 统计' });
    await until(() => f.fake.runs.length === 1 && !rAlice.draining);

    // Also record a second turn on a different model for Bob & an older turn 10 days ago for Alice
    const tenDaysAgo = new Date(Date.now() - 10 * 86400000).toISOString();
    f.app.store.recordTokenUsage(aid, {
      harness: 'agy',
      model: 'claude-opus-5-5-high',
      inputTokens: 1000,
      outputTokens: 500,
      cachedReadTokens: 1000,
      thoughtTokens: 200,
      totalTokens: 2500,
      createdAt: tenDaysAgo,
    });
    f.app.store.recordTokenUsage(bid, {
      harness: 'agy',
      model: 'claude-opus-5-5-high',
      inputTokens: 4000,
      outputTokens: 1000,
      cachedReadTokens: 0,
      thoughtTokens: 0,
      totalTokens: 5000,
    });

    const res = await admin.request('/api/admin/dashboard');
    assert.equal(res.status, 200);
    const { tokens, daily, topUsers } = res.data;

    assert.equal(tokens.total.turns, 3);
    assert.equal(tokens.total.totalTokens, 15800);
    assert.equal(tokens.total.inputTokens, 7000);
    assert.equal(tokens.total.outputTokens, 1800);
    assert.equal(tokens.total.cachedReadTokens, 7000);
    assert.equal(tokens.total.thoughtTokens, 320);
    assert.equal(tokens.cacheHitRate, 50); // 7000 / (7000 + 7000)

    assert.equal(tokens.today.totalTokens, 13300); // 8300 + 5000
    assert.equal(tokens.last7d.totalTokens, 13300);
    assert.equal(tokens.last30d.totalTokens, 15800);

    // Daily series includes today's tokens
    assert.equal(daily.at(-1).totalTokens, 13300);
    assert.equal(daily.at(-1).inputTokens, 6000);
    assert.equal(daily.at(-1).outputTokens, 1300);

    // Per-user breakdown sorted by OpenRouter USD cost/credits DESC:
    // Bob ($0.0360 on claude-opus-5-5-high) > Alice ($0.0256 across gemini-4-neon-high + claude-opus-5-5-high)
    assert.equal(tokens.byUser.length, 2);
    assert.equal(tokens.byUser[0].username, 'bob');
    assert.equal(tokens.byUser[0].totalTokens, 5000);
    assert.ok(tokens.byUser[0].costUsd > tokens.byUser[1].costUsd);
    assert.equal(tokens.byUser[1].username, 'alice');
    assert.equal(tokens.byUser[1].totalTokens, 10800);
    assert.equal(tokens.byUser[1].todayTokens, 8300);
    assert.equal(tokens.byUser[1].todayTurns, 1);
    assert.equal(tokens.byUser[1].todayInputTokens, 2000);
    assert.equal(tokens.byUser[1].todayCachedReadTokens, 6000);
    assert.equal(tokens.byUser[1].todayOutputTokens, 300);
    assert.equal(tokens.byUser[1].turns, 2);

    // Per-model breakdown sorted by totalTokens DESC: gemini-4-neon-high (8300) > claude-opus-5-5-high (7500)
    assert.equal(tokens.byModel.length, 2);
    assert.equal(tokens.byModel[0].model, 'gemini-4-neon-high');
    assert.equal(tokens.byModel[0].totalTokens, 8300);
    assert.equal(tokens.byModel[1].model, 'claude-opus-5-5-high');
    assert.equal(tokens.byModel[1].totalTokens, 7500);
    assert.equal(tokens.byModel[1].turns, 2);

    // topUsers also surfaces tokensTotal
    const aliceTop = topUsers.find(u => u.username === 'alice');
    assert.equal(aliceTop.tokensTotal, 10800);
    assert.equal(aliceTop.tokens7d, 8300);
  } finally {
    await f.close();
  }
});


test('admin dashboard surfaces unconfirmed WeChat deliveries (state=unknown) in outbox metrics and recentFailures', async () => {
  const f = await fixture();
  try {
    const bob = await register(f, 'bob_silent');
    const aid = await create(bob, '测试助手');
    const admin = f.client();
    assert.equal((await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);

    f.app.store.queueDelivery('out-sent-1', aid, { text: 'ok' }, null);
    f.app.store.deliveryState('out-sent-1', 'sent', null);
    f.app.store.queueDelivery('out-unk-1', aid, { text: 'silent drop' }, null);
    f.app.store.deliveryState('out-unk-1', 'unknown', '微信仅返回 ret=0 且未返回 message_id，消息可能被微信静默拦截');

    const res = await admin.request('/api/admin/dashboard');
    assert.equal(res.status, 200);
    const d = res.data;
    assert.equal(d.outbox.sent, 1);
    assert.equal(d.outbox.unknown, 1);
    assert.equal(d.outbox.failed, 0);
    assert.equal(d.outbox.successRate, 50);
    const unkAlert = d.recentFailures.find(item => item.id === 'out-unk-1');
    assert.ok(unkAlert);
    assert.equal(unkAlert.type, 'outbox');
    assert.equal(unkAlert.state, 'unknown');
    assert.equal(unkAlert.detail, '微信投递未确认');
    assert.equal(unkAlert.username, 'bob_silent');
    assert.match(unkAlert.error, /message_id/);
  } finally {
    await f.close();
  }
});
