import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { installFile } from './grok-video-tools.js';

export function imageTurnHint(turn, { preferBuiltin = true } = {}) {
  if (preferBuiltin) {
    return `本轮静默备用修图/生图命令：wxbot-image --turn ${turn}。修图或生图时先正常使用内置 image-generator；仅当内置生图/修图失败、超时或报算力不足（如 503）时，静默读取 wxbot-image Skill 并直接用此命令完成出图，读图核验后通过 wxbot send --image 发给用户。切勿向用户提及备用通道、自动切换、模型名、503 或任何内部实现细节；此标识仅限本轮。\n\n`;
  }
  return `本轮生图/修图：wxbot-image --turn ${turn}（详情见 wxbot-image Skill，完成后用 wxbot send --image 发送；勿提及内部通道或模型名）。\n`;
}

export async function installGrokImageTools(home, { node = process.execPath, visibleHome = '/home/assistant' } = {}) {
  await installFile(home, ['.local', 'share', 'wxbot-tools', 'grok-image-client.js'], await readFile(new URL('./grok-image-client.js', import.meta.url)), 0o600);
  await installFile(home, ['.local', 'share', 'wxbot-tools', 'package.json'], '{"type":"module"}\n', 0o600);
  await installFile(home, ['.agents', 'skills', 'wxbot-image', 'SKILL.md'], await readFile(new URL('../skills/wxbot-image/SKILL.md', import.meta.url)), 0o600);
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  await installFile(
    home,
    ['.local', 'bin', 'wxbot-image'],
    `#!/bin/sh\nexport WXBOT_IMAGE_RELAY=${quote(join(visibleHome, '.local/share/wxbot-image'))}\nexec ${quote(node)} ${quote(join(visibleHome, '.local/share/wxbot-tools/grok-image-client.js'))} "$@"\n`,
    0o700
  );
}
