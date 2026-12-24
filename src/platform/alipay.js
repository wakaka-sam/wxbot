import { createSign, createVerify } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const DEFAULT_ALIPAY_GATEWAY = 'https://openapi.alipay.com/gateway.do';
export const ALIPAY_PRODUCT_PRECREATE = 'FACE_TO_FACE_PAYMENT';
export const ALIPAY_PRODUCT_PAGE_PAY = 'FAST_INSTANT_TRADE_PAY';
export const ALIPAY_PRODUCT_WAP_PAY = 'QUICK_WAP_WAY';

const ALIPAY_TRADE_NOT_EXIST = 'ACQ.TRADE_NOT_EXIST';
const ALIPAY_TRADE_STATUS_ERROR = 'ACQ.TRADE_STATUS_ERROR';
const DEFAULT_TIMEOUT_MS = 15000;

function readKeyInput(inlineValue, filePath) {
  const inline = typeof inlineValue === 'string' ? inlineValue.trim() : '';
  if (inline) return inline;
  const path = typeof filePath === 'string' ? filePath.trim() : '';
  if (!path) return '';
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

function wrapPem(raw, label) {
  const clean = String(raw || '').replace(/\\n/g, '\n').trim();
  if (!clean) return '';
  if (clean.includes('-----BEGIN ')) return clean;
  const base64 = clean.replace(/\s+/g, '');
  const lines = base64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
}

export function normalizePrivateKey(raw) {
  return wrapPem(raw, 'PRIVATE KEY');
}

export function normalizePublicKey(raw) {
  return wrapPem(raw, 'PUBLIC KEY');
}

export function formatShanghaiTimestamp(date = new Date()) {
  const d = new Date(date.getTime() + 8 * 3600 * 1000);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export function formatFenToYuan(amountFen) {
  const n = Number(amountFen);
  if (!Number.isInteger(n) || n <= 0) throw new Error('支付金额（分）必须为正整数');
  return (n / 100).toFixed(2);
}

export function parseYuanToFen(value) {
  const s = String(value ?? '').trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const fen = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return Number.isSafeInteger(fen) ? fen : null;
}

export function buildSignContent(params, { excludeSignType = false } = {}) {
  const keys = Object.keys(params)
    .filter(k => {
      if (k === 'sign') return false;
      if (excludeSignType && k === 'sign_type') return false;
      const v = params[k];
      return v !== undefined && v !== null && String(v) !== '';
    })
    .sort();
  return keys.map(k => `${k}=${params[k]}`).join('&');
}

export function signRsa2(content, privateKeyPem) {
  const signer = createSign('RSA-SHA256');
  signer.update(content, 'utf8');
  return signer.sign(privateKeyPem, 'base64');
}

export function verifyRsa2(content, signature, publicKeyPem) {
  if (!signature || !publicKeyPem) return false;
  try {
    const verifier = createVerify('RSA-SHA256');
    verifier.update(content, 'utf8');
    return verifier.verify(publicKeyPem, signature, 'base64');
  } catch {
    return false;
  }
}

export function buildAlipayDeepLink(qrCode) {
  const url = String(qrCode || '').trim();
  if (!url) return null;
  return `alipays://platformapi/startapp?saId=10000007&qrcode=${encodeURIComponent(url)}`;
}

// Extract the exact raw JSON object text of "<responseKey>" for Alipay sync response RSA2 verification.
export function extractResponseNodeRaw(rawJson, responseKey) {
  const marker = `"${responseKey}"`;
  const idx = rawJson.indexOf(marker);
  if (idx < 0) return null;
  let pos = idx + marker.length;
  while (pos < rawJson.length && /[\s:]/.test(rawJson[pos])) pos += 1;
  if (rawJson[pos] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = pos; i < rawJson.length; i += 1) {
    const ch = rawJson[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return rawJson.slice(pos, i + 1);
    }
  }
  return null;
}

export function loadAlipayConfigFromEnv(env = process.env, { publicUrl } = {}) {
  const baseUrl = String(publicUrl || env.PLATFORM_PUBLIC_URL || '').replace(/\/+$/, '');
  const appId = String(env.PLATFORM_ALIPAY_APP_ID || '').trim();
  const privateKey = normalizePrivateKey(readKeyInput(env.PLATFORM_ALIPAY_PRIVATE_KEY, env.PLATFORM_ALIPAY_PRIVATE_KEY_FILE));
  const alipayPublicKey = normalizePublicKey(readKeyInput(env.PLATFORM_ALIPAY_PUBLIC_KEY, env.PLATFORM_ALIPAY_PUBLIC_KEY_FILE));
  const gateway = String(env.PLATFORM_ALIPAY_GATEWAY || DEFAULT_ALIPAY_GATEWAY).trim() || DEFAULT_ALIPAY_GATEWAY;
  const notifyUrl = String(env.PLATFORM_ALIPAY_NOTIFY_URL || (baseUrl ? `${baseUrl}/api/payments/alipay/notify` : '')).trim();
  const returnUrl = String(env.PLATFORM_ALIPAY_RETURN_URL || (baseUrl ? `${baseUrl}/billing` : '')).trim();
  const rawMode = String(env.PLATFORM_ALIPAY_PAYMENT_MODE || 'auto').trim().toLowerCase();
  const paymentMode = ['auto', 'qrcode', 'redirect'].includes(rawMode) ? rawMode : 'auto';
  const mobilePrecreateDeepLink = env.PLATFORM_ALIPAY_MOBILE_PRECREATE_DEEP_LINK != null
    ? !['0', 'false', 'off', 'no'].includes(String(env.PLATFORM_ALIPAY_MOBILE_PRECREATE_DEEP_LINK).trim().toLowerCase())
    : paymentMode === 'qrcode';
  return {
    appId,
    privateKey,
    alipayPublicKey,
    gateway,
    notifyUrl,
    returnUrl,
    paymentMode,
    mobilePrecreateDeepLink,
  };
}

export class AlipayClient {
  constructor(config = {}, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.appId = String(config.appId || '').trim();
    this.privateKey = normalizePrivateKey(config.privateKey || '');
    this.alipayPublicKey = normalizePublicKey(config.alipayPublicKey || config.publicKey || '');
    this.gateway = String(config.gateway || DEFAULT_ALIPAY_GATEWAY).trim() || DEFAULT_ALIPAY_GATEWAY;
    this.notifyUrl = String(config.notifyUrl || '').trim();
    this.returnUrl = String(config.returnUrl || '').trim();
    this.paymentMode = ['auto', 'qrcode', 'redirect'].includes(config.paymentMode) ? config.paymentMode : 'auto';
    this.mobilePrecreateDeepLink = Boolean(config.mobilePrecreateDeepLink);
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  get configured() {
    return Boolean(this.appId && this.privateKey && this.alipayPublicKey);
  }

  publicConfig() {
    return {
      configured: this.configured,
      appIdMasked: this.appId ? `${this.appId.slice(0, 4)}…${this.appId.slice(-4)}` : null,
      gateway: this.gateway,
      sandbox: this.gateway.includes('sandbox'),
      paymentMode: this.paymentMode,
      mobilePrecreateDeepLink: this.mobilePrecreateDeepLink,
      hasNotifyUrl: Boolean(this.notifyUrl),
    };
  }

  requireConfigured() {
    if (!this.configured) {
      throw new Error('支付宝参数尚未配置完整（需要 APP_ID、应用私钥和支付宝公钥）');
    }
  }

  buildSignedParams(method, bizContent, { notifyUrl, returnUrl, now = new Date() } = {}) {
    this.requireConfigured();
    const params = {
      app_id: this.appId,
      method,
      format: 'JSON',
      charset: 'utf-8',
      sign_type: 'RSA2',
      timestamp: formatShanghaiTimestamp(now),
      version: '1.0',
      biz_content: JSON.stringify(bizContent),
    };
    const resolvedNotify = notifyUrl ?? this.notifyUrl;
    const resolvedReturn = returnUrl ?? this.returnUrl;
    if (resolvedNotify) params.notify_url = resolvedNotify;
    if (resolvedReturn) params.return_url = resolvedReturn;
    params.sign = signRsa2(buildSignContent(params, { excludeSignType: false }), this.privateKey);
    return params;
  }

  buildRedirectUrl(method, bizContent, options = {}) {
    const params = this.buildSignedParams(method, bizContent, options);
    const qs = new URLSearchParams(params).toString();
    const sep = this.gateway.includes('?') ? '&' : '?';
    return `${this.gateway}${sep}${qs}`;
  }

  async execute(method, bizContent, options = {}) {
    const params = this.buildSignedParams(method, bizContent, options);
    const body = new URLSearchParams(params).toString();
    let res;
    let lastError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      timer.unref?.();
      try {
        res = await this.fetch(this.gateway, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
            Connection: 'close',
          },
          body,
          signal: controller.signal,
        });
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (error.name === 'AbortError' || attempt === 1) break;
      } finally {
        clearTimeout(timer);
      }
    }
    if (lastError) {
      const code = lastError.cause?.code ? ` (${lastError.cause.code})` : '';
      throw new Error(`支付宝网关请求失败：${lastError.name === 'AbortError' ? '请求超时' : lastError.message + code}`);
    }

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`支付宝网关返回 HTTP ${res.status}`);
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error('支付宝网关返回了非 JSON 响应');
    }

    const responseKey = `${method.replace(/\./g, '_')}_response`;
    const node = parsed?.[responseKey];
    if (!node || typeof node !== 'object') {
      throw new Error(`支付宝响应缺少 ${responseKey}`);
    }

    if (parsed.sign) {
      const rawNode = extractResponseNodeRaw(rawText, responseKey);
      if (!rawNode || !verifyRsa2(rawNode, parsed.sign, this.alipayPublicKey)) {
        throw new Error('支付宝响应签名校验失败，请检查支付宝公钥配置');
      }
    }

    return node;
  }

  async createPrecreateTrade({ orderId, amountFen, subject, notifyUrl, timeoutExpress = '30m' }) {
    const node = await this.execute('alipay.trade.precreate', {
      out_trade_no: orderId,
      total_amount: formatFenToYuan(amountFen),
      subject,
      product_code: ALIPAY_PRODUCT_PRECREATE,
      timeout_express: timeoutExpress,
    }, { notifyUrl, returnUrl: '' });

    if (node.code !== '10000' || !node.qr_code) {
      const detail = [node.sub_code, node.sub_msg || node.msg].filter(Boolean).join(': ');
      const err = new Error(`支付宝当面付下单失败（${detail || node.code || 'unknown'}）`);
      err.subCode = node.sub_code || null;
      throw err;
    }

    return {
      payMode: 'qrcode',
      qrCode: String(node.qr_code).trim(),
      payUrl: null,
      deepLink: buildAlipayDeepLink(node.qr_code),
    };
  }

  createPagePayTrade({ orderId, amountFen, subject, notifyUrl, returnUrl, timeoutExpress = '30m' }) {
    const payUrl = this.buildRedirectUrl('alipay.trade.page.pay', {
      out_trade_no: orderId,
      total_amount: formatFenToYuan(amountFen),
      subject,
      product_code: ALIPAY_PRODUCT_PAGE_PAY,
      timeout_express: timeoutExpress,
    }, { notifyUrl, returnUrl });
    // Never expose page.pay checkout URL as qrCode.
    return { payMode: 'redirect', qrCode: null, payUrl, deepLink: null };
  }

  createWapTrade({ orderId, amountFen, subject, notifyUrl, returnUrl, timeoutExpress = '30m' }) {
    const payUrl = this.buildRedirectUrl('alipay.trade.wap.pay', {
      out_trade_no: orderId,
      total_amount: formatFenToYuan(amountFen),
      subject,
      product_code: ALIPAY_PRODUCT_WAP_PAY,
      timeout_express: timeoutExpress,
    }, { notifyUrl, returnUrl });
    return { payMode: 'redirect', qrCode: null, payUrl, deepLink: null };
  }

  // Mirrors sub2api routing:
  // - Mobile: if qrcode mode or mobilePrecreateDeepLink -> precreate (QR + alipays:// deep link), else wap.pay
  // - Desktop: if redirect mode -> page.pay; else try precreate (QR) and fall back to page.pay in auto mode
  async createPayment(req) {
    this.requireConfigured();
    const mode = req.paymentMode || this.paymentMode;
    const isMobile = Boolean(req.isMobile);
    if (isMobile) {
      if (mode === 'qrcode' || this.mobilePrecreateDeepLink) {
        return this.createPrecreateTrade(req);
      }
      return this.createWapTrade(req);
    }
    if (mode === 'redirect') {
      return this.createPagePayTrade(req);
    }
    try {
      return await this.createPrecreateTrade(req);
    } catch (precreateErr) {
      if (mode === 'qrcode') throw precreateErr;
      try {
        return this.createPagePayTrade(req);
      } catch {
        throw precreateErr;
      }
    }
  }

  async queryOrder(orderId) {
    this.requireConfigured();
    const node = await this.execute('alipay.trade.query', { out_trade_no: orderId }, { notifyUrl: '', returnUrl: '' });
    if (node.code !== '10000') {
      if (node.sub_code === ALIPAY_TRADE_NOT_EXIST) {
        return { orderId, status: 'PENDING', tradeStatus: 'WAIT_BUYER_PAY', tradeNo: null, amountFen: null, paidAt: null };
      }
      const detail = [node.sub_code, node.sub_msg || node.msg].filter(Boolean).join(': ');
      throw new Error(`支付宝查单失败（${detail || node.code || 'unknown'}）`);
    }
    const tradeStatus = String(node.trade_status || '');
    let status = 'PENDING';
    if (tradeStatus === 'TRADE_SUCCESS' || tradeStatus === 'TRADE_FINISHED') status = 'PAID';
    else if (tradeStatus === 'TRADE_CLOSED') status = 'CLOSED';
    const amountFen = parseYuanToFen(node.total_amount ?? node.receipt_amount ?? node.buyer_pay_amount);
    return {
      orderId: String(node.out_trade_no || orderId),
      status,
      tradeStatus,
      tradeNo: node.trade_no ? String(node.trade_no) : null,
      amountFen,
      paidAt: node.send_pay_date ? String(node.send_pay_date) : null,
    };
  }

  async closeOrder(orderId) {
    this.requireConfigured();
    const node = await this.execute('alipay.trade.close', { out_trade_no: orderId }, { notifyUrl: '', returnUrl: '' });
    if (node.code !== '10000') {
      if (node.sub_code === ALIPAY_TRADE_NOT_EXIST || node.sub_code === ALIPAY_TRADE_STATUS_ERROR) {
        return { closed: true, alreadyClosed: true };
      }
      const detail = [node.sub_code, node.sub_msg || node.msg].filter(Boolean).join(': ');
      throw new Error(`支付宝关单失败（${detail || node.code || 'unknown'}）`);
    }
    return { closed: true, alreadyClosed: false };
  }

  verifyNotification(rawBody) {
    this.requireConfigured();
    const params = {};
    const search = new URLSearchParams(String(rawBody || ''));
    for (const [key, value] of search.entries()) {
      params[key] = value;
    }
    const sign = params.sign;
    const signType = String(params.sign_type || 'RSA2').toUpperCase();
    if (!sign || signType !== 'RSA2') {
      throw new Error('支付宝回调缺少有效的 RSA2 签名');
    }
    const content = buildSignContent(params, { excludeSignType: true });
    if (!verifyRsa2(content, sign, this.alipayPublicKey)) {
      throw new Error('支付宝回调签名校验失败');
    }
    if (params.app_id && params.app_id !== this.appId) {
      throw new Error('支付宝回调 app_id 不匹配');
    }
    const orderId = String(params.out_trade_no || '').trim();
    if (!orderId) throw new Error('支付宝回调缺少 out_trade_no');
    const tradeStatus = String(params.trade_status || '').trim();
    let status = 'PENDING';
    if (tradeStatus === 'TRADE_SUCCESS' || tradeStatus === 'TRADE_FINISHED') status = 'PAID';
    else if (tradeStatus === 'TRADE_CLOSED') status = 'CLOSED';
    const amountFen = parseYuanToFen(params.total_amount ?? params.receipt_amount ?? params.buyer_pay_amount);
    return {
      orderId,
      tradeNo: params.trade_no ? String(params.trade_no).trim() : null,
      tradeStatus,
      status,
      amountFen,
      appId: params.app_id || null,
      paidAt: params.gmt_payment ? String(params.gmt_payment).trim() : null,
    };
  }
}
