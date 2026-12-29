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
  const values = daily.map(d => (metric === 'dau' ? d.activeUsers : metric === 'uv' ? (d.visitors || 0) : metric === 'tokens' ? (d.totalTokens || 0) : d.userMessages));
  const maxVal = Math.max(1, ...values);
  const labelMap = { dau: '近14天活跃用户趋势', uv: '近14天网页访客 UV 趋势', tokens: '近14天 Token 用量趋势', messages: '近14天用户消息量趋势' };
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
    const titleText = metric === 'tokens'
      ? `${d.day}${isToday ? '（今天）' : ''} · Token ${(d.totalTokens || 0).toLocaleString('zh-CN')}（输入 ${(d.inputTokens || 0).toLocaleString('zh-CN')} / 缓存 ${(d.cachedReadTokens || 0).toLocaleString('zh-CN')} / 输出 ${(d.outputTokens || 0).toLocaleString('zh-CN')}）`
      : metric === 'uv'
        ? `${d.day}${isToday ? '（今天）' : ''} · 网页访客 ${d.visitors || 0} UV · 页面访问 ${d.pageViews || 0} PV`
        : `${d.day}${isToday ? '（今天）' : ''} · 用户消息 ${d.userMessages} 条 · 助手回复 ${d.assistantMessages} 条 · 活跃用户 ${d.activeUsers} 人 · 访客 ${d.visitors || 0} UV · Token ${fmtTokens(d.totalTokens || 0)}`;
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
      grp.append(svgEl('text', {
        x: (x + barW / 2).toFixed(1),
        y: (y - 6).toFixed(1),
        'text-anchor': 'middle',
        class: `dash-chart-val${isPeak || isToday ? ' is-strong' : ''}`,
      }, metric === 'tokens' ? fmtTokens(val) : String(val)));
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

export function createAdminDashboard({ container, api, onOpenUser, onStateChange }) {
  let data = null;
  let loading = false;
  let metric = 'messages';
  let tokenWindow = 'today';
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
      el('h3', '', '用户点数与 Token 排行'),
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

    // 3b. Commercialization, Top-up Liability, Referrals & Actionable Cohorts
    if (data.commercial) {
      const com = data.commercial;
      const liab = com.liability || {};
      const ref = com.referrals || {};
      const coh = com.cohorts || {};
      const comGrid = el('section', 'dash-two-col');

      const comCard = el('article', 'dash-card');
      const comHead = el('div', 'dash-card-head');
      comHead.append(
        el('h3', '', '商业化与加油包负债监控'),
        el('span', `dash-tag ${Number(liab.unspentTopupUsd || 0) > 200 ? 'tone-warn' : 'tone-green'}`, `未兑付加油包 $${Number(liab.unspentTopupUsd || 0).toFixed(2)}`)
      );
      const comKv = el('div', 'dash-kv-list');
      addKv(comKv, '活跃月卡总数', `${liab.activeMembers || 0} 人（Pro ${liab.activeProMembers || 0} · Max ${liab.activeMaxMembers || 0}）`);
      addKv(comKv, '永久加油包持有人 / 未兑付余额', `${liab.topupHolders || 0} 人 · $${Number(liab.unspentTopupUsd || 0).toFixed(2)}（已消耗 $${Number(liab.totalTopupSpentUsd || 0).toFixed(2)}）`);
      addKv(comKv, '卡密库存与核销', `可用 ${com.redeemStats?.active || 0} 张 · 已核销 ${com.redeemStats?.used || 0} 张`);
      addKv(comKv, '老带新裂变战绩', `总邀请 ${ref.totalInvited || 0} 人 · 已发奖 ${ref.rewardedCount || 0} 人 · 发放 $${Number(ref.totalRewardUsd || 0).toFixed(2)} + ${ref.totalTrialDays || 0} 天体验`);
      comCard.append(comHead, comKv);

      const cohCard = el('article', 'dash-card');
      const cohHead = el('div', 'dash-card-head');
      cohHead.append(
        el('h3', '', '可运营预警人群（去运营平台定向触达）'),
        el('span', 'dash-tag tone-neutral', '实时计算')
      );
      const cohKv = el('div', 'dash-kv-list');
      addKv(cohKv, '高意向免费用户（日额≥70% 或周聊≥10轮）', `${coh.highIntentFreeCount || 0} 人${coh.highIntentFree?.length ? '：' + coh.highIntentFree.slice(0, 4).map(x => x.username).join('、') : ''}`);
      addKv(cohKv, '3 天内即将到期月卡用户', `${coh.expiringSoonCount || 0} 人${coh.expiringSoon?.length ? '：' + coh.expiringSoon.slice(0, 4).map(x => `${x.username}(${x.remainingDays}天)`).join('、') : ''}`);
      addKv(cohKv, '7 天沉默已绑邮箱可唤醒用户', `${coh.inactive7dCount || 0} 人${coh.inactive7d?.length ? '：' + coh.inactive7d.slice(0, 4).map(x => x.username).join('、') : ''}`);
      cohCard.append(cohHead, cohKv);

      comGrid.append(comCard, cohCard);
      wrap.append(comGrid);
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
    const peakDay = data.daily.reduce((best, d) => (d.userMessages > (best?.userMessages || -1) ? d : best), null);
    const peakTokenDay = data.daily.reduce((best, d) => ((d.totalTokens || 0) > (best?.totalTokens || -1) ? d : best), null);
    const chartTitleBox = el('div');
    chartTitleBox.append(
      el('h3', '', '近 14 天活跃与 Token 趋势（北京时间）'),
      el('p', 'dash-card-sub', metric === 'tokens'
        ? `14 日累计 Token ${fmtTokens(total14Tokens)}（${total14Tokens.toLocaleString('zh-CN')}）${peakTokenDay && peakTokenDay.totalTokens > 0 ? ` · 峰值 ${peakTokenDay.day.slice(5)}（${fmtTokens(peakTokenDay.totalTokens)}）` : ''}`
        : metric === 'uv'
          ? `14 日网页独立访客 ${tr.last14dUv} UV · 14 日总访问 ${data.daily.reduce((s, x) => s + (x.pageViews || 0), 0)} PV · 移动端占比 ${tr.mobileSharePct}%`
          : `14 日累计用户输入 ${total14Msgs} 条 · Token ${fmtTokens(total14Tokens)}${peakDay && peakDay.userMessages > 0 ? ` · 峰值 ${peakDay.day.slice(5)}（${peakDay.userMessages} 条 / ${peakDay.activeUsers} 人）` : ''}`)
    );
    const switcher = el('div', 'dash-switch');
    for (const [key, label] of [['messages', '每日消息'], ['dau', '每日活跃人数'], ['uv', '每日访客 UV'], ['tokens', '每日 Token']]) {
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
          el('small', 'muted', `总 ${tu.messageCount} · ${Number(tu.creditsTotal || 0).toLocaleString('zh-CN')} 点`)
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
    if (next.metric && ['messages', 'dau', 'uv', 'tokens'].includes(next.metric) && next.metric !== metric) {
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
