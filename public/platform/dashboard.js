const SVG_NS = 'http://www.w3.org/2000/svg';
const dtFmt = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const timeFmt = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function svgEl(tag, attrs = {}, text) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (text != null) n.textContent = text;
  return n;
}

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0, val = bytes;
  while (val >= 1024 && idx < units.length - 1) { val /= 1024; idx++; }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function fmtTokens(count) {
  const n = Math.max(0, Number(count) || 0);
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}K`;
  return String(Math.round(n));
}

function fmtDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}天 ${h}小时`;
  if (h > 0) return `${h}小时 ${m}分`;
  return `${m}分钟`;
}

function fmtPct(part, total) {
  if (!total) return '0%';
  return `${Math.round((part / total) * 1000) / 10}%`;
}

function fmtTime(iso) {
  return iso ? dtFmt.format(new Date(iso)) : '尚未使用';
}

function progressBar(pct, tone = 'green') {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const svg = svgEl('svg', { viewBox: '0 0 100 8', preserveAspectRatio: 'none', class: 'dash-bar-svg', 'aria-hidden': 'true' });
  svg.append(svgEl('rect', { x: 0, y: 0, width: 100, height: 8, rx: 4, class: 'dash-bar-track' }));
  if (clamped > 0) {
    svg.append(svgEl('rect', { x: 0, y: 0, width: clamped, height: 8, rx: 4, class: `dash-bar-fill tone-${tone}` }));
  }
  return svg;
}

function kpiCard({ label, value, badge, sub, tone = 'neutral' }) {
  const card = el('article', `dash-kpi tone-${tone}`);
  const top = el('div', 'dash-kpi-top');
  top.append(el('span', 'dash-kpi-label', label));
  if (badge) top.append(el('span', `dash-tag tone-${tone}`, badge));
  card.append(top, el('strong', 'dash-kpi-value', String(value)));
  if (sub) card.append(el('p', 'dash-kpi-sub', sub));
  return card;
}

function buildChart(daily, metric, todayKey) {
  const width = 560, height = 166, padLeft = 10, padRight = 10, padTop = 26, padBottom = 26;
  const chartW = width - padLeft - padRight;
  const chartH = height - padTop - padBottom;
  const values = daily.map(d => (
    metric === 'dau' ? d.activeUsers
      : metric === 'uv' ? (d.visitors || 0)
        : metric === 'tokens' ? (d.totalTokens || 0)
          : metric === 'cost' ? (d.costUsd || 0)
            : d.userMessages
  ));
  const maxVal = Math.max(metric === 'cost' ? 0.01 : 1, ...values);
  const labelMap = {
    dau: '近14天活跃用户趋势',
    uv: '近14天网页访客 UV 趋势',
    tokens: '近14天 Token 用量趋势',
    cost: '近14天美元消耗趋势',
    messages: '近14天用户消息量趋势',
  };
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, class: 'dash-chart-svg', role: 'img', 'aria-label': labelMap[metric] || labelMap.messages });

  for (let g = 0; g <= 2; g++) {
    const y = padTop + (chartH * g) / 2;
    svg.append(svgEl('line', { x1: padLeft, y1: y, x2: width - padRight, y2: y, class: 'dash-grid-line' }));
  }

  const count = daily.length || 1;
  const step = chartW / count;
  const barW = Math.min(24, Math.max(10, step * 0.56));

  daily.forEach((d, idx) => {
    const val = values[idx];
    const barH = val > 0 ? Math.max(4, (val / maxVal) * chartH) : 2;
    const x = padLeft + idx * step + (step - barW) / 2;
    const y = padTop + chartH - barH;
    const isToday = d.day === todayKey;
    const isPeak = val > 0 && val === maxVal;
    const grp = svgEl('g', { class: 'dash-bar-group' });
    const titleText = metric === 'cost'
      ? `${d.day}${isToday ? '（今天）' : ''} · OpenRouter 美元消耗 $${Number(d.costUsd || 0).toFixed(2)} · Token ${fmtTokens(d.totalTokens || 0)} · 活跃 ${d.activeUsers} 人`
      : metric === 'tokens'
        ? `${d.day}${isToday ? '（今天）' : ''} · Token ${(d.totalTokens || 0).toLocaleString('zh-CN')}（输入 ${(d.inputTokens || 0).toLocaleString('zh-CN')} / 缓存 ${(d.cachedReadTokens || 0).toLocaleString('zh-CN')} / 输出 ${(d.outputTokens || 0).toLocaleString('zh-CN')}）· $${Number(d.costUsd || 0).toFixed(2)}`
        : metric === 'uv'
          ? `${d.day}${isToday ? '（今天）' : ''} · 网页访客 ${d.visitors || 0} UV · 页面访问 ${d.pageViews || 0} PV`
          : `${d.day}${isToday ? '（今天）' : ''} · 用户消息 ${d.userMessages} 条 · 助手回复 ${d.assistantMessages} 条 · 活跃用户 ${d.activeUsers} 人 · 消耗 $${Number(d.costUsd || 0).toFixed(2)} · Token ${fmtTokens(d.totalTokens || 0)}`;
    grp.append(svgEl('title', {}, titleText));
    grp.append(svgEl('rect', {
      x: x.toFixed(1),
      y: y.toFixed(1),
      width: barW.toFixed(1),
      height: barH.toFixed(1),
      rx: 4,
      class: `dash-chart-bar${isToday ? ' is-today' : ''}${isPeak ? ' is-peak' : ''}${val === 0 ? ' is-zero' : ''}`,
    }));
    if (val > 0) {
      const valLabel = metric === 'tokens'
        ? fmtTokens(val)
        : metric === 'cost'
          ? `$${val >= 10 ? val.toFixed(0) : val.toFixed(1)}`
          : String(val);
      grp.append(svgEl('text', {
        x: (x + barW / 2).toFixed(1),
        y: (y - 6).toFixed(1),
        'text-anchor': 'middle',
        class: `dash-chart-val${isPeak || isToday ? ' is-strong' : ''}`,
      }, valLabel));
    }
    grp.append(svgEl('text', {
      x: (x + barW / 2).toFixed(1),
      y: (height - 8).toFixed(1),
      'text-anchor': 'middle',
      class: `dash-chart-day${isToday ? ' is-today' : ''}`,
    }, d.day.slice(5)));
    svg.append(grp);
  });
  return svg;
}

export function createAdminDashboard({ container, api, onOpenUser, onOpenOps, onStateChange }) {
  let data = null;
  let loading = false;
  let metric = 'cost';
  let tokenWindow = 'today';
  let userTableFilter = 'all';
  let userTableQuery = '';
  let lastError = '';

  function render() {
    container.replaceChildren();
    const wrap = el('div', 'dash-wrap');

    // Header
    const head = el('header', 'dash-header');
    const titleBox = el('div');
    titleBox.append(
      el('p', 'eyebrow', '管理员数据看板 · 仅 ADMIN 可见'),
      el('h2', 'dash-title', '平台运营与运行监控')
    );
    const actions = el('div', 'dash-header-actions');
    const statusText = lastError
      ? `刷新失败：${lastError}`
      : data
        ? `更新于 ${timeFmt.format(new Date(data.generatedAt))} · 每 15 秒自动刷新`
        : '正在加载看板数据…';
    const statusEl = el('span', `dash-status${lastError ? ' is-error' : ''}`, statusText);
    const refreshBtn = el('button', 'secondary', loading ? '刷新中…' : '刷新数据');
    refreshBtn.type = 'button';
    refreshBtn.disabled = loading;
    refreshBtn.onclick = () => void refresh();
    actions.append(statusEl, refreshBtn);
    head.append(titleBox, actions);
    wrap.append(head);

    if (!data) {
      const placeholder = el('div', 'dash-empty', lastError ? `无法加载数据看板：${lastError}` : '正在汇总平台数据…');
      wrap.append(placeholder);
      container.append(wrap);
      return;
    }

    const u = data.users, m = data.messages, j = data.jobs, o = data.outbox, rt = data.runtime, f = data.features, sys = data.system;
    const tok = data.tokens || {
      total: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, thoughtTokens: 0, turns: 0 },
      today: { totalTokens: 0, turns: 0 },
      last7d: { totalTokens: 0, turns: 0 },
      last30d: { totalTokens: 0, turns: 0 },
      cacheHitRate: 0,
      byUser: [],
      byModel: [],
    };

    const tr = data.traffic || { todayUv: 0, todayPv: 0, todayMobileUv: 0, last7dUv: 0, last7dPv: 0, last14dUv: 0, totalUv: 0, totalPv: 0, mobileSharePct: 0 };
    const fn = data.funnel || { visitorsTotal: 0, visitors7d: 0, usersTotal: u.total, wechatLinked: u.wechatLinked, registered: u.registered + u.admins, emailBound: u.emailBound || 0 };
    const fnToday = fn.today || { visitors: tr.todayUv, pageViews: tr.todayPv, users: u.newToday || 0, wechatLinked: 0, registered: 0, emailBound: 0 };
    const gq = data.guestQuota || { limit: 30, guests: u.guests, nearLimit: 0, reachedLimit: 0 };
    const addKv = (parent, k, v) => {
      const row = el('div', 'dash-kv');
      row.append(el('span', 'dash-kv-k', k), el('strong', 'dash-kv-v', v));
      parent.append(row);
    };

    // 1. Token Analytics 2-col section (Top of dashboard, default sorted by today)
    const tokGrid = el('section', 'dash-two-col');

    // Per-user Token Ranking
    const tokUserCard = el('article', 'dash-card');
    const tokUserHead = el('div', 'dash-card-head');
    const tokUserTitle = el('div');
    const winTurns = tokenWindow === 'today' ? (tok.today.turns || 0) : tokenWindow === '7d' ? (tok.last7d.turns || 0) : (tok.total.turns || 0);
    const winLabel = tokenWindow === 'today' ? '今日' : tokenWindow === '7d' ? '近 7 日' : '累计';
    tokUserTitle.append(
      el('h3', '', '用户美元消耗与 Token 排行'),
      el('p', 'dash-card-sub', `${winLabel} ${winTurns} 轮对话 · 缓存命中率 ${tok.cacheHitRate}% · 点击查会话`)
    );
    const winSwitch = el('div', 'dash-switch');
    for (const [key, label] of [['today', '今日'], ['7d', '近7日'], ['total', '累计']]) {
      const b = el('button', `dash-switch-btn${tokenWindow === key ? ' selected' : ''}`, label);
      b.type = 'button';
      b.onclick = () => { tokenWindow = key; onStateChange?.({ metric, tokenWindow }); render(); };
      winSwitch.append(b);
    }
    tokUserHead.append(tokUserTitle, winSwitch);
    tokUserCard.append(tokUserHead);

    const pickVal = row => tokenWindow === 'today' ? row.todayTokens : tokenWindow === '7d' ? row.last7dTokens : row.totalTokens;
    const pickCredits = row => tokenWindow === 'today' ? (row.todayCredits ?? 0) : tokenWindow === '7d' ? (row.last7dCredits ?? 0) : (row.credits ?? 0);
    const pickCostUsd = row => tokenWindow === 'today' ? (row.todayCostUsd ?? 0) : tokenWindow === '7d' ? (row.last7dCostUsd ?? 0) : (row.costUsd ?? 0);
    const pickTurns = row => tokenWindow === 'today' ? (row.todayTurns ?? row.turns) : tokenWindow === '7d' ? (row.last7dTurns ?? row.turns) : row.turns;
    const pickInput = row => tokenWindow === 'today' ? (row.todayInputTokens ?? row.inputTokens) : tokenWindow === '7d' ? (row.last7dInputTokens ?? row.inputTokens) : row.inputTokens;
    const pickCached = row => tokenWindow === 'today' ? (row.todayCachedReadTokens ?? row.cachedReadTokens) : tokenWindow === '7d' ? (row.last7dCachedReadTokens ?? row.cachedReadTokens) : row.cachedReadTokens;
    const pickOutput = row => tokenWindow === 'today' ? (row.todayOutputTokens ?? row.outputTokens) : tokenWindow === '7d' ? (row.last7dOutputTokens ?? row.outputTokens) : row.outputTokens;
    const rankedUsers = [...tok.byUser]
      .filter(row => tokenWindow === 'total' || pickCredits(row) > 0 || pickVal(row) > 0)
      .sort((a, b) => pickCredits(b) - pickCredits(a) || pickVal(b) - pickVal(a) || b.totalTokens - a.totalTokens)
      .slice(0, 15);
    const windowCreditsTotal = tokenWindow === 'today' ? (tok.today.credits || 0) : tokenWindow === '7d' ? (tok.last7d.credits || 0) : (tok.total.credits || 0);
    const windowTotal = tokenWindow === 'today' ? tok.today.totalTokens : tokenWindow === '7d' ? tok.last7d.totalTokens : tok.total.totalTokens;

    if (!rankedUsers.length) {
      tokUserCard.append(el('p', 'muted', tok.byUser.length ? '所选时间范围内暂无用量消耗。' : '尚无用量统计记录。'));
    } else {
      const list = el('div', 'dash-list');
      rankedUsers.forEach((tu, idx) => {
        const val = pickVal(tu);
        const cred = pickCredits(tu);
        const usd = Number(pickCostUsd(tu) || 0);
        const sharePct = windowCreditsTotal
          ? Math.round((cred / windowCreditsTotal) * 1000) / 10
          : (windowTotal ? Math.round((val / windowTotal) * 1000) / 10 : 0);
        const btn = el('button', 'dash-user-row dash-token-row');
        btn.type = 'button';
        btn.onclick = () => onOpenUser?.(tu);
        const left = el('div', 'dash-user-main');
        const nameRow = el('div', 'dash-user-name-row');
        nameRow.append(
          el('span', 'dash-rank', String(idx + 1)),
          el('strong', '', tu.username),
          el('span', 'dash-pill model', tu.model)
        );
        if (tu.role !== 'user') {
          nameRow.append(el('span', 'dash-pill role', tu.role === 'admin' ? '管理员' : '游客'));
        }
        const meta = el('small', 'muted', `${pickTurns(tu)} 轮 · Token ${fmtTokens(val)}（输入 ${fmtTokens(pickInput(tu))} / 缓存 ${fmtTokens(pickCached(tu))} / 输出 ${fmtTokens(pickOutput(tu))}）`);
        left.append(nameRow, meta, progressBar(sharePct, 'green'));

        const right = el('div', 'dash-user-stats');
        right.append(
          el('strong', '', `$${Number(usd || 0).toFixed(2)}`),
          el('small', 'muted', `占比 ${sharePct}%`),
          el('small', 'muted', tokenWindow === 'total' ? `今日 $${Number(tu.todayCostUsd || 0).toFixed(2)}` : `累计 $${Number(tu.costUsd || 0).toFixed(2)}`)
        );
        btn.append(left, right);
        list.append(btn);
      });
      tokUserCard.append(list);
    }

    // Per-model Token Breakdown
    const tokModelCard = el('article', 'dash-card');
    const tokModelHead = el('div', 'dash-card-head');
    const scopeTxt = tok.creditsScope?.since
      ? `按 OpenRouter 美元口径统计（${tok.creditsScope.since} 起 ${tok.creditsScope.harness || 'codex'}）`
      : 'OpenRouter 美元口径统计';
    tokModelHead.append(
      el('h3', '', '按模型 Token 与美元消耗分布'),
      el('span', 'dash-tag tone-neutral', scopeTxt)
    );
    tokModelCard.append(tokModelHead);

    const tokStrip = el('div', 'dash-token-summary');
    for (const [k, v] of [
      ['今日美元消耗', `$${Number(tok.today.costUsd || 0).toFixed(2)}`],
      ['近 7 日美元消耗', `$${Number(tok.last7d.costUsd || 0).toFixed(2)}`],
      ['累计美元消耗', `$${Number(tok.total.costUsd || 0).toFixed(2)}`],
      ['今日 Token', fmtTokens(tok.today.totalTokens)],
    ]) {
      const box = el('div', 'dash-feature-item');
      box.append(el('span', 'dash-kv-k', k), el('strong', '', v));
      tokStrip.append(box);
    }
    tokModelCard.append(tokStrip);

    if (!tok.byModel.length) {
      tokModelCard.append(el('p', 'muted', '暂无按模型 Token 消耗记录。'));
    } else {
      const list = el('div', 'dash-list');
      for (const bm of tok.byModel) {
        const sharePct = tok.total.totalTokens ? Math.round((bm.totalTokens / tok.total.totalTokens) * 1000) / 10 : 0;
        const row = el('div', 'dash-model-row');
        const headRow = el('div', 'dash-meter-head');
        const costText = Number(bm.credits || 0) > 0 ? ` · $${(Number(bm.credits || 0) / 1000).toFixed(2)}` : '';
        headRow.append(
          el('strong', '', `${bm.model}${bm.priceLabel ? ` [${bm.priceLabel}/1M]` : ''}`),
          el('span', '', `${fmtTokens(bm.totalTokens)}${costText}（${sharePct}%）`)
        );
        const subRow = el('small', 'muted', `${bm.turns} 轮 · 输入 ${fmtTokens(bm.inputTokens)} · 缓存 ${fmtTokens(bm.cachedReadTokens)} · 输出 ${fmtTokens(bm.outputTokens)}${bm.thoughtTokens ? ` · 思考 ${fmtTokens(bm.thoughtTokens)}` : ''}`);
        row.append(headRow, progressBar(sharePct, 'green'), subRow);
        list.append(row);
      }
      tokModelCard.append(list);
    }

    tokGrid.append(tokUserCard, tokModelCard);
    wrap.append(tokGrid);

    // 2. KPI Grid
    const kpiGrid = el('section', 'dash-kpi-grid');
    const wechatTotal = Math.max(1, u.total);
    const wechatRate = fmtPct(u.wechatConnected, wechatTotal);
    const srcTotal = m.bySource.wechat + m.bySource.web;
    kpiGrid.append(
      kpiCard({
        label: '网页访客 UV',
        value: tr.todayUv,
        badge: `今日 PV ${tr.todayPv}`,
        sub: `7日 UV ${tr.last7dUv} · 累计 UV ${tr.totalUv} · 手机端 ${tr.mobileSharePct}%`,
        tone: 'green',
      }),
      kpiCard({
        label: '用户总数',
        value: u.total,
        badge: u.newToday > 0 ? `今日 +${u.newToday}` : `近7日 +${u.new7d}`,
        sub: `注册 ${u.registered} · 游客 ${u.guests} · 绑定邮箱 ${u.emailBound || 0}`,
        tone: 'green',
      }),
      kpiCard({
        label: '微信在线',
        value: u.wechatConnected,
        badge: `在线率 ${wechatRate}`,
        sub: `已绑定 ${u.wechatLinked} · 未连接 ${u.wechatOffline}${u.wechatProblem ? ` · 异常 ${u.wechatProblem}` : ''}`,
        tone: u.wechatProblem > 0 ? 'warn' : 'green',
      }),
      kpiCard({
        label: '今日活跃 DAU',
        value: u.dau,
        badge: `7日活 ${u.wau}`,
        sub: `30日活跃 MAU ${u.mau} · 活跃占比 ${fmtPct(u.wau, u.total)}`,
        tone: 'green',
      }),
      kpiCard({
        label: '消息总量',
        value: m.total.toLocaleString('zh-CN'),
        badge: `今日 +${m.todayUser} 条输入`,
        sub: `微信 ${fmtPct(m.bySource.wechat, srcTotal)} (${m.bySource.wechat}) · 网页 ${fmtPct(m.bySource.web, srcTotal)} (${m.bySource.web})`,
        tone: 'neutral',
      }),
      kpiCard({
        label: '任务执行成功率',
        value: `${j.successRate}%`,
        badge: j.todayFailed > 0 ? `今日失败 ${j.todayFailed}` : `今日执行 ${j.today}`,
        sub: `完成 ${j.done} · 失败 ${j.failed} · 中断 ${j.interrupted} · 排队 ${j.pending}`,
        tone: j.successRate < 95 ? 'warn' : 'green',
      }),
      kpiCard({
        label: 'Token 总用量',
        value: fmtTokens(tok.total.totalTokens),
        badge: tok.today.totalTokens > 0 ? `今日 +${fmtTokens(tok.today.totalTokens)}` : `7日 ${fmtTokens(tok.last7d.totalTokens)}`,
        sub: `输入 ${fmtTokens(tok.total.inputTokens)} · 缓存 ${fmtTokens(tok.total.cachedReadTokens)} (${tok.cacheHitRate}%) · 输出 ${fmtTokens(tok.total.outputTokens)}`,
        tone: 'green',
      }),
      kpiCard({
        label: '微信投递送达率',
        value: `${o.successRate}%`,
        badge: o.pending > 0 ? `待发 ${o.pending}` : o.unknown > 0 ? `未确认 ${o.unknown}` : '队列清空',
        sub: `已送达 ${o.sent} · 失败 ${o.failed}${o.unknown ? ` · 未确认 ${o.unknown}` : ''}`,
        tone: (o.failed > 0 && o.successRate < 95) || o.unknown > 0 ? 'warn' : 'green',
      })
    );
    wrap.append(kpiGrid);

    // 3. Today Growth Funnel & Guest Quota 2-col section
    const growthGrid = el('section', 'dash-two-col');

    const funnelCard = el('article', 'dash-card');
    const funnelHead = el('div', 'dash-card-head');
    funnelHead.append(
      el('h3', '', '今日访客转化漏斗'),
      el('span', 'dash-tag tone-green', `今日 PV ${(fnToday.pageViews || 0).toLocaleString('zh-CN')}`)
    );
    const funnelBase = Math.max(1, fnToday.visitors, fnToday.users);
    const funnelSteps = [
      ['今日网页独立访客 UV', fnToday.visitors, '100%'],
      ['今日新建体验 / 正式账号', fnToday.users, fnToday.visitors ? fmtPct(fnToday.users, fnToday.visitors) : '—'],
      ['今日新增中已绑定微信', fnToday.wechatLinked, fnToday.users ? fmtPct(fnToday.wechatLinked, fnToday.users) : '—'],
      ['今日新增中已绑定正式账号', fnToday.registered, fnToday.users ? fmtPct(fnToday.registered, fnToday.users) : '—'],
      ['今日新增中已验证绑定邮箱', fnToday.emailBound, fnToday.registered ? fmtPct(fnToday.emailBound, fnToday.registered) : '—'],
    ];
    const funnelList = el('div', 'dash-funnel-list');
    for (const [label, count, rate] of funnelSteps) {
      const row = el('div', 'dash-funnel-row');
      const top = el('div', 'dash-funnel-top');
      top.append(el('span', 'dash-kv-k', label), el('strong', 'dash-kv-v', `${count}（${rate}）`));
      const pct = Math.min(100, Math.round((count / funnelBase) * 100));
      row.append(top, progressBar(pct, 'green'));
      funnelList.append(row);
    }
    funnelCard.append(funnelHead, funnelList);

    const quotaCard = el('article', 'dash-card');
    const quotaHead = el('div', 'dash-card-head');
    quotaHead.append(
      el('h3', '', '游客体验额度与账号完善度'),
      el('span', `dash-tag ${gq.reachedLimit > 0 ? 'tone-warn' : 'tone-green'}`, `上限 ${gq.limit} 轮`)
    );
    const quotaRows = el('div', 'dash-kv-list');
    addKv(quotaRows, '当前未绑定游客数', `${gq.guests} 位`);
    addKv(quotaRows, '接近上限（≥20 轮）', `${gq.nearLimit} 位`);
    addKv(quotaRows, '已达 30 轮上限（待转化）', `${gq.reachedLimit} 位`);
    addKv(quotaRows, '正式账号邮箱绑定率', `${fn.emailBound} / ${fn.registered}（${fmtPct(fn.emailBound, Math.max(1, fn.registered))}）`);
    addKv(quotaRows, '今日网页移动端访客', `${tr.todayMobileUv} / ${tr.todayUv} UV`);
    quotaCard.append(quotaHead, quotaRows);

    growthGrid.append(funnelCard, quotaCard);
    wrap.append(growthGrid);

    // 3b. Commercialization, Revenue/SKU Breakdown, Referrals, Retention Emails & Actionable Cohorts
    if (data.commercial) {
      const com = data.commercial;
      const liab = com.liability || {};
      const rev = com.revenue || {};
      const ref = com.referrals || {};
      const coh = com.cohorts || {};
      const rem = com.retentionEmails || { totalSent: 0, byKind: {} };
      const comGrid = el('section', 'dash-two-col');

      const comCard = el('article', 'dash-card');
      const comHead = el('div', 'dash-card-head');
      comHead.append(
        el('h3', '', '商业化营收、成本与加油包负债'),
        el('span', `dash-tag ${Number(liab.unspentTopupUsd || 0) > 200 ? 'tone-warn' : 'tone-green'}`, `估算 MRR ¥${rev.estimatedMrrCny || 0}`)
      );
      const comKv = el('div', 'dash-kv-list');
      addKv(comKv, '活跃月卡与体验会员', `${liab.activeMembers || 0} 人（Pro ${liab.activeProMembers || 0} · Max ${liab.activeMaxMembers || 0} · Max体验 ${liab.activeTrialMembers || 0}）`);
      addKv(comKv, '已核销卡密 + 直连估算营收', `¥${Number(rev.totalEstimatedRevenueCny || 0).toFixed(0)}（卡密 ¥${Number(rev.redeemedRevenueCny || 0).toFixed(0)} · 直连 ¥${Number(rev.directPaidCny || 0).toFixed(0)}）`);
      addKv(comKv, '近 7 / 30 日 API 消耗（按拆包约折合成本）', `$${Number(rev.apiBurn7dUsd || 0).toFixed(2)}（≈¥${Number(rev.estUpstreamCost7dCny || 0).toFixed(0)}） / $${Number(rev.apiBurn30dUsd || 0).toFixed(2)}（≈¥${Number(rev.estUpstreamCost30dCny || 0).toFixed(0)}）`);
      addKv(comKv, '永久加油包持有人 / 未兑付负债', `${liab.topupHolders || 0} 人 · $${Number(liab.unspentTopupUsd || 0).toFixed(2)}（已消耗 $${Number(liab.totalTopupSpentUsd || 0).toFixed(2)}）`);
      addKv(comKv, '老带新裂变（/invite）', `邀请 ${ref.totalInvited || 0} · 激活 ${ref.rewardedCount || 0} · 首充 ${ref.purchasedCount || 0} · 发放 ${ref.totalTrialDays || 0} 天 + $${Number(ref.totalRewardUsd || 0).toFixed(2)}（微信新人体验 ${ref.wechatTrialsGranted || 0} 人）`);
      addKv(comKv, 'Sub2API 额度互通', com.sub2api?.enabled ? `已启用 · 已打通 ${com.sub2api.linkedUsers || 0} 位用户` : '未启用');
      addKv(comKv, '留存邮件累计触达', `${rem.totalSent || 0} 封（到期 ${(rem.byKind?.expiry_3d?.count || 0) + (rem.byKind?.expiry_1d?.count || 0)} · 周报 ${rem.byKind?.weekly_digest?.count || 0} · 召回 ${rem.byKind?.inactive_7d?.count || 0}）`);
      comCard.append(comHead, comKv);

      // SKU Card Pool & Redemption Breakdown
      const skuCard = el('article', 'dash-card');
      const skuHead = el('div', 'dash-card-head');
      skuHead.append(
        el('h3', '', '套餐 SKU 卡密库存与核销'),
        el('span', 'dash-tag tone-neutral', `可用 ${com.redeemStats?.active || 0} 张 · 已核销 ${com.redeemStats?.used || 0} 张`)
      );
      if (Array.isArray(com.skuBreakdown) && com.skuBreakdown.length) {
        const tw = el('div', 'dash-table-wrap');
        const tbl = el('table', 'dash-table');
        const thead = el('thead');
        const hr = el('tr');
        for (const col of ['套餐 SKU', '单价', '可用库存', '已核销', '核销金额']) hr.append(el('th', '', col));
        thead.append(hr);
        const tbody = el('tbody');
        for (const s of com.skuBreakdown) {
          const trRow = el('tr');
          trRow.append(
            el('td', '', s.planName),
            el('td', '', s.unitPriceCny ? `¥${s.unitPriceCny}` : '—'),
            el('td', s.activeCount < 10 ? 'dash-cell-warn' : '', `${s.activeCount} 张`),
            el('td', '', `${s.usedCount} 张`),
            el('td', '', `¥${Number(s.redeemedCny || 0).toFixed(0)}`)
          );
          tbody.append(trRow);
        }
        tbl.append(thead, tbody);
        tw.append(tbl);
        skuCard.append(skuHead, tw);
      } else {
        skuCard.append(skuHead, el('p', 'muted', '暂无卡密批次数据。'));
      }

      if (Array.isArray(com.recentReferrals) && com.recentReferrals.length) {
        const refSub = el('div', 'dash-sub-block');
        refSub.append(el('strong', 'dash-sub-title', '最近邀请裂变记录'));
        const rList = el('div', 'dash-mini-list');
        for (const rr of com.recentReferrals.slice(0, 5)) {
          const rItem = el('div', 'dash-mini-row');
          const tagLabel = rr.purchaseStatus === 'rewarded'
            ? `已首充 +$${rr.rewardUsd}`
            : rr.activationStatus === 'rewarded'
              ? `已激活 +${rr.rewardDays || 0}天`
              : '待激活';
          rItem.append(
            el('span', '', `${rr.inviter} → ${rr.invitee}（${rr.code}）`),
            el('span', `dash-tag ${rr.purchaseStatus === 'rewarded' || rr.activationStatus === 'rewarded' ? 'tone-green' : 'tone-neutral'}`, tagLabel)
          );
          rList.append(rItem);
        }
        refSub.append(rList);
        skuCard.append(refSub);
      }

      comGrid.append(comCard, skuCard);
      wrap.append(comGrid);

      // Actionable Ops Cohorts Card (full-width with 1-click jump to Ops)
      const cohCard = el('article', 'dash-card');
      const cohHead = el('div', 'dash-card-head');
      cohHead.append(
        el('h3', '', '可运营预警人群（一键直达定向触达）'),
        el('span', 'dash-tag tone-neutral', '点击右侧按钮带人群和预设文案直达运营平台')
      );
      const cohList = el('div', 'dash-cohort-list');
      const cohortSpecs = [
        {
          title: '高意向免费用户（日额≥70% 或周聊≥10轮）',
          count: coh.highIntentFreeCount || 0,
          tone: (coh.highIntentFreeCount || 0) > 0 ? 'warn' : 'neutral',
          items: (coh.highIntentFree || []).map(x => ({ id: x.id, label: `${x.username} (${x.percent}% / ${x.messages7d}轮)` })),
          ops: { segment: 'free', sendEmail: false, templateKey: 'pricing_upgrade' },
        },
        {
          title: '3 天内即将到期月卡用户',
          count: coh.expiringSoonCount || 0,
          tone: (coh.expiringSoonCount || 0) > 0 ? 'warn' : 'neutral',
          items: (coh.expiringSoon || []).map(x => ({ id: x.id, label: `${x.username} (剩${x.remainingDays}天)` })),
          ops: { segment: 'expiring_soon', sendEmail: true, templateKey: 'expiry_renew' },
        },
        {
          title: '尚未绑定邮箱的正式用户（绑邮箱才能收周报/到期提醒）',
          count: coh.unboundEmailCount || 0,
          tone: (coh.unboundEmailCount || 0) > 10 ? 'warn' : 'neutral',
          items: (coh.unboundEmail || []).map(x => ({ id: x.id, label: x.username })),
          ops: { segment: 'unbound_email', sendEmail: false, templateKey: 'bind_email' },
        },
        {
          title: '7 天沉默已绑邮箱可唤醒用户',
          count: coh.inactive7dCount || 0,
          tone: (coh.inactive7dCount || 0) > 0 ? 'green' : 'neutral',
          items: (coh.inactive7d || []).map(x => ({ id: x.id, label: x.username })),
          ops: { segment: 'inactive_7d', sendEmail: true, templateKey: 'invite_campaign' },
        },
      ];
      for (const spec of cohortSpecs) {
        const row = el('div', 'dash-cohort-row');
        const main = el('div', 'dash-cohort-main');
        const top = el('div', 'dash-cohort-top');
        top.append(
          el('strong', '', spec.title),
          el('span', `dash-tag tone-${spec.tone}`, `${spec.count} 人`)
        );
        main.append(top);
        if (spec.items.length) {
          const chips = el('div', 'dash-chip-list');
          for (const it of spec.items.slice(0, 6)) {
            const chip = el('button', 'dash-chip', it.label);
            chip.type = 'button';
            chip.onclick = () => onOpenUser?.({ id: it.id, username: it.label.split(' ')[0] });
            chips.append(chip);
          }
          if (spec.count > 6) chips.append(el('span', 'muted', `等共 ${spec.count} 人`));
          main.append(chips);
        } else {
          main.append(el('small', 'muted', '当前无触发用户'));
        }
        const goBtn = el('button', 'secondary dash-cohort-btn', '去定向触达 →');
        goBtn.type = 'button';
        goBtn.disabled = spec.count === 0;
        goBtn.onclick = () => onOpenOps?.(spec.ops);
        row.append(main, goBtn);
        cohList.append(row);
      }
      cohCard.append(cohHead, cohList);
      wrap.append(cohCard);
    }

    // 3c. Upstream Quota, Agy Account, Xianyu Auto-Delivery, Daily Backup & Disk Housekeeping
    if (data.infra) {
      const inf = data.infra;
      const infraGrid = el('section', 'dash-two-col');

      // Card A: Upstream Sub2API + Agy Account & Model
      const upCard = el('article', 'dash-card');
      const upHead = el('div', 'dash-card-head');
      const max5h = inf.sub2api?.accounts?.reduce((mx, a) => Math.max(mx, Number(a.pct5h) || 0), 0) || 0;
      const upTone = max5h >= 80 ? 'danger' : max5h >= 60 ? 'warn' : 'green';
      upHead.append(
        el('h3', '', '上游配额水位与执行器状态'),
        el('span', `dash-tag tone-${upTone}`, inf.sub2api?.accounts?.length ? `OpenAI 5h 峰值 ${max5h}%` : '仅本机状态')
      );
      const upBody = el('div', 'dash-kv-list');
      if (inf.sub2api?.accounts?.length) {
        for (const acc of inf.sub2api.accounts) {
          const box = el('div', 'dash-infra-meter-group');
          const t5 = acc.pct5h >= 80 ? 'danger' : acc.pct5h >= 60 ? 'warn' : 'green';
          const t7 = acc.pct7d >= 85 ? 'danger' : acc.pct7d >= 65 ? 'warn' : 'green';
          const h1 = el('div', 'dash-meter-head');
          h1.append(
            el('strong', '', `Sub2API #${acc.id}（${acc.name}）· 5h 窗口 ${acc.pct5h}%`),
            el('small', 'muted', acc.reset5h ? `重置：${acc.reset5h.replace('T', ' ').slice(5, 16)}` : '')
          );
          const h2 = el('div', 'dash-meter-head');
          h2.append(
            el('span', 'muted', `7 天窗口 ${acc.pct7d}%`),
            el('small', 'muted', acc.reset7d ? `重置：${acc.reset7d.replace('T', ' ').slice(5, 16)}` : '')
          );
          box.append(h1, progressBar(acc.pct5h, t5), h2, progressBar(acc.pct7d, t7));
          upBody.append(box);
        }
        if (inf.sub2api.checkedAt) addKv(upBody, 'Sub2API 巡检时间', `${fmtTime(inf.sub2api.checkedAt)}（每 10 分钟自动巡检）`);
      } else {
        addKv(upBody, 'Sub2API OpenAI 5h/7d 水位', '待下一次定时巡检写入状态');
      }
      const agyInf = inf.agy || {};
      addKv(
        upBody,
        'Agy 当前登录账号 / 模式',
        agyInf.configured
          ? `${agyInf.accountLabel || '已登录'} · ${agyInf.mode === 'unified' ? 'unified' : 'legacy'}（${agyInf.activeUsers || 0} 个助手）`
          : '未配置'
      );
      addKv(upBody, '默认模型（Codex / Agy）', `${rt.defaultModel} / ${agyInf.defaultModel || 'gemini-helium-high'}`);
      addKv(upBody, '执行器分布（Codex / Agy）', `${rt.harnessCounts?.codex || 0} / ${rt.harnessCounts?.agy || 0}（存活 ${rt.liveProcesses}）`);
      upCard.append(upHead, upBody);

      // Card B: Xianyu Auto-Delivery + Backup + Disk Housekeeping
      const opsInfraCard = el('article', 'dash-card');
      const opsInfraHead = el('div', 'dash-card-head');
      const diskPct = inf.disk?.rootDisk?.used_pct ?? null;
      const diskTone = diskPct != null ? (diskPct >= 80 ? 'danger' : diskPct >= 65 ? 'warn' : 'green') : 'neutral';
      opsInfraHead.append(
        el('h3', '', '闲鱼自动发码、备份与磁盘健康'),
        el('span', `dash-tag tone-${diskTone}`, diskPct != null ? `磁盘 ${diskPct}%` : '监控就绪')
      );
      const opsInfraBody = el('div', 'dash-kv-list');
      if (inf.xianyu?.items?.length) {
        const xyList = el('div', 'dash-mini-list');
        for (const it of inf.xianyu.items) {
          const row = el('div', 'dash-mini-row');
          const link = el('a', 'dash-inline-link', it.name);
          link.href = it.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          const statusTag = it.lastError
            ? el('span', 'dash-tag tone-danger', `异常：${it.lastError}`)
            : el('span', `dash-tag ${it.qty >= 1 ? 'tone-green' : 'tone-warn'}`, `${it.qty >= 1 ? '在售' : `库存${it.qty ?? '?'}`} · 余码 ${it.cardStock ?? '?'} 张`);
          row.append(link, statusTag);
          xyList.append(row);
        }
        opsInfraBody.append(xyList);
      }
      if (inf.backup) {
        const allOk = inf.backup.databases?.every(d => d.quickCheck === 'ok');
        const dbTxt = (inf.backup.databases || []).map(d => `${d.file.replace('.gz', '')} ${d.gzMb}MB`).join(' · ');
        addKv(opsInfraBody, '双库每日在线备份', `${allOk ? '✓ 校验通过' : '待查'} · 已留 ${inf.backup.keptCount} 份 · ${fmtTime(inf.backup.createdAt)}`);
        if (dbTxt) addKv(opsInfraBody, '最近备份体积（压缩后）', dbTxt);
      } else {
        addKv(opsInfraBody, '双库每日在线备份', '尚未产生快照');
      }
      if (inf.disk?.rootDisk) {
        const rd = inf.disk.rootDisk;
        addKv(opsInfraBody, '根分区磁盘 / 助手目录', `${rd.used_gb}/${rd.total_gb} GB（剩余 ${rd.free_gb} GB）· assistants ${inf.disk.assistantsTotalGb} GB`);
        if (inf.disk.heavyAssistants?.length) {
          const heavyTxt = inf.disk.heavyAssistants.slice(0, 3)
            .map(h => `${(h.username || h.assistant_id.slice(0, 8)).slice(0, 18)} (${(h.total_mb / 1024).toFixed(2)}GB)`)
            .join('、');
          addKv(opsInfraBody, '超阈值大工作区告警', heavyTxt);
        }
      }
      opsInfraCard.append(opsInfraHead, opsInfraBody);

      infraGrid.append(upCard, opsInfraCard);
      wrap.append(infraGrid);
    }

    // 3d. Filterable User Commercial & Quota Directory
    if (Array.isArray(data.commercial?.userQuotaTable)) {
      const allRows = data.commercial.userQuotaTable;
      const dirCard = el('article', 'dash-card');
      const dirHead = el('div', 'dash-card-head');
      const dirTitle = el('div');
      dirTitle.append(
        el('h3', '', '用户商业档位与额度明细'),
        el('p', 'dash-card-sub', `共 ${allRows.length} 位用户 · 支持按档位/执行器筛选、直达会话或发站内信`)
      );
      const dirSearch = el('input', 'ops-input dash-table-search');
      dirSearch.type = 'search';
      dirSearch.placeholder = '搜索用户名或模型…';
      dirSearch.value = userTableQuery;
      dirHead.append(dirTitle, dirSearch);

      const filterBar = el('div', 'dash-switch dash-filter-bar');
      const filterDefs = [
        ['all', `全部 (${allRows.length})`],
        ['paid', `付费会员 (${allRows.filter(r => r.memberActive).length})`],
        ['high_free', `高意向免费 (${allRows.filter(r => !r.memberActive && r.role !== 'admin' && (r.quotaPercent >= 50 || r.messages7d >= 10)).length})`],
        ['topup', `有加油包 (${allRows.filter(r => r.topupUsd > 0).length})`],
        ['agy', `Agy (${allRows.filter(r => r.harness === 'agy').length})`],
        ['unbound_email', `未绑邮箱 (${allRows.filter(r => r.role === 'user' && !r.emailBound).length})`],
        ['guest', `游客 (${allRows.filter(r => r.role === 'guest').length})`],
      ];
      const tableBodyHost = el('div', 'dash-table-wrap');

      function renderUserTable() {
        const q = userTableQuery.trim().toLowerCase();
        const filtered = allRows.filter(r => {
          if (q && !r.username.toLowerCase().includes(q) && !r.model.toLowerCase().includes(q)) return false;
          if (userTableFilter === 'paid') return r.memberActive;
          if (userTableFilter === 'high_free') return !r.memberActive && r.role !== 'admin' && (r.quotaPercent >= 50 || r.messages7d >= 10);
          if (userTableFilter === 'topup') return r.topupUsd > 0;
          if (userTableFilter === 'agy') return r.harness === 'agy';
          if (userTableFilter === 'unbound_email') return r.role === 'user' && !r.emailBound;
          if (userTableFilter === 'guest') return r.role === 'guest';
          return true;
        });
        tableBodyHost.replaceChildren();
        if (!filtered.length) {
          tableBodyHost.append(el('p', 'muted', '当前筛选条件下暂无用户。'));
          return;
        }
        const tbl = el('table', 'dash-table dash-users-table');
        const thead = el('thead');
        const hr = el('tr');
        for (const col of ['用户 / 档位', '执行器 / 模型', '周期额度', '永久加油包', '到期状态', '近7日消耗', '操作']) {
          hr.append(el('th', '', col));
        }
        thead.append(hr);
        const tbody = el('tbody');
        for (const r of filtered.slice(0, 60)) {
          const trRow = el('tr');
          // Col 1: user + tier
          const c1 = el('td');
          const uTop = el('div', 'dash-user-name-row');
          uTop.append(
            el('span', `dash-dot ${r.wechatConnected ? 'online' : 'offline'}`, ''),
            el('strong', '', r.username)
          );
          if (r.memberActive) uTop.append(el('span', `dash-tag ${r.tier === 'trial_max' ? 'tone-warn' : 'tone-green'}`, r.tier === 'trial_max' ? 'Max体验' : r.tier === 'pro' ? 'Pro' : 'Max'));
          else if (r.role === 'admin') uTop.append(el('span', 'dash-pill role', '管理员'));
          else if (r.role === 'guest') uTop.append(el('span', 'dash-pill role', '游客'));
          else uTop.append(el('span', 'dash-tag tone-neutral', 'Free'));
          if (r.emailBound) uTop.append(el('span', 'dash-pill', '已绑邮箱'));
          c1.append(uTop, el('small', 'muted', `近7日 ${r.messages7d} 条 · ${fmtTime(r.lastUsedAt)}`));

          // Col 2: harness & model
          const c2 = el('td');
          c2.append(
            el('span', `dash-pill harness-${r.harness}`, r.harness),
            document.createTextNode(' '),
            el('span', 'dash-pill model', r.model)
          );

          // Col 3: quota usage
          const c3 = el('td');
          const pLabel = r.quotaPeriod === 'weekly' ? '周' : '日';
          const qTone = r.quotaPercent >= 90 ? 'danger' : r.quotaPercent >= 70 ? 'warn' : 'green';
          c3.append(
            el('div', 'dash-quota-text', `${pLabel} $${r.quotaUsedUsd.toFixed(2)} / $${r.quotaLimitUsd.toFixed(2)}`),
            progressBar(r.quotaPercent, qTone)
          );

          // Col 4: topup
          const c4 = el('td', '', r.topupUsd > 0 ? `$${r.topupUsd.toFixed(2)}` : '—');

          // Col 5: expiry
          const c5 = el('td');
          if (r.memberActive) {
            c5.append(el('span', `dash-tag ${r.expiringSoon ? 'tone-warn' : 'tone-green'}`, `剩 ${r.remainingDays} 天`));
          } else {
            c5.append(el('span', 'muted', '—'));
          }

          // Col 6: 7d burn
          const c6 = el('td', '', `$${r.cost7dUsd.toFixed(2)}`);

          // Col 7: actions
          const c7 = el('td', 'dash-table-actions');
          const bChat = el('button', 'secondary dash-mini-btn', '会话');
          bChat.type = 'button';
          bChat.onclick = () => onOpenUser?.(r);
          const bOps = el('button', 'secondary dash-mini-btn', '通知');
          bOps.type = 'button';
          bOps.onclick = () => onOpenOps?.({ userId: r.id });
          c7.append(bChat, bOps);

          trRow.append(c1, c2, c3, c4, c5, c6, c7);
          tbody.append(trRow);
        }
        tbl.append(thead, tbody);
        tableBodyHost.append(tbl);
        if (filtered.length > 60) {
          tableBodyHost.append(el('p', 'muted', `仅展示前 60 条，共匹配 ${filtered.length} 位用户，可用搜索框精确定位。`));
        }
      }

      for (const [key, label] of filterDefs) {
        const b = el('button', `dash-switch-btn${userTableFilter === key ? ' selected' : ''}`, label);
        b.type = 'button';
        b.onclick = () => {
          userTableFilter = key;
          for (const sib of filterBar.children) sib.classList.toggle('selected', sib === b);
          renderUserTable();
        };
        filterBar.append(b);
      }
      dirSearch.oninput = () => {
        userTableQuery = dirSearch.value;
        renderUserTable();
      };
      renderUserTable();
      dirCard.append(dirHead, filterBar, tableBodyHost);
      wrap.append(dirCard);
    }

    // 4. Server Resources (includes running / live agent processes; migration card removed)
    const sysCard = el('article', 'dash-card');
    const sysHead = el('div', 'dash-card-head');
    const memTone = sys.memory.usedPct >= 85 ? 'danger' : sys.memory.usedPct >= 70 ? 'warn' : 'green';
    sysHead.append(
      el('h3', '', '宿主机运行状态'),
      el('span', `dash-tag tone-${memTone}`, `内存 ${sys.memory.usedPct}%`)
    );
    const sysRows = el('div', 'dash-kv-list');
    addKv(sysRows, '正在回复 / 常驻存活进程', `${rt.runningCount} 正在回复 · ${rt.liveProcesses} 存活实例`);
    addKv(sysRows, '服务器内存', `已用 ${fmtBytes(sys.memory.usedBytes)} / ${fmtBytes(sys.memory.totalBytes)}（可用 ${fmtBytes(sys.memory.availableBytes)}）`);
    addKv(sysRows, 'Swap 交换区', sys.memory.swapTotalBytes
      ? `已用 ${fmtBytes(sys.memory.swapUsedBytes)} / ${fmtBytes(sys.memory.swapTotalBytes)}`
      : '未启用');
    addKv(sysRows, 'CPU 负载（1/5/15m）', `${sys.loadAvg.join(' / ')}（${sys.cpuCount} 核）`);
    addKv(sysRows, '平台服务进程', `Node RSS ${fmtBytes(sys.nodeRssBytes)} · 运行 ${fmtDuration(sys.uptimeSeconds)}`);
    const memBox = el('div', 'dash-meter');
    const memHead = el('div', 'dash-meter-head');
    memHead.append(el('span', '', '宿主机内存占用率'), el('span', 'muted', `${sys.memory.usedPct}%`));
    memBox.append(memHead, progressBar(sys.memory.usedPct, memTone));
    sysCard.append(sysHead, sysRows, memBox);
    wrap.append(sysCard);

    // 3. 14-day Trend Chart Card
    const chartCard = el('article', 'dash-card');
    const chartHead = el('div', 'dash-card-head');
    const total14Msgs = data.daily.reduce((s, d) => s + d.userMessages, 0);
    const total14Tokens = data.daily.reduce((s, d) => s + (d.totalTokens || 0), 0);
    const total14Cost = data.daily.reduce((s, d) => s + (Number(d.costUsd) || 0), 0);
    const peakDay = data.daily.reduce((best, d) => (d.userMessages > (best?.userMessages || -1) ? d : best), null);
    const peakTokenDay = data.daily.reduce((best, d) => ((d.totalTokens || 0) > (best?.totalTokens || -1) ? d : best), null);
    const peakCostDay = data.daily.reduce((best, d) => ((d.costUsd || 0) > (best?.costUsd || -1) ? d : best), null);
    const chartTitleBox = el('div');
    chartTitleBox.append(
      el('h3', '', '近 14 天活跃与美元消耗趋势（北京时间）'),
      el('p', 'dash-card-sub', metric === 'cost'
        ? `14 日累计美元消耗 $${total14Cost.toFixed(2)}（折合上游约 ¥${(total14Cost * 0.5).toFixed(0)}）${peakCostDay && peakCostDay.costUsd > 0 ? ` · 峰值 ${peakCostDay.day.slice(5)}（$${Number(peakCostDay.costUsd).toFixed(2)}）` : ''}`
        : metric === 'tokens'
          ? `14 日累计 Token ${fmtTokens(total14Tokens)}（${total14Tokens.toLocaleString('zh-CN')}）${peakTokenDay && peakTokenDay.totalTokens > 0 ? ` · 峰值 ${peakTokenDay.day.slice(5)}（${fmtTokens(peakTokenDay.totalTokens)}）` : ''}`
          : metric === 'uv'
            ? `14 日网页独立访客 ${tr.last14dUv} UV · 14 日总访问 ${data.daily.reduce((s, x) => s + (x.pageViews || 0), 0)} PV · 移动端占比 ${tr.mobileSharePct}%`
            : `14 日累计用户输入 ${total14Msgs} 条 · 美元消耗 $${total14Cost.toFixed(2)}${peakDay && peakDay.userMessages > 0 ? ` · 峰值 ${peakDay.day.slice(5)}（${peakDay.userMessages} 条 / ${peakDay.activeUsers} 人）` : ''}`)
    );
    const switcher = el('div', 'dash-switch');
    for (const [key, label] of [['cost', '每日美元'], ['messages', '每日消息'], ['dau', '每日活跃'], ['uv', '每日访客'], ['tokens', '每日 Token']]) {
      const b = el('button', `dash-switch-btn${metric === key ? ' selected' : ''}`, label);
      b.type = 'button';
      b.onclick = () => { metric = key; onStateChange?.({ metric, tokenWindow }); render(); };
      switcher.append(b);
    }
    chartHead.append(chartTitleBox, switcher);
    chartCard.append(chartHead, buildChart(data.daily, metric, data.today));

    // Feature metrics strip inside chart card footer
    const featStrip = el('div', 'dash-feature-strip');
    const feats = [
      ['活跃自动任务', `${f.schedulesActive} 运行中`, `已完成 ${f.schedulesCompleted} · 暂停 ${f.schedulesPaused}`],
      ['待办事项', `${f.todosOpen} 未完成`, `已完成 ${f.todosDone}`],
      ['收藏箱条目', `${f.collectionsTotal} 条`, '用户主动收藏'],
      ['附件上传', `${f.uploadsCount} 个`, `占用 ${fmtBytes(f.uploadsBytes)}`],
    ];
    for (const [k, v, sub] of feats) {
      const item = el('div', 'dash-feature-item');
      item.append(el('span', 'dash-kv-k', k), el('strong', '', v), el('small', 'muted', sub));
      featStrip.append(item);
    }
    chartCard.append(featStrip);
    wrap.append(chartCard);

    // 6. Bottom 2-col: Top Users & Recent Failures
    const botGrid = el('section', 'dash-two-col');

    // Top 10 Users
    const topCard = el('article', 'dash-card');
    const topHead = el('div', 'dash-card-head');
    topHead.append(el('h3', '', '活跃用户排行（Top 10）'), el('span', 'muted', '按近 7 日消息排序 · 点击查会话'));
    topCard.append(topHead);
    if (!data.topUsers.length) {
      topCard.append(el('p', 'muted', '暂无用户数据'));
    } else {
      const list = el('div', 'dash-list');
      data.topUsers.forEach((tu, idx) => {
        const btn = el('button', 'dash-user-row');
        btn.type = 'button';
        btn.onclick = () => onOpenUser?.(tu);
        const left = el('div', 'dash-user-main');
        const nameRow = el('div', 'dash-user-name-row');
        nameRow.append(
          el('span', 'dash-rank', String(idx + 1)),
          el('strong', '', tu.username),
          el('span', `dash-pill harness-${tu.harness}`, tu.harness)
        );
        if (tu.role !== 'user') {
          nameRow.append(el('span', 'dash-pill role', tu.role === 'admin' ? '管理员' : '游客'));
        }
        const meta = el('small', 'muted', `最近活跃：${fmtTime(tu.lastUsedAt)}${tu.running ? ' · 正在回复' : ''}`);
        left.append(nameRow, meta);

        const right = el('div', 'dash-user-stats');
        right.append(
          el('span', `dash-dot ${tu.wechat.connected ? 'online' : 'offline'}`, tu.wechat.connected ? '在线' : '离线'),
          el('strong', '', `7日 ${tu.messages7d}`),
          el('small', 'muted', `总 ${tu.messageCount} · $${Number(tu.costTotalUsd ?? (Number(tu.creditsTotal || 0) / 1000)).toFixed(2)}`)
        );
        btn.append(left, right);
        list.append(btn);
      });
      topCard.append(list);
    }

    // Recent Failures
    const failCard = el('article', 'dash-card');
    const failHead = el('div', 'dash-card-head');
    failHead.append(
      el('h3', '', '最近异常记录'),
      el('span', `dash-tag tone-${data.recentFailures.length ? 'warn' : 'green'}`, data.recentFailures.length ? `${data.recentFailures.length} 条记录` : '近期无异常')
    );
    failCard.append(failHead);
    if (!data.recentFailures.length) {
      failCard.append(el('p', 'muted', '最近没有失败的任务或微信投递记录。'));
    } else {
      const list = el('div', 'dash-list');
      for (const item of data.recentFailures) {
        const row = el('div', 'dash-fail-row');
        const rHead = el('div', 'dash-fail-head');
        rHead.append(
          el('span', `dash-pill fail-${item.type}`, item.detail),
          el('strong', '', item.username),
          el('small', 'muted', fmtTime(item.at))
        );
        row.append(rHead, el('p', 'dash-fail-msg', item.error));
        list.append(row);
      }
      failCard.append(list);
    }

    botGrid.append(topCard, failCard);
    wrap.append(botGrid);

    // 7. User Feedbacks
    const feedbacks = data.recentFeedbacks || [];
    const fbCard = el('article', 'dash-card');
    const fbHead = el('div', 'dash-card-head');
    fbHead.append(
      el('h3', '', '用户反馈（/feedback）'),
      el('span', `dash-tag tone-${feedbacks.length ? 'green' : 'neutral'}`, `共 ${data.feedbacksTotal || feedbacks.length} 条`)
    );
    fbCard.append(fbHead);
    if (!feedbacks.length) {
      fbCard.append(el('p', 'muted', '暂无用户反馈记录，用户发送 /feedback 内容 后会实时推送至管理员微信并汇总在此。'));
    } else {
      const fbList = el('div', 'dash-list');
      for (const fb of feedbacks) {
        const row = el('button', 'dash-user-row dash-feedback-row');
        row.type = 'button';
        row.onclick = () => onOpenUser?.({ id: fb.user_id, username: fb.username });
        const main = el('div', 'dash-user-main');
        const head = el('div', 'dash-user-name-row');
        head.append(
          el('strong', '', fb.username),
          el('span', 'dash-pill', fb.source === 'wechat' ? '微信' : '网页')
        );
        if (fb.model) head.append(el('span', 'dash-pill model', `${fb.model}${fb.effort ? ` · ${fb.effort}` : ''}`));
        head.append(el('small', 'muted', fmtTime(fb.created_at)));
        const body = el('p', 'dash-fail-msg', fb.content);
        main.append(head, body);
        row.append(main);
        fbList.append(row);
      }
      fbCard.append(fbList);
    }
    wrap.append(fbCard);

    container.append(wrap);
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    render();
    try {
      data = await api('/admin/dashboard');
      lastError = '';
    } catch (error) {
      lastError = error.message || '加载失败';
    } finally {
      loading = false;
      render();
    }
  }

  function reset() {
    data = null;
    loading = false;
    lastError = '';
    container.replaceChildren();
  }

  function getState() {
    return { metric, tokenWindow };
  }

  function setState(next = {}) {
    let changed = false;
    if (next.metric && ['cost', 'messages', 'dau', 'uv', 'tokens'].includes(next.metric) && next.metric !== metric) {
      metric = next.metric;
      changed = true;
    }
    if (next.tokenWindow && ['total', '7d', 'today'].includes(next.tokenWindow) && next.tokenWindow !== tokenWindow) {
      tokenWindow = next.tokenWindow;
      changed = true;
    }
    if (changed && data) render();
  }

  return { refresh, render, reset, getState, setState, hasData: () => Boolean(data) };
}
