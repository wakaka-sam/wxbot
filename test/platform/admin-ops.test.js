import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, register, create, until } from './helpers.js';
import { updateNotifications } from '../../src/platform/notification-preferences.js';

test('运营平台站内信权限隔离、参数校验、单发幂等与免打扰直达', async () => {
  const f = await fixture();
  try {
    const anon = f.client();
    const guest = f.client();
    await guest.request('/api/guest', {});
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const bob = await register(f, 'bob');
    const bid = await create(bob, 'Bob助手');
    const admin = f.client();

    // Access control: anon 401, guest/user 403
    assert.equal((await anon.request('/api/admin/notices')).status, 401);
    assert.equal((await anon.request('/api/admin/notices', { scope: 'all', content: 'hi' })).status, 401);
    assert.equal((await guest.request('/api/admin/notices')).status, 403);
    assert.equal((await alice.request('/api/admin/notices')).status, 403);
    assert.equal((await alice.request('/api/admin/notices', { scope: 'all', content: 'hi' })).status, 403);

    assert.equal((await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);
    // Existing read-only admin endpoints remain 405 on POST
    assert.equal((await admin.request('/api/admin/dashboard', {})).status, 405);
    assert.equal((await admin.request('/api/admin/users', {})).status, 405);

    const aliceUser = f.app.store.userByName('alice');
    const bobUser = f.app.store.userByName('bob');

    // Validation errors -> 400
    assert.equal((await admin.request('/api/admin/notices', { scope: 'invalid', content: 'hi' })).status, 400);
    assert.equal((await admin.request('/api/admin/notices', { scope: 'user', targetUserId: aliceUser.id, content: '   ' })).status, 400);
    assert.equal((await admin.request('/api/admin/notices', { scope: 'user', targetUserId: aliceUser.id, title: 'x'.repeat(81), content: 'ok' })).status, 400);
    assert.equal((await admin.request('/api/admin/notices', { scope: 'user', targetUserId: aliceUser.id, content: 'x'.repeat(3001) })).status, 400);
    assert.equal((await admin.request('/api/admin/notices', { scope: 'user', content: 'missing target' })).status, 400);
    assert.equal((await admin.request('/api/admin/notices', { scope: 'user', targetUserId: randomUUID(), content: 'unknown user' })).status, 404);

    // Unbound user -> 409
    const unboundRes = await admin.request('/api/admin/notices', { scope: 'user', targetUserId: aliceUser.id, content: '未绑定测试' });
    assert.equal(unboundRes.status, 409);
    assert.match(unboundRes.data.error, /未绑定微信/);

    // Pair Alice and enable quiet hours covering current time; admin notice must bypass quiet hours
    const rAlice = f.app.engine.runtimes.get(aid);
    await rAlice.channel.pair({ id: 'bot-alice', userId: 'wx-alice' });
    const minutes = (Math.floor(Date.now() / 60000) + 480) % 1440;
    const hhmm = n => `${Math.floor(((n + 1440) % 1440) / 60)}`.padStart(2, '0') + ':' + `${(n + 1440) % 60}`.padStart(2, '0');
    updateNotifications(f.app.store, aid, { quiet: { start: hhmm(minutes - 60), end: hhmm(minutes + 60) }, finalOnly: true, digestMinutes: 30 });

    const reqId = randomUUID();
    const sendRes = await admin.request('/api/admin/notices', {
      requestId: reqId,
      scope: 'user',
      targetUserId: aliceUser.id,
      title: '版本更新',
      content: '今晚 23:00 进行例行维护，预计 5 分钟。',
    });
    assert.equal(sendRes.status, 201);
    assert.equal(sendRes.data.duplicate, false);
    assert.equal(sendRes.data.notice.scope, 'user');
    assert.equal(sendRes.data.notice.targetUsername, 'alice');

    await until(() => !rAlice.delivering && f.fake.sent.length === 1);
    assert.equal(f.fake.runs.length, 0); // Never triggers AI model
    assert.equal(f.fake.sent[0].binding.userId, 'wx-alice');
    assert.equal(f.fake.sent[0].text, '【系统通知 · 版本更新】\n\n今晚 23:00 进行例行维护，预计 5 分钟。');

    // Stored in Alice's messages as system/notice, not in Bob's
    const aliceMsgs = f.app.store.messages(aid);
    assert.equal(aliceMsgs.length, 1);
    assert.equal(aliceMsgs[0].role, 'system');
    assert.equal(aliceMsgs[0].kind, 'notice');
    assert.equal(aliceMsgs[0].source, 'admin-notice');
    assert.equal(f.app.store.messages(bid).length, 0);

    // Idempotent retry with same requestId
    const dupRes = await admin.request('/api/admin/notices', {
      requestId: reqId,
      scope: 'user',
      targetUserId: aliceUser.id,
      title: '版本更新',
      content: '今晚 23:00 进行例行维护，预计 5 分钟。',
    });
    assert.equal(dupRes.status, 200);
    assert.equal(dupRes.data.duplicate, true);
    assert.equal(dupRes.data.notice.id, sendRes.data.notice.id);
    assert.equal(dupRes.data.notice.stats.sent, 1);
    assert.equal(f.fake.sent.length, 1);

    // Conflicting content with same requestId -> 409
    assert.equal((await admin.request('/api/admin/notices', {
      requestId: reqId,
      scope: 'user',
      targetUserId: aliceUser.id,
      title: '版本更新',
      content: '被篡改的正文',
    })).status, 409);

    // Detail endpoint & static asset
    const detail = await admin.request(`/api/admin/notices/${sendRes.data.notice.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.data.notice.recipients.length, 1);
    assert.equal(detail.data.notice.recipients[0].username, 'alice');
    assert.equal(detail.data.notice.recipients[0].status, 'sent');
    assert.equal((await admin.request(`/api/admin/notices/${sendRes.data.notice.id}`, {})).status, 405);

    const asset = await fetch(`${f.base}/ops.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') || '', /text\/javascript/);
  } finally {
    await f.close();
  }
});

test('运营平台全量站内信：在线直达、离线排队重连送达、未绑定跳过、支持仅在线过滤与跨重启保留', async () => {
  const f = await fixture();
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const bob = await register(f, 'bob');
    const bid = await create(bob, 'Bob助手');
    const charlie = await register(f, 'charlie');
    await create(charlie, 'Charlie助手');
    const admin = f.client();
    assert.equal((await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);

    // Before anyone binds WeChat: broadcast returns 409
    assert.equal((await admin.request('/api/admin/notices', { scope: 'all', content: '全员通知' })).status, 409);

    // Alice online, Bob bound then paused/offline, Charlie unbound, admin unbound
    const rAlice = f.app.engine.runtimes.get(aid);
    const rBob = f.app.engine.runtimes.get(bid);
    await rAlice.channel.pair({ id: 'bot-a', userId: 'wx-a' });
    await rBob.channel.pair({ id: 'bot-b', userId: 'wx-b' });
    await rBob.channel.stop();

    // 1. Broadcast to all bound users (default onlyConnected=false)
    const allRes = await admin.request('/api/admin/notices', {
      requestId: randomUUID(),
      scope: 'all',
      title: '全员公告',
      content: '新功能已上线，欢迎体验。',
    });
    assert.equal(allRes.status, 201);
    await until(() => !rAlice.delivering && f.fake.sent.length === 1);
    assert.equal(f.fake.sent[0].binding.userId, 'wx-a');

    // Check live stats: Alice sent, Bob pending, Charlie & admin skipped
    let detail = (await admin.request(`/api/admin/notices/${allRes.data.notice.id}`)).data.notice;
    assert.equal(detail.stats.total, 4);
    assert.equal(detail.stats.queued, 2);
    assert.equal(detail.stats.sent, 1);
    assert.equal(detail.stats.pending, 1);
    assert.equal(detail.stats.skipped, 2);
    assert.equal(detail.recipients.find(r => r.username === 'alice').status, 'sent');
    assert.equal(detail.recipients.find(r => r.username === 'bob').status, 'pending');
    assert.equal(detail.recipients.find(r => r.username === 'charlie').status, 'skipped');
    assert.equal(detail.recipients.find(r => r.username === 'charlie').reason, '未绑定微信');

    // Bob reconnects -> queued notice delivers automatically
    await rBob.channel.start();
    await until(() => !rBob.delivering && f.fake.sent.length === 2);
    assert.equal(f.fake.sent[1].binding.userId, 'wx-b');
    detail = (await admin.request(`/api/admin/notices/${allRes.data.notice.id}`)).data.notice;
    assert.equal(detail.stats.sent, 2);
    assert.equal(detail.stats.pending, 0);

    // 2. Broadcast with onlyConnected=true when Bob is offline again
    await rBob.channel.stop();
    const onlineOnlyRes = await admin.request('/api/admin/notices', {
      requestId: randomUUID(),
      scope: 'all',
      onlyConnected: true,
      content: '仅发给当前在线用户',
    });
    assert.equal(onlineOnlyRes.status, 201);
    await until(() => !rAlice.delivering && f.fake.sent.length === 3);
    assert.equal(f.fake.sent[2].binding.userId, 'wx-a');
    assert.equal(f.fake.sent[2].text, '【系统通知】\n\n仅发给当前在线用户');

    const onlineDetail = (await admin.request(`/api/admin/notices/${onlineOnlyRes.data.notice.id}`)).data.notice;
    assert.equal(onlineDetail.stats.sent, 1);
    assert.equal(onlineDetail.stats.skipped, 3);
    assert.equal(onlineDetail.recipients.find(r => r.username === 'bob').reason, '当前微信未在线');

    // 3. Survives restart & audit logged
    await f.restart();
    const listRes = await admin.request('/api/admin/notices');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.notices.length, 2);
    assert.equal(listRes.data.notices[0].id, onlineOnlyRes.data.notice.id);
    assert.equal(listRes.data.notices[1].id, allRes.data.notice.id);
    assert.equal(listRes.data.notices[1].stats.sent, 2);

    const audits = f.app.store.db.prepare("SELECT action FROM audit WHERE action LIKE 'admin-notice-%'").all();
    assert.equal(audits.length, 2);
    assert.equal(f.fake.runs.length, 0);
  } finally {
    await f.close();
  }
});
