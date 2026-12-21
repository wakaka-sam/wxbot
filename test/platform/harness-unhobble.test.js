import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CodexClient, isBenignProbeFailure } from '../../src/codex-client.js';
import { CodexHarness, INSTRUCTIONS, formatRuntimeHeader } from '../../src/platform/adapters/codex.js';
import { RUNTIME_LIMITS } from '../../src/platform/runtime-limits.js';
import { defaultScheduleEffort, defaultScheduleModel } from '../../src/platform/models.js';
import { installScheduleTools } from '../../src/schedule-tools.js';
import { installOrganizerTools } from '../../src/organizer-tools.js';
import { installMailTools } from '../../src/mail-tools.js';
import { installSendTools } from '../../src/send-tools.js';
import { fixture, register, create, until } from './helpers.js';

function fakeClient(options = {}) {
  const c = Object.create(CodexClient.prototype);
  Object.assign(c, {
    active: null,
    turnTimeout: 2000,
    stallTimeout: 0,
    maxToolFailures: RUNTIME_LIMITS.maxToolFailures,
    maxRepeatedCommandFailures: RUNTIME_LIMITS.maxRepeatedCommandFailures,
    request: async () => ({ turn: { id: 'turn-1' } }),
    interrupt: async () => {},
    ...options,
  });
  return c;
}

test('P0-1: system instructions slimmed, tool skills installed, shared turn UUID, and per-thread memory dedup', async () => {
  assert.ok(INSTRUCTIONS.length < 1100, `INSTRUCTIONS too verbose: ${INSTRUCTIONS.length}`);
  assert.ok(!INSTRUCTIONS.includes('战网 RUM'));
  assert.match(INSTRUCTIONS, /wxbot-browser Skill/);
  assert.match(INSTRUCTIONS, /wxbot-schedule Skill/);

  const dir = await mkdtemp(join(tmpdir(), 'wxbot-unhobble-'));
  try {
    const home = join(dir, 'home');
    const workspace = join(dir, 'workspace');
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });

    const sendTools = await installSendTools(home, { visibleHome: home });
    await installScheduleTools(home, { visibleHome: home });
    await installOrganizerTools(home, { visibleHome: home });
    await installMailTools(home);

    assert.match(await readFile(join(home, '.agents/skills/wxbot-schedule/SKILL.md'), 'utf8'), /wxbot-schedule/);
    assert.match(await readFile(join(home, '.agents/skills/wxbot-organizer/SKILL.md'), 'utf8'), /wxbot-organize/);
    assert.match(await readFile(join(home, '.agents/skills/wxbot-mail/SKILL.md'), 'utf8'), /mail-read/);

    await writeFile(join(workspace, 'MEMORY.md'), '用户偏好简短回答。', 'utf8');

    const h = Object.create(CodexHarness.prototype);
    const seen = [];
    Object.assign(h, {
      dir,
      cwd: '/workspace',
      threadId: 'thread-dedup',
      sendTools,
      memoryState: null,
      client: {
        async run({ input }) {
          seen.push(input[0].text);
          return { text: 'ok' };
        },
      },
    });

    await h.run({ text: '第一轮', onEvent: () => {}, onSend: async () => ({ status: 'sent' }), onSchedule: async () => ({}), onOrganize: async () => ({}) });
    await h.run({ text: '第二轮', onEvent: () => {}, onSend: async () => ({ status: 'sent' }), onSchedule: async () => ({}), onOrganize: async () => ({}) });
    await writeFile(join(workspace, 'MEMORY.md'), '用户偏好详细表格。', 'utf8');
    await h.run({ text: '第三轮', onEvent: () => {}, onSend: async () => ({ status: 'sent' }), onSchedule: async () => ({}), onOrganize: async () => ({}) });

    // Shared turn UUID across relays in the same turn, rotated across turns
    const sendTurn1 = seen[0].match(/wxbot send --turn ([a-f0-9-]{36})/)[1];
    const schedTurn1 = seen[0].match(/wxbot-schedule --turn ([a-f0-9-]{36})/)[1];
    const orgTurn1 = seen[0].match(/wxbot-organize --turn ([a-f0-9-]{36})/)[1];
    assert.equal(sendTurn1, schedTurn1);
    assert.equal(sendTurn1, orgTurn1);
    const sendTurn2 = seen[1].match(/wxbot send --turn ([a-f0-9-]{36})/)[1];
    assert.notEqual(sendTurn1, sendTurn2);

    // Memory dedup: Turn 1 has full memory, Turn 2 skips full snapshot, Turn 3 sends updated memory
    assert.match(seen[0], /用户偏好简短回答/);
    assert.doesNotMatch(seen[1], /用户偏好简短回答/);
    assert.match(seen[1], /记忆文件无变化/);
    assert.match(seen[2], /用户偏好详细表格/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P0-2: benign probe exit-1 does not trip maxToolFailures; repeated identical command still aborts', async () => {
  assert.equal(isBenignProbeFailure({ type: 'commandExecution', exitCode: 1, command: 'bash -lc "rg foo /workspace"' }), true);
  assert.equal(isBenignProbeFailure({ type: 'commandExecution', exitCode: 1, command: 'cat a.txt | grep needle' }), true);
  assert.equal(isBenignProbeFailure({ type: 'commandExecution', exitCode: 1, command: 'test -f /workspace/missing' }), true);
  assert.equal(isBenignProbeFailure({ type: 'commandExecution', exitCode: 2, command: 'grep -z bad' }), false);
  assert.equal(isBenignProbeFailure({ type: 'commandExecution', exitCode: 1, command: 'node broken.js' }), false);

  // 8 consecutive benign grep/rg exit-1 probes do NOT abort turn
  const c1 = fakeClient({ maxToolFailures: 5, maxRepeatedCommandFailures: 3 });
  const run1 = c1.run({ threadId: 't1', input: [] });
  run1.catch(() => {});
  for (let i = 0; i < 8; i++) {
    c1.handle({ method: 'item/completed', params: { threadId: 't1', turnId: 'turn-1', item: { type: 'commandExecution', exitCode: 1, command: 'bash -lc "rg nonexistent /workspace"' } } });
  }
  assert.equal(c1.active.toolFailures, 0);
  c1.handle({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn-1', status: 'completed' } } });
  await run1;

  // 4 identical real failures abort via maxRepeatedCommandFailures even when maxToolFailures is 12
  const c2 = fakeClient({ maxToolFailures: 12, maxRepeatedCommandFailures: 4 });
  const run2 = c2.run({ threadId: 't2', input: [] });
  run2.catch(() => {});
  for (let i = 0; i < 4; i++) {
    c2.handle({ method: 'item/completed', params: { threadId: 't2', turnId: 'turn-1', item: { type: 'commandExecution', exitCode: 1, command: 'node failing-script.js' } } });
  }
  await assert.rejects(run2, /相同命令连续 4 次/);
});

test('P1-3 & P1-4: scheduled tasks calibrate effort, expose runtime signals, and wxbot send receipt includes replyBudget', async () => {
  assert.equal(defaultScheduleEffort(''), 'medium');
  assert.equal(defaultScheduleEffort('low'), 'low');
  assert.equal(defaultScheduleEffort('inherit'), null);
  assert.equal(defaultScheduleModel('codex', ''), null);
  assert.equal(defaultScheduleModel('codex', 'gpt-6-luna'), 'gpt-6-luna');

  const header = formatRuntimeHeader({
    scheduled: true,
    turnTimeoutMs: 20 * 60 * 1000,
    stallTimeoutMs: 5 * 60 * 1000,
    replyBudget: { remaining: 8, limit: 10 },
    effort: 'medium',
  });
  assert.match(header, /时限 20 分钟（静默 5 分钟）/);
  assert.match(header, /微信剩余回复额度 8\/10/);
  assert.match(header, /无人值守定时任务（思考强度 medium）/);

  const imgSkill = await readFile(join(process.cwd(), 'skills/wxbot-image/SKILL.md'), 'utf8');
  assert.ok(!imgSkill.includes('绝对不要提及'));
  assert.ok(!imgSkill.includes('使用原则（重要）'));

  const f = await fixture();
  try {
    const user = await register(f);
    const id = await create(user);
    const r = f.app.engine.runtimes.get(id);
    await r.channel.pair();
    r.channel.state.replyBudget = { epoch: 1, used: 2, remaining: 8, limit: 10 };

    const observed = [];
    let sendReceipt = null;
    r.harness.run = async ({ runtimeSignals, onSend, onEvent }) => {
      observed.push({ effort: r.harness.reasoningEffort, runtimeSignals });
      if (!runtimeSignals.scheduled && onSend) {
        sendReceipt = await onSend({ requestId: randomUUID(), text: '带额度的主动消息' });
      }
      onEvent({ type: 'message', itemId: 'ans-' + observed.length, text: '完成', phase: 'final_answer' });
      return { text: '完成' };
    };

    // 1. Interactive chat uses high effort and gets replyBudget in send receipt
    r.channel.input('日常聊天');
    await until(() => observed.length === 1 && !r.active);
    assert.equal(observed[0].effort, 'high');
    assert.equal(observed[0].runtimeSignals.scheduled, false);
    assert.ok(sendReceipt && sendReceipt.status === 'sent');
    assert.equal(sendReceipt.replyBudget.limit, 10);
    assert.equal(sendReceipt.replyBudget.remaining, 8);

    // 2. Scheduled agent task automatically uses medium effort and signals scheduled mode
    const created = await user.request(`/api/assistants/${id}/schedules`, {
      action: 'add',
      requestId: randomUUID(),
      name: '每日早报',
      prompt: '总结今天要点',
      mode: 'agent',
      spec: { type: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
    });
    assert.equal(created.status, 200);
    const runRes = await user.request(`/api/assistants/${id}/schedules`, { action: 'run', id: created.data.task.id, requestId: randomUUID() });
    assert.equal(runRes.status, 200);
    await until(() => observed.length === 2 && !r.active);
    assert.equal(observed[1].effort, 'medium');
    assert.equal(observed[1].runtimeSignals.scheduled, true);
    assert.equal(observed[1].runtimeSignals.effort, 'medium');

    // 3. Next interactive chat restores high effort
    r.channel.input('再来一轮交互');
    await until(() => observed.length === 3 && !r.active);
    assert.equal(observed[2].effort, 'high');
    assert.equal(observed[2].runtimeSignals.scheduled, false);
  } finally {
    await f.close();
  }
});
