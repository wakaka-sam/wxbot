import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AgyHarness } from '../src/platform/adapters/agy.js';

if (process.env.PLATFORM_AGENT_TEST !== '1') throw new Error('Set PLATFORM_AGENT_TEST=1 to run the isolated real-model agy test');

const dir = await mkdtemp(join(tmpdir(), 'wxbot-agy-e2e-'));
let harness, threadId;
try {
  harness = new AgyHarness({
    dir,
    model: process.env.PLATFORM_AGY_MODEL || 'gemini-4-neon-high',
    idleTimeoutMs: 1500,
    goMemLimit: process.env.PLATFORM_AGY_GOMEMLIMIT || '192MiB',
    goGc: process.env.PLATFORM_AGY_GOGC || '50',
  });
  await harness.prepare({ onThread: id => { threadId = id; } });
  assert(threadId, 'expected agy sessionId');
  const scope = harness.scope;
  const limits = execFileSync('/usr/bin/systemctl', ['show', scope, '-p', 'MemoryMax', '-p', 'TasksMax'], { encoding: 'utf8' });
  assert.match(limits, /MemoryMax=805306368/);
  assert.match(limits, /TasksMax=192/);

  // Turn 1: run shell command, verify GOMEMLIMIT inside bwrap, write file, remember secret, receive image
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const events1 = [];
  const r1 = await harness.run({
    text: '请执行命令：echo "$GOMEMLIMIT" > /workspace/env.txt && echo 385 > /workspace/probe.txt，并记住口令 PINEAPPLE-909，确认收到了附带的图片后简短回复。',
    images: [{ id: randomUUID(), name: 'dot.png', mime: 'image/png', bytes: png }],
    onEvent: e => events1.push(e),
  });
  assert.equal((await readFile(join(dir, 'workspace', 'env.txt'), 'utf8')).trim(), process.env.PLATFORM_AGY_GOMEMLIMIT || '192MiB');
  assert.equal((await readFile(join(dir, 'workspace', 'probe.txt'), 'utf8')).trim(), '385');
  assert(r1.text.length > 0);
  assert(events1.some(e => e.type === 'message'));

  // Wait for idle auto-close (1.5s)
  await delay(2500);
  assert.equal(harness.client, null, 'expected idle timeout to auto-close agy client');
  assert.equal(harness.scope, null, 'expected idle timeout to stop systemd scope');

  // Turn 2: re-prepare should auto-resume same sessionId and remember PINEAPPLE-909
  await harness.prepare({ threadId, onThread: id => assert.equal(id, threadId) });
  const r2 = await harness.run({
    text: '刚才让你记住的口令是什么？只回答口令即可。',
    onEvent: () => {},
  });
  assert.match(r2.text, /PINEAPPLE-909/);

  console.log(JSON.stringify({
    ok: true,
    threadId,
    goMemLimit: (await readFile(join(dir, 'workspace', 'env.txt'), 'utf8')).trim(),
    idleAutoClosed: true,
    resumedReply: r2.text.slice(0, 80),
  }));
} finally {
  await harness?.close();
  await rm(dir, { recursive: true, force: true });
}
