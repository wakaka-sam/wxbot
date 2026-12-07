import {createHash} from 'node:crypto';
import {AppError} from './store.js';
export const WINDOW_MS=24*3600000;
export const WINDOW_REMINDER_AFTER_MS=23*3600000;
const defaults={quiet:null,finalOnly:false,digestMinutes:0,windowReminder:true};
export const notificationPreferences=(store,id)=>({...defaults,...store.get(`notifications:${id}`)});
export function updateNotifications(store,id,patch){
 if(!patch||typeof patch!=='object'||Array.isArray(patch)||Object.keys(patch).some(k=>!['quiet','finalOnly','digestMinutes','windowReminder'].includes(k)))throw new AppError(400,'通知设置字段无效');
 const p={...notificationPreferences(store,id),...patch};
 if(typeof p.finalOnly!=='boolean'||typeof p.windowReminder!=='boolean'||!Number.isInteger(p.digestMinutes)||p.digestMinutes<0||p.digestMinutes>1440)throw new AppError(400,'通知偏好参数无效：摘要间隔为 0–1440 整数分钟，开关须为布尔值');
 if(p.quiet!==null){
  if(typeof p.quiet!=='object'||Object.keys(p.quiet).some(k=>!['start','end'].includes(k))||![p.quiet.start,p.quiet.end].every(t=>typeof t==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(t))||p.quiet.start===p.quiet.end)throw new AppError(400,'免打扰起止时间须为不同的 HH:mm，使用北京时间');
 }
 store.tx(()=>{
  store.set(`notifications:${id}`,p);
  if(!p.windowReminder)store.db.prepare("UPDATE outbox SET state='skipped',error='已关闭 24 小时回复提醒',updated_at=? WHERE assistant_id=? AND state='pending' AND json_extract(payload,'$.notice')='window'").run(new Date().toISOString(),id);
 });
 return p;
}
export function isQuiet(p,now=Date.now()){
 if(!p.quiet)return false;
 const time=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now),{start,end}=p.quiet;
 return start<end?time>=start&&time<end:time>=start||time<end;
}
export function notificationKind(store,row,payload){
 if(payload.notice)return payload.notice;
 return row.job_id?(store.db.prepare('SELECT kind FROM jobs WHERE id=?').get(row.job_id)?.kind==='schedule'?'task':'reply'):'direct';
}
export function windowReminderInvalid(engine,id,payload,prefs,now=Date.now()){
 if(!prefs.windowReminder)return '已关闭 24 小时回复提醒';
 const c=engine.runtimes.get(id)?.channel.snapshot();
 if(!c?.account||c.waitingForFirstMessage||(payload.windowAccountId&&c.account.id!==payload.windowAccountId))return '微信连接已变更';
 if(c.replyBudget&&payload.windowEpoch!=null&&c.replyBudget.epoch!==payload.windowEpoch)return '已收到新的微信消息，对话窗口已刷新';
 if(Number.isFinite(payload.windowExpiresAt)&&now>=payload.windowExpiresAt)return '已超过 24 小时回复窗口';
 return null;
}
export function tickWindowReminders(engine,now=Date.now()){
 const store=engine.store;
 for(const [id,runtime] of engine.runtimes.entries()){
  try{
   if(!store.assistant(id)?.active||!engine.connected(id))continue;
   if(!notificationPreferences(store,id).windowReminder)continue;
   const c=runtime.channel.snapshot(),account=c?.account,budget=c?.replyBudget;
   if(!account?.id||!account?.userId||c.waitingForFirstMessage)continue;
   if(!budget||!budget.epoch||!budget.lastInboundAt||budget.remaining<=0)continue;
   const lastInboundMs=Date.parse(budget.lastInboundAt);
   if(!Number.isFinite(lastInboundMs))continue;
   const elapsed=now-lastInboundMs;
   if(elapsed<WINDOW_REMINDER_AFTER_MS||elapsed>=WINDOW_MS)continue;
   const sourceKey=`window-reminder:${account.id}:${budget.epoch}`;
   if(store.db.prepare('SELECT 1 FROM messages WHERE assistant_id=? AND source_key=?').get(id,sourceKey))continue;
   const remainingMinutes=Math.max(1,Math.ceil((WINDOW_MS-elapsed)/60000));
   const body=`【24 小时回复提醒】距离你上次在微信发消息已接近 24 小时（约剩 ${remainingMinutes} 分钟）。如需继续接收助手的自动推送与定时提醒，请在微信里回复任意一条消息（例如“继续”）以刷新对话窗口。\n\n如需关闭此提醒，请发送 /notify window off 或在网页「通知偏好」中关闭。`;
   const deliveries=engine.textDeliveries(id,body,sourceKey);
   if(!deliveries.length)continue;
   const message=store.tx(()=>{
    if(store.db.prepare('SELECT 1 FROM messages WHERE assistant_id=? AND source_key=?').get(id,sourceKey))return null;
    const m=store.addMessage(id,{role:'system',kind:'status',text:body,source:'window-reminder',sourceKey});
    for(const d of deliveries)store.queueDelivery(d.id,id,{...d.payload,notice:'window',windowAccountId:account.id,windowEpoch:budget.epoch,windowExpiresAt:lastInboundMs+WINDOW_MS});
    return m;
   });
   if(message)engine.publish(id,'message',message);
  }catch(error){engine.publish(id,'error',{message:`24 小时回复提醒检查失败：${error.message}`});}
 }
}
// Freeze a bounded digest and mark its source receipts in the same transaction.
// Retries only deliver the frozen outbox item; they never rebuild/resend it.
export function buildDigests(engine,id,prefs,now=Date.now()){
 if(!prefs.digestMinutes||isQuiet(prefs,now))return;
 const store=engine.store,groups=new Map();
 for(const row of store.deliveries(id)){
  const p=JSON.parse(row.payload);
  if(notificationKind(store,row,p)!=='task'||p.attachment)continue;
  const job=row.job_id&&store.db.prepare('SELECT state FROM jobs WHERE id=?').get(row.job_id);if(job&&['pending','running'].includes(job.state))continue;
  const key=JSON.stringify(p.binding);if(!groups.has(key))groups.set(key,[]);groups.get(key).push({row,p});
 }
 for(const group of groups.values()){
  if(Date.parse(group[0].row.created_at)+prefs.digestMinutes*60000>now)continue;
  const selected=group.slice(0,3),key=createHash('sha256').update(selected.map(x=>x.row.id).join(':')).digest('hex'),messageId='digest-'+key;
  const text='任务摘要\n\n'+selected.map(({row,p},i)=>{const task=row.job_id&&store.db.prepare('SELECT s.name FROM schedules s JOIN jobs j ON j.schedule_id=s.id WHERE j.id=?').get(row.job_id);return `${i+1}. ${task?.name||'自动任务'}\n${Array.from(p.text).slice(0,260).join('')}${Array.from(p.text).length>260?'…':''}`;}).join('\n\n')+'\n\n完整结果请查看网页聊天或任务执行记录。';
  const message=store.tx(()=>{
   const m=store.addMessage(id,{id:messageId,role:'system',kind:'summary',text,source:'notification-digest'});
   for(const d of engine.textDeliveries(id,text,messageId))store.queueDelivery(d.id,id,{...d.payload,binding:selected[0].p.binding,notice:'digest'});
   for(const {row} of selected)store.deliveryState(row.id,'skipped',`已合并至任务摘要 ${messageId}`);
   return m;
  });engine.publish(id,'message',message);
 }
}
