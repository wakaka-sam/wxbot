import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, register, create } from './helpers.js';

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

    // Verify messages & source split
    assert.equal(d.messages.userTotal, 2);
    assert.equal(d.messages.assistantTotal, 1);
    assert.equal(d.messages.bySource.wechat, 1);
    assert.equal(d.messages.bySource.web, 1);

    // Verify 14-day series
    assert.equal(d.daily.length, 14);
    assert.equal(d.daily.at(-1).userMessages, 2);
    assert.equal(d.daily.at(-1).activeUsers, 1);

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
