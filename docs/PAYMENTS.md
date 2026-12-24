# 月卡计费、闲鱼自动发卡与支付宝收单说明

`wxbot-platform` 采用 **月卡会员制**（默认：月卡 ¥6 / 30 天、季卡 ¥16 / 90 天、年卡 ¥58 / 365 天，多张卡密或续费自动顺延叠加），默认运行在 `beta_free` 模式，开启 `enforced` 后对未开通或已到期用户进行双端拦截。

## 1. 闲鱼月卡自动托管与兑换码（推荐快速启动）

无需营业执照和 ICP 备案，配合闲管家 / 阿奇索即可 24 小时自动发货：
- **用户兑换**：
  - 微信发送 `/redeem WX-XXXX-XXXX-XXXX`（别名 `/code`、`/cdk`，支持直接粘贴整段闲鱼发货消息自动识别提取），到期拦截状态下仍可直接核销并立即解锁。
  - 网页打开 `/billing`（或微信推送的免登链接 `/billing?billing_token=...`），在顶部输入框粘贴兑换。
- **管理员批量导码**：
  - 登录网页打开 `/billing`，展开底部「管理员：闲鱼月卡发卡与计费设置」即可：
    - 一键切换 `beta_free` / `enforced`
    - 配置闲鱼商品链接 / 闲鱼口令 / 购买提示（实时生效，无需重启）
    - 批量生成 1–500 条月卡卡密，一键复制纯卡密（每行一条，直接导入闲管家/阿奇索）或安全发货话术
    - 查看核销记录，遇到退款一键作废未使用的码
- **动态取卡 API**：
  - 配置 `PLATFORM_FULFILL_TOKEN_FILE` 后，外部托管工具可调：
    ```bash
    curl -X POST https://wxbot.wakaka007.cn/api/payments/fulfill/issue-code \
      -H "Authorization: Bearer $FULFILL_TOKEN" \
      -H "Content-Type: application/json" \
      -d '{"externalOrderId":"XY202612240001","planId":"month_1","channel":"xianyu"}'
    ```
  - 以 `(channel, externalOrderId)` 做唯一幂等防重。

## 2. 支付宝官方直连（可选，拿到营业执照后随时开启）

支持当面付（`alipay.trade.precreate`）、电脑网站支付（`alipay.trade.page.pay`）与手机网站支付（`alipay.trade.wap.pay`），异步通知地址：`https://wxbot.wakaka007.cn/api/payments/alipay/notify`。

## 3. 拦截规则与管理员接口

- **拦截范围**：`enforced` 模式下，普通用户未开通或 `plan_expires_at <= now` 时，网页聊天返回 `402 MEMBERSHIP_REQUIRED`，微信聊天回复月卡开通提示与专属链接，智能定时任务（`agent`）暂停执行；轻量提醒（`reminder`）、管理员、白名单用户及 `/pay` `/redeem` `/usage` `/help` 命令不受拦截。
- **管理员接口**：
  - `GET /api/admin/payments/overview`
  - `POST /api/admin/payments/config`：`{"billingMode":"enforced","freeTrialDays":0}`
  - `POST /api/admin/payments/users/:userId/adjust`：`{"days":30,"note":"活动赠送","exempt":false}`（支持 `clearExpiry: true` 立即置为到期）
