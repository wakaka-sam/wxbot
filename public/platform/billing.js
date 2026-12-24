export function createBillingManager({ api, toast, onPaid }) {
  const $ = s => document.querySelector(s);
  const dialog = $('#billing-dialog');
  const errorBox = $('#billing-error');
  const balanceVal = $('#billing-balance');
  const modeBadge = $('#billing-mode-badge');
  const accountHint = $('#billing-account-hint');
  const plansBox = $('#billing-plans');
  const checkoutBox = $('#billing-checkout');
  const ordersBox = $('#billing-orders');
  const ordersEmpty = $('#billing-orders-empty');
  const refreshBtn = $('#billing-refresh');
  const closeBtn = $('#billing-close');

  let activeToken = null;
  let activeOrder = null;
  let pollTimer = null;
  let countdownTimer = null;
  let overview = null;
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
  };

  function setError(msg = '') {
    if (!errorBox) return;
    errorBox.hidden = !msg;
    errorBox.textContent = msg;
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
    creatingPlanId = null;
    setError('');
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
    if (balanceVal) balanceVal.textContent = fmtNum(w.balance);
    if (modeBadge) {
      modeBadge.textContent = w.enforced ? (w.exempt ? '白名单免扣费' : '计费已启用') : '公测免费期';
      modeBadge.classList.toggle('is-enforced', Boolean(w.enforced && !w.exempt));
    }
    if (accountHint) {
      const parts = [];
      if (overview.username) parts.push(`当前账号：${overview.username}`);
      if (w.alipaySandbox) parts.push('支付宝沙箱环境');
      if (!w.alipayConfigured) parts.push('支付宝商户参数尚未配置');
      else if (w.blocked) parts.push('当前余额不足，完成支付宝支付后立即恢复使用');
      else parts.push(`累计充值 ${fmtNum(w.totalRecharged)} 点 · 累计消耗 ${fmtNum(w.totalSpent)} 点`);
      accountHint.textContent = parts.join(' · ');
    }
  }

  function renderPlans() {
    if (!plansBox) return;
    const plans = overview?.plans || [];
    const configured = Boolean(overview?.wallet?.alipayConfigured);
    const isGuest = overview?.role === 'guest';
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
      price.innerHTML = `<span>¥</span><strong>${plan.priceYuan}</strong><small>/ ${fmtNum(plan.credits)} 点</small>`;
      const note = document.createElement('p');
      note.className = 'billing-plan-note';
      note.textContent = plan.note || '';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'primary full';
      btn.disabled = !configured || isGuest || Boolean(creatingPlanId);
      btn.textContent = creatingPlanId === plan.id ? '正在创建支付宝订单…' : (isGuest ? '请先绑定正式账号' : (!configured ? '支付宝暂未配置' : '支付宝支付'));
      btn.onclick = () => void createOrder(plan.id);
      card.append(top, price, note, btn);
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
    title.textContent = `${o.planName} · ¥${o.amountYuan}（+${fmtNum(o.credits)} 点）`;
    const status = document.createElement('span');
    status.className = `billing-order-status is-${String(o.status || '').toLowerCase()}`;
    status.textContent = statusLabels[o.status] || o.status;
    head.append(title, status);
    wrap.append(head);

    if (o.status === 'COMPLETED') {
      const done = document.createElement('p');
      done.className = 'billing-success-note';
      done.textContent = `支付成功！已入账 ${fmtNum(o.credits)} 点，现在可以直接继续使用助手。`;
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
    const orders = overview?.orders || [];
    ordersEmpty.hidden = orders.length > 0;
    ordersBox.replaceChildren(...orders.map(o => {
      const row = document.createElement('div');
      row.className = 'billing-order-row';
      const left = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = `${o.planName} · ¥${o.amountYuan}`;
      const meta = document.createElement('small');
      meta.textContent = `${fmtTime(o.createdAt)} · +${fmtNum(o.credits)} 点 · ${o.id}`;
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
      return true;
    } catch (error) {
      setError(error.message || '读取充值信息失败');
      return false;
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
          toast(`支付宝充值成功，已到账 ${fmtNum(activeOrder.credits)} 点`);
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

  async function open({ token = null } = {}) {
    reset();
    activeToken = token || null;
    if (dialog && !dialog.open) dialog.showModal();
    await refresh({ keepActive: false });
  }

  if (refreshBtn) refreshBtn.onclick = () => void refresh({ keepActive: true });
  if (closeBtn) closeBtn.onclick = () => { stopPolling(); dialog?.close(); };
  dialog?.addEventListener('close', () => stopPolling());

  return { open, refresh, reset };
}
