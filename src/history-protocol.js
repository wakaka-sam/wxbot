export const HISTORY_INSTRUCTIONS = `当用户提到过去讨论过的事项、决定、文件或报价，而当前上下文里没有相关细节时，使用只读工具 wxbot-history 检索本助手的历史聊天记录；普通独立新问题无需调用。
支持 4 种只读操作（支持命令行参数或 stdin JSON，均需带本轮 --turn <UUID>）：
- 关键词搜索：wxbot-history search --turn <UUID> --q "关键词" [--limit 10] [--before 消息序号]
- 查看某条消息前后文：wxbot-history context --turn <UUID> --seq <消息序号>
- 按序号区间读取（配合历史话题目录中的 #from-to）：wxbot-history range --turn <UUID> --from <起始序号> --to <结束序号> [--limit 20]
- 查看最近对话：wxbot-history recent --turn <UUID> [--limit 15] [--before 消息序号]
仅能读取当前助手自己的聊天记录，不支持修改或跨助手查询。`;

export function historyHelp() {
  return `用法：
  wxbot-history search --turn <UUID> --q "关键词" [--limit 10] [--before SEQ]
  wxbot-history context --turn <UUID> --seq <SEQ>
  wxbot-history range --turn <UUID> --from <START_SEQ> --to <END_SEQ> [--limit 20]
  wxbot-history recent --turn <UUID> [--limit 15] [--before SEQ]
  或通过 stdin JSON：wxbot-history --turn <UUID> <<< '{"action":"search","q":"关键词"}'

${HISTORY_INSTRUCTIONS}`;
}

export const historyTurnHint = turn => `本轮历史检索：wxbot-history --turn ${turn}（只读查过往对话，支持 search / context / range / recent，详情见 wxbot-history Skill 或 --help）。\n`;

const ALLOWED_KEYS = {
  search: new Set(['action', 'q', 'before', 'limit']),
  context: new Set(['action', 'seq']),
  range: new Set(['action', 'fromSeq', 'toSeq', 'limit']),
  recent: new Set(['action', 'before', 'limit']),
};

function positiveInt(val, name, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(val);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error(`${name} 须为 1–${max} 的整数`);
  return n;
}

export function validateHistoryRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('历史检索请求须为 JSON 对象');
  const action = String(raw.action || '').trim();
  const allowed = ALLOWED_KEYS[action];
  if (!allowed) throw new Error('不支持的 action（可选：search / context / range / recent）');
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`不支持的字段：${key}`);
  }
  if (action === 'search') {
    const q = typeof raw.q === 'string' ? raw.q.trim() : '';
    if (!q || q.length > 100) throw new Error('搜索关键词 q 须为 1–100 个字符');
    return {
      action,
      q,
      ...(raw.before !== undefined ? { before: positiveInt(raw.before, 'before') } : {}),
      ...(raw.limit !== undefined ? { limit: positiveInt(raw.limit, 'limit', 20) } : {}),
    };
  }
  if (action === 'context') {
    return { action, seq: positiveInt(raw.seq, 'seq') };
  }
  if (action === 'range') {
    const fromSeq = positiveInt(raw.fromSeq, 'fromSeq');
    const toSeq = positiveInt(raw.toSeq, 'toSeq');
    if (toSeq < fromSeq) throw new Error('toSeq 不能小于 fromSeq');
    return {
      action,
      fromSeq,
      toSeq,
      ...(raw.limit !== undefined ? { limit: positiveInt(raw.limit, 'limit', 30) } : {}),
    };
  }
  return {
    action,
    ...(raw.before !== undefined ? { before: positiveInt(raw.before, 'before') } : {}),
    ...(raw.limit !== undefined ? { limit: positiveInt(raw.limit, 'limit', 30) } : {}),
  };
}
