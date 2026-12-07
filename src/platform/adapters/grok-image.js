import { describeMedia, MAX_MEDIA_SIZE } from '../../media.js';

export const ALLOWED_ASPECT_RATIOS = new Set([
  'auto',
  '1:1', '3:4', '4:3', '2:3', '3:2', '9:16', '16:9',
  '1:2', '2:1', '19.5:9', '9:19.5', '20:9', '9:20',
]);
export const ALLOWED_RESOLUTIONS = new Set(['1k', '2k']);
export const ALLOWED_QUALITIES = new Set(['auto', 'low', 'medium']);
export const DEFAULT_GROK_IMAGE_MODEL = 'grok-imagine-image-2.0';
export const MAX_REF_IMAGES = 5;
export const MAX_TOTAL_REF_BYTES = 25 * 1024 * 1024;
export const MAX_PROMPT_CHARS = 8000;
export const IMAGE_RELAY_MAX_BYTES = Math.ceil((MAX_TOTAL_REF_BYTES / 3) * 4) + 131072;

const EXT_BY_MIME = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

export function grokImageConfig(env = process.env) {
  const baseUrl = String(env.GROK_MODELS_BASE_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(env.XAI_API_KEY || '').trim();
  const model = String(env.PLATFORM_GROK_IMAGE_MODEL || DEFAULT_GROK_IMAGE_MODEL).trim() || DEFAULT_GROK_IMAGE_MODEL;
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

export function grokImageEnabled(env = process.env) {
  return grokImageConfig(env).enabled;
}

export function validateImageRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('图像请求格式无效');
  }
  const allowedKeys = new Set(['action', 'prompt', 'images', 'aspectRatio', 'resolution', 'quality']);
  for (const key of Object.keys(request)) {
    if (!allowedKeys.has(key)) throw new Error(`不支持的图像参数：${key}`);
  }
  const { action } = request;
  if (!['edit', 'generate'].includes(action)) {
    throw new Error('图像操作仅支持 edit 或 generate');
  }
  const prompt = typeof request.prompt === 'string' ? request.prompt.trim() : '';
  if (!prompt || prompt.length > MAX_PROMPT_CHARS) {
    throw new Error(`图像描述须为 1–${MAX_PROMPT_CHARS} 个字符`);
  }
  const aspectRatio = request.aspectRatio == null || request.aspectRatio === '' ? 'auto' : String(request.aspectRatio).trim();
  if (!ALLOWED_ASPECT_RATIOS.has(aspectRatio)) {
    throw new Error(`不支持的宽高比：${aspectRatio}`);
  }
  const resolution = request.resolution == null || request.resolution === '' ? '1k' : String(request.resolution).trim().toLowerCase();
  if (!ALLOWED_RESOLUTIONS.has(resolution)) {
    throw new Error('分辨率仅支持 1k 或 2k');
  }
  const quality = request.quality == null || request.quality === '' ? undefined : String(request.quality).trim().toLowerCase();
  if (quality !== undefined && !ALLOWED_QUALITIES.has(quality)) {
    throw new Error('质量仅支持 auto、low 或 medium');
  }

  const refs = [];
  if (action === 'edit') {
    if (!Array.isArray(request.images) || request.images.length < 1 || request.images.length > MAX_REF_IMAGES) {
      throw new Error(`修图需要 1–${MAX_REF_IMAGES} 张参考图`);
    }
    let totalBytes = 0;
    for (const item of request.images) {
      if (!item || typeof item !== 'object' || typeof item.data !== 'string' || !item.data.length) {
        throw new Error('参考图数据无效');
      }
      if (item.data.length > Math.ceil((MAX_MEDIA_SIZE / 3) * 4) + 4) {
        throw new Error('单张参考图不能超过 20 MB');
      }
      const bytes = Buffer.from(item.data, 'base64');
      if (!bytes.length || bytes.length > MAX_MEDIA_SIZE || bytes.toString('base64') !== item.data) {
        throw new Error('参考图内容无效或超过 20 MB');
      }
      const desc = describeMedia(bytes, 'ref.png', 'image');
      totalBytes += bytes.length;
      if (totalBytes > MAX_TOTAL_REF_BYTES) {
        throw new Error('参考图总大小不能超过 25 MB');
      }
      refs.push({ mime: desc.mime, bytes });
    }
  } else if (request.images !== undefined && (!Array.isArray(request.images) || request.images.length > 0)) {
    throw new Error('文生图不能附带参考图，修图请使用 edit');
  }

  return { action, prompt, aspectRatio, resolution, quality, refs };
}

function summarizeUpstreamError(status, rawText) {
  let detail = '';
  try {
    const parsed = JSON.parse(rawText);
    const err = parsed?.error;
    if (typeof err === 'string') detail = err;
    else if (err && typeof err === 'object') detail = String(err.message || err.type || err.code || '');
    else if (typeof parsed?.message === 'string') detail = parsed.message;
  } catch {
    detail = '';
  }
  const clean = detail.replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, 180);
  return clean ? `图像服务返回 HTTP ${status}（${clean}）` : `图像服务返回 HTTP ${status}`;
}

async function fetchImageBytes(urlString, fetchImpl, timeoutMs) {
  const url = new URL(urlString);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('上游返回的图片地址不受信任');
  }
  const response = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(Math.min(timeoutMs, 45000)),
  });
  if (!response.ok) throw new Error(`下载生成图片失败（HTTP ${response.status}）`);
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > MAX_MEDIA_SIZE) throw new Error('生成图片超过 20 MB 限制');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function requestGrokImage(request, { env = process.env, fetchImpl = fetch, timeoutMs = 180000 } = {}) {
  const config = grokImageConfig(env);
  if (!config.enabled) throw new Error('图像服务未配置');
  const validated = validateImageRequest(request);
  const isEdit = validated.action === 'edit';
  const endpoint = `${config.baseUrl}/${isEdit ? 'images/edits' : 'images/generations'}`;

  const payload = {
    model: config.model,
    prompt: validated.prompt,
    n: 1,
    response_format: 'b64_json',
  };
  if (validated.aspectRatio && validated.aspectRatio !== 'auto') {
    payload.aspect_ratio = validated.aspectRatio;
  }
  if (validated.resolution) {
    payload.resolution = validated.resolution;
  }
  if (validated.quality) {
    payload.quality = validated.quality;
  }
  if (isEdit) {
    const dataUris = validated.refs.map(ref => `data:${ref.mime};base64,${ref.bytes.toString('base64')}`);
    if (dataUris.length === 1) {
      payload.image = { url: dataUris[0], type: 'image_url' };
    } else {
      payload.images = dataUris.map(url => ({ url, type: 'image_url' }));
    }
  }

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'wxbot-image/1.0',
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new Error('图像生成超时，请稍后重试');
    }
    throw new Error('图像服务连接失败，请稍后重试');
  }

  const rawText = await response.text();
  if (!response.ok) {
    throw new Error(summarizeUpstreamError(response.status, rawText));
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('图像服务返回格式无效');
  }

  const items = Array.isArray(parsed?.data) ? parsed.data : [];
  if (!items.length) throw new Error('图像服务未返回图片数据');

  const first = items[0];
  let bytes = null;
  if (typeof first?.b64_json === 'string' && first.b64_json.trim()) {
    bytes = Buffer.from(first.b64_json.trim(), 'base64');
  } else if (typeof first?.url === 'string' && first.url.trim()) {
    bytes = await fetchImageBytes(first.url.trim(), fetchImpl, timeoutMs);
  }
  if (!bytes || !bytes.length) throw new Error('未能解析生成的图片内容');

  const desc = describeMedia(bytes, 'result.png', 'image');
  return {
    status: 'ok',
    mime: desc.mime,
    ext: EXT_BY_MIME[desc.mime] || '.png',
    size: bytes.length,
    data: bytes.toString('base64'),
  };
}
