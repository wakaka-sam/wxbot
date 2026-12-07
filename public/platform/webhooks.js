import { copyText } from './markdown.js';

const $ = s => document.querySelector(s);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const fmtTime = value => {
  if (!value) return '尚未使用';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(value));
  } catch {
    return String(value);
  }
};

const DELIVERY_META = {
  sent: { label: '微信已接收', cls: 'is-sent' },
  pending: { label: '待发送', cls: 'is-pending' },
  sending: { label: '发送中', cls: 'is-pending' },
  failed: { label: '发送失败', cls: 'is-failed' },
  unknown: { label: '结果未确认', cls: 'is-warn' },
  skipped: { label: '已跳过', cls: 'is-muted' },
};

function buildExamples(url) {
  const safeUrl = url || 'https://你的域名/webhooks/wh_你的令牌';
  return {
    text: `curl -X POST '${safeUrl}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"title":"服务告警","text":"生产环境 CPU 超过 90%，请尽快排查。"}'`,
    jsonImage: `curl -X POST '${safeUrl}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"title":"每日数据报表","text":"今日关键指标如图：","images":[{"url":"https://example.com/chart.png"}]}'`,
    multipart: `curl -X POST '${safeUrl}' \\\n  -F 'title=监控截图' \\\n  -F 'text=刚刚捕获的图表如下' \\\n  -F 'image=@./chart.png'`,
  };
}

export function createWebhookManager({ api, toast }) {
  const dialog = $('#webhooks-dialog');
  let assistantId = null;
  let generation = 0;
  let busy = false;
  let webhooks = [];
  let events = [];
  let publicBaseUrl = '';
  let revealed = null; // { name, url, token }
  let exampleTab = 'text';

  function showError(msg) {
    const box = $('#webhooks-error');
    box.hidden = !msg;
    box.textContent = msg || '';
  }

  function renderRevealed() {
    const box = $('#webhook-reveal');
    if (!revealed) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    box.hidden = false;
    box.replaceChildren();

    const head = el('div', 'wh-reveal-head');
    const titleWrap = el('div');
    titleWrap.append(
      el('strong', '', `已生成「${revealed.name}」的专属地址`),
      el('p', 'wh-reveal-note', '完整 Token 仅在创建或重置时展示一次，请立即复制保存；遗忘后可随时重置链接。')
    );
    const dismissBtn = el('button', 'icon', '×');
    dismissBtn.type = 'button';
    dismissBtn.setAttribute('aria-label', '隐藏新生成的链接');
    dismissBtn.onclick = () => {
      revealed = null;
      renderRevealed();
    };
    head.append(titleWrap, dismissBtn);

    const urlRow = el('div', 'wh-url-row');
    const urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.readOnly = true;
    urlInput.className = 'wh-url-input';
    urlInput.value = revealed.url;
    urlInput.onclick = () => urlInput.select();

    const copyUrlBtn = el('button', 'primary', '复制地址');
    copyUrlBtn.type = 'button';
    copyUrlBtn.onclick = async () => {
      if (await copyText(revealed.url)) {
        copyUrlBtn.textContent = '已复制';
        toast('已复制 Webhook 地址');
        setTimeout(() => { copyUrlBtn.textContent = '复制地址'; }, 1600);
      }
    };
    urlRow.append(urlInput, copyUrlBtn);

    const examples = buildExamples(revealed.url);
    const tabBar = el('div', 'wh-example-tabs');
    const tabs = [
      ['text', 'JSON 纯文本'],
      ['jsonImage', 'JSON 图文（URL）'],
      ['multipart', '表单上传本地图片'],
    ];
    for (const [key, label] of tabs) {
      const btn = el('button', 'wh-tab-btn' + (exampleTab === key ? ' active' : ''), label);
      btn.type = 'button';
      btn.onclick = () => {
        exampleTab = key;
        renderRevealed();
      };
      tabBar.append(btn);
    }

    const codeWrap = el('div', 'wh-code-wrap');
    const pre = el('pre', 'wh-code', examples[exampleTab]);
    const copyCodeBtn = el('button', 'secondary wh-copy-code', '复制命令');
    copyCodeBtn.type = 'button';
    copyCodeBtn.onclick = async () => {
      if (await copyText(examples[exampleTab])) {
        copyCodeBtn.textContent = '已复制';
        toast('已复制 curl 示例');
        setTimeout(() => { copyCodeBtn.textContent = '复制命令'; }, 1600);
      }
    };
    codeWrap.append(pre, copyCodeBtn);

    box.append(head, urlRow, tabBar, codeWrap);
  }

  function renderList() {
    const list = $('#webhooks-list');
    const empty = $('#webhooks-empty');
    list.replaceChildren();
    empty.hidden = webhooks.length > 0;

    for (const hook of webhooks) {
      const card = el('article', 'wh-card' + (hook.enabled ? '' : ' is-disabled'));
      const top = el('div', 'wh-card-top');
      const titleGroup = el('div', 'wh-card-title-group');
      titleGroup.append(
        el('strong', 'wh-card-name', hook.name),
        el('span', 'wh-pill ' + (hook.enabled ? 'is-sent' : 'is-muted'), hook.enabled ? '已启用' : '已停用'),
        el('span', 'wh-pill is-info', hook.bypassQuiet ? '直达推送' : '遵循免打扰')
      );
      top.append(titleGroup);

      const meta = el(
        'p',
        'wh-card-meta',
        `凭证前缀：${hook.tokenPrefix}… · 累计推送 ${hook.totalCalls} 次 · 最近调用：${fmtTime(hook.lastUsedAt)}`
      );

      const actions = el('div', 'wh-card-actions');
      const testBtn = el('button', 'secondary wh-btn-sm', '发测试');
      testBtn.type = 'button';
      testBtn.disabled = busy || !hook.enabled;
      testBtn.onclick = () => void runAction(async () => {
        const res = await api(`/assistants/${assistantId}/webhooks/${hook.id}/test`, {});
        toast(res.wechatConnected ? '测试推送已发出，请查看微信与对话记录' : '测试推送已入队，微信重新连接后自动送达');
        await refresh();
      });

      const toggleBtn = el('button', 'secondary wh-btn-sm', hook.enabled ? '停用' : '启用');
      toggleBtn.type = 'button';
      toggleBtn.disabled = busy;
      toggleBtn.onclick = () => void runAction(async () => {
        await api(`/assistants/${assistantId}/webhooks/${hook.id}/update`, { enabled: !hook.enabled });
        toast(hook.enabled ? `已停用「${hook.name}」` : `已启用「${hook.name}」`);
        await refresh();
      });

      const quietBtn = el('button', 'secondary wh-btn-sm', hook.bypassQuiet ? '改为遵循免打扰' : '改为直达推送');
      quietBtn.type = 'button';
      quietBtn.disabled = busy;
      quietBtn.onclick = () => void runAction(async () => {
        await api(`/assistants/${assistantId}/webhooks/${hook.id}/update`, { bypassQuiet: !hook.bypassQuiet });
        toast(hook.bypassQuiet ? '已切换为遵循免打扰时段' : '已切换为优先于免打扰直达推送');
        await refresh();
      });

      const rotateBtn = el('button', 'secondary wh-btn-sm', '重置链接');
      rotateBtn.type = 'button';
      rotateBtn.disabled = busy;
      rotateBtn.onclick = () => {
        if (!confirm(`确定重置「${hook.name}」的 Webhook 链接吗？旧链接会立即失效。`)) return;
        void runAction(async () => {
          const res = await api(`/assistants/${assistantId}/webhooks/${hook.id}/rotate`, {});
          revealed = { name: res.webhook.name, url: res.url, token: res.token };
          renderRevealed();
          toast('已重置链接，旧地址已立即失效');
          await refresh();
        });
      };

      const deleteBtn = el('button', 'text-button danger wh-btn-sm', '删除');
      deleteBtn.type = 'button';
      deleteBtn.disabled = busy;
      deleteBtn.onclick = () => {
        if (!confirm(`确定删除 Webhook「${hook.name}」吗？删除后调用该地址将返回 404，已有对话记录会保留。`)) return;
        void runAction(async () => {
          await api(`/assistants/${assistantId}/webhooks/${hook.id}/delete`, {});
          if (revealed && revealed.name === hook.name) {
            revealed = null;
            renderRevealed();
          }
          toast(`已删除「${hook.name}」`);
          await refresh();
        });
      };

      actions.append(testBtn, toggleBtn, quietBtn, rotateBtn, deleteBtn);
      card.append(top, meta, actions);
      list.append(card);
    }
  }

  function renderEvents() {
    const list = $('#webhook-events-list');
    const empty = $('#webhook-events-empty');
    list.replaceChildren();
    empty.hidden = events.length > 0;

    for (const ev of events) {
      const row = el('article', 'wh-event-item');
      const head = el('div', 'wh-event-head');
      const meta = DELIVERY_META[ev.status] || { label: ev.status, cls: 'is-muted' };
      head.append(
        el('strong', 'wh-event-hook', ev.webhookName),
        el('span', `wh-pill ${meta.cls}`, meta.label)
      );
      if (ev.imageCount > 0) {
        head.append(el('span', 'wh-pill is-info', `${ev.imageCount} 张图`));
      }
      head.append(el('time', 'wh-event-time', fmtTime(ev.createdAt)));

      const summaryText = [ev.title, ev.content].filter(Boolean).join(' · ') || (ev.imageCount ? `[纯图片推送，共 ${ev.imageCount} 张]` : '（无正文）');
      const excerpt = el('p', 'wh-event-excerpt', summaryText.length > 140 ? summaryText.slice(0, 140) + '…' : summaryText);
      row.append(head, excerpt);
      if (ev.error) {
        row.append(el('p', 'wh-event-error', ev.error));
      }
      list.append(row);
    }
  }

  function renderDocs() {
    const base = publicBaseUrl || location.origin;
    const target = $('#webhook-doc-endpoint');
    if (target) target.textContent = `POST ${base}/webhooks/<你的Token>`;
  }

  async function runAction(fn) {
    if (busy || !assistantId) return;
    const g = generation;
    busy = true;
    showError('');
    $('#webhook-create-submit').disabled = true;
    renderList();
    try {
      await fn();
    } catch (error) {
      if (g === generation) showError(error.message);
    } finally {
      if (g === generation) {
        busy = false;
        $('#webhook-create-submit').disabled = false;
        renderList();
      }
    }
  }

  async function refresh() {
    if (!assistantId) return;
    const id = assistantId;
    const g = generation;
    try {
      const data = await api(`/assistants/${id}/webhooks`);
      if (g !== generation || !dialog.open) return;
      webhooks = Array.isArray(data.webhooks) ? data.webhooks : [];
      events = Array.isArray(data.events) ? data.events : [];
      publicBaseUrl = data.publicBaseUrl || location.origin;
      renderDocs();
      renderList();
      renderEvents();
    } catch (error) {
      if (g === generation) showError(error.message);
    }
  }

  $('#webhook-create-form').onsubmit = async e => {
    e.preventDefault();
    const name = $('#webhook-name').value.trim();
    const bypassQuiet = $('#webhook-bypass-quiet').checked;
    if (!name) return;
    await runAction(async () => {
      const res = await api(`/assistants/${assistantId}/webhooks`, { name, bypassQuiet });
      $('#webhook-name').value = '';
      revealed = { name: res.webhook.name, url: res.url, token: res.token };
      exampleTab = 'text';
      renderRevealed();
      toast(`已创建 Webhook「${res.webhook.name}」`);
      await refresh();
    });
  };

  $('#webhooks-refresh').onclick = () => void refresh();
  $('#webhooks-close').onclick = () => dialog.close();

  function reset() {
    generation++;
    assistantId = null;
    busy = false;
    webhooks = [];
    events = [];
    revealed = null;
    showError('');
    renderRevealed();
    if (dialog.open) dialog.close();
  }

  dialog.addEventListener('close', () => {
    generation++;
    assistantId = null;
    busy = false;
    revealed = null;
    renderRevealed();
  });

  return {
    reset,
    onLiveUpdate() {
      if (dialog.open && assistantId) void refresh();
    },
    async open(id) {
      reset();
      assistantId = id;
      showError('');
      $('#webhook-name').value = '';
      $('#webhook-bypass-quiet').checked = true;
      renderRevealed();
      if (!dialog.open) dialog.showModal();
      await refresh();
    },
  };
}
