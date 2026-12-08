import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, register, create, until } from './helpers.js';
import { updateNotifications } from '../../src/platform/notification-preferences.js';
import { WechatChannel } from '../../src/platform/adapters/wechat.js';
import { PlatformStore } from '../../src/platform/store.js';
import { Engine } from '../../src/platform/engine.js';

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTfoAAAAASUVORK5CYII=', 'base64');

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

    // Pair Alice, verify inactive user (never messaged or >24h ago) is rejected with 409
    const rAlice = f.app.engine.runtimes.get(aid);
    await rAlice.channel.pair({ id: 'bot-alice', userId: 'wx-alice' });
    const neverActiveRes = await admin.request('/api/admin/notices', { scope: 'user', targetUserId: aliceUser.id, content: '未发言测试' });
    assert.equal(neverActiveRes.status, 409);
    assert.match(neverActiveRes.data.error, /近 24 小时未发过消息/);

    const oldMsg = f.app.store.addMessage(aid, { role: 'user', text: '25小时前的消息', source: 'wechat' });
    f.app.store.db.prepare('UPDATE messages SET created_at=? WHERE id=?').run(new Date(Date.now() - 25 * 3600 * 1000).toISOString(), oldMsg.id);
    const staleActiveRes = await admin.request('/api/admin/notices', { scope: 'user', targetUserId: aliceUser.id, content: '超过24h测试' });
    assert.equal(staleActiveRes.status, 409);
    assert.match(staleActiveRes.data.error, /近 24 小时未发过消息/);

    // Alice sends a recent message within 24h -> now active and eligible; enable quiet hours covering current time
    f.app.store.addMessage(aid, { role: 'user', text: '你好', source: 'wechat' });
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
    const noticeMsg = aliceMsgs.find(m => m.source === 'admin-notice');
    assert.ok(noticeMsg);
    assert.equal(noticeMsg.role, 'system');
    assert.equal(noticeMsg.kind, 'notice');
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

test('运营平台全量站内信：仅向近24h活跃用户发送，在线直达、离线排队重连送达、非活跃与未绑定跳过、支持仅在线过滤与跨重启保留', async () => {
  const f = await fixture();
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const bob = await register(f, 'bob');
    const bid = await create(bob, 'Bob助手');
    const charlie = await register(f, 'charlie');
    await create(charlie, 'Charlie助手');
    const dave = await register(f, 'dave');
    const did = await create(dave, 'Dave助手');
    const admin = f.client();
    assert.equal((await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);

    // Before anyone binds WeChat: broadcast returns 409
    assert.equal((await admin.request('/api/admin/notices', { scope: 'all', content: '全员通知' })).status, 409);

    // Alice online, Bob bound then paused/offline, Dave online but inactive (>24h), Charlie unbound, admin unbound
    const rAlice = f.app.engine.runtimes.get(aid);
    const rBob = f.app.engine.runtimes.get(bid);
    const rDave = f.app.engine.runtimes.get(did);
    await rAlice.channel.pair({ id: 'bot-a', userId: 'wx-a' });
    await rBob.channel.pair({ id: 'bot-b', userId: 'wx-b' });
    await rDave.channel.pair({ id: 'bot-d', userId: 'wx-d' });
    await rBob.channel.stop();

    // Bound users exist, but none active within 24h -> 409
    const staleDave = f.app.store.addMessage(did, { role: 'user', text: '旧消息', source: 'wechat' });
    f.app.store.db.prepare('UPDATE messages SET created_at=? WHERE id=?').run(new Date(Date.now() - 26 * 3600 * 1000).toISOString(), staleDave.id);
    const noActiveRes = await admin.request('/api/admin/notices', { scope: 'all', content: '无人活跃测试' });
    assert.equal(noActiveRes.status, 409);
    assert.match(noActiveRes.data.error, /近 24 小时活跃用户/);

    // Mark Alice & Bob active within 24h
    f.app.store.addMessage(aid, { role: 'user', text: 'alice active', source: 'wechat' });
    f.app.store.addMessage(bid, { role: 'user', text: 'bob active', source: 'web' });

    // 1. Broadcast to all active bound users (default onlyConnected=false)
    const allRes = await admin.request('/api/admin/notices', {
      requestId: randomUUID(),
      scope: 'all',
      title: '全员公告',
      content: '新功能已上线，欢迎体验。',
    });
    assert.equal(allRes.status, 201);
    await until(() => !rAlice.delivering && f.fake.sent.length === 1);
    assert.equal(f.fake.sent[0].binding.userId, 'wx-a');

    // Check live stats: Alice sent, Bob pending, Dave (inactive), Charlie & admin skipped
    let detail = (await admin.request(`/api/admin/notices/${allRes.data.notice.id}`)).data.notice;
    assert.equal(detail.stats.total, 5);
    assert.equal(detail.stats.queued, 2);
    assert.equal(detail.stats.sent, 1);
    assert.equal(detail.stats.pending, 1);
    assert.equal(detail.stats.skipped, 3);
    assert.equal(detail.recipients.find(r => r.username === 'alice').status, 'sent');
    assert.equal(detail.recipients.find(r => r.username === 'bob').status, 'pending');
    assert.equal(detail.recipients.find(r => r.username === 'dave').status, 'skipped');
    assert.equal(detail.recipients.find(r => r.username === 'dave').reason, '近 24 小时未发过消息（非活跃用户）');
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
    assert.equal(onlineDetail.stats.skipped, 4);
    assert.equal(onlineDetail.recipients.find(r => r.username === 'bob').reason, '当前微信未在线');
    assert.equal(onlineDetail.recipients.find(r => r.username === 'dave').reason, '近 24 小时未发过消息（非活跃用户）');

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

test('运营平台站内信支持图片上传、图文同发、纯图发送、用户隔离预览与跨重启保留', async () => {
  const f = await fixture();
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const bob = await register(f, 'bob');
    const bid = await create(bob, 'Bob助手');
    const admin = f.client();
    assert.equal((await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);

    const rAlice = f.app.engine.runtimes.get(aid);
    await rAlice.channel.pair({ id: 'bot-a', userId: 'wx-a' });
    f.app.store.addMessage(aid, { role: 'user', text: 'active for image notice', source: 'wechat' });
    const aliceUser = f.app.store.userByName('alice');

    const upload = (client, name, body, contentType = 'image/png') => fetch(
      `${f.base}/api/admin/notices/images?name=${encodeURIComponent(name)}`,
      {
        method: 'POST',
        headers: {
          ...(client.cookie ? { Cookie: client.cookie } : {}),
          'X-Wxbot-Platform': '1',
          'Content-Type': contentType,
        },
        body,
      }
    );

    // Access & validation checks on upload
    assert.equal((await upload(f.client(), 'a.png', PNG_1X1)).status, 401);
    assert.equal((await upload(alice, 'a.png', PNG_1X1)).status, 403);
    assert.equal((await upload(admin, 'not-image.txt', Buffer.from('hello world'), 'text/plain')).status, 400);
    assert.equal((await upload(admin, 'empty.png', Buffer.alloc(0))).status, 400);

    // Valid PNG upload
    const upRes = await upload(admin, 'banner.png', PNG_1X1);
    assert.equal(upRes.status, 201);
    const { image } = await upRes.json();
    assert.equal(image.kind, 'image');
    assert.equal(image.mime, 'image/png');
    assert.equal(image.size, PNG_1X1.length);

    // Admin preview works, regular user forbidden
    const adminImg = await fetch(`${f.base}/api/admin/notices/images/${image.id}`, { headers: { Cookie: admin.cookie } });
    assert.equal(adminImg.status, 200);
    assert.equal(adminImg.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await adminImg.arrayBuffer()), PNG_1X1);
    const aliceAdminImg = await fetch(`${f.base}/api/admin/notices/images/${image.id}`, { headers: { Cookie: alice.cookie } });
    assert.equal(aliceAdminImg.status, 403);

    // 1. Send text + image to Alice
    const sendRes = await admin.request('/api/admin/notices', {
      requestId: randomUUID(),
      scope: 'user',
      targetUserId: aliceUser.id,
      title: '活动海报',
      content: '欢迎扫码参加！',
      imageIds: [image.id],
    });
    assert.equal(sendRes.status, 201);
    assert.equal(sendRes.data.notice.images.length, 1);

    await until(() => !rAlice.delivering && f.fake.sent.length === 2);
    assert.equal(f.fake.sent[0].text, '【系统通知 · 活动海报】\n\n欢迎扫码参加！');
    assert.equal(f.fake.sent[1].attachment.id, image.id);
    assert.deepEqual(f.fake.sent[1].bytes, PNG_1X1);

    // Alice can preview the image in her chat; Bob cannot access it
    const aliceChatImg = await fetch(`${f.base}/api/assistants/${aid}/attachments/${image.id}`, { headers: { Cookie: alice.cookie } });
    assert.equal(aliceChatImg.status, 200);
    assert.deepEqual(Buffer.from(await aliceChatImg.arrayBuffer()), PNG_1X1);
    const bobChatImg = await fetch(`${f.base}/api/assistants/${bid}/attachments/${image.id}`, { headers: { Cookie: bob.cookie } });
    assert.equal(bobChatImg.status, 404);

    // 2. Pure image-only notice (no title, no text)
    const up2 = await upload(admin, 'only.png', PNG_1X1);
    const img2 = (await up2.json()).image;
    const pureRes = await admin.request('/api/admin/notices', {
      requestId: randomUUID(),
      scope: 'user',
      targetUserId: aliceUser.id,
      imageIds: [img2.id],
    });
    assert.equal(pureRes.status, 201);
    await until(() => !rAlice.delivering && f.fake.sent.length === 3);
    assert.equal(f.fake.sent[2].attachment.id, img2.id);
    assert.equal(pureRes.data.notice.formattedText, '');

    // Claimed images survive restart & cleanup
    await f.restart();
    const afterRestart = await fetch(`${f.base}/api/admin/notices/images/${image.id}`, { headers: { Cookie: admin.cookie } });
    assert.equal(afterRestart.status, 200);
    assert.deepEqual(Buffer.from(await afterRestart.arrayBuffer()), PNG_1X1);
  } finally {
    await f.close();
  }
});

test('真实 WechatChannel 投递运营平台图片站内信：直接读取 ops-media 并经微信 CDN 上传发送', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-ops-wechat-img-'));
  const uploaded = [];
  const sentItems = [];
  const account = { id: 'ops-bot', userId: 'ops-user', token: 'fake-token', baseUrl: 'https://ilinkai.weixin.qq.com' };
  const api = {
    async uploadMedia(a, bytes, attachment) {
      uploaded.push({ bytes, attachment });
      return { type: 2, image_item: { media: { encrypt_query_param: 'p', aes_key: 'k', encrypt_type: 1 } } };
    },
    async sendItem(a, item, clientId) {
      sentItems.push({ item, clientId });
      return { ret: 0 };
    },
    async sendText(a, text, clientId) {
      sentItems.push({ text, clientId });
      return { ret: 0 };
    },
  };
  const store = new PlatformStore(dir);
  const admin = store.addUser('admin', 'unused', 'admin');
  const alice = store.addUser('alice', 'unused', 'user');
  const assistant = store.assistants(alice.id)[0];
  store.activate(assistant.id, alice);
  const engine = new Engine(store, dir, {
    channelFactory: ({ dir: chDir }) => {
      const ch = new WechatChannel({ dir: chDir, api });
      ch.store.set('account', account);
      ch.bridge.state.phase = 'connected';
      return ch;
    },
    harnessFactory: () => ({ async close() {} }),
  });
  engine.wake = () => {};
  const r = await engine.runtime(assistant);
  try {
    // User has sent at least one inbound WeChat message so first-message gate is cleared
    r.channel.store.ingest(
      [{ id: `${account.id}:${account.userId}:m1`, sender: account.userId, receivedAt: new Date().toISOString(), text: 'hi', attachments: [] }],
      'cursor',
      'm1',
      [[`context:${account.id}:${account.userId}`, 'ctx-1']]
    );

    const img = await engine.ops.receiveImage(admin, 'promo.png', (async function* () { yield PNG_1X1; })());
    engine.ops.sendNotice(engine, admin, {
      requestId: randomUUID(),
      scope: 'user',
      targetUserId: alice.id,
      title: '海报',
      content: '查看下方图片',
      imageIds: [img.id],
    });

    await until(() => !r.delivering && sentItems.length === 2);
    assert.equal(sentItems[0].text, '【系统通知 · 海报】\n\n查看下方图片');
    assert.equal(uploaded.length, 1);
    assert.deepEqual(uploaded[0].bytes, PNG_1X1);
    assert.equal(sentItems[1].item.type, 2);
  } finally {
    await engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
