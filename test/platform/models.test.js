import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixture, register, create, until } from './helpers.js';
import {
  clearModelCache,
  parseAgyModelsOutput,
  parseConfiguredModels,
  resolveModelChoice,
  setUserModelSwitchAccess,
  canSwitchModel,
} from '../../src/platform/models.js';
import { AgyClient } from '../../src/agy-client.js';
import { AgyHarness } from '../../src/platform/adapters/agy.js';

const post = (c, id, text, requestId = randomUUID()) =>
  c.request(`/api/assistants/${id}/messages`, { text, requestId });

const SAMPLE_MODELS = [
  { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
  { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
  { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
  { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
];

test('解析 agy models 输出与 PLATFORM_MODELS 配置，以及模型名称/编号/模糊匹配', () => {
  const parsed = parseAgyModelsOutput(
    'Fetching available models...\n'
    + 'gemini-4-neon-high\tGemini 4 Neon (High)\n'
    + 'claude-opus-5-5-high\tClaude Opus 5.5 (High)\n'
    + 'gemini-4-neon-high\tDuplicate Should Ignore\n'
  );
  assert.deepEqual(parsed, [
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
  ]);

  const configured = parseConfiguredModels('model-a:Model A, model-b=Model B\nmodel-c');
  assert.deepEqual(configured, [
    { id: 'model-a', name: 'Model A' },
    { id: 'model-b', name: 'Model B' },
    { id: 'model-c', name: 'model-c' },
  ]);

  assert.equal(resolveModelChoice('claude-opus-5-5-high', SAMPLE_MODELS).id, 'claude-opus-5-5-high');
  assert.equal(resolveModelChoice('CLAUDE-OPUS-5-5-HIGH', SAMPLE_MODELS).id, 'claude-opus-5-5-high');
  assert.equal(resolveModelChoice('Claude Sonnet 5.5 (High)', SAMPLE_MODELS).id, 'claude-sonnet-5-5-high');
  assert.equal(resolveModelChoice('3', SAMPLE_MODELS).id, 'claude-opus-5-5-high');
  assert.equal(resolveModelChoice('gpt-oss', SAMPLE_MODELS).id, 'gpt-oss-120b-medium');
  assert.equal(resolveModelChoice('sonnet', SAMPLE_MODELS).id, 'claude-sonnet-5-5-high');
  assert.throws(() => resolveModelChoice('99', SAMPLE_MODELS), /超出范围/);
  assert.throws(() => resolveModelChoice('gemini-4-neon', SAMPLE_MODELS), /匹配到多个模型/);
  assert.throws(() => resolveModelChoice('nonexistent-xyz', SAMPLE_MODELS), /未找到模型/);
});

test('/modellist 与 /model 切换、跨重启持久化、用户隔离、不打断当前回复且支持恢复默认', async () => {
  clearModelCache();
  const prevHarness = process.env.PLATFORM_HARNESS;
  const prevAgyModel = process.env.PLATFORM_AGY_MODEL;
  process.env.PLATFORM_HARNESS = 'agy';
  process.env.PLATFORM_AGY_MODEL = 'gemini-4-neon-high';
  const f = await fixture();
  let fetchCount = 0;
  const attachList = () => {
    f.app.engine.listModels = async () => {
      fetchCount++;
      return SAMPLE_MODELS;
    };
  };
  attachList();
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, 'Alice助手');
    const bob = await register(f, 'bob');
    const bid = await create(bob, 'Bob助手');
    setUserModelSwitchAccess(f.app.store, f.app.store.assistant(aid).user_id, true);
    f.app.store.set(`billing:exempt:${f.app.store.assistant(aid).user_id}`, true);

    // /modellist & /models alias work before WeChat pairing
    const listRes = await post(alice, aid, '/modellist');
    assert.equal(listRes.status, 202);
    assert.match(listRes.data.reply.text, /可选模型（共 5 个/);
    assert.match(listRes.data.reply.text, /\| 编号 \| 模型 \| 单价（输入\/输出 \/1M） \| 状态 \|\n\| --- \| --- \| --- \| --- \|/);
    assert.match(listRes.data.reply.text, /\| 1 \| gemini-4-neon-high — Gemini 4 Neon \(High\) \| \$3\/\$15 \| 当前·默认 \|/);
    assert.match(listRes.data.reply.text, /\| 3 \| claude-opus-5-5-high — Claude Opus 5\.5 \(High\) \| \$4\/\$20 \| 可用 \|/);

    const aliasRes = await post(alice, aid, '/models refresh');
    assert.equal(aliasRes.status, 202);
    assert.match(aliasRes.data.reply.text, /可选模型（共 5 个/);
    assert.equal(fetchCount, 2);

    // /model with no args shows current default
    const showDefault = await post(alice, aid, '/model');
    assert.match(showDefault.data.reply.text, /gemini-4-neon-high/);
    assert.match(showDefault.data.reply.text, /默认/);

    // Switch Alice by model ID
    const switchRes = await post(alice, aid, '/model claude-opus-5-5-high');
    assert.equal(switchRes.status, 202);
    assert.match(switchRes.data.reply.text, /已切换模型为：claude-opus-5-5-high/);
    assert.equal(f.app.engine.runtimes.get(aid).harness.model, 'claude-opus-5-5-high');
    assert.equal(f.app.engine.snapshot(aid).model, 'claude-opus-5-5-high');

    // /settings reflects updated model; Bob remains unaffected
    assert.match((await post(alice, aid, '/settings')).data.reply.text, /claude-opus-5-5-high/);
    assert.match((await post(bob, bid, '/settings')).data.reply.text, /gemini-4-neon-high/);

    // Switch by index number while a turn is running does not interrupt current turn
    const r = f.app.engine.runtimes.get(aid);
    await r.channel.pair({ id: 'wx-alice', userId: 'u-alice' });
    r.channel.input('WAIT 第一轮');
    await until(() => r.harness.pending);
    const interruptsBefore = f.fake.interrupts.length;

    const midSwitch = await post(alice, aid, '/model 4');
    assert.match(midSwitch.data.reply.text, /已切换模型为：claude-sonnet-5-5-high/);
    assert.match(midSwitch.data.reply.text, /当前回复不受影响/);
    assert.equal(f.fake.interrupts.length, interruptsBefore);
    assert.equal(f.fake.runs[0].model, 'claude-opus-5-5-high');

    r.harness.pending.resolve();
    await until(() => !r.draining && !r.delivering);

    // Next turn uses newly selected model
    await post(alice, aid, '第二轮');
    await until(() => f.fake.runs.length === 2 && !r.draining);
    assert.equal(f.fake.runs[1].model, 'claude-sonnet-5-5-high');

    // Persists across restart
    await f.restart();
    attachList();
    assert.equal(f.app.engine.runtimes.get(aid).harness.model, 'claude-sonnet-5-5-high');
    assert.match((await post(alice, aid, '/modellist')).data.reply.text, /\| 4 \| claude-sonnet-5-5-high — Claude Sonnet 5\.5 \(High\) \| \$2\/\$10 \| 当前 \|/);

    // Unknown model & invalid args return helpful error without changing model
    const badRes = await post(alice, aid, '/model does-not-exist');
    assert.match(badRes.data.reply.text, /命令未执行：未找到模型/);
    assert.equal(f.app.engine.runtimes.get(aid).harness.model, 'claude-sonnet-5-5-high');

    // Reset to default
    const resetRes = await post(alice, aid, '/model default');
    assert.match(resetRes.data.reply.text, /已恢复默认模型：gemini-4-neon-high/);
    assert.equal(f.app.engine.runtimes.get(aid).harness.model, 'gemini-4-neon-high');
  } finally {
    await f.close();
    if (prevHarness === undefined) delete process.env.PLATFORM_HARNESS;
    else process.env.PLATFORM_HARNESS = prevHarness;
    if (prevAgyModel === undefined) delete process.env.PLATFORM_AGY_MODEL;
    else process.env.PLATFORM_AGY_MODEL = prevAgyModel;
    clearModelCache();
  }
});

test('/model 事务失败回滚且重放幂等，带附件不执行', async () => {
  clearModelCache();
  const f = await fixture();
  f.app.engine.listModels = async () => SAMPLE_MODELS;
  try {
    const c = await register(f);
    const id = await create(c);
    setUserModelSwitchAccess(f.app.store, f.app.store.assistant(id).user_id, true);
    f.app.store.set(`billing:exempt:${f.app.store.assistant(id).user_id}`, true);
    const r = f.app.engine.runtimes.get(id);
    await r.channel.pair();

    // Rollback when outbox write fails
    const original = f.app.store.queueDelivery.bind(f.app.store);
    f.app.store.queueDelivery = () => { throw new Error('模拟 outbox 故障'); };
    await assert.rejects(
      () => f.app.engine.submit(id, '/model claude-opus-5-5-high', 'wechat', 'model-rb'),
      /outbox/
    );
    assert.equal(f.app.store.get(`assistant-model:${id}`), null);
    assert.equal(r.harness.model, null);
    assert.equal(f.app.store.transactionDepth, 0);

    // Retry succeeds and duplicate replay is idempotent
    f.app.store.queueDelivery = original;
    const first = await f.app.engine.submit(id, '/model claude-opus-5-5-high', 'wechat', 'model-rb');
    assert.equal(first.duplicate, false);
    assert.equal(f.app.store.get(`assistant-model:${id}`), 'claude-opus-5-5-high');
    assert.equal(r.harness.model, 'claude-opus-5-5-high');

    // Attachment on /model does not change model
    await f.app.engine.submit(id, '/model gpt-oss-120b-medium', 'wechat', 'model-att', [
      { id: randomUUID(), name: 'a.txt', size: 1, kind: 'file' },
    ]);
    assert.equal(f.app.store.get(`assistant-model:${id}`), 'claude-opus-5-5-high');
    assert.match(f.app.store.messages(id).at(-1).text, /不要携带附件/);
  } finally {
    await f.close();
    clearModelCache();
  }
});

test('AgyClient 与 AgyHarness 在线切换模型（A -> B -> A）调用 session/set_model 并更新 settings.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-agy-model-switch-'));
  const setModelCalls = [];
  const fakeAcp = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", line => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: {
    sessionId: "s1",
    models: {
      currentModelId: "gemini-4-neon-high",
      availableModels: [
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
      ],
    },
  } });
  if (m.method === "session/set_model") {
    return send({ jsonrpc: "2.0", id: m.id, result: { echoed: m.params.modelId } });
  }
});
`;
  const client = new AgyClient({ command: process.execPath, args: ['-e', fakeAcp] });
  try {
    await client.initialize();
    const sess = await client.newSession({ cwd: '/workspace', model: 'gemini-4-neon-high' });
    assert.equal(sess.appliedModel, 'gemini-4-neon-high');

    const origRequest = client.request.bind(client);
    client.request = async (method, params, opts) => {
      if (method === 'session/set_model') setModelCalls.push(params.modelId);
      return origRequest(method, params, opts);
    };

    // Switch A -> B
    const appliedB = await client.applyModel(sess.sessionId, 'claude-opus-5-5-high', sess.models);
    assert.equal(appliedB, 'claude-opus-5-5-high');
    assert.equal(sess.models.currentModelId, 'claude-opus-5-5-high');
    // Switch B -> A (must still emit session/set_model!)
    const appliedA = await client.applyModel(sess.sessionId, 'gemini-4-neon-high', sess.models);
    assert.equal(appliedA, 'gemini-4-neon-high');
    assert.deepEqual(setModelCalls, ['claude-opus-5-5-high', 'gemini-4-neon-high']);

    // AgyHarness live prepare() applies changed model without closing client
    const authFile = join(dir, 'auth.json');
    await writeFile(authFile, JSON.stringify({
      token: { access_token: 'tok', expiry: '2099-01-01T00:00:00Z', refresh_token: 'ref' },
      id_token_email: 'u@example.com',
    }));
    const h = new AgyHarness({ dir, authFile, model: 'gemini-4-neon-high', isolated: true });
    h.client = client;
    h.threadId = sess.sessionId;
    h.appliedModel = 'gemini-4-neon-high';
    h.modelsInfo = sess.models;
    // Sync auth version once by running prepare with same model
    h.prepareScheduleTools = async () => {};
    h.authVersion = await (await import('../../src/platform/adapters/agy-auth.js')).syncAgyAuth(
      authFile,
      join(dir, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    ).catch(async () => {
      await import('node:fs/promises').then(fs => fs.mkdir(join(dir, 'home', '.gemini', 'antigravity-cli'), { recursive: true }));
      return (await import('../../src/platform/adapters/agy-auth.js')).syncAgyAuth(
        authFile,
        join(dir, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
      );
    });
    h.setModel('claude-opus-5-5-high');
    await h.prepare({ threadId: sess.sessionId, onThread: () => {} });
    assert.equal(h.appliedModel, 'claude-opus-5-5-high');
    assert.equal(h.client, client);
    assert.deepEqual(setModelCalls, ['claude-opus-5-5-high', 'gemini-4-neon-high', 'claude-opus-5-5-high']);
    const savedSettings = JSON.parse(await readFile(join(dir, 'home', '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
    assert.equal(savedSettings.model, 'claude-opus-5-5-high');
    h.clearIdleTimer();
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('/model 与 /modellist 默认向正式注册用户开放、引导游客绑定，并支持 authorized 严格模式与单用户启停', async () => {
  clearModelCache();
  const prevPolicy = process.env.PLATFORM_MODEL_SWITCH_POLICY;
  const prevAllow = process.env.PLATFORM_MODEL_SWITCH_USERS;
  const prevModel = process.env.PLATFORM_MODEL;
  delete process.env.PLATFORM_MODEL_SWITCH_POLICY;
  delete process.env.PLATFORM_MODEL_SWITCH_USERS;
  process.env.PLATFORM_MODEL = 'gpt-6-luna';
  const f = await fixture();
  f.app.engine.listModels = async () => SAMPLE_MODELS;
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice, '普通用户助手');
    const aliceUid = f.app.store.assistant(aid).user_id;
    f.app.store.set(`billing:exempt:${aliceUid}`, true);

    const guest = f.client();
    assert.equal((await guest.request('/api/guest', {})).status, 200);
    const gid = (await guest.request('/api/assistants')).data.assistants[0].id;
    const guestUid = f.app.store.assistant(gid).user_id;

    const admin = f.client();
    assert.equal((await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);
    const adminAssistants = (await admin.request('/api/assistants')).data.assistants;
    const adminAid = adminAssistants[0].id;

    // 1. Default policy (registered): registered user & admin can switch models; guest gets bind nudge
    assert.equal((await alice.request(`/api/assistants/${aid}`)).data.assistant.canSwitchModel, true);
    assert.match((await post(alice, aid, '/help')).data.reply.text, /\/modellist/);
    assert.match((await post(alice, aid, '/modellist')).data.reply.text, /可选模型（共 5 个/);
    const aliceModelsApi = await alice.request(`/api/assistants/${aid}/models`);
    assert.equal(aliceModelsApi.status, 200);
    assert.equal(aliceModelsApi.data.models[2].priceLabel, '$4/$20');
    assert.match((await post(alice, aid, '/model claude-opus-5-5-high')).data.reply.text, /已切换模型为.*\[旗舰 · \$4\/\$20\/1M\]/);

    // Guest under default policy: cannot switch via API/model, but CAN view /modellist
    assert.equal((await guest.request(`/api/assistants/${gid}`)).data.assistant.canSwitchModel, false);
    assert.equal((await guest.request(`/api/assistants/${gid}/models`)).status, 403);
    assert.equal((await guest.request(`/api/assistants/${gid}/model`, { model: 'claude-opus-5-5-high' })).status, 403);
    const guestList = await post(guest, gid, '/modellist');
    assert.match(guestList.data.reply.text, /可选模型（共 5 个/);
    assert.match(guestList.data.reply.text, /绑定正式账号/);
    assert.match((await post(guest, gid, '/model')).data.reply.text, /绑定正式账号/);

    // Ordinary user cannot call admin grant endpoint
    assert.equal((await alice.request(`/api/admin/users/${aliceUid}/model-switch`, { enabled: true })).status, 403);

    // Admin can explicitly revoke a registered user even in registered mode, falling back to default model (while /modellist stays open to everyone)
    const revokeInReg = await admin.request(`/api/admin/users/${aliceUid}/model-switch`, { enabled: false });
    assert.equal(revokeInReg.status, 200);
    assert.equal(revokeInReg.data.canSwitchModel, false);
    const afterRevokeInReg = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(afterRevokeInReg.canSwitchModel, false);
    assert.equal(afterRevokeInReg.model, 'gpt-6-luna');
    assert.equal((await alice.request(`/api/assistants/${aid}/models`)).status, 403);
    assert.match((await post(alice, aid, '/modellist')).data.reply.text, /可选模型（共 5 个/);
    assert.match((await post(alice, aid, '/model')).data.reply.text, /未知命令/);

    // Resetting override restores policy default for alice
    const resetRes = await admin.request(`/api/admin/users/${aliceUid}/model-switch`, { reset: true });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.data.canSwitchModel, true);

    // 2. Strict policy (authorized): /model hidden unless granted, while /modellist stays open to everyone
    process.env.PLATFORM_MODEL_SWITCH_POLICY = 'authorized';
    for (const [client, id] of [[alice, aid], [guest, gid]]) {
      const snap = (await client.request(`/api/assistants/${id}`)).data.assistant;
      assert.equal(snap.canSwitchModel, false);

      const helpText = (await post(client, id, '/help')).data.reply.text;
      assert.doesNotMatch(helpText, /\/model\b/);
      assert.match(helpText, /\/modellist\b/);

      assert.match((await post(client, id, '/help model')).data.reply.text, /没有这个命令/);
      assert.match((await post(client, id, '/help modellist')).data.reply.text, /查看可选模型/);

      const helpSettings = (await post(client, id, '/help settings')).data.reply.text;
      assert.doesNotMatch(helpSettings, /\/model|\/modellist/);

      const settingsText = (await post(client, id, '/settings')).data.reply.text;
      assert.doesNotMatch(settingsText, /\/model|\/modellist/);

      for (const cmd of ['/modellist', '/models']) {
        const res = await post(client, id, cmd);
        assert.equal(res.status, 202);
        assert.match(res.data.reply.text, /可选模型（共 5 个/);
      }
      for (const cmd of ['/model', '/model claude-opus-5-5-high']) {
        const res = await post(client, id, cmd);
        assert.equal(res.status, 202);
        assert.match(res.data.reply.text, /未知命令/);
      }

      assert.equal((await client.request(`/api/assistants/${id}/models`)).status, 403);
      assert.equal((await client.request(`/api/assistants/${id}/model`, { model: 'claude-opus-5-5-high' })).status, 403);
    }

    // Admin can still see and use /modellist, /model in authorized mode
    const adminSnap = (await admin.request(`/api/assistants/${adminAid}`)).data.assistant;
    assert.equal(adminSnap.canSwitchModel, true);
    assert.match((await post(admin, adminAid, '/help')).data.reply.text, /\/modellist/);
    assert.match((await post(admin, adminAid, '/settings')).data.reply.text, /\/modellist/);
    assert.match((await post(admin, adminAid, '/modellist')).data.reply.text, /可选模型（共 5 个/);
    assert.match((await post(admin, adminAid, '/model claude-opus-5-5-high')).data.reply.text, /已切换模型为/);
    assert.equal((await admin.request(`/api/assistants/${adminAid}/models`)).status, 200);

    // Granting & revoking in authorized mode
    const grant = await admin.request(`/api/admin/users/${aliceUid}/model-switch`, { enabled: true });
    assert.equal(grant.status, 200);
    assert.equal(grant.data.canSwitchModel, true);
    assert.equal((await alice.request(`/api/assistants/${aid}`)).data.assistant.canSwitchModel, true);
    assert.match((await post(alice, aid, '/model claude-sonnet-5-5-high')).data.reply.text, /已切换模型为/);

    const revoke = await admin.request(`/api/admin/users/${aliceUid}/model-switch`, { enabled: false });
    assert.equal(revoke.status, 200);
    assert.equal(revoke.data.canSwitchModel, false);
    const afterRevoke = (await alice.request(`/api/assistants/${aid}`)).data.assistant;
    assert.equal(afterRevoke.canSwitchModel, false);
    assert.equal(afterRevoke.model, 'gpt-6-luna');

    // Time-limited grant expires automatically, and env allowlist grants specific usernames
    f.app.store.set(`feature:model-switch:${aliceUid}`, { enabled: true, expiresAt: new Date(Date.now() - 1000).toISOString() });
    assert.equal(canSwitchModel(f.app.store, f.app.store.user(aliceUid)), false);
    f.app.store.set(`feature:model-switch:${aliceUid}`, { enabled: true, expiresAt: new Date(Date.now() + 60000).toISOString() });
    assert.equal(canSwitchModel(f.app.store, f.app.store.user(aliceUid)), true);
    setUserModelSwitchAccess(f.app.store, aliceUid, false);

    process.env.PLATFORM_MODEL_SWITCH_USERS = 'ALICE';
    assert.equal(canSwitchModel(f.app.store, f.app.store.user(aliceUid)), true);
    assert.equal(canSwitchModel(f.app.store, f.app.store.user(guestUid)), false);

    // 3. Policy = all opens to guests too
    process.env.PLATFORM_MODEL_SWITCH_POLICY = 'all';
    assert.equal(canSwitchModel(f.app.store, f.app.store.user(guestUid)), true);
  } finally {
    if (prevPolicy === undefined) delete process.env.PLATFORM_MODEL_SWITCH_POLICY;
    else process.env.PLATFORM_MODEL_SWITCH_POLICY = prevPolicy;
    if (prevAllow === undefined) delete process.env.PLATFORM_MODEL_SWITCH_USERS;
    else process.env.PLATFORM_MODEL_SWITCH_USERS = prevAllow;
    if (prevModel === undefined) delete process.env.PLATFORM_MODEL;
    else process.env.PLATFORM_MODEL = prevModel;
    await f.close();
    clearModelCache();
  }
});

test('PLATFORM_MODELS 白名单生效：禁止切到已下线旗舰模型，存量已保存的旧模型自动回落到默认模型', async () => {
  const prevModels = process.env.PLATFORM_MODELS;
  const prevModel = process.env.PLATFORM_MODEL;
  process.env.PLATFORM_MODEL = 'gpt-6-luna';
  process.env.PLATFORM_MODELS = 'gpt-6-luna:GPT-6 Luna,gpt-6.2-sol:GPT-6.2 Sol';
  clearModelCache();
  const f = await fixture();
  try {
    const alice = await register(f, 'alice');
    const aid = await create(alice);
    f.app.store.set(`billing:exempt:${f.app.store.assistant(aid).user_id}`, true);
    // Simulate a legacy user who had previously saved gpt-6.3-astra
    f.app.store.set(`assistant-model:${aid}`, 'gpt-6.3-astra');
    f.app.store.set(`assistant-model-harness:${aid}`, 'codex');

    const res = await alice.request(`/api/assistants/${aid}/models`);
    assert.equal(res.status, 200);
    assert.equal(res.data.defaultModel, 'gpt-6-luna');
    assert.equal(res.data.current, 'gpt-6-luna');
    assert.deepEqual(res.data.models.map(m => m.id), ['gpt-6-luna', 'gpt-6.2-sol']);

    // Attempting to switch to gpt-6.3-astra must be rejected
    const blocked = await alice.request(`/api/assistants/${aid}/model`, { model: 'gpt-6.3-astra' });
    assert.equal(blocked.status, 400);
    assert.match(blocked.data.error, /未找到模型/);

    // Switching to gpt-6.2-sol succeeds
    const switched = await alice.request(`/api/assistants/${aid}/model`, { model: 'gpt-6.2-sol' });
    assert.equal(switched.status, 200);
    assert.equal(switched.data.model, 'gpt-6.2-sol');
    assert.equal(switched.data.assistant.model, 'gpt-6.2-sol');
  } finally {
    if (prevModels === undefined) delete process.env.PLATFORM_MODELS;
    else process.env.PLATFORM_MODELS = prevModels;
    if (prevModel === undefined) delete process.env.PLATFORM_MODEL;
    else process.env.PLATFORM_MODEL = prevModel;
    await f.close();
    clearModelCache();
  }
});

test('管理员可按单个用户在线切换执行器（codex/agy/default），隔离 PLATFORM_MODELS、保留微信连接并跨重启持久化', async () => {
  const prevHarness = process.env.PLATFORM_HARNESS;
  const prevModels = process.env.PLATFORM_MODELS;
  const prevModel = process.env.PLATFORM_MODEL;
  const prevAgyModel = process.env.PLATFORM_AGY_MODEL;
  process.env.PLATFORM_HARNESS = 'codex';
  process.env.PLATFORM_MODEL = 'gpt-6-luna';
  process.env.PLATFORM_MODELS = 'gpt-6-luna:GPT-6 Luna,gpt-6.2-sol:GPT-6.2 Sol';
  process.env.PLATFORM_AGY_MODEL = 'gemini-4-neon-high';
  clearModelCache();

  const createdHarnesses = [];
  const runs = [];
  let seq = 0;
  const baseFake = (await import('./helpers.js')).mocks();
  const customEngineOptions = {
    channelFactory: baseFake.options.channelFactory,
    harnessFactory: opts => {
      const kind = opts.harness === 'agy' ? 'agy' : 'codex';
      const h = {
        kind,
        model: opts.model || (kind === 'agy' ? 'gemini-4-neon-high' : 'gpt-6-luna'),
        closed: false,
        seenPrepares: [],
        setModel(m) { this.model = m; },
        async listModels() {
          return kind === 'agy'
            ? [{ id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' }, { id: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' }]
            : [{ id: 'gpt-6-luna', name: 'GPT-6 Luna' }, { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }];
        },
        async prepare({ threadId, onThread }) {
          this.seenPrepares.push(threadId);
          this.threadId = threadId || `${kind}-thread-${++seq}`;
          onThread(this.threadId);
        },
        async stageAttachment() { return { path: '/workspace/a' }; },
        async run({ text, onEvent }) {
          runs.push({ kind, model: this.model, threadId: this.threadId, text });
          onEvent({ type: 'started', turnId: `t-${++seq}` });
          onEvent({ type: 'message', itemId: `m-${seq}`, text: `[${kind}:${this.model}] ok`, phase: 'final_answer' });
          return { text: `[${kind}:${this.model}] ok`, harness: kind, model: this.model };
        },
        async interrupt() {},
        async close() { this.closed = true; },
      };
      createdHarnesses.push(h);
      return h;
    },
  };

  const f = await fixture({ engineOptions: customEngineOptions });
  try {
    const alice = await register(f, 'alice');
    const aliceAid = await create(alice, 'Alice助手');
    const aliceUid = f.app.store.assistant(aliceAid).user_id;

    const admin = f.client();
    assert.equal((await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);
    const adminAid = (await admin.request('/api/assistants')).data.assistants[0].id;
    const adminUid = f.app.store.assistant(adminAid).user_id;

    // Pair admin WeChat and run one Codex turn first
    const adminRtBefore = f.app.engine.runtimes.get(adminAid);
    const oldHarness = adminRtBefore.harness;
    assert.equal(oldHarness.kind, 'codex');
    await adminRtBefore.channel.pair({ id: 'wx-admin', userId: 'u-admin' });
    await post(admin, adminAid, '第一句 Codex 对话');
    await until(() => runs.length === 1);
    assert.equal(runs[0].kind, 'codex');
    assert.equal(f.app.store.assistant(adminAid).harness, 'codex');

    // Non-admin cannot switch harness; invalid harness returns 400
    assert.equal((await alice.request(`/api/admin/users/${adminUid}/harness`, { harness: 'agy' })).status, 403);
    assert.equal((await admin.request(`/api/admin/users/${adminUid}/harness`, { harness: 'unknown' })).status, 400);

    // Switch ONLY admin to agy
    const sw = await admin.request(`/api/admin/users/${adminUid}/harness`, { harness: 'agy' });
    assert.equal(sw.status, 200);
    assert.equal(sw.data.harness, 'agy');
    assert.equal(sw.data.override, 'agy');
    assert.equal(oldHarness.closed, true);

    // Admin WeChat stays connected, runtime is now agy, Alice remains codex
    const adminSnap = (await admin.request(`/api/assistants/${adminAid}`)).data.assistant;
    assert.equal(adminSnap.harness, 'agy');
    assert.equal(adminSnap.harnessOverride, 'agy');
    assert.equal(adminSnap.model, 'gemini-4-neon-high');
    assert.equal(adminSnap.connection.phase, 'connected');

    const aliceSnap = (await alice.request(`/api/assistants/${aliceAid}`)).data.assistant;
    assert.equal(aliceSnap.harness, 'codex');
    assert.equal(aliceSnap.harnessOverride, null);
    assert.equal(aliceSnap.model, 'gpt-6-luna');

    // /api/admin/users exposes per-user harness & override
    const usersRes = await admin.request('/api/admin/users');
    const adminRow = usersRes.data.users.find(u => u.id === adminUid);
    const aliceRow = usersRes.data.users.find(u => u.id === aliceUid);
    assert.equal(adminRow.harness, 'agy');
    assert.equal(adminRow.harnessOverride, 'agy');
    assert.equal(aliceRow.harness, 'codex');
    assert.equal(aliceRow.harnessOverride, null);

    // Admin can pick Agy models despite Codex PLATFORM_MODELS allowlist, while Alice stays restricted
    const adminModels = await admin.request(`/api/assistants/${adminAid}/models`);
    assert.equal(adminModels.status, 200);
    assert.equal(adminModels.data.defaultModel, 'gemini-4-neon-high');
    assert.deepEqual(adminModels.data.models.map(m => m.id), ['gemini-4-neon-high', 'gemini-4-neon-xhigh']);
    const switchAgyModel = await admin.request(`/api/assistants/${adminAid}/model`, { model: 'gemini-4-neon-xhigh' });
    assert.equal(switchAgyModel.status, 200);
    assert.equal(switchAgyModel.data.model, 'gemini-4-neon-xhigh');

    const aliceModels = await alice.request(`/api/assistants/${aliceAid}/models`);
    assert.deepEqual(aliceModels.data.models.map(m => m.id), ['gpt-6-luna', 'gpt-6.2-sol']);

    // /settings reflects agy harness
    const settingsRes = await post(admin, adminAid, '/settings');
    assert.match(settingsRes.data.reply.text, /执行器：agy/);

    // Next chat turn migrates cleanly to agy with history context
    await post(admin, adminAid, '第二句 Agy 对话');
    await until(() => runs.length === 2);
    assert.equal(runs[1].kind, 'agy');
    assert.equal(runs[1].model, 'gemini-4-neon-xhigh');
    assert.match(runs[1].text, /切换到新执行器前的近期历史对话记录/);
    assert.match(runs[1].text, /第一句 Codex 对话/);
    assert.equal(f.app.store.assistant(adminAid).harness, 'agy');

    // Persists across restart
    await f.restart();
    const afterRestart = (await admin.request(`/api/assistants/${adminAid}`)).data.assistant;
    assert.equal(afterRestart.harness, 'agy');
    assert.equal(afterRestart.harnessOverride, 'agy');
    assert.equal(afterRestart.model, 'gemini-4-neon-xhigh');
    assert.equal(f.app.engine.runtimes.get(adminAid).harness.kind, 'agy');
    assert.equal(f.app.engine.runtimes.get(aliceAid).harness.kind, 'codex');

    // Reset back to default (codex)
    const reset = await admin.request(`/api/admin/users/${adminUid}/harness`, { reset: true });
    assert.equal(reset.status, 200);
    assert.equal(reset.data.harness, 'codex');
    assert.equal(reset.data.override, null);
    assert.equal(f.app.engine.runtimes.get(adminAid).harness.kind, 'codex');
    assert.equal((await admin.request(`/api/assistants/${adminAid}`)).data.assistant.model, 'gpt-6-luna');
  } finally {
    if (prevHarness === undefined) delete process.env.PLATFORM_HARNESS;
    else process.env.PLATFORM_HARNESS = prevHarness;
    if (prevModels === undefined) delete process.env.PLATFORM_MODELS;
    else process.env.PLATFORM_MODELS = prevModels;
    if (prevModel === undefined) delete process.env.PLATFORM_MODEL;
    else process.env.PLATFORM_MODEL = prevModel;
    if (prevAgyModel === undefined) delete process.env.PLATFORM_AGY_MODEL;
    else process.env.PLATFORM_AGY_MODEL = prevAgyModel;
    await f.close();
    clearModelCache();
  }
});
