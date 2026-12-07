const dtFmt = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const timeFmt = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

const deliveryLabels = {
  sent: { text: '微信已接收', cls: 'tone-green' },
  pending: { text: '排队中', cls: 'tone-amber' },
  sending: { text: '发送中', cls: 'tone-amber' },
  failed: { text: '发送失败', cls: 'tone-red' },
  unknown: { text: '结果未确认', cls: 'tone-amber' },
  skipped: { text: '已跳过', cls: 'tone-neutral' },
};

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function fmtTime(iso) {
  return iso ? dtFmt.format(new Date(iso)) : '—';
}

function formatPreview(title, content) {
  const t = title.trim();
  const c = content.trim();
  if (!c) return t ? `【系统通知 · ${t}】\n\n（请输入正文内容）` : '【系统通知】\n\n（请输入正文内容）';
  return t ? `【系统通知 · ${t}】\n\n${c}` : `【系统通知】\n\n${c}`;
}

export function createAdminOps({ container, api, toast, newRequestId, onOpenUser }) {
  let users = [];
  let notices = [];
  let loading = false;
  let sending = false;
  let loadSeq = 0;
  let lastUpdated = null;
  let expandedNoticeId = null;
  let expandedDetail = null;
  let detailSeq = 0;

  let draft = {
    scope: 'user',
    targetUserId: '',
    userQuery: '',
    onlyConnected: false,
    title: '',
    content: '',
    requestId: newRequestId(),
    error: '',
  };

  function resetRequestId() {
    draft.requestId = newRequestId();
  }

  function sortedUsers() {
    return [...users].sort((a, b) => {
      const rank = u => (u.wechat?.connected ? 0 : u.wechat?.linked ? 1 : 2);
      const diff = rank(a) - rank(b);
      if (diff !== 0) return diff;
      return a.username.localeCompare(b.username, 'zh-CN');
    });
  }

  function userOptionLabel(u) {
    const role = u.role === 'admin' ? ' [管理员]' : u.role === 'guest' ? ' [游客]' : '';
    const wx = u.wechat?.connected ? '微信在线' : u.wechat?.linked ? '微信已绑定(离线)' : '未绑定微信';
    return `${u.username}${role} · ${wx}`;
  }

  function ensureSelectedUser() {
    if (draft.targetUserId && users.some(u => u.id === draft.targetUserId)) return;
    const list = sortedUsers();
    const preferred = list.find(u => u.wechat?.connected) || list.find(u => u.wechat?.linked) || list[0];
    draft.targetUserId = preferred?.id || '';
  }

  function targetCounts() {
    const total = users.length;
    const connected = users.filter(u => u.wechat?.connected).length;
    const linked = users.filter(u => u.wechat?.linked).length;
    const offlineLinked = Math.max(0, linked - connected);
    const unbound = Math.max(0, total - linked);
    return { total, connected, linked, offlineLinked, unbound };
  }

  function renderKpis() {
    const counts = targetCounts();
    const grid = el('div', 'dash-kpi-grid');
    const items = [
      { label: '全部用户', value: counts.total, sub: `注册 + 游客账号总计`, tone: 'neutral' },
      { label: '微信在线', value: counts.connected, badge: '实时送达', sub: '站内信发出后立即推送至微信', tone: counts.connected ? 'green' : 'neutral' },
      { label: '已绑定微信', value: counts.linked, sub: counts.offlineLinked ? `含 ${counts.offlineLinked} 人离线（重连后自动送达）` : `${counts.unbound} 人尚未绑定微信`, tone: counts.linked ? 'green' : 'neutral' },
      { label: '站内信记录', value: notices.length, sub: '支持单发与全量群发，自动留存审计', tone: 'neutral' },
    ];
    for (const item of items) {
      const card = el('article', `dash-kpi tone-${item.tone}`);
      const top = el('div', 'dash-kpi-top');
      top.append(el('span', 'dash-kpi-label', item.label));
      if (item.badge) top.append(el('span', `dash-tag tone-${item.tone}`, item.badge));
      card.append(top, el('strong', 'dash-kpi-value', String(item.value)), el('p', 'dash-kpi-sub', item.sub));
      grid.append(card);
    }
    return grid;
  }

  function renderComposer() {
    ensureSelectedUser();
    const counts = targetCounts();
    const card = el('section', 'dash-card ops-composer-card');
    const head = el('div', 'dash-card-head');
    head.append(el('h3', '', '发送站内信'), el('span', 'dash-muted', '直接推送至用户微信窗口，不消耗模型额度'));
    card.append(head);

    const form = el('form', 'ops-form');

    // Scope switcher
    const scopeRow = el('div', 'ops-field');
    scopeRow.append(el('span', 'ops-label', '发送对象'));
    const scopeTabs = el('div', 'dash-seg ops-scope-seg');
    for (const [value, label] of [['user', '单个用户'], ['all', '全部用户']]) {
      const btn = el('button', `dash-seg-btn${draft.scope === value ? ' active' : ''}`, label);
      btn.type = 'button';
      btn.disabled = sending;
      btn.onclick = () => {
        if (draft.scope === value) return;
        draft.scope = value;
        draft.error = '';
        resetRequestId();
        render();
      };
      scopeTabs.append(btn);
    }
    scopeRow.append(scopeTabs);
    form.append(scopeRow);

    if (draft.scope === 'user') {
      const userField = el('div', 'ops-field');
      userField.append(el('label', 'ops-label', '选择用户'));
      const search = el('input', 'ops-input');
      search.type = 'search';
      search.placeholder = '按用户名筛选…';
      search.value = draft.userQuery;
      search.disabled = sending;
      search.oninput = () => {
        draft.userQuery = search.value;
        updateUserSelect();
      };

      const select = el('select', 'ops-select');
      select.id = 'ops-target-user';
      select.disabled = sending;
      select.onchange = () => {
        draft.targetUserId = select.value;
        draft.error = '';
        resetRequestId();
        updateTargetHint();
      };

      const targetHint = el('p', 'ops-hint');

      function updateTargetHint() {
        const u = users.find(item => item.id === draft.targetUserId);
        if (!u) {
          targetHint.textContent = '暂无可选用户';
          targetHint.className = 'ops-hint is-warn';
        } else if (u.wechat?.connected) {
          targetHint.textContent = `用户「${u.username}」当前微信在线，发出后将立即投递。`;
          targetHint.className = 'ops-hint is-ok';
        } else if (u.wechat?.linked) {
          targetHint.textContent = `用户「${u.username}」已绑定微信但当前离线，将进入队列并在重连后送达。`;
          targetHint.className = 'ops-hint';
        } else {
          targetHint.textContent = `用户「${u.username}」尚未绑定微信，暂无法通过微信窗口发送。`;
          targetHint.className = 'ops-hint is-warn';
        }
      }

      function updateUserSelect() {
        const q = draft.userQuery.trim().toLocaleLowerCase();
        const filtered = sortedUsers().filter(u => !q || u.username.toLocaleLowerCase().includes(q));
        select.replaceChildren();
        if (!filtered.length) {
          const opt = el('option', '', '无匹配用户');
          opt.value = '';
          select.append(opt);
          draft.targetUserId = '';
        } else {
          if (!filtered.some(u => u.id === draft.targetUserId)) {
            draft.targetUserId = filtered[0].id;
          }
          for (const u of filtered) {
            const opt = el('option', '', userOptionLabel(u));
            opt.value = u.id;
            opt.selected = u.id === draft.targetUserId;
            select.append(opt);
          }
        }
        updateTargetHint();
      }

      updateUserSelect();
      userField.append(search, select, targetHint);
      form.append(userField);
    } else {
      const allBox = el('div', 'ops-broadcast-box');
      const checkLabel = el('label', 'check-label');
      const check = el('input');
      check.type = 'checkbox';
      check.id = 'ops-only-connected';
      check.checked = draft.onlyConnected;
      check.disabled = sending;
      check.onchange = () => {
        draft.onlyConnected = check.checked;
        draft.error = '';
        resetRequestId();
        render();
      };
      checkLabel.append(check, document.createTextNode('仅发送给当前微信在线的用户'));

      const reach = draft.onlyConnected ? counts.connected : counts.linked;
      const skipped = Math.max(0, counts.total - reach);
      const summary = el(
        'p',
        `ops-hint${reach > 0 ? ' is-ok' : ' is-warn'}`,
        draft.onlyConnected
          ? `将向 ${reach} 位当前微信在线用户发送，其余 ${skipped} 位（离线或未绑定）自动跳过。`
          : `将向 ${reach} 位已绑定微信用户发送（其中 ${counts.connected} 位在线，${counts.offlineLinked} 位离线待重连送达），另 ${counts.unbound} 位未绑定微信自动跳过。`
      );
      allBox.append(checkLabel, summary);
      form.append(allBox);
    }

    // Title
    const titleField = el('div', 'ops-field');
    const titleLabel = el('label', 'ops-label', '通知标题（可选）');
    titleLabel.htmlFor = 'ops-notice-title';
    const titleInput = el('input', 'ops-input');
    titleInput.id = 'ops-notice-title';
    titleInput.maxLength = 80;
    titleInput.placeholder = '例如：系统更新通知、功能上线提醒';
    titleInput.value = draft.title;
    titleInput.disabled = sending;
    titleField.append(titleLabel, titleInput);
    form.append(titleField);

    // Content
    const contentField = el('div', 'ops-field');
    const contentHead = el('div', 'ops-label-row');
    const contentLabel = el('label', 'ops-label', '站内信正文');
    contentLabel.htmlFor = 'ops-notice-content';
    const charCount = el('span', 'dash-muted', `${draft.content.trim().length} / 3000`);
    contentHead.append(contentLabel, charCount);
    const contentInput = el('textarea', 'ops-textarea');
    contentInput.id = 'ops-notice-content';
    contentInput.rows = 5;
    contentInput.maxLength = 3000;
    contentInput.required = true;
    contentInput.placeholder = '输入要通过微信消息窗口发送给用户的通知内容…';
    contentInput.value = draft.content;
    contentInput.disabled = sending;
    contentField.append(contentHead, contentInput);
    form.append(contentField);

    // Preview
    const previewBox = el('div', 'ops-preview');
    previewBox.append(el('span', 'ops-preview-label', '微信消息预览'));
    const previewBody = el('pre', 'ops-preview-body', formatPreview(draft.title, draft.content));
    previewBox.append(previewBody);
    form.append(previewBox);

    const syncPreview = () => {
      draft.title = titleInput.value;
      draft.content = contentInput.value;
      draft.error = '';
      resetRequestId();
      charCount.textContent = `${draft.content.trim().length} / 3000`;
      previewBody.textContent = formatPreview(draft.title, draft.content);
      if (!errEl.hidden) errEl.hidden = true;
    };
    titleInput.oninput = syncPreview;
    contentInput.oninput = syncPreview;

    const errEl = el('p', 'error', draft.error || '');
    errEl.role = 'alert';
    errEl.hidden = !draft.error;
    form.append(errEl);

    const actions = el('div', 'ops-actions');
    const submitBtn = el(
      'button',
      'primary',
      sending ? '正在发送…' : draft.scope === 'all' ? '发送给全部目标用户' : '发送给该用户'
    );
    submitBtn.id = 'ops-send-submit';
    submitBtn.type = 'submit';
    submitBtn.disabled = sending;
    actions.append(submitBtn);
    form.append(actions);

    form.onsubmit = async e => {
      e.preventDefault();
      if (sending) return;
      const content = contentInput.value.trim();
      const title = titleInput.value.trim();
      if (!content) {
        draft.error = '请输入站内信正文';
        errEl.textContent = draft.error;
        errEl.hidden = false;
        return;
      }
      if (draft.scope === 'user' && !draft.targetUserId) {
        draft.error = '请选择目标用户';
        errEl.textContent = draft.error;
        errEl.hidden = false;
        return;
      }
      if (draft.scope === 'all') {
        const reach = draft.onlyConnected ? counts.connected : counts.linked;
        if (!reach) {
          draft.error = draft.onlyConnected ? '当前没有微信在线的目标用户' : '当前没有已绑定微信的目标用户';
          errEl.textContent = draft.error;
          errEl.hidden = false;
          return;
        }
        if (!confirm(`确定要向 ${reach} 位用户发送微信站内信吗？发送后无法撤回。`)) return;
      }

      sending = true;
      draft.error = '';
      render();
      try {
        const payload = {
          requestId: draft.requestId,
          scope: draft.scope,
          title,
          content,
          ...(draft.scope === 'user' ? { targetUserId: draft.targetUserId } : { onlyConnected: draft.onlyConnected }),
        };
        const res = await api('/admin/notices', payload);
        draft.title = '';
        draft.content = '';
        draft.error = '';
        resetRequestId();
        expandedNoticeId = res.notice.id;
        expandedDetail = res.notice;
        toast(
          res.notice.scope === 'all'
            ? `已入队群发站内信（目标 ${res.notice.stats.queued} 人，跳过 ${res.notice.stats.skipped} 人）`
            : `已向 ${res.notice.targetUsername || '用户'} 发送站内信`
        );
        await refresh();
      } catch (error) {
        draft.error = error.message;
        if (error.status && error.status < 500) resetRequestId();
      } finally {
        sending = false;
        render();
      }
    };

    card.append(form);
    return card;
  }

  async function toggleDetail(id) {
    if (expandedNoticeId === id) {
      expandedNoticeId = null;
      expandedDetail = null;
      render();
      return;
    }
    expandedNoticeId = id;
    expandedDetail = null;
    const seq = ++detailSeq;
    render();
    try {
      const res = await api(`/admin/notices/${id}`);
      if (seq !== detailSeq || expandedNoticeId !== id) return;
      expandedDetail = res.notice;
      render();
    } catch (error) {
      if (seq === detailSeq) toast(error.message);
    }
  }

  function renderHistory() {
    const card = el('section', 'dash-card ops-history-card');
    const head = el('div', 'dash-card-head');
    head.append(el('h3', '', '发送记录'), el('span', 'dash-muted', `最近 ${notices.length} 条 · 点击查看投递明细`));
    card.append(head);

    if (!notices.length) {
      card.append(el('p', 'dash-empty', '还没有发送过站内信'));
      return card;
    }

    const list = el('div', 'dash-list ops-notice-list');
    for (const n of notices) {
      const wrap = el('article', `ops-notice-item${expandedNoticeId === n.id ? ' is-open' : ''}`);
      const btn = el('button', 'ops-notice-summary');
      btn.type = 'button';
      btn.onclick = () => void toggleDetail(n.id);

      const top = el('div', 'ops-notice-top');
      top.append(
        el('span', `dash-pill ${n.scope === 'all' ? 'ops-scope-all' : 'ops-scope-user'}`, n.scope === 'all' ? '全部用户' : `@${n.targetUsername || '单用户'}`),
        el('strong', 'ops-notice-title', n.title || n.content.slice(0, 36)),
        el('small', 'dash-muted', fmtTime(n.createdAt))
      );

      const preview = el('p', 'ops-notice-excerpt', n.content.length > 90 ? n.content.slice(0, 90) + '…' : n.content);

      const badges = el('div', 'ops-stat-pills');
      const s = n.stats;
      if (s.sent) badges.append(el('span', 'dash-tag tone-green', `已送达 ${s.sent}`));
      if (s.pending + s.sending) badges.append(el('span', 'dash-tag tone-amber', `待投递 ${s.pending + s.sending}`));
      if (s.failed) badges.append(el('span', 'dash-tag tone-red', `失败 ${s.failed}`));
      if (s.unknown) badges.append(el('span', 'dash-tag tone-amber', `未确认 ${s.unknown}`));
      if (s.skipped) badges.append(el('span', 'dash-tag tone-neutral', `跳过 ${s.skipped}`));

      btn.append(top, preview, badges);
      wrap.append(btn);

      if (expandedNoticeId === n.id) {
        const detail = el('div', 'ops-notice-detail');
        if (!expandedDetail || expandedDetail.id !== n.id) {
          detail.append(el('p', 'dash-muted', '正在加载投递明细…'));
        } else {
          const full = el('pre', 'ops-detail-text', expandedDetail.formattedText);
          detail.append(full);
          const recList = el('div', 'ops-recipient-list');
          for (const r of expandedDetail.recipients || []) {
            const row = el('div', 'ops-recipient-row');
            const left = el('div', 'ops-recipient-main');
            const nameBtn = el('button', 'text-button ops-recipient-name', r.username);
            nameBtn.type = 'button';
            nameBtn.onclick = () => onOpenUser?.({ id: r.userId, username: r.username, assistantId: r.assistantId });
            left.append(nameBtn);
            if (r.reason) left.append(el('span', 'ops-recipient-reason', r.reason));
            const badgeInfo = deliveryLabels[r.status] || { text: r.status, cls: 'tone-neutral' };
            row.append(left, el('span', `dash-tag ${badgeInfo.cls}`, badgeInfo.text));
            recList.append(row);
          }
          detail.append(recList);
        }
        wrap.append(detail);
      }

      list.append(wrap);
    }

    card.append(list);
    return card;
  }

  function render() {
    if (!container) return;
    const root = el('div', 'dash-root ops-root');

    const header = el('div', 'dash-header');
    const titleBox = el('div');
    titleBox.append(el('p', 'eyebrow', 'ADMIN OPERATIONS'));
    titleBox.append(el('h2', '', '运营平台 · 微信站内信'));
    const actions = el('div', 'dash-actions');
    actions.append(el('span', 'dash-updated', lastUpdated ? `更新于 ${timeFmt.format(lastUpdated)}` : '加载中…'));
    const refreshBtn = el('button', 'secondary', loading ? '刷新中…' : '刷新');
    refreshBtn.type = 'button';
    refreshBtn.disabled = loading;
    refreshBtn.onclick = () => void refresh();
    actions.append(refreshBtn);
    header.append(titleBox, actions);
    root.append(header);

    root.append(renderKpis());

    const grid = el('div', 'dash-two-col ops-grid');
    grid.append(renderComposer(), renderHistory());
    root.append(grid);

    container.replaceChildren(root);
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    const seq = ++loadSeq;
    render();
    try {
      const [usersRes, noticesRes] = await Promise.all([api('/admin/users'), api('/admin/notices')]);
      if (seq !== loadSeq) return;
      users = usersRes.users || [];
      notices = noticesRes.notices || [];
      lastUpdated = new Date();
      if (expandedNoticeId && notices.some(n => n.id === expandedNoticeId)) {
        try {
          const detailRes = await api(`/admin/notices/${expandedNoticeId}`);
          if (seq === loadSeq) expandedDetail = detailRes.notice;
        } catch { /* Keep previous detail snapshot. */ }
      }
    } catch (error) {
      if (seq === loadSeq) toast(error.message);
    } finally {
      if (seq === loadSeq) {
        loading = false;
        render();
      }
    }
  }

  function preselectUser(targetUserId) {
    draft.scope = 'user';
    draft.targetUserId = targetUserId || '';
    draft.userQuery = '';
    draft.error = '';
    resetRequestId();
  }

  function reset() {
    loadSeq++;
    detailSeq++;
    users = [];
    notices = [];
    loading = false;
    sending = false;
    lastUpdated = null;
    expandedNoticeId = null;
    expandedDetail = null;
    draft = {
      scope: 'user',
      targetUserId: '',
      userQuery: '',
      onlyConnected: false,
      title: '',
      content: '',
      requestId: newRequestId(),
      error: '',
    };
    if (container) container.replaceChildren();
  }

  return { refresh, preselectUser, reset };
}
