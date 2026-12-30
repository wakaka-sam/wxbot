// Standalone Node-only client: safe to copy into an assistant's isolated home.
import { realpathSync } from 'node:fs';
import { writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { readRegular, UUID } from './grok-video-client.js';
import { commandHelp, validateCommandRequest } from './command-protocol.js';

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

export async function commandRequest(root, turn, request, { timeout = 30000 } = {}) {
  if (!root || !UUID.test(turn || '')) throw new Error('需要本轮 wxbot-cmd --turn 标识');
  const validated = validateCommandRequest(request);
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
    throw new Error('平台指令响应超时，请稍后重试');
  } finally {
    await rm(tmp, { force: true });
    await rm(res, { force: true });
  }
}

export async function main(args, env = process.env, stdin = process.stdin) {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(commandHelp());
    return;
  }
  let turn;
  let explicitArgs;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--turn') {
      if (turn !== undefined || i + 1 >= args.length) throw new Error('无效参数：--turn（使用 --help 查看用法）');
      turn = args[++i];
    } else if (token === '--args') {
      if (explicitArgs !== undefined || i + 1 >= args.length) throw new Error('无效参数：--args（使用 --help 查看用法）');
      explicitArgs = args[++i];
    } else if (token.startsWith('--')) {
      throw new Error(`无效参数：${token}（使用 --help 查看用法）`);
    } else {
      positional.push(token);
    }
  }
  let body;
  if (positional.length) {
    const command = positional[0];
    if (explicitArgs !== undefined && positional.length > 1) {
      throw new Error('请勿同时使用位置参数和 --args（使用 --help 查看用法）');
    }
    const cmdArgs = explicitArgs !== undefined ? explicitArgs : positional.slice(1).join(' ');
    body = { command, ...(cmdArgs ? { args: cmdArgs } : {}) };
  } else {
    if (explicitArgs !== undefined) throw new Error('缺少指令名（使用 --help 查看用法）');
    const raw = await readStdin(stdin);
    if (!raw) throw new Error('请指定指令名（如 apikey / usage / pay）或通过 stdin 传入 JSON');
    try { body = JSON.parse(raw); } catch { throw new Error('stdin 须为合法 JSON'); }
  }
  const result = await commandRequest(env.WXBOT_CMD_RELAY, turn, body);
  console.log(JSON.stringify(result));
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  main(process.argv.slice(2)).catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
