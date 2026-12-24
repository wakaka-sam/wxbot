# 支付宝支付与点数计费说明

`wxbot-platform` 内置了零外部 SDK 依赖的支付宝开放平台（RSA2）接入与点数钱包体系，默认运行在 `beta_free` 模式，不影响现有用户；配置好支付宝参数并开启 `enforced` 模式后即可实现「余额用完需支付宝充值后继续使用」。

## 1. 支持的支付宝产品与路由策略

参考 `sub2api` 的多端路由策略，支持 3 种支付宝官方能力：
- **当面付（`alipay.trade.precreate`）**：桌面端优先生成可扫描二维码；开启 `PLATFORM_ALIPAY_MOBILE_PRECREATE_DEEP_LINK=1` 时，手机浏览器也走 `precreate` 并生成 `alipays://` 一键拉起链接（只需签约当面付即可覆盖双端）。
- **电脑网站支付（`alipay.trade.page.pay`）**：`auto` 模式下当面付不可用时自动降级，或设 `PLATFORM_ALIPAY_PAYMENT_MODE=redirect` 强制走新标签页收银台。
- **手机网站支付（`alipay.trade.wap.pay`）**：手机端未开启 `mobilePrecreateDeepLink` 时使用。
- **微信内置浏览器兼容**：检测到 `MicroMessenger` 时不强跳支付宝协议，改为展示当面付二维码并引导长按/截图扫码或「在默认浏览器打开」。

## 2. 环境变量配置（`/etc/wxbot-platform.env`）

推荐将密钥保存为 `0600` 权限 PEM 文件，避免在 `.env` 中写多行私钥：

```env
PLATFORM_BILLING_MODE=beta_free
PLATFORM_FREE_GRANT_CREDITS=300
PLATFORM_ALIPAY_APP_ID=你的AppID
PLATFORM_ALIPAY_PRIVATE_KEY_FILE=/root/.config/wxbot-platform/alipay-app-private.pem
PLATFORM_ALIPAY_PUBLIC_KEY_FILE=/root/.config/wxbot-platform/alipay-public.pem
PLATFORM_ALIPAY_PAYMENT_MODE=auto
PLATFORM_ALIPAY_MOBILE_PRECREATE_DEEP_LINK=1
```

在支付宝开放平台（沙箱可设 `PLATFORM_ALIPAY_GATEWAY=https://openapi-sandbox.dl.alipaydev.com/gateway.do`）配置异步通知地址：
- `https://wxbot.wakaka007.cn/api/payments/alipay/notify`

## 3. 计费拦截与到账闭环

- **拦截入口**：
  - 网页发消息：余额 `<= 0` 且处于 `enforced` 模式时返回 `402 INSUFFICIENT_CREDITS`，工作台展示充值拦截横幅。
  - 微信发消息：自动回复余额不足提醒，并附带 30 分钟有效的专属充值链接（`/billing?billing_token=...`，仅限查看余额与下单查单，不越权暴露聊天与文件）。
  - 自动任务：智能任务（`agent` 模式）在入队及执行前均校验余额；轻量提醒（`reminder`）不扣费也不拦截。
  - 快捷命令：`/pay`、`/usage`、`/help`、`/status`、`/account` 在欠费时仍可正常使用。
- **三保险确认到账**：
  1. 支付宝异步回调 `POST /api/payments/alipay/notify`（RSA2 验签 + `app_id` 与实付金额分精确核对 + SQLite 事务幂等入账）。
  2. 前端支付弹窗每 3 秒轮询，服务端主动调 `alipay.trade.query` 补单。
  3. 后台定时任务每 30 秒对挂起订单执行主动查单与 30 分钟超时关单（取消/关单前先查单，防止已支付订单误关闭）。
- **到账通知**：订单完成入账后，平台自动向用户微信和网页会话推送到账通知并实时刷新余额，立即解锁继续使用。

## 4. 管理员接口

管理员无需重启服务即可动态切换计费模式、查看订单或给用户手工调账：
- `GET /api/admin/payments/overview`：查看计费配置、营收统计与最近订单。
- `POST /api/admin/payments/config`：`{"billingMode":"enforced","freeGrantCredits":300}`。
- `POST /api/admin/payments/users/:userId/adjust`：`{"delta":1000,"note":"活动赠送","exempt":false}`。
