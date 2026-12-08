import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Weixin, trustedBase, trustedMediaUrl, isStaleContextError } from '../src/weixin.js';
import { Store } from '../src/store.js';
import { Bridge } from '../src/bridge.js';
import { downloadMedia, prepareVoiceAudio, pcmToWav } from '../src/media.js';
import { resolvePartialQuote } from '../src/quote-index.js';
import { normalizeAttachments } from '../src/platform/attachments.js';
import { WechatChannel } from '../src/platform/adapters/wechat.js';

async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await delay(10);
  }
  assert.fail('condition timed out');
}

function encryptMedia(raw) {
  const key = randomBytes(16);
  const cipher = createCipheriv('aes-128-ecb', key, null);
  const encrypted = Buffer.concat([cipher.update(raw), cipher.final()]);
  return {
    encrypted,
    encodedKey: Buffer.from(key.toString('hex')).toString('base64'),
  };
}

test('国际服 *.wechat.com 域名校验与 EdgeOne HTTP 524 空闲长轮询容错', async () => {
  assert.equal(trustedBase('https://ilinkai.wechat.com'), 'https://ilinkai.wechat.com');
  assert.equal(trustedBase('https://sg.ilinkai.wechat.com:443/'), 'https://sg.ilinkai.wechat.com');
  assert.equal(trustedBase('https://sh.ilinkai.weixin.qq.com'), 'https://sh.ilinkai.weixin.qq.com');
  assert.throws(() => trustedBase('https://ilinkai.wechat.com.evil.example'));
  assert.throws(() => trustedBase('https://evil-wechat.com'));
  assert.throws(() => trustedBase('https://ilinkai.wechat.com/extra'));
  assert.throws(() => trustedBase('https://ilinkai.wechat.com?x=1'));
  assert.throws(() => trustedBase('https://user:pass@ilinkai.wechat.com'));
  assert.equal(trustedMediaUrl('https://novac2c.cdn.wechat.com/c2c/download?a=1').hostname, 'novac2c.cdn.wechat.com');
  assert.throws(() => trustedMediaUrl('https://cdn.wechat.com.evil.example/c2c/download'));

  let clock = 1000;
  let mode = 'slow-524';
  const api = new Weixin({
    baseUrl: 'https://ilinkai.wechat.com',
    minEdgePollWaitMs: 10000,
    now: () => clock,
    fetchImpl: async () => {
      clock += mode === 'slow-524' ? 12000 : 500;
      return new Response('', { status: 524 });
    },
  });
  const account = { id: 'bot', userId: 'owner', token: 'tok', baseUrl: 'https://ilinkai.wechat.com' };
  const idleUpdates = await api.updates(account, 'cur-1', new AbortController().signal);
  assert.deepEqual(idleUpdates, { ret: 0, msgs: [] });
  const idleStatus = await api.status('https://ilinkai.wechat.com', 'qr-1', new AbortController().signal);
  assert.deepEqual(idleStatus, { status: 'wait' });

  mode = 'fast-524';
  await assert.rejects(() => api.updates(account, 'cur-1', new AbortController().signal), /HTTP 524/);
  await assert.rejects(() => api.status('https://ilinkai.wechat.com', 'qr-1', new AbortController().signal), /HTTP 524/);
});

test('重绑携带历史 local_token_list 及 notifystart/notifystop 生命周期上报', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-tokens-'));
  const store = new Store(dir);
  const qrBodies = [];
  let starts = 0, stops = 0, loginCount = 0;
  const api = new Weixin({
    fetchImpl: async (url, options) => {
      const path = url.pathname;
      if (path.endsWith('/get_bot_qrcode')) {
        qrBodies.push(JSON.parse(options.body));
        return Response.json({ qrcode: `qr-${++loginCount}`, qrcode_img_content: 'https://ilinkai.weixin.qq.com/scan' });
      }
      if (path.endsWith('/get_qrcode_status')) {
        return Response.json({
          status: 'confirmed',
          bot_token: `bot-token-${loginCount}`,
          ilink_bot_id: 'bot',
          ilink_user_id: 'owner',
          baseurl: 'https://ilinkai.wechat.com',
        });
      }
      if (path.endsWith('/notifystart')) { starts++; return new Response(''); }
      if (path.endsWith('/notifystop')) { stops++; return new Response(''); }
      if (path.endsWith('/getupdates')) {
        await delay(10, undefined, { signal: options.signal });
        return Response.json({ msgs: [] });
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  const bridge = new Bridge(store, api, dir, { pollDelay: 10, retryDelay: 10 });
  try {
    await bridge.login();
    await until(() => bridge.state.phase === 'connected');
    assert.deepEqual(qrBodies[0], { local_token_list: [] });
    assert.equal(starts, 1);

    bridge.logout();
    await until(() => stops === 1);

    await bridge.login();
    await until(() => bridge.state.phase === 'connected');
    assert.deepEqual(qrBodies[1], { local_token_list: ['bot-token-1'] });
    assert.equal(starts, 2);

    await bridge.close();
    assert.equal(stops, 2);
  } finally {
    await bridge.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ret=-2 上下文失效时仅在存在更新的 context_token 时自动刷新重试一次', async () => {
  assert.equal(isStaleContextError({ code: -2, errmsg: 'prepare failed' }), true);
  assert.equal(isStaleContextError({ code: -2, errmsg: '' }), true);
  assert.equal(isStaleContextError({ code: -2, errmsg: 'rate limited' }), false);
  assert.equal(isStaleContextError({ code: -1, errmsg: 'prepare failed' }), false);

  const dir = await mkdtemp(join(tmpdir(), 'wxbot-stale-ctx-'));
  const store = new Store(dir);
  const account = { id: 'bot', userId: 'owner', token: 'tok', baseUrl: 'https://ilinkai.weixin.qq.com' };
  store.set('account', account);
  store.set('paused', true);
  store.set('context:bot:owner', 'ctx-old');

  const sentContexts = [];
  let attempt = 0;
  const api = new Weixin({
    onSendResult: () => {},
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      sentContexts.push({ ctx: body.msg.context_token, clientId: body.msg.client_id });
      attempt++;
      if (attempt === 1) {
        // Simulate a newer inbound message updating context_token while the first send failed with ret=-2.
        store.set('context:bot:owner', 'ctx-new');
        return Response.json({ ret: -2, errmsg: 'prepare failed' });
      }
      if (attempt === 2) return Response.json({ message_id: 'srv-retried-ok' });
      return Response.json({ ret: -2, errmsg: 'prepare failed' });
    },
  });
  const bridge = new Bridge(store, api, dir, { pollDelay: 10 });
  try {
    await bridge.init();
    const id1 = randomUUID();
    const res1 = await bridge.send('自动刷新重试成功', id1);
    assert.equal(res1.status, 'sent');
    assert.equal(sentContexts.length, 2);
    assert.equal(sentContexts[0].ctx, 'ctx-old');
    assert.equal(sentContexts[1].ctx, 'ctx-new');
    assert.equal(sentContexts[0].clientId, sentContexts[1].clientId);

    // Without a newer context_token, ret=-2 must NOT blindly retry.
    const id2 = randomUUID();
    const res2 = await bridge.send('无新上下文不重试', id2);
    assert.equal(res2.status, 'failed');
    assert.equal(sentContexts.length, 3);
  } finally {
    await bridge.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('无转写语音格式识别、PCM 自动封装 WAV 头及国际服 CDN 下载', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-voice-'));
  try {
    const rawPcm = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]);
    const wav = pcmToWav(rawPcm, 16000, 16);
    assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.deepEqual(wav.subarray(44), rawPcm);

    const { encrypted, encodedKey } = encryptMedia(rawPcm);
    const voiceItem = {
      type: 3,
      voice_item: {
        encode_type: 1,
        sample_rate: 16000,
        bits_per_sample: 16,
        media: { full_url: 'https://novac2c.cdn.wechat.com/c2c/download?k=1', aes_key: encodedKey },
      },
    };
    const downloaded = await downloadMedia(voiceItem, dir, new AbortController().signal, async () => new Response(encrypted));
    assert.equal(downloaded.error, undefined);
    assert.equal(downloaded.name, '语音.wav');
    assert.equal(downloaded.mime, 'audio/wav');
    const diskBytes = await readFile(join(dir, 'media', downloaded.id));
    assert.equal(diskBytes.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.deepEqual(diskBytes.subarray(44), rawPcm);

    assert.deepEqual(prepareVoiceAudio({}, Buffer.from('\x02#!SILK_V3abc', 'binary')).mime, 'audio/silk');
    assert.deepEqual(prepareVoiceAudio({}, Buffer.from('#!AMR\nabc', 'ascii')).ext, '.amr');
    assert.deepEqual(prepareVoiceAudio({}, Buffer.from('OggS1234', 'ascii')).ext, '.ogg');
    assert.deepEqual(prepareVoiceAudio({}, Buffer.from('ID3\x03\x00', 'binary')).ext, '.mp3');
    assert.deepEqual(prepareVoiceAudio({}, Buffer.from('\x00\x00\x00\x18ftypM4A ', 'binary')).ext, '.m4a');

    const normalized = normalizeAttachments([downloaded]);
    assert.equal(normalized[0].mime, 'audio/wav');
    assert.equal(normalized[0].kind, 'voice');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('引用索引还原 svr_id、局部划词 partial_text、机器人历史回复及平台渠道透传', async () => {
  const full = '第一段 alpha 关键结论 beta，第二段 alpha 其它内容 beta。';
  const target = 'alpha 其它内容 beta';
  const md5 = createHash('md5').update(target, 'utf8').digest('hex');
  const resolved = resolvePartialQuote(full, { start: 'alpha', end: 'beta', startIndex: 1, endIndex: 1, quoteMd5: md5 });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.text, target);

  const dir = await mkdtemp(join(tmpdir(), 'wxbot-quote-'));
  let batch = 0;
  const received = [];
  const api = {
    baseUrl: 'https://ilinkai.weixin.qq.com',
    async qr() { return { qrcode: 'q', qrcode_img_content: 'https://ilinkai.weixin.qq.com/q' }; },
    async status() { return { status: 'confirmed', bot_token: 'tok', ilink_bot_id: 'bot', ilink_user_id: 'owner' }; },
    async updates(a, cursor, signal) {
      await delay(10, undefined, { signal });
      batch++;
      if (batch === 1) {
        return {
          get_updates_buf: 'c1',
          msgs: [{
            message_id: '9007199254741001',
            message_type: 1,
            message_state: 2,
            from_user_id: 'owner',
            context_token: 'ctx-1',
            item_list: [{ type: 1, text_item: { text: full } }],
          }],
        };
      }
      if (batch === 2) {
        return {
          get_updates_buf: 'c2',
          msgs: [{
            message_id: '9007199254741002',
            message_type: 1,
            message_state: 2,
            from_user_id: 'owner',
            context_token: 'ctx-2',
            item_list: [{
              type: 1,
              text_item: { text: '只看这句' },
              ref_msg: {
                svr_id: '9007199254741001',
                partial_text: { start: 'alpha', end: 'beta', startindex: 1, endindex: 1, quotemd5: md5 },
              },
            }],
          }],
        };
      }
      if (batch === 4) {
        return {
          get_updates_buf: 'c4',
          msgs: [{
            message_id: '9007199254741003',
            message_type: 1,
            message_state: 2,
            from_user_id: 'owner',
            context_token: 'ctx-3',
            item_list: [
              { type: 3, voice_item: { text: '语音转写正文' } },
              { type: 1, text_item: { text: '追问机器人回复' }, ref_msg: { svr_id: 'bot-reply-77' } },
            ],
          }],
        };
      }
      return { get_updates_buf: cursor, msgs: [] };
    },
    async sendText() { return { message_id: 'bot-reply-77' }; },
  };
  const channel = new WechatChannel({ dir, api, bridgeOptions: { pollDelay: 10 } });
  channel.on('input', m => received.push(m));
  try {
    await channel.start();
    await channel.login();
    await until(() => received.length === 2);
    assert.equal(received[1].text, `引用消息：\n${target}\n\n只看这句`);

    const sendRes = await channel.send('这是机器人之前的回答', randomUUID(), { accountId: 'bot', userId: 'owner' });
    assert.equal(sendRes.status, 'sent');

    await until(() => received.length === 3);
    assert.equal(received[2].text, '引用消息：\n这是机器人之前的回答\n\n语音转写正文\n追问机器人回复');
    assert.equal(received[2].attachments.length, 0);

    // TTL pruning check: 8 days expires media summary while keeping text; 31 days expires text too.
    const now = Date.now();
    channel.store.putQuote('scope-ttl', 'm-ttl', { text: '保留文本', media: [{ kind: 'image', name: 'a.png', size: 123 }] }, now);
    assert.match(channel.store.lookupQuote('scope-ttl', 'm-ttl', now + 8 * 24 * 3600 * 1000), /^保留文本$/);
    assert.equal(channel.store.lookupQuote('scope-ttl', 'm-ttl', now + 31 * 24 * 3600 * 1000), '');

    await channel.disconnect();
    assert.equal(channel.store.lookupQuote('scope-ttl', 'm-ttl', now), '');
  } finally {
    await channel.close();
    await rm(dir, { recursive: true, force: true });
  }
});
