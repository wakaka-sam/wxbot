import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { parseRoute, buildRouteUrl, routeTitle } from '../../public/platform/router.js';
import { fixture } from './helpers.js';

test('parseRoute and buildRouteUrl round-trip all supported paths and query params', () => {
  const uid = randomUUID();
  const cases = [
    ['/', '', { view: 'workspace', dialog: null }, '/'],
    ['/dashboard', '', { view: 'dashboard', metric: 'messages', tokenWindow: 'today' }, '/dashboard'],
    ['/dashboard', '?metric=tokens&window=7d', { view: 'dashboard', metric: 'tokens', tokenWindow: '7d' }, '/dashboard?metric=tokens&window=7d'],
    ['/dashboard', '?window=total', { view: 'dashboard', metric: 'messages', tokenWindow: 'total' }, '/dashboard?window=total'],
    ['/admin/users', '', { view: 'admin', userId: null, dialog: null, q: '', filter: 'all', sort: 'recent' }, '/admin/users'],
    ['/admin/users/', '?q=alice&filter=connected&sort=name', { view: 'admin', userId: null, dialog: null, q: 'alice', filter: 'connected', sort: 'name' }, '/admin/users?q=alice&filter=connected&sort=name'],
    ['/admin/users', '?filter=active', { view: 'admin', userId: null, dialog: null, q: '', filter: 'active', sort: 'recent' }, '/admin/users?filter=active'],
    ['/admin/users', '?filter=inactive', { view: 'admin', userId: null, dialog: null, q: '', filter: 'inactive', sort: 'recent' }, '/admin/users?filter=inactive'],
    [`/admin/users/${uid}`, '', { view: 'admin', userId: uid, dialog: null }, `/admin/users/${uid}`],
    [`/admin/users/${uid}/files`, '?memory=1&path=notes&file=notes%2FMEMORY.md', { view: 'admin', userId: uid, dialog: 'files', memory: true, filePath: 'notes', file: 'notes/MEMORY.md' }, `/admin/users/${uid}/files?memory=1&path=notes&file=notes%2FMEMORY.md`],
    ['/schedules', '', { view: 'workspace', dialog: 'schedules' }, '/schedules'],
    ['/todos', '', { view: 'workspace', dialog: 'todos' }, '/todos'],
    ['/collections', '', { view: 'workspace', dialog: 'collections' }, '/collections'],
    ['/files', '?path=incoming&file=incoming%2Fa.pdf', { view: 'workspace', dialog: 'files', memory: false, filePath: 'incoming', file: 'incoming/a.pdf' }, '/files?path=incoming&file=incoming%2Fa.pdf'],
    ['/history', '?q=test', { view: 'workspace', dialog: 'history', q: 'test' }, '/history?q=test'],
    ['/notifications', '', { view: 'workspace', dialog: 'notifications' }, '/notifications'],
    ['/apikey', '', { view: 'workspace', dialog: 'apikey' }, '/apikey'],
    ['/pair', '', { view: 'workspace', dialog: 'pair' }, '/pair'],
    ['/password', '', { view: 'workspace', dialog: 'password' }, '/password'],
    ['/login', '', { view: 'auth', tab: 'login' }, '/login'],
    ['/register', '', { view: 'auth', tab: 'register' }, '/register'],
  ];
  for (const [pathname, search, expected, expectedUrl] of cases) {
    const parsed = parseRoute(pathname, search);
    assert.deepEqual(parsed, expected, `parseRoute(${pathname}${search})`);
    assert.equal(buildRouteUrl(parsed), expectedUrl, `buildRouteUrl(${pathname}${search})`);
    assert.ok(routeTitle(parsed, { username: 'alice' }).includes('ClawBot'));
  }
  assert.equal(parseRoute('/nonexistent').unknown, true);
  assert.equal(parseRoute('/admin/users/not-a-uuid!').unknown, true);
});

test('server serves index.html for SPA app routes and preserves 404 & cross-site API protection', async () => {
  const f = await fixture();
  try {
    const uid = randomUUID();
    for (const p of [
      '/', '/dashboard', '/dashboard/', '/admin/users', `/admin/users/${uid}`, `/admin/users/${uid}/files`,
      '/schedules', '/todos', '/collections', '/files', '/history', '/notifications', '/apikey', '/pair', '/password', '/login', '/register',
    ]) {
      const res = await fetch(`${f.base}${p}`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
      assert.equal(res.status, 200, `GET ${p}`);
      assert.match(res.headers.get('content-type') || '', /text\/html/);
      const body = await res.text();
      assert.match(body, /<script type="module" src="\/app\.js"><\/script>/);
    }
    const routerRes = await fetch(`${f.base}/router.js`);
    assert.equal(routerRes.status, 200);
    assert.match(routerRes.headers.get('content-type') || '', /text\/javascript/);

    for (const bad of ['/unknown', '/admin/users/not-a-uuid!', '/admin/users/' + uid + '/other', '/data/platform.sqlite']) {
      const res = await fetch(`${f.base}${bad}`);
      assert.equal(res.status, 404, `GET ${bad} should 404`);
    }
    const crossApi = await fetch(`${f.base}/api/auth`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(crossApi.status, 403);
  } finally {
    await f.close();
  }
});
