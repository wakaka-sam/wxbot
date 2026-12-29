import net from 'node:net';
import tls from 'node:tls';

function readResponse(socket, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('SMTP 服务器响应超时'));
    }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    }
    function onError(err) {
      cleanup();
      reject(err);
    }
    function onClose() {
      cleanup();
      reject(new Error('SMTP 连接提前断开'));
    }
    function onData(chunk) {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      // Keep incomplete tail
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (/^\d{3} /.test(line)) {
          const code = Number(line.slice(0, 3));
          cleanup();
          resolve({ code, line });
          return;
        }
      }
    }
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

async function sendCmd(socket, cmd, expectedCodes) {
  if (cmd !== null) socket.write(cmd + '\r\n');
  const res = await readResponse(socket);
  if (expectedCodes && !expectedCodes.includes(res.code)) {
    throw new Error(`SMTP 错误 (${res.code}): ${res.line}`);
  }
  return res;
}

function encodeHeader(text) {
  return `=?UTF-8?B?${Buffer.from(String(text), 'utf8').toString('base64')}?=`;
}

function formatFrom(from, fromName) {
  if (!fromName) return `<${from}>`;
  return `${encodeHeader(fromName)} <${from}>`;
}

function sanitizeAddress(addr) {
  return String(addr || '').replace(/[\r\n<>]/g, '').trim();
}

export function loadSmtpConfig(env = process.env) {
  const host = (env.PLATFORM_SMTP_HOST || '').trim();
  const port = Number(env.PLATFORM_SMTP_PORT || 465);
  const useTls = env.PLATFORM_SMTP_TLS !== '0' && env.PLATFORM_SMTP_TLS !== 'false';
  const user = (env.PLATFORM_SMTP_USER || '').trim();
  const pass = env.PLATFORM_SMTP_PASS || '';
  const from = (env.PLATFORM_SMTP_FROM || user).trim();
  const fromName = (env.PLATFORM_SMTP_FROM_NAME || 'ClawBot').trim();
  return {
    configured: Boolean(host && port && user && pass && from),
    host,
    port,
    useTls,
    user,
    pass,
    from,
    fromName,
  };
}

async function openSmtpConnection(cfg) {
  let socket = await new Promise((resolve, reject) => {
    const s = cfg.useTls
      ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host })
      : net.connect({ host: cfg.host, port: cfg.port });
    const timer = setTimeout(() => { s.destroy(); reject(new Error('连接 SMTP 服务器超时')); }, 15000);
    s.once(cfg.useTls ? 'secureConnect' : 'connect', () => { clearTimeout(timer); resolve(s); });
    s.once('error', err => { clearTimeout(timer); reject(err); });
  });
  await sendCmd(socket, null, [220]);
  await sendCmd(socket, 'EHLO wxbot.local', [250]);
  if (!cfg.useTls && cfg.port === 587) {
    await sendCmd(socket, 'STARTTLS', [220]);
    socket = await new Promise((resolve, reject) => {
      const upgraded = tls.connect({ socket, servername: cfg.host });
      upgraded.once('secureConnect', () => resolve(upgraded));
      upgraded.once('error', reject);
    });
    await sendCmd(socket, 'EHLO wxbot.local', [250]);
  }
  await sendCmd(socket, 'AUTH LOGIN', [334]);
  await sendCmd(socket, Buffer.from(cfg.user, 'utf8').toString('base64'), [334]);
  await sendCmd(socket, Buffer.from(cfg.pass, 'utf8').toString('base64'), [235]);
  return socket;
}

export async function smtpSend(cfg, { to, subject, text, html }) {
  if (!cfg.configured) throw new Error('邮箱服务尚未配置');
  const toAddr = sanitizeAddress(to);
  const fromAddr = sanitizeAddress(cfg.from);
  const socket = await openSmtpConnection(cfg);
  try {
    await sendCmd(socket, `MAIL FROM:<${fromAddr}>`, [250]);
    await sendCmd(socket, `RCPT TO:<${toAddr}>`, [250, 251]);
    await sendCmd(socket, 'DATA', [354]);

    const boundary = `----=_ClawBot_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const dateStr = new Date().toUTCString();
    const parts = [
      `From: ${formatFrom(fromAddr, cfg.fromName)}`,
      `To: <${toAddr}>`,
      `Subject: ${encodeHeader(subject)}`,
      `Date: ${dateStr}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(text, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd(),
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(html || text, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd(),
      '',
      `--${boundary}--`,
      '',
      '.',
    ];
    await sendCmd(socket, parts.join('\r\n'), [250]);
    await sendCmd(socket, 'QUIT', [221]).catch(() => {});
  } finally {
    socket.destroy();
  }
}

export async function smtpVerify(cfg) {
  if (!cfg.configured) throw new Error('邮箱服务尚未配置');
  const socket = await openSmtpConnection(cfg);
  try {
    await sendCmd(socket, 'QUIT', [221]).catch(() => {});
    return true;
  } finally {
    socket.destroy();
  }
}

export function createMailer({ env = process.env, sendMail } = {}) {
  const cfg = loadSmtpConfig(env);
  const configured = Boolean(sendMail || cfg.configured);

  async function sendVerificationEmail({ to, code, username }) {
    const subject = `【ClawBot】邮箱绑定验证码：${code}`;
    const text = [
      `你好 ${username || '用户'}：`,
      '',
      `你正在为 ClawBot 账号绑定邮箱，验证码为：${code}`,
      '验证码 10 分钟内有效，请勿泄露给他人。如非本人操作，请忽略此邮件。',
    ].join('\n');
    const html = `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif;color:#242724;background:#f7f7f3;padding:24px;">
      <div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e4e1da;border-radius:14px;padding:28px;">
        <h2 style="margin:0 0 12px;color:#176848;font-size:20px;">ClawBot 邮箱验证</h2>
        <p style="margin:0 0 16px;font-size:14px;line-height:1.7;">你好 <strong>${String(username || '用户').replace(/[<>&"]/g, '')}</strong>，你正在为账号绑定邮箱，验证码如下：</p>
        <div style="font-size:30px;font-weight:700;letter-spacing:8px;color:#176848;background:#eff5eb;border:1px solid #d7e5cf;border-radius:10px;padding:16px;text-align:center;margin:16px 0;">${code}</div>
        <p style="margin:16px 0 0;font-size:12px;color:#77766f;line-height:1.7;">验证码 <strong>10 分钟</strong> 内有效，请勿转发给他人。如果这不是你本人的操作，可以直接忽略此邮件。</p>
      </div>
    </body></html>`;
    if (sendMail) {
      await sendMail({ to, subject, text, html, code, username });
      return;
    }
    await smtpSend(cfg, { to, subject, text, html });
  }

  async function sendRegistrationEmail({ to, code }) {
    const subject = `【ClawBot】注册验证码：${code}`;
    const text = [
      '你好：',
      '',
      `你正在注册或绑定 ClawBot 账号，邮箱验证码为：${code}`,
      '验证码 10 分钟内有效，请勿泄露给他人。如非本人操作，请忽略此邮件。',
    ].join('\n');
    const html = `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif;color:#242724;background:#f7f7f3;padding:24px;">
      <div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e4e1da;border-radius:14px;padding:28px;">
        <h2 style="margin:0 0 12px;color:#176848;font-size:20px;">ClawBot 注册验证</h2>
        <p style="margin:0 0 16px;font-size:14px;line-height:1.7;">你正在使用此邮箱注册或绑定 ClawBot 账号，验证码如下：</p>
        <div style="font-size:30px;font-weight:700;letter-spacing:8px;color:#176848;background:#eff5eb;border:1px solid #d7e5cf;border-radius:10px;padding:16px;text-align:center;margin:16px 0;">${code}</div>
        <p style="margin:16px 0 0;font-size:12px;color:#77766f;line-height:1.7;">验证码 <strong>10 分钟</strong> 内有效，请勿转发给他人。如果这不是你本人的操作，可以直接忽略此邮件。</p>
      </div>
    </body></html>`;
    if (sendMail) {
      await sendMail({ to, subject, text, html, code, purpose: 'register' });
      return;
    }
    await smtpSend(cfg, { to, subject, text, html });
  }

  async function sendBrandedEmail({ to, subject, heading, bodyText, bodyHtml, ctaText = '', ctaUrl = '', footer = '' }) {
    const safeHeading = String(heading || subject || 'ClawBot 通知').replace(/[<>&"]/g, '');
    const safeFooter = String(footer || '').replace(/[<>&"]/g, '');
    const ctaBlock = ctaUrl
      ? `<p style="margin:20px 0 0;"><a href="${String(ctaUrl).replace(/"/g, '&quot;')}" style="display:inline-block;padding:10px 20px;background:#176848;color:#fff;text-decoration:none;border-radius:8px;font-size:14px;font-weight:600;">${String(ctaText || '立即查看').replace(/[<>&"]/g, '')}</a></p>`
      : '';
    const html = `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif;color:#242724;background:#f7f7f3;padding:24px;">
      <div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e4e1da;border-radius:14px;padding:28px;">
        <h2 style="margin:0 0 14px;color:#176848;font-size:20px;">${safeHeading}</h2>
        ${bodyHtml || `<p style="margin:0;font-size:14px;line-height:1.7;white-space:pre-wrap;">${String(bodyText || '').replace(/[<>&"]/g, '')}</p>`}
        ${ctaBlock}
        ${safeFooter ? `<p style="margin:20px 0 0;font-size:12px;color:#77766f;line-height:1.6;border-top:1px solid #ece9e2;padding-top:12px;">${safeFooter}</p>` : ''}
      </div>
    </body></html>`;
    if (sendMail) {
      await sendMail({ to, subject, text: bodyText, html, purpose: 'branded' });
      return;
    }
    await smtpSend(cfg, { to, subject, text: bodyText, html });
  }

  return {
    configured,
    sendVerificationEmail,
    sendRegistrationEmail,
    sendBrandedEmail,
    verify: () => (sendMail ? Promise.resolve(true) : smtpVerify(cfg)),
  };
}
