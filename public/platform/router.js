const UUID_RE = /^[a-f0-9-]+$/i;
const WORKSPACE_DIALOGS = new Set(['schedules', 'todos', 'collections', 'files', 'history', 'notifications', 'webhooks', 'billing', 'apikey', 'pair', 'password', 'account']);
const DASH_METRICS = new Set(['cost', 'messages', 'dau', 'uv', 'tokens']);
const DASH_WINDOWS = new Set(['total', '7d', 'today']);
const ADMIN_FILTERS = new Set(['all', 'active', 'inactive', 'connected', 'disconnected', 'offline']);
const ADMIN_SORTS = new Set(['recent', 'created', 'name', 'credits']);

const DIALOG_TITLES = {
  schedules: '自动任务',
  todos: '我的待办',
  collections: '收藏箱',
  files: '文件与记忆',
  history: '搜索历史',
  notifications: '通知偏好',
  webhooks: '开放 Webhook',
  billing: '月卡与续费',
  apikey: 'API Key',
  pair: '连接微信',
  password: '账号设置',
  account: '账号设置',
};

export function normalizePathname(pathname = '/') {
  const raw = String(pathname || '/');
  return raw.length > 1 ? raw.replace(/\/+$/, '') || '/' : '/';
}

export function parseRoute(pathname = '/', search = '') {
  const clean = normalizePathname(pathname);
  const params = new URLSearchParams(search || '');

  if (clean === '/') return { view: 'workspace', dialog: null };
  if (clean === '/login' || clean === '/register') {
    const tab = clean.slice(1);
    const bindToken = tab === 'register' ? (params.get('bind_token') || '') : '';
    return bindToken ? { view: 'auth', tab, bindToken } : { view: 'auth', tab };
  }
  if (clean === '/dashboard') {
    const metric = DASH_METRICS.has(params.get('metric')) ? params.get('metric') : 'messages';
    const tokenWindow = DASH_WINDOWS.has(params.get('window')) ? params.get('window') : 'today';
    return { view: 'dashboard', metric, tokenWindow };
  }
  if (clean === '/admin/ops') {
    const userId = params.get('user') || '';
    return { view: 'ops', userId: UUID_RE.test(userId) ? userId : '' };
  }
  if (clean === '/admin/users') {
    const q = params.get('q') || '';
    const filter = ADMIN_FILTERS.has(params.get('filter')) ? params.get('filter') : 'all';
    const sort = ADMIN_SORTS.has(params.get('sort')) ? params.get('sort') : 'recent';
    return { view: 'admin', userId: null, dialog: null, q, filter, sort };
  }
  const adminMatch = clean.match(/^\/admin\/users\/([a-f0-9-]+)(?:\/(files))?$/i);
  if (adminMatch && UUID_RE.test(adminMatch[1])) {
    const userId = adminMatch[1];
    if (adminMatch[2] === 'files') {
      return {
        view: 'admin',
        userId,
        dialog: 'files',
        memory: params.get('memory') === '1',
        filePath: params.get('path') || '',
        file: params.get('file') || '',
      };
    }
    return { view: 'admin', userId, dialog: null };
  }
  const dialogName = clean.slice(1);
  if (WORKSPACE_DIALOGS.has(dialogName)) {
    if (dialogName === 'files') {
      return {
        view: 'workspace',
        dialog: 'files',
        memory: params.get('memory') === '1',
        filePath: params.get('path') || '',
        file: params.get('file') || '',
      };
    }
    if (dialogName === 'history') {
      return { view: 'workspace', dialog: 'history', q: params.get('q') || '' };
    }
    if (dialogName === 'billing') {
      const billingToken = params.get('billing_token') || '';
      return billingToken ? { view: 'workspace', dialog: 'billing', billingToken } : { view: 'workspace', dialog: 'billing' };
    }
    return { view: 'workspace', dialog: dialogName };
  }
  return { view: 'workspace', dialog: null, unknown: true };
}

export function buildRouteUrl(route) {
  if (!route || route.view === 'workspace') {
    const dialog = route?.dialog;
    if (!dialog || !WORKSPACE_DIALOGS.has(dialog)) return '/';
    const params = new URLSearchParams();
    if (dialog === 'files') {
      if (route.memory) params.set('memory', '1');
      if (route.filePath) params.set('path', route.filePath);
      if (route.file) params.set('file', route.file);
    } else if (dialog === 'history') {
      if (route.q) params.set('q', route.q);
    } else if (dialog === 'billing') {
      if (route.billingToken) params.set('billing_token', route.billingToken);
    }
    const qs = params.toString();
    return `/${dialog}${qs ? '?' + qs : ''}`;
  }
  if (route.view === 'auth') {
    if (route.tab === 'register') {
      return route.bindToken ? `/register?bind_token=${encodeURIComponent(route.bindToken)}` : '/register';
    }
    return '/login';
  }
  if (route.view === 'dashboard') {
    const params = new URLSearchParams();
    if (route.metric && route.metric !== 'messages' && DASH_METRICS.has(route.metric)) params.set('metric', route.metric);
    if (route.tokenWindow && route.tokenWindow !== 'today' && DASH_WINDOWS.has(route.tokenWindow)) params.set('window', route.tokenWindow);
    const qs = params.toString();
    return `/dashboard${qs ? '?' + qs : ''}`;
  }
  if (route.view === 'ops') {
    return route.userId && UUID_RE.test(route.userId)
      ? `/admin/ops?user=${encodeURIComponent(route.userId)}`
      : '/admin/ops';
  }
  if (route.view === 'admin') {
    if (!route.userId) {
      const params = new URLSearchParams();
      if (route.q) params.set('q', route.q);
      if (route.filter && route.filter !== 'all' && ADMIN_FILTERS.has(route.filter)) params.set('filter', route.filter);
      if (route.sort && route.sort !== 'recent' && ADMIN_SORTS.has(route.sort)) params.set('sort', route.sort);
      const qs = params.toString();
      return `/admin/users${qs ? '?' + qs : ''}`;
    }
    const base = `/admin/users/${encodeURIComponent(route.userId)}`;
    if (route.dialog === 'files') {
      const params = new URLSearchParams();
      if (route.memory) params.set('memory', '1');
      if (route.filePath) params.set('path', route.filePath);
      if (route.file) params.set('file', route.file);
      const qs = params.toString();
      return `${base}/files${qs ? '?' + qs : ''}`;
    }
    return base;
  }
  return '/';
}

export function routeTitle(route, extra = {}) {
  if (!route || route.view === 'workspace') {
    if (route?.dialog && DIALOG_TITLES[route.dialog]) return `${DIALOG_TITLES[route.dialog]} · ClawBot`;
    return extra.assistantName ? `${extra.assistantName} · ClawBot` : 'ClawBot · 你的私人助手';
  }
  if (route.view === 'auth') return route.tab === 'register' ? '注册与绑定 · ClawBot' : '登录 · ClawBot';
  if (route.view === 'dashboard') return '数据看板 · ClawBot';
  if (route.view === 'ops') return '运营平台 · ClawBot';
  if (route.view === 'ops') {
    return route.userId && UUID_RE.test(route.userId)
      ? `/admin/ops?user=${encodeURIComponent(route.userId)}`
      : '/admin/ops';
  }
  if (route.view === 'admin') {
    if (!route.userId) return '用户与会话 · ClawBot';
    const who = extra.username || '用户会话';
    return route.dialog === 'files' ? `文件与记忆 · ${who} · ClawBot` : `${who} · 用户与会话 · ClawBot`;
  }
  return 'ClawBot · 你的私人助手';
}

export function createRouter({ onNavigate }) {
  let currentIdx = Number.isInteger(history.state?.idx) ? history.state.idx : 0;

  function currentUrl() {
    return location.pathname + location.search;
  }

  function current() {
    return parseRoute(location.pathname, location.search);
  }

  function setTitle(title) {
    if (title && document.title !== title) document.title = title;
  }

  function sync(route, { replace = false, title } = {}) {
    const url = buildRouteUrl(route);
    if (url !== currentUrl()) {
      if (replace) {
        history.replaceState({ ...(history.state || {}), wxbot: true, idx: currentIdx }, '', url);
      } else {
        const nextIdx = currentIdx + 1;
        history.pushState({ wxbot: true, idx: nextIdx }, '', url);
        currentIdx = nextIdx;
      }
    }
    if (title) setTitle(title);
    return url;
  }

  function start() {
    if (!history.state?.wxbot) {
      history.replaceState({ wxbot: true, idx: 0 }, '', currentUrl());
      currentIdx = 0;
    }
    window.addEventListener('popstate', event => {
      if (Number.isInteger(event.state?.idx)) currentIdx = event.state.idx;
      void onNavigate?.(current(), { fromPopState: true });
    });
  }

  return { current, currentUrl, sync, setTitle, start };
}
