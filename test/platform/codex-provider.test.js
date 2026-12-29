import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  agentConfig,
  catalogConfig,
  loadCodexProviderConfig,
  parseCodexProviderToml,
} from '../../src/platform/adapters/codex-policy.js';
import { CodexClient, normalizeCodexUsage } from '../../src/codex-client.js';
import { CodexHarness } from '../../src/platform/adapters/codex.js';
import { savedAssistantModel, switchAssistantModel, setUserModelSwitchAccess } from '../../src/platform/models.js';
import { fixture, register, create, until } from './helpers.js';

const SAMPLE_PROVIDER_TOML = `
model_provider = "OpenAI"
model = "gpt-6.1-sol"
review_model = "gpt-6.1-sol"
model_reasoning_effort = "high"
web_search = "live"
# Attempted overrides below must be ignored by platform policy
approval_policy = "on-request"
default_permissions = "full"

[sandbox_workspace_write]
network_access = true

[model_providers.OpenAI]
name = "OpenAI"
base_url = "https://sub2api.wakaka007.cn/v1"
model_catalog_url = "https://sub2api.wakaka007.cn/v1/models"
wire_api = "responses"
requires_openai_auth = false
experimental_bearer_token = "sk-synthetic-test-token"
http_headers = { "x-openai-actor-authorization" = "local-image-extension" }

[features]
api_key_model_discovery = true
image_generation = true
goals = true
apps = true
network_proxy = false

[permissions.assistant.filesystem]
"/home/assistant/.codex" = "write"
`;

test('codex-policy 合并自定义 provider 配置并强制保留平台安全策略', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-codex-policy-'));
  try {
    const providerPath = join(dir, 'provider.toml');
    await writeFile(providerPath, SAMPLE_PROVIDER_TOML, { mode: 0o600 });
    const parsed = await loadCodexProviderConfig(providerPath);
    assert.equal(parsed.modelProvider, 'OpenAI');
    assert.equal(parsed.reasoningEffort, 'high');
    assert.equal(parsed.requiresOpenAiAuth, false);

    const toml = agentConfig('gpt-6-luna', 43210, { providerConfig: parsed });
    assert.match(toml, /model_provider = "OpenAI"/);
    assert.match(toml, /model = "gpt-6-luna"/);
    assert.match(toml, /review_model = "gpt-6-luna"/);
    assert.match(toml, /model_reasoning_effort = "high"/);
    assert.match(toml, /approval_policy = "never"/);
    assert.match(toml, /default_permissions = "assistant"/);
    assert.match(toml, /\[sandbox_workspace_write\]\nnetwork_access = true/);
    assert.match(toml, /\[model_providers\.OpenAI\]/);
    assert.match(toml, /requires_openai_auth = false/);
    assert.match(toml, /api_key_model_discovery = true/);
    assert.match(toml, /image_generation = true/);
    assert.match(toml, /goals = true/);
    // Security guards must not be weakened by provider file
    assert.match(toml, /apps = false/);
    assert.match(toml, /network_proxy = true/);
    assert.doesNotMatch(toml, /apps = true/);
    assert.doesNotMatch(toml, /"\/home\/assistant\/\.codex" = "write"/);
    assert.match(toml, /"\/home\/assistant\/\.codex" = "deny"/);
    assert.match(toml, /proxy_url = "http:\/\/127\.0\.0\.1:43210"/);

    const cat = catalogConfig('gpt-6-luna', parsed);
    assert.match(cat, /model_provider = "OpenAI"/);
    assert.match(cat, /model = "gpt-6-luna"/);
    assert.match(cat, /model_catalog_url = "https:\/\/sub2api\.wakaka007\.cn\/v1\/models"/);
    assert.match(cat, /api_key_model_discovery = true/);

    // Missing provider config fails with sanitized error
    await assert.rejects(
      () => loadCodexProviderConfig(join(dir, 'missing.toml')),
      err => err.message.includes('PLATFORM_CODEX_PROVIDER_CONFIG') && !err.message.includes('sk-synthetic')
    );

    // Default without provider keeps requiresOpenAiAuth = true and medium reasoning effort
    const plain = parseCodexProviderToml('web_search = "live"');
    assert.equal(plain.requiresOpenAiAuth, true);
    const defaultToml = agentConfig('gpt-6.1-sol', 40000);
    assert.match(defaultToml, /model = "gpt-6\.1-sol"/);
    assert.match(defaultToml, /model_reasoning_effort = "medium"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CodexClient 累加多步 thread/tokenUsage/updated 并换算非缓存输入口径且防重', async () => {
  const norm = normalizeCodexUsage({
    inputTokens: 18086,
    cachedInputTokens: 17973,
    cacheWriteInputTokens: 0,
    outputTokens: 24,
    reasoningOutputTokens: 5,
    totalTokens: 18110,
  });
  assert.deepEqual(norm, {
    inputTokens: 113,
    outputTokens: 24,
    cachedReadTokens: 17973,
    cachedWriteTokens: 0,
    thoughtTokens: 5,
    totalTokens: 18110,
  });

  const dir = await mkdtemp(join(tmpdir(), 'wxbot-codex-usage-'));
  const fakeCodex = join(dir, 'fake-codex.mjs');
  await writeFile(fakeCodex, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { userAgent: 'fake' } });
  if (m.method === 'thread/start') return send({ id: m.id, result: { thread: { id: 'th-1' } } });
  if (m.method === 'turn/start') {
    send({ id: m.id, result: { turn: { id: 'turn-1' } } });
    send({ method: 'turn/started', params: { threadId: 'th-1', turn: { id: 'turn-1' } } });
    send({ method: 'thread/tokenUsage/updated', params: { threadId: 'th-1', turnId: 'turn-1', tokenUsage: {
      total: { inputTokens: 1000, cachedInputTokens: 600, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 4, totalTokens: 1020 },
      last: { inputTokens: 1000, cachedInputTokens: 600, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 4, totalTokens: 1020 },
    } } });
    // Duplicate snapshot must be deduplicated
    send({ method: 'thread/tokenUsage/updated', params: { threadId: 'th-1', turnId: 'turn-1', tokenUsage: {
      total: { inputTokens: 1000, cachedInputTokens: 600, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 4, totalTokens: 1020 },
      last: { inputTokens: 1000, cachedInputTokens: 600, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 4, totalTokens: 1020 },
    } } });
    send({ method: 'thread/tokenUsage/updated', params: { threadId: 'th-1', turnId: 'turn-1', tokenUsage: {
      total: { inputTokens: 2500, cachedInputTokens: 2000, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 10, totalTokens: 2550 },
      last: { inputTokens: 1500, cachedInputTokens: 1400, cacheWriteInputTokens: 0, outputTokens: 30, reasoningOutputTokens: 6, totalTokens: 1530 },
    } } });
    send({ method: 'item/completed', params: { threadId: 'th-1', turnId: 'turn-1', item: { id: 'msg-1', type: 'agentMessage', phase: 'final_answer', text: '完成' } } });
    send({ method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed' } } });
  }
});
`, { mode: 0o755 });
  await chmod(fakeCodex, 0o755);

  const client = new CodexClient({ command: fakeCodex, cwd: dir });
  try {
    await client.initialize();
    const th = await client.request('thread/start', { cwd: dir });
    const res = await client.run({ threadId: th.thread.id, cwd: dir, input: [{ type: 'text', text: 'hi' }] });
    assert.equal(res.text, '完成');
    assert.deepEqual(res.usage, {
      inputTokens: 500,
      outputTokens: 50,
      cachedReadTokens: 2000,
      cachedWriteTokens: 0,
      thoughtTokens: 10,
      totalTokens: 2550,
    });
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('CodexHarness 无 OAuth provider 跳过 auth.json、清理旧 auth、自动回收空闲进程，且跨 harness 迁移清理不兼容模型并记录 token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-codex-harness-'));
  try {
    const providerPath = join(dir, 'provider.toml');
    await writeFile(providerPath, SAMPLE_PROVIDER_TOML, { mode: 0o600 });
    const h = new CodexHarness({
      dir: join(dir, 'h'),
      userId: 'u1',
      model: 'gpt-6-luna',
      authFile: join(dir, 'expired-or-missing-auth.json'),
      providerConfigFile: providerPath,
      idleTimeoutMs: 40,
    });
    const staleAuth = join(dir, 'h', 'home', '.codex', 'auth.json');
    await mkdir(join(dir, 'h', 'home', '.codex'), { recursive: true });
    await writeFile(staleAuth, '{"expired":true}');

    const providerCfg = await loadCodexProviderConfig(providerPath);
    const ver = await h.resolveAuthVersion(join(dir, 'h', 'home'), providerCfg, { cleanUnusedAuth: true });
    assert.match(ver, /^provider:/);
    await assert.rejects(() => readFile(staleAuth, 'utf8'));

    let closed = false;
    h.client = { dead: false, async close() { closed = true; } };
    h.scheduleIdleClose();
    await delay(120);
    assert.equal(closed, true);
    assert.equal(h.client, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const f = await fixture();
  const prevHarness = process.env.PLATFORM_HARNESS;
  const prevModel = process.env.PLATFORM_MODEL;
  process.env.PLATFORM_HARNESS = 'codex';
  process.env.PLATFORM_MODEL = 'gpt-6-luna';
  try {
    f.app.engine.listModels = async () => [
      { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
      { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
    ];
    f.app.engine.harnessFactory = ({ model } = {}) => ({
      kind: 'codex',
      model: model || 'gpt-6-luna',
      appliedModel: model || 'gpt-6-luna',
      setModel(m) { this.model = m; this.appliedModel = m; },
      async prepare({ onThread }) { onThread('codex-thread-1'); },
      async run({ onEvent }) {
        onEvent({ type: 'started', turnId: 't1' });
        onEvent({ type: 'message', itemId: 'm1', text: '来自 codex 的回复', phase: 'final_answer' });
        return {
          text: '来自 codex 的回复',
          turnId: 't1',
          harness: 'codex',
          model: this.appliedModel,
          usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 880, cachedWriteTokens: 0, thoughtTokens: 10, totalTokens: 1030 },
        };
      },
      async interrupt() {},
      async close() {},
    });

    const alice = await register(f, 'alice');
    const id = await create(alice, '助手');
    const aliceUserId = f.app.store.assistant(id).user_id;
    setUserModelSwitchAccess(f.app.store, aliceUserId, true);
    f.app.store.set(`billing:exempt:${aliceUserId}`, true);

    // Simulate legacy agy assistant with saved gemini model
    f.app.store.setHarness(id, 'agy', 'old-agy-thread');
    f.app.store.set(`assistant-model:${id}`, 'gemini-4-neon-high');
    assert.equal(savedAssistantModel(f.app.store, id, 'agy'), 'gemini-4-neon-high');
    assert.equal(savedAssistantModel(f.app.store, id, 'codex'), null);

    // Connect WeChat and run a turn to trigger agy -> codex migration
    const rt = await f.app.engine.runtime(f.app.store.assistant(id));
    assert.equal(rt.harness.model, 'gpt-6-luna');
    await rt.channel.pair({ id: 'bot-1', userId: 'wx-u1' });
    await f.app.engine.submit(id, '你好', 'wechat', 'm-mig-1');
    await until(() => f.app.store.assistant(id).harness === 'codex' && !f.app.engine.runtimes.get(id)?.active);

    // Stale agy custom model must be cleaned upon migration
    assert.equal(f.app.store.get(`assistant-model:${id}`), null);
    const tu = f.app.store.db.prepare('SELECT harness, model, input_tokens, cached_read_tokens, output_tokens, thought_tokens, total_tokens FROM token_usage WHERE assistant_id=?').get(id);
    assert.equal(tu.harness, 'codex');
    assert.equal(tu.model, 'gpt-6-luna');
    assert.equal(tu.input_tokens, 120);
    assert.equal(tu.cached_read_tokens, 880);
    assert.equal(tu.output_tokens, 30);
    assert.equal(tu.thought_tokens, 10);
    assert.equal(tu.total_tokens, 1030);

    // Switch via web API to codex model and back to default (verifies store.delete fix)
    const sw = await switchAssistantModel(f.app.engine, id, 'gpt-6.3-astra');
    assert.equal(sw.model, 'gpt-6.3-astra');
    assert.equal(f.app.store.get(`assistant-model-harness:${id}`), 'codex');
    const reset = await switchAssistantModel(f.app.engine, id, 'default');
    assert.equal(reset.isDefault, true);
    assert.equal(f.app.store.get(`assistant-model:${id}`), null);
    assert.equal(f.app.store.get(`assistant-model-harness:${id}`), null);
  } finally {
    if (prevHarness === undefined) delete process.env.PLATFORM_HARNESS; else process.env.PLATFORM_HARNESS = prevHarness;
    if (prevModel === undefined) delete process.env.PLATFORM_MODEL; else process.env.PLATFORM_MODEL = prevModel;
    await f.close();
  }
});
