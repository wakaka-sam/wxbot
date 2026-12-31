import test from 'node:test';
import assert from 'node:assert/strict';
import { agentConfig, parseCodexProviderToml } from '../../src/platform/adapters/codex-policy.js';
import { Sub2ApiBridge } from '../../src/platform/sub2api-bridge.js';
import { buildAdminDashboard } from '../../src/platform/dashboard.js';
import { fixture, register, create } from './helpers.js';

function createFakeSub2ApiPg() {
  let nextUserId = 100;
  const users = new Map(); // id -> { id, email, balance, total_recharged, status, username }
  const apiKeys = new Map(); // key -> { user_id, key, name, group_id, status, rate_limit_7d, usage_7d }
  const subs = new Map(); // `${user_id}:${group_id}` -> { user_id, group_id, status, expires_at, daily_usage_usd, weekly_usage_usd }
  const usageLogs = []; // { api_key, model, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, actual_cost, created_at }
  const groups = new Map([
    [8, { id: 8, daily_limit_usd: null, weekly_limit_usd: null }],
    [16, { id: 16, daily_limit_usd: 1, weekly_limit_usd: null }],
    [17, { id: 17, daily_limit_usd: null, weekly_limit_usd: 20 }],
    [18, { id: 18, daily_limit_usd: null, weekly_limit_usd: 50 }],
  ]);
  const calls = [];

  function runner(sql) {
    calls.push(sql);
    const s = sql.trim();

    // 1. Lookup user by lower(email)
    let m = s.match(/lower\(email\)\s*=\s*'([^']+)'/i);
    if (m && s.includes('FROM users')) {
      const target = m[1].toLowerCase();
      for (const u of users.values()) {
        if (u.email.toLowerCase() === target) {
          return JSON.stringify({ id: u.id, email: u.email });
        }
      }
      return '';
    }

    // 2. Lookup api_key for bindByExistingApiKey (not live state query)
    m = s.match(/WHERE k\.key = '([^']+)'/);
    if (m && s.includes('FROM api_keys k') && !s.includes('json_build_object')) {
      const k = apiKeys.get(m[1]);
      if (!k) return '';
      const u = users.get(k.user_id);
      if (!u) return '';
      return JSON.stringify({ user_id: u.id, email: u.email, user_status: u.status, key_status: k.status });
    }

    // 3. Insert new user
    m = s.match(/INSERT INTO users[\s\S]*?VALUES\s*\(\s*'([^']+)'/);
    if (m) {
      const email = m[1];
      for (const u of users.values()) {
        if (u.email.toLowerCase() === email.toLowerCase()) {
          return JSON.stringify({ id: u.id, email: u.email });
        }
      }
      const id = nextUserId++;
      const rec = { id, email, balance: 0, total_recharged: 0, status: 'active' };
      users.set(id, rec);
      return JSON.stringify({ id, email });
    }

    // 4. Read balance of previous synthetic user
    m = s.match(/SELECT email, balance FROM users WHERE id = (\d+)/);
    if (m) {
      const u = users.get(Number(m[1]));
      return u ? JSON.stringify({ email: u.email, balance: u.balance }) : '';
    }

    // 5. Credit user balance
    m = s.match(/UPDATE users\s+SET balance = balance \+ ([0-9.]+)[\s\S]*?WHERE id = (\d+)/);
    if (m) {
      const u = users.get(Number(m[2]));
      if (u) {
        u.balance += Number(m[1]);
        u.total_recharged += Number(m[1]);
      }
      return '';
    }

    // 5b. syncExternalUsage CTE (subscription first, then balance overflow)
    if (s.startsWith('WITH day_bound AS')) {
      const uid = Number(s.match(/WHERE s\.user_id = (\d+)/)?.[1]);
      const gid = Number(s.match(/AND s\.group_id = (\d+)/)?.[1]);
      const amt = Number(s.match(/LEAST\(([0-9.]+)::numeric/)?.[1]);
      const isDaily = s.includes('(daily_limit - cur_daily)');
      const u = users.get(uid);
      const sub = subs.get(`${uid}:${gid}`);
      const g = groups.get(gid) || {};
      if (!u || !sub) return '';
      const limit = Number(isDaily ? g.daily_limit_usd : g.weekly_limit_usd) || 0;
      const curUsed = Number(isDaily ? sub.daily_usage_usd : sub.weekly_usage_usd) || 0;
      const subCharge = Math.min(amt, Math.max(0, limit - curUsed));
      const overflow = Math.max(0, amt - subCharge);
      const balCharge = Math.min(Math.max(0, u.balance), overflow);
      sub.daily_usage_usd = Number((sub.daily_usage_usd + subCharge).toFixed(8));
      sub.weekly_usage_usd = Number((sub.weekly_usage_usd + subCharge).toFixed(8));
      if (!sub.weekly_window_start) sub.weekly_window_start = new Date().toISOString();
      u.balance = Number(Math.max(0, u.balance - balCharge).toFixed(8));
      return JSON.stringify({
        sub_charge: subCharge,
        bal_charge: balCharge,
        balance_after: u.balance,
        daily_usage_usd: sub.daily_usage_usd,
        weekly_usage_usd: sub.weekly_usage_usd,
      });
    }

    // 5c. Rotate single API key (UPDATE api_keys SET key = newKey ... WHERE key = oldKey RETURNING ...)
    m = s.match(/UPDATE api_keys\s+SET key = '([^']+)'[\s\S]*?WHERE key = '([^']+)'[\s\S]*?AND user_id = (\d+)/);
    if (m) {
      const [, newKey, oldKey, uidStr] = m;
      const rec = apiKeys.get(oldKey);
      if (!rec || rec.user_id !== Number(uidStr)) return '';
      apiKeys.delete(oldKey);
      const next = { ...rec, id: rec.id || 999, key: newKey };
      apiKeys.set(newKey, next);
      return JSON.stringify(next);
    }

    // 6a. Batch live state query (getBatchLiveState)
    if (s.includes('AS sub2api_user_id') && s.includes('AS subs') && s.includes('WHERE u.id IN (')) {
      const ids = (s.match(/WHERE u\.id IN \(([^)]+)\)/)?.[1] || '').split(',').map(x => Number(x.trim())).filter(Boolean);
      const out = [];
      for (const uid of ids) {
        const u = users.get(uid);
        if (!u) continue;
        const userSubs = [];
        for (const sub of subs.values()) {
          if (sub.user_id !== uid) continue;
          const g = groups.get(sub.group_id) || {};
          userSubs.push({
            group_id: sub.group_id,
            status: sub.status,
            expires_at: sub.expires_at,
            daily_usage_usd: sub.daily_usage_usd,
            weekly_usage_usd: sub.weekly_usage_usd,
            weekly_window_start: sub.weekly_window_start || null,
            daily_limit_usd: g.daily_limit_usd,
            weekly_limit_usd: g.weekly_limit_usd,
          });
        }
        out.push({ sub2api_user_id: uid, email: u.email, balance: u.balance, status: u.status, subs: userSubs });
      }
      return JSON.stringify(out);
    }

    // 6b. Managed key usage_logs query (getManagedUsageRows)
    if (s.includes('FROM usage_logs ul') && s.includes('WHERE k.key IN (')) {
      const keysPart = s.match(/WHERE k\.key IN \(([^)]+)\)/)?.[1] || '';
      const allowed = new Set([...keysPart.matchAll(/'([^']+)'/g)].map(x => x[1]));
      const since = s.match(/ul\.created_at >= '([^']+)'::timestamptz/)?.[1] || null;
      const out = usageLogs.filter(r => allowed.has(r.api_key) && (!since || r.created_at >= since));
      return JSON.stringify(out);
    }

    // 6. Live state query
    m = s.match(/WHERE u\.id = (\d+) AND u\.deleted_at IS NULL/);
    if (m && s.includes('json_build_object')) {
      const uid = Number(m[1]);
      const u = users.get(uid);
      if (!u) return '';
      const gm = s.match(/s\.group_id = (\d+)/);
      const gid = gm ? Number(gm[1]) : 16;
      const sub = subs.get(`${uid}:${gid}`) || null;
      const g = groups.get(gid) || {};
      const km = s.match(/k\.key = '([^']+)'/);
      const extK = km ? apiKeys.get(km[1]) : null;
      return JSON.stringify({
        email: u.email,
        balance: u.balance,
        status: u.status,
        sub: sub ? {
          group_id: sub.group_id,
          status: sub.status,
          expires_at: sub.expires_at,
          daily_usage_usd: sub.daily_usage_usd,
          weekly_usage_usd: sub.weekly_usage_usd,
          weekly_window_start: sub.weekly_window_start || null,
          daily_limit_usd: g.daily_limit_usd,
          weekly_limit_usd: g.weekly_limit_usd,
        } : null,
        ext_key: extK ? {
          status: extK.status,
          rate_limit_7d: extK.rate_limit_7d,
          usage_7d: extK.usage_7d,
          group_id: extK.group_id,
        } : null,
      });
    }

    // 7. Provision transaction block (subscriptions + 3 api keys)
    if (s.startsWith('BEGIN;')) {
      const subM = s.match(/INSERT INTO user_subscriptions[\s\S]*?VALUES \((\d+), (\d+), now\(\), '([^']+)'::timestamptz, 'active'/);
      if (subM) {
        const uid = Number(subM[1]);
        const gid = Number(subM[2]);
        const exp = subM[3];
        // Deactivate others
        for (const [k, v] of subs.entries()) {
          if (v.user_id === uid && v.group_id !== gid) v.status = 'expired';
        }
        const cur = subs.get(`${uid}:${gid}`);
        subs.set(`${uid}:${gid}`, {
          user_id: uid,
          group_id: gid,
          status: 'active',
          expires_at: exp,
          daily_usage_usd: cur?.daily_usage_usd || 0,
          weekly_usage_usd: cur?.weekly_usage_usd || 0,
          weekly_window_start: cur?.weekly_window_start || null,
        });
      }

      const keyRe = /SELECT (\d+), '(sk-[a-f0-9]+)', '([^']+)', (\d+), '([^']+)'(?:, ([0-9.]+))?/g;
      let km;
      while ((km = keyRe.exec(s)) !== null) {
        const [, uidStr, key, name, gidStr, status, limit7d] = km;
        if (!apiKeys.has(key)) {
          apiKeys.set(key, {
            user_id: Number(uidStr),
            key,
            name,
            group_id: Number(gidStr),
            status,
            rate_limit_7d: Number(limit7d || 0),
            usage_7d: 0,
          });
        }
      }
      const updRe = /UPDATE api_keys\s+SET group_id = (\d+),\s*status = '([^']+)'(?:,\s*rate_limit_7d = ([0-9.]+))?[\s\S]*?WHERE key = '(sk-[a-f0-9]+)'/g;
      let um;
      while ((um = updRe.exec(s)) !== null) {
        const [, gidStr, status, limit7d, key] = um;
        const rec = apiKeys.get(key);
        if (rec) {
          rec.group_id = Number(gidStr);
          rec.status = status;
          if (limit7d != null) rec.rate_limit_7d = Number(limit7d);
        }
      }
      return '';
    }

    return '';
  }

  return { users, apiKeys, subs, usageLogs, calls, runner };
}

test('agentConfig apiKeyOverride 精确替换 experimental_bearer_token 且保留其他 provider 配置', () => {
  const providerConfig = parseCodexProviderToml(`
model_provider = "OpenAI"
model = "gpt-6-luna"

[model_providers.OpenAI]
name = "OpenAI"
base_url = "https://sub2api.wakaka007.cn/v1"
requires_openai_auth = false
experimental_bearer_token = "sk-shared-global-key"
`);
  const out = agentConfig('gpt-6-luna', 41234, { providerConfig, apiKeyOverride: 'sk-user-personal-key-999' });
  assert.match(out, /experimental_bearer_token = "sk-user-personal-key-999"/);
  assert.doesNotMatch(out, /sk-shared-global-key/);
  assert.match(out, /base_url = "https:\/\/sub2api\.wakaka007\.cn\/v1"/);
});

test('Sub2ApiBridge 完整生命周期：自动建号、升级切组与外部周限、幂等充余额、超额自动切余额 Key 及已有 Key 合并', async () => {
  const f = await fixture();
  try {
    const fakePg = createFakeSub2ApiPg();
    // Seed an existing sub2api user with $30 balance (e.g. 咔咔词元卡)
    fakePg.users.set(42, { id: 42, email: 'kaka@example.com', balance: 30, total_recharged: 30, status: 'active' });
    fakePg.apiKeys.set('sk-existing-kaka-key-1234567890abcdef', {
      user_id: 42,
      key: 'sk-existing-kaka-key-1234567890abcdef',
      name: 'my-cli',
      group_id: 8,
      status: 'active',
      rate_limit_7d: 0,
      usage_7d: 0,
    });

    const bridge = new Sub2ApiBridge(f.app.store, {
      env: { PLATFORM_SUB2API_SYNC: '1' },
      pgRunner: fakePg.runner,
    });

    const alice = await register(f, 'alice');
    await create(alice, '爱丽丝助手');
    const aliceUser = f.app.store.userByName('alice');

    // 1. Free auto-provision: linked to wxbot-free (#16), ext key inactive
    const link1 = bridge.ensureUserLinked(aliceUser, { active: false, tier: 'free', topupUsd: 0 });
    assert.equal(link1.active_tier, 'free');
    assert.equal(link1.active_group_id, 16);
    const liveFree = bridge.getLiveState(aliceUser, null, { forceRefresh: true });
    assert.equal(liveFree.linked, true);
    assert.equal(liveFree.extSubKeyActive, false);
    assert.equal(liveFree.extSubKey, null);
    assert.ok(liveFree.balKey.startsWith('sk-'));

    // 2. Upgrade to Pro ($20/7d shared pool, external key uncapped by default)
    bridge.syncRedeemMembership(aliceUser, { tier: 'pro', planExpiresAt: Date.now() + 30 * 86400000 });
    const livePro = bridge.getLiveState(aliceUser, null, { forceRefresh: true });
    assert.equal(livePro.activeTier, 'pro');
    assert.equal(livePro.activeGroupId, 17);
    assert.equal(livePro.extSubKeyActive, true);
    assert.equal(livePro.extSubKeyLimit7dUsd, 0);
    assert.equal(livePro.subscription.resetAt, null);

    // 3. Credit $15 permanent top-up (idempotent by refId)
    const c1 = bridge.syncCreditBalance(aliceUser, { addUsd: 15, refId: 'redeem:r1', note: 'pack_15' });
    const c2 = bridge.syncCreditBalance(aliceUser, { addUsd: 15, refId: 'redeem:r1', note: 'pack_15' });
    assert.equal(c1.synced, true);
    assert.equal(c2.duplicate, true);
    const liveAfterTopup = bridge.getLiveState(aliceUser, null, { forceRefresh: true });
    assert.equal(liveAfterTopup.balanceUsd, 15);

    // 4. resolveCodexApiKey uses sub_key when period remaining > 0, switches to bal_key on overflow
    const kSub = bridge.resolveCodexApiKey(aliceUser, { active: true, tier: 'pro' }, { periodRemainingMicroUsd: 5_000_000 });
    assert.equal(kSub.mode, 'subscription');
    const kBal = bridge.resolveCodexApiKey(aliceUser, { active: true, tier: 'pro' }, { periodRemainingMicroUsd: 0 });
    assert.equal(kBal.mode, 'balance');
    assert.equal(kBal.key, liveAfterTopup.balKey);

    // 5. Upgrade to Max ($50/7d shared pool, external key uncapped by default; rolling 7d window starts on first use)
    bridge.syncRedeemMembership(aliceUser, { tier: 'max', planExpiresAt: Date.now() + 30 * 86400000 });
    const maxSub = fakePg.subs.get(`${livePro.sub2apiUserId}:18`);
    const rollingStart = new Date(Date.now() - 2 * 86400000).toISOString();
    maxSub.weekly_window_start = rollingStart;
    const liveMax = bridge.getLiveState(aliceUser, null, { forceRefresh: true });
    assert.equal(liveMax.activeGroupId, 18);
    assert.equal(liveMax.extSubKeyLimit7dUsd, 0);
    assert.equal(liveMax.subscription.resetAt, Date.parse(rollingStart) + 7 * 86400000);
    assert.ok(liveMax.subscription.resetLabel);

    // 6. Bind to existing Sub2API account (#42 with $30 balance) using its API key
    const bob = await register(f, 'bob');
    await create(bob, '鲍勃助手');
    const bobUser = f.app.store.userByName('bob');
    const bound = bridge.bindByExistingApiKey(bobUser, 'sk-existing-kaka-key-1234567890abcdef', { active: false, tier: 'free', topupUsd: 0 });
    assert.equal(bound.sub2apiUserId, 42);
    assert.equal(bound.sub2apiEmail, 'kaka@example.com');
    assert.equal(bound.balanceUsd, 30);

    // Another user cannot hijack #42
    const carol = await register(f, 'carol');
    await create(carol, '卡罗尔助手');
    const carolUser = f.app.store.userByName('carol');
    assert.throws(
      () => bridge.bindByExistingApiKey(carolUser, 'sk-existing-kaka-key-1234567890abcdef', { active: false, tier: 'free', topupUsd: 0 }),
      err => err.code === 'SUB2API_ALREADY_BOUND'
    );

    // 7. syncExternalUsage (e.g. botmux): deducts subscription first, overflows to balance, idempotent by refId
    const e1 = bridge.syncExternalUsage(bobUser, { costUsd: 0.6, refId: 'botmux:rec-1', note: 'botmux:gpt-6.3-astra' });
    assert.equal(e1.synced, true);
    assert.equal(e1.subChargeUsd, 0.6);
    assert.equal(e1.balChargeUsd, 0);
    // Duplicate refId is ignored
    const e1Dup = bridge.syncExternalUsage(bobUser, { costUsd: 0.6, refId: 'botmux:rec-1', note: 'botmux:gpt-6.3-astra' });
    assert.equal(e1Dup.duplicate, true);
    // Second event of $0.75 consumes remaining $0.40 of $1.00 Free daily sub, and overflows $0.35 to $30.00 balance -> $29.65
    const e2 = bridge.syncExternalUsage(bobUser, { costUsd: 0.75, refId: 'botmux:rec-2', note: 'botmux:gpt-6.3-astra' });
    assert.equal(e2.synced, true);
    assert.equal(e2.subChargeUsd, 0.4);
    assert.equal(e2.balChargeUsd, 0.35);
    assert.equal(e2.balanceAfterUsd, 29.65);
    const liveBobAfter = bridge.getLiveState(bobUser, null, { forceRefresh: true });
    assert.equal(liveBobAfter.subscription.usedUsd, 1);
    assert.equal(liveBobAfter.balanceUsd, 29.65);

    // 8. Engine.settleTurnQuota syncs Agy/Gemini OpenRouter USD cost into Sub2API unified quota & balance
    //    (gemini-helium-high: 200k*$1.50 + 400k*$0.075 + 40k*$7.50 = $0.30 + $0.03 + $0.30 = $0.63)
    f.app.engine.sub2api = bridge;
    const bobAid = f.app.store.assistants(bobUser.id)[0].id;
    const agyUsage = { inputTokens: 200000, cachedReadTokens: 400000, cachedWriteTokens: 0, outputTokens: 40000, totalTokens: 640000 };
    const usageSeq = f.app.store.recordTokenUsage(bobAid, { harness: 'agy', model: 'gemini-helium-high', ...agyUsage });
    f.app.engine.settleTurnQuota(bobAid, bobUser, {
      usageSeq,
      usedModel: 'gemini-helium-high',
      usedHarness: 'agy',
      jobId: 'agy-job-1',
      usage: agyUsage,
    });
    const liveBobAfterAgy = bridge.getLiveState(bobUser, null, { forceRefresh: true });
    // Bob's $1.00 Free daily sub was already full, so $0.63 overflows cleanly into his $29.65 balance -> $29.02
    assert.equal(liveBobAfterAgy.balanceUsd, 29.02);
    // Re-settling the same usageSeq is idempotent
    f.app.engine.settleTurnQuota(bobAid, bobUser, {
      usageSeq,
      usedModel: 'gemini-helium-high',
      usedHarness: 'agy',
      jobId: 'agy-job-1',
      usage: agyUsage,
    });
    assert.equal(bridge.getLiveState(bobUser, null, { forceRefresh: true }).balanceUsd, 29.02);
  } finally {
    await f.close();
  }
});

test('Sub2ApiBridge 上游 5h/7d 水位 90% 熔断外部 API Key、保留内部/管理员 Key，并在窗口重置后精准自动恢复', async () => {
  const f = await fixture();
  try {
    let nextKeyId = 500;
    const users = new Map([
      [1, { id: 1, email: 'admin@example.com', role: 'admin', status: 'active' }],
      [11, { id: 11, email: 'jojo@example.com', role: 'user', status: 'active' }],
      [17, { id: 17, email: 'vip@example.com', role: 'user', status: 'active' }],
      [22, { id: 22, email: 'free@example.com', role: 'user', status: 'active' }],
    ]);
    const groups = new Map([
      [6, { id: 6, platform: 'grok', daily_limit_usd: null, weekly_limit_usd: null }],
      [8, { id: 8, platform: 'openai', daily_limit_usd: null, weekly_limit_usd: null }],
      [15, { id: 15, platform: 'openai', daily_limit_usd: null, weekly_limit_usd: null }],
      [16, { id: 16, platform: 'openai', daily_limit_usd: 1, weekly_limit_usd: null }],
      [17, { id: 17, platform: 'openai', daily_limit_usd: null, weekly_limit_usd: 20 }],
      [18, { id: 18, platform: 'openai', daily_limit_usd: null, weekly_limit_usd: 50 }],
    ]);
    const apiKeys = new Map([
      [1, { id: 1, user_id: 1, key: 'sk-admin-key-0001', name: 'wakaka_mac', group_id: 15, status: 'active' }],
      [2, { id: 2, user_id: 17, key: 'sk-wakaka-only-0002', name: 'gongsi', group_id: 15, status: 'active' }],
      [3, { id: 3, user_id: 11, key: 'sk-grok-user-0003', name: 'grok', group_id: 6, status: 'active' }],
      [4, { id: 4, user_id: 11, key: 'sk-internal-sub-0004', name: 'wxbot-internal-sub', group_id: 18, status: 'active' }],
      [5, { id: 5, user_id: 11, key: 'sk-external-sub-0005', name: 'wxbot-external-sub', group_id: 18, status: 'active' }],
      [6, { id: 6, user_id: 11, key: 'sk-codex-ext-0006', name: 'JOJO', group_id: 8, status: 'active' }],
      [7, { id: 7, user_id: 22, key: 'sk-free-ext-0007', name: 'wxbot-external-sub', group_id: 16, status: 'inactive' }],
      [8, { id: 8, user_id: 11, key: 'sk-disabled-0008', name: 'manually-disabled', group_id: 8, status: 'inactive' }],
    ]);
    const baseNow = Date.parse('2026-12-30T11:30:00.000Z');
    const reset5hIso = '2026-12-30T11:53:00.000Z';
    const reset7dIso = '2027-01-06T01:40:00.000Z';
    const upstream = {
      id: 1,
      name: '本机 Codex',
      used_5h: 80,
      reset_5h: reset5hIso,
      used_7d: 18,
      reset_7d: reset7dIso,
    };
    const evicted = [];

    const pgRunner = sql => {
      const s = sql.trim();
      if (s.includes('FROM accounts a')) {
        return JSON.stringify([upstream]);
      }
      if (s.startsWith('WITH paused AS')) {
        const paused = [];
        for (const k of apiKeys.values()) {
          const u = users.get(k.user_id);
          const g = groups.get(k.group_id);
          if (k.status !== 'active' || !u || !g) continue;
          if (u.role === 'admin' || g.platform !== 'openai' || k.name === 'wxbot-internal-sub' || k.group_id === 15) continue;
          k.status = 'inactive';
          paused.push({ id: k.id, key: k.key, user_id: k.user_id, name: k.name, group_id: k.group_id });
        }
        return JSON.stringify(paused);
      }
      if (s.startsWith('WITH restored AS')) {
        const m = s.match(/WHERE id IN \(([^)]+)\)/);
        const ids = m ? m[1].split(',').map(v => Number(v.trim())) : [];
        const restored = [];
        for (const id of ids) {
          const k = apiKeys.get(id);
          if (k && k.status === 'inactive') {
            k.status = 'active';
            restored.push({ id: k.id, key: k.key });
          }
        }
        return JSON.stringify(restored);
      }
      if (s.includes('FROM api_keys') && s.includes('WHERE key IN')) {
        const keys = [...s.matchAll(/'(sk-[a-f0-9]+)'/g)].map(m => m[1]);
        const found = [...apiKeys.values()].filter(k => keys.includes(k.key));
        return JSON.stringify(found);
      }
      if (s.includes('INSERT INTO users')) {
        const id = 200;
        const email = s.match(/VALUES\s*\(\s*'([^']+)'/)?.[1] || 'new@wxbot.local';
        users.set(id, { id, email, role: 'user', status: 'active' });
        return JSON.stringify({ id, email });
      }
      if (s.startsWith('BEGIN;')) {
        const keyRe = /SELECT (\d+), '(sk-[a-f0-9]+)', '([^']+)', (\d+), '([^']+)'/g;
        let km;
        while ((km = keyRe.exec(s)) !== null) {
          const [, uidStr, key, name, gidStr, status] = km;
          if (![...apiKeys.values()].some(k => k.key === key)) {
            const id = nextKeyId++;
            apiKeys.set(id, { id, user_id: Number(uidStr), key, name, group_id: Number(gidStr), status });
          }
        }
        return '';
      }
      if (s.includes('FROM users u') && s.includes('json_build_object')) {
        const uid = Number(s.match(/WHERE u\.id = (\d+)/)?.[1]);
        const km = s.match(/k\.key = '([^']+)'/)?.[1];
        const k = [...apiKeys.values()].find(x => x.key === km) || null;
        const u = users.get(uid);
        return JSON.stringify({
          email: u?.email || '',
          balance: 0,
          status: 'active',
          sub: { group_id: 17, status: 'active', expires_at: null, daily_usage_usd: 0, weekly_usage_usd: 0, weekly_window_start: null, daily_limit_usd: null, weekly_limit_usd: 20 },
          ext_key: k ? { status: k.status, rate_limit_7d: 0, usage_7d: 0, group_id: k.group_id } : null,
        });
      }
      return '';
    };

    const bridge = new Sub2ApiBridge(f.app.store, {
      env: { PLATFORM_SUB2API_SYNC: '1', PLATFORM_SUB2API_EXT_GUARD: '1' },
      pgRunner,
      redisEvictor: keys => evicted.push(...keys),
    });

    // 1. At 80% (< 90%): guard stays open, no keys paused
    const r1 = bridge.reconcileExternalQuotaGuard({ now: baseNow, logger: null });
    assert.equal(r1.tripped, false);
    assert.equal(apiKeys.get(5).status, 'active');
    assert.equal(apiKeys.get(6).status, 'active');

    // 2. Hits 90%: guard trips, pauses ONLY non-admin OpenAI external keys
    upstream.used_5h = 90;
    const r2 = bridge.reconcileExternalQuotaGuard({ now: baseNow + 15000, logger: null });
    assert.equal(r2.tripped, true);
    assert.equal(r2.reason, 'upstream_5h_high');
    assert.equal(r2.newlyPaused, 2);
    // Protected keys remain active
    assert.equal(apiKeys.get(1).status, 'active'); // admin
    assert.equal(apiKeys.get(2).status, 'active'); // wakaka_only (#15)
    assert.equal(apiKeys.get(3).status, 'active'); // grok
    assert.equal(apiKeys.get(4).status, 'active'); // wxbot-internal-sub
    // External OpenAI keys paused & evicted
    assert.equal(apiKeys.get(5).status, 'inactive');
    assert.equal(apiKeys.get(6).status, 'inactive');
    assert.ok(evicted.includes('sk-external-sub-0005'));
    assert.ok(evicted.includes('sk-codex-ext-0006'));

    // 3. New Pro user provisioned while tripped has external keys created paused & tracked for recovery
    const dave = await register(f, 'dave');
    await create(dave, '大卫助手');
    const daveUser = f.app.store.userByName('dave');
    const daveLink = bridge.ensureUserLinked(daveUser, { active: true, tier: 'pro', planExpiresAt: baseNow + 30 * 86400000 });
    const daveExtKey = [...apiKeys.values()].find(k => k.key === daveLink.ext_sub_key);
    assert.equal(daveExtKey.status, 'inactive');
    const daveLive = bridge.getLiveState(daveUser, null, { forceRefresh: true });
    assert.equal(daveLive.extSubKeyActive, true);
    assert.equal(daveLive.extSubKeyPausedByGuard, true);
    assert.equal(daveLive.extGuard.tripped, true);

    // 4. Hysteresis: 87% (>= 85% recover threshold) stays tripped
    upstream.used_5h = 87;
    const r3 = bridge.reconcileExternalQuotaGuard({ now: baseNow + 30000, logger: null });
    assert.equal(r3.tripped, true);
    assert.equal(apiKeys.get(5).status, 'inactive');

    // 5. After reset_5h passes, even if DB still reports stale 90%, guard auto-recovers ONLY keys it paused
    upstream.used_5h = 90;
    const afterReset = Date.parse(reset5hIso) + 5000;
    const r4 = bridge.reconcileExternalQuotaGuard({ now: afterReset, logger: null });
    assert.equal(r4.tripped, false);
    assert.equal(apiKeys.get(5).status, 'active');
    assert.equal(apiKeys.get(6).status, 'active');
    assert.equal(daveExtKey.status, 'active');
    // Pre-existing inactive keys (free external & manually disabled) stay inactive!
    assert.equal(apiKeys.get(7).status, 'inactive');
    assert.equal(apiKeys.get(8).status, 'inactive');
  } finally {
    await f.close();
  }
});

test('统一计费单一真源：运营平台、看板与 /usage 合并 Sub2API 实时额度与托管 Key 外部消耗，排除旧个人 Key 且不重复计费', async () => {
  const f = await fixture();
  try {
    const fakePg = createFakeSub2ApiPg();
    fakePg.users.set(11, { id: 11, email: 'jojo@example.com', balance: 12.5, total_recharged: 20, status: 'active' });
    fakePg.apiKeys.set('sk-legacy-personal-key-00000000000000015', {
      user_id: 11,
      key: 'sk-legacy-personal-key-00000000000000015',
      name: 'JOJO',
      group_id: 8,
      status: 'active',
      rate_limit_7d: 0,
      usage_7d: 0,
    });

    const bridge = new Sub2ApiBridge(f.app.store, {
      env: { PLATFORM_SUB2API_SYNC: '1' },
      pgRunner: fakePg.runner,
    });
    f.app.engine.sub2api = bridge;

    const jojo = await register(f, 'jojo');
    const aid = await create(jojo, 'DIO');
    const jojoUser = f.app.store.userByName('jojo');
    const adminUser = f.app.store.userByName('admin');

    // Grant 30d Max membership ($50/week) and bind to existing Sub2API account #11
    const adj = f.app.engine.payments.adminAdjustWallet(adminUser, jojoUser.id, { days: 30, tier: 'max' });
    bridge.bindByExistingApiKey(jojoUser, 'sk-legacy-personal-key-00000000000000015', adj.wallet);
    const link = bridge.getLink(jojoUser.id);

    const nowMs = Date.now();
    const preLinkIso = new Date(Date.parse(link.created_at) - 60_000).toISOString();
    const postLinkIso = new Date(Math.max(nowMs, Date.parse(link.created_at) + 1000)).toISOString();

    // 1. Pre-link local Codex turn: $2.00 (gpt-6.2-sol: 1M input = $2.00) -> MUST be included
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6.2-sol',
      inputTokens: 1_000_000, cachedReadTokens: 0, outputTokens: 0, totalTokens: 1_000_000, createdAt: preLinkIso,
    });

    // 2. Post-link internal Codex turn: recorded BOTH in local token_usage ($0.50) AND Sub2API sub_key ($0.50)
    //    -> MUST be counted ONCE (from Sub2API usage_logs, shadowing local codex turn)
    f.app.store.recordTokenUsage(aid, {
      harness: 'codex', model: 'gpt-6-luna',
      inputTokens: 0, cachedReadTokens: 0, outputTokens: 1_000_000, totalTokens: 1_000_000, createdAt: postLinkIso,
    });
    fakePg.usageLogs.push({
      api_key: link.sub_key,
      model: 'gpt-6-luna',
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 1_000_000,
      actual_cost: 0.5,
      created_at: postLinkIso,
    });

    // 3. External API Key usage (wxbot-external-sub): $15.00 on gpt-6.3-astra -> MUST be included everywhere
    fakePg.usageLogs.push({
      api_key: link.ext_sub_key,
      model: 'gpt-6.3-astra',
      input_tokens: 1_000_000,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 175_000,
      actual_cost: 15.0,
      created_at: postLinkIso,
    });

    // 4. Legacy non-managed personal key #15 ($299.00) -> MUST be excluded from wxbot spend
    fakePg.usageLogs.push({
      api_key: 'sk-legacy-personal-key-00000000000000015',
      model: 'gpt-6.3-astra',
      input_tokens: 10_000_000,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 5_000_000,
      actual_cost: 299.0,
      created_at: postLinkIso,
    });

    // 5. Post-link Gemini (agy) turn ($1.50) & Botmux turn ($3.00) -> MUST NOT be shadowed
    f.app.store.recordTokenUsage(aid, {
      harness: 'agy', model: 'gemini-helium-high',
      inputTokens: 1_000_000, cachedReadTokens: 0, outputTokens: 0, totalTokens: 1_000_000, createdAt: postLinkIso,
    });
    f.app.store.recordTokenUsage(aid, {
      jobId: 'botmux:ev-1', harness: 'codex', model: 'gpt-6.1-terra',
      inputTokens: 3_000_000, cachedReadTokens: 0, outputTokens: 0, totalTokens: 3_000_000, createdAt: postLinkIso,
    });

    // Set Sub2API live subscription weekly_usage_usd = $20.00 ($0.50 internal + $15.00 external + $1.50 agy + $3.00 botmux)
    const maxSub = fakePg.subs.get('11:18');
    maxSub.weekly_usage_usd = 20.0;
    maxSub.weekly_window_start = postLinkIso;
    bridge.invalidateCache();

    // Expected total spend = $2.00 (pre-link) + $0.50 (internal) + $15.00 (external) + $1.50 (agy) + $3.00 (botmux) = $22.00
    // (NOT $22.50 double-counted, NOT $321 with legacy key!)
    const liveQuota = f.app.engine.quotaForUser(jojoUser);
    assert.equal(liveQuota.usedUsd, 20);
    assert.equal(liveQuota.topupUsd, 12.5);
    assert.equal(liveQuota.percent, 40);

    const adminRow = f.app.engine.adminUsers().find(u => u.username === 'jojo');
    assert.equal(adminRow.quota.usedUsd, 20);
    assert.equal(adminRow.quota.percent, 40);
    assert.equal(adminRow.wallet.topupUsd, 12.5);
    assert.equal(adminRow.credits.costUsd, 22);

    const dash = buildAdminDashboard(f.app.engine);
    const qRow = dash.commercial.userQuotaTable.find(u => u.username === 'jojo');
    assert.equal(qRow.quotaUsedUsd, 20);
    assert.equal(qRow.quotaPercent, 40);
    assert.equal(qRow.topupUsd, 12.5);
    assert.equal(qRow.costTotalUsd, 22);
    const tokRow = dash.tokens.byUser.find(u => u.username === 'jojo');
    assert.equal(tokRow.costUsd, 22);
    assert.equal(dash.tokens.total.costUsd, 22);

    const creditsSummary = f.app.engine.assistantCreditsFor(aid);
    assert.equal(creditsSummary.total.costUsd, 22);
    assert.equal(creditsSummary.monthByModel[0].model, 'gpt-6.3-astra');
    assert.equal(creditsSummary.monthByModel[0].costUsd, 15);
  } finally {
    await f.close();
  }
});

test('/apikey 命令与 GET/POST /api/payments/apikey 支持自动开通、查看复制与重置月卡/加油包 Key（无需访问外部网站）', async () => {
  const f = await fixture();
  try {
    const fakePg = createFakeSub2ApiPg();
    const evicted = [];
    const bridge = new Sub2ApiBridge(f.app.store, {
      env: { PLATFORM_SUB2API_SYNC: '1' },
      pgRunner: fakePg.runner,
      redisEvictor: keys => evicted.push(...keys),
    });
    f.app.engine.sub2api = bridge;

    const alice = await register(f, 'alice');
    const aid = await create(alice, '爱丽丝助手');
    const aliceUser = f.app.store.userByName('alice');
    const adminUser = f.app.store.userByName('admin');

    // 1. Free user calling GET /api/payments/apikey auto-provisions link, gets balKey, extSubKey locked
    const freeRes = await alice.request('/api/payments/apikey');
    assert.equal(freeRes.status, 200);
    assert.equal(freeRes.data.sub2api.linked, true);
    assert.equal(freeRes.data.sub2api.extSubKeyActive, false);
    assert.ok(freeRes.data.sub2api.balKey.startsWith('sk-'));

    // Free user cannot rotate ext_sub key
    const freeRotSub = await alice.request('/api/payments/apikey/rotate', { kind: 'ext_sub' });
    assert.equal(freeRotSub.status, 403);

    // 2. Upgrade Alice to Pro -> /apikey command returns Base URL + active monthly key + balance key
    const adj = f.app.engine.payments.adminAdjustWallet(adminUser, aliceUser.id, { days: 30, tier: 'pro' });
    bridge.ensureUserLinked(aliceUser, adj.wallet, { forceSync: true });
    const proRes = await alice.request('/api/payments/apikey?refresh=1');
    assert.equal(proRes.status, 200);
    assert.equal(proRes.data.sub2api.extSubKeyActive, true);
    const oldSubKey = proRes.data.sub2api.extSubKey;
    const oldBalKey = proRes.data.sub2api.balKey;
    assert.ok(oldSubKey.startsWith('sk-'));

    const cmdGet = await alice.request(`/api/assistants/${aid}/messages`, { text: '/key' });
    assert.equal(cmdGet.status, 202);
    assert.match(cmdGet.data.reply.text, /第三方工具直连 API Key/);
    assert.ok(cmdGet.data.reply.text.includes(oldSubKey));
    assert.ok(cmdGet.data.reply.text.includes(oldBalKey));
    assert.doesNotMatch(cmdGet.data.reply.text, /访问 sub2api/i);

    // 3. Rotate monthly key via POST /api/payments/apikey/rotate -> old key replaced & evicted
    const rotRes = await alice.request('/api/payments/apikey/rotate', { kind: 'ext_sub' });
    assert.equal(rotRes.status, 200);
    const newSubKey = rotRes.data.sub2api.extSubKey;
    assert.notEqual(newSubKey, oldSubKey);
    assert.ok(newSubKey.startsWith('sk-'));
    assert.ok(evicted.includes(oldSubKey));
    assert.ok(evicted.includes(newSubKey));
    assert.equal(fakePg.apiKeys.has(oldSubKey), false);
    assert.equal(fakePg.apiKeys.has(newSubKey), true);

    // 4. Rotate balance key via /apikey rotate balance command
    const cmdRotBal = await alice.request(`/api/assistants/${aid}/messages`, { text: '/apikey rotate balance' });
    assert.equal(cmdRotBal.status, 202);
    assert.match(cmdRotBal.data.reply.text, /已重置你的永久加油包 API Key/);
    const afterBal = bridge.getLink(aliceUser.id).bal_key;
    assert.notEqual(afterBal, oldBalKey);
    assert.ok(cmdRotBal.data.reply.text.includes(afterBal));

    // 5. Admin / exempt user without paid plan automatically maps to Max tier & unlocks extSubKey
    const adminWallet = f.app.engine.payments.walletSummary(adminUser.id);
    assert.equal(adminWallet.exempt, true);
    assert.equal(bridge.effectiveTierFor(adminUser, adminWallet), 'max');
    bridge.ensureUserLinked(adminUser, adminWallet, { forceSync: true });
    const adminState = bridge.getLiveState(adminUser, adminWallet, { forceRefresh: true });
    assert.equal(adminState.activeTier, 'max');
    assert.equal(adminState.activeGroupId, 18);
    assert.equal(adminState.extSubKeyActive, true);
    assert.ok(adminState.extSubKey.startsWith('sk-'));

    // Stale free link for admin auto-heals to Max on /apikey
    f.app.store.db.prepare("UPDATE sub2api_links SET active_tier='free', active_group_id=16 WHERE user_id=?").run(adminUser.id);
    const adminClient = f.client();
    assert.equal((await adminClient.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);
    const adminAid = await create(adminClient, '管理员助手');
    const adminCmd = await adminClient.request(`/api/assistants/${adminAid}/messages`, { text: '/apikey' });
    assert.equal(adminCmd.status, 202);
    assert.match(adminCmd.data.reply.text, /旗舰月卡 Max · 管理员\/白名单/);
    assert.ok(adminCmd.data.reply.text.includes(adminState.extSubKey));
    assert.equal(bridge.getLink(adminUser.id).active_tier, 'max');

    // 6. trial_max user: internal wxbot key is active in $20 group, external subscription API key MUST stay inactive & blocked
    const trialClient = await register(f, 'trialkeyuser');
    const trialAid = await create(trialClient, '体验Key助手');
    const trialUser = f.app.store.userByName('trialkeyuser');
    const trialAdj = f.app.engine.payments.adminAdjustWallet(adminUser, trialUser.id, { days: 7, tier: 'trial_max' });
    assert.equal(trialAdj.wallet.tier, 'trial_max');
    assert.equal(trialAdj.wallet.canUseExternalSubKey, false);

    bridge.ensureUserLinked(trialUser, trialAdj.wallet, { forceSync: true });
    const trialLink = bridge.getLink(trialUser.id);
    assert.equal(trialLink.active_tier, 'trial_max');
    assert.equal(trialLink.active_group_id, 18);
    assert.equal(fakePg.apiKeys.get(trialLink.sub_key).status, 'active');
    assert.equal(fakePg.apiKeys.get(trialLink.ext_sub_key).status, 'inactive');

    const trialState = bridge.getLiveState(trialUser, trialAdj.wallet, { forceRefresh: true });
    assert.equal(trialState.isTrial, true);
    assert.equal(trialState.extSubKeyActive, false);
    assert.equal(trialState.extSubKey, null);

    // /apikey command clearly explains trial_max cannot use external subscription API key
    const trialCmd = await trialClient.request(`/api/assistants/${trialAid}/messages`, { text: '/apikey' });
    assert.equal(trialCmd.status, 202);
    assert.match(trialCmd.data.reply.text, /Max 体验会员，仅限在 wxbot 站内使用/);
    assert.ok(!trialCmd.data.reply.text.includes(trialLink.ext_sub_key));

    // Rotating ext_sub key is rejected for trial_max (403)
    const trialRot = await trialClient.request('/api/payments/apikey/rotate', { kind: 'ext_sub' });
    assert.equal(trialRot.status, 403);
    assert.match(trialRot.data.error, /仅限在 wxbot 内使用/);

    // Upgrading trial_max -> paid Pro immediately activates ext_sub_key
    const upPaid = f.app.engine.payments.adminAdjustWallet(adminUser, trialUser.id, { days: 30, tier: 'pro' });
    bridge.ensureUserLinked(trialUser, upPaid.wallet, { forceSync: true });
    assert.equal(fakePg.apiKeys.get(trialLink.ext_sub_key).status, 'active');
    assert.equal(bridge.getLiveState(trialUser, upPaid.wallet, { forceRefresh: true }).extSubKeyActive, true);
  } finally {
    await f.close();
  }
});
