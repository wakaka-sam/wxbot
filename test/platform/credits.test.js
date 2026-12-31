import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, register, create, until } from './helpers.js';
import {
  modelPricing,
  calculateCredits,
  calculateCostUsd,
  calculateCostMicroUsd,
  resolveCreditsScope,
  shanghaiBoundaries,
  DEFAULT_FREE_DAILY_USD,
  DEFAULT_PRO_WEEKLY_USD,
  DEFAULT_MAX_WEEKLY_USD,
} from '../../src/platform/credits.js';

const post = (client, id, text) => client.request(`/api/assistants/${id}/messages`, { text });

test('OpenRouter 最新美元单价、微美元精确计算与档位权限（含自定义覆盖）', () => {
  const luna = modelPricing('gpt-6-luna');
  assert.equal(luna.tier, 'light');
  assert.equal(luna.requiredTier, 'free');
  assert.equal(luna.inputUsdPerM, 0.10);
  assert.equal(luna.cachedReadUsdPerM, 0.01);
  assert.equal(luna.outputUsdPerM, 0.50);
  assert.equal(luna.priceLabel, '$0.1/$0.5');

  const terra = modelPricing('gpt-6.1-terra');
  assert.equal(terra.requiredTier, 'pro');
  assert.equal(terra.inputUsdPerM, 1.00);
  assert.equal(terra.cachedReadUsdPerM, 0.05);
  assert.equal(terra.outputUsdPerM, 5.00);

  const sol = modelPricing('gpt-6.2-sol');
  assert.equal(sol.requiredTier, 'pro');
  assert.equal(sol.inputUsdPerM, 2.00);
  assert.equal(sol.cachedReadUsdPerM, 0.10);
  assert.equal(sol.outputUsdPerM, 10.00);

  const astra63 = modelPricing('gpt-6.3-astra');
  assert.equal(astra63.tier, 'flagship');
  assert.equal(astra63.requiredTier, 'max');
  assert.equal(astra63.inputUsdPerM, 8.00);
  assert.equal(astra63.cachedReadUsdPerM, 0.40);
  assert.equal(astra63.outputUsdPerM, 40.00);

  const cyber = modelPricing('gpt-6.2-cyber');
  assert.equal(cyber.requiredTier, 'max');
  assert.equal(cyber.inputUsdPerM, 40.00);
  assert.equal(cyber.outputUsdPerM, 200.00);

  const helium = modelPricing('gemini-helium-high');
  assert.equal(helium.inputUsdPerM, 1.50);
  assert.equal(helium.cachedReadUsdPerM, 0.075);
  assert.equal(helium.outputUsdPerM, 7.50);

  const neon = modelPricing('gemini-4-neon-high');
  assert.equal(neon.inputUsdPerM, 3.00);
  assert.equal(neon.cachedReadUsdPerM, 0.15);
  assert.equal(neon.outputUsdPerM, 15.00);

  const flash35 = modelPricing('gemini-3.5-flash');
  assert.equal(flash35.inputUsdPerM, 1.50);
  assert.equal(flash35.outputUsdPerM, 9.00);

  const opus56 = modelPricing('claude-opus-5.6');
  assert.equal(opus56.inputUsdPerM, 4.00);
  assert.equal(opus56.outputUsdPerM, 20.00);

  const overrides = JSON.stringify({
    'gpt-6-luna': 2,
    'custom-*': { inputUsdPerM: 4, cachedReadUsdPerM: 0.2, outputUsdPerM: 20, tierLabel: '定制' },
  });
  assert.equal(modelPricing('gpt-6-luna', { overrides }).inputUsdPerM, 0.20);
  assert.equal(modelPricing('custom-pro', { overrides }).inputUsdPerM, 4);

  // Luna: 30k*$0.10 + 300k*$0.01 + 2k*$0.50 = $0.007 = 7,000 microUsd
  const lunaCost = calculateCostUsd({ model: 'gpt-6-luna', inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000 });
  assert.ok(Math.abs(lunaCost - 0.007) < 1e-9);
  assert.equal(calculateCostMicroUsd({ model: 'gpt-6-luna', inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000 }), 7000);

  // Astra 6.3 on same tokens: $0.44 = 440,000 microUsd
  const astraCost = calculateCostUsd({ model: 'gpt-6.3-astra', inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000 });
  assert.ok(Math.abs(astraCost - 0.44) < 1e-9);
  assert.equal(calculateCostMicroUsd({ model: 'gpt-6.3-astra', inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000 }), 440000);

  // Micro-USD precision has no artificial $0.001 rounding inflation!
  // 50*$0.10 + 10*$0.50 = $0.00001 = 10 microUsd
  assert.equal(calculateCostMicroUsd({ model: 'gpt-6-luna', inputTokens: 50, outputTokens: 10 }), 10);
  assert.equal(calculateCostMicroUsd({ model: 'gpt-6-luna', inputTokens: 0, outputTokens: 0, totalTokens: 0 }), 0);

  const scope = resolveCreditsScope({ since: undefined, harness: undefined });
  assert.equal(scope.sinceLabel, '2026-12-17');
  assert.equal(scope.harnessLabel, 'all');
  assert.equal(resolveCreditsScope({ harness: 'codex' }).harnessLabel, 'codex');
});

test('/usage、/status、GET /usage 与管理员看板按 OpenRouter 美元统一统计 2026-12-17 起 Codex 与 Gemini/agy 对话', async () => {
  const f = await fixture();
  f.app.store.set('billing:wechat-trial-days', 0);
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });

    const nowIso = new Date().toISOString();
    const beforeCutoffIso = '2026-12-16T15:59:59.000Z';

    // 1. Codex today: gpt-6-luna ($0.007) + gpt-6.3-astra ($0.44) = $0.447
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6-luna',
      inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000, totalTokens: 332000, createdAt: nowIso,
    });
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.3-astra',
      inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000, totalTokens: 332000, createdAt: nowIso,
    });
    // 2. Agy / Gemini today: gemini-helium-high ($1.50/$0.075/$7.50)
    //    100k*$1.50 + 400k*$0.075 + 20k*$7.50 = $0.15 + $0.03 + $0.15 = $0.33
    f.app.store.recordTokenUsage(aid, {
      harness: 'agy', model: 'gemini-helium-high',
      inputTokens: 100000, cachedReadTokens: 400000, outputTokens: 20000, totalTokens: 520000, createdAt: nowIso,
    });
    // 3. Codex & Agy before 2026-12-17 -> excluded
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.3-astra',
      inputTokens: 500000, cachedReadTokens: 2000000, outputTokens: 20000, totalTokens: 2520000, createdAt: beforeCutoffIso,
    });
    f.app.store.recordTokenUsage(aid, {
      harness: 'agy', model: 'gemini-4-neon-high',
      inputTokens: 500000, cachedReadTokens: 2000000, outputTokens: 20000, totalTokens: 2520000, createdAt: beforeCutoffIso,
    });

    // Total today = $0.447 + $0.33 = $0.777 (3 turns)
    const snap = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(snap.usageSummary.billingMode, 'usd_tiered');
    assert.equal(snap.usageSummary.todayUsd, 0.777);
    assert.equal(snap.usageSummary.todayTurns, 3);
    assert.equal(snap.quota.period, 'daily');
    assert.equal(snap.quota.limitUsd, 1);
    assert.equal(snap.quota.usedUsd, 0.777);

    const apiRes = await alice.request(`/api/assistants/${aid}/usage`);
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.data.usage.today.costUsd, 0.777);
    assert.equal(apiRes.data.usage.total.costUsd, 0.777);
    assert.equal(apiRes.data.usage.monthByModel[0].model, 'gpt-6.3-astra');
    assert.equal(apiRes.data.usage.monthByModel[0].costUsd, 0.44);
    assert.equal(apiRes.data.usage.monthByModel[1].model, 'gemini-helium-high');
    assert.equal(apiRes.data.usage.monthByModel[1].costUsd, 0.33);

    const usageCmd = await post(alice, aid, '/usage');
    assert.equal(usageCmd.status, 202);
    assert.match(usageCmd.data.reply.text, /美元 · OpenRouter 口径/);
    assert.match(usageCmd.data.reply.text, /每日免费额度：今日已用 \$0\.78 \/ \$1\.00/);
    assert.match(usageCmd.data.reply.text, /\| 今日（\d{4}-\d{2}-\d{2}） \| \$0\.78 \| 3 轮 \|/);
    assert.match(usageCmd.data.reply.text, /\| gpt-6\.3-astra \| \$8\/\$40 \| \$0\.44 \| 1 轮 \|/);
    assert.match(usageCmd.data.reply.text, /\| gemini-helium-high \| \$1\.5\/\$7\.5 \| \$0\.33 \| 1 轮 \|/);

    assert.match((await post(alice, aid, '/status')).data.reply.text, /\| 美元用量 \| 今日 \$0\.78 · 本月 \$0\.78/);

    const dashRes = await admin.request('/api/admin/dashboard');
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.data.tokens.today.costUsd, 0.78);
    const aliceDir = (await admin.request('/api/admin/users')).data.users.find(u => u.username === 'alice');
    assert.equal(aliceDir.quota.period, 'daily');
    assert.equal(aliceDir.quota.limitUsd, 1);
    assert.equal(aliceDir.quota.usedUsd, 0.777);

    // Setting PLATFORM_AGY_CREDITS_SINCE excludes earlier agy turns without affecting codex turns
    const futureCutoff = new Date(Date.now() + 60_000).toISOString();
    const prevAgySince = process.env.PLATFORM_AGY_CREDITS_SINCE;
    process.env.PLATFORM_AGY_CREDITS_SINCE = futureCutoff;
    try {
      const snapNoHistAgy = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
      assert.equal(snapNoHistAgy.usageSummary.todayUsd, 0.447);
      assert.equal(snapNoHistAgy.quota.usedUsd, 0.447);
    } finally {
      if (prevAgySince === undefined) delete process.env.PLATFORM_AGY_CREDITS_SINCE;
      else process.env.PLATFORM_AGY_CREDITS_SINCE = prevAgySince;
    }
  } finally {
    await f.close();
  }
});

test('混合周期额度：Free $1/天（每日重置）+ Pro $20/周 + Max $50/周 + 永久加油包无缝抵扣 + 管理员豁免', async () => {
  assert.equal(DEFAULT_FREE_DAILY_USD, 1);
  assert.equal(DEFAULT_PRO_WEEKLY_USD, 20);
  assert.equal(DEFAULT_MAX_WEEKLY_USD, 50);

  const crossMonth = shanghaiBoundaries(Date.parse('2027-01-01T10:00:00+08:00'));
  assert.equal(crossMonth.weekStart, '2026-12-27T16:00:00.000Z');
  assert.equal(crossMonth.weekResetLabel, '2027-01-04 00:00');
  assert.equal(crossMonth.tomorrowResetLabel, '2027-01-02 00:00');

  const f = await fixture();
  f.app.store.set('billing:wechat-trial-days', 0);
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
    const { todayStart } = shanghaiBoundaries(nowMs);
    const yesterdayIso = new Date(Date.parse(todayStart) - 3600_000).toISOString();

    // Usage from YESTERDAY must NOT count toward Free user's daily $1.00 quota!
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.3-astra',
      inputTokens: 1_000_000, cachedReadTokens: 0, outputTokens: 0, totalTokens: 1_000_000, createdAt: yesterdayIso,
    });
    const beforeSnap = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(beforeSnap.quota.usedUsd, 0);
    assert.equal(beforeSnap.quota.exceeded, false);

    // Push Free user over $1.00 TODAY ($1.20)
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.2-sol',
      inputTokens: 600_000, cachedReadTokens: 0, outputTokens: 0, totalTokens: 600_000, createdAt: nowIso,
    });
    const webBlocked = await post(alice, aid, '免费超额');
    assert.equal(webBlocked.status, 429);
    assert.equal(webBlocked.data.code, 'WEEKLY_QUOTA_EXCEEDED');
    assert.match(webBlocked.data.error, /今日免费额度已用完/);

    // WeChat chat blocked too
    const sentBefore = f.fake.sent.length;
    rt.channel.input('微信免费超额', 'wx-q-1');
    await until(() => f.fake.sent.length > sentBefore && !rt.delivering);
    assert.match(f.fake.sent.at(-1).text, /今日免费额度已用完/);

    // Redeem a ¥15=$15 permanent top-up pack -> immediately unblocks chat!
    const packBatch = await admin.request('/api/admin/payments/redeem-codes/batch', { planId: 'pack_15', count: 1 });
    assert.equal(packBatch.status, 201);
    const packRedeem = await post(alice, aid, `/redeem ${packBatch.data.codes[0]}`);
    assert.equal(packRedeem.status, 202);
    assert.match(packRedeem.data.reply.text, /永久加油包兑换成功/);

    const afterPackSnap = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(afterPackSnap.quota.topupUsd, 15);
    assert.equal(afterPackSnap.quota.usingTopup, true);
    assert.equal(afterPackSnap.quota.exceeded, false);

    // Upgrade to Standard Pro ($20/week) via redeem code
    const proBatch = await admin.request('/api/admin/payments/redeem-codes/batch', { planId: 'pro_month', count: 1 });
    await post(alice, aid, `/redeem ${proBatch.data.codes[0]}`);
    const proSnap = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(proSnap.quota.tier, 'pro');
    assert.equal(proSnap.quota.period, 'weekly');
    assert.equal(proSnap.quota.limitUsd, 20);
    assert.equal(proSnap.quota.exceeded, false);

    // Upgrade to Flagship Max ($50/week) via redeem code -> 2:1 conversion of remaining Pro days!
    const maxBatch = await admin.request('/api/admin/payments/redeem-codes/batch', { planId: 'max_month', count: 1 });
    const maxRedeem = await post(alice, aid, `/redeem ${maxBatch.data.codes[0]}`);
    assert.match(maxRedeem.data.reply.text, /2:1 折算/);
    const maxSnap = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(maxSnap.quota.tier, 'max');
    assert.equal(maxSnap.quota.limitUsd, 50);
    assert.equal(maxSnap.wallet.remainingDays, 45); // 30 Pro -> 15 Max + 30 Max = 45 days!

    // Admin is always exempt
    f.app.store.recordTokenUsage(adminAid, {
      harness: 'codex', model: 'gpt-6.3-astra',
      inputTokens: 10_000_000, cachedReadTokens: 0, outputTokens: 0, totalTokens: 10_000_000, createdAt: nowIso,
    });
    assert.equal((await post(admin, adminAid, '管理员照常对话')).status, 202);
  } finally {
    await f.close();
  }
});
