import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, register, create, until } from './helpers.js';
import { updateNotifications } from '../../src/platform/notification-preferences.js';
import { isPrivateIp, assertSafeRemoteImageUrl } from '../../src/platform/webhooks.js';
import { WechatChannel } from '../../src/platform/adapters/wechat.js';
import { PlatformStore } from '../../src/platform/store.js';
import { Engine } from '../../src/platform/engine.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTfoAAAAASUVORK5CYII=',
  'base64'
);
const GIF_1X1 = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

test('SSRF 防护拒绝私有 IP、非 HTTPS 与解析到内网的域名', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
    assert.equal(isPrivateIp(ip), true, `expected private: ${ip}`);
  }
  for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPrivateIp(ip), false, `expected public: ${ip}`);
  }

  await assert.rejects(() => assertSafeRemoteImageUrl('http://example.com/a.png'), /HTTPS/);
  await assert.rejects(() => assertSafeRemoteImageUrl('https://user:pass@example.com/a.png'), /认证/);
  await assert.rejects(() => assertSafeRemoteImageUrl('https://example.com:8443/a.png'), /443/);
  await assert.rejects(() => assertSafeRemoteImageUrl('https://localhost/a.png'), /本机|内网/);
  await assert.rejects(() => assertSafeRemoteImageUrl('https://127.0.0.1/a.png'), /私有|保留/);
  await assert.rejects(() => assertSafeRemoteImageUrl('https://169.254.169.254/latest/meta-data/'), /私有|保留/);
  await assert.rejects(
    () => assertSafeRemoteImageUrl('https://evil.example.com/a.png', { lookupImpl: async () => [{ address: '10.20.30.40', family: 4 }] }),
    /内网|保留/
  );

  const okUrl = await assertSafeRemoteImageUrl('https://cdn.example.com/pic.png', {
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(okUrl.hostname, 'cdn.example.com');
});

test('开放 Webhook 管理权限隔离、图文推送（JSON/Base64/URL/Multipart/纯文本）、幂等与免打扰策略', async () => {
  const remoteCalls = [];
  const f = await fixture();
  f.app.engine.webhooks.lookupImpl = async host => {
    if (host === 'private.example.com') return [{ address: '127.0.0.1', family: 4 }];
    return [{ address: '93.184.216.34', family: 4 }];
  };
  f.app.engine.webhooks.fetchImpl = async url => {
    remoteCalls.push(url);
    if (url === 'https://cdn.example.com/redirect-private.png') {
      return new Response(null, { status: 302, headers: { location: 'https://private.example.com/secret.png' } });
    }
    if (url === 'https://cdn.example.com/not-image.txt') {
      return new Response('hello plain text', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    return new Response(PNG_1X1, { status: 200, headers: { 'content-type': 'image/png' } });
  };

  try {
    const anon = f.client();
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const bob = await register(f, 'bob');
    const bid = await create(bob, 'Bob助手');
    const admin = f.client();
    assert.equal((await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);

    // Access control: anon 401, cross-user 404, admin read-only 403
    assert.equal((await anon.request(`/api/assistants/${aid}/webhooks`)).status, 401);
    assert.equal((await bob.request(`/api/assistants/${aid}/webhooks`)).status, 404);
    assert.equal((await bob.request(`/api/assistants/${aid}/webhooks`, { name: '偷建' })).status, 404);
    assert.equal((await admin.request(`/api/assistants/${aid}/webhooks`)).status, 403);
    assert.equal((await admin.request(`/api/assistants/${aid}/webhooks`, { name: '管理员建' })).status, 404);

    // Static assets & SPA route
    assert.equal((await fetch(`${f.base}/webhooks.js`)).status, 200);
    const spaRes = await fetch(`${f.base}/webhooks`);
    assert.equal(spaRes.status, 200);
    assert.match(await spaRes.text(), /id="webhooks-dialog"/);

    // Create webhook as Alice
    const created = await alice.request(`/api/assistants/${aid}/webhooks`, { name: '监控告警' });
    assert.equal(created.status, 201);
    assert.match(created.data.token, /^wh_/);
    assert.equal(created.data.webhook.name, '监控告警');
    assert.equal(created.data.webhook.enabled, true);
    assert.equal(created.data.webhook.bypassQuiet, true);
    const token = created.data.token;
    const webhookId = created.data.webhook.id;

    // Listing never exposes full token
    const listRes = await alice.request(`/api/assistants/${aid}/webhooks`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.webhooks.length, 1);
    assert.equal(listRes.data.webhooks[0].token, undefined);
    assert.equal(listRes.data.webhooks[0].tokenPrefix, token.slice(0, 11));

    // Public webhook before WeChat binding -> 409 (no cookies, no X-Wxbot-Platform, even with cross-site Origin!)
    const unboundRes = await fetch(`${f.base}/webhooks/${token}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://third-party.example.org',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ title: '测试', text: '未绑定微信' }),
    });
    assert.equal(unboundRes.status, 409);
    assert.equal((await unboundRes.json()).code, 'WECHAT_UNBOUND');

    // GET on token URL -> 405; unknown token -> 404; missing token -> 401
    assert.equal((await fetch(`${f.base}/webhooks/${token}`)).status, 405);
    assert.equal((await fetch(`${f.base}/webhooks/wh_invalid_token_12345678901234567890`, { method: 'POST', body: '{}' })).status, 404);
    assert.equal((await fetch(`${f.base}/webhooks`, { method: 'POST', body: '{}' })).status, 401);

    // Pair Alice and enable quiet hours covering now
    const rAlice = f.app.engine.runtimes.get(aid);
    await rAlice.channel.pair({ id: 'bot-alice', userId: 'wx-alice' });
    const minutes = (Math.floor(Date.now() / 60000) + 480) % 1440;
    const hhmm = n => `${Math.floor(((n + 1440) % 1440) / 60)}`.padStart(2, '0') + ':' + `${(n + 1440) % 60}`.padStart(2, '0');
    updateNotifications(f.app.store, aid, { quiet: { start: hhmm(minutes - 60), end: hhmm(minutes + 60) }, finalOnly: true, digestMinutes: 30 });

    // 1. JSON text + base64 image + remote HTTPS image (bypassQuiet=true delivers immediately)
    const reqId = randomUUID();
    const pushRes = await fetch(`${f.base}/webhooks/${token}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': reqId,
        Origin: 'https://alertmanager.example.org',
      },
      body: JSON.stringify({
        title: 'CPU 过高',
        text: '节点 sg-1 负载 95%',
        images: [
          { base64: `data:image/png;base64,${PNG_1X1.toString('base64')}`, name: 'cpu.png' },
          { url: 'https://cdn.example.com/graph.png', name: 'graph.png' },
        ],
      }),
    });
    assert.equal(pushRes.status, 202);
    const pushData = await pushRes.json();
    assert.equal(pushData.ok, true);
    assert.equal(pushData.duplicate, false);
    assert.equal(pushData.event.imageCount, 2);
    assert.equal(remoteCalls.length, 1);

    await until(() => !rAlice.delivering && f.fake.sent.length === 3);
    assert.equal(f.fake.runs.length, 0); // Never invokes AI model
    assert.equal(f.fake.sent[0].text, '【监控告警 · CPU 过高】\n\n节点 sg-1 负载 95%');
    assert.equal(f.fake.sent[1].attachment.kind, 'image');
    assert.equal(f.fake.sent[1].attachment.name, 'cpu.png');
    assert.equal(f.fake.sent[2].attachment.name, 'graph.png');

    // Web chat attachment readable by Alice, blocked for Bob
    const imgId = pushData.event.images[0].id;
    const aliceImg = await fetch(`${f.base}/api/assistants/${aid}/attachments/${imgId}`, { headers: { Cookie: alice.cookie } });
    assert.equal(aliceImg.status, 200);
    assert.equal(Buffer.from(await aliceImg.arrayBuffer()).equals(PNG_1X1), true);
    const bobImg = await fetch(`${f.base}/api/assistants/${bid}/attachments/${imgId}`, { headers: { Cookie: bob.cookie } });
    assert.equal(bobImg.status, 404);

    // Idempotent retry -> 200, no duplicate send
    const dupRes = await fetch(`${f.base}/webhooks/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': reqId },
      body: JSON.stringify({
        title: 'CPU 过高',
        text: '节点 sg-1 负载 95%',
        images: [
          { base64: `data:image/png;base64,${PNG_1X1.toString('base64')}`, name: 'cpu.png' },
          { url: 'https://cdn.example.com/graph.png', name: 'graph.png' },
        ],
      }),
    });
    assert.equal(dupRes.status, 200);
    const dupData = await dupRes.json();
    assert.equal(dupData.duplicate, true);
    assert.equal(dupData.event.status, 'sent');
    assert.equal(f.fake.sent.length, 3);

    // Conflicting content with same Idempotency-Key -> 409
    const conflictRes = await fetch(`${f.base}/webhooks/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': reqId },
      body: JSON.stringify({ title: 'CPU 过高', text: '内容变更' }),
    });
    assert.equal(conflictRes.status, 409);

    // SSRF redirect to private IP & non-image URL rejected
    const ssrfRes = await fetch(`${f.base}/webhooks/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ images: ['https://cdn.example.com/redirect-private.png'] }),
    });
    assert.equal(ssrfRes.status, 400);

    const badImgRes = await fetch(`${f.base}/webhooks/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ images: ['https://cdn.example.com/not-image.txt'] }),
    });
    assert.equal(badImgRes.status, 400);

    // 2. Multipart/form-data upload + Bearer header auth (no token in URL!)
    const form = new FormData();
    form.append('title', '本地图表');
    form.append('text', '由脚本上传');
    form.append('image', new Blob([GIF_1X1], { type: 'image/gif' }), 'anim.gif');
    const mpRes = await fetch(`${f.base}/webhooks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    assert.equal(mpRes.status, 202);
    await until(() => !rAlice.delivering && f.fake.sent.length === 5);
    assert.equal(f.fake.sent[3].text, '【监控告警 · 本地图表】\n\n由脚本上传');
    assert.equal(f.fake.sent[4].attachment.mime, 'image/gif');

    // 3. text/plain with X-Webhook-Token header
    const plainRes = await fetch(`${f.base}/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-Webhook-Token': token },
      body: '部署成功 v2.3.1',
    });
    assert.equal(plainRes.status, 202);
    await until(() => !rAlice.delivering && f.fake.sent.length === 6);
    assert.equal(f.fake.sent[5].text, '【监控告警】\n\n部署成功 v2.3.1');

    // 4. Pure image push (no text)
    const imgOnlyRes = await fetch(`${f.base}/webhooks/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: { base64: PNG_1X1.toString('base64'), name: 'only.png' } }),
    });
    assert.equal(imgOnlyRes.status, 202);
    await until(() => !rAlice.delivering && f.fake.sent.length === 7);
    assert.equal(f.fake.sent[6].attachment.name, 'only.png');

    // 5. Switch to respect quiet hours -> deferred while in quiet window
    assert.equal((await alice.request(`/api/assistants/${aid}/webhooks/${webhookId}/update`, { bypassQuiet: false })).status, 200);
    const quietRes = await fetch(`${f.base}/webhooks/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '免打扰延后消息', format: 'plain' }),
    });
    assert.equal(quietRes.status, 202);
    await until(() => !rAlice.delivering);
    assert.equal(f.fake.sent.length, 7); // Deferred during quiet hours!

    // Turn off quiet hours -> pending webhook message delivers
    updateNotifications(f.app.store, aid, { quiet: null });
    f.app.engine.deliver(aid);
    await until(() => !rAlice.delivering && f.fake.sent.length === 8);
    assert.equal(f.fake.sent[7].text, '免打扰延后消息');

    // 6. Disable webhook -> 403; Re-enable & Rotate -> old token 404, new token works
    assert.equal((await alice.request(`/api/assistants/${aid}/webhooks/${webhookId}/update`, { enabled: false })).status, 200);
    const disabledRes = await fetch(`${f.base}/webhooks/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '停用后发送' }),
    });
    assert.equal(disabledRes.status, 403);
    assert.equal((await alice.request(`/api/assistants/${aid}/webhooks/${webhookId}/update`, { enabled: true })).status, 200);

    const rotated = await alice.request(`/api/assistants/${aid}/webhooks/${webhookId}/rotate`, {});
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.data.token, token);
    assert.equal((await fetch(`${f.base}/webhooks/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"text":"old"}' })).status, 404);
    assert.equal((await fetch(`${f.base}/webhooks/${rotated.data.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"text":"new"}' })).status, 202);
    await until(() => !rAlice.delivering && f.fake.sent.length === 9);

    // 7. Management test button endpoint
    const testBtnRes = await alice.request(`/api/assistants/${aid}/webhooks/${webhookId}/test`, {});
    assert.equal(testBtnRes.status, 200);
    await until(() => !rAlice.delivering && f.fake.sent.length === 10);

    // 8. Delete webhook -> token returns 404, but historical image attachment remains viewable in web chat!
    assert.equal((await alice.request(`/api/assistants/${aid}/webhooks/${webhookId}/delete`, {})).status, 200);
    assert.equal((await fetch(`${f.base}/webhooks/${rotated.data.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"text":"gone"}' })).status, 404);
    const imgAfterDelete = await fetch(`${f.base}/api/assistants/${aid}/attachments/${imgId}`, { headers: { Cookie: alice.cookie } });
    assert.equal(imgAfterDelete.status, 200);
    assert.equal(Buffer.from(await imgAfterDelete.arrayBuffer()).equals(PNG_1X1), true);
  } finally {
    await f.close();
  }
});

test('Webhook 真实 WechatChannel 加密上传与图文送达', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-webhook-real-wechat-'));
  const uploaded = [];
  const sentItems = [];
  const account = { id: 'bot-wh-1', userId: 'wx-user-1', token: 'tok-wh-1', baseUrl: 'https://ilinkai.weixin.qq.com' };
  const api = {
    async uploadMedia(a, bytes, attachment) {
      uploaded.push({ bytes, attachment });
      return { type: 2, image_item: { media: { encrypt_query_param: 'enc-webhook-img-1', aes_key: 'k', encrypt_type: 1 } } };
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
  const runtime = await engine.runtime(assistant);

  try {
    runtime.channel.store.ingest(
      [{ id: `${account.id}:${account.userId}:m1`, sender: account.userId, receivedAt: new Date().toISOString(), text: 'hi', attachments: [] }],
      'cursor',
      'm1',
      [[`context:${account.id}:${account.userId}`, 'ctx-1']]
    );

    const created = engine.webhooks.create(assistant.id, { name: 'CI 通知' });
    const hook = engine.webhooks.findByToken(created.token);
    await engine.webhooks.dispatch(engine, hook, {
      title: '发布完成',
      text: '截图如下',
      images: [{ base64: PNG_1X1.toString('base64'), name: 'release.png' }],
    });

    await until(() => !runtime.delivering && sentItems.length === 2);
    assert.equal(sentItems[0].text, '【CI 通知 · 发布完成】\n\n截图如下');
    assert.equal(uploaded.length, 1);
    assert.deepEqual(uploaded[0].bytes, PNG_1X1);
    assert.equal(sentItems[1].item.type, 2);
    assert.equal(sentItems[1].item.image_item.media.encrypt_query_param, 'enc-webhook-img-1');
  } finally {
    await engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('快捷命令 /webhook 支持创建、列举、启停、重置与删除', async () => {
  const f = await fixture();
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const rAlice = f.app.engine.runtimes.get(aid);
    await rAlice.channel.pair({ id: 'bot-alice', userId: 'wx-alice' });

    const createCmd = await alice.request(`/api/assistants/${aid}/messages`, { text: '/webhook create 告警机器人', requestId: randomUUID() });
    assert.equal(createCmd.status, 202);
    assert.match(createCmd.data.reply.text, /已创建 Webhook「告警机器人」/);
    const idMatch = createCmd.data.reply.text.match(/ID：([a-f0-9-]{36})/i);
    assert.ok(idMatch);
    const shortId = idMatch[1].slice(0, 8);

    const listCmd = await alice.request(`/api/assistants/${aid}/messages`, { text: '/webhook', requestId: randomUUID() });
    assert.match(listCmd.data.reply.text, /告警机器人 \[已启用/);

    const pauseCmd = await alice.request(`/api/assistants/${aid}/messages`, { text: `/webhook pause ${shortId}`, requestId: randomUUID() });
    assert.match(pauseCmd.data.reply.text, /已停用/);

    const resumeCmd = await alice.request(`/api/assistants/${aid}/messages`, { text: `/webhook resume ${shortId}`, requestId: randomUUID() });
    assert.match(resumeCmd.data.reply.text, /已启用/);

    const rotateCmd = await alice.request(`/api/assistants/${aid}/messages`, { text: `/webhook rotate ${shortId}`, requestId: randomUUID() });
    assert.match(rotateCmd.data.reply.text, /已重置 Webhook/);
    assert.match(rotateCmd.data.reply.text, /\/webhooks\/wh_/);

    const delCmd = await alice.request(`/api/assistants/${aid}/messages`, { text: `/webhook delete ${shortId}`, requestId: randomUUID() });
    assert.match(delCmd.data.reply.text, /已删除 Webhook/);
  } finally {
    await f.close();
  }
});
