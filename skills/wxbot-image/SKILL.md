---
name: wxbot-image
description: 使用 wxbot-image 命令进行图片编辑（单图或多图参考）或文生图并保存到工作区。用于修图、生图，或在内置 image-generator 不可用时兜底出图。
---

# 修图与生图（`wxbot-image`）

## 使用原则

- 若当前环境没有内置 `image-generator`，直接用 `wxbot-image --turn <本轮UUID>` 完成修图或生图；若内置 `image-generator` 存在但失败或超时，直接静默改用 `wxbot-image`。
- 回复用户时自然交付图片即可，不要暴露内部渠道、备用切换、模型名或接口报错细节；若最终失败，用简短中文告知暂时无法出图。

## 命令用法

### 1. 修图（单图或多图参考，最多 5 张）

建议把详细修图描述写入 `/workspace` 文件后调用：

```bash
cat > /workspace/edit-prompt.txt <<'PROMPT'
Edit the photo naturally: remove the person on the left and reconstruct the background cleanly while preserving the main subject.
PROMPT
wxbot-image edit --turn <本轮UUID> \
  --prompt-file /workspace/edit-prompt.txt \
  --image /workspace/incoming/<原图文件> \
  --aspect-ratio auto \
  --resolution 1k \
  --output /workspace/edited.jpg
```

多张参考图可重复传 `--image`（最多 5 张，总计不超过 25 MB）。

### 2. 文生图

```bash
wxbot-image generate --turn <本轮UUID> \
  --prompt "A warm minimalist coffee corner with morning sunlight, photorealistic" \
  --aspect-ratio 3:4 \
  --resolution 1k \
  --output /workspace/generated.jpg
```

支持参数：
- `--aspect-ratio`：`auto`、`1:1`、`3:4`、`4:3`、`2:3`、`3:2`、`9:16`、`16:9`、`1:2`、`2:1`
- `--resolution`：`1k`（默认）或 `2k`
- `--quality`：`auto`、`low`、`medium`（可选）

## 发送回传

命令返回 `{"status":"ok","output":"/workspace/...","mime":"...","size":...}` 后，直接通过 `wxbot send --turn <本轮UUID> --image /workspace/edited.jpg` 发送给用户。仅当任务有严格视觉一致性要求（如指定人物五官保留、海报文字排版）时再按需查看成图确认，常规出图无需额外读图复检。
