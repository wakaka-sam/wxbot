# 开放 Webhook 图文推送说明

平台支持为每个助手创建独立的开放 Webhook 链接，方便第三方系统（监控告警、GitHub Actions、n8n、定时脚本、业务后端等）直接向用户的微信与网页工作台推送**纯文本、纯图片或图文消息**。

- Webhook 推送**直接投递**到用户的微信与工作台消息流，**不触发 AI 模型**，也**不打断**当前正在执行的对话。
- 每个助手最多创建 **20** 个 Webhook；所有 Webhook 按用户严格隔离。
- 完整 Token（`wh_...`）仅在**创建**或**重置链接**时展示一次，服务端仅保存 SHA-256 哈希。

## 一、管理入口

- **网页端**：左侧栏「开放 Webhook」（路由 `/webhooks`）— 支持创建、复制地址与示例、发送测试、启停、切换免打扰策略、重置链接、删除及实时查看微信投递状态。
- **微信 / 网页快捷命令**：
  - `/webhook` 或 `/webhook list` — 查看当前所有 Webhook
  - `/webhook create <名称>` — 创建并获取专属推送地址
  - `/webhook pause <ID前缀>` / `/webhook resume <ID前缀>` — 停用 / 启用
  - `/webhook rotate <ID前缀>` — 重置链接（旧地址立即失效）
  - `/webhook delete <ID前缀>` — 删除 Webhook

## 二、调用方式

支持以下两种传参鉴权方式（均使用 `POST`）：

1. **URL 路径携带 Token**（推荐，最方便）：
   `POST https://wxbot.wakaka007.cn/webhooks/<TOKEN>`
2. **请求头携带 Token**（适合不希望 Token 出现在 URL 日志中的系统）：
   `POST https://wxbot.wakaka007.cn/webhooks`
   搭配 `Authorization: Bearer <TOKEN>` 或 `X-Webhook-Token: <TOKEN>`

### 1. JSON 推送（`application/json`，最大 28 MB）

字段说明：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `title` | string | 否 | 标题，最多 80 字 |
| `text` / `content` / `message` | string | 否* | 正文，最多 3000 字（`title`、`text`、`images` 至少提供一项） |
| `image` / `images` | object \| string \| array | 否* | 最多 5 张图片（PNG / JPEG / GIF / WebP），总大小 ≤ 20 MB |
| `format` | `'prefixed'` \| `'plain'` | 否 | 默认 `prefixed`（带 `【Webhook名称 · 标题】` 前缀）；`plain` 为无方括号纯格式 |
| `requestId` / `idempotencyKey` | string | 否 | 幂等去重标识（8–100 位字母、数字、`_`、`-`）；也支持 `Idempotency-Key` 请求头 |

图片条目支持格式：
- 远程公网 HTTPS 链接：`"https://example.com/chart.png"` 或 `{"url": "https://example.com/chart.png", "name": "chart.png"}`
- Data URI：`"data:image/png;base64,iVBORw0K..."`
- Base64 对象：`{"base64": "iVBORw0K...", "name": "chart.png"}`（也兼容 `data` 字段）

```bash
# 纯文本
curl -X POST 'https://wxbot.wakaka007.cn/webhooks/wh_xxx' \
  -H 'Content-Type: application/json' \
  -d '{"title":"服务告警","text":"生产环境 CPU 超过 90%，请尽快排查。"}'

# 图文（远程 HTTPS 图片）
curl -X POST 'https://wxbot.wakaka007.cn/webhooks/wh_xxx' \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "每日报表",
    "text": "今日核心指标如图：",
    "images": [{"url": "https://example.com/report.png", "name": "report.png"}]
  }'
```

### 2. 表单上传本地图片（`multipart/form-data`，最大 22 MB）

```bash
curl -X POST 'https://wxbot.wakaka007.cn/webhooks/wh_xxx' \
  -F 'title=监控截图' \
  -F 'text=刚刚生成的趋势图' \
  -F 'image=@./chart.png'
```

支持同时上传多个 `-F 'image=@...'`（最多 5 张，总大小 ≤ 20 MB）。

### 3. 纯文本推送（`text/plain`，最大 16 KB）

```bash
curl -X POST 'https://wxbot.wakaka007.cn/webhooks/wh_xxx' \
  -H 'Content-Type: text/plain; charset=utf-8' \
  --data '构建已完成，所有测试通过。'
```

## 三、响应与状态码

- `202 Accepted`：已接收并入队投递（返回 `ok: true`, `duplicate: false`, `wechatConnected`, `event`）。
- `200 OK`：命中幂等键的重复请求（返回 `duplicate: true` 与原事件状态，不会重复发送）。
- `400 / 413 / 415`：参数、图片格式或大小超限。
- `401`：缺少 Token；`403`：Webhook 已停用；`404`：Token 不存在或已失效。
- `409`：目标用户尚未绑定微信，或同一 `requestId` 变更了推送内容。
- `429`：触发限流（单 Webhook 每分钟 30 次，单 IP 每分钟 60 次）。

## 四、安全与限制

- **SSRF 防护**：远程图片仅允许公网 `https://`（默认 443 端口），下载前解析 DNS 并拒绝本机、RFC1918 内网、链路本地/云元数据、保留网段及重定向到内网的地址；最多跟随 3 次重定向。
- **真实图片校验**：所有上传、Base64 与远程图片均按文件头魔数校验（仅允许 PNG / JPEG / GIF / WebP）。
- **免打扰控制**：每个 Webhook 默认开启「直达推送」（优先于免打扰）；可在网页端切换为「遵循免打扰」。
