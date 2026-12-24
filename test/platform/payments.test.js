import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { fixture, register, create, until, mocks } from './helpers.js';
import {
  AlipayClient,
  buildSignContent,
  signRsa2,
  verifyRsa2,
  formatFenToYuan,
  parseYuanToFen,
} from '../../src/platform/alipay.js';

function makeRsaKeys() {
  const appKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const alipayKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { appKeys, alipayKeys };
}

function makeSignedAlipayResponse(responseKey, payloadObj, alipayPrivateKey) {
  const nodeJson = JSON.stringify(payloadObj);
  const sign = signRsa2(nodeJson, alipayPrivateKey);
  return `{"${responseKey}":${nodeJson},"sign":${JSON.stringify(sign)}}`;
}

function makeSignedNotifyBody(params, alipayPrivateKey) {
  const sign = signRsa2(buildSignContent(params, { excludeSignType: true }), alipayPrivateKey);
  return new URLSearchParams({ ...params, sign_type: 'RSA2', sign }).toString();
}

test('AlipayClient: RSA2 加签验签、多端下单路由与查单/关单/回调校验', async () => {
  const { appKeys, alipayKeys } = makeRsaKeys();
  assert.equal(formatFenToYuan(2900), '29.00');
  assert.equal(formatFenToYuan(990), '9.90');
  assert.equal(parseYuanToFen('29.00'), 2900);
  assert.equal(parseYuanToFen('9.9'), 990);
  assert.equal(parseYuanToFen('-1'), null);

  let mode = 'precreate_ok';
  let queryState = 'NOT_EXIST';
  const calls = [];

  const mockFetch = async (_url, init) => {
    const form = new URLSearchParams(init.body);
    const params = Object.fromEntries(form.entries());
    // Verify outgoing request was validly signed with App Private Key
    const content = buildSignContent(params, { excludeSignType: false });
    assert.equal(verifyRsa2(content, params.sign, appKeys.publicKey), true);
    calls.push(params.method);

    if (params.method === 'alipay.trade.precreate') {
      if (mode === 'precreate_fail') {
        return new Response(makeSignedAlipayResponse('alipay_trade_precreate_response', {
          code: '40004',
          msg: 'Business Failed',
          sub_code: 'ACQ.ACCESS_FORBIDDEN',
          sub_msg: '无权限使用当面付',
        }, alipayKeys.privateKey), { status: 200 });
      }
      const biz = JSON.parse(params.biz_content);
      return new Response(makeSignedAlipayResponse('alipay_trade_precreate_response', {
        code: '10000',
        msg: 'Success',
        out_trade_no: biz.out_trade_no,
        qr_code: `https://qr.alipay.com/bax_${biz.out_trade_no}`,
      }, alipayKeys.privateKey), { status: 200 });
    }

    if (params.method === 'alipay.trade.query') {
      const biz = JSON.parse(params.biz_content);
      if (queryState === 'NOT_EXIST') {
        return new Response(makeSignedAlipayResponse('alipay_trade_query_response', {
          code: '40004',
          msg: 'Business Failed',
          sub_code: 'ACQ.TRADE_NOT_EXIST',
          sub_msg: '交易不存在',
        }, alipayKeys.privateKey), { status: 200 });
      }
      return new Response(makeSignedAlipayResponse('alipay_trade_query_response', {
        code: '10000',
        msg: 'Success',
        out_trade_no: biz.out_trade_no,
        trade_no: '202612242200140001',
        trade_status: queryState,
        total_amount: '29.00',
        send_pay_date: '2026-12-24 18:00:00',
      }, alipayKeys.privateKey), { status: 200 });
    }

    if (params.method === 'alipay.trade.close') {
      return new Response(makeSignedAlipayResponse('alipay_trade_close_response', {
        code: '10000',
        msg: 'Success',
      }, alipayKeys.privateKey), { status: 200 });
    }

    throw new Error(`unexpected method ${params.method}`);
  };

  const client = new AlipayClient({
    appId: '2021000123456789',
    privateKey: appKeys.privateKey,
    alipayPublicKey: alipayKeys.publicKey,
    notifyUrl: 'https://wxbot.example.com/api/payments/alipay/notify',
    returnUrl: 'https://wxbot.example.com/billing',
    paymentMode: 'auto',
    mobilePrecreateDeepLink: true,
  }, { fetchImpl: mockFetch });

  assert.equal(client.configured, true);

  // Desktop default -> precreate QR + deepLink
  const desktop = await client.createPayment({ orderId: 'WX001', amountFen: 2900, subject: 'Pro', isMobile: false });
  assert.equal(desktop.payMode, 'qrcode');
  assert.equal(desktop.qrCode, 'https://qr.alipay.com/bax_WX001');
  assert.equal(desktop.payUrl, null);
  assert.match(desktop.deepLink, /^alipays:\/\/platformapi\/startapp\?saId=10000007&qrcode=/);

  // Desktop fallback to page.pay when precreate fails in auto mode
  mode = 'precreate_fail';
  const fallback = await client.createPayment({ orderId: 'WX002', amountFen: 2900, subject: 'Pro', isMobile: false });
  assert.equal(fallback.payMode, 'redirect');
  assert.equal(fallback.qrCode, null);
  assert.match(fallback.payUrl, /alipay\.trade\.page\.pay/);

  // Mobile with mobilePrecreateDeepLink=false -> wap.pay
  const wapClient = new AlipayClient({
    appId: '2021000123456789',
    privateKey: appKeys.privateKey,
    alipayPublicKey: alipayKeys.publicKey,
    paymentMode: 'auto',
    mobilePrecreateDeepLink: false,
  }, { fetchImpl: mockFetch });
  const mobileWap = await wapClient.createPayment({ orderId: 'WX003', amountFen: 990, subject: 'Lite', isMobile: true });
  assert.equal(mobileWap.payMode, 'redirect');
  assert.match(mobileWap.payUrl, /alipay\.trade\.wap\.pay/);

  // QueryOrder: TRADE_NOT_EXIST -> PENDING; TRADE_SUCCESS -> PAID
  const q1 = await client.queryOrder('WX001');
  assert.equal(q1.status, 'PENDING');
  queryState = 'TRADE_SUCCESS';
  const q2 = await client.queryOrder('WX001');
  assert.equal(q2.status, 'PAID');
  assert.equal(q2.amountFen, 2900);
  assert.equal(q2.tradeNo, '202612242200140001');

  // VerifyNotification: valid, tampered, wrong app_id
  const validBody = makeSignedNotifyBody({
    app_id: '2021000123456789',
    out_trade_no: 'WX001',
    trade_no: '202612242200140001',
    trade_status: 'TRADE_SUCCESS',
    total_amount: '29.00',
  }, alipayKeys.privateKey);
  const verified = client.verifyNotification(validBody);
  assert.equal(verified.status, 'PAID');
  assert.equal(verified.orderId, 'WX001');
  assert.equal(verified.amountFen, 2900);

  const tampered = validBody.replace('total_amount=29.00', 'total_amount=0.01');
  assert.throws(() => client.verifyNotification(tampered), /签名校验失败/);

  const wrongApp = makeSignedNotifyBody({
    app_id: '9999999999',
    out_trade_no: 'WX001',
    trade_no: '202612242200140001',
    trade_status: 'TRADE_SUCCESS',
    total_amount: '29.00',
  }, alipayKeys.privateKey);
  assert.throws(() => client.verifyNotification(wrongApp), /app_id 不匹配/);
});

test('端到端：开启计费后余额扣减、双端拦截、支付宝扫码/回调幂等入账、主动查单与解锁恢复', async () => {
  const { appKeys, alipayKeys } = makeRsaKeys();
  const orderUpstreamStatus = new Map();

  const mockFetch = async (_url, init) => {
    const params = Object.fromEntries(new URLSearchParams(init.body).entries());
    const biz = JSON.parse(params.biz_content);
    if (params.method === 'alipay.trade.precreate') {
      orderUpstreamStatus.set(biz.out_trade_no, { status: 'NOT_EXIST', amount: biz.total_amount });
      return new Response(makeSignedAlipayResponse('alipay_trade_precreate_response', {
        code: '10000',
        msg: 'Success',
        out_trade_no: biz.out_trade_no,
        qr_code: `https://qr.alipay.com/test_${biz.out_trade_no}`,
      }, alipayKeys.privateKey), { status: 200 });
    }
    if (params.method === 'alipay.trade.query') {
      const st = orderUpstreamStatus.get(biz.out_trade_no);
      if (!st || st.status === 'NOT_EXIST') {
        return new Response(makeSignedAlipayResponse('alipay_trade_query_response', {
          code: '40004',
          msg: 'Business Failed',
          sub_code: 'ACQ.TRADE_NOT_EXIST',
          sub_msg: '交易不存在',
        }, alipayKeys.privateKey), { status: 200 });
      }
      return new Response(makeSignedAlipayResponse('alipay_trade_query_response', {
        code: '10000',
        msg: 'Success',
        out_trade_no: biz.out_trade_no,
        trade_no: `ALI_${biz.out_trade_no}`,
        trade_status: st.status,
        total_amount: st.amount,
      }, alipayKeys.privateKey), { status: 200 });
    }
    if (params.method === 'alipay.trade.close') {
      return new Response(makeSignedAlipayResponse('alipay_trade_close_response', {
        code: '10000',
        msg: 'Success',
      }, alipayKeys.privateKey), { status: 200 });
    }
    throw new Error(`unexpected method ${params.method}`);
  };

  const alipay = new AlipayClient({
    appId: '2021000999888777',
    privateKey: appKeys.privateKey,
    alipayPublicKey: alipayKeys.publicKey,
    paymentMode: 'auto',
    mobilePrecreateDeepLink: true,
  }, { fetchImpl: mockFetch });

  const customFake = mocks();
  const f = await fixture({
    publicUrl: 'https://wxbot.example.com',
    engineOptions: {
      channelFactory: customFake.options.channelFactory,
      paymentOptions: { alipay },
      harnessFactory: () => ({
        kind: 'codex',
        model: 'gpt-6.3-astra',
        async prepare() { return { threadId: 't-pay-1' }; },
        async run({ onEvent }) {
          onEvent({ type: 'message', itemId: 'item-1', text: '收到并处理完成' });
          return {
            text: '收到并处理完成',
            harness: 'codex',
            model: 'gpt-6.3-astra',
            // 440 credits (> 300 initial grant -> brings balance to -140)
            usage: { inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000, totalTokens: 332000 },
          };
        },
        async interrupt() {},
        async close() {},
      }),
    },
  });

  try {
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });
    const alice = await register(f, 'alicepay');
    const aid = await create(alice, 'Alice支付助手');
    const runtime = f.app.engine.runtimes.get(aid);
    await runtime.channel.pair();

    // Guest cannot create payment orders
    const guest = f.client();
    await guest.request('/api/guest', {});
    const guestPay = await guest.request('/api/payments/orders', { planId: 'pack_lite' });
    assert.equal(guestPay.status, 403);
    assert.equal(guestPay.data.code, 'GUEST_BIND_REQUIRED');

    // Non-admin cannot access admin payment APIs
    assert.equal((await alice.request('/api/admin/payments/overview')).status, 403);

    // Admin enables enforced billing mode
    const cfgRes = await admin.request('/api/admin/payments/config', { billingMode: 'enforced', freeGrantCredits: 300 });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.data.billingMode, 'enforced');

    // Alice starts with 300 free grant credits
    let summary = await alice.request('/api/payments/summary');
    assert.equal(summary.status, 200);
    assert.equal(summary.data.wallet.balance, 300);
    assert.equal(summary.data.wallet.blocked, false);

    // Turn 1 succeeds and deducts 440 credits -> balance becomes -140
    const m1 = await alice.request(`/api/assistants/${aid}/messages`, { text: '帮我分析一下' });
    assert.equal(m1.status, 202);
    await until(async () => (await alice.request(`/api/assistants/${aid}`)).data.assistant.wallet.balance === -140);

    const snapBlocked = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(snapBlocked.wallet.blocked, true);

    // Turn 2 via Web is blocked with 402 INSUFFICIENT_CREDITS
    const m2 = await alice.request(`/api/assistants/${aid}/messages`, { text: '继续问一个问题' });
    assert.equal(m2.status, 402);
    assert.equal(m2.data.code, 'INSUFFICIENT_CREDITS');

    // Commands like /pay and /usage still work when blocked
    const payCmd = await alice.request(`/api/assistants/${aid}/messages`, { text: '/pay' });
    assert.equal(payCmd.status, 202);
    assert.match(payCmd.data.reply.text, /点数钱包与充值/);
    assert.match(payCmd.data.reply.text, /https:\/\/wxbot\.example\.com\/billing\?billing_token=/);

    // Turn via WeChat when blocked replies with a scoped billing link
    runtime.channel.input('微信里再发一句', 'wx-blocked-1');
    await until(() => customFake.sent.some(item => item.text.includes('/billing?billing_token=')));
    const noticeMsg = customFake.sent.find(item => item.text.includes('/billing?billing_token=')).text;
    const tokenMatch = noticeMsg.match(/billing_token=([A-Za-z0-9_-]+)/);
    assert.ok(tokenMatch, 'WeChat block notice should include scoped billing_token');
    const billingToken = tokenMatch[1];

    // Open scoped checkout session WITHOUT logging in (simulates mobile browser from WeChat)
    const anon = f.client();
    const tokenSession = await anon.request(`/api/payments/token-session?token=${encodeURIComponent(billingToken)}`);
    assert.equal(tokenSession.status, 200);
    assert.equal(tokenSession.data.valid, true);
    assert.equal(tokenSession.data.wallet.balance, -140);

    // Create Alipay order using scoped token
    const orderRes = await anon.request('/api/payments/token-orders', { token: billingToken, planId: 'pack_pro', isMobile: false });
    assert.equal(orderRes.status, 201);
    const order = orderRes.data.order;
    assert.equal(order.status, 'PENDING');
    assert.equal(order.amountFen, 2900);
    assert.equal(order.credits, 3000);
    assert.match(order.qrDataUrl, /^data:image\/png;base64,/);

    // Forged Alipay webhook (no x-wxbot-platform header) -> 400 failure
    const badNotify = await fetch(`${f.base}/api/payments/alipay/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'out_trade_no=' + order.id + '&trade_status=TRADE_SUCCESS&total_amount=29.00&sign_type=RSA2&sign=invalid',
    });
    assert.equal(badNotify.status, 400);
    assert.equal(await badNotify.text(), 'failure');

    // Valid Alipay webhook -> 200 success & atomic credit fulfillment (-140 + 3000 = 2860)
    const validNotifyBody = makeSignedNotifyBody({
      app_id: '2021000999888777',
      out_trade_no: order.id,
      trade_no: '202612242200149999',
      trade_status: 'TRADE_SUCCESS',
      total_amount: '29.00',
      gmt_payment: '2026-12-24 18:10:00',
    }, alipayKeys.privateKey);
    const okNotify = await fetch(`${f.base}/api/payments/alipay/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: validNotifyBody,
    });
    assert.equal(okNotify.status, 200);
    assert.equal(await okNotify.text(), 'success');

    // Duplicate webhook replay -> still 200 success, MUST NOT double credit
    const replayNotify = await fetch(`${f.base}/api/payments/alipay/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: validNotifyBody,
    });
    assert.equal(replayNotify.status, 200);
    assert.equal(await replayNotify.text(), 'success');

    // Unknown order notify -> 200 success (stops Alipay 24h retries)
    const unknownNotify = await fetch(`${f.base}/api/payments/alipay/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: makeSignedNotifyBody({
        app_id: '2021000999888777',
        out_trade_no: 'WX_UNKNOWN_999',
        trade_no: '202612242200140000',
        trade_status: 'TRADE_SUCCESS',
        total_amount: '9.90',
      }, alipayKeys.privateKey),
    });
    assert.equal(unknownNotify.status, 200);
    assert.equal(await unknownNotify.text(), 'success');

    // Wallet unlocked and WeChat received topup confirmation!
    summary = await alice.request('/api/payments/summary');
    assert.equal(summary.data.wallet.balance, 2860);
    assert.equal(summary.data.wallet.totalRecharged, 3000);
    assert.equal(summary.data.wallet.blocked, false);
    await until(() => customFake.sent.some(item => item.text.includes('支付宝充值已到账')));

    // Chat is immediately unlocked!
    const m3 = await alice.request(`/api/assistants/${aid}/messages`, { text: '充值后继续聊天' });
    assert.equal(m3.status, 202);
    await until(async () => (await alice.request(`/api/assistants/${aid}`)).data.assistant.wallet.balance === 2420);

    // Test active QueryOrder fallback + cancel guard (user paid upstream before cancel)
    const order2Res = await alice.request('/api/payments/orders', { planId: 'pack_lite', isMobile: false });
    assert.equal(order2Res.status, 201);
    const order2Id = order2Res.data.order.id;
    orderUpstreamStatus.set(order2Id, { status: 'TRADE_SUCCESS', amount: '9.90' });
    const cancelRes = await alice.request(`/api/payments/orders/${order2Id}/cancel`, {});
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.paidInsteadOfCancelled, true);
    assert.equal(cancelRes.data.order.status, 'COMPLETED');
    assert.equal(cancelRes.data.wallet.balance, 3420);

    // Admin overview & manual adjust
    const adminOverview = await admin.request('/api/admin/payments/overview');
    assert.equal(adminOverview.status, 200);
    assert.equal(adminOverview.data.stats.completedOrders, 2);
    assert.equal(adminOverview.data.stats.revenueFen, 3890);

    const aliceUser = f.app.store.userByName('alicepay');

    // Scheduled agent task blocked when balance <= 0, while reminder task still runs
    await admin.request(`/api/admin/payments/users/${aliceUser.id}/adjust`, { delta: -3420, note: '清零测试定时拦截' });
    assert.equal((await alice.request('/api/payments/summary')).data.wallet.balance, 0);
    const pastAt = new Date(Date.now() + 60_000).toISOString();
    const agentTask = (await alice.request(`/api/assistants/${aid}/schedules`, {
      action: 'add', requestId: 'req-sched-agent', name: '智能定时', prompt: '查询天气', mode: 'agent', spec: { type: 'once', at: pastAt },
    })).data.task;
    const remindTask = (await alice.request(`/api/assistants/${aid}/schedules`, {
      action: 'add', requestId: 'req-sched-remind', name: '喝水提醒', prompt: '该喝水了', mode: 'reminder', spec: { type: 'once', at: pastAt },
    })).data.task;
    const dueNow = Date.now() + 120_000;
    f.app.engine.tickSchedules(dueNow);
    await until(() => customFake.sent.some(item => item.text.includes('该喝水了')));
    const agentJobCount = f.app.store.db.prepare('SELECT COUNT(*) n FROM jobs WHERE schedule_id=?').get(agentTask.id).n;
    const remindJobCount = f.app.store.db.prepare('SELECT COUNT(*) n FROM jobs WHERE schedule_id=?').get(remindTask.id).n;
    assert.equal(agentJobCount, 0, 'blocked user agent schedule should not enqueue');
    assert.equal(remindJobCount, 1, 'lightweight reminder schedule should still run');

    const adj = await admin.request(`/api/admin/payments/users/${aliceUser.id}/adjust`, { delta: 500, note: '活动赠送', exempt: true });
    assert.equal(adj.status, 200);
    assert.equal(adj.data.wallet.balance, 500);
    assert.equal(adj.data.wallet.exempt, true);
  } finally {
    await f.close();
  }
});

test('闲鱼兑换码全流程：批量生码导出、微信/网页/免登链接核销、吊销、闲鱼引导配置与动态取卡 API', async () => {
  const customFake = mocks();
  const fulfillSecret = 'test-fulfill-secret-token-xyz-999';
  const f = await fixture({
    publicUrl: 'https://wxbot.example.com',
    engineOptions: {
      channelFactory: customFake.options.channelFactory,
      paymentOptions: {
        env: { ...process.env, PLATFORM_FULFILL_TOKEN: fulfillSecret },
      },
      harnessFactory: () => ({
        kind: 'codex',
        model: 'gpt-6.3-astra',
        async prepare() { return { threadId: 't-xy-1' }; },
        async run({ onEvent }) {
          onEvent({ type: 'message', itemId: 'xy-item-1', text: '处理完成' });
          return {
            text: '处理完成',
            harness: 'codex',
            model: 'gpt-6.3-astra',
            usage: { inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000, totalTokens: 332000 },
          };
        },
        async interrupt() {},
        async close() {},
      }),
    },
  });

  try {
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });
    const bob = await register(f, 'bobxy');
    const aid = await create(bob, 'Bob闲鱼助手');
    const runtime = f.app.engine.runtimes.get(aid);
    await runtime.channel.pair();

    // Admin configures Xianyu store guide and enables enforced mode
    const xySave = await admin.request('/api/admin/payments/xianyu', {
      enabled: true,
      storeUrl: 'https://m.tb.cn/h.xianyu-test',
      copyText: '【闲鱼】ClawBot 点数充值口令 #ABC123#',
      hint: '拍下后自动发兑换码，回助手发 /redeem 即可。',
    });
    assert.equal(xySave.status, 200);
    assert.equal(xySave.data.xianyu.enabled, true);

    await admin.request('/api/admin/payments/config', { billingMode: 'enforced', freeGrantCredits: 0 });
    const bobUser = f.app.store.userByName('bobxy');
    // Deduct initial 300 grant so Bob starts at 0 and is blocked
    await admin.request(`/api/admin/payments/users/${bobUser.id}/adjust`, { delta: -300, note: '清零测试' });
    assert.equal((await bob.request('/api/payments/summary')).data.wallet.blocked, true);

    // Non-admin cannot batch-generate codes
    assert.equal((await bob.request('/api/admin/payments/redeem-codes/batch', { planId: 'pack_lite', count: 2 })).status, 403);

    // Admin generates 3 Xianyu codes (export text + safe delivery lines without banned words)
    const batch = await admin.request('/api/admin/payments/redeem-codes/batch', {
      planId: 'pack_lite',
      count: 3,
      channel: 'xianyu',
      note: '闲鱼首批',
    });
    assert.equal(batch.status, 201);
    assert.equal(batch.data.codes.length, 3);
    assert.equal(batch.data.exportText.split('\n').length, 3);
    assert.doesNotMatch(batch.data.exportDeliveryLines, /微信|V信|http/i);
    const [code1, code2, code3] = batch.data.codes;

    // Guest cannot redeem
    const guest = f.client();
    await guest.request('/api/guest', {});
    assert.equal((await guest.request('/api/payments/redeem', { code: code1 })).status, 403);

    // /pay shows Xianyu guide and /redeem hint even while blocked
    const payCmd = await bob.request(`/api/assistants/${aid}/messages`, { text: '/pay' });
    assert.equal(payCmd.status, 202);
    assert.match(payCmd.data.reply.text, /闲鱼自助购码/);
    assert.match(payCmd.data.reply.text, /\/redeem/);

    // Bob is blocked on normal chat
    assert.equal((await bob.request(`/api/assistants/${aid}/messages`, { text: '你好' })).status, 402);

    // Bob pastes full Xianyu auto-delivery message into WeChat /redeem -> auto-extracts code1 and unlocks!
    runtime.channel.input(`/redeem 您的点数兑换码：${code1}（体验加油包），回助手发送即可`, 'wx-redeem-1');
    await until(() => customFake.sent.some(item => item.text.includes('兑换成功：体验加油包')));
    assert.equal((await bob.request('/api/payments/summary')).data.wallet.balance, 1000);
    assert.equal((await bob.request('/api/payments/summary')).data.wallet.blocked, false);

    // Reusing code1 fails with 409 REDEEM_CODE_USED
    const dup = await bob.request('/api/payments/redeem', { code: code1 });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.code, 'REDEEM_CODE_USED');

    // Admin revokes code2 -> Bob cannot redeem revoked code
    const listRes = await admin.request('/api/admin/payments/redeem-codes?status=ACTIVE');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.stats.active, 2);
    assert.equal(listRes.data.stats.used, 1);
    const code2Rec = listRes.data.codes.find(c => c.codePreview.endsWith(code2.slice(-4)));
    assert.ok(code2Rec);
    assert.equal((await admin.request(`/api/admin/payments/redeem-codes/${code2Rec.id}/revoke`, {})).status, 200);
    const revRedeem = await bob.request('/api/payments/redeem', { code: code2 });
    assert.equal(revRedeem.status, 410);
    assert.equal(revRedeem.data.code, 'REDEEM_CODE_REVOKED');

    // Scoped WeChat billing_token can also redeem code3 without logging in
    const { token: bTok } = f.app.engine.payments.issueBillingToken(bobUser.id, aid);
    const anon = f.client();
    const tokRedeem = await anon.request('/api/payments/token-redeem', { token: bTok, code: code3.toLowerCase() });
    assert.equal(tokRedeem.status, 200);
    assert.equal(tokRedeem.data.wallet.balance, 2000);

    // External dynamic fulfillment API (Bearer token auth + externalOrderId idempotency)
    const unauth = await fetch(`${f.base}/api/payments/fulfill/issue-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
      body: JSON.stringify({ externalOrderId: 'XY-ORDER-001', planId: 'pack_pro' }),
    });
    assert.equal(unauth.status, 401);

    const issued = await fetch(`${f.base}/api/payments/fulfill/issue-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fulfillSecret}` },
      body: JSON.stringify({ externalOrderId: 'XY-ORDER-001', planId: 'pack_pro', channel: 'xianyu' }),
    });
    assert.equal(issued.status, 201);
    const issuedData = await issued.json();
    assert.equal(issuedData.duplicate, false);
    assert.equal(issuedData.credits, 3000);
    assert.match(issuedData.code, /^WX-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    assert.doesNotMatch(issuedData.deliveryText, /微信|V信|http/i);

    // Retry with same externalOrderId does NOT issue a second code
    const retryIssued = await fetch(`${f.base}/api/payments/fulfill/issue-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fulfillSecret}` },
      body: JSON.stringify({ externalOrderId: 'XY-ORDER-001', planId: 'pack_pro', channel: 'xianyu' }),
    });
    assert.equal(retryIssued.status, 200);
    const retryData = await retryIssued.json();
    assert.equal(retryData.duplicate, true);
    assert.equal(retryData.alreadyIssued, true);

    // Redeem the dynamically issued code -> balance 2000 + 3000 = 5000
    const apiRedeem = await bob.request('/api/payments/redeem', { code: issuedData.code });
    assert.equal(apiRedeem.status, 200);
    assert.equal(apiRedeem.data.wallet.balance, 5000);
  } finally {
    await f.close();
  }
});
