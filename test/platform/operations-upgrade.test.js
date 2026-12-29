import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, register, create, until } from './helpers.js';

const post = (client, id, text) => client.request(`/api/assistants/${id}/messages`, { text });

test('模型按套餐分层鉴权：Free 仅 Luna（锁定高阶可见）、Pro 解锁 Terra/Sol、Max 解锁 Astra、过期自动回落 Luna', async () => {
  const f = await fixture();
  f.app.engine.listModels = async () => [
    { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
    { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
  ];
  try {
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });
    const alice = await register(f, 'tieralice');
    const aid = await create(alice, 'Tier助手');
    const aliceUser = f.app.store.userByName('tieralice');

    // Free user sees all 4 models with locked flags on terra/sol/astra
    const list1 = await alice.request(`/api/assistants/${aid}/models`);
    assert.equal(list1.status, 200);
    assert.equal(list1.data.userTier, 'free');
    assert.equal(list1.data.models.find(m => m.id === 'gpt-6-luna').locked, false);
    assert.equal(list1.data.models.find(m => m.id === 'gpt-6.1-terra').locked, true);
    assert.equal(list1.data.models.find(m => m.id === 'gpt-6.2-sol').locked, true);
    assert.equal(list1.data.models.find(m => m.id === 'gpt-6.3-astra').locked, true);

    // /modellist shows 🔒 Pro & 🔒 Max
    const mlCmd = await post(alice, aid, '/modellist');
    assert.match(mlCmd.data.reply.text, /🔒 Pro/);
    assert.match(mlCmd.data.reply.text, /🔒 Max/);

    // Switching to locked model returns 403 MODEL_TIER_REQUIRED
    const trySol = await alice.request(`/api/assistants/${aid}/model`, { model: 'gpt-6.2-sol' });
    assert.equal(trySol.status, 403);
    assert.equal(trySol.data.code, 'MODEL_TIER_REQUIRED');

    // Buying permanent top-up pack alone does NOT unlock Pro/Max models
    await admin.request(`/api/admin/payments/users/${aliceUser.id}/adjust`, { topupUsd: 15 });
    assert.equal((await alice.request(`/api/assistants/${aid}/model`, { model: 'gpt-6.2-sol' })).status, 403);

    // Grant Pro -> unlocks terra & sol, still locks astra
    await admin.request(`/api/admin/payments/users/${aliceUser.id}/adjust`, { days: 30, tier: 'pro' });
    assert.equal((await alice.request(`/api/assistants/${aid}/model`, { model: 'gpt-6.1-terra' })).status, 200);
    assert.equal((await alice.request(`/api/assistants/${aid}/model`, { model: 'gpt-6.2-sol' })).status, 200);
    assert.equal((await alice.request(`/api/assistants/${aid}/model`, { model: 'gpt-6.3-astra' })).status, 403);

    // Upgrade to Max -> unlocks astra!
    await admin.request(`/api/admin/payments/users/${aliceUser.id}/adjust`, { days: 30, tier: 'max' });
    assert.equal((await alice.request(`/api/assistants/${aid}/model`, { model: 'gpt-6.3-astra' })).status, 200);
    assert.equal((await alice.request(`/api/assistants/${aid}`)).data.assistant.model, 'gpt-6.3-astra');

    // Once Max expires, active runtime model automatically falls back to gpt-6-luna
    f.app.store.db.prepare('UPDATE wallets SET plan_expires_at=? WHERE user_id=?').run(Date.now() - 60_000, aliceUser.id);
    assert.equal((await alice.request(`/api/assistants/${aid}`)).data.assistant.model, 'gpt-6-luna');
  } finally {
    await f.close();
  }
});

test('永久加油包超额精准扣减 + 80% 温和预警（每周期仅提醒一次）', async () => {
  const f = await fixture();
  try {
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });
    const bob = await register(f, 'overflowbob');
    const aid = await create(bob, 'Overflow助手');
    const rt = f.app.engine.runtimes.get(aid);
    await rt.channel.pair();
    const bobUser = f.app.store.userByName('overflowbob');

    // Give Bob a $15 permanent top-up pack
    await admin.request(`/api/admin/payments/users/${bobUser.id}/adjust`, { topupUsd: 15 });

    // Turn 1: $0.85 usage (< $1.00 daily free limit, >= 80%) -> triggers 80% warning once, NO topup deduction!
    const seq1 = f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.2-sol',
      inputTokens: 425_000, cachedReadTokens: 0, outputTokens: 0, totalTokens: 425_000,
    });
    f.app.engine.settleTurnQuota(aid, bobUser, {
      usageSeq: seq1, usedModel: 'gpt-6.2-sol', usedHarness: 'codex', jobId: 'j1',
      usage: { inputTokens: 425_000, cachedReadTokens: 0, outputTokens: 0, totalTokens: 425_000 },
    });
    assert.equal(f.app.engine.payments.walletSummary(bobUser.id).topupUsd, 15);
    assert.ok(f.app.store.messages(aid).some(m => m.text.includes('温馨提示：今日免费额度已用')));

    // Turn 2: $0.45 usage -> total $1.30 ($0.30 overflow above $1.00) -> deducts ONLY $0.30 from top-up pack!
    const seq2 = f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.2-sol',
      inputTokens: 225_000, cachedReadTokens: 0, outputTokens: 0, totalTokens: 225_000,
    });
    f.app.engine.settleTurnQuota(aid, bobUser, {
      usageSeq: seq2, usedModel: 'gpt-6.2-sol', usedHarness: 'codex', jobId: 'j2',
      usage: { inputTokens: 225_000, cachedReadTokens: 0, outputTokens: 0, totalTokens: 225_000 },
    });
    assert.equal(f.app.engine.payments.walletSummary(bobUser.id).topupUsd, 14.7);
    // Replaying same usageSeq must be idempotent
    f.app.engine.settleTurnQuota(aid, bobUser, {
      usageSeq: seq2, usedModel: 'gpt-6.2-sol', usedHarness: 'codex', jobId: 'j2',
      usage: { inputTokens: 225_000, cachedReadTokens: 0, outputTokens: 0, totalTokens: 225_000 },
    });
    assert.equal(f.app.engine.payments.walletSummary(bobUser.id).topupUsd, 14.7);
    // 80% warning only fired once
    assert.equal(f.app.store.messages(aid).filter(m => m.text.includes('温馨提示：今日免费额度已用')).length, 1);

    // Admin dashboard reports exact unspent topup liability ($14.70)
    const dash = await admin.request('/api/admin/dashboard');
    assert.equal(dash.data.commercial.liability.unspentTopupUsd, 14.7);
  } finally {
    await f.close();
  }
});

test('老带新裂变 /invite：新客连微信双方自动发奖（新客+3天Pro、老客+$3加油包），同微信防重刷', async () => {
  const f = await fixture({ publicUrl: 'https://wxbot.example.com' });
  try {
    const inviter = await register(f, 'inviter1');
    const inviterAid = await create(inviter, 'Inviter助手');
    const inviterRt = f.app.engine.runtimes.get(inviterAid);
    await inviterRt.channel.pair({ id: 'bot-inviter', userId: 'wx-inviter' });

    // /invite returns code & link
    const invCmd = await post(inviter, inviterAid, '/invite');
    assert.equal(invCmd.status, 202);
    assert.match(invCmd.data.reply.text, /INV-[2-9A-HJ-NP-Z]{6}/);
    const invSummary = (await inviter.request('/api/referrals/summary')).data;
    assert.equal(invSummary.eligible, true);
    const code = invSummary.code;

    // Public inspect works
    const inspect = await f.client().request(`/api/referrals/inspect?code=${encodeURIComponent(code)}`);
    assert.equal(inspect.data.valid, true);
    assert.equal(inspect.data.inviterUsername, 'inviter1');

    // New user Bob registers with inviteCode
    const bob = f.client();
    const regBob = await bob.request('/api/register', { username: 'inviteebob', password: 'Password-123456', inviteCode: code });
    assert.equal(regBob.status, 201);
    const bobAid = await create(bob, 'Bob助手');
    // Before WeChat pairing, no reward yet
    assert.equal((await bob.request('/api/payments/summary')).data.wallet.active, false);

    // Bob pairs WeChat -> BOTH receive rewards!
    const bobRt = f.app.engine.runtimes.get(bobAid);
    await bobRt.channel.pair({ id: 'bot-bob', userId: 'wx-shared-human' });
    await until(() => f.app.engine.payments.walletSummary(regBob.data.user.id).active === true);

    const bobWallet = (await bob.request('/api/payments/summary')).data.wallet;
    assert.equal(bobWallet.tier, 'pro');
    assert.equal(bobWallet.remainingDays, 3);

    const inviterWallet = (await inviter.request('/api/payments/summary')).data.wallet;
    assert.equal(inviterWallet.topupUsd, 3);

    // Anti-abuse: Carol registers with same code & pairs the SAME WeChat userId -> rejected!
    const carol = f.client();
    const regCarol = await carol.request('/api/register', { username: 'inviteecarol', password: 'Password-123456', inviteCode: code });
    const carolAid = await create(carol, 'Carol助手');
    const carolRt = f.app.engine.runtimes.get(carolAid);
    await carolRt.channel.pair({ id: 'bot-carol', userId: 'wx-shared-human' });
    await new Promise(r => setTimeout(r, 80));
    assert.equal((await carol.request('/api/payments/summary')).data.wallet.active, false);
    assert.equal((await inviter.request('/api/payments/summary')).data.wallet.topupUsd, 3); // still $3, not $6!
  } finally {
    await f.close();
  }
});

test('留存自动化邮件（到期提醒/周报/7天唤醒）与运营平台人群包+邮件双通道触达', async () => {
  const sentEmails = [];
  const f = await fixture({
    publicUrl: 'https://wxbot.example.com',
    sendMail: async msg => { sentEmails.push(msg); },
    emailRegisterRequired: false,
  });
  try {
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });
    const alice = await register(f, 'emailuser1');
    const aid = await create(alice, 'Email助手');
    const aliceUser = f.app.store.userByName('emailuser1');
    f.app.store.setUserEmail(aliceUser.id, 'alice@example.com');

    // Set Alice as expiring in 2 days + recent token usage + old message 10d ago (for wakeup test)
    await admin.request(`/api/admin/payments/users/${aliceUser.id}/adjust`, { days: 2, tier: 'pro' });
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.2-sol',
      inputTokens: 100_000, cachedReadTokens: 0, outputTokens: 10_000, totalTokens: 110_000,
    });
    const tenDaysAgo = new Date(Date.now() - 10 * 86400_000).toISOString();
    f.app.store.db.prepare("INSERT INTO messages(id,assistant_id,role,kind,text,source,state,created_at,updated_at) VALUES(?,?, 'user','chat','hi','wechat','complete',?,?)").run(randomUUID(), aid, tenDaysAgo, tenDaysAgo);

    // Force retention mailer tick -> sends expiry_3d, weekly_digest, inactive_7d (3 emails)
    const tick1 = await f.app.engine.retentionMailer.tick(f.app.engine, Date.now(), { force: true });
    assert.equal(tick1.sent, 3);
    assert.equal(sentEmails.length, 3);
    assert.ok(sentEmails.some(e => e.subject.includes('到期')));
    assert.ok(sentEmails.some(e => e.subject.includes('账单')));
    assert.ok(sentEmails.some(e => e.subject.includes('$1.00')));

    // Second tick is deduplicated -> 0 new emails!
    const tick2 = await f.app.engine.retentionMailer.tick(f.app.engine, Date.now(), { force: true });
    assert.equal(tick2.sent, 0);
    assert.equal(sentEmails.length, 3);

    // Admin Ops broadcast with segment='expiring_soon' + sendEmail=true reaches inactive user by email!
    const opsRes = await admin.request('/api/admin/notices', {
      requestId: 'ops-seg-email-1',
      scope: 'all',
      segment: 'expiring_soon',
      sendEmail: true,
      title: '续费专属福利',
      content: '月卡即将到期，续费享优惠',
    });
    assert.equal(opsRes.status, 201);
    assert.equal(opsRes.data.emailQueued, 1);
    await until(() => sentEmails.length === 4);
    assert.match(sentEmails[3].subject, /续费专属福利/);
  } finally {
    await f.close();
  }
});
