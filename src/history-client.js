// Standalone Node-only client: safe to copy into an assistant's isolated home.
import { writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { readRegular, UUID } from './grok-video-client.js';
import { historyHelp, validateHistoryRequest } from './history-protocol.js';

const REQUEST_LIMIT = 65536;
const RESPONSE_LIMIT = 512 * 1024;

async function readStdin(stream) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > REQUEST_LIMIT) throw new Error('请求内容超过 64 KB 上限');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

export async function historyRequest(root, turn, request, { timeout = 30000 } = {}) {
  if (!root || !UUID.test(turn || '')) throw new Error('需要本轮 wxbot-history --turn 标识');
  const validated = validateHistoryRequest(request);
  const dir = join(root, turn);
  const stem = randomUUID();
  const tmp = join(dir, stem + '.tmp');
  const req = join(dir, stem + '.req.json');
  const res = join(dir, stem + '.res.json');
  try {
    await writeFile(tmp, JSON.stringify({ turn, request: validated }), { mode: 0o600, flag: 'wx' });
    await rename(tmp, req);
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try {
        const response = JSON.parse((await readRegular(res, RESPONSE_LIMIT)).toString());
        if (response.error) throw new Error(response.error);
        return response;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      await delay(80);
    }
    throw new Error('历史检索响应超时，请稍后重试');
  } finally {
    await rm(tmp, { force: true });
    await rm(res, { force: true });
  }
}

export async function main(args, env = process.env, stdin = process.stdin) {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(historyHelp());
    return;
  }
  const rest = [...args];
  let action = null;
  if (['search', 'context', 'range', 'recent'].includes(rest[0])) {
    action = rest.shift();
  }
  const opts = {};
  const allowedFlags = new Set(['--turn', '--q', '--seq', '--from', '--to', '--before', '--limit']);
  while (rest.length) {
    const k = rest.shift();
    if (!allowedFlags.has(k) || !rest.length || opts[k] !== undefined) {
      throw new Error(`无效参数：${k}（使用 --help 查看用法）`);
    }
    opts[k] = rest.shift();
  }
  const turn = opts['--turn'];
  let body;
  if (action) {
    body = { action };
    if (opts['--q'] !== undefined) body.q = opts['--q'];
    if (opts['--seq'] !== undefined) body.seq = Number(opts['--seq']);
    if (opts['--from'] !== undefined) body.fromSeq = Number(opts['--from']);
    if (opts['--to'] !== undefined) body.toSeq = Number(opts['--to']);
    if (opts['--before'] !== undefined) body.before = Number(opts['--before']);
    if (opts['--limit'] !== undefined) body.limit = Number(opts['--limit']);
  } else {
    const raw = await readStdin(stdin);
    if (!raw) throw new Error('请指定子命令（search/context/range/recent）或通过 stdin 传入 JSON');
    try { body = JSON.parse(raw); } catch { throw new Error('stdin 须为合法 JSON'); }
  }
  const result = await historyRequest(env.WXBOT_HISTORY_RELAY, turn, body);
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
