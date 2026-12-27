export function createBillingManager({ api, toast, onPaid }) {
  const $ = s => document.querySelector(s);
  const dialog = $('#billing-dialog');
  const errorBox = $('#billing-error');
  const balanceVal = $('#billing-balance');
  const balanceUnit = $('#billing-balance-unit');
  const modeBadge = $('#billing-mode-badge');
  const accountHint = $('#billing-account-hint');
  const redeemForm = $('#billing-redeem-form');
  const redeemInput = $('#billing-redeem-input');
  const redeemSubmit = $('#billing-redeem-submit');
  const redeemStatus = $('#billing-redeem-status');
  const xianyuCard = $('#billing-xianyu-card');
  const plansBox = $('#billing-plans');
  const checkoutBox = $('#billing-checkout');
  const ordersSection = $('#billing-orders-section');
  const ordersTitle = $('#billing-orders-title');
  const ordersBox = $('#billing-orders');
  const ordersEmpty = $('#billing-orders-empty');
  const refreshBtn = $('#billing-refresh');
  const closeBtn = $('#billing-close');

  // Admin panel controls
  const adminPanel = $('#billing-admin-panel');
  const modeSummary = $('#billing-mode-summary');
  const modeBetaBtn = $('#billing-mode-beta');
  const xyForm = $('#billing-xianyu-form');
  const xyUrlInput = $('#billing-xy-url');
  const xyCopyInput = $('#billing-xy-copy');
  const xyHintInput = $('#billing-xy-hint');
  const batchForm = $('#billing-batch-form');
  const batchPlanSelect = $('#billing-batch-plan');
  const batchCountInput = $('#billing-batch-count');
  const batchNoteInput = $('#billing-batch-note');
  const batchOutput = $('#billing-batch-output');
  const batchMeta = $('#billing-batch-meta');
  const batchText = $('#billing-batch-text');
  const copyCodesBtn = $('#billing-copy-codes');
  const copyDeliveryBtn = $('#billing-copy-delivery');
  const codeStatsEl = $('#billing-code-stats');
  const adminCodesBox = $('#billing-admin-codes');

  let activeToken = null;
  let activeOrder = null;
  let pollTimer = null;
  let countdownTimer = null;
  let overview = null;
  let adminData = null;
  let lastBatch = null;
  let creatingPlanId = null;

  const isWechatUa = () => /MicroMessenger/i.test(navigator.userAgent || '');
  const isMobileUa = () => /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '') || matchMedia('(max-width: 800px)').matches;
  const fmtNum = v => Number(v || 0).toLocaleString('zh-CN');
  const fmtTime = iso => iso ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)) : '';

  const statusLabels = {
    PENDING: '待支付',
    PAID: '已支付',
    COMPLETED: '已到账',
    EXPIRED: '已过期',
    CANCELLED: '已取消',
    FAILED: '下单失败',
    ACTIVE: '未兑换',
    USED: '已核销',
    REVOKED: '已作废',
  };

  async function copyClipboard(text) {
    if (!text) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    }
  }

  function setError(msg = '') {
    if (!errorBox) return;
    errorBox.hidden = !msg;
    errorBox.textContent = msg;
  }

  function setRedeemStatus(msg = '') {
    if (!redeemStatus) return;
    redeemStatus.hidden = !msg;
    redeemStatus.textContent = msg;
  }

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
  }

  function reset() {
    stopPolling();
    activeToken = null;
    activeOrder = null;
    overview = null;
    adminData = null;
    lastBatch = null;
    creatingPlanId = null;
    setError('');
    setRedeemStatus('');
    if (redeemInput) redeemInput.value = '';
    if (batchOutput) batchOutput.hidden = true;
    if (adminPanel) { adminPanel.hidden = true; adminPanel.open = false; }
  }

  function buildOrderStatusPath(orderId, sync = true) {
    if (activeToken) {
      return `/payments/token-orders/${encodeURIComponent(orderId)}?token=${encodeURIComponent(activeToken)}&sync=${sync ? '1' : '0'}`;
    }
    return `/payments/orders/${encodeURIComponent(orderId)}?sync=${sync ? '1' : '0'}`;
  }

  function renderHeader() {
    const w = overview?.wallet;
    if (!w) return;
    if (balanceVal && balanceUnit) {
      if (w.exempt) {
        balanceVal.textContent = '永久有效';
        balanceUnit.textContent = '（白名单）';
      } else if (w.active) {
        balanceVal.textContent = `剩余 ${fmtNum(w.remainingDays)}`;
        balanceUnit.textContent = '天';
      } else {
        balanceVal.textContent = w.expired ? '已到期' : '未开通';
        balanceUnit.textContent = '';
      }
    }
    if (modeBadge) {
      modeBadge.textContent = w.enforced
        ? (w.exempt ? '白名单免月卡' : '月卡制已启用')
        : (w.exempt ? '白名单不限额' : (w.active ? '月卡会员 · 20万/周' : '免费用户 · 2万/周'));
      modeBadge.classList.toggle('is-enforced', Boolean(w.enforced && !w.exempt));
    }
    if (accountHint) {
      const parts = [];
      if (overview.username) parts.push(`当前账号：${overview.username}`);
      if (w.alipaySandbox) parts.push('支付宝沙箱环境');
      if (w.active && w.planExpiresLabel) parts.push(`到期时间：${w.planExpiresLabel}`);
      else if (w.expired && w.planExpiresLabel) parts.push(`已于 ${w.planExpiresLabel} 到期`);
      else if (w.blocked) parts.push('¥60 / 月，月卡周额度 200,000 点/周（普通用户的 200 倍），输入兑换码后立即开通 30 天');
      else parts.push('¥60 / 月，闲鱼可购码兑换，月卡周额度 200,000 点/周（普通用户的 200 倍，暂不支持季卡和年卡）');
      accountHint.textContent = parts.join(' · ');
    }
    const isGuest = overview?.role === 'guest';
    if (redeemInput) redeemInput.disabled = isGuest;
    if (redeemSubmit) redeemSubmit.disabled = isGuest;
  }

  function renderXianyuCard() {
    if (!xianyuCard) return;
    const xy = overview?.xianyu;
    if (!xy || !xy.enabled) {
      xianyuCard.hidden = true;
      xianyuCard.replaceChildren();
      return;
    }
    xianyuCard.hidden = false;
    const head = document.createElement('div');
    head.className = 'billing-xianyu-head';
    const title = document.createElement('strong');
    title.textContent = '闲鱼自助购码（支付宝担保 · 24h 自动发货）';
    head.append(title);

    const hint = document.createElement('p');
    hint.className = 'muted';
    hint.textContent = xy.hint || '在闲鱼拍下 ¥60 月卡（周额度 200,000 点/周，普通用户的 200 倍，暂不支持季卡和年卡），收到兑换码后粘贴到上方兑换或在微信发送 /redeem 兑换码即可生效。';

    const actions = document.createElement('div');
    actions.className = 'billing-xianyu-actions';
    if (xy.copyText) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'primary';
      copyBtn.textContent = '复制闲鱼口令';
      copyBtn.onclick = async () => {
        if (await copyClipboard(xy.copyText)) toast('已复制闲鱼口令，打开闲鱼 App 即可跳转购买');
      };
      actions.append(copyBtn);
    }
    if (xy.storeUrl) {
      const link = document.createElement('a');
      link.className = xy.copyText ? 'secondary billing-link-btn' : 'primary billing-link-btn';
      link.href = xy.storeUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '打开闲鱼商品页';
      actions.append(link);
    }
    xianyuCard.replaceChildren(head, hint, ...(actions.childNodes.length ? [actions] : []));
  }

  function renderPlans() {
    if (!plansBox) return;
    const plans = overview?.plans || [];
    const configured = Boolean(overview?.wallet?.alipayConfigured);
    const isGuest = overview?.role === 'guest';
    const xy = overview?.xianyu;
    plansBox.replaceChildren(...plans.map(plan => {
      const card = document.createElement('div');
      card.className = 'billing-plan-card' + (plan.badge === '推荐' ? ' is-featured' : '');
      const top = document.createElement('div');
      top.className = 'billing-plan-top';
      const title = document.createElement('strong');
      title.textContent = plan.name;
      top.append(title);
      if (plan.badge) {
        const badge = document.createElement('span');
        badge.className = 'billing-plan-badge';
        badge.textContent = plan.badge;
        top.append(badge);
      }
      const price = document.createElement('div');
      price.className = 'billing-plan-price';
      price.innerHTML = `<span>¥</span><strong>${plan.priceYuan}</strong><small>/ ${fmtNum(plan.durationDays || plan.credits)} 天</small>`;
      const note = document.createElement('p');
      note.className = 'billing-plan-note';
      note.textContent = plan.note || '';

      const buttons = [];
      const planXy = xy?.planLinks?.[plan.id];
      const xyCopy = planXy?.copyText || (xy?.enabled ? xy.copyText : '');
      const xyUrl = planXy?.url || (xy?.enabled ? xy.storeUrl : '');

      if (xyCopy || xyUrl) {
        const xyBtn = document.createElement('button');
        xyBtn.type = 'button';
        xyBtn.className = configured ? 'secondary full' : 'primary full';
        xyBtn.textContent = xyCopy ? '闲鱼购码（复制口令）' : '去闲鱼购码';
        xyBtn.onclick = async () => {
          if (xyCopy && await copyClipboard(xyCopy)) {
            toast(`已复制「${plan.name}」闲鱼口令，打开闲鱼 App 拍下即可收到兑换码`);
          } else if (xyUrl) {
            window.open(xyUrl, '_blank', 'noopener,noreferrer');
          }
        };
        buttons.push(xyBtn);
      }

      if (configured || !buttons.length) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'primary full';
        btn.disabled = !configured || isGuest || Boolean(creatingPlanId);
        btn.textContent = creatingPlanId === plan.id ? '正在创建支付宝订单…' : (isGuest ? '请先绑定正式账号' : (!configured ? '请使用闲鱼兑换码' : '支付宝支付'));
        btn.onclick = () => void createOrder(plan.id);
        buttons.push(btn);
      }

      card.append(top, price, note, ...buttons);
      return card;
    }));
  }

  function renderCountdown(el, expiresAt) {
    const left = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
    const m = Math.floor(left / 60);
    const s = String(left % 60).padStart(2, '0');
    el.textContent = left > 0 ? `订单剩余有效时间：${m}:${s}` : '订单已超时，请重新下单或点击刷新状态';
  }

  function renderCheckout() {
    if (!checkoutBox) return;
    stopPolling();
    if (!activeOrder) {
      checkoutBox.hidden = true;
      checkoutBox.replaceChildren();
      return;
    }
    checkoutBox.hidden = false;
    const o = activeOrder;
    const wrap = document.createElement('div');
    wrap.className = 'billing-checkout-box';

    const head = document.createElement('div');
    head.className = 'billing-checkout-head';
    const title = document.createElement('strong');
    title.textContent = `${o.planName} · ¥${o.amountYuan}（+${fmtNum(o.durationDays || o.credits)} 天）`;
    const status = document.createElement('span');
    status.className = `billing-order-status is-${String(o.status || '').toLowerCase()}`;
    status.textContent = statusLabels[o.status] || o.status;
    head.append(title, status);
    wrap.append(head);

    if (o.status === 'COMPLETED') {
      const done = document.createElement('p');
      done.className = 'billing-success-note';
      done.textContent = `开通成功！已续期 ${fmtNum(o.durationDays || o.credits)} 天，现在可以直接继续使用助手。`;
      wrap.append(done);
    } else if (o.status === 'PENDING') {
      const timerLine = document.createElement('p');
      timerLine.className = 'muted billing-countdown';
      renderCountdown(timerLine, o.expiresAt);
      countdownTimer = setInterval(() => renderCountdown(timerLine, o.expiresAt), 1000);
      wrap.append(timerLine);

      const inWechat = isWechatUa();
      if (o.qrDataUrl) {
        const qrWrap = document.createElement('div');
        qrWrap.className = 'billing-qr-wrap';
        const img = document.createElement('img');
        img.src = o.qrDataUrl;
        img.alt = '支付宝扫码支付二维码';
        qrWrap.append(img);
        wrap.append(qrWrap);

        const hint = document.createElement('p');
        hint.className = 'muted billing-pay-hint';
        hint.textContent = inWechat
          ? '微信内置浏览器无法直接拉起支付宝：请长按或截图保存上方二维码，打开支付宝「扫一扫」从相册识别；或点右上角「在默认浏览器打开」。'
          : '请使用手机支付宝「扫一扫」完成付款，到账后页面会自动刷新。';
        wrap.append(hint);
      }

      if (o.deepLink && isMobileUa() && !inWechat) {
        const deepBtn = document.createElement('a');
        deepBtn.className = 'primary full billing-link-btn';
        deepBtn.href = o.deepLink;
        deepBtn.textContent = '一键打开支付宝 App 支付';
        wrap.append(deepBtn);
      }

      if (o.payUrl) {
        const openBtn = document.createElement('a');
        openBtn.className = 'primary full billing-link-btn';
        openBtn.href = o.payUrl;
        openBtn.target = '_blank';
        openBtn.rel = 'noopener noreferrer';
        openBtn.textContent = '打开支付宝收银台';
        wrap.append(openBtn);
      }

      const actions = document.createElement('div');
      actions.className = 'billing-checkout-actions';
      const checkBtn = document.createElement('button');
      checkBtn.type = 'button';
      checkBtn.className = 'secondary';
      checkBtn.textContent = '我已支付，立即刷新';
      checkBtn.onclick = () => void pollOrder(o.id, { manual: true });
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'text-button danger';
      cancelBtn.textContent = '取消订单';
      cancelBtn.onclick = () => void cancelOrder(o.id);
      actions.append(checkBtn, cancelBtn);
      wrap.append(actions);

      pollTimer = setInterval(() => void pollOrder(o.id), 3000);
    } else {
      const note = document.createElement('p');
      note.className = 'muted';
      note.textContent = o.error || `当前订单状态：${statusLabels[o.status] || o.status}`;
      wrap.append(note);
    }

    const orderMeta = document.createElement('p');
    orderMeta.className = 'muted billing-order-id';
    orderMeta.textContent = `订单号：${o.id}`;
    wrap.append(orderMeta);

    checkoutBox.replaceChildren(wrap);
  }

  function renderOrders() {
    if (!ordersBox || !ordersEmpty) return;
    const configured = Boolean(overview?.wallet?.alipayConfigured);
    const orders = overview?.orders || [];
    const ledger = (overview?.ledger || []).filter(item => Number(item.delta || 0) !== 0);
    if (!configured && !orders.length) {
      if (ordersSection) ordersSection.hidden = !ledger.length;
      if (ordersTitle) ordersTitle.textContent = '兑换与续期记录';
      ordersEmpty.hidden = true;
      ordersBox.replaceChildren(...ledger.map(item => {
        const row = document.createElement('div');
        row.className = 'billing-order-row';
        const left = document.createElement('div');
        const strong = document.createElement('strong');
        const sign = Number(item.delta) > 0 ? '+' : '';
        strong.textContent = `${item.kind === 'redeem' ? '月卡兑换' : item.kind === 'admin_adjust' ? '管理员调整' : '有效期变动'} · ${sign}${fmtNum(item.delta)} 天`;
        const meta = document.createElement('small');
        meta.textContent = `${fmtTime(item.created_at || item.createdAt)}${item.note ? ` · ${item.note}` : ''}`;
        left.append(strong, meta);
        const right = document.createElement('div');
        right.className = 'billing-order-right';
        const st = document.createElement('span');
        st.className = 'billing-order-status is-completed';
        st.textContent = '已生效';
        right.append(st);
        row.append(left, right);
        return row;
      }));
      return;
    }
    if (ordersSection) ordersSection.hidden = false;
    if (ordersTitle) ordersTitle.textContent = '最近订单';
    ordersEmpty.hidden = orders.length > 0;
    ordersBox.replaceChildren(...orders.map(o => {
      const row = document.createElement('div');
      row.className = 'billing-order-row';
      const left = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = `${o.planName} · ¥${o.amountYuan}`;
      const meta = document.createElement('small');
      meta.textContent = `${fmtTime(o.createdAt)} · +${fmtNum(o.durationDays || o.credits)} 天 · ${o.id}`;
      left.append(strong, meta);
      const right = document.createElement('div');
      right.className = 'billing-order-right';
      const st = document.createElement('span');
      st.className = `billing-order-status is-${String(o.status || '').toLowerCase()}`;
      st.textContent = statusLabels[o.status] || o.status;
      right.append(st);
      if (o.status === 'PENDING') {
        const resume = document.createElement('button');
        resume.type = 'button';
        resume.className = 'text-button';
        resume.textContent = '继续支付';
        resume.onclick = () => { activeOrder = o; renderCheckout(); };
        right.append(resume);
      }
      row.append(left, right);
      return row;
    }));
  }

  function renderAdminPanel() {
    if (!adminPanel) return;
    const isAdmin = !activeToken && overview?.role === 'admin';
    adminPanel.hidden = !isAdmin;
    if (!isAdmin || !adminData) return;

    const enforced = adminData.billingMode === 'enforced';
    if (modeSummary) {
      modeSummary.textContent = enforced
        ? '月卡强拦截已开启（非月卡用户不可对话）'
        : '免费用户 1,000 点/周 · 月卡会员 200,000 点/周';
    }
    if (modeBetaBtn) modeBetaBtn.hidden = !enforced;

    if (xyUrlInput && document.activeElement !== xyUrlInput) xyUrlInput.value = adminData.xianyu?.storeUrl || '';
    if (xyCopyInput && document.activeElement !== xyCopyInput) xyCopyInput.value = adminData.xianyu?.copyText || '';
    if (xyHintInput && document.activeElement !== xyHintInput) xyHintInput.value = adminData.xianyu?.hint || '';

    if (batchPlanSelect && !batchPlanSelect.options.length) {
      batchPlanSelect.replaceChildren(...(adminData.plans || []).map(p => {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = `${p.name}（¥${p.priceYuan} · ${fmtNum(p.durationDays || p.credits)} 天）`;
        return opt;
      }));
    }

    const st = adminData.redeemStats || {};
    if (codeStatsEl) {
      codeStatsEl.textContent = `可用 ${st.active || 0} · 已核销 ${st.used || 0} · 已作废 ${st.revoked || 0}`;
    }
    if (adminCodesBox) {
      const codes = adminData.redeemCodes || [];
      if (!codes.length) {
        const empty = document.createElement('p');
        empty.className = 'muted';
        empty.textContent = '尚未生成卡密。点击上方「生成卡密批次」即可批量导出导入闲鱼自动发货工具。';
        adminCodesBox.replaceChildren(empty);
      } else {
        adminCodesBox.replaceChildren(...codes.map(c => {
          const row = document.createElement('div');
          row.className = 'billing-order-row';
          const left = document.createElement('div');
          const strong = document.createElement('strong');
          strong.textContent = `${c.codePreview} · ${c.planName}（${fmtNum(c.durationDays || c.credits)} 天）`;
          const meta = document.createElement('small');
          const parts = [fmtTime(c.createdAt), c.channel];
          if (c.externalOrderId) parts.push(`单号 ${c.externalOrderId}`);
          if (c.usedByUsername) parts.push(`核销人：${c.usedByUsername}`);
          if (c.note) parts.push(c.note);
          meta.textContent = parts.join(' · ');
          left.append(strong, meta);

          const right = document.createElement('div');
          right.className = 'billing-order-right';
          const badge = document.createElement('span');
          badge.className = `billing-order-status is-${String(c.status || '').toLowerCase()}`;
          badge.textContent = statusLabels[c.status] || c.status;
          right.append(badge);
          if (c.status === 'ACTIVE') {
            const rev = document.createElement('button');
            rev.type = 'button';
            rev.className = 'text-button danger';
            rev.textContent = '作废';
            rev.onclick = () => void revokeCode(c.id);
            right.append(rev);
          }
          row.append(left, right);
          return row;
        }));
      }
    }
  }

  async function refreshAdmin() {
    if (activeToken || overview?.role !== 'admin') return;
    try {
      adminData = await api('/admin/payments/overview');
      renderAdminPanel();
    } catch {}
  }

  async function refresh({ keepActive = true } = {}) {
    setError('');
    try {
      const data = activeToken
        ? await api(`/payments/token-session?token=${encodeURIComponent(activeToken)}`)
        : await api('/payments/summary');
      if (activeToken && !data.valid) {
        setError(data.reason || '专属充值链接已失效');
        overview = null;
        if (plansBox) plansBox.replaceChildren();
        if (checkoutBox) checkoutBox.hidden = true;
        return false;
      }
      overview = data;
      renderHeader();
      renderXianyuCard();
      renderPlans();
      renderOrders();
      if (keepActive && activeOrder) {
        const latest = (data.orders || []).find(item => item.id === activeOrder.id);
        if (latest) activeOrder = latest;
        renderCheckout();
      } else {
        const pending = (data.orders || []).find(item => item.status === 'PENDING' && item.expiresAt > Date.now());
        if (pending && !activeOrder) {
          activeOrder = pending;
          renderCheckout();
        }
      }
      if (!activeToken && overview?.role === 'admin') {
        void refreshAdmin();
      }
      return true;
    } catch (error) {
      setError(error.message || '读取充值信息失败');
      return false;
    }
  }

  async function submitRedeem(e) {
    e.preventDefault();
    const code = (redeemInput?.value || '').trim();
    if (!code) return;
    setError('');
    setRedeemStatus('');
    if (redeemSubmit) redeemSubmit.disabled = true;
    try {
      const endpoint = activeToken ? '/payments/token-redeem' : '/payments/redeem';
      const payload = activeToken ? { token: activeToken, code } : { code };
      const data = await api(endpoint, payload);
      if (redeemInput) redeemInput.value = '';
      if (overview && data.wallet) overview.wallet = data.wallet;
      renderHeader();
      setRedeemStatus(`兑换成功！已续期 ${fmtNum(data.redeemed.durationDays)} 天（${data.redeemed.planName}），到期时间 ${data.wallet.planExpiresLabel || ''}（剩余 ${fmtNum(data.wallet.remainingDays)} 天）。`);
      toast(`兑换成功，已续期 ${fmtNum(data.redeemed.durationDays)} 天`);
      onPaid?.(data);
      await refresh({ keepActive: true });
    } catch (error) {
      setError(error.message || '兑换失败');
    } finally {
      if (redeemSubmit) redeemSubmit.disabled = overview?.role === 'guest';
    }
  }

  async function createOrder(planId) {
    if (creatingPlanId) return;
    setError('');
    creatingPlanId = planId;
    renderPlans();
    try {
      const payload = activeToken
        ? { token: activeToken, planId, isMobile: isMobileUa() }
        : { planId, isMobile: isMobileUa() };
      const data = await api(activeToken ? '/payments/token-orders' : '/payments/orders', payload);
      activeOrder = data.order;
      if (overview && data.wallet) overview.wallet = data.wallet;
      renderHeader();
      renderCheckout();
      await refresh({ keepActive: true });
      if (activeOrder?.payMode === 'redirect' && activeOrder.payUrl && !isWechatUa()) {
        window.open(activeOrder.payUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (error) {
      setError(error.message || '创建支付宝订单失败');
    } finally {
      creatingPlanId = null;
      renderPlans();
    }
  }

  async function pollOrder(orderId, { manual = false } = {}) {
    try {
      const data = await api(buildOrderStatusPath(orderId, true));
      if (!activeOrder || activeOrder.id !== orderId) return;
      const prevStatus = activeOrder.status;
      activeOrder = data.order;
      if (overview && data.wallet) overview.wallet = data.wallet;
      renderHeader();
      if (activeOrder.status !== prevStatus) {
        renderCheckout();
        await refresh({ keepActive: true });
        if (activeOrder.status === 'COMPLETED') {
          toast(`月卡开通成功，已续期 ${fmtNum(activeOrder.durationDays || activeOrder.credits)} 天`);
          onPaid?.(data);
        }
      } else if (manual) {
        toast('暂未收到支付宝入账确认，如已完成付款请稍等几秒再刷新');
      }
    } catch (error) {
      if (manual) setError(error.message || '查单失败');
    }
  }

  async function cancelOrder(orderId) {
    setError('');
    try {
      const endpoint = activeToken
        ? `/payments/token-orders/${encodeURIComponent(orderId)}/cancel`
        : `/payments/orders/${encodeURIComponent(orderId)}/cancel`;
      const data = await api(endpoint, activeToken ? { token: activeToken } : {});
      activeOrder = data.order;
      if (overview && data.wallet) overview.wallet = data.wallet;
      renderHeader();
      renderCheckout();
      await refresh({ keepActive: true });
      if (data.paidInsteadOfCancelled) {
        toast('检测到订单已支付成功，已自动入账');
        onPaid?.(data);
      } else {
        toast('订单已取消');
      }
    } catch (error) {
      setError(error.message || '取消订单失败');
    }
  }

  async function switchBillingMode(mode) {
    setError('');
    try {
      adminData = await api('/admin/payments/config', { billingMode: mode });
      renderAdminPanel();
      await refresh({ keepActive: true });
      toast(mode === 'enforced' ? '已开启月卡到期拦截模式' : '已切换为分级额度模式（免费 2 万/周 · 月卡 20 万/周）');
    } catch (error) {
      setError(error.message || '切换计费模式失败');
    }
  }

  async function saveXianyuConfig(e) {
    e.preventDefault();
    setError('');
    try {
      const storeUrl = (xyUrlInput?.value || '').trim();
      const copyText = (xyCopyInput?.value || '').trim();
      const hint = (xyHintInput?.value || '').trim();
      await api('/admin/payments/xianyu', { enabled: Boolean(storeUrl || copyText), storeUrl, copyText, hint });
      toast('闲鱼购码配置已保存');
      await refresh({ keepActive: true });
    } catch (error) {
      setError(error.message || '保存闲鱼配置失败');
    }
  }

  async function generateBatch(e) {
    e.preventDefault();
    setError('');
    try {
      const planId = batchPlanSelect?.value;
      const count = Number(batchCountInput?.value || 20);
      const note = (batchNoteInput?.value || '').trim();
      const res = await api('/admin/payments/redeem-codes/batch', { planId, count, channel: 'xianyu', note });
      lastBatch = res;
      if (batchOutput && batchMeta && batchText) {
        batchOutput.hidden = false;
        batchMeta.textContent = `已生成 ${res.count} 条「${res.planName}」卡密（批次 ${res.batchId}）`;
        batchText.value = res.exportText;
      }
      toast(`已生成 ${res.count} 条闲鱼卡密`);
      await refreshAdmin();
    } catch (error) {
      setError(error.message || '批量生码失败');
    }
  }

  async function revokeCode(codeId) {
    if (!confirm('确定作废这张未使用的兑换码吗？作废后将无法兑换。')) return;
    setError('');
    try {
      await api(`/admin/payments/redeem-codes/${encodeURIComponent(codeId)}/revoke`, {});
      toast('兑换码已作废');
      await refreshAdmin();
    } catch (error) {
      setError(error.message || '作废失败');
    }
  }

  async function open({ token = null } = {}) {
    reset();
    activeToken = token || null;
    if (dialog && !dialog.open) dialog.showModal();
    await refresh({ keepActive: false });
  }

  if (redeemForm) redeemForm.onsubmit = e => void submitRedeem(e);
  if (modeBetaBtn) modeBetaBtn.onclick = () => void switchBillingMode('beta_free');
  if (xyForm) xyForm.onsubmit = e => void saveXianyuConfig(e);
  if (batchForm) batchForm.onsubmit = e => void generateBatch(e);
  if (copyCodesBtn) copyCodesBtn.onclick = async () => {
    if (lastBatch && await copyClipboard(lastBatch.exportText)) toast('已复制纯卡密（每行 1 条，可直接导入阿奇索/闲管家）');
  };
  if (copyDeliveryBtn) copyDeliveryBtn.onclick = async () => {
    if (lastBatch && await copyClipboard(lastBatch.exportDeliveryLines)) toast('已复制含安全发货话术的卡密列表');
  };
  if (refreshBtn) refreshBtn.onclick = () => void refresh({ keepActive: true });
  if (closeBtn) closeBtn.onclick = () => { stopPolling(); dialog?.close(); };
  dialog?.addEventListener('close', () => stopPolling());

  return { open, refresh, reset };
}
