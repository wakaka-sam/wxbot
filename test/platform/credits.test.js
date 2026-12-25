import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, register, create, until } from './helpers.js';
import { modelPricing, calculateCredits, calculateCostUsd, resolveCreditsScope, shanghaiBoundaries, DEFAULT_WEEKLY_CREDIT_LIMIT, DEFAULT_MEMBER_WEEKLY_CREDIT_LIMIT } from '../../src/platform/credits.js';

const post = (client, id, text) => client.request(`/api/assistants/${id}/messages`, { text });

test('OpenRouter 单价、相对 Luna 倍率与点数精确计算（含自定义覆盖）', () => {
  const luna = modelPricing('gpt-6-luna');
  assert.equal(luna.tier, 'light');
  assert.equal(luna.multiplier, 1);
  assert.equal(luna.inputUsdPerM, 0.10);
  assert.equal(luna.cachedReadUsdPerM, 0.01);
  assert.equal(luna.outputUsdPerM, 0.50);
  assert.equal(luna.priceLabel, '$0.1/$0.5');

  const sol = modelPricing('gpt-6.1-sol');
  assert.equal(sol.tier, 'standard');
  assert.equal(sol.multiplier, 20);
  assert.equal(sol.inputUsdPerM, 2.00);
  assert.equal(sol.cachedReadUsdPerM, 0.10);
  assert.equal(sol.outputUsdPerM, 10.00);

  const astra63 = modelPricing('gpt-6.3-astra');
  assert.equal(astra63.tier, 'flagship');
  assert.equal(astra63.multiplier, 80);
  assert.equal(astra63.inputUsdPerM, 8.00);
  assert.equal(astra63.cachedReadUsdPerM, 0.40);
  assert.equal(astra63.outputUsdPerM, 40.00);

  const astra6 = modelPricing('gpt-6-astra');
  assert.equal(astra6.multiplier, 100);
  assert.equal(astra6.inputUsdPerM, 10.00);
  assert.equal(astra6.outputUsdPerM, 50.00);

  // Override supports both exact USD object and simple relative multiplier
  const overrides = JSON.stringify({
    'gpt-6-luna': 2,
    'custom-*': { inputUsdPerM: 4, cachedReadUsdPerM: 0.2, outputUsdPerM: 20, tierLabel: '定制' },
  });
  assert.equal(modelPricing('gpt-6-luna', { overrides }).inputUsdPerM, 0.20);
  assert.equal(modelPricing('gpt-6-luna', { overrides }).multiplier, 2);
  assert.equal(modelPricing('custom-pro', { overrides }).inputUsdPerM, 4);
  assert.equal(modelPricing('custom-pro', { overrides }).tierLabel, '定制');

  // Luna: 30k*$0.10 + 300k*$0.01 + 2k*$0.50 = $0.003 + $0.003 + $0.001 = $0.007 -> 7 credits
  const lunaCost = calculateCostUsd({ model: 'gpt-6-luna', inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000 });
  assert.ok(Math.abs(lunaCost - 0.007) < 1e-9);
  assert.equal(calculateCredits({ model: 'gpt-6-luna', inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000 }), 7);

  // Astra 6.3 on same tokens: 30k*$8 + 300k*$0.40 + 2k*$40 = $0.24 + $0.12 + $0.08 = $0.44 -> 440 credits (~63x Luna!)
  const astraCost = calculateCostUsd({ model: 'gpt-6.3-astra', inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000 });
  assert.ok(Math.abs(astraCost - 0.44) < 1e-9);
  assert.equal(calculateCredits({ model: 'gpt-6.3-astra', inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000 }), 440);

  // Tiny non-zero usage -> min 1 credit; zero -> 0
  assert.equal(calculateCredits({ model: 'gpt-6-luna', inputTokens: 50, outputTokens: 10 }), 1);
  assert.equal(calculateCredits({ model: 'gpt-6-luna', inputTokens: 0, outputTokens: 0, totalTokens: 0 }), 0);

  // Default scope: 2026-12-17 Shanghai midnight + codex only
  const scope = resolveCreditsScope({ since: undefined, harness: undefined });
  assert.equal(scope.sinceLabel, '2026-12-17');
  assert.equal(scope.sinceIso, '2026-12-16T16:00:00.000Z');
  assert.equal(scope.harnessLabel, 'codex');
  assert.equal(scope.harnesses.has('codex'), true);
  assert.equal(scope.harnesses.has('agy'), false);
});

test('/usage、/status、GET /usage 与管理员看板仅统计 2026-12-17 起 Codex 对话，排除历史 Gemini/agy', async () => {
  const f = await fixture();
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });

    const nowIso = new Date().toISOString();
    const beforeCutoffIso = '2026-12-16T15:59:59.000Z'; // Before 2026-12-17 00:00 CST

    // 1. Codex today: gpt-6-luna (7 credits) + gpt-6.3-astra (440 credits) = 447 credits
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6-luna',
      inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000, totalTokens: 332000, createdAt: nowIso,
    });
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.3-astra',
      inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000, totalTokens: 332000, createdAt: nowIso,
    });
    // 2. Agy / Gemini today -> MUST BE EXCLUDED from credits
    f.app.store.recordTokenUsage(aid, {
      harness: 'agy', model: 'gemini-4-neon-high',
      inputTokens: 500000, cachedReadTokens: 2000000, outputTokens: 20000, totalTokens: 2520000, createdAt: nowIso,
    });
    // 3. Codex before 2026-12-17 cutoff -> MUST BE EXCLUDED from credits
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.3-astra',
      inputTokens: 500000, cachedReadTokens: 2000000, outputTokens: 20000, totalTokens: 2520000, createdAt: beforeCutoffIso,
    });

    // Snapshot usageSummary counts ONLY the 2 codex turns since 2026-12-17
    const snap = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(snap.usageSummary.billingMode, 'beta_free');
    assert.equal(snap.usageSummary.since, '2026-12-17');
    assert.equal(snap.usageSummary.harness, 'codex');
    assert.equal(snap.usageSummary.todayCredits, 447);
    assert.equal(snap.usageSummary.monthCredits, 447);
    assert.equal(snap.usageSummary.todayTurns, 2);

    // GET /api/assistants/:id/usage
    const apiRes = await alice.request(`/api/assistants/${aid}/usage`);
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.data.usage.today.credits, 447);
    assert.equal(apiRes.data.usage.total.credits, 447);
    assert.equal(apiRes.data.usage.total.turns, 2);
    assert.equal(apiRes.data.usage.monthByModel.length, 2);
    assert.equal(apiRes.data.usage.monthByModel[0].model, 'gpt-6.3-astra');
    assert.equal(apiRes.data.usage.monthByModel[0].credits, 440);
    assert.equal(apiRes.data.usage.monthByModel[1].model, 'gpt-6-luna');
    assert.equal(apiRes.data.usage.monthByModel[1].credits, 7);

    // /usage & aliases /credits, /quota
    const usageCmd = await post(alice, aid, '/usage');
    assert.equal(usageCmd.status, 202);
    assert.match(usageCmd.data.reply.text, /点数用量统计/);
    assert.match(usageCmd.data.reply.text, /\| 周期 \| 已用点数 \| 对话轮数 \|\n\| --- \| --- \| --- \|/);
    assert.match(usageCmd.data.reply.text, /\| 今日（\d{4}-\d{2}-\d{2}） \| 447 点 \| 2 轮 \|/);
    assert.match(usageCmd.data.reply.text, /\| 累计 \| 447 点 \| 2 轮 \|/);
    assert.match(usageCmd.data.reply.text, /\| 模型 \| 档位\/倍率 \| 已用点数 \| 轮数 \|\n\| --- \| --- \| --- \| --- \|/);
    assert.match(usageCmd.data.reply.text, /\| gpt-6\.3-astra \| 旗舰·80x \| 440 点 \| 1 轮 \|/);
    assert.match(usageCmd.data.reply.text, /\| gpt-6-luna \| 经济·1x \| 7 点 \| 1 轮 \|/);
    assert.match(usageCmd.data.reply.text, /发送 \/modellist 查看全部模型倍率。$/);
    assert.doesNotMatch(usageCmd.data.reply.text, /计点规则|公测期免费计点|档位参考|gemini-4-neon-high/);

    assert.match((await post(alice, aid, '/credits')).data.reply.text, /\| 今日（\d{4}-\d{2}-\d{2}） \| 447 点 \| 2 轮 \|/);
    assert.match((await post(alice, aid, '/quota')).data.reply.text, /\| 今日（\d{4}-\d{2}-\d{2}） \| 447 点 \| 2 轮 \|/);

    // /status summary
    assert.match((await post(alice, aid, '/status')).data.reply.text, /\| 点数用量 \| 今日 447 点 · 本月 447 点（\/quota 查看明细） \|/);

    // Admin dashboard credits exclude agy and pre-cutoff codex
    const dashRes = await admin.request('/api/admin/dashboard');
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.data.tokens.creditsScope.since, '2026-12-17');
    assert.equal(dashRes.data.tokens.creditsScope.harness, 'codex');
    assert.equal(dashRes.data.tokens.today.credits, 447);
    assert.equal(dashRes.data.tokens.total.credits, 447);
    const aliceDash = dashRes.data.tokens.byUser.find(u => u.username === 'alice');
    assert.equal(aliceDash.todayCredits, 447);
    assert.equal(aliceDash.credits, 447);
    const geminiDash = dashRes.data.tokens.byModel.find(m => m.model === 'gemini-4-neon-high');
    assert.equal(geminiDash.credits, 0);
    const astraDash = dashRes.data.tokens.byModel.find(m => m.model === 'gpt-6.3-astra');
    assert.equal(astraDash.credits, 440);
    assert.equal(astraDash.rateLabel, '80x');
    const aliceTop = dashRes.data.topUsers.find(u => u.username === 'alice');
    assert.equal(aliceTop.creditsTotal, 447);
    assert.equal(aliceTop.creditsToday, 447);

    // Admin user directory (/api/admin/users) reports per-user credits & weeklyQuota
    const adminUsersRes = await admin.request('/api/admin/users');
    assert.equal(adminUsersRes.status, 200);
    const aliceDir = adminUsersRes.data.users.find(u => u.username === 'alice');
    assert.equal(aliceDir.credits.today, 447);
    assert.equal(aliceDir.credits.last7d, 447);
    assert.equal(aliceDir.credits.total, 447);
    assert.equal(aliceDir.credits.costUsd, 0.45);
    assert.equal(aliceDir.weeklyQuota.used, 447);
    assert.equal(aliceDir.weeklyQuota.limit, 20000);
    assert.equal(aliceDir.weeklyQuota.member, false);
  } finally {
    await f.close();
  }
});

test('每周额度上限（默认 20,000 点）：/quota 查询、跨周边界、双端拦截、智能任务暂停与管理员豁免', async () => {
  assert.equal(DEFAULT_WEEKLY_CREDIT_LIMIT, 20000);
  // Check Monday 00:00 CST boundary including cross-month week (2027-01-01 Friday -> week starts Monday 2026-12-28)
  const crossMonth = shanghaiBoundaries(Date.parse('2027-01-01T10:00:00+08:00'));
  assert.equal(crossMonth.weekStart, '2026-12-27T16:00:00.000Z');
  assert.equal(crossMonth.weekRangeLabel, '12-28 ~ 01-03');
  assert.equal(crossMonth.weekResetLabel, '2027-01-04 00:00');
  // Sunday 23:30 CST belongs to current week, Monday 00:05 CST starts new week
  const sunNight = shanghaiBoundaries(Date.parse('2026-12-27T23:30:00+08:00'));
  const monMorning = shanghaiBoundaries(Date.parse('2026-12-28T00:05:00+08:00'));
  assert.equal(sunNight.weekStart, '2026-12-20T16:00:00.000Z');
  assert.equal(monMorning.weekStart, '2026-12-27T16:00:00.000Z');

  const f = await fixture();
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const rt = f.app.engine.runtimes.get(aid);
    await rt.channel.pair();

    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });
    const adminAid = await create(admin, 'Admin助手');
    await f.app.engine.runtimes.get(adminAid).channel.pair();

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const { weekStart } = shanghaiBoundaries(nowMs);
    const lastWeekIso = new Date(Date.parse(weekStart) - 3600_000).toISOString();

    // Record 25,000 credits in LAST week (before Monday 00:00 CST) -> must NOT count toward this week!
    // gpt-6.3-astra: 1M input ($8) + 425K output ($17) = $25 -> 25,000 credits
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.3-astra',
      inputTokens: 1_000_000, cachedReadTokens: 0, outputTokens: 425_000, totalTokens: 1_425_000, createdAt: lastWeekIso,
    });

    // Under weekly cap: /quota shows 0 / 20,000, chat still allowed
    const beforeQuota = await post(alice, aid, '/quota');
    assert.equal(beforeQuota.status, 202);
    assert.match(beforeQuota.data.reply.text, /每周额度：已用 0 点 \/ 20,000 点（剩余 20,000 点 · 0%/);
    const okChat = await post(alice, aid, '正常对话');
    assert.equal(okChat.status, 202);
    await until(() => f.fake.runs.length === 1 && !rt.draining);

    // Push alice over 20,000 credits THIS week (20,500 credits)
    // gpt-6.3-astra: 1M input ($8) + 312.5K output ($12.5) = $20.5 -> 20,500 credits
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.3-astra',
      inputTokens: 1_000_000, cachedReadTokens: 0, outputTokens: 312_500, totalTokens: 1_312_500, createdAt: nowIso,
    });

    // Snapshot & GET /usage report exceeded weeklyQuota
    const snap = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(snap.weeklyQuota.limit, 20000);
    assert.equal(snap.weeklyQuota.used, 20500);
    assert.equal(snap.weeklyQuota.remaining, 0);
    assert.equal(snap.weeklyQuota.exceeded, true);

    const usageApi = await alice.request(`/api/assistants/${aid}/usage`);
    assert.equal(usageApi.status, 200);
    assert.equal(usageApi.data.weeklyQuota.exceeded, true);
    assert.equal(usageApi.data.weeklyQuota.used, 20500);

    // Web chat blocked with 429 WEEKLY_QUOTA_EXCEEDED
    const webBlocked = await post(alice, aid, '超限后网页发消息');
    assert.equal(webBlocked.status, 429);
    assert.equal(webBlocked.data.code, 'WEEKLY_QUOTA_EXCEEDED');
    assert.match(webBlocked.data.error, /20,000 点/);

    // /quota still works while blocked!
    const quotaWhileBlocked = await post(alice, aid, '/quota');
    assert.equal(quotaWhileBlocked.status, 202);
    assert.match(quotaWhileBlocked.data.reply.text, /每周额度：已用 20,500 点 \/ 20,000 点（已达上限/);

    // WeChat chat blocked with quota notice, model NOT called
    const sentBefore = f.fake.sent.length;
    rt.channel.input('超限后微信发消息', 'wx-quota-1');
    await until(() => f.fake.sent.length > sentBefore && !rt.delivering);
    assert.equal(f.fake.runs.length, 1); // still 1, no new run!
    assert.match(f.fake.sent.at(-1).text, /本周额度已达上限/);
    assert.match(f.fake.sent.at(-1).text, /\/quota/);

    // Scheduled agent task is skipped while reminder still runs
    const dueAt = new Date(nowMs + 5000).toISOString();
    f.app.engine.schedules.request(aid, { action: 'add', requestId: 'quota-test-agent-1', name: '智能任务', mode: 'agent', prompt: '查天气', spec: { type: 'once', at: dueAt } }, nowMs);
    f.app.engine.schedules.request(aid, { action: 'add', requestId: 'quota-test-rem-1', name: '喝水提醒', mode: 'reminder', prompt: '喝水', spec: { type: 'once', at: dueAt } }, nowMs);
    f.app.engine.tickSchedules(nowMs + 10_000);
    await until(() => f.fake.sent.some(s => s.text.includes('喝水')) && !rt.delivering);
    assert.equal(f.fake.runs.length, 1); // agent task did not invoke model

    // Admin is exempt even with > 20,000 credits this week
    f.app.store.recordTokenUsage(adminAid, {
      harness: 'codex', model: 'gpt-6.3-astra',
      inputTokens: 1_000_000, cachedReadTokens: 0, outputTokens: 425_000, totalTokens: 1_425_000, createdAt: nowIso,
    });
    const adminQuota = await post(admin, adminAid, '/quota');
    assert.match(adminQuota.data.reply.text, /管理员 \/ 白名单不限额/);
    const adminChat = await post(admin, adminAid, '管理员照常对话');
    assert.equal(adminChat.status, 202);
    await until(() => f.fake.runs.length === 2);

    // Setting PLATFORM_WEEKLY_QUOTA_SINCE to a timestamp after earlier usage resets everyone's weekly quota cleanly to 0
    const prevQuotaSince = process.env.PLATFORM_WEEKLY_QUOTA_SINCE;
    try {
      process.env.PLATFORM_WEEKLY_QUOTA_SINCE = new Date(nowMs + 60_000).toISOString();
      const resetQuota = await post(alice, aid, '/quota');
      assert.equal(resetQuota.status, 202);
      assert.match(resetQuota.data.reply.text, /每周额度：已用 0 点 \/ 20,000 点（剩余 20,000 点 · 0%，\d{2}-\d{2} \d{2}:\d{2} 起计，/);
      assert.match(resetQuota.data.reply.text, /\| 本周（\d{2}-\d{2} \d{2}:\d{2} 起） \| 0 点 \| 0 轮 \|/);
      const unblockedChat = await post(alice, aid, '清零后恢复对话');
      assert.equal(unblockedChat.status, 202);
      await until(() => f.fake.runs.length === 3);
    } finally {
      if (prevQuotaSince === undefined) delete process.env.PLATFORM_WEEKLY_QUOTA_SINCE;
      else process.env.PLATFORM_WEEKLY_QUOTA_SINCE = prevQuotaSince;
    }
  } finally {
    await f.close();
  }
});

test('月卡会员周额度自动提升至 200,000 点（兑换即生效，到期回落 20,000 点）', async () => {
  assert.equal(DEFAULT_MEMBER_WEEKLY_CREDIT_LIMIT, 200000);
  const f = await fixture();
  try {
    const bob = await register(f, 'bob');
    const aid = await create(bob, 'Bob助手');
    const rt = f.app.engine.runtimes.get(aid);
    await rt.channel.pair();

    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });

    const nowIso = new Date().toISOString();

    // Record 25,000 credits this week -> ordinary user is blocked (> 20,000)
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.3-astra',
      inputTokens: 1_000_000, cachedReadTokens: 0, outputTokens: 425_000, totalTokens: 1_425_000, createdAt: nowIso,
    });
    const blockedBefore = await post(bob, aid, '未开月卡超限');
    assert.equal(blockedBefore.status, 429);
    assert.equal(blockedBefore.data.code, 'WEEKLY_QUOTA_EXCEEDED');
    assert.match(blockedBefore.data.error, /200,000 点/);

    // Admin issues a monthly-pass redeem code and bob redeems via /redeem
    const batch = await admin.request('/api/admin/payments/redeem-codes/batch', { planId: 'month_1', quantity: 1 });
    assert.equal(batch.status, 201);
    const code = batch.data.codes[0];

    const redeemReply = await post(bob, aid, `/redeem ${code}`);
    assert.equal(redeemReply.status, 202);
    assert.match(redeemReply.data.reply.text, /月卡专享每周额度：200,000 点\/周/);

    // Immediately lifted to 200,000 weekly quota!
    const snap = (await bob.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(snap.weeklyQuota.member, true);
    assert.equal(snap.weeklyQuota.limit, 200000);
    assert.equal(snap.weeklyQuota.used, 25000);
    assert.equal(snap.weeklyQuota.remaining, 175000);
    assert.equal(snap.weeklyQuota.exceeded, false);

    const quotaReply = await post(bob, aid, '/quota');
    assert.match(quotaReply.data.reply.text, /每周额度：已用 25,000 点 \/ 200,000 点（月卡专享，剩余 175,000 点/);

    const settingsReply = await post(bob, aid, '/settings');
    assert.match(settingsReply.data.reply.text, /每周额度上限：200,000 点（月卡专享/);

    // Chat is immediately unblocked!
    const okChat = await post(bob, aid, '开月卡后恢复对话');
    assert.equal(okChat.status, 202);
    await until(() => f.fake.runs.length === 1 && !rt.draining);

    // Push bob to 205,000 credits (+180,000 -> 205,000 > 200,000) -> blocked at 200,000!
    // gpt-6.3-astra: 10M input ($80) + 2.5M output ($100) = $180 -> 180,000 credits
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.3-astra',
      inputTokens: 10_000_000, cachedReadTokens: 0, outputTokens: 2_500_000, totalTokens: 12_500_000, createdAt: nowIso,
    });
    const blockedMember = await post(bob, aid, '月卡也超 20 万');
    assert.equal(blockedMember.status, 429);
    assert.equal(blockedMember.data.code, 'WEEKLY_QUOTA_EXCEEDED');
    assert.match(blockedMember.data.error, /200,000 点/);
    assert.doesNotMatch(blockedMember.data.error, /开通月卡可将周额度提升/);

    // If monthly pass expires, weekly quota falls back to 20,000
    const bobUser = f.app.store.db.prepare('SELECT id FROM users WHERE username=?').get('bob');
    f.app.store.db.prepare('UPDATE wallets SET plan_expires_at=? WHERE user_id=?').run(Date.now() - 60_000, bobUser.id);
    const expiredSnap = (await bob.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(expiredSnap.weeklyQuota.member, false);
    assert.equal(expiredSnap.weeklyQuota.limit, 20000);
  } finally {
    await f.close();
  }
});
