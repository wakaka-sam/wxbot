import { constants } from 'node:fs';
import { readFile,open } from 'node:fs/promises';
import { join } from 'node:path';
import { installFile } from './grok-video-tools.js';
import { ORGANIZER_INSTRUCTIONS } from './organizer-protocol.js';
export { ORGANIZER_INSTRUCTIONS, organizerTurnHint } from './organizer-protocol.js';
async function verifyFile(home,parts,expected){
 const handles=[];
 try{
  let dir=await open(home,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);handles.push(dir);
  for(const part of parts.slice(0,-1)){dir=await open(`/proc/self/fd/${dir.fd}/${part}`,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);handles.push(dir);}
  const file=await open(`/proc/self/fd/${dir.fd}/${parts.at(-1)}`,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);handles.push(file);
  const stat=await file.stat();if(!stat.isFile()||stat.size!==Buffer.byteLength(expected)||!(await file.readFile()).equals(Buffer.from(expected)))throw new Error('工具文件与当前版本不一致');
 }finally{for(const file of handles.reverse())await file.close();}
}
export async function installOrganizerTools(home,{node=process.execPath,visibleHome='/home/assistant'}={}){
 for(const name of ['organizer-protocol.js','organizer-client.js','grok-video-client.js']){const content=await readFile(new URL('./'+name,import.meta.url)),parts=['.local','share','wxbot-tools',name];await installFile(home,parts,content,0o600);await verifyFile(home,parts,content);}
 await installFile(home,['.local','share','wxbot-tools','package.json'],'{"type":"module"}',0o600);
 const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
 await installFile(home,['.local','bin','wxbot-organize'],`#!/bin/sh\nexport WXBOT_ORGANIZER_RELAY=${quote(join(visibleHome,'.local/share/wxbot-organizer'))}\nexec ${quote(node)} ${quote(join(visibleHome,'.local/share/wxbot-tools/organizer-client.js'))} "$@"\n`,0o700);
 await installFile(home,['.agents','skills','wxbot-organizer','SKILL.md'],`---\nname: wxbot-organizer\ndescription: 管理当前用户的待办事项（todo）和资料收藏（collection）。\n---\n\n${ORGANIZER_INSTRUCTIONS}\n\n使用 \`wxbot-organize --help\` 查看完整 JSON 请求字段与示例。\n`,0o600);
}
