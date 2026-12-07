import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WechatChannel } from '../../src/platform/adapters/wechat.js';
import { PlatformStore } from '../../src/platform/store.js';
import { Engine } from '../../src/platform/engine.js';
import { notificationPreferences, updateNotifications, WINDOW_MS, WINDOW_REMINDER_AFTER_MS } from '../../src/platform/notification-preferences.js';
import { fixture, register, create, until } from './helpers.js';

const account = { id: 'win-bot', userId: 'win-user', token: 'fake-token', baseUrl: 'https://ilinkai.weixin.qq.com' };

function setupChannel(dir, api) {
  const channel = new WechatChannel({ dir, api });
  channel.store.set('account', account);
  channel.bridge.state.phase = 'connected';
  return channel;
}

function inbound(channel, id, atMs) {
  const message = {
    id: `${account.id}:${account.userId}:${id}`,
    sender: account.userId,
    receivedAt: new Date(atMs).toISOString(),
    text: '你好',
    attachments: [],
  };
  return channel.store.ingest([message], 'cursor', id, [[`context:${account.id}:${account.userId}`, `ctx-${id}`]]);
}

test('24 小时回复提醒：默认开启，满 23 小时发一次、跨重启不重复、网页消息不重置，新微信消息后开启下一轮', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-window-reminder-'));
  const sent = [];
  const api = { async sendText(a, text) { sent.push(text); } };
  let store = new PlatformStore(dir);
  const user = store.addUser('win-user', 'unused');
  const assistant = store.assistants(user.id)[0];
  store.activate(assistant.id, user);
  const createEngine = () => {
    const engine = new Engine(store, dir, {
      channelFactory: ({ dir: chDir }) => setupChannel(chDir, api),
      harnessFactory: () => ({ async close() {} }),
    });
    engine.wake = () => {};
    return engine;
  };
  let engine = createEngine();
  let r = await engine.runtime(assistant);
  try {
    const t0 = Date.parse('2027-01-01T00:00:00+08:00');
    // Before first WeChat message: never send.
    engine.tickSchedules(t0 + WINDOW_REMINDER_AFTER_MS + 60000);
    await until(() => !r.delivering);
    assert.equal(sent.length, 0);

    // First WeChat message arrives at t0.
    inbound(r.channel, 'm1', t0);
    assert.equal(r.channel.snapshot().replyBudget.lastInboundAt, new Date(t0).toISOString());

    // 22h59m later: not due yet; web input does not reset inbound timestamp.
    engine.submit(assistant.id, 'web ping', 'web', 'web-1');
    await until(() => !r.delivering && sent.length === 1);
    engine.tickSchedules(t0 + WINDOW_REMINDER_AFTER_MS - 60000);
    await until(() => !r.delivering);
    assert.equal(sent.length, 1);

    // At 23h00m: reminder fires once.
    engine.tickSchedules(t0 + WINDOW_REMINDER_AFTER_MS);
    await until(() => !r.delivering && sent.length === 2);
    assert.match(sent[1], /24 小时回复提醒/);
    assert.match(sent[1], /\/notify window off/);

    // Subsequent tick in the same cycle does not duplicate.
    engine.tickSchedules(t0 + WINDOW_REMINDER_AFTER_MS + 30 * 60000);
    await until(() => !r.delivering);
    assert.equal(sent.length, 2);

    // Restart still does not duplicate for the same epoch.
    await engine.close();
    store.close();
    store = new PlatformStore(dir);
    engine = createEngine();
    r = await engine.runtime(assistant);
    engine.tickSchedules(t0 + WINDOW_REMINDER_AFTER_MS + 45 * 60000);
    await until(() => !r.delivering);
    assert.equal(sent.length, 2);

    // New WeChat message starts a fresh 24h cycle.
    const t1 = t0 + WINDOW_REMINDER_AFTER_MS + 50 * 60000;
    inbound(r.channel, 'm2', t1);
    engine.tickSchedules(t1 + WINDOW_REMINDER_AFTER_MS - 1000);
    await until(() => !r.delivering);
    assert.equal(sent.length, 2);
    engine.tickSchedules(t1 + WINDOW_REMINDER_AFTER_MS + 5 * 60000);
    await until(() => !r.delivering && sent.length === 3);
    assert.match(sent[2], /24 小时回复提醒/);
  } finally {
    await engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('24 小时回复提醒与免打扰冲突时优先推送，普通回复仍保持免打扰延后', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-window-quiet-'));
  const sent = [];
  const api = { async sendText(a, text) { sent.push(text); } };
  const store = new PlatformStore(dir);
  const user = store.addUser('quiet-win', 'unused');
  const assistant = store.assistants(user.id)[0];
  store.activate(assistant.id, user);
  const engine = new Engine(store, dir, {
    channelFactory: ({ dir: chDir }) => setupChannel(chDir, api),
    harnessFactory: () => ({ async close() {} }),
  });
  engine.wake = () => {};
  const r = await engine.runtime(assistant);
  try {
    const now = Date.now();
    const minutes = (Math.floor(now / 60000) + 480) % 1440;
    const hhmm = n => `${Math.floor(((n + 1440) % 1440) / 60)}`.padStart(2, '0') + ':' + `${(n + 1440) % 60}`.padStart(2, '0');
    const t0 = now - WINDOW_REMINDER_AFTER_MS - 10 * 60000;
    inbound(r.channel, 'q1', t0);
    updateNotifications(store, assistant.id, { quiet: { start: hhmm(minutes - 60), end: hhmm(minutes + 60) }, finalOnly: true, digestMinutes: 30 });

    // Queue a normal reply notification that should stay deferred during quiet hours.
    engine.enqueueText(assistant.id, '普通回复内容', 'normal-reply-1', null, 'reply');
    await until(() => !r.delivering);
    assert.equal(sent.length, 0);

    // Tick at 23h10m (inside quiet hours): window reminder overrides quiet hours and sends immediately.
    engine.tickSchedules(now);
    await until(() => !r.delivering && sent.length === 1);
    assert.match(sent[0], /24 小时回复提醒/);
    // Normal reply remains pending in outbox until quiet hours end.
    const pending = store.deliveries(assistant.id);
    assert.equal(pending.length, 1);
    assert.equal(JSON.parse(pending[0].payload).text, '普通回复内容');
  } finally {
    await engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('边界保护：已超 24 小时不补发、额度用尽不入队、延迟期间刷新/过期/关闭均自动跳过', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-window-edges-'));
  const sent = [];
  const api = { async sendText(a, text) { sent.push(text); } };
  const store = new PlatformStore(dir);
  const user = store.addUser('edge-win', 'unused');
  const assistant = store.assistants(user.id)[0];
  store.activate(assistant.id, user);
  const engine = new Engine(store, dir, {
    channelFactory: ({ dir: chDir }) => setupChannel(chDir, api),
    harnessFactory: () => ({ async close() {} }),
  });
  engine.wake = () => {};
  const r = await engine.runtime(assistant);
  try {
    const t0 = Date.parse('2027-01-01T00:00:00+08:00');
    inbound(r.channel, 'expired-1', t0);

    // Already >= 24h: do not send stale reminder.
    engine.tickSchedules(t0 + WINDOW_MS);
    await until(() => !r.delivering);
    assert.equal(sent.length, 0);

    // Quota exhausted (remaining === 0): skip reminder.
    const t1 = t0 + WINDOW_MS + 60000;
    inbound(r.channel, 'quota-1', t1);
    for (let i = 0; i < 10; i++) engine.enqueueText(assistant.id, `msg ${i}`, `q:${i}`);
    await until(() => !r.delivering && sent.length === 10);
    assert.equal(r.channel.snapshot().replyBudget.remaining, 0);
    engine.tickSchedules(t1 + WINDOW_REMINDER_AFTER_MS + 1000);
    await until(() => !r.delivering);
    assert.equal(sent.length, 10);
    assert.equal(store.deliveries(assistant.id).length, 0);

    // Queued window reminder becomes stale when user sends a new WeChat message before delivery.
    const t2 = t1 + 2 * WINDOW_MS;
    inbound(r.channel, 'stale-1', t2);
    const epoch2 = r.channel.snapshot().replyBudget.epoch;
    store.queueDelivery(randomUUID(), assistant.id, {
      text: 'stale reminder',
      binding: { accountId: account.id, userId: account.userId },
      notice: 'window',
      windowAccountId: account.id,
      windowEpoch: epoch2,
      windowExpiresAt: t2 + WINDOW_MS,
    });
    inbound(r.channel, 'stale-2', t2 + WINDOW_REMINDER_AFTER_MS + 1000);
    engine.deliver(assistant.id, t2 + WINDOW_REMINDER_AFTER_MS + 2000);
    await until(() => !r.delivering);
    assert.equal(sent.length, 10);
    assert.equal(store.deliveries(assistant.id).length, 0);

    // Queued window reminder expires before delivery -> skipped.
    const epoch3 = r.channel.snapshot().replyBudget.epoch;
    const t3 = Date.parse(r.channel.snapshot().replyBudget.lastInboundAt);
    store.queueDelivery(randomUUID(), assistant.id, {
      text: 'expired queued reminder',
      binding: { accountId: account.id, userId: account.userId },
      notice: 'window',
      windowAccountId: account.id,
      windowEpoch: epoch3,
      windowExpiresAt: t3 + WINDOW_MS,
    });
    engine.deliver(assistant.id, t3 + WINDOW_MS + 1000);
    await until(() => !r.delivering);
    assert.equal(sent.length, 10);
    assert.equal(store.deliveries(assistant.id).length, 0);

    // Disabling windowReminder cancels pending window outbox items immediately.
    const pendingId = randomUUID();
    store.queueDelivery(pendingId, assistant.id, {
      text: 'pending reminder to cancel',
      binding: { accountId: account.id, userId: account.userId },
      notice: 'window',
      windowAccountId: account.id,
      windowEpoch: epoch3,
      windowExpiresAt: t3 + WINDOW_MS,
    });
    updateNotifications(store, assistant.id, { windowReminder: false });
    assert.equal(store.delivery(pendingId).state, 'skipped');
  } finally {
    await engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('设置开关：支持 /notify window on|off 和网页 API 开关，兼容旧偏好并跨重启保存', async () => {
  const f = await fixture();
  const post = (c, id, text) => c.request(`/api/assistants/${id}/messages`, { text, requestId: randomUUID() });
  try {
    const c = await register(f), id = await create(c);
    const b = await register(f, 'bob'), bid = await create(b);

    // Legacy saved settings without windowReminder default to true.
    f.app.store.set(`notifications:${id}`, { quiet: null, finalOnly: false, digestMinutes: 0 });
    assert.equal(notificationPreferences(f.app.store, id).windowReminder, true);
    assert.equal((await c.request(`/api/assistants/${id}/notifications`)).data.windowReminder, true);

    // Toggle off via /notify window off.
    const offReply = (await post(c, id, '/notify window off')).data.reply.text;
    assert.match(offReply, /24 小时回复提醒：关闭/);
    assert.equal(notificationPreferences(f.app.store, id).windowReminder, false);
    assert.equal(notificationPreferences(f.app.store, bid).windowReminder, true);

    // Persists across restart.
    await f.restart();
    assert.equal(notificationPreferences(f.app.store, id).windowReminder, false);

    // Toggle on via API; reject non-boolean and cross-user.
    assert.equal((await c.request(`/api/assistants/${id}/notifications`, { windowReminder: 'yes' })).status, 400);
    assert.equal((await b.request(`/api/assistants/${id}/notifications`, { windowReminder: true })).status, 404);
    assert.equal((await c.request(`/api/assistants/${id}/notifications`, { windowReminder: true })).status, 200);
    assert.equal(notificationPreferences(f.app.store, id).windowReminder, true);
    assert.match((await post(c, id, '/notify')).data.reply.text, /24 小时回复提醒：开启/);
  } finally {
    await f.close();
  }
});
