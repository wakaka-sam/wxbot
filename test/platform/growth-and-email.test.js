import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, register, create, until } from './helpers.js';

test('Guest 30-turn limit blocks 31st chat turn on web & WeChat, keeps commands working, and unlocks after binding', async () => {
  const f = await fixture({ publicUrl: 'https://wxbot.example.test' });
  try {
    const c = f.client();
    // Lazy guest: GET /api/auth before any interaction returns null and creates 0 guests
    const beforeAuth = await c.request('/api/auth');
    assert.equal(beforeAuth.status, 200);
    assert.equal(beforeAuth.data.user, null);
    assert.equal(beforeAuth.data.guestTurnLimit, 30);
    assert.equal(f.app.store.users().filter(u => u.role === 'guest').length, 0);

    // Explicit guest creation (on interaction)
    const gRes = await c.request('/api/guest', {});
    assert.equal(gRes.status, 200);
    const gid = (await c.request('/api/assistants')).data.assistants[0].id;
    const r = f.app.engine.runtimes.get(gid);
    await r.channel.pair({ id: 'limit-bot', userId: 'limit-owner' });

    // Seed 30 completed chat jobs for this guest
    for (let i = 1; i <= 30; i++) {
      const mid = randomUUID();
      f.app.store.db.prepare(
        "INSERT INTO jobs(id,assistant_id,message_id,prompt,kind,state,created_at,started_at,finished_at) VALUES(?,?,?,?,?,'done',?,?,?)"
      ).run(randomUUID(), gid, mid, `turn ${i}`, 'chat', new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    }
    const snap = f.app.engine.snapshot(gid);
    assert.deepEqual(snap.guestTurns, { used: 30, limit: 30, remaining: 0, exceeded: true });

    // 31st turn via web -> 403 GUEST_TURN_LIMIT
    const web31 = await c.request(`/api/assistants/${gid}/messages`, { text: '第31轮网页对话', requestId: randomUUID() });
    assert.equal(web31.status, 403);
    assert.equal(web31.data.code, 'GUEST_TURN_LIMIT');

    // 31st turn via WeChat -> does NOT run harness, sends binding prompt via WeChat
    const runsBefore = f.fake.runs.length;
    r.channel.input('第31轮微信对话', 'wx-31');
    await until(() => f.fake.sent.some(s => s.text.includes('30 轮对话上限')));
    assert.equal(f.fake.runs.length, runsBefore);
    assert.ok(f.fake.sent.some(s => s.text.includes('https://wxbot.example.test/register')));

    // /account command still works at 30/30 and displays turn count
    const acc = await c.request(`/api/assistants/${gid}/messages`, { text: '/account', requestId: randomUUID() });
    assert.equal(acc.status, 202);
    assert.match(acc.data.reply.text, /已用 30\/30 轮/);

    // Bind guest to formal account -> unlocks chat immediately!
    const bind = await c.request('/api/register', { username: 'unlockeduser', password: 'Unlocked-password-739', bindGuest: true });
    assert.equal(bind.status, 201);
    assert.equal(f.app.engine.snapshot(gid).guestTurns, null);
    const web32 = await c.request(`/api/assistants/${gid}/messages`, { text: '绑定后继续聊', requestId: randomUUID() });
    assert.equal(web32.status, 202);
    await until(() => f.fake.sent.some(s => s.text.includes('回答：绑定后继续聊')));
  } finally {
    await f.close();
  }
});

test('Web visits PV/UV tracking feeds admin dashboard traffic, funnel, and guestQuota', async () => {
  const f = await fixture();
  try {
    const anon1 = f.client(), anon2 = f.client();
    assert.equal((await anon1.request('/api/visit', { visitorId: 'visitor_desktop_01', path: '/', mobile: false })).status, 200);
    assert.equal((await anon1.request('/api/visit', { visitorId: 'visitor_desktop_01', path: '/login', mobile: false })).status, 200);
    assert.equal((await anon2.request('/api/visit', { visitorId: 'visitor_mobile_02', path: '/', mobile: true })).status, 200);

    const admin = f.client();
    assert.equal((await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);
    const dash = await admin.request('/api/admin/dashboard');
    assert.equal(dash.status, 200);
    assert.equal(dash.data.traffic.todayUv, 2);
    assert.equal(dash.data.traffic.todayPv, 3);
    assert.equal(dash.data.traffic.todayMobileUv, 1);
    assert.equal(dash.data.traffic.mobileSharePct, 50);
    assert.equal(dash.data.funnel.visitorsTotal, 2);
    assert.equal(dash.data.guestQuota.limit, 30);
    const todayBucket = dash.data.daily.find(d => d.day === dash.data.today);
    assert.equal(todayBucket.visitors, 2);
    assert.equal(todayBucket.pageViews, 3);
  } finally {
    await f.close();
  }
});

test('Account email binding verifies 6-digit code, enforces cooldown & uniqueness, and supports unbind', async () => {
  const sentEmails = [];
  const f = await fixture({ sendMail: async msg => { sentEmails.push(msg); }, emailRegisterRequired: false });
  try {
    // Guest cannot bind email
    const g = f.client();
    await g.request('/api/guest', {});
    assert.equal((await g.request('/api/account/email/send-code', { email: 'guest@example.com' })).status, 400);

    // Formal user Alice sends verification code
    const alice = await register(f, 'emailalice');
    await create(alice, 'Alice');
    const authInfo = await alice.request('/api/auth');
    assert.equal(authInfo.data.emailConfigured, true);

    const send1 = await alice.request('/api/account/email/send-code', { email: 'Alice@Example.com' });
    assert.equal(send1.status, 200);
    assert.equal(send1.data.email, 'alice@example.com');
    assert.equal(sentEmails.length, 1);
    assert.match(sentEmails[0].code, /^\d{6}$/);

    // Immediate resend hits 60s cooldown (429)
    const send2 = await alice.request('/api/account/email/send-code', { email: 'alice@example.com' });
    assert.equal(send2.status, 429);

    // Wrong code fails
    const badVerify = await alice.request('/api/account/email/verify', { email: 'alice@example.com', code: '000000' });
    assert.equal(badVerify.status, 400);

    // Correct code binds email!
    const okVerify = await alice.request('/api/account/email/verify', { email: 'alice@example.com', code: sentEmails[0].code });
    assert.equal(okVerify.status, 200);
    assert.equal(okVerify.data.user.email, 'alice@example.com');
    assert.ok(okVerify.data.user.email_verified_at);

    // Bob cannot bind Alice's already-bound email (409)
    const bob = await register(f, 'emailbob');
    const dup = await bob.request('/api/account/email/send-code', { email: 'ALICE@example.com' });
    assert.equal(dup.status, 409);

    // Admin dashboard counts bound emails
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });
    const dash = await admin.request('/api/admin/dashboard');
    assert.equal(dash.data.users.emailBound, 1);
    assert.equal(dash.data.funnel.emailBound, 1);

    // Unbind email works
    const unbind = await alice.request('/api/account/email/unbind', {});
    assert.equal(unbind.status, 200);
    assert.equal(unbind.data.user.email, null);
  } finally {
    await f.close();
  }
});

test('One-time WeChat bind_token upgrades guest across browsers, unlocks 30-turn limit, and cannot be reused', async () => {
  const f = await fixture({ publicUrl: 'https://wxbot.example.test' });
  try {
    // Guest created in Browser A and paired with WeChat
    const browserA = f.client();
    const gRes = await browserA.request('/api/guest', {});
    const guestUserId = gRes.data.user.id;
    const gid = (await browserA.request('/api/assistants')).data.assistants[0].id;
    const r = f.app.engine.runtimes.get(gid);
    await r.channel.pair({ id: 'ot-bot', userId: 'ot-owner' });
    f.app.store.addMessage(gid, { role: 'user', kind: 'chat', source: 'wechat', text: '旧手机微信消息' });
    f.app.store.thread(gid, 'thread-keep-1');

    // Seed 30 turns so WeChat 31st message returns one-time bind_token URL
    for (let i = 1; i <= 30; i++) {
      f.app.store.db.prepare(
        "INSERT INTO jobs(id,assistant_id,message_id,prompt,kind,state,created_at,started_at,finished_at) VALUES(?,?,?,?,?,'done',?,?,?)"
      ).run(randomUUID(), gid, randomUUID(), `t${i}`, 'chat', new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    }
    r.channel.input('第31条消息', 'ot-31');
    await until(() => f.fake.sent.some(m => m.text.includes('bind_token=')));
    const msg = f.fake.sent.find(m => m.text.includes('bind_token='));
    const match = msg.text.match(/https:\/\/wxbot\.example\.test\/register\?bind_token=([A-Za-z0-9_-]+)/);
    assert.ok(match, `expected bind_token URL in: ${msg.text}`);
    const token = match[1];

    // Completely fresh Browser B (zero cookies!) inspects token and binds!
    const browserB = f.client();
    const inspect1 = await browserB.request(`/api/guest/bind-token?token=${encodeURIComponent(token)}`);
    assert.equal(inspect1.status, 200);
    assert.equal(inspect1.data.valid, true);
    assert.ok(inspect1.data.messageCount >= 1);

    const reg = await browserB.request('/api/register', { username: 'crossbrowser', password: 'Cross-browser-739', bindToken: token });
    assert.equal(reg.status, 201);
    assert.equal(reg.data.user.id, guestUserId);
    assert.equal(reg.data.user.role, 'user');

    // Browser B immediately sees the same assistant, thread_id, messages, and WeChat connection!
    const assts = await browserB.request('/api/assistants');
    assert.equal(assts.data.assistants[0].id, gid);
    assert.equal(assts.data.assistants[0].thread_id, 'thread-keep-1');
    assert.equal(assts.data.assistants[0].guestTurns, null);
    const hist = await browserB.request(`/api/assistants/${gid}/messages`);
    assert.ok(hist.data.messages.some(m => m.text === '旧手机微信消息'));

    // Token cannot be inspected as valid or reused a second time!
    const inspect2 = await browserB.request(`/api/guest/bind-token?token=${encodeURIComponent(token)}`);
    assert.equal(inspect2.data.valid, false);
    const reuse = await f.client().request('/api/register', { username: 'hijacker', password: 'Hijack-password-739', bindToken: token });
    assert.equal(reuse.status, 400);

    // Old Browser A guest cookie was invalidated upon upgrade
    assert.equal((await browserA.request('/api/auth')).data.user, null);
  } finally {
    await f.close();
  }
});

test('Email + verification code + password registration, email login, guest binding, cooldown & whitelist', async () => {
  const sent = [];
  const f = await fixture({
    publicUrl: 'https://wxbot.example.test',
    sendMail: async msg => { sent.push(msg); },
  });
  try {
    const anon = f.client();
    const authMeta = await anon.request('/api/auth');
    assert.equal(authMeta.status, 200);
    assert.equal(authMeta.data.emailConfigured, true);
    assert.equal(authMeta.data.emailRegisterRequired, true);

    // Username-only registration is rejected when email verification is active
    const legacyTry = await anon.request('/api/register', { username: 'nopeuser', password: 'Strong-password-739' });
    assert.equal(legacyTry.status, 400);

    // Send code for Alice's email
    const sc1 = await anon.request('/api/register/send-code', { email: 'NewUser@Example.com' });
    assert.equal(sc1.status, 200);
    assert.equal(sc1.data.email, 'newuser@example.com');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].purpose, 'register');
    assert.match(sent[0].code, /^\d{6}$/);

    // Immediate resend hits 60s cooldown (429)
    const sc2 = await anon.request('/api/register/send-code', { email: 'newuser@example.com' });
    assert.equal(sc2.status, 429);

    // Wrong code fails (400)
    const badCode = await anon.request('/api/register', { email: 'newuser@example.com', code: '000000', password: 'Strong-password-739' });
    assert.equal(badCode.status, 400);

    // Valid email + code + password succeeds (201) and marks email verified
    const regOk = await anon.request('/api/register', { email: 'NewUser@Example.com', code: sent[0].code, password: 'Strong-password-739' });
    assert.equal(regOk.status, 201);
    assert.equal(regOk.data.user.username, 'newuser@example.com');
    assert.equal(regOk.data.user.email, 'newuser@example.com');
    assert.ok(regOk.data.user.email_verified_at);

    // Code cannot be replayed & duplicate email rejected (409 on send-code)
    const dupSend = await f.client().request('/api/register/send-code', { email: 'NEWUSER@example.com' });
    assert.equal(dupSend.status, 409);

    // Login works with email (case-insensitive) AND legacy admin username still works
    const loginEmail = f.client();
    const loginRes = await loginEmail.request('/api/login', { username: 'NEWUSER@example.com', password: 'Strong-password-739' });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.data.user.email, 'newuser@example.com');

    const adminClient = f.client();
    assert.equal((await adminClient.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' })).status, 200);

    // Guest binding with email + code + password preserves assistant & messages
    const guestClient = f.client();
    const gRes = await guestClient.request('/api/guest', {});
    const guestUid = gRes.data.user.id;
    const gid = (await guestClient.request('/api/assistants')).data.assistants[0].id;
    f.app.store.addMessage(gid, { role: 'user', text: '游客历史消息' });

    const gCodeRes = await guestClient.request('/api/register/send-code', { email: 'guestbind@example.com' });
    assert.equal(gCodeRes.status, 200);
    const gBind = await guestClient.request('/api/register', {
      email: 'guestbind@example.com',
      code: sent[1].code,
      password: 'Guest-bind-pass-739',
      bindGuest: true,
    });
    assert.equal(gBind.status, 201);
    assert.equal(gBind.data.user.id, guestUid);
    assert.equal(gBind.data.user.email, 'guestbind@example.com');
    assert.equal(gBind.data.user.role, 'user');
    assert.equal((await guestClient.request('/api/assistants')).data.assistants[0].id, gid);

    // Optional suffix whitelist check (sub2api-style)
    const prevWl = process.env.PLATFORM_REGISTRATION_EMAIL_SUFFIX_WHITELIST;
    try {
      process.env.PLATFORM_REGISTRATION_EMAIL_SUFFIX_WHITELIST = 'allowed.org,corp.cn';
      const blockedSuffix = await f.client().request('/api/register/send-code', { email: 'user@blocked.com' });
      assert.equal(blockedSuffix.status, 400);
      assert.match(blockedSuffix.data.error, /邮箱后缀/);
      const okSuffix = await f.client().request('/api/register/send-code', { email: 'user@corp.cn' });
      assert.equal(okSuffix.status, 200);
    } finally {
      if (prevWl === undefined) delete process.env.PLATFORM_REGISTRATION_EMAIL_SUFFIX_WHITELIST;
      else process.env.PLATFORM_REGISTRATION_EMAIL_SUFFIX_WHITELIST = prevWl;
    }

    // Legacy user without email gets reminded on /quota, /model, /status; disappears once email is bound!
    const admin = f.client();
    await admin.request('/api/login', { username: 'admin', password: 'Admin-test-password-731' });
    const adminAid = await create(admin, 'Admin助手');
    for (const cmd of ['/quota', '/model', '/status']) {
      const r = await admin.request(`/api/assistants/${adminAid}/messages`, { text: cmd, requestId: randomUUID() });
      assert.equal(r.status, 202);
      assert.match(r.data.reply.text, /当前账号尚未绑定邮箱/);
      assert.match(r.data.reply.text, /https:\/\/wxbot\.example\.test\/account/);
    }
    // Registered user with verified email does NOT get reminded
    const newUserAid = await create(loginEmail, 'Email助手');
    for (const cmd of ['/quota', '/model', '/status']) {
      const r = await loginEmail.request(`/api/assistants/${newUserAid}/messages`, { text: cmd, requestId: randomUUID() });
      assert.equal(r.status, 202);
      assert.doesNotMatch(r.data.reply.text, /当前账号尚未绑定邮箱/);
    }
  } finally {
    await f.close();
  }
});
