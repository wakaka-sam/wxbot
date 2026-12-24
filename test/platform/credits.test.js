import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, register, create } from './helpers.js';
import { modelPricing, calculateCredits, calculateCostUsd, resolveCreditsScope } from '../../src/platform/credits.js';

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
    assert.match((await post(alice, aid, '/status')).data.reply.text, /\| 点数用量 \| 今日 447 点 · 本月 447 点（\/usage 查看明细） \|/);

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

    // Admin user directory (/api/admin/users) reports per-user credits
    const adminUsersRes = await admin.request('/api/admin/users');
    assert.equal(adminUsersRes.status, 200);
    const aliceDir = adminUsersRes.data.users.find(u => u.username === 'alice');
    assert.equal(aliceDir.credits.today, 447);
    assert.equal(aliceDir.credits.last7d, 447);
    assert.equal(aliceDir.credits.total, 447);
    assert.equal(aliceDir.credits.costUsd, 0.45);
  } finally {
    await f.close();
  }
});
