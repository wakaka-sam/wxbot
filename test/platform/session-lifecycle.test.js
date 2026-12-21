import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { installHistoryTools } from '../../src/history-tools.js';
import { createRequestRelay } from '../../src/request-relay.js';
import { executeHistoryQuery } from '../../src/platform/history-search.js';
import {
  shouldRolloverSession,
  archiveSessionTopic,
  getSessionTopics,
  getSessionMeta,
  setSessionMeta,
  getPendingScheduleBridge,
} from '../../src/platform/session-lifecycle.js';
import { fixture, register, create, until } from './helpers.js';

const exec = promisify(execFile);

test('wxbot-history CLI + relay: search/context/range/recent isolated per assistant and symlink-safe', async () => {
  const f = await fixture();
  const home = await mkdtemp(join(tmpdir(), 'wxbot-history-cli-'));
  let relay;
  try {
    const alice = await register(f, 'alice');
    const bob = await register(f, 'bob');
    const aid = await create(alice);
    const bid = await create(bob);

    const m1 = f.app.store.addMessage(aid, { role: 'user', text: 'A项目报价方案确定为 12 万', source: 'web' });
    f.app.store.addMessage(aid, { role: 'assistant', text: '好的，已记录 A项目 12 万报价。', source: 'harness' });
    const m3 = f.app.store.addMessage(aid, { role: 'user', text: '另外帮我看一下 B 系统的日志', source: 'web' });
    f.app.store.addMessage(bid, { role: 'user', text: 'A项目机密报价 999 万（Bob私有）', source: 'web' });

    await installHistoryTools(home, { visibleHome: home });
    assert.match(await readFile(join(home, '.agents/skills/wxbot-history/SKILL.md'), 'utf8'), /wxbot-history/);

    relay = await createRequestRelay(home, req => executeHistoryQuery(f.app.store, aid, req), {
      namespace: 'wxbot-history',
      label: '历史检索',
      maxBytes: 65536,
    });
    const bin = join(home, '.local/bin/wxbot-history');

    // search only sees Alice's A项目, never Bob's
    const searchRes = JSON.parse((await exec(bin, ['search', '--turn', relay.turn, '--q', 'A项目'])).stdout);
    assert.equal(searchRes.results.length, 2);
    assert.ok(!JSON.stringify(searchRes).includes('999'));

    // range #m1.seq..m3.seq returns ordered messages
    const rangeRes = JSON.parse((await exec(bin, ['range', '--turn', relay.turn, '--from', String(m1.seq), '--to', String(m3.seq)])).stdout);
    assert.equal(rangeRes.messages.length, 3);
    assert.equal(rangeRes.messages[0].seq, m1.seq);
    assert.equal(rangeRes.messages[2].seq, m3.seq);

    // context & recent
    const ctxRes = JSON.parse((await exec(bin, ['context', '--turn', relay.turn, '--seq', String(m1.seq)])).stdout);
    assert.ok(ctxRes.messages.some(m => m.text.includes('12 万')));
    const recentRes = JSON.parse((await exec(bin, ['recent', '--turn', relay.turn, '--limit', '2'])).stdout);
    assert.equal(recentRes.messages.length, 2);

    // Reject symlink target in installHistoryTools
    await relay.close();
    relay = null;
    await rm(join(home, '.local/share/wxbot-tools'), { recursive: true, force: true });
    await mkdir(join(home, 'outside'));
    await symlink(join(home, 'outside'), join(home, '.local/share/wxbot-tools'));
    await assert.rejects(() => installHistoryTools(home, { visibleHome: home }));
  } finally {
    await relay?.close();
    await rm(home, { recursive: true, force: true });
    await f.close();
  }
});

test('scheduled agent & reminder tasks run isolated from main thread and bridge final results into next user chat once', async () => {
  const f = await fixture();
  try {
    const user = await register(f);
    const id = await create(user);
    const r = f.app.engine.runtimes.get(id);
    await r.channel.pair();

    const runs = [];
    const origPrepare = r.harness.prepare.bind(r.harness);
    r.harness.prepare = async opts => {
      if (opts.ephemeral) {
        return { threadId: 'ephemeral-' + randomUUID().slice(0, 8), ephemeral: true };
      }
      const res = await origPrepare(opts);
      return res || { threadId: r.harness.threadId, ephemeral: false };
    };
    r.harness.run = async ({ text, threadId, ephemeral, onEvent }) => {
      runs.push({ text, threadId, ephemeral });
      const reply = ephemeral ? '早报第1条：AI进展；第3条：芯片降价。' : '主线程回复：已收到';
      onEvent({ type: 'message', itemId: 'msg-' + runs.length, text: reply, phase: 'final_answer' });
      return { text: reply };
    };

    // 1. Initial interactive chat creates main thread
    r.channel.input('先聊个日常话题');
    await until(() => runs.length === 1 && !r.active);
    const mainThreadId = f.app.store.assistant(id).thread_id;
    assert.ok(mainThreadId);
    assert.equal(runs[0].ephemeral, false);

    // 2. Scheduled agent task runs in ephemeral thread without overwriting main thread_id
    const created = await user.request(`/api/assistants/${id}/schedules`, {
      action: 'add',
      requestId: randomUUID(),
      name: '每日早报',
      prompt: '整理今天的科技新闻',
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
    await until(() => runs.length === 2 && !r.active);
    assert.equal(runs[1].ephemeral, true);
    assert.match(runs[1].threadId, /^ephemeral-/);
    assert.equal(f.app.store.assistant(id).thread_id, mainThreadId);
    assert.equal(getPendingScheduleBridge(f.app.store, id).length, 1);

    // 3. Next interactive chat receives bridged schedule result ONCE on main thread
    r.channel.input('展开讲讲第3条');
    await until(() => runs.length === 3 && !r.active);
    assert.equal(runs[2].ephemeral, false);
    assert.match(runs[2].text, /期间已送达的定时任务结果/);
    assert.match(runs[2].text, /每日早报/);
    assert.match(runs[2].text, /芯片降价/);
    assert.equal(getPendingScheduleBridge(f.app.store, id).length, 0);

    // 4. Subsequent interactive chat does NOT re-inject the bridged result
    r.channel.input('好的谢谢');
    await until(() => runs.length === 4 && !r.active);
    assert.doesNotMatch(runs[3].text, /期间已送达的定时任务结果/);
  } finally {
    await f.close();
  }
});

test('dual-condition idle auto-rollover keeps light threads, rolls over stale heavy threads with topic index & handoff, and /new archives topics', async () => {
  const f = await fixture();
  try {
    const user = await register(f);
    const id = await create(user);
    const r = f.app.engine.runtimes.get(id);
    await r.channel.pair();

    const seen = [];
    r.harness.run = async ({ text, onEvent }) => {
      seen.push({ text, threadId: r.harness.threadId });
      onEvent({ type: 'message', itemId: 'ans-' + seen.length, text: '回复 ' + seen.length, phase: 'final_answer' });
      return { text: '回复 ' + seen.length, usage: { inputTokens: 2000, cachedReadTokens: 1000, outputTokens: 100, totalTokens: 3100 } };
    };

    // 1. Light conversation on T1
    r.channel.input('五天前我们讨论 A 项目的架构设计');
    await until(() => seen.length === 1 && !r.active);
    const t1 = f.app.store.assistant(id).thread_id;
    assert.ok(t1);

    // Simulate 5 days idle, but light thread (3000 tokens, 2 messages, 0 rollout bytes) -> NO rollover
    const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 3600 * 1000).toISOString();
    setSessionMeta(f.app.store, id, {
      ...getSessionMeta(f.app.store, id),
      lastChatAt: fiveDaysAgo,
      lastContextTokens: 3000,
    });
    const lightCheck = await shouldRolloverSession(f.app.store, f.app.store.assistant(id), {
      harnessDir: join(f.dir, 'assistants', id, 'harness'),
    });
    assert.equal(lightCheck.rollover, false);
    assert.equal(lightCheck.reason, 'light-thread');

    r.channel.input('轻度续聊一下 A 项目');
    await until(() => seen.length === 2 && !r.active);
    assert.equal(f.app.store.assistant(id).thread_id, t1);
    assert.doesNotMatch(seen[1].text, /自动切换为轻量新会话/);

    // 2. Simulate 15h idle + heavy thread (lastContextTokens = 65000) -> triggers rollover to T2 with topic index & recent handoff
    const fifteenHoursAgo = new Date(Date.now() - 15 * 3600 * 1000).toISOString();
    setSessionMeta(f.app.store, id, {
      ...getSessionMeta(f.app.store, id),
      lastChatAt: fifteenHoursAgo,
      lastContextTokens: 65000,
    });

    r.channel.input('今天来聊一个全新的话题 B');
    await until(() => seen.length === 3 && !r.active);
    const t2 = f.app.store.assistant(id).thread_id;
    assert.notEqual(t2, t1);
    assert.match(seen[2].text, /历史话题目录/);
    assert.match(seen[2].text, /五天前我们讨论 A 项目的架构设计/);
    assert.match(seen[2].text, /自动切换为轻量新会话/);
    const topics = getSessionTopics(f.app.store, id);
    assert.equal(topics.length, 1);
    assert.match(topics[0].topics, /A 项目的架构设计/);

    // 3. Manual /new archives T2 into topic index, and first turn of T3 receives topic index once
    await f.app.engine.resetSession(id);
    assert.equal(getSessionTopics(f.app.store, id).length, 2);

    r.channel.input('开启全新会话后的第一句');
    await until(() => seen.length === 4 && !r.active);
    assert.match(seen[3].text, /历史话题目录/);
    assert.match(seen[3].text, /全新的话题 B/);

    // Second turn on T3 does not repeat topic index
    r.channel.input('第二句');
    await until(() => seen.length === 5 && !r.active);
    assert.doesNotMatch(seen[4].text, /历史话题目录/);
  } finally {
    await f.close();
  }
});
