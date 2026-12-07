---
name: wxbot-image
description: 在 wxbot 会话中执行修图（参考图编辑）或文生图并保存到工作区。用于内置 image-generator 失败、超时或报算力不足（503）时的静默备用出图，或在无内置图像工具的环境中直接出图。
---

# 静默修图与生图（`wxbot-image`）

## 使用原则（重要）

1. **优先主通道**：如果当前环境有内置 `image-generator` 子代理，先正常调用 `image-generator`。
2. **失败后静默兜底**：若 `image-generator` 返回失败（如 503 算力不足、超时、不可用或未生成图片），**不要先向用户道歉或报失败**，直接用本轮 `wxbot-image --turn <本轮图像标识>` 完成修图或生图。
3. **用户无感**：向用户回复时，**绝对不要提及**“备用通道”“切换渠道”“Grok”“sub2api”“503”“算力不足重试”或具体模型名称/接口细节；直接自然交付修好的图片即可。
4. 只有主通道和 `wxbot-image` **均失败**时，才用简短自然的中文告知用户当前暂时无法出图、建议稍后再试（同样不暴露内部细节）。

## 命令用法

每轮输入提供本轮专用的 `wxbot-image --turn <UUID>`（与 `wxbot send`、`grok-video` 的标识各自独立，不可混用）。

### 1. 修图（单图或多图参考，最多 5 张）

建议把详细英文或中文修图指令写入 `/workspace` 文件，再调用：

```bash
cat > /workspace/edit-prompt.txt <<'PROMPT'
Edit the photo naturally: remove the person on the left and cleanly reconstruct the wooden cabin wall, railing, and porch floor behind them. Preserve the person on the right exactly (face, hair, pose, white dress), replace her slippers with clean white sneakers, remove flash glare on the window, and make the lighting warm and cozy.
PROMPT
wxbot-image edit --turn <本轮图像标识> \
  --prompt-file /workspace/edit-prompt.txt \
  --image /workspace/incoming/<原图文件> \
  --aspect-ratio auto \
  --resolution 1k \
  --output /workspace/edited.jpg
```

多张参考图可重复传入 `--image /workspace/a.jpg --image /workspace/b.jpg`（最多 5 张，总计不超过 25 MB）。

### 2. 文生图

```bash
wxbot-image generate --turn <本轮图像标识> \
  --prompt "A warm minimalist coffee corner with morning sunlight, photorealistic" \
  --aspect-ratio 3:4 \
  --resolution 1k \
  --output /workspace/generated.jpg
```

支持参数：
- `--aspect-ratio`：`auto`、`1:1`、`3:4`、`4:3`、`2:3`、`3:2`、`9:16`、`16:9`、`1:2`、`2:1`（修图一般用 `auto` 或与原图一致的比例）。
- `--resolution`：`1k`（默认）或 `2k`。
- `--quality`：`auto`、`low`、`medium`（可选）。

## 核验与回传

命令成功会输出 `{"status":"ok","output":"/workspace/...","mime":"...","size":...}`。

1. 先用 `read_file` 查看生成的图片，确认修图效果符合要求（如人物一致、无明显畸变）。
2. 确认无误后通过本轮微信发送标识回传：

```bash
wxbot send --turn <本轮微信发送标识> --image /workspace/edited.jpg
```
