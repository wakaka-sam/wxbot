import { constants } from 'node:fs';
import { readFile, open } from 'node:fs/promises';
import { join } from 'node:path';
import { installFile } from './grok-video-tools.js';
import { COMMAND_INSTRUCTIONS } from './command-protocol.js';
export { COMMAND_INSTRUCTIONS, commandTurnHint } from './command-protocol.js';

async function verifyFile(home, parts, expected) {
  const handles = [];
  try {
    let dir = await open(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    handles.push(dir);
    for (const part of parts.slice(0, -1)) {
      dir = await open(`/proc/self/fd/${dir.fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      handles.push(dir);
    }
    const file = await open(`/proc/self/fd/${dir.fd}/${parts.at(-1)}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    handles.push(file);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== Buffer.byteLength(expected) || !(await file.readFile()).equals(Buffer.from(expected))) {
      throw new Error('平台指令工具文件与当前版本不一致');
    }
  } finally {
    for (const file of handles.reverse()) await file.close();
  }
}

export async function installCommandTools(home, { node = process.execPath, visibleHome = '/home/assistant' } = {}) {
  for (const name of ['command-protocol.js', 'command-client.js', 'grok-video-client.js']) {
    const content = await readFile(new URL('./' + name, import.meta.url));
    const parts = ['.local', 'share', 'wxbot-tools', name];
    await installFile(home, parts, content, 0o600);
    await verifyFile(home, parts, content);
  }
  await installFile(home, ['.local', 'share', 'wxbot-tools', 'package.json'], '{"type":"module"}\n', 0o600);
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  await installFile(
    home,
    ['.local', 'bin', 'wxbot-cmd'],
    `#!/bin/sh\nexport WXBOT_CMD_RELAY=${quote(join(visibleHome, '.local/share/wxbot-cmd'))}\nexec ${quote(node)} ${quote(join(visibleHome, '.local/share/wxbot-tools/command-client.js'))} "$@"\n`,
    0o700
  );
  await installFile(
    home,
    ['.agents', 'skills', 'wxbot-commands', 'SKILL.md'],
    `---\nname: wxbot-commands\ndescription: 调用当前用户的 wxbot 平台指令（查询/重置第三方直连 API Key 与 Base URL、查看美元额度与用量、套餐充值、兑换码充值、获取邀请链接、查看/切换模型与思考强度、账号与实时状态、通知免打扰、Webhook、任务模板、提交反馈与命令帮助）。用户用自然语言询问或请求这些操作时直接调用。\n---\n\n${COMMAND_INSTRUCTIONS}\n`,
    0o600
  );
}
