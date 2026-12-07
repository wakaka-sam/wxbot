#!/usr/bin/env node
import { writeFile, rename, rm, mkdir, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readRegular, UUID, MEDIA_LIMIT } from './grok-video-client.js';

const RESPONSE_LIMIT = Math.ceil((MEDIA_LIMIT / 3) * 4) + 65536;
const HELP = `wxbot-image edit --turn UUID (--prompt 文本 | --prompt-file FILE) --image FILE [--image FILE ...] [--aspect-ratio auto|1:1|3:2|2:3|4:3|3:4|16:9|9:16] [--resolution 1k|2k] [--quality auto|low|medium] --output FILE
wxbot-image generate --turn UUID (--prompt 文本 | --prompt-file FILE) [--aspect-ratio auto|1:1|3:2|2:3|4:3|3:4|16:9|9:16] [--resolution 1k|2k] [--quality auto|low|medium] --output FILE
`;

export async function runImageCli(argv = process.argv.slice(2), { env = process.env, timeoutMs = 200000 } = {}) {
  const args = [...argv];
  const action = args.shift();
  if (!action || action === '--help' || action === '-h') {
    return { help: true, text: HELP };
  }
  if (!['edit', 'generate'].includes(action)) {
    throw new Error('仅支持 wxbot-image edit 或 generate；使用 --help 查看用法');
  }

  const opts = {};
  const imagePaths = [];
  const allowedSingle = new Set(['--turn', '--prompt', '--prompt-file', '--aspect-ratio', '--resolution', '--quality', '--output', '--relay-dir']);
  while (args.length) {
    const flag = args.shift();
    if (flag === '--help' || flag === '-h') return { help: true, text: HELP };
    if (flag === '--image') {
      if (!args.length) throw new Error('--image 需要文件路径');
      imagePaths.push(args.shift());
      continue;
    }
    if (!allowedSingle.has(flag) || !args.length || opts[flag] !== undefined) {
      throw new Error(`参数无效或重复：${flag}`);
    }
    opts[flag] = args.shift();
  }

  const turn = opts['--turn'];
  const relayRoot = opts['--relay-dir'] || env.WXBOT_IMAGE_RELAY;
  if (!relayRoot || !UUID.test(turn || '')) {
    throw new Error('需要本轮 wxbot-image --turn UUID 标识');
  }
  if (opts['--prompt'] && opts['--prompt-file']) {
    throw new Error('--prompt 与 --prompt-file 不能同时使用');
  }
  let prompt = opts['--prompt'];
  if (opts['--prompt-file']) {
    prompt = (await readRegular(opts['--prompt-file'], 32768)).toString('utf8');
  }
  prompt = typeof prompt === 'string' ? prompt.trim() : '';
  if (!prompt) throw new Error('必须提供 --prompt 或 --prompt-file');

  const output = opts['--output'];
  if (!output) throw new Error('必须指定 --output 输出文件路径');
  try {
    const existing = await lstat(output);
    if (existing.isSymbolicLink() || existing.isDirectory()) {
      throw new Error('输出路径不能为符号链接或目录');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const request = { action, prompt };
  if (opts['--aspect-ratio']) request.aspectRatio = opts['--aspect-ratio'];
  if (opts['--resolution']) request.resolution = opts['--resolution'];
  if (opts['--quality']) request.quality = opts['--quality'];

  if (action === 'edit') {
    if (!imagePaths.length || imagePaths.length > 5) {
      throw new Error('修图需要提供 1–5 个 --image 文件');
    }
    request.images = [];
    for (const imgPath of imagePaths) {
      const buf = await readRegular(imgPath, MEDIA_LIMIT);
      request.images.push({ data: buf.toString('base64') });
    }
  } else if (imagePaths.length) {
    throw new Error('文生图（generate）不支持 --image，修图请使用 edit');
  }

  const dir = join(relayRoot, turn);
  const id = randomUUID();
  const tmp = join(dir, `${id}.tmp`);
  const reqFile = join(dir, `${id}.req.json`);
  const resFile = join(dir, `${id}.res.json`);
  try {
    await writeFile(tmp, JSON.stringify({ turn, request }), { mode: 0o600, flag: 'wx' });
    await rename(tmp, reqFile);
    const deadline = Date.now() + timeoutMs;
    let result = null;
    while (Date.now() < deadline) {
      try {
        result = JSON.parse((await readRegular(resFile, RESPONSE_LIMIT)).toString('utf8'));
        break;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await delay(100);
    }
    if (!result) throw new Error('图像生成等待超时，请稍后重试');
    if (result.error) throw new Error(result.error);
    if (typeof result.data !== 'string' || !result.data.length) {
      throw new Error('图像服务未返回有效图片数据');
    }
    const bytes = Buffer.from(result.data, 'base64');
    await mkdir(dirname(output), { recursive: true, mode: 0o700 });
    const outTmp = `${output}.${randomUUID()}.tmp`;
    try {
      await writeFile(outTmp, bytes, { mode: 0o600, flag: 'wx' });
      await rename(outTmp, output);
    } catch (error) {
      await rm(outTmp, { force: true }).catch(() => {});
      throw error;
    }
    return { status: 'ok', output, mime: result.mime, size: bytes.length };
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
    await rm(resFile, { force: true }).catch(() => {});
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runImageCli()
    .then(res => {
      if (res.help) process.stdout.write(res.text);
      else process.stdout.write(JSON.stringify(res) + '\n');
    })
    .catch(error => {
      process.stderr.write(JSON.stringify({ status: 'failed', error: error.message }) + '\n');
      process.exitCode = 1;
    });
}
