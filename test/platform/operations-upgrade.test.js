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
  f.app.store.set('billing:wechat-trial-days', 0);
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

test('新绑定微信自动获得 3 天 Max 体验会员（$20 封顶、全模型解锁、同微信终身限领 1 次、付费升级不折算）', async () => {
  const f = await fixture({ publicUrl: 'https://wxbot.example.com' });
  f.app.engine.listModels = async () => [
    { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
    { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
  ];
  try {
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });

    // 1. Natural user binds WeChat -> gets 3-day trial_max ($20 cap, unlocks Astra, no external API key)
    const alice = await register(f, 'trialalice');
    const aid = await create(alice, 'TrialAlice助手');
    assert.equal((await alice.request('/api/payments/summary')).data.wallet.tier, 'free');

    const rt = f.app.engine.runtimes.get(aid);
    await rt.channel.pair({ id: 'bot-trial-1', userId: 'wx-trial-human-1' });
    await until(() => f.app.engine.payments.walletSummary(f.app.store.userByName('trialalice').id).tier === 'trial_max');

    const summary = (await alice.request('/api/payments/summary')).data;
    assert.equal(summary.wallet.tier, 'trial_max');
    assert.equal(summary.wallet.isTrial, true);
    assert.equal(summary.wallet.canUseExternalSubKey, false);
    assert.equal(summary.wallet.remainingDays, 3);

    const snap = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(snap.quota.tier, 'trial_max');
    assert.equal(snap.quota.limitUsd, 20);
    assert.equal(snap.quota.period, 'weekly');

    // Trial Max unlocks flagship Astra!
    const switchAstra = await alice.request(`/api/assistants/${aid}/model`, { model: 'gpt-6.3-astra' });
    assert.equal(switchAstra.status, 200);

    // Trial Max is capped at $20 (not $50)
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.3-astra',
      inputTokens: 2_600_000, cachedReadTokens: 0, outputTokens: 0, totalTokens: 2_600_000, // $20.80
    });
    const capped = await post(alice, aid, '体验超额测试');
    assert.equal(capped.status, 429);
    assert.equal(capped.data.code, 'WEEKLY_QUOTA_EXCEEDED');
    assert.match(capped.data.error, /Max 体验会员额度已用完/);

    // 2. Anti-abuse: another account binding the SAME WeChat userId does NOT get trial again
    const dupUser = await register(f, 'trialdup');
    const dupAid = await create(dupUser, 'Dup助手');
    await f.app.engine.runtimes.get(dupAid).channel.pair({ id: 'bot-trial-2', userId: 'wx-trial-human-1' });
    await new Promise(r => setTimeout(r, 60));
    assert.equal((await dupUser.request('/api/payments/summary')).data.wallet.tier, 'free');
    assert.equal((await dupUser.request('/api/payments/summary')).data.wallet.active, false);

    // 3. Guest binding WeChat does NOT get trial until upgraded to a formal account
    const guest = f.client();
    await guest.request('/api/guest', {});
    const gid = (await guest.request('/api/assistants')).data.assistants[0].id;
    await f.app.engine.runtimes.get(gid).channel.pair({ id: 'bot-trial-guest', userId: 'wx-trial-guest-human' });
    await new Promise(r => setTimeout(r, 60));
    assert.equal((await guest.request('/api/payments/summary')).data.wallet.tier, 'free');
    const upgraded = await guest.request('/api/register', { username: 'guest2formal', password: 'Password-123456', bindGuest: true });
    assert.equal(upgraded.status, 201);
    const afterUpgrade = (await guest.request('/api/payments/summary')).data.wallet;
    assert.equal(afterUpgrade.tier, 'trial_max');
    assert.equal(afterUpgrade.remainingDays, 3);

    // 4. Upgrading from trial_max to paid Pro (30d) replaces trial directly (no free-day 2:1 inflation) & unlocks external API key
    const proBatch = await admin.request('/api/admin/payments/redeem-codes/batch', { planId: 'pro_month', count: 1 });
    const redeemRes = await post(guest, gid, `/redeem ${proBatch.data.codes[0]}`);
    assert.equal(redeemRes.status, 202);
    assert.match(redeemRes.data.reply.text, /升级为正式月卡，并解锁外部 API Key/);
    const paidWallet = (await guest.request('/api/payments/summary')).data.wallet;
    assert.equal(paidWallet.tier, 'pro');
    assert.equal(paidWallet.remainingDays, 30);
    assert.equal(paidWallet.canUseExternalSubKey, true);
  } finally {
    await f.close();
  }
});

test('两阶段老带新裂变 /invite：微信绑定3天→聊满3轮激活（好友7天Max体验、老客+5天）→首充月卡（双方永久加油包），防同微信重刷与自邀', async () => {
  const f = await fixture({ publicUrl: 'https://wxbot.example.com' });
  try {
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });

    const inviter = await register(f, 'inviter1');
    const inviterAid = await create(inviter, 'Inviter助手');
    const inviterUser = f.app.store.userByName('inviter1');
    const inviterRt = f.app.engine.runtimes.get(inviterAid);
    await inviterRt.channel.pair({ id: 'bot-inviter', userId: 'wx-inviter' });
    // Clear inviter's own bind trial so we verify Free inviter receives +5d trial_max (no topup!)
    await admin.request(`/api/admin/payments/users/${inviterUser.id}/adjust`, { clearExpiry: true });

    // /invite returns code, two-stage rules & ready-to-share WeChat text
    const invCmd = await post(inviter, inviterAid, '/invite');
    assert.equal(invCmd.status, 202);
    assert.match(invCmd.data.reply.text, /INV-[2-9A-HJ-NP-Z]{6}/);
    assert.match(invCmd.data.reply.text, /阶段一（拉新激活）/);
    assert.match(invCmd.data.reply.text, /阶段二（好友首充）/);
    const invSummary = (await inviter.request('/api/referrals/summary')).data;
    assert.equal(invSummary.eligible, true);
    assert.equal(invSummary.wechatBound, true);
    assert.equal(invSummary.inviteUrl, 'https://wxbot.example.com/register');
    assert.ok(!invSummary.inviteUrl.includes('?ref='));
    assert.ok(invSummary.shareText.includes(invSummary.inviteUrl));
    assert.ok(invSummary.shareText.includes(invSummary.code));
    const code = invSummary.code;
    const slug = code.replace(/^INV-/, '').toLowerCase();

    // Clean path jump /c/<slug> sets HttpOnly wxbot_ref cookie and 302-redirects to /register (no ?ref= query)
    const jumpRes = await fetch(`${f.base}/c/${slug}`, { redirect: 'manual' });
    assert.equal(jumpRes.status, 302);
    assert.equal(jumpRes.headers.get('location'), '/register');
    const jumpCookies = jumpRes.headers.getSetCookie ? jumpRes.headers.getSetCookie() : [jumpRes.headers.get('set-cookie') || ''];
    const refCookieHeader = jumpCookies.find(c => c.startsWith(`wxbot_ref=${code};`));
    assert.ok(refCookieHeader, 'expected HttpOnly wxbot_ref cookie from /c/<slug>');
    assert.match(refCookieHeader, /HttpOnly/i);
    assert.match(refCookieHeader, /SameSite=Lax/i);

    // Legacy /register?ref=... also 302-redirects to clean /register and sets wxbot_ref cookie
    const legacyJump = await fetch(`${f.base}/register?ref=${encodeURIComponent(code)}`, { redirect: 'manual' });
    assert.equal(legacyJump.status, 302);
    assert.equal(legacyJump.headers.get('location'), '/register');

    // Public /register HTML contains zero WeChat Rule 2.1 referral/forwarding triggers
    const regHtml = await (await fetch(`${f.base}/register`)).text();
    for (const forbidden of ['两阶段阶梯奖励', '转发好友或朋友圈', '双方再各得', 'auth-referral-banner']) {
      assert.ok(!regHtml.includes(forbidden), `register HTML should not include ${forbidden}`);
    }

    // Public inspect works
    const inspect = await f.client().request(`/api/referrals/inspect?code=${encodeURIComponent(code)}`);
    assert.equal(inspect.data.valid, true);
    assert.equal(inspect.data.inviterUsername, 'inviter1');

    // New user Bob registers using ONLY the wxbot_ref cookie from /c/<slug> (no inviteCode in body!) -> before WeChat pairing, still Free
    const bob = f.client();
    const regBob = await bob.request('/api/register', { username: 'inviteebob', password: 'Password-123456' }, { Cookie: `wxbot_ref=${code}` });
    assert.equal(regBob.status, 201);
    const bobSetCookies = regBob.headers.getSetCookie ? regBob.headers.getSetCookie() : [regBob.headers.get('set-cookie') || ''];
    assert.ok(bobSetCookies.some(c => c.startsWith('wxplatform=')), 'wxplatform session cookie must be preserved when clearing wxbot_ref');
    assert.ok(bobSetCookies.some(c => /^wxbot_ref=;.*Max-Age=0/i.test(c)), 'wxbot_ref cookie should be cleared on register');
    assert.ok(bob.cookie.includes('wxplatform='));
    assert.ok(!bob.cookie.includes('wxbot_ref='));
    const bobAid = await create(bob, 'Bob助手');
    assert.equal((await bob.request('/api/payments/summary')).data.wallet.active, false);

    // Bob pairs WeChat -> gets natural 3-day trial_max immediately, NOT 7 days yet, and inviter has 0 rewards yet!
    const bobRt = f.app.engine.runtimes.get(bobAid);
    await bobRt.channel.pair({ id: 'bot-bob', userId: 'wx-shared-human' });
    await until(() => f.app.engine.payments.walletSummary(regBob.data.user.id).tier === 'trial_max');
    assert.equal((await bob.request('/api/payments/summary')).data.wallet.remainingDays, 3);
    assert.equal((await inviter.request('/api/payments/summary')).data.wallet.active, false);

    // Bob sends a slash command + 2 WeChat chat turns -> still < 3 qualifying turns, Stage 1 NOT triggered yet
    bobRt.channel.input('/status', 'bob-cmd-1');
    bobRt.channel.input('第一句微信聊天', 'bob-wx-1');
    await until(() => f.app.engine.referrals.countQualifyingWechatTurns(regBob.data.user.id) >= 1);
    bobRt.channel.input('第二句微信聊天', 'bob-wx-2');
    await until(() => f.app.engine.referrals.countQualifyingWechatTurns(regBob.data.user.id) >= 2);
    assert.equal((await bob.request('/api/payments/summary')).data.wallet.remainingDays, 3);
    assert.equal((await inviter.request('/api/payments/summary')).data.wallet.active, false);

    // Bob sends 3rd WeChat chat turn -> Stage 1 triggers!
    // Bob: 3d + 4d = 7d trial_max ($20 cap, no external API key)
    // Inviter (was Free): +5d trial_max (no topupUsd!)
    bobRt.channel.input('第三句微信聊天', 'bob-wx-3');
    await until(() => f.app.engine.payments.walletSummary(inviterUser.id).active === true);

    const bobWalletAfterAct = (await bob.request('/api/payments/summary')).data.wallet;
    assert.equal(bobWalletAfterAct.tier, 'trial_max');
    assert.equal(bobWalletAfterAct.remainingDays, 7);
    assert.equal(bobWalletAfterAct.canUseExternalSubKey, false);

    const inviterWalletAfterAct = (await inviter.request('/api/payments/summary')).data.wallet;
    assert.equal(inviterWalletAfterAct.tier, 'trial_max');
    assert.equal(inviterWalletAfterAct.remainingDays, 5);
    assert.equal(inviterWalletAfterAct.topupUsd, 0);
    assert.equal(inviterWalletAfterAct.canUseExternalSubKey, false);

    // Stage 2: Bob redeems his FIRST paid Pro monthly pass -> BOTH get +$8 permanent top-up!
    const proBatch = await admin.request('/api/admin/payments/redeem-codes/batch', { planId: 'pro_month', count: 2 });
    const bobRedeem1 = await post(bob, bobAid, `/redeem ${proBatch.data.codes[0]}`);
    assert.equal(bobRedeem1.status, 202);
    const bobWalletPaid = (await bob.request('/api/payments/summary')).data.wallet;
    const inviterWalletPaid = (await inviter.request('/api/payments/summary')).data.wallet;
    assert.equal(bobWalletPaid.tier, 'pro');
    assert.equal(bobWalletPaid.remainingDays, 30);
    assert.equal(bobWalletPaid.topupUsd, 8);
    assert.equal(inviterWalletPaid.topupUsd, 8);

    // Bob's second Pro redemption does NOT re-trigger Stage 2!
    await post(bob, bobAid, `/redeem ${proBatch.data.codes[1]}`);
    assert.equal((await bob.request('/api/payments/summary')).data.wallet.topupUsd, 8);
    assert.equal((await inviter.request('/api/payments/summary')).data.wallet.topupUsd, 8);

    // Paid inviter (now upgrade inviter to Pro) invites Dave -> Dave activates (3 turns) -> inviter's PAID Pro extends +5d!
    // Then Dave buys Max -> BOTH get +$15 permanent top-up!
    await admin.request(`/api/admin/payments/users/${inviterUser.id}/adjust`, { days: 30, tier: 'pro' });
    const dave = f.client();
    const regDave = await dave.request('/api/register', { username: 'inviteedave', password: 'Password-123456', inviteCode: code });
    const daveAid = await create(dave, 'Dave助手');
    const daveRt = f.app.engine.runtimes.get(daveAid);
    await daveRt.channel.pair({ id: 'bot-dave', userId: 'wx-dave-human' });
    for (let i = 1; i <= 3; i++) {
      daveRt.channel.input(`Dave 微信第 ${i} 轮`, `dave-wx-${i}`);
      await until(() => f.app.engine.referrals.countQualifyingWechatTurns(regDave.data.user.id) >= i);
    }
    await until(() => f.app.engine.payments.walletSummary(inviterUser.id).remainingDays === 35);
    assert.equal(f.app.engine.payments.walletSummary(inviterUser.id).tier, 'pro'); // paid Pro extended, NOT downgraded!

    const maxBatch = await admin.request('/api/admin/payments/redeem-codes/batch', { planId: 'max_month', count: 1 });
    await post(dave, daveAid, `/redeem ${maxBatch.data.codes[0]}`);
    assert.equal((await dave.request('/api/payments/summary')).data.wallet.topupUsd, 15);
    assert.equal((await inviter.request('/api/payments/summary')).data.wallet.topupUsd, 23); // $8 + $15!

    // Anti-abuse 1: Carol registers with same code, pairs SAME WeChat userId as Bob, chats 3 turns -> rejected!
    const carol = f.client();
    const regCarol = await carol.request('/api/register', { username: 'inviteecarol', password: 'Password-123456', inviteCode: code });
    const carolAid = await create(carol, 'Carol助手');
    const carolRt = f.app.engine.runtimes.get(carolAid);
    await carolRt.channel.pair({ id: 'bot-carol', userId: 'wx-shared-human' });
    for (let i = 1; i <= 3; i++) {
      carolRt.channel.input(`Carol 第 ${i} 轮`, `carol-wx-${i}`);
      await until(() => f.app.engine.referrals.countQualifyingWechatTurns(regCarol.data.user.id) >= i);
    }
    await new Promise(r => setTimeout(r, 60));
    assert.equal((await carol.request('/api/payments/summary')).data.wallet.active, false);
    assert.equal(f.app.engine.payments.walletSummary(inviterUser.id).remainingDays, 35); // unchanged!

    // Anti-abuse 2: Admin dashboard reports accurate referral & trial metrics
    const dash = (await admin.request('/api/admin/dashboard')).data;
    assert.equal(dash.commercial.referrals.rewardedCount, 2);
    assert.equal(dash.commercial.referrals.purchasedCount, 2);
    assert.ok(dash.commercial.referrals.wechatTrialsGranted >= 3);
    assert.ok(dash.commercial.recentReferrals.length >= 3);
  } finally {
    await f.close();
  }
});

test('微信 /invite 与 wxbot-cmd invite poster 同步下发个人专属二维码海报，且 /api/referrals/poster 返回真实 PNG', async () => {
  const f = await fixture({ publicUrl: 'https://wxbot.example.com' });
  try {
    const alice = await register(f, 'posteralice');
    const aid = await create(alice, 'Poster助手');
    const rt = f.app.engine.runtimes.get(aid);
    // Equip mock channel with stageAttachment (mirrors real WechatChannel)
    rt.channel.stageAttachment = async att => ({
      id: randomUUID(),
      name: att.name,
      kind: att.kind || 'image',
      mime: 'image/png',
      size: Buffer.from(att.data, 'base64').length,
    });
    await rt.channel.pair({ id: 'bot-poster', userId: 'wx-poster-owner' });

    // 1. /help invite shows updated two-stage rules (no legacy $3/3d Pro copy)
    const helpCmd = await post(alice, aid, '/help invite');
    assert.equal(helpCmd.status, 202);
    assert.match(helpCmd.data.reply.text, /7 天 Max 体验/);
    assert.match(helpCmd.data.reply.text, /\+\$8 \/ \+\$15 永久加油包/);
    assert.doesNotMatch(helpCmd.data.reply.text, /3 天标准月卡 Pro/);

    // 2. WeChat /invite sends BOTH text reply AND personal QR invite poster PNG attachment
    const sentBefore = f.fake.sent.length;
    rt.channel.input('/invite', 'wx-invite-cmd-1');
    await until(() => f.fake.sent.slice(sentBefore).some(s => s.attachment?.kind === 'image' && /^clawbot-invite-INV-/.test(s.attachment.name)));
    const newSends = f.fake.sent.slice(sentBefore);
    assert.ok(newSends.some(s => s.text && s.text.includes('个人专属二维码邀请海报')));
    const imgSend = newSends.find(s => s.attachment?.kind === 'image');
    assert.ok(imgSend.attachment.size > 1000);

    // 3. Natural-language tool call: wxbot-cmd invite --args "poster" sends poster directly & returns posterSent: true
    const sentBeforeTool = f.fake.sent.length;
    let toolRes = null;
    rt.harness.run = async ({ onCommand, onEvent }) => {
      toolRes = await onCommand({ command: 'invite', args: 'poster' });
      onEvent({ type: 'message', itemId: 'ans-inv', text: '专属邀请海报和链接已经发给你啦！', phase: 'final_answer' });
      return { text: '专属邀请海报和链接已经发给你啦！' };
    };
    rt.channel.input('我想邀请朋友用，发我专属邀请海报和链接', 'wx-nl-invite-1');
    await until(() => toolRes && f.fake.sent.slice(sentBeforeTool).some(s => s.attachment?.kind === 'image'));
    assert.equal(toolRes.ok, true);
    assert.equal(toolRes.posterSent, true);
    assert.match(toolRes.text, /INV-[2-9A-HJ-NP-Z]{6}/);

    // 4. Web GET /api/referrals/poster returns real PNG for formal user & 403 for guest
    const pngResp = await fetch(`${f.base}/api/referrals/poster?download=1`, { headers: { Cookie: alice.cookie } });
    assert.equal(pngResp.status, 200);
    assert.equal(pngResp.headers.get('content-type'), 'image/png');
    assert.match(pngResp.headers.get('content-disposition') || '', /clawbot-invite-INV-/);
    const pngBuf = Buffer.from(await pngResp.arrayBuffer());
    assert.deepEqual(pngBuf.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const guest = f.client();
    await guest.request('/api/guest', {});
    const guestPoster = await fetch(`${f.base}/api/referrals/poster`, { headers: { Cookie: guest.cookie } });
    assert.equal(guestPoster.status, 403);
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
