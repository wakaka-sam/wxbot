import { constants } from 'node:fs';
import { readFile, open } from 'node:fs/promises';
import { join } from 'node:path';
import { installFile } from './grok-video-tools.js';
import { HISTORY_INSTRUCTIONS } from './history-protocol.js';
export { HISTORY_INSTRUCTIONS, historyTurnHint } from './history-protocol.js';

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
      throw new Error('历史检索工具文件与当前版本不一致');
    }
  } finally {
    for (const file of handles.reverse()) await file.close();
  }
}

export async function installHistoryTools(home, { node = process.execPath, visibleHome = '/home/assistant' } = {}) {
  for (const name of ['history-protocol.js', 'history-client.js', 'grok-video-client.js']) {
    const content = await readFile(new URL('./' + name, import.meta.url));
    const parts = ['.local', 'share', 'wxbot-tools', name];
    await installFile(home, parts, content, 0o600);
    await verifyFile(home, parts, content);
  }
  await installFile(home, ['.local', 'share', 'wxbot-tools', 'package.json'], '{"type":"module"}\n', 0o600);
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  await installFile(
    home,
    ['.local', 'bin', 'wxbot-history'],
    `#!/bin/sh\nexport WXBOT_HISTORY_RELAY=${quote(join(visibleHome, '.local/share/wxbot-history'))}\nexec ${quote(node)} ${quote(join(visibleHome, '.local/share/wxbot-tools/history-client.js'))} "$@"\n`,
    0o700
  );
  await installFile(
    home,
    ['.agents', 'skills', 'wxbot-history', 'SKILL.md'],
    `---\nname: wxbot-history\ndescription: 只读检索当前助手的历史聊天记录（关键词搜索、查看前后文、按序号区间读取），用于回忆超出当前上下文窗口的过往讨论。\n---\n\n${HISTORY_INSTRUCTIONS}\n`,
    0o600
  );
}
