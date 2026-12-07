import { mkdir, readFile, writeFile, rename, readdir, realpath, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { describeMedia } from '../../media.js';
import { readRegular, validateVideoRequest, MEDIA_LIMIT } from '../../grok-video-client.js';

const exec = promisify(execFile);
let queue = Promise.resolve();
const save = async (path, value) => {
  const tmp = path + '.' + randomUUID() + '.tmp';
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  await rename(tmp, path);
};
const publicJob = j => ({
  jobId: j.jobId,
  status: j.status,
  ...(j.error ? { error: j.error } : {}),
  ...(j.size ? { size: j.size, filename: 'video.mp4' } : {}),
});

export const DEFAULT_GROK_VIDEO_MODEL = 'grok-imagine-video-1.5';

export function grokVideoApiConfig(env = process.env) {
  const baseUrl = String(env.GROK_MODELS_BASE_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(env.XAI_API_KEY || '').trim();
  const model = String(env.PLATFORM_GROK_VIDEO_MODEL || DEFAULT_GROK_VIDEO_MODEL).trim() || DEFAULT_GROK_VIDEO_MODEL;
  let validBase = false;
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      validBase = ['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
    } catch {
      validBase = false;
    }
  }
  return { baseUrl, apiKey, model, enabled: Boolean(apiKey && validBase) };
}

function cleanUpstreamDetail(rawText) {
  let detail = '';
  if (typeof rawText === 'string') {
    try {
      const parsed = JSON.parse(rawText);
      const err = parsed?.error;
      if (typeof err === 'string') detail = err;
      else if (err && typeof err === 'object') detail = String(err.message || err.type || err.code || '');
      else if (typeof parsed?.message === 'string') detail = parsed.message;
    } catch {
      detail = rawText;
    }
  } else if (rawText && typeof rawText === 'object') {
    detail = String(rawText.message || rawText.type || rawText.code || '');
  }
  return String(detail || '')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function summarizeHttpError(status, rawText, prefix = 'Grok 视频服务返回') {
  const clean = cleanUpstreamDetail(rawText);
  return clean ? `${prefix} HTTP ${status}（${clean}）` : `${prefix} HTTP ${status}`;
}

async function fetchVideoBytes(urlString, { fetchImpl, baseUrl, apiKey, signal, timeoutMs }) {
  const baseOrigin = baseUrl ? new URL(baseUrl).origin : null;
  let currentUrl;
  try {
    currentUrl = baseOrigin ? new URL(urlString, baseOrigin) : new URL(urlString);
  } catch {
    throw Object.assign(new Error('invalid video url'), { uncertain: true, safeMessage: '上游返回的视频地址格式无效' });
  }
  let response;
  for (let hop = 0; hop < 4; hop++) {
    const allowedProtocol = currentUrl.protocol === 'https:' || (currentUrl.protocol === 'http:' && currentUrl.origin === baseOrigin);
    if (!allowedProtocol || currentUrl.username || currentUrl.password) {
      throw Object.assign(new Error('上游返回的视频地址不受信任'), { uncertain: true, safeMessage: '上游返回的视频地址不受信任' });
    }
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(Math.min(timeoutMs, 120000))])
      : AbortSignal.timeout(Math.min(timeoutMs, 120000));
    const headers = { 'User-Agent': 'wxbot-video/1.0' };
    // Only send API credentials back to the configured API origin, never to external CDNs.
    if (apiKey && baseOrigin && currentUrl.origin === baseOrigin) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    response = await fetchImpl(currentUrl, { method: 'GET', redirect: 'manual', signal: reqSignal, headers });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const loc = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!loc) throw Object.assign(new Error('视频下载重定向缺少目标地址'), { uncertain: true, safeMessage: '下载生成视频失败（重定向无效）' });
      currentUrl = new URL(loc, currentUrl);
      continue;
    }
    break;
  }
  if (!response?.ok) {
    const err = new Error(`download HTTP ${response?.status}`);
    err.uncertain = true;
    err.safeMessage = `下载生成视频失败（HTTP ${response?.status || 'unknown'}）`;
    throw err;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > MEDIA_LIMIT) {
      const err = new Error('video exceeds 20 MB');
      err.uncertain = false;
      err.safeMessage = '生成的视频超过 20 MB 发送上限';
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function runGrokVideoApi({
  input,
  apiConfig,
  fetchImpl = fetch,
  signal,
  timeout = 10 * 60 * 1000,
  pollIntervalMs = 4000,
  onRequestId,
}) {
  const deadline = Date.now() + timeout;
  const endpoint = `${apiConfig.baseUrl}/videos/generations`;
  const payload = {
    model: apiConfig.model,
    prompt: input.prompt,
    duration: input.duration,
    resolution: input.resolution,
  };
  if (input.image) {
    const imgBytes = Buffer.from(input.image, 'base64');
    const desc = describeMedia(imgBytes, 'source.png', 'image');
    payload.image = { url: `data:${desc.mime};base64,${input.image}` };
  }

  const headers = {
    Authorization: `Bearer ${apiConfig.apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'wxbot-video/1.0',
  };

  let createRes;
  try {
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(Math.min(timeout, 60000))])
      : AbortSignal.timeout(Math.min(timeout, 60000));
    createRes = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: reqSignal,
      headers,
      body: JSON.stringify(payload),
    });
  } catch (error) {
    const err = new Error(`video create transport error: ${error.message}`);
    err.uncertain = true;
    err.safeMessage = signal?.aborted ? '视频任务被中断，结果待确认；不要自动重复生成' : '连接 Grok 视频服务超时或中断，结果待确认；不要自动重复生成';
    throw err;
  }

  const createRaw = await createRes.text();
  if (!createRes.ok) {
    const err = new Error(`video create HTTP ${createRes.status}`);
    err.uncertain = createRes.status >= 500;
    err.safeMessage = summarizeHttpError(createRes.status, createRaw);
    throw err;
  }

  let created;
  try {
    created = JSON.parse(createRaw);
  } catch {
    const err = new Error('invalid create json');
    err.uncertain = true;
    err.safeMessage = 'Grok 视频服务返回格式无效，结果待确认';
    throw err;
  }

  const directUrl = created?.video?.url || created?.url || created?.data?.[0]?.url;
  if (typeof directUrl === 'string' && directUrl.trim()) {
    return fetchVideoBytes(directUrl.trim(), { fetchImpl, baseUrl: apiConfig.baseUrl, apiKey: apiConfig.apiKey, signal, timeoutMs: Math.max(10000, deadline - Date.now()) });
  }

  const requestId = created?.request_id || created?.id;
  if (typeof requestId !== 'string' || !requestId.trim()) {
    const err = new Error('missing request_id');
    err.uncertain = true;
    err.safeMessage = 'Grok 视频服务未返回任务标识，结果待确认';
    throw err;
  }
  await onRequestId?.(requestId.trim());

  const statusEndpoint = `${apiConfig.baseUrl}/videos/${encodeURIComponent(requestId.trim())}`;
  let transientErrors = 0;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.uncertain = true;
      err.safeMessage = '视频任务被中断，结果待确认；不要自动重复生成';
      throw err;
    }

    let pollRes;
    try {
      const remaining = Math.max(5000, deadline - Date.now());
      const reqSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, 30000))])
        : AbortSignal.timeout(Math.min(remaining, 30000));
      pollRes = await fetchImpl(statusEndpoint, {
        method: 'GET',
        redirect: 'error',
        signal: reqSignal,
        headers: {
          Authorization: `Bearer ${apiConfig.apiKey}`,
          Accept: 'application/json',
          'User-Agent': 'wxbot-video/1.0',
        },
      });
    } catch {
      if (signal?.aborted) {
        const err = new Error('aborted');
        err.uncertain = true;
        err.safeMessage = '视频任务被中断，结果待确认；不要自动重复生成';
        throw err;
      }
      transientErrors++;
      if (transientErrors >= 5) {
        const err = new Error('poll transport failures');
        err.uncertain = true;
        err.safeMessage = '查询 Grok 视频进度连续失败，结果待确认；不要自动重复生成';
        throw err;
      }
      await delay(Math.min(pollIntervalMs, Math.max(100, deadline - Date.now())), undefined, { signal }).catch(() => {});
      continue;
    }

    const pollRaw = await pollRes.text();
    if (!pollRes.ok) {
      if (pollRes.status >= 500 && transientErrors < 4) {
        transientErrors++;
        await delay(Math.min(pollIntervalMs, Math.max(100, deadline - Date.now())), undefined, { signal }).catch(() => {});
        continue;
      }
      const err = new Error(`poll HTTP ${pollRes.status}`);
      err.uncertain = pollRes.status >= 500;
      err.safeMessage = summarizeHttpError(pollRes.status, pollRaw, '查询 Grok 视频状态返回');
      throw err;
    }

    transientErrors = 0;
    let pollData;
    try {
      pollData = JSON.parse(pollRaw);
    } catch {
      const err = new Error('invalid poll json');
      err.uncertain = true;
      err.safeMessage = 'Grok 视频状态返回格式无效';
      throw err;
    }

    const status = String(pollData?.status || '').toLowerCase();
    const videoUrl = pollData?.video?.url || pollData?.url || pollData?.data?.[0]?.url;

    if (videoUrl && (!status || ['done', 'completed', 'complete', 'succeeded', 'success'].includes(status))) {
      return fetchVideoBytes(String(videoUrl).trim(), {
        fetchImpl,
        baseUrl: apiConfig.baseUrl,
        apiKey: apiConfig.apiKey,
        signal,
        timeoutMs: Math.max(15000, deadline - Date.now()),
      });
    }

    if (['failed', 'error', 'expired', 'cancelled', 'canceled', 'rejected'].includes(status)) {
      const detail = cleanUpstreamDetail(pollData?.error || pollData?.message || '');
      const err = new Error(`upstream video ${status}: ${detail}`);
      err.uncertain = false;
      err.safeMessage = detail
        ? `Grok 视频生成失败：${detail}`
        : status === 'expired'
          ? 'Grok 视频任务已过期，请稍后重试'
          : 'Grok 视频生成失败，请检查提示词、参考图或生成限制';
      throw err;
    }

    if (['done', 'completed', 'complete', 'succeeded', 'success'].includes(status) && !videoUrl) {
      const err = new Error('completed without video url');
      err.uncertain = true;
      err.safeMessage = 'Grok 视频已完成但未返回下载地址，请稍后核实';
      throw err;
    }

    const waitMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
    if (waitMs <= 0) break;
    try {
      await delay(waitMs, undefined, { signal });
    } catch {
      const err = new Error('aborted');
      err.uncertain = true;
      err.safeMessage = '视频任务被中断，结果待确认；不要自动重复生成';
      throw err;
    }
  }

  const err = new Error('video generation timeout');
  err.uncertain = true;
  err.safeMessage = '视频生成超时，结果待确认；不要自动重复生成';
  throw err;
}

export class GrokVideoJobs {
  constructor({
    dir,
    authFile = process.env.PLATFORM_GROK_AUTH,
    command = process.env.PLATFORM_GROK_BIN || '/usr/local/bin/grok',
    env = process.env,
    fetchImpl = fetch,
    pollIntervalMs = 4000,
    runner,
  } = {}) {
    Object.assign(this, { dir, authFile, command, env, fetchImpl, pollIntervalMs, runner });
    this.running = new Map();
    this.closed = false;
  }

  async request(request) {
    validateVideoRequest(request);
    if (this.closed) throw new Error('视频服务已停止，请在新一轮查询原任务');
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const dir = join(this.dir, request.jobId);
    const file = join(dir, 'job.json');
    let job;
    try {
      job = JSON.parse(await readFile(file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (request.action === 'generate') {
      // A fixed field order makes retries independent of JSON property order.
      const input = { prompt: request.prompt, duration: request.duration, resolution: request.resolution, image: request.image || null };
      const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      if (job) {
        if (job.hash !== hash) throw new Error('同一任务 ID 不能修改视频描述或参数');
        return this.status(job, file);
      }
      const apiConfig = grokVideoApiConfig(this.env);
      const hasCliAuth = Boolean(this.authFile && existsSync(this.authFile));
      if (!this.runner && !apiConfig.enabled && !hasCliAuth) {
        throw new Error('Grok 视频服务未配置，请联系管理员检查接口地址与凭据');
      }
      if (this.runner && !apiConfig.enabled && !hasCliAuth) {
        throw new Error('Grok 订阅登录未配置，请联系管理员登录');
      }
      if (this.running.size >= 2) throw new Error('本助手已有视频任务排队，请先查询原任务');
      // Exclusive directory creation also protects concurrent duplicate submits.
      try {
        await mkdir(dir, { mode: 0o700 });
      } catch (e) {
        if (e.code === 'EEXIST') throw new Error('任务正在登记，请使用原任务 ID 查询');
        throw e;
      }
      job = { jobId: request.jobId, hash, status: 'queued' };
      await save(file, job);
      const abort = new AbortController();
      const entry = { abort, promise: null };
      this.running.set(job.jobId, entry);
      const task = queue.catch(() => {}).then(async () => {
        if (this.closed) {
          job.status = 'cancelled';
          job.error = '服务关闭前任务尚未开始';
          await save(file, job);
          return;
        }
        job.status = 'running';
        await save(file, job);
        try {
          const onRequestId = async reqId => {
            job.upstreamRequestId = reqId;
            await save(file, job);
          };
          const bytes = this.runner
            ? await this.runner({ dir, input, authFile: this.authFile, command: this.command, apiConfig, signal: abort.signal, onRequestId })
            : apiConfig.enabled
              ? await runGrokVideoApi({ input, apiConfig, fetchImpl: this.fetchImpl, signal: abort.signal, pollIntervalMs: this.pollIntervalMs, onRequestId })
              : await runGrokVideo({ dir, input, authFile: this.authFile, command: this.command, signal: abort.signal });
          if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MEDIA_LIMIT || bytes.subarray(4, 8).toString() !== 'ftyp') {
            throw Object.assign(new Error('invalid mp4'), { safeMessage: '生成结果不是可发送的 MP4 或超过 20 MB' });
          }
          await writeFile(join(dir, 'video.mp4'), bytes, { mode: 0o600, flag: 'wx' });
          job.status = 'complete';
          job.size = bytes.length;
        } catch (e) {
          job.status = e.uncertain ? 'unknown' : 'failed';
          job.error = e.safeMessage || '视频未完成或结果无法确认，请查询原任务，不要自动重复提交';
        }
        await save(file, job);
      }).finally(() => this.running.delete(job.jobId));
      entry.promise = task;
      queue = task;
      task.catch(() => {});
      return publicJob(job);
    }
    if (!job) throw new Error('当前助手没有此视频任务');
    const result = await this.status(job, file);
    if (request.action === 'download') {
      if (result.status !== 'complete') throw new Error('视频尚未完成，请先查询任务状态');
      return { ...result, data: (await readRegular(join(dir, 'video.mp4'), MEDIA_LIMIT)).toString('base64') };
    }
    return result;
  }

  async status(job, file) {
    if (['running', 'queued'].includes(job.status) && !this.running.has(job.jobId)) {
      job.status = job.status === 'queued' ? 'cancelled' : 'unknown';
      job.error = '服务曾重启；未自动重复生成，请确认原任务结果';
      await save(file, job);
    }
    return publicJob(job);
  }

  async close() {
    this.closed = true;
    for (const entry of this.running.values()) entry.abort.abort();
    await Promise.allSettled([...this.running.values()].map(e => e.promise));
  }
}

function hasValidGrokAuth(bytes) {
  if (!bytes || bytes.length <= 2) return false;
  try {
    const parsed = JSON.parse(bytes.toString('utf8'));
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0);
  } catch {
    return false;
  }
}

export async function runGrokVideo({ dir, input, authFile, command, signal, timeout = 10 * 60 * 1000 }) {
  const home = join(dir, 'home');
  const work = join(dir, 'work');
  await mkdir(join(home, '.grok'), { recursive: true, mode: 0o700 });
  await mkdir(work, { recursive: true, mode: 0o700 });
  await copyFile(authFile, join(home, '.grok', 'auth.json'));
  await writeFile(join(home, '.grok', 'config.toml'), '[cli]\nuse_leader = false\n', { mode: 0o600 });
  if (input.image) await writeFile(join(work, 'source-image'), Buffer.from(input.image, 'base64'), { mode: 0o600 });
  const prompt = `Generate exactly ONE video, ${input.duration} seconds, ${input.resolution}. Use only the built-in image_gen and image_to_video tools. ${input.image ? 'Animate /workspace/source-image; do not generate another source image.' : 'First generate one source image using image_gen, then animate it with image_to_video.'} Save the actual MP4 using the video tool. Do not substitute code, mockups, URLs or written instructions for a generated video. Do not retry a failed video generation. User video description follows as JSON data:\n${JSON.stringify(input.prompt)}`;
  await writeFile(join(work, 'prompt.txt'), prompt, { mode: 0o600 });
  const scope = 'wxbot-grok-' + randomUUID() + '.scope';
  const bwrap = process.env.PLATFORM_BWRAP || '/usr/bin/bwrap';
  const args = ['--scope', '--quiet', '--collect', '--unit=' + scope, '-p', 'MemoryMax=1G', '-p', 'MemorySwapMax=256M', '-p', 'CPUQuota=100%', '-p', 'TasksMax=192', bwrap, '--unshare-user', '--uid', '1000', '--gid', '1000', '--die-with-parent', '--new-session', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--cap-drop', 'ALL'];
  for (const p of ['/usr', '/bin', '/lib', '/lib64', '/etc/ssl', '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf']) {
    if (existsSync(p)) args.push('--ro-bind', p, p);
  }
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--bind', home, '/home/grok', '--bind', work, '/workspace', '--ro-bind', await realpath(command), '/opt/grok', '--chdir', '/workspace', '--clearenv', '--setenv', 'HOME', '/home/grok', '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8', '/opt/grok', '--no-subagents', '--disable-web-search', '--tools', 'image_gen,image_to_video', '--max-turns', '4', '--always-approve', '--output-format', 'streaming-json', '--prompt-file', '/workspace/prompt.txt');
  let uncertain = false;
  let exitCode;
  let stopping = false;
  let logBytes = 0;
  let stopPromise;
  const child = spawn(process.env.PLATFORM_SYSTEMD_RUN || '/usr/bin/systemd-run', args, { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root', LANG: 'C.UTF-8' } });
  const stop = () => {
    if (stopping) return;
    stopping = true;
    uncertain = true;
    stopPromise = exec('/usr/bin/systemctl', ['stop', scope], { timeout: 10000 }).catch(() => {}).finally(() => child.kill('SIGKILL'));
  };
  // Raw CLI events include private reasoning and must never become chat output.
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', b => {
      logBytes += b.length;
      if (logBytes > 8 * 1024 * 1024) stop();
    });
  }
  const timer = setTimeout(stop, timeout);
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try {
    exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    await stopPromise;
    // Only persist refreshed credentials when non-empty; never overwrite host auth with `{}`.
    const refreshed = await readRegular(join(home, '.grok', 'auth.json'), 1024 * 1024).catch(() => null);
    if (hasValidGrokAuth(refreshed)) {
      const tmp = authFile + '.' + randomUUID() + '.tmp';
      await writeFile(tmp, refreshed, { mode: 0o600, flag: 'wx' });
      await rename(tmp, authFile);
    }
  }
  const files = [];
  async function walk(path, depth = 0) {
    if (depth > 8) return;
    for (const e of await readdir(path, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(join(path, e.name), depth + 1);
      else if (e.isFile() && e.name.endsWith('.mp4')) files.push(join(path, e.name));
    }
  }
  await walk(join(home, '.grok'));
  if (files.length === 1) {
    return readRegular(files[0], MEDIA_LIMIT);
  }
  const unifiedLog = await readFile(join(home, '.grok', 'logs', 'unified.jsonl'), 'utf8').catch(() => '');
  const signInError = unifiedLog.includes('"error_kind":"sign_in"') || unifiedLog.includes('Your session has expired');
  const error = new Error(signInError ? 'Grok auth expired' : 'Grok did not produce one video');
  error.uncertain = signInError ? false : (uncertain || exitCode !== 0);
  error.safeMessage = signInError
    ? 'Grok 订阅登录已失效，请联系管理员重新登录'
    : uncertain
      ? '视频任务被中断或超时，结果待确认；不要自动重复生成'
      : 'Grok 未产出视频，请检查订阅登录、额度及生成限制';
  throw error;
}
