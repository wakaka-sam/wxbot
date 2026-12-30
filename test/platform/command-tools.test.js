import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixture, register, create, until } from './helpers.js';
import {
  validateCommandRequest,
  isMutatingToolCommand,
  commandTurnHint,
} from '../../src/command-protocol.js';
import { installCommandTools } from '../../src/command-tools.js';
import { createRequestRelay } from '../../src/request-relay.js';
import { CodexHarness, INSTRUCTIONS } from '../../src/platform/adapters/codex.js';
import { AgyHarness } from '../../src/platform/adapters/agy.js';

const exec = promisify(execFile);

test('validateCommandRequest 规范别名、识别只读/修改，并拦截非 wxbot-cmd 指令', () => {
  assert.deepEqual(validateCommandRequest({ command: '/KEY' }), { command: 'apikey', args: '' });
  assert.deepEqual(validateCommandRequest({ command: 'quota' }), { command: 'usage', args: '' });
  assert.deepEqual(validateCommandRequest({ command: 'billing' }), { command: 'pay', args: '' });
  assert.deepEqual(validateCommandRequest({ command: 'ref' }), { command: 'invite', args: '' });
  assert.deepEqual(validateCommandRequest({ command: 'models', args: ' refresh ' }), { command: 'modellist', args: 'refresh' });
  assert.deepEqual(validateCommandRequest({ command: 'think', args: 'low' }), { command: 'effort', args: 'low' });
  assert.deepEqual(validateCommandRequest({ command: 'cdk', args: 'WX-1234' }), { command: 'redeem', args: 'WX-1234' });

  assert.equal(isMutatingToolCommand('apikey', ''), false);
  assert.equal(isMutatingToolCommand('apikey', 'rotate'), true);
  assert.equal(isMutatingToolCommand('apikey', 'rotate balance'), true);
  assert.equal(isMutatingToolCommand('usage', ''), false);
  assert.equal(isMutatingToolCommand('model', ''), false);
  assert.equal(isMutatingToolCommand('model', 'default'), true);
  assert.equal(isMutatingToolCommand('effort', ''), false);
  assert.equal(isMutatingToolCommand('effort', 'low'), true);
  assert.equal(isMutatingToolCommand('notify', ''), false);
  assert.equal(isMutatingToolCommand('notify', 'quiet 23:00 08:00'), true);
  assert.equal(isMutatingToolCommand('webhook', ''), false);
  assert.equal(isMutatingToolCommand('webhook', 'list'), false);
  assert.equal(isMutatingToolCommand('webhook', 'create 监控'), true);
  assert.equal(isMutatingToolCommand('template', 'morning preview 09:00 科技'), false);
  assert.equal(isMutatingToolCommand('template', 'morning create 09:00 科技'), true);
  assert.equal(isMutatingToolCommand('redeem', 'WX-1111'), true);
  assert.equal(isMutatingToolCommand('feedback', '不错'), true);

  assert.throws(() => validateCommandRequest({ command: 'stop' }), /聊天框直接发送/);
  assert.throws(() => validateCommandRequest({ command: 'new' }), /聊天框直接发送/);
  assert.throws(() => validateCommandRequest({ command: 'tasks' }), /wxbot-schedule/);
  assert.throws(() => validateCommandRequest({ command: 'remind' }), /wxbot-schedule/);
  assert.throws(() => validateCommandRequest({ command: 'todo' }), /wxbot-organize/);
  assert.throws(() => validateCommandRequest({ command: 'search' }), /wxbot-history/);
  assert.throws(() => validateCommandRequest({ command: 'memory' }), /MEMORY\.md/);
  assert.throws(() => validateCommandRequest({ command: 'nonexistent' }), /不支持的平台指令/);
  assert.throws(() => validateCommandRequest({ command: 'apikey', extra: 1 }), /不支持的字段/);
  assert.throws(() => validateCommandRequest({ command: 'feedback', args: 'a\0b' }), /空字符/);
  assert.throws(() => validateCommandRequest({ command: 'feedback', args: 'x'.repeat(2001) }), /2000/);
});

test('installCommandTools 安装 wxbot-cmd 与 wxbot-commands Skill、防符号链接篡改并通过 relay 端到端通信', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-cmd-tools-'));
  try {
    const home = join(dir, 'home');
    await mkdir(home, { recursive: true });
    await installCommandTools(home, { visibleHome: home });

    const skill = await readFile(join(home, '.agents/skills/wxbot-commands/SKILL.md'), 'utf8');
    assert.match(skill, /^---\nname: wxbot-commands\n/);
    assert.match(skill, /wxbot-cmd/);
    assert.match(skill, /apikey/);
    assert.match(INSTRUCTIONS, /wxbot-commands Skill/);

    // AgyHarness.syncSkills copies wxbot-commands into .gemini/config/skills
    const agy = Object.create(AgyHarness.prototype);
    await agy.syncSkills(home);
    const agySkill = await readFile(join(home, '.gemini/config/skills/wxbot-commands/SKILL.md'), 'utf8');
    assert.equal(agySkill, skill);

    // End-to-end CLI invocation over createRequestRelay
    const received = [];
    const relay = await createRequestRelay(home, async req => {
      received.push(req);
      return { ok: true, command: req.command, text: `RES:${req.command}:${req.args}` };
    }, { namespace: 'wxbot-cmd', label: '平台指令', maxBytes: 65536 });

    try {
      const bin = join(home, '.local/bin/wxbot-cmd');
      const r1 = await exec(bin, ['apikey', '--turn', relay.turn]);
      assert.deepEqual(JSON.parse(r1.stdout), { ok: true, command: 'apikey', text: 'RES:apikey:' });

      const r2 = await exec(bin, ['apikey', '--turn', relay.turn, '--args', 'rotate balance']);
      assert.deepEqual(JSON.parse(r2.stdout), { ok: true, command: 'apikey', text: 'RES:apikey:rotate balance' });

      const r3 = await exec(bin, ['notify', 'quiet', '23:00', '08:00', '--turn', relay.turn]);
      assert.deepEqual(JSON.parse(r3.stdout), { ok: true, command: 'notify', text: 'RES:notify:quiet 23:00 08:00' });

      const rHelp = await exec(bin, ['--help']);
      assert.match(rHelp.stdout, /wxbot-cmd apikey --turn/);
    } finally {
      await relay.close();
    }
    assert.equal(received.length, 3);

    // Reject symlink target in installCommandTools
    const poisoned = join(dir, 'poisoned');
    await mkdir(join(poisoned, '.local/share'), { recursive: true });
    await symlink('/tmp', join(poisoned, '.local/share/wxbot-tools'));
    await assert.rejects(() => installCommandTools(poisoned, { visibleHome: poisoned }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CodexHarness 与 AgyHarness 均挂载 wxbot-cmd relay 并在提示词中共享本轮 turn UUID', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxbot-cmd-harness-'));
  try {
    const home = join(dir, 'home');
    const workspace = join(dir, 'workspace');
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });

    const seenCodex = [];
    const codex = Object.create(CodexHarness.prototype);
    Object.assign(codex, {
      dir,
      cwd: '/workspace',
      threadId: 't-codex',
      memoryState: null,
      client: {
        async run({ input }) {
          seenCodex.push(input[0].text);
          return { text: 'ok' };
        },
      },
    });
    await codex.run({
      text: '我的 API key 在哪？',
      onEvent: () => {},
      onHistory: async () => ({}),
      onCommand: async () => ({ ok: true, command: 'apikey', text: 'ok' }),
    });
    const histTurn = seenCodex[0].match(/wxbot-history --turn ([a-f0-9-]{36})/)[1];
    const cmdTurn = seenCodex[0].match(/wxbot-cmd <command> --turn ([a-f0-9-]{36})/)[1];
    assert.equal(histTurn, cmdTurn);
    assert.ok(seenCodex[0].includes(commandTurnHint(cmdTurn)));

    const seenAgy = [];
    const agy = Object.create(AgyHarness.prototype);
    Object.assign(agy, {
      dir,
      cwd: '/workspace',
      threadId: 't-agy',
      memoryState: null,
      client: {
        async run({ prompt }) {
          seenAgy.push(prompt[0].text);
          return { text: 'ok' };
        },
      },
    });
    await agy.run({
      text: '帮我查一下额度',
      onEvent: () => {},
      onHistory: async () => ({}),
      onCommand: async () => ({ ok: true, command: 'usage', text: 'ok' }),
    });
    const agyHistTurn = seenAgy[0].match(/wxbot-history --turn ([a-f0-9-]{36})/)[1];
    const agyCmdTurn = seenAgy[0].match(/wxbot-cmd <command> --turn ([a-f0-9-]{36})/)[1];
    assert.equal(agyHistTurn, agyCmdTurn);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Engine.commandFromTool 支持 AI 代查 API Key/重置 Key/额度/邀请/切换模型/兑换码/通知，并严格拦截定时任务敏感调用', async () => {
  const f = await fixture();
  try {
    const user = await register(f, 'alice');
    const id = await create(user, '小助手');
    const r = f.app.engine.runtimes.get(id);
    await r.channel.pair();
    const aliceUser = f.app.store.userByName('alice');

    // Stub Sub2API bridge on engine for apikey & rotate tests
    let subKeySeq = 1;
    let balKeySeq = 1;
    const keyState = {
      linked: true,
      reachable: true,
      baseUrl: 'https://sub.wakaka007.cn/v1',
      extSubKeyActive: true,
      extSubKeyPausedByGuard: false,
      extSubKey: 'sk-pro-sub-initial-111',
      balKey: 'sk-bal-initial-222',
      balanceUsd: 15,
    };
    f.app.engine.sub2api = {
      enabled: true,
      getLink: () => ({ sub2apiUserId: 10 }),
      ensureUserLinked: () => ({ sub2apiUserId: 10 }),
      getLiveState: () => ({ ...keyState }),
      getManagedUsageRows: () => [],
      syncRedeemTopup: () => {},
      syncRedeemMembership: () => {},
      rotateManagedKey: (_u, kind) => {
        if (kind === 'balance') {
          balKeySeq += 1;
          keyState.balKey = `sk-bal-rotated-${balKeySeq}`;
        } else {
          subKeySeq += 1;
          keyState.extSubKey = `sk-pro-sub-rotated-${subKeySeq}`;
        }
        return { ...keyState };
      },
    };

    // Issue a real topup redeem code for testing redeem via tool
    const issued = f.app.engine.payments.adminGenerateRedeemBatch(aliceUser, { kind: 'topup', topupUsd: 15, count: 1, note: 'cmd-tool-test' });
    const redeemCode = issued.codes[0];

    let toolResults = {};
    let savedOnCommand = null;
    r.harness.run = async ({ onCommand, onEvent, runtimeSignals }) => {
      savedOnCommand = onCommand;
      if (!runtimeSignals.scheduled) {
        toolResults.apikey = await onCommand({ command: 'apikey' });
        toolResults.rotateSub = await onCommand({ command: 'apikey', args: 'rotate sub' });
        toolResults.rotateBal = await onCommand({ command: 'apikey', args: 'rotate balance' });
        toolResults.usage = await onCommand({ command: 'quota' });
        toolResults.pay = await onCommand({ command: 'pay' });
        toolResults.invite = await onCommand({ command: 'invite' });
        toolResults.status = await onCommand({ command: 'status' });
        toolResults.account = await onCommand({ command: 'account' });
        toolResults.notify = await onCommand({ command: 'notify', args: 'quiet 23:00 08:00' });
        toolResults.effort = await onCommand({ command: 'effort', args: 'low' });
        toolResults.redeem = await onCommand({ command: 'redeem', args: redeemCode });
        toolResults.feedback = await onCommand({ command: 'feedback', args: 'AI 代提反馈测试' });
      } else {
        toolResults.schedStatus = await onCommand({ command: 'status' });
        await assert.rejects(() => onCommand({ command: 'apikey' }), /定时任务中不允许读取或重置 API Key/);
        await assert.rejects(() => onCommand({ command: 'notify', args: 'quiet off' }), /定时任务中不允许修改/);
        await assert.rejects(() => onCommand({ command: 'effort', args: 'high' }), /定时任务中不允许修改/);
        await assert.rejects(() => onCommand({ command: 'redeem', args: 'WX-FAKE' }), /定时任务中不允许修改/);
      }
      onEvent({ type: 'message', itemId: 'ans-' + randomUUID(), text: '好的，已为你查到并处理完毕。', phase: 'final_answer' });
      return { text: '好的，已为你查到并处理完毕。' };
    };

    const messagesBefore = f.app.store.messages(id).length;
    r.channel.input('我的 API key 在哪？顺便帮我看看额度和设免打扰');
    await until(() => toolResults.feedback && !r.active);

    // 1. Verify API key query & rotation results
    assert.equal(toolResults.apikey.ok, true);
    assert.match(toolResults.apikey.text, /https:\/\/sub\.wakaka007\.cn\/v1/);
    assert.match(toolResults.apikey.text, /sk-pro-sub-initial-111/);
    assert.match(toolResults.apikey.text, /sk-bal-initial-222/);
    assert.match(toolResults.rotateSub.text, /sk-pro-sub-rotated-2/);
    assert.match(toolResults.rotateBal.text, /sk-bal-rotated-2/);

    // 2. Verify other platform commands worked cleanly
    assert.match(toolResults.usage.text, /免费每日额度|用量|美元/);
    assert.match(toolResults.pay.text, /标准月卡/);
    assert.match(toolResults.invite.text, /邀请码/);
    assert.match(toolResults.status.text, /alice/);
    assert.match(toolResults.account.text, /alice/);
    assert.match(toolResults.notify.text, /23:00–08:00/);
    assert.match(toolResults.effort.text, /低/);
    assert.match(toolResults.redeem.text, /永久加油包兑换成功/);
    assert.match(toolResults.feedback.text, /已收到你的反馈/);

    // 3. Tool calls do NOT inject synthetic command messages into chat history
    const commandMessages = f.app.store.messages(id).slice(messagesBefore).filter(m => m.kind === 'command');
    assert.equal(commandMessages.length, 0);

    // 4. Audit trail records tool commands and redacts redeem code
    const audits = f.app.store.db.prepare("SELECT action, target_id FROM audit WHERE action LIKE 'tool-command-%'").all();
    assert.ok(audits.some(a => a.action === 'tool-command-apikey'));
    const redeemAudit = audits.find(a => a.action === 'tool-command-redeem');
    assert.equal(redeemAudit?.target_id, '[redacted]');

    // 5. After turn ends, stale onCommand callback is rejected
    await assert.rejects(() => savedOnCommand({ command: 'status' }), /平台指令轮次已结束/);

    // 6. Scheduled run allows read-only status but blocks apikey and all mutations
    const created = await user.request(`/api/assistants/${id}/schedules`, {
      action: 'add',
      requestId: randomUUID(),
      name: '定时巡检',
      prompt: '检查状态',
      mode: 'agent',
      spec: { type: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
    });
    assert.equal(created.status, 200);
    const runRes = await user.request(`/api/assistants/${id}/schedules`, {
      action: 'run',
      id: created.data.task.id,
      requestId: randomUUID(),
    });
    assert.equal(runRes.status, 200);
    await until(() => toolResults.schedStatus && !r.active);
    assert.match(toolResults.schedStatus.text, /alice/);
  } finally {
    await f.close();
  }
});
