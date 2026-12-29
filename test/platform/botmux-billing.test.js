import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformStore } from '../../src/platform/store.js';
import { Engine } from '../../src/platform/engine.js';

function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'wxbot-botmux-billing-'));
  const store = new PlatformStore(dir);
  const engine = new Engine(store, dir, { publicUrl: 'https://wxbot.wakaka007.cn' });
  const admin = store.addUser('admin', 'hash', 'admin');
  const freeUser = store.addUser('BGF', 'hash', 'user');
  const maxUser = store.addUser('Maxine', 'hash', 'user');
  const freeAsst = store.assistants(freeUser.id)[0];
  const maxAsst = store.assistants(maxUser.id)[0];
  engine.payments.adminAdjustWallet(admin, maxUser.id, { tier: 'max', days: 30, note: 'test max' });
  return { dir, store, engine, admin, freeUser, maxUser, freeAsst, maxAsst };
}

test('BotmuxBilling: binds users, ingests idempotently, blocks on exhaustion, unblocks on topup or reset', () => {
  const fx = createFixture();
  try {
    const appId = 'cli_aa924652e2795cce';
    const openB = 'ou_6711b8e925f947edcf72a28832890fa7';
    const openM = 'ou_c8a8e9d0494b83319f48dd830988b203';

    const b1 = fx.engine.botmuxBilling.upsertBinding({ larkAppId: appId, callerOpenId: openB, username: 'BGF', displayName: '丁洁盈' });
    const b2 = fx.engine.botmuxBilling.upsertBinding({ larkAppId: appId, callerOpenId: openM, username: 'Maxine', displayName: '庞敏' });
    assert.equal(b1.username, 'BGF');
    assert.equal(b1.shouldBlock, false);
    assert.equal(b2.username, 'Maxine');
    assert.equal(b2.tier, 'max');
    assert.equal(b2.shouldBlock, false);

    // Fixed time: 2026-12-29 15:00 Asia/Shanghai = 2026-12-29T07:00:00Z
    const t0 = Date.parse('2026-12-29T07:00:00.000Z');
    // gpt-6.2-sol: $2/M input, $10/M output, $0.10/M cacheRead.
    // 250k input ($0.50) + 10k output ($0.10) = $0.60 (< $1 free daily limit)
    const r1 = fx.engine.botmuxBilling.ingestUsage({
      larkAppId: appId,
      events: [
        { recordId: 'rec-1', callerOpenId: openB, model: 'gpt-6.2-sol', inputTokens: 250000, outputTokens: 10000, cacheReadTokens: 0, ts: new Date(t0).toISOString() },
        { recordId: 'rec-unbound', callerOpenId: 'ou_unbound123', model: 'gpt-6.2-sol', inputTokens: 500000, outputTokens: 10000, ts: new Date(t0).toISOString() },
      ],
    }, t0);
    assert.equal(r1.ingested, 1);
    assert.equal(r1.ignoredUnbound, 1);
    const bgfAfter1 = r1.users.find(u => u.callerOpenId === openB);
    assert.equal(bgfAfter1.shouldBlock, false);
    assert.ok(bgfAfter1.usedUsd >= 0.59 && bgfAfter1.usedUsd <= 0.61);

    // Duplicate recordId must NOT double-charge
    const rDup = fx.engine.botmuxBilling.ingestUsage({
      larkAppId: appId,
      events: [
        { recordId: 'rec-1', callerOpenId: openB, model: 'gpt-6.2-sol', inputTokens: 250000, outputTokens: 10000, cacheReadTokens: 0, ts: new Date(t0).toISOString() },
      ],
    }, t0);
    assert.equal(rDup.ingested, 0);
    assert.equal(rDup.duplicates, 1);
    const bgfAfterDup = rDup.users.find(u => u.callerOpenId === openB);
    assert.equal(bgfAfterDup.shouldBlock, false);

    // Another $0.50 pushes BGF over $1/day -> shouldBlock: true
    const r2 = fx.engine.botmuxBilling.ingestUsage({
      larkAppId: appId,
      events: [
        { recordId: 'rec-2', callerOpenId: openB, model: 'gpt-6.2-sol', inputTokens: 250000, outputTokens: 0, cacheReadTokens: 0, ts: new Date(t0 + 1000).toISOString() },
      ],
    }, t0 + 1000);
    const bgfAfter2 = r2.users.find(u => u.callerOpenId === openB);
    assert.equal(bgfAfter2.shouldBlock, true);
    assert.equal(bgfAfter2.reason, 'quota_exceeded');

    // Adding a $5 topup pack immediately unblocks BGF
    fx.engine.payments.adminAdjustWallet(fx.admin, fx.freeUser.id, { topupUsd: 5, note: 'test topup' });
    const statesAfterTopup = fx.engine.botmuxBilling.quotaStates(appId, t0 + 2000);
    const bgfAfterTopup = statesAfterTopup.users.find(u => u.callerOpenId === openB);
    assert.equal(bgfAfterTopup.shouldBlock, false);
    assert.equal(bgfAfterTopup.topupUsd, 5);

    // Overflow usage deducts from topup pack automatically
    const r3 = fx.engine.botmuxBilling.ingestUsage({
      larkAppId: appId,
      events: [
        { recordId: 'rec-3', callerOpenId: openB, model: 'gpt-6.2-sol', inputTokens: 500000, outputTokens: 0, cacheReadTokens: 0, ts: new Date(t0 + 3000).toISOString() },
      ],
    }, t0 + 3000);
    const bgfAfter3 = r3.users.find(u => u.callerOpenId === openB);
    assert.equal(bgfAfter3.shouldBlock, false);
    assert.ok(bgfAfter3.topupUsd >= 3.9 && bgfAfter3.topupUsd <= 4.1);

    // Next day (2026-12-30 00:05 Asia/Shanghai) resets free daily quota
    const nextDay = Date.parse('2026-12-29T16:05:00.000Z');
    const statesNextDay = fx.engine.botmuxBilling.quotaStates(appId, nextDay);
    const bgfNextDay = statesNextDay.users.find(u => u.callerOpenId === openB);
    assert.equal(bgfNextDay.usedUsd, 0);
    assert.equal(bgfNextDay.shouldBlock, false);

    // Billing link helper returns valid URL
    const link = fx.engine.botmuxBilling.createBillingLink({ larkAppId: appId, callerOpenId: openB });
    assert.equal(link.ok, true);
    assert.ok(link.url.startsWith('https://wxbot.wakaka007.cn/'));
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
