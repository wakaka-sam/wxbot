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
  assert.equal(formatFenToYuan(600), '6.00');
  assert.equal(formatFenToYuan(1600), '16.00');
  assert.equal(parseYuanToFen('6.00'), 600);
  assert.equal(parseYuanToFen('58'), 5800);
  assert.equal(parseYuanToFen('-1'), null);

  let mode = 'precreate_ok';
  let queryState = 'NOT_EXIST';

  const mockFetch = async (_url, init) => {
    const form = new URLSearchParams(init.body);
    const params = Object.fromEntries(form.entries());
    const content = buildSignContent(params, { excludeSignType: false });
    assert.equal(verifyRsa2(content, params.sign, appKeys.publicKey), true);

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
        total_amount: '6.00',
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

  const desktop = await client.createPayment({ orderId: 'WX001', amountFen: 600, subject: '月卡', isMobile: false });
  assert.equal(desktop.payMode, 'qrcode');
  assert.equal(desktop.qrCode, 'https://qr.alipay.com/bax_WX001');
  assert.equal(desktop.payUrl, null);
  assert.match(desktop.deepLink, /^alipays:\/\/platformapi\/startapp\?saId=10000007&qrcode=/);

  mode = 'precreate_fail';
  const fallback = await client.createPayment({ orderId: 'WX002', amountFen: 600, subject: '月卡', isMobile: false });
  assert.equal(fallback.payMode, 'redirect');
  assert.equal(fallback.qrCode, null);
  assert.match(fallback.payUrl, /alipay\.trade\.page\.pay/);

  const wapClient = new AlipayClient({
    appId: '2021000123456789',
    privateKey: appKeys.privateKey,
    alipayPublicKey: alipayKeys.publicKey,
    paymentMode: 'auto',
    mobilePrecreateDeepLink: false,
  }, { fetchImpl: mockFetch });
  const mobileWap = await wapClient.createPayment({ orderId: 'WX003', amountFen: 600, subject: '月卡', isMobile: true });
  assert.equal(mobileWap.payMode, 'redirect');
  assert.match(mobileWap.payUrl, /alipay\.trade\.wap\.pay/);

  const q1 = await client.queryOrder('WX001');
  assert.equal(q1.status, 'PENDING');
  queryState = 'TRADE_SUCCESS';
  const q2 = await client.queryOrder('WX001');
  assert.equal(q2.status, 'PAID');
  assert.equal(q2.amountFen, 600);
  assert.equal(q2.tradeNo, '202612242200140001');

  const validBody = makeSignedNotifyBody({
    app_id: '2021000123456789',
    out_trade_no: 'WX001',
    trade_no: '202612242200140001',
    trade_status: 'TRADE_SUCCESS',
    total_amount: '6.00',
  }, alipayKeys.privateKey);
  const verified = client.verifyNotification(validBody);
  assert.equal(verified.status, 'PAID');
  assert.equal(verified.orderId, 'WX001');
  assert.equal(verified.amountFen, 600);

  assert.throws(() => client.verifyNotification(validBody.replace('total_amount=6.00', 'total_amount=0.01')), /签名校验失败/);
});

test('端到端：¥60 月卡制开启拦截、支付宝回调顺延续费、主动查单防误关单与定时任务拦截', async () => {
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
      paymentOptions: { alipay, wechatTrialDays: 0 },
      harnessFactory: () => ({
        kind: 'codex',
        model: 'gpt-6.3-astra',
        async prepare() { return { threadId: 't-month-1' }; },
        async run({ onEvent }) {
          onEvent({ type: 'message', itemId: 'item-1', text: '月卡用户回复完成' });
          return { text: '月卡用户回复完成', harness: 'codex', model: 'gpt-6.3-astra' };
        },
        async interrupt() {},
        async close() {},
      }),
    },
  });

  try {
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });
    const alice = await register(f, 'alicemonth');
    const aid = await create(alice, 'Alice月卡助手');
    const runtime = f.app.engine.runtimes.get(aid);
    await runtime.channel.pair();

    // Guest cannot purchase monthly pass
    const guest = f.client();
    await guest.request('/api/guest', {});
    assert.equal((await guest.request('/api/payments/orders', { planId: 'month_1' })).status, 403);

    // Enable enforced monthly pass mode (default freeTrialDays = 0)
    const cfgRes = await admin.request('/api/admin/payments/config', { billingMode: 'enforced', freeTrialDays: 0 });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.data.billingMode, 'enforced');

    // Alice has no active monthly pass -> blocked on Web (402 MEMBERSHIP_REQUIRED) and WeChat
    let summary = await alice.request('/api/payments/summary');
    assert.equal(summary.data.wallet.active, false);
    assert.equal(summary.data.wallet.blocked, true);

    const blockedWeb = await alice.request(`/api/assistants/${aid}/messages`, { text: '你好' });
    assert.equal(blockedWeb.status, 402);
    assert.equal(blockedWeb.data.code, 'MEMBERSHIP_REQUIRED');

    // /pay command still works when blocked
    const payCmd = await alice.request(`/api/assistants/${aid}/messages`, { text: '/pay' });
    assert.equal(payCmd.status, 202);
    assert.match(payCmd.data.reply.text, /月卡套餐与永久加油包/);
    assert.match(payCmd.data.reply.text, /¥60\.00（30 天/);

    // Scheduled agent task blocked when expired, while lightweight reminder still runs
    const pastAt = new Date(Date.now() + 60_000).toISOString();
    const agentTask = (await alice.request(`/api/assistants/${aid}/schedules`, {
      action: 'add', requestId: 'req-m-agent', name: '智能定时', prompt: '查天气', mode: 'agent', spec: { type: 'once', at: pastAt },
    })).data.task;
    const remindTask = (await alice.request(`/api/assistants/${aid}/schedules`, {
      action: 'add', requestId: 'req-m-remind', name: '喝水提醒', prompt: '该喝水了', mode: 'reminder', spec: { type: 'once', at: pastAt },
    })).data.task;
    f.app.engine.tickSchedules(Date.now() + 120_000);
    await until(() => customFake.sent.some(item => item.text.includes('该喝水了')));
    assert.equal(f.app.store.db.prepare('SELECT COUNT(*) n FROM jobs WHERE schedule_id=?').get(agentTask.id).n, 0);
    assert.equal(f.app.store.db.prepare('SELECT COUNT(*) n FROM jobs WHERE schedule_id=?').get(remindTask.id).n, 1);

    // WeChat message when blocked sends scoped billing_token link
    runtime.channel.input('微信问一下', 'wx-m-blocked');
    await until(() => customFake.sent.some(item => item.text.includes('/billing?billing_token=')));
    const tokenMatch = customFake.sent.find(item => item.text.includes('/billing?billing_token=')).text.match(/billing_token=([A-Za-z0-9_-]+)/);
    const billingToken = tokenMatch[1];

    // Create ¥60 monthly pass order via scoped token
    const anon = f.client();
    const orderRes = await anon.request('/api/payments/token-orders', { token: billingToken, planId: 'month_1', isMobile: false });
    assert.equal(orderRes.status, 201);
    const order = orderRes.data.order;
    assert.equal(order.amountFen, 6000);
    assert.equal(order.durationDays, 30);

    // Valid Alipay notify -> activates 30 days + notifies WeChat; replay is idempotent
    const validNotify = makeSignedNotifyBody({
      app_id: '2021000999888777',
      out_trade_no: order.id,
      trade_no: '202612242200149999',
      trade_status: 'TRADE_SUCCESS',
      total_amount: '60.00',
    }, alipayKeys.privateKey);
    const ok1 = await fetch(`${f.base}/api/payments/alipay/notify`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: validNotify });
    assert.equal(ok1.status, 200);
    assert.equal(await ok1.text(), 'success');
    const ok2 = await fetch(`${f.base}/api/payments/alipay/notify`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: validNotify });
    assert.equal(ok2.status, 200);

    summary = await alice.request('/api/payments/summary');
    assert.equal(summary.data.wallet.active, true);
    assert.equal(summary.data.wallet.blocked, false);
    assert.equal(summary.data.wallet.remainingDays, 30);
    await until(() => customFake.sent.some(item => item.text.includes('月卡开通成功')));

    // Chat is now unlocked!
    const okChat = await alice.request(`/api/assistants/${aid}/messages`, { text: '开通后聊天' });
    assert.equal(okChat.status, 202);
    await until(() => customFake.sent.some(item => item.text.includes('月卡用户回复完成')));

    // Renew another 30 days via cancel-guard (paid upstream) -> stacks cleanly to 60 days!
    const order2 = (await alice.request('/api/payments/orders', { planId: 'month_1', isMobile: false })).data.order;
    orderUpstreamStatus.set(order2.id, { status: 'TRADE_SUCCESS', amount: '60.00' });
    const cancelGuard = await alice.request(`/api/payments/orders/${order2.id}/cancel`, {});
    assert.equal(cancelGuard.data.paidInsteadOfCancelled, true);
    assert.equal(cancelGuard.data.wallet.remainingDays, 60);

    // Admin adjust days & clearExpiry & exempt
    const aliceUser = f.app.store.userByName('alicemonth');
    const cleared = await admin.request(`/api/admin/payments/users/${aliceUser.id}/adjust`, { clearExpiry: true });
    assert.equal(cleared.data.wallet.blocked, true);
    const granted = await admin.request(`/api/admin/payments/users/${aliceUser.id}/adjust`, { days: 7, note: '赠送7天', exempt: true });
    assert.equal(granted.data.wallet.remainingDays, 7);
    assert.equal(granted.data.wallet.exempt, true);
    assert.equal(granted.data.wallet.blocked, false);
  } finally {
    await f.close();
  }
});

test('闲鱼月卡兑换码全流程：批量生码导出、微信/免登链接核销叠加顺延、吊销与动态取卡 API', async () => {
  const customFake = mocks();
  const fulfillSecret = 'test-fulfill-secret-month-xyz';
  const f = await fixture({
    publicUrl: 'https://wxbot.example.com',
    engineOptions: {
      channelFactory: customFake.options.channelFactory,
      paymentOptions: { wechatTrialDays: 0, env: { ...process.env, PLATFORM_FULFILL_TOKEN: fulfillSecret } },
    },
  });

  try {
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });
    const bob = await register(f, 'bobmonth');
    const aid = await create(bob, 'Bob闲鱼月卡助手');
    const runtime = f.app.engine.runtimes.get(aid);
    await runtime.channel.pair();

    await admin.request('/api/admin/payments/xianyu', {
      enabled: true,
      storeUrl: 'https://m.tb.cn/h.xianyu-month',
      copyText: '【闲鱼】¥60 月卡口令 #MONTH60#',
      hint: '闲鱼拍下 ¥60 月卡，自动发货收到兑换码发 /redeem 即可。',
    });
    await admin.request('/api/admin/payments/config', { billingMode: 'enforced', freeTrialDays: 0 });
    assert.equal((await bob.request('/api/payments/summary')).data.wallet.blocked, true);

    // Generate 3 monthly pass codes
    const batch = await admin.request('/api/admin/payments/redeem-codes/batch', {
      planId: 'month_1',
      count: 3,
      channel: 'xianyu',
      note: '闲鱼¥60月卡首批',
    });
    assert.equal(batch.status, 201);
    assert.equal(batch.data.durationDays, 30);
    assert.equal(batch.data.codes.length, 3);
    assert.doesNotMatch(batch.data.exportDeliveryLines, /微信|V信|http/i);
    const [code1, code2, code3] = batch.data.codes;

    // WeChat /redeem with full pasted message -> activates 30 days & unlocks!
    runtime.channel.input(`/redeem 您的月卡兑换码：${code1}（30天），回助手发即可`, 'wx-redeem-m1');
    await until(() => customFake.sent.some(item => item.text.includes('月卡兑换成功：旗舰月卡 Max（30 天）')));
    assert.equal((await bob.request('/api/payments/summary')).data.wallet.remainingDays, 30);
    assert.equal((await bob.request('/api/payments/summary')).data.wallet.tier, 'max');
    assert.equal((await bob.request('/api/payments/summary')).data.wallet.blocked, false);

    // Duplicate redemption rejected
    assert.equal((await bob.request('/api/payments/redeem', { code: code1 })).status, 409);

    // Revoke code2
    const listRes = await admin.request('/api/admin/payments/redeem-codes?status=ACTIVE');
    const code2Rec = listRes.data.codes.find(c => c.codePreview.endsWith(code2.slice(-4)));
    assert.equal((await admin.request(`/api/admin/payments/redeem-codes/${code2Rec.id}/revoke`, {})).status, 200);
    assert.equal((await bob.request('/api/payments/redeem', { code: code2 })).status, 410);

    // Redeem code3 via scoped token -> stacks 30 + 30 = 60 days!
    const bobUser = f.app.store.userByName('bobmonth');
    const { token: bTok } = f.app.engine.payments.issueBillingToken(bobUser.id, aid);
    const anon = f.client();
    const r3 = await anon.request('/api/payments/token-redeem', { token: bTok, code: code3 });
    assert.equal(r3.status, 200);
    assert.equal(r3.data.wallet.remainingDays, 60);

    // 3 SKUs offered: pro_month (¥29), max_month (¥60), pack_15 (¥15=$15); quarter/year still rejected
    const summaryData = (await bob.request('/api/payments/summary')).data;
    assert.deepEqual(summaryData.plans.map(p => p.id), ['pro_month', 'max_month', 'pack_15']);
    assert.equal((await admin.request('/api/admin/payments/redeem-codes/batch', { planId: 'month_3', count: 1 })).status, 400);
    assert.equal((await admin.request('/api/admin/payments/redeem-codes/batch', { planId: 'year_1', count: 1 })).status, 400);

    // Dynamic fulfill API issues 30-day monthly card idempotently -> stacks to 90 days!
    const issued = await fetch(`${f.base}/api/payments/fulfill/issue-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fulfillSecret}` },
      body: JSON.stringify({ externalOrderId: 'XY-MONTH-001', planId: 'month_1', channel: 'xianyu' }),
    });
    assert.equal(issued.status, 201);
    const issuedData = await issued.json();
    assert.equal(issuedData.durationDays, 30);
    const retry = await fetch(`${f.base}/api/payments/fulfill/issue-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fulfillSecret}` },
      body: JSON.stringify({ externalOrderId: 'XY-MONTH-001', planId: 'month_1', channel: 'xianyu' }),
    });
    assert.equal((await retry.json()).duplicate, true);

    const r4 = await bob.request('/api/payments/redeem', { code: issuedData.code });
    assert.equal(r4.status, 200);
    assert.equal(r4.data.wallet.remainingDays, 90);
  } finally {
    await f.close();
  }
});
