const dtFmt = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const timeFmt = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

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

function fmtSize(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatPreviewText(title = '', content = '') {
  const t = title.trim();
  const c = content.trim();
  if (t && c) return `【系统通知 · ${t}】\n\n${c}`;
  if (c) return `【系统通知】\n\n${c}`;
  if (t) return `【系统通知 · ${t}】`;
  return '';
}

function imageUrl(id) {
  return `/api/admin/notices/images/${encodeURIComponent(id)}`;
}

const OPS_TEMPLATES = {
  pricing_upgrade: {
    label: '资费升级公告',
    title: 'ClawBot 全新美元按量计费与三档套餐上线',
    content: '您好！ClawBot 现已全面升级为按 OpenRouter 官方美元单价透明计费：\n\n• 免费版 Free：每日 $1.00 免费额度（每天 00:00 重置），畅用 GPT-6 Luna\n• 标准月卡 Pro（¥29 / 30天）：每周 $20 美元额度，解锁 Luna / Terra / Sol 三模型\n• 旗舰月卡 Max（¥60 / 30天）：每周 $50 美元额度，全模型解锁含 GPT-6.3 Astra\n• 永久加油包（¥15 得 $15）：永不过期，周期额度用完后自动抵扣\n\n发送 /pay 查看闲鱼 24 小时自动发码入口，发送 /invite 邀请好友还能免费领 +$3.00 永久加油包！',
  },
  expiry_renew: {
    label: '月卡到期续费',
    title: '月卡即将到期，无缝续期提醒',
    content: '您好！您的 ClawBot 月卡即将在 3 天内到期。\n\n到期后将回落至免费版（每日 $1.00，仅限 GPT-6 Luna）。如需保留每周大额度与高阶模型权限，可在闲鱼拍下 Pro（¥29）或 Max（¥60）兑换码后直接回复 /redeem 兑换码，有效期自动顺延叠加。',
  },
  bind_email: {
    label: '绑定邮箱引导',
    title: '建议绑定邮箱：接收周报与到期提醒',
    content: '您好！检测到您的账号尚未绑定邮箱。\n\n绑定邮箱后可开启：1）月卡到期前自动提醒，避免中断使用；2）每周一发送 AI 使用周报；3）账号密码找回保障。\n\n登录工作台右上角「账号设置」即可 10 秒完成绑定。',
  },
  invite_campaign: {
    label: '老带新邀请有奖',
    title: '邀请好友用 ClawBot，各得福利',
    content: '您好！ClawBot「老带新」奖励已上线：\n\n发送 /invite 获取您的专属邀请码/链接分享给好友；好友注册并绑定微信后：\n• 好友立得 3 天标准月卡 Pro 免费体验\n• 您立得 +$3.00 永久加油包（永不过期，每月最高可领 $30）\n\n快回复 /invite 生成您的专属邀请链接吧！',
  },
};

export function createAdminOps({ container, api, toast, newRequestId, onOpenUser }) {
  let users = [];
  let notices = [];
  let loading = false;
  let sending = false;
  let uploadingCount = 0;
  let loadSeq = 0;
  let lastUpdated = null;
  let expandedNoticeId = null;
  let expandedDetail = null;
  let detailSeq = 0;
  let historyFilter = 'all'; // 'all' | 'user' | 'all-scope'
  let recipientFilter = 'all'; // 'all' | 'sent' | 'pending' | 'failed' | 'skipped'
  let userPickerFilter = 'active'; // 'active' | 'all' | 'connected' | 'linked'

  let draft = {
    scope: 'user',
    segment: 'all',
    sendEmail: false,
    targetUserId: '',
    userQuery: '',
    onlyConnected: false,
    title: '',
    content: '',
    images: [], // [{ id, name, mime, size }]
    requestId: newRequestId(),
    error: '',
  };

  function resetRequestId() {
    draft.requestId = newRequestId();
  }

  function sortedUsers() {
    return [...users].sort((a, b) => {
      const rank = u => {
        const activeBase = u.active24h ? 0 : 3;
        const wxRank = u.wechat?.connected ? 0 : u.wechat?.linked ? 1 : 2;
        return activeBase + wxRank;
      };
      const diff = rank(a) - rank(b);
      if (diff !== 0) return diff;
      return a.username.localeCompare(b.username, 'zh-CN');
    });
  }

  function ensureSelectedUser() {
    if (draft.targetUserId && users.some(u => u.id === draft.targetUserId)) return;
    const list = sortedUsers();
    const preferred = list.find(u => u.active24h && u.wechat?.connected)
      || list.find(u => u.active24h && u.wechat?.linked)
      || list.find(u => u.active24h)
      || list[0];
    draft.targetUserId = preferred?.id || '';
  }

  function filterSegmentUsers(seg) {
    const now = Date.now();
    return users.filter(u => {
      if (u.role === 'admin') return false;
      if (seg === 'free') return !u.wallet?.active;
      if (seg === 'member') return Boolean(u.wallet?.active);
      if (seg === 'expiring_soon') return Boolean(u.wallet?.expiringSoon);
      if (seg === 'unbound_email') return u.role === 'user' && !u.email;
      if (seg === 'inactive_7d') return Boolean(u.lastUsedAt && (now - Date.parse(u.lastUsedAt)) >= 7 * 86400000);
      return true;
    });
  }

  function segmentCounts(seg = draft.segment || 'all') {
    const list = filterSegmentUsers(seg);
    const total = list.length;
    const activeConnected = list.filter(u => u.active24h && u.wechat?.connected).length;
    const activeLinked = list.filter(u => u.active24h && u.wechat?.linked).length;
    const emailBound = list.filter(u => Boolean(u.email)).length;
    return { total, activeConnected, activeLinked, activeOfflineLinked: Math.max(0, activeLinked - activeConnected), emailBound };
  }

  function targetCounts() {
    const total = users.length;
    const active = users.filter(u => u.active24h).length;
    const activeConnected = users.filter(u => u.active24h && u.wechat?.connected).length;
    const activeLinked = users.filter(u => u.active24h && u.wechat?.linked).length;
    const activeOfflineLinked = Math.max(0, activeLinked - activeConnected);
    const connected = users.filter(u => u.wechat?.connected).length;
    const linked = users.filter(u => u.wechat?.linked).length;
    const offlineLinked = Math.max(0, linked - connected);
    const unbound = Math.max(0, total - linked);
    const inactive = Math.max(0, total - active);
    return {
      total,
      active,
      activeConnected,
      activeLinked,
      activeOfflineLinked,
      connected,
      linked,
      offlineLinked,
      unbound,
      inactive,
    };
  }

  function openLightbox(src, caption) {
    let dialog = document.getElementById('ops-lightbox');
    if (!dialog) {
      dialog = el('dialog', 'ops-lightbox');
      dialog.id = 'ops-lightbox';
      dialog.onclick = e => { if (e.target === dialog) dialog.close(); };
      document.body.append(dialog);
    }
    const inner = el('div', 'ops-lightbox-inner');
    const bar = el('div', 'ops-lightbox-bar');
    bar.append(el('span', 'ops-lightbox-caption', caption || '图片预览'));
    const closeBtn = el('button', 'icon', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭预览');
    closeBtn.onclick = () => dialog.close();
    bar.append(closeBtn);
    const img = el('img', 'ops-lightbox-img');
    img.src = src;
    img.alt = caption || '图片预览';
    inner.append(bar, img);
    dialog.replaceChildren(inner);
    if (!dialog.open) dialog.showModal();
  }

  async function uploadImageFiles(fileList) {
    const files = [...(fileList || [])].filter(Boolean);
    if (!files.length) return;
    const available = MAX_IMAGES - draft.images.length;
    if (available <= 0) {
      toast(`每条站内信最多附带 ${MAX_IMAGES} 张图片`);
      return;
    }
    const selected = files.slice(0, available);
    if (files.length > available) {
      toast(`最多只能附带 ${MAX_IMAGES} 张图片，已选择前 ${available} 张`);
    }

    for (const file of selected) {
      if (file.type && !ALLOWED_IMAGE_TYPES.has(file.type)) {
        toast(`「${file.name || '图片'}」格式不支持，请使用 PNG、JPG、GIF 或 WebP`);
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        toast(`「${file.name || '图片'}」超过 20 MB 上限`);
        continue;
      }
      const totalBytes = draft.images.reduce((sum, img) => sum + (img.size || 0), 0) + file.size;
      if (totalBytes > MAX_IMAGE_BYTES) {
        toast('单条站内信图片总大小不能超过 20 MB');
        continue;
      }

      const fallbackExt = file.type === 'image/jpeg' ? 'jpg' : file.type === 'image/gif' ? 'gif' : file.type === 'image/webp' ? 'webp' : 'png';
      const filename = (file.name && file.name.trim()) ? file.name.trim() : `notice-${Date.now()}.${fallbackExt}`;

      uploadingCount++;
      draft.error = '';
      render();
      try {
        const res = await fetch(`/api/admin/notices/images?name=${encodeURIComponent(filename)}`, {
          method: 'POST',
          headers: {
            'X-Wxbot-Platform': '1',
            'Content-Type': file.type || 'application/octet-stream',
          },
          body: file,
          signal: AbortSignal.timeout(30000),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '图片上传失败');
        draft.images.push(data.image);
        resetRequestId();
      } catch (error) {
        toast(`图片上传失败：${error.message}`);
      } finally {
        uploadingCount = Math.max(0, uploadingCount - 1);
        render();
      }
    }
  }

  function renderKpis() {
    const counts = targetCounts();
    const grid = el('div', 'dash-kpi-grid ops-kpi-grid');
    const items = [
      { label: '平台用户', value: counts.total, sub: `含 ${counts.inactive} 人近 24h 非活跃`, tone: 'neutral' },
      { label: '24h 活跃用户', value: counts.active, badge: '仅限发送', sub: `${counts.activeLinked} 人已绑微信（${counts.activeConnected} 人在线）`, tone: counts.active ? 'green' : 'neutral' },
      { label: '微信在线', value: counts.connected, badge: '立即送达', sub: `活跃在线 ${counts.activeConnected} 人 · 已绑定共 ${counts.linked} 人`, tone: counts.activeConnected ? 'green' : 'neutral' },
      { label: '站内信记录', value: notices.length, sub: '支持图文与单发 / 群发追踪', tone: 'neutral' },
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

  function renderPreview(previewContainer) {
    previewContainer.replaceChildren();
    const header = el('div', 'ops-preview-bar');
    header.append(
      el('span', 'ops-preview-label', '微信窗口效果预览'),
      el('span', 'dash-muted', draft.images.length ? `文字 + ${draft.images.length} 张图片` : '纯文字')
    );

    const canvas = el('div', 'ops-wechat-canvas');
    const text = formatPreviewText(draft.title, draft.content);
    const hasContent = Boolean(text || draft.images.length);

    if (!hasContent) {
      canvas.append(el('p', 'ops-wechat-empty', '在上方输入通知正文或添加图片，此处实时预览用户微信内收到的样式。'));
    } else {
      if (text) {
        const row = el('div', 'ops-wx-row');
        row.append(el('span', 'ops-wx-avatar', '助'));
        const bubble = el('div', 'ops-wx-bubble');
        bubble.textContent = text;
        row.append(bubble);
        canvas.append(row);
      }
      for (const img of draft.images) {
        const row = el('div', 'ops-wx-row');
        row.append(el('span', 'ops-wx-avatar', '助'));
        const imgBubble = el('button', 'ops-wx-img-bubble');
        imgBubble.type = 'button';
        imgBubble.title = `点击查看大图：${img.name}`;
        imgBubble.onclick = () => openLightbox(imageUrl(img.id), img.name);
        const pic = el('img', 'ops-wx-img');
        pic.src = imageUrl(img.id);
        pic.alt = img.name;
        imgBubble.append(pic);
        row.append(imgBubble);
        canvas.append(row);
      }
    }
    previewContainer.append(header, canvas);
  }

  function renderComposer() {
    ensureSelectedUser();
    const counts = targetCounts();
    const card = el('section', 'dash-card ops-composer-card');

    const head = el('div', 'dash-card-head');
    head.append(el('h3', '', '发送微信站内信'), el('span', 'dash-muted', '仅限近 24h 活跃用户 · 直达微信窗口 · 优先于免打扰 · 零模型消耗'));
    card.append(head);

    const form = el('form', 'ops-form');

    // Step 1: Target scope
    const scopeRow = el('div', 'ops-field');
    scopeRow.append(el('span', 'ops-label', '1. 选择发送对象（仅限近 24 小时发过消息的活跃用户）'));
    const scopeTabs = el('div', 'ops-scope-tabs');
    for (const [value, label, badge] of [
      ['user', '单个活跃用户', '精准触达'],
      ['all', '全部活跃用户', `${draft.onlyConnected ? counts.activeConnected : counts.activeLinked} 人可达`],
    ]) {
      const btn = el('button', `ops-scope-card${draft.scope === value ? ' active' : ''}`);
      btn.type = 'button';
      btn.disabled = sending;
      btn.append(el('strong', '', label), el('span', 'ops-scope-sub', badge));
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

    // Target picker / broadcast summary
    const footerSummary = el('span', 'ops-footer-summary');

    function updateFooterSummary() {
      const parts = [];
      if (draft.scope === 'user') {
        const u = users.find(item => item.id === draft.targetUserId);
        parts.push(u ? `收件人：${u.username}` : '未选择用户');
      } else {
        const reach = draft.onlyConnected ? counts.activeConnected : counts.activeLinked;
        parts.push(`群发 ${reach} 位活跃用户`);
      }
      const hasText = Boolean(formatPreviewText(draft.title, draft.content));
      if (hasText && draft.images.length) parts.push(`图文（${draft.images.length} 图）`);
      else if (draft.images.length) parts.push(`纯图（${draft.images.length} 张）`);
      else if (hasText) parts.push('纯文字');
      footerSummary.textContent = parts.join(' · ');
    }

    if (draft.scope === 'user') {
      const pickerBox = el('div', 'ops-user-picker');
      const pickerTop = el('div', 'ops-picker-top');
      const search = el('input', 'ops-input ops-picker-search');
      search.type = 'search';
      search.placeholder = '按用户名搜索…';
      search.value = draft.userQuery;
      search.disabled = sending;

      const filterPills = el('div', 'ops-mini-pills');
      for (const [val, text] of [['active', '24h活跃'], ['all', '全部'], ['connected', '在线'], ['linked', '已绑定']]) {
        const b = el('button', `ops-mini-pill${userPickerFilter === val ? ' active' : ''}`, text);
        b.type = 'button';
        b.onclick = () => {
          userPickerFilter = val;
          for (const sib of filterPills.children) sib.classList.toggle('active', sib === b);
          renderUserRows();
        };
        filterPills.append(b);
      }
      pickerTop.append(search, filterPills);

      const userListEl = el('div', 'ops-user-list');
      const selectedHint = el('p', 'ops-hint');

      function updateSelectedHint() {
        const u = users.find(item => item.id === draft.targetUserId);
        if (!u) {
          selectedHint.textContent = '请从上方列表选择一位近 24 小时活跃用户';
          selectedHint.className = 'ops-hint is-warn';
        } else if (!u.wechat?.linked) {
          selectedHint.textContent = `已选「${u.username}」· 尚未绑定微信，暂不可发送`;
          selectedHint.className = 'ops-hint is-warn';
        } else if (!u.active24h) {
          selectedHint.textContent = `已选「${u.username}」· 近 24 小时未发过消息（非活跃用户），运营平台不可发送`;
          selectedHint.className = 'ops-hint is-warn';
        } else if (u.wechat?.connected) {
          selectedHint.textContent = `已选「${u.username}」· 近 24h 活跃且微信在线，发出后立即送达`;
          selectedHint.className = 'ops-hint is-ok';
        } else {
          selectedHint.textContent = `已选「${u.username}」· 近 24h 活跃，微信当前离线，将排队待重连送达`;
          selectedHint.className = 'ops-hint';
        }
        updateFooterSummary();
      }

      function renderUserRows() {
        const q = draft.userQuery.trim().toLocaleLowerCase();
        const filtered = sortedUsers().filter(u => {
          if (q && !u.username.toLocaleLowerCase().includes(q)) return false;
          if (userPickerFilter === 'active' && !u.active24h) return false;
          if (userPickerFilter === 'connected' && !u.wechat?.connected) return false;
          if (userPickerFilter === 'linked' && !u.wechat?.linked) return false;
          return true;
        });
        userListEl.replaceChildren();
        if (!filtered.length) {
          userListEl.append(el('p', 'ops-user-empty', userPickerFilter === 'active' ? '当前没有近 24 小时活跃用户' : '没有匹配的用户'));
          updateSelectedHint();
          return;
        }
        for (const u of filtered) {
          const isSelected = u.id === draft.targetUserId;
          const eligible = Boolean(u.active24h && u.wechat?.linked);
          const row = el('button', `ops-user-option${isSelected ? ' selected' : ''}${!eligible ? ' is-unbound' : ''}`);
          row.type = 'button';
          row.disabled = sending;
          row.dataset.id = u.id;
          const avatar = el('span', 'ops-user-avatar', u.role === 'guest' ? '客' : (u.username[0] || 'U').toUpperCase());
          const info = el('span', 'ops-user-info');
          const nameLine = el('span', 'ops-user-name-line');
          nameLine.append(el('strong', '', u.username));
          if (u.wallet?.active) {
            const mb = el('small', 'member-badge', '月卡');
            mb.title = u.wallet.planExpiresLabel ? `月卡有效，剩余 ${u.wallet.remainingDays} 天（到期：${u.wallet.planExpiresLabel}）` : `月卡有效，剩余 ${u.wallet.remainingDays} 天`;
            nameLine.append(mb);
          }
          if (u.role === 'admin') nameLine.append(el('small', 'dash-pill role', '管理员'));
          if (u.role === 'guest') nameLine.append(el('small', 'dash-pill harness-codex', '游客'));
          info.append(nameLine);

          const statusCls = u.wechat?.connected ? 'tone-green' : u.wechat?.linked ? 'tone-amber' : 'tone-neutral';
          const statusTxt = u.wechat?.connected ? '微信在线' : u.wechat?.linked ? '离线已绑定' : '未绑定微信';
          const right = el('span', 'ops-user-right');
          right.append(
            el('span', `dash-tag ${u.active24h ? 'tone-green' : 'tone-neutral'}`, u.active24h ? '24h活跃' : '非活跃'),
            el('span', `dash-tag ${statusCls}`, statusTxt)
          );
          if (isSelected) right.append(el('span', 'ops-check-mark', '✓'));

          row.append(avatar, info, right);
          row.onclick = () => {
            draft.targetUserId = u.id;
            draft.error = '';
            resetRequestId();
            renderUserRows();
            updateSelectedHint();
          };
          userListEl.append(row);
        }
        updateSelectedHint();
      }

      search.oninput = () => {
        draft.userQuery = search.value;
        renderUserRows();
      };

      renderUserRows();
      pickerBox.append(pickerTop, userListEl, selectedHint);
      form.append(pickerBox);
    } else {
      const allBox = el('div', 'ops-broadcast-box');
      const total = Math.max(1, counts.total);
      const skippedCount = Math.max(0, counts.total - (draft.onlyConnected ? counts.activeConnected : counts.activeLinked));
      const bar = el('div', 'ops-reach-bar');
      if (counts.activeConnected) {
        const seg = el('span', 'ops-reach-seg is-online');
        seg.style.width = `${(counts.activeConnected / total) * 100}%`;
        seg.title = `24h 活跃且在线 ${counts.activeConnected} 人`;
        bar.append(seg);
      }
      if (counts.activeOfflineLinked) {
        const seg = el('span', `ops-reach-seg is-offline${draft.onlyConnected ? ' is-muted' : ''}`);
        seg.style.width = `${(counts.activeOfflineLinked / total) * 100}%`;
        seg.title = `24h 活跃离线已绑定 ${counts.activeOfflineLinked} 人`;
        bar.append(seg);
      }
      if (skippedCount) {
        const seg = el('span', 'ops-reach-seg is-unbound');
        seg.style.width = `${(skippedCount / total) * 100}%`;
        seg.title = `非活跃或未绑定 ${skippedCount} 人`;
        bar.append(seg);
      }

      const legend = el('div', 'ops-reach-legend');
      legend.append(
        el('span', 'ops-legend-item is-online', `活跃在线直达 ${counts.activeConnected}`),
        el('span', 'ops-legend-item is-offline', `活跃离线排队 ${draft.onlyConnected ? 0 : counts.activeOfflineLinked}`),
        el('span', 'ops-legend-item is-unbound', `自动跳过（非活跃/未绑定） ${skippedCount}`)
      );

      const checkLabel = el('label', 'check-label ops-online-toggle');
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
      checkLabel.append(check, document.createTextNode('仅发送给当前微信在线的 24h 活跃用户（不给离线活跃用户入队）'));

      const segWrap = el('div', 'ops-segment-row');
      segWrap.append(el('label', 'ops-label', '人群筛选'));
      const segSel = el('select', 'ops-input');
      for (const [val, txt] of [
        ['all', '全部用户'],
        ['free', '免费版用户'],
        ['member', '活跃月卡会员'],
        ['expiring_soon', '3 天内即将到期月卡'],
        ['unbound_email', '尚未绑定邮箱的正式用户'],
        ['inactive_7d', '近 7 天沉默用户（建议勾选邮件）'],
      ]) {
        const opt = el('option', '', txt);
        opt.value = val;
        segSel.append(opt);
      }
      segSel.value = draft.segment || 'all';
      segSel.disabled = sending;
      segSel.onchange = () => {
        draft.segment = segSel.value;
        draft.error = '';
        resetRequestId();
        render();
      };
      segWrap.append(segSel);

      const emailLabel = el('label', 'check-label ops-online-toggle');
      const emailCheck = el('input');
      emailCheck.type = 'checkbox';
      emailCheck.checked = Boolean(draft.sendEmail);
      emailCheck.disabled = sending;
      emailCheck.onchange = () => {
        draft.sendEmail = emailCheck.checked;
        draft.error = '';
        resetRequestId();
        render();
      };
      const sc = segmentCounts(draft.segment || 'all');
      emailLabel.append(emailCheck, document.createTextNode(`同时发送邮件给所选人群中已绑定邮箱的用户（当前分群可发邮件 ${sc.emailBound} 人，可突破 24h 限制）`));

      const segStats = el('div', 'ops-seg-stats');
      segStats.append(
        el('span', 'dash-tag tone-neutral', `当前分群共 ${sc.total} 人`),
        el('span', 'dash-tag tone-green', `微信 24h 可达 ${draft.onlyConnected ? sc.activeConnected : sc.activeLinked} 人`),
        el('span', `dash-tag ${sc.emailBound > 0 ? 'tone-green' : 'tone-neutral'}`, `邮件可达 ${sc.emailBound} 人`)
      );

      allBox.append(segWrap, segStats, bar, legend, checkLabel, emailLabel);
      form.append(allBox);
    }

    // Step 2: Content & Images
    const contentSection = el('div', 'ops-field');
    contentSection.append(el('span', 'ops-label', '2. 编辑通知内容与图片（可选下方一键模板）'));
    const tplBar = el('div', 'ops-template-bar');
    for (const [key, tpl] of Object.entries(OPS_TEMPLATES)) {
      const tb = el('button', 'ops-mini-pill', `模板：${tpl.label}`);
      tb.type = 'button';
      tb.disabled = sending;
      tb.onclick = () => {
        draft.title = tpl.title;
        draft.content = tpl.content;
        draft.error = '';
        resetRequestId();
        render();
      };
      tplBar.append(tb);
    }
    contentSection.append(tplBar);

    const titleInput = el('input', 'ops-input');
    titleInput.id = 'ops-notice-title';
    titleInput.maxLength = 80;
    titleInput.placeholder = '通知标题（可选，如：功能上新、维护通知）';
    titleInput.value = draft.title;
    titleInput.disabled = sending;

    const textWrap = el('div', 'ops-textarea-wrap');
    const contentInput = el('textarea', 'ops-textarea');
    contentInput.id = 'ops-notice-content';
    contentInput.rows = 4;
    contentInput.maxLength = 3000;
    contentInput.placeholder = '输入正文内容…（如只发图片可留空；也可直接 Ctrl+V / ⌘V 粘贴截图）';
    contentInput.value = draft.content;
    contentInput.disabled = sending;
    const charCount = el('span', 'ops-char-count', `${draft.content.trim().length} / 3000`);
    textWrap.append(contentInput, charCount);

    // Image uploader
    const imgZone = el('div', 'ops-image-zone');
    const fileInput = el('input');
    fileInput.type = 'file';
    fileInput.id = 'ops-image-input';
    fileInput.accept = 'image/png,image/jpeg,image/gif,image/webp';
    fileInput.multiple = true;
    fileInput.hidden = true;
    fileInput.onchange = () => {
      if (fileInput.files?.length) void uploadImageFiles(fileInput.files);
      fileInput.value = '';
    };

    const imgToolbar = el('div', 'ops-image-toolbar');
    const addImgBtn = el('button', 'secondary ops-add-img-btn', uploadingCount ? `正在上传 (${uploadingCount})…` : `＋ 添加图片（${draft.images.length}/${MAX_IMAGES}）`);
    addImgBtn.type = 'button';
    addImgBtn.disabled = sending || uploadingCount > 0 || draft.images.length >= MAX_IMAGES;
    addImgBtn.onclick = () => fileInput.click();
    imgToolbar.append(addImgBtn, el('span', 'dash-muted', '支持 PNG/JPG/GIF/WebP · 拖入或粘贴截图 · 单张 ≤ 20 MB'));
    imgZone.append(fileInput, imgToolbar);

    if (draft.images.length) {
      const thumbs = el('div', 'ops-thumb-grid');
      draft.images.forEach((img, idx) => {
        const tile = el('div', 'ops-thumb-tile');
        const picBtn = el('button', 'ops-thumb-open');
        picBtn.type = 'button';
        picBtn.title = `${img.name} (${fmtSize(img.size)}) · 点击放大`;
        picBtn.onclick = () => openLightbox(imageUrl(img.id), `${img.name} · ${fmtSize(img.size)}`);
        const pic = el('img', 'ops-thumb-img');
        pic.src = imageUrl(img.id);
        pic.alt = img.name;
        picBtn.append(pic);

        const removeBtn = el('button', 'ops-thumb-remove', '×');
        removeBtn.type = 'button';
        removeBtn.title = '移除图片';
        removeBtn.disabled = sending;
        removeBtn.onclick = () => {
          draft.images.splice(idx, 1);
          resetRequestId();
          render();
        };

        const meta = el('span', 'ops-thumb-size', fmtSize(img.size));
        tile.append(picBtn, removeBtn, meta);
        thumbs.append(tile);
      });
      imgZone.append(thumbs);
    }

    // Drag & drop + paste onto form
    imgZone.ondragover = e => { e.preventDefault(); imgZone.classList.add('is-dragover'); };
    imgZone.ondragleave = () => imgZone.classList.remove('is-dragover');
    imgZone.ondrop = e => {
      e.preventDefault();
      imgZone.classList.remove('is-dragover');
      if (e.dataTransfer?.files?.length) void uploadImageFiles(e.dataTransfer.files);
    };
    form.onpaste = e => {
      const items = [...(e.clipboardData?.items || [])];
      const files = items.filter(it => it.kind === 'file' && it.type.startsWith('image/')).map(it => it.getAsFile()).filter(Boolean);
      if (files.length) {
        e.preventDefault();
        void uploadImageFiles(files);
      }
    };

    contentSection.append(titleInput, textWrap, imgZone);
    form.append(contentSection);

    // Live WeChat Preview
    const previewWrap = el('div', 'ops-preview-wrap');
    renderPreview(previewWrap);
    form.append(previewWrap);

    const errEl = el('p', 'error', draft.error || '');
    errEl.role = 'alert';
    errEl.hidden = !draft.error;
    form.append(errEl);

    const syncLive = () => {
      draft.title = titleInput.value;
      draft.content = contentInput.value;
      draft.error = '';
      resetRequestId();
      charCount.textContent = `${draft.content.trim().length} / 3000`;
      renderPreview(previewWrap);
      updateFooterSummary();
      if (!errEl.hidden) errEl.hidden = true;
    };
    titleInput.oninput = syncLive;
    contentInput.oninput = syncLive;

    // Footer action bar
    const footer = el('div', 'ops-footer');
    updateFooterSummary();
    const btns = el('div', 'ops-footer-actions');
    const clearBtn = el('button', 'text-button', '清空');
    clearBtn.type = 'button';
    clearBtn.disabled = sending || uploadingCount > 0 || (!draft.title && !draft.content && !draft.images.length);
    clearBtn.onclick = () => {
      draft.title = '';
      draft.content = '';
      draft.images = [];
      draft.error = '';
      resetRequestId();
      render();
    };
    const submitBtn = el(
      'button',
      'primary',
      sending ? '正在发送…' : draft.scope === 'all' ? '群发给活跃用户' : '发送微信站内信'
    );
    submitBtn.id = 'ops-send-submit';
    submitBtn.type = 'submit';
    submitBtn.disabled = sending || uploadingCount > 0;
    btns.append(clearBtn, submitBtn);
    footer.append(footerSummary, btns);
    form.append(footer);

    form.onsubmit = async e => {
      e.preventDefault();
      if (sending || uploadingCount > 0) return;
      const content = contentInput.value.trim();
      const title = titleInput.value.trim();
      const imageIds = draft.images.map(i => i.id);
      if (!content && !imageIds.length) {
        draft.error = '请输入站内信正文，或至少添加一张图片';
        errEl.textContent = draft.error;
        errEl.hidden = false;
        return;
      }
      if (draft.scope === 'user') {
        if (!draft.targetUserId) {
          draft.error = '请选择目标用户';
          errEl.textContent = draft.error;
          errEl.hidden = false;
          return;
        }
        const target = users.find(item => item.id === draft.targetUserId);
        if (target && !target.wechat?.linked) {
          draft.error = '该用户尚未绑定微信，暂不可发送';
          errEl.textContent = draft.error;
          errEl.hidden = false;
          return;
        }
        if (target && !target.active24h) {
          draft.error = '无法发送：近 24 小时未发过消息（非活跃用户）';
          errEl.textContent = draft.error;
          errEl.hidden = false;
          return;
        }
      }
      if (draft.scope === 'all') {
        const reach = draft.onlyConnected ? counts.activeConnected : counts.activeLinked;
        if (!reach && !draft.sendEmail) {
          draft.error = draft.onlyConnected ? '当前没有微信在线的近 24 小时活跃用户' : '当前没有已绑定微信的近 24 小时活跃用户';
          errEl.textContent = draft.error;
          errEl.hidden = false;
          return;
        }
        const mediaNote = imageIds.length ? `（含 ${imageIds.length} 张图片）` : '';
        const emailNote = draft.sendEmail ? ' + 邮件触达' : '';
        if (!confirm(`确定要向所选人群发送通知${mediaNote}${emailNote}吗？发出后无法撤回。`)) return;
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
          ...(imageIds.length ? { imageIds } : {}),
          ...(draft.scope === 'user' ? { targetUserId: draft.targetUserId } : { onlyConnected: draft.onlyConnected, segment: draft.segment || 'all', sendEmail: Boolean(draft.sendEmail) }),
        };
        const res = await api('/admin/notices', payload);
        draft.title = '';
        draft.content = '';
        draft.images = [];
        draft.error = '';
        resetRequestId();
        expandedNoticeId = res.notice.id;
        expandedDetail = res.notice;
        recipientFilter = 'all';
        toast(
          res.notice.scope === 'all'
            ? `已群发站内信（入队 ${res.notice.stats.queued} 人，跳过 ${res.notice.stats.skipped} 人）`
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
    recipientFilter = 'all';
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
    const head = el('div', 'dash-card-head ops-history-head');
    head.append(el('h3', '', '发送记录与投递状态'));

    const filters = el('div', 'ops-mini-pills');
    for (const [val, label] of [['all', '全部'], ['user', '单发'], ['all-scope', '群发']]) {
      const b = el('button', `ops-mini-pill${historyFilter === val ? ' active' : ''}`, label);
      b.type = 'button';
      b.onclick = () => {
        historyFilter = val;
        render();
      };
      filters.append(b);
    }
    head.append(filters);
    card.append(head);

    const visible = notices.filter(n => historyFilter === 'all' || (historyFilter === 'user' ? n.scope === 'user' : n.scope === 'all'));
    if (!visible.length) {
      card.append(el('p', 'dash-empty', notices.length ? '当前筛选下暂无记录' : '还没有发送过站内信'));
      return card;
    }

    const list = el('div', 'dash-list ops-notice-list');
    for (const n of visible) {
      const isOpen = expandedNoticeId === n.id;
      const wrap = el('article', `ops-notice-item${isOpen ? ' is-open' : ''}`);
      const btn = el('button', 'ops-notice-summary');
      btn.type = 'button';
      btn.onclick = () => void toggleDetail(n.id);

      const top = el('div', 'ops-notice-top');
      top.append(
        el('span', `dash-pill ${n.scope === 'all' ? 'ops-scope-all' : 'ops-scope-user'}`, n.scope === 'all' ? '全部用户' : `@${n.targetUsername || '单用户'}`),
        el('strong', 'ops-notice-title', n.title || (n.content ? n.content.slice(0, 36) : `[图片通知 · ${n.images?.length || 0} 张]`)),
        el('small', 'dash-muted', fmtTime(n.createdAt))
      );

      if (n.content) {
        btn.append(top, el('p', 'ops-notice-excerpt', n.content.length > 96 ? n.content.slice(0, 96) + '…' : n.content));
      } else {
        btn.append(top);
      }

      if (n.images?.length) {
        const strip = el('div', 'ops-notice-thumbs');
        for (const img of n.images.slice(0, 4)) {
          const pic = el('img', 'ops-mini-thumb');
          pic.src = imageUrl(img.id);
          pic.alt = img.name;
          pic.loading = 'lazy';
          strip.append(pic);
        }
        if (n.images.length > 4) strip.append(el('span', 'ops-mini-thumb-more', `+${n.images.length - 4}`));
        btn.append(strip);
      }

      const s = n.stats;
      const denom = Math.max(1, s.queued);
      const prog = el('div', 'ops-delivery-bar');
      if (s.sent) { const p = el('span', 'ops-bar-sent'); p.style.width = `${(s.sent / denom) * 100}%`; prog.append(p); }
      if (s.pending + s.sending) { const p = el('span', 'ops-bar-pending'); p.style.width = `${((s.pending + s.sending) / denom) * 100}%`; prog.append(p); }
      if (s.failed + s.unknown) { const p = el('span', 'ops-bar-failed'); p.style.width = `${((s.failed + s.unknown) / denom) * 100}%`; prog.append(p); }
      btn.append(prog);

      const badges = el('div', 'ops-stat-pills');
      if (s.sent) badges.append(el('span', 'dash-tag tone-green', `已送达 ${s.sent}`));
      if (s.pending + s.sending) badges.append(el('span', 'dash-tag tone-amber', `待投递 ${s.pending + s.sending}`));
      if (s.failed) badges.append(el('span', 'dash-tag tone-red', `失败 ${s.failed}`));
      if (s.unknown) badges.append(el('span', 'dash-tag tone-amber', `未确认 ${s.unknown}`));
      if (s.skipped) badges.append(el('span', 'dash-tag tone-neutral', `跳过 ${s.skipped}`));
      btn.append(badges);

      wrap.append(btn);

      if (isOpen) {
        const detail = el('div', 'ops-notice-detail');
        if (!expandedDetail || expandedDetail.id !== n.id) {
          detail.append(el('p', 'dash-muted', '正在加载投递明细…'));
        } else {
          if (expandedDetail.formattedText) {
            detail.append(el('pre', 'ops-detail-text', expandedDetail.formattedText));
          }
          if (expandedDetail.images?.length) {
            const gallery = el('div', 'ops-detail-gallery');
            for (const img of expandedDetail.images) {
              const gBtn = el('button', 'ops-detail-img-btn');
              gBtn.type = 'button';
              gBtn.title = `${img.name} · 点击查看大图`;
              gBtn.onclick = () => openLightbox(imageUrl(img.id), `${img.name} · ${fmtSize(img.size)}`);
              const pic = el('img', 'ops-detail-img');
              pic.src = imageUrl(img.id);
              pic.alt = img.name;
              gBtn.append(pic);
              gallery.append(gBtn);
            }
            detail.append(gallery);
          }

          const allRecs = expandedDetail.recipients || [];
          if (allRecs.length > 1) {
            const rFilters = el('div', 'ops-mini-pills');
            for (const [val, label] of [
              ['all', `全部 ${allRecs.length}`],
              ['sent', `已送达 ${expandedDetail.stats.sent}`],
              ['pending', `待投递 ${expandedDetail.stats.pending + expandedDetail.stats.sending}`],
              ['failed', `异常 ${expandedDetail.stats.failed + expandedDetail.stats.unknown}`],
              ['skipped', `跳过 ${expandedDetail.stats.skipped}`],
            ]) {
              const fb = el('button', `ops-mini-pill${recipientFilter === val ? ' active' : ''}`, label);
              fb.type = 'button';
              fb.onclick = () => { recipientFilter = val; render(); };
              rFilters.append(fb);
            }
            detail.append(rFilters);
          }

          const filteredRecs = allRecs.filter(r => {
            if (recipientFilter === 'all') return true;
            if (recipientFilter === 'pending') return r.status === 'pending' || r.status === 'sending';
            if (recipientFilter === 'failed') return r.status === 'failed' || r.status === 'unknown';
            return r.status === recipientFilter;
          });

          const recList = el('div', 'ops-recipient-list');
          if (!filteredRecs.length) {
            recList.append(el('p', 'dash-muted', '当前状态无用户'));
          } else {
            for (const r of filteredRecs) {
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

    const grid = el('div', 'ops-layout');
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

  function preselectSegment(segment, { sendEmail = false, templateKey = '' } = {}) {
    draft.scope = 'all';
    draft.segment = segment || 'all';
    draft.sendEmail = Boolean(sendEmail);
    if (templateKey && OPS_TEMPLATES[templateKey]) {
      draft.title = OPS_TEMPLATES[templateKey].title;
      draft.content = OPS_TEMPLATES[templateKey].content;
    }
    draft.error = '';
    resetRequestId();
    if (users.length) render();
  }

  function reset() {
    loadSeq++;
    detailSeq++;
    users = [];
    notices = [];
    loading = false;
    sending = false;
    uploadingCount = 0;
    lastUpdated = null;
    expandedNoticeId = null;
    expandedDetail = null;
    historyFilter = 'all';
    recipientFilter = 'all';
    userPickerFilter = 'all';
    draft = {
      scope: 'user',
      segment: 'all',
      sendEmail: false,
      targetUserId: '',
      userQuery: '',
      onlyConnected: false,
      title: '',
      content: '',
      images: [],
      requestId: newRequestId(),
      error: '',
    };
    if (container) container.replaceChildren();
  }

  return { refresh, preselectUser, preselectSegment, reset };
}
