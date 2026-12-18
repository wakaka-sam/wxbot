import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, register, create } from './helpers.js';
import { modelPricing, calculateCredits } from '../../src/platform/credits.js';

const post = (client, id, text) => client.request(`/api/assistants/${id}/messages`, { text });

test('模型档位倍率与加权点数计算（含缓存降权与环境变量覆盖）', () => {
  assert.deepEqual(
    { tier: modelPricing('gemini-4-hydrogen-xhigh').tier, mult: modelPricing('gemini-4-hydrogen-xhigh').multiplier },
    { tier: 'light', mult: 0.5 }
  );
  assert.deepEqual(
    { tier: modelPricing('gemini-4-neon-low').tier, mult: modelPricing('gemini-4-neon-low').multiplier },
    { tier: 'light', mult: 0.5 }
  );
  assert.deepEqual(
    { tier: modelPricing('gpt-6-luna').tier, mult: modelPricing('gpt-6-luna').multiplier },
    { tier: 'standard', mult: 1 }
  );
  assert.deepEqual(
    { tier: modelPricing('gemini-4-neon-high').tier, mult: modelPricing('gemini-4-neon-high').multiplier },
    { tier: 'standard', mult: 1 }
  );
  assert.deepEqual(
    { tier: modelPricing('gpt-6.3-astra').tier, mult: modelPricing('gpt-6.3-astra').multiplier },
    { tier: 'pro', mult: 1.5 }
  );
  assert.deepEqual(
    { tier: modelPricing('claude-opus-5-5-medium').tier, mult: modelPricing('claude-opus-5-5-medium').multiplier },
    { tier: 'pro', mult: 1.5 }
  );
  assert.deepEqual(
    { tier: modelPricing('claude-opus-5-5-high').tier, mult: modelPricing('claude-opus-5-5-high').multiplier },
    { tier: 'flagship', mult: 2.5 }
  );
  // Unknown model falls back to standard 1x
  assert.equal(modelPricing('some-future-model').multiplier, 1);

  // Override via exact & prefix
  const overrides = JSON.stringify({ 'gpt-6-luna': 0.8, 'custom-*': { multiplier: 3, tier: 'flagship', tierLabel: '至尊' } });
  assert.equal(modelPricing('gpt-6-luna', { overrides }).multiplier, 0.8);
  assert.equal(modelPricing('custom-ultra', { overrides }).tierLabel, '至尊');
  assert.equal(modelPricing('custom-ultra', { overrides }).multiplier, 3);

  // Weighted credit math:
  // input=30k (30k) + cached=300k*0.1 (30k) + output=2k*5 (10k) = 70k -> 7 credits at 1x
  assert.equal(
    calculateCredits({ model: 'gpt-6-luna', inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000 }),
    7
  );
  // Same tokens on claude-opus-5-5-high (2.5x) -> round(7 * 2.5) = 18
  assert.equal(
    calculateCredits({ model: 'claude-opus-5-5-high', inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000 }),
    18
  );
  // Tiny non-zero usage -> min 1 credit; zero usage -> 0
  assert.equal(calculateCredits({ model: 'gemini-4-hydrogen-low', inputTokens: 50, outputTokens: 10 }), 1);
  assert.equal(calculateCredits({ model: 'gpt-6-luna', inputTokens: 0, outputTokens: 0, totalTokens: 0 }), 0);
});

test('/usage（含 /credits、/quota）、/status、GET /usage 与管理员看板折算点数联动', async () => {
  const f = await fixture();
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });

    const nowIso = new Date().toISOString();
    const oldIso = '2025-01-15T06:00:00.000Z';

    // Today: gpt-6-luna (7 credits) + claude-opus-5-5-high (18 credits) = 25 credits
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6-luna',
      inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000, totalTokens: 332000, createdAt: nowIso,
    });
    f.app.store.recordTokenUsage(aid, {
      harness: 'agy', model: 'claude-opus-5-5-high',
      inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000, totalTokens: 332000, createdAt: nowIso,
    });
    // Historical previous year: gemini-4-hydrogen-low -> 70k / 10k * 0.5 = 4 credits
    f.app.store.recordTokenUsage(aid, {
      harness: 'agy', model: 'gemini-4-hydrogen-low',
      inputTokens: 30000, cachedReadTokens: 300000, outputTokens: 2000, totalTokens: 332000, createdAt: oldIso,
    });

    // Snapshot includes lightweight usageSummary & modelPricing
    const snap = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(snap.usageSummary.billingMode, 'beta_free');
    assert.equal(snap.usageSummary.todayCredits, 25);
    assert.equal(snap.usageSummary.monthCredits, 25);
    assert.equal(snap.usageSummary.todayTurns, 2);
    assert.ok(snap.modelPricing.rateLabel);

    // GET /api/assistants/:id/usage
    const apiRes = await alice.request(`/api/assistants/${aid}/usage`);
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.data.usage.today.credits, 25);
    assert.equal(apiRes.data.usage.month.credits, 25);
    assert.equal(apiRes.data.usage.total.credits, 29);
    assert.equal(apiRes.data.usage.monthByModel.length, 2);
    assert.equal(apiRes.data.usage.monthByModel[0].model, 'claude-opus-5-5-high');
    assert.equal(apiRes.data.usage.monthByModel[0].credits, 18);

    // /usage & aliases /credits, /quota
    const usageCmd = await post(alice, aid, '/usage');
    assert.equal(usageCmd.status, 202);
    assert.match(usageCmd.data.reply.text, /公测期免费计点/);
    assert.match(usageCmd.data.reply.text, /今日已用：25 点（2 轮）/);
    assert.match(usageCmd.data.reply.text, /历史累计：29 点（3 轮）/);
    assert.match(usageCmd.data.reply.text, /claude-opus-5-5-high \[旗舰·2\.5x\]：18 点/);

    const aliasCmd = await post(alice, aid, '/credits');
    assert.match(aliasCmd.data.reply.text, /今日已用：25 点/);
    const quotaCmd = await post(alice, aid, '/quota');
    assert.match(quotaCmd.data.reply.text, /今日已用：25 点/);

    // /status includes concise credit summary
    const statusCmd = await post(alice, aid, '/status');
    assert.match(statusCmd.data.reply.text, /点数用量：今日 25 点 · 本月 25 点/);

    // Admin dashboard reports credits across totals, byUser, and byModel
    const dashRes = await admin.request('/api/admin/dashboard');
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.data.tokens.today.credits, 25);
    assert.equal(dashRes.data.tokens.total.credits, 29);
    const aliceDash = dashRes.data.tokens.byUser.find(u => u.username === 'alice');
    assert.equal(aliceDash.todayCredits, 25);
    assert.equal(aliceDash.credits, 29);
    const opusDash = dashRes.data.tokens.byModel.find(m => m.model === 'claude-opus-5-5-high');
    assert.equal(opusDash.credits, 18);
    assert.equal(opusDash.rateLabel, '2.5x');
  } finally {
    await f.close();
  }
});
