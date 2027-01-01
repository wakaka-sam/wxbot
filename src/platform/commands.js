import { randomUUID,createHash } from 'node:crypto';
import { AppError } from './store.js';
import { COMMANDS,COMMAND_ALIASES,parseCommand,visibleCommands } from './command-catalog.js';
import { RUNTIME_LIMITS } from './runtime-limits.js';
import {searchMessages,messageContext} from './history-search.js';
import {notificationPreferences,updateNotifications} from './notification-preferences.js';
import {TASK_TEMPLATES,templateDraft} from './task-templates.js';
import {normalizeSchedule,nextSchedule} from './schedule-time.js';
import {organizerCommand} from './organizer-commands.js';
import {guideCommand} from './guide.js';
import {assistantModel,assistantEffort,defaultReasoningEffort,formatEffortLabel,canAssistantSwitchModel,harnessKindFor,resolveUserTierAccess,evaluateModelCommand} from './models.js';
import {assistantCreditPreview,formatUsd,formatUsageCommandText,modelPricing,summarizeAssistantCredits} from './credits.js';
import {validateCommandRequest,isMutatingToolCommand} from '../command-protocol.js';
import { MAX_MEDIA_SIZE } from '../media.js';
export {parseCommand};
const states={active:'启用',paused:'暂停',queued:'等待执行',completed:'结束',cancelled:'取消',pending:'排队',running:'执行中',done:'完成',failed:'失败',interrupted:'中断'};
const deliveryStates={pending:'待发送',sending:'发送中',sent:'微信已接收',failed:'发送失败',unknown:'结果未确认',skipped:'已跳过'};
const time=value=>value?new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'short',hour12:false}).format(new Date(value)):'无';
const short=(text,max=80)=>{text=String(text).replace(/[\x00-\x1f\x7f]/g,' ');return text.length>max?text.slice(0,max)+'…':text;};
const mdCell=value=>String(value??'').replace(/[\r\n]+/g,' ').replace(/\|/g,'\\|').trim();
function formatCommandReplyText(text){
 const lines=String(text||'').replace(/\r\n?/g,'\n').split('\n');
 const out=[];
 let prevWasTable=false;
 for(const line of lines){
  if(!line.trim())continue;
  const isTable=/^\s*\|/.test(line);
  if(out.length)out.push(isTable&&prevWasTable?'\n':'\n\n');
  out.push(line);
  prevWasTable=isTable;
 }
 return out.join('');
}
const invalid=message=>{throw new AppError(400,message);};
function help(name='',{canSwitchModel=false}={}){
 const available=visibleCommands({canSwitchModel});
 name=name.replace(/^\//,'').toLowerCase();name=COMMAND_ALIASES[name]||name;
 if(name){const all=visibleCommands({canSwitchModel,includeHidden:true});const c=all.find(c=>c.name===name);if(!c)invalid('没有这个命令。发送 /help 查看常用命令。');return `${c.summary}\n用法：${c.usage}\n示例：${c.example}`+(name==='task'?'\nID 支持至少 8 位的唯一前缀，先用 /tasks 查询。run 会真实执行并发送结果，不改变原计划；cancel 取消整个规则，pause 暂停后可恢复。history 返回最近 3 次执行，带游标可翻页。':name==='stop'?'\n保留会话和文件；周期规则仍启用，暂停周期请用 /task ID pause。已经产生的外部操作不会撤销。':name==='remind'?'\n默认北京时间。m=分钟，h=小时，d=天。workdays 仅周一至周五，不判断法定节假日。正文原样发送，不调用模型。':name==='settings'?(canSwitchModel?'\n参数只读，不能通过 /settings 修改；切换模型请用 /model 与 /modellist。':'\n参数只读，不能通过 /settings 修改。'):name==='model'?'\n支持输入模型 ID、显示名或 /modellist 中的编号；/model default 恢复默认模型。切换不打断当前回复，从下一轮对话生效并保留上下文。':name==='modellist'?'\n默认缓存 5 分钟；加 refresh（/modellist refresh）可立即重新拉取，并展示各模型 OpenRouter 美元单价与解锁档位。':name==='effort'?`\n可选 low（低）、medium（中）、high（高）、xhigh（极高）或 default（当前默认：${formatEffortLabel(defaultReasoningEffort())}）；别名 /think。切换不打断当前回复，从下一轮生效。`:name==='feedback'?'\n直接将建议、Bug 或体验问题提交给管理员；别名 /fb。':name==='invite'?'\n获取专属邀请海报、邀请码与专属链接：\n· 阶段一（拉新激活）：好友通过你的专属海报/链接注册、绑定新微信并在微信聊满 3 轮，好友立享 7 天 Max 体验（自然 3 天 + 激活加赠 4 天，$20 站内封顶，不含外部 API Key），你得 +5 天会员时长（付费月卡直接顺延，免费用户送站内 Max 体验，月限 5 次）。\n· 阶段二（好友首充）：好友首次开通 Pro（¥29）或 Max（¥60）正式月卡，双方再各得 +$8 / +$15 永久加油包（永不过期，可用外部 API Key）。\n直接发 /invite 会同步发送你的专属二维码邀请海报（长按可转发好友或朋友圈）；发 /invite text 仅返回文字与战绩。别名：/ref、/yaoqing。':name==='usage'?'\n查看免费每日额度（$1.00/天）、月卡每周额度（Pro $20/周 · Max $50/周）、永久加油包余额及各模型美元消耗明细。别名：/quota、/credits。':name==='pay'?'\n查看标准月卡（¥29）、旗舰月卡（¥60）、永久加油包（¥15=$15）与闲鱼购码入口。别名：/recharge、/billing、/topup。':name==='apikey'?'\n获取第三方工具（Codex CLI、Cursor、Cherry Studio、OpenAI SDK 等）直连所需的接口地址（Base URL）与 API Key，与当前账号共用同一份额度，无需访问其他网站。如 Key 泄露可发送 /apikey rotate（重置月卡 Key）或 /apikey rotate balance（重置加油包 Key）。别名：/key、/api。':name==='redeem'?'\n输入月卡或加油包兑换码秒到账（支持直接粘贴整段闲鱼发货消息自动识别）。别名：/code、/cdk。':'');}
 return '常用快捷命令\n'+available.map(c=>`/${c.displayName||c.name} — ${c.summary}`).join('\n')+'\n\n/help 命令名 查看示例；例如 /help remind。\n命令请单独发送，不携带附件。查询不会打断当前回复。\n如需把 / 开头的内容当普通聊天，使用双斜杠，例如 //status。';
}
function resolveTask(engine,id,ref){
 if(!/^[a-f0-9-]{8,36}$/i.test(ref||''))invalid('任务 ID 无效；请先 /tasks，复制完整 ID 或至少 8 位唯一前缀。');
 const rows=engine.store.db.prepare('SELECT * FROM schedules WHERE assistant_id=? AND id LIKE ? LIMIT 2').all(id,ref.toLowerCase()+'%');
 if(!rows.length)throw new AppError(404,'找不到自己的这个任务，请用 /tasks 查看。');
 if(rows.length>1)invalid('任务 ID 前缀不唯一，请使用完整 ID。');return rows[0];
}
function rule(spec){
 if(spec.type==='once')return `${time(spec.at)}（北京时间）`;
 if(spec.type==='interval')return `每 ${spec.minutes} 分钟`+(spec.until?`，截止 ${time(spec.until)}（北京时间）`:'');
 return `${spec.type==='weekly'?'每周'+'日一二三四五六'[spec.weekday]:spec.type==='workdays'?'周一至周五':spec.type==='monthly'?`每月 ${spec.day} 号`:'每天'} ${spec.time}（${spec.timezone}）`+(spec.until?`，截止 ${time(spec.until)}（北京时间）`:'');
}
function taskView(task){return `任务：${short(task.name)}\nID：${task.id}\n状态：${states[task.status]||task.status} · ${task.mode==='reminder'?'轻量提醒':'智能任务'}\n规则：${rule(JSON.parse(task.spec))}\n下次：${time(task.next_run_at)}（北京时间）\n内容：${short(task.prompt,600)}`;}
function duration(value){const m=value.match(/^(\d+)(m|h|d|分钟|小时|天)$/i);if(!m)invalid('时间请使用 30m、2h、1d 等格式。');const minutes=Number(m[1])*({m:1,h:60,d:1440,'分钟':1,'小时':60,'天':1440}[m[2].toLowerCase()]);if(!Number.isSafeInteger(minutes)||minutes<1||minutes>525600)invalid('提醒时间范围为 1 分钟到 1 年。');return minutes;}
function perform(engine,id,command,requestId,now,source){
 const {name,args}=command,words=args?args.split(/\s+/):[];
 const a=engine.store.assistant(id),runtime=engine.runtimes.get(id),connection=runtime?.channel.snapshot();
 if(name==='guide')return guideCommand(engine,id,args,source,requestId,now);
 if(['todo','save','collection'].includes(name))return organizerCommand(engine,id,command,requestId,now);
 const canSwitch=canAssistantSwitchModel(engine.store,id);
 if(name==='help')return {text:help(args,{canSwitchModel:canSwitch})};
 if(name==='search'){
  const m=args.match(/^(?:before:(\d+)\s+)?([\s\S]+)$/);if(!m)invalid('用法：/search 关键词');
  const h=searchMessages(engine.store,id,{q:m[2],before:m[1]?Number(m[1]):Number.MAX_SAFE_INTEGER,limit:5});
  return {text:h.results.length?h.results.map(r=>`${time(r.created_at)} · ${r.role==='user'?'你':'助手/系统'} · #${r.seq}\n${r.excerpt}\n原文：/message ${r.seq}`).join('\n\n')+(h.nextBefore?`\n下一页：/search before:${h.nextBefore} ${h.q}`:''):'未找到匹配消息。搜索普通对话和任务结果，不包含快捷命令回执。'};
 }
 if(name==='message'){
  const h=messageContext(engine.store,id,Number(args)),m=h.messages.find(m=>m.seq===h.seq);
  return {text:`#${m.seq} · ${time(m.created_at)}\n${m.text.slice(0,4000)}${m.text.length>4000?'\n内容较长，请在网页历史搜索查看全文。':''}${m.attachments?.length?'\n附件请在网页原消息中查看。':''}`};
 }
 if(name==='notify'){
  let patch;
  if(args){
   if(args==='quiet off')patch={quiet:null};
   else if(/^quiet ([01]\d|2[0-3]):[0-5]\d ([01]\d|2[0-3]):[0-5]\d$/.test(args))patch={quiet:{start:words[1],end:words[2]}};
   else if(/^final (on|off)$/.test(args))patch={finalOnly:words[1]==='on'};
   else if(/^digest (off|[0-9]+)$/.test(args))patch={digestMinutes:words[1]==='off'?0:Number(words[1])};
   else if(/^window (on|off)$/.test(args))patch={windowReminder:words[1]==='on'};
   else invalid('用法：/notify；/notify quiet 23:00 08:00；/notify quiet off；/notify final on|off；/notify digest 30|off；/notify window on|off');
  }
  const p=patch?updateNotifications(engine.store,id,patch):notificationPreferences(engine.store,id);
  return {text:`通知偏好${patch?'已保存':''}\n免打扰：${p.quiet?p.quiet.start+'–'+p.quiet.end+'（北京时间）':'关闭'}\n只推最终回复：${p.finalOnly?'开启':'关闭'}\n任务文字摘要：${p.digestMinutes?p.digestMinutes+' 分钟合并一次':'关闭'}\n24 小时回复提醒：${p.windowReminder?'开启（满 23 小时提醒，优先于免打扰）':'关闭'}\n免打扰仅延后自动回复和任务通知，网页照常显示；命令回执、主动发送与 24 小时回复提醒不受免打扰限制。附件不合并，轻量提醒也受免打扰和摘要设置影响；待办提醒受免打扰影响，但不合并摘要。`};
 }
 if(name==='webhook'){
  const base=(engine.publicUrl||'').replace(/\/+$/,'');
  const sub=(words[0]||'list').toLowerCase();
  if(!args||sub==='list'){
   const {webhooks}=engine.webhooks.list(id,{limit:1});
   if(!webhooks.length)return {text:`还没有创建 Webhook。\n发送 /webhook create 监控告警 创建第一条推送链接${base?`，或打开网页管理：${base}/webhooks`:''}。`};
   return {text:`我的 Webhook（共 ${webhooks.length} 个）\n`+webhooks.map(w=>`${short(w.name,40)} [${w.enabled?'已启用':'已停用'} · ${w.bypassQuiet?'直达':'遵循免打扰'}]\nID：${w.id}\n前缀：${w.tokenPrefix}… · 调用 ${w.totalCalls} 次`).join('\n\n')+(base?`\n\n网页管理：${base}/webhooks`:'')};
  }
  if(sub==='create'){
   const hookName=args.slice(words[0].length).trim();
   if(!hookName)invalid('用法：/webhook create 名称，例如 /webhook create 监控告警');
   const created=engine.webhooks.create(id,{name:hookName},{publicUrl:base,actorId:a.user_id});
   return {text:`已创建 Webhook「${created.webhook.name}」\nID：${created.webhook.id}\n推送地址（仅展示这一次，请妥善保存）：\n${created.url}\n\n支持 POST application/json（title/text/images）、multipart/form-data（上传本地图片）和 text/plain。`};
  }
  if(['pause','resume','rotate','delete'].includes(sub)){
   const ref=words[1];
   if(!ref||words.length>2)invalid(`用法：/webhook ${sub} <ID前缀>`);
   const row=engine.webhooks.resolveByRef(id,ref);
   if(sub==='pause'||sub==='resume'){
    const updated=engine.webhooks.update(id,row.id,{enabled:sub==='resume'},{actorId:a.user_id}).webhook;
    return {text:`Webhook「${short(updated.name)}」已${sub==='resume'?'启用':'停用'}。\nID：${updated.id}`};
   }
   if(sub==='rotate'){
    const rotated=engine.webhooks.rotate(id,row.id,{publicUrl:base,actorId:a.user_id});
    return {text:`已重置 Webhook「${short(rotated.webhook.name)}」链接，旧地址已立即失效。\n新推送地址（仅展示这一次）：\n${rotated.url}`};
   }
   engine.webhooks.remove(id,row.id,{actorId:a.user_id});
   return {text:`已删除 Webhook「${short(row.name)}」（ID：${row.id}）。`};
  }
  invalid(help('webhook'));
 }
 if(name==='templates'){
  if(args)invalid('用法：/templates');
  return {text:'任务模板\n'+TASK_TEMPLATES.map(t=>`${t.id} — ${t.name}\n/template ${t.id} preview ${t.time} ${t.topic}`).join('\n\n')+'\n先 preview 预览，改为 create 才会创建。网页“自动任务”也可选择模板。'};
 }
 if(name==='template'){
  const m=args.match(/^(\w+)\s+(preview|create)\s+(\S+)\s+([\s\S]+)$/);if(!m)invalid('用法：/template morning preview 09:00 科技动态；把 preview 改为 create 创建');
  let draft,spec;try{draft=templateDraft(m[1],m[4],m[3]);spec=normalizeSchedule(draft.spec,now);}catch(e){invalid(e.message);}
  const next=nextSchedule(spec,now);
  if(m[2]==='preview')return {text:`模板：${draft.name}\n规则：${rule(spec)}\n下次：${time(next)}（北京时间）\n内容：${draft.prompt}\n尚未创建。创建：/template ${m[1]} create ${m[3]} ${m[4]}`};
  const task=engine.schedules.request(id,{action:'add',requestId,...draft,spec},now).task;
  return {text:`已创建：${task.name}\nID：${task.id}\n下次：${time(task.next_run_at)}（北京时间）\n/task ${task.id} 查看或管理。`};
 }

 if(name==='feedback'){
  const content=args.trim();
  if(!content)invalid('用法：/feedback <你的建议或问题>\n例如：/feedback 希望支持导出聊天记录');
  if(content.length>2000)invalid('反馈内容最多 2000 个字符，请精简后重试。');
  const u=engine.store.user(a.user_id),curModel=assistantModel(engine.store,id,runtime),curEffort=assistantEffort(engine.store,id,runtime);
  const feedbackId=requestId.slice(0,32);
  let savedFeedback=null;
  return {
   text:`已收到你的反馈，已转达给管理员，感谢支持！\n反馈编号：${feedbackId.slice(0,8)}`,
   mutate:()=>{
    savedFeedback=engine.store.addFeedback({
     id:feedbackId,
     userId:u.id,
     assistantId:id,
     username:u.role==='guest'?'游客':u.username,
     role:u.role,
     source,
     content,
     model:curModel,
     effort:curEffort,
     createdAt:new Date(now).toISOString(),
    });
   },
   afterCommit:()=>{if(savedFeedback)engine.notifyAdminsFeedback?.(savedFeedback);},
  };
 }
 if(name==='redeem'){
  if(!args)invalid('用法：/redeem <兑换码>\n例如：/redeem WX-A3K9-M7Q2-8N4P（也支持直接粘贴整段发货消息）');
  const u=engine.store.user(a.user_id);
  const res=engine.payments.redeemCode(u,args,{source:source==='wechat'?'wechat-command':'web-command'});
  if(res.redeemed.kind==='topup'){
   return {text:`✅ 永久加油包兑换成功：${res.redeemed.planName}（+${formatUsd(res.redeemed.topupUsd)}）\n兑换码：${res.redeemed.codePreview}\n当前永久加油包余额：${formatUsd(res.wallet.topupUsd)}（永不过期，周期额度用尽后自动抵扣）\n发送 /quota 查看完整额度明细。`};
  }
  const q=engine.quotaForUser(u,now);
  const conv=res.redeemed.conversionNote?`\n${res.redeemed.conversionNote}`:'';
  const quotaLine=q?.enabled&&!q.exempt?`\n${q.tierLabel}每周额度：${formatUsd(q.limitUsd)}/周（首次使用起 7 天重置，发送 /quota 查看）`:'';
  return {text:`✅ 月卡兑换成功：${res.redeemed.planName}（+${res.redeemed.durationDays} 天）${conv}\n兑换码：${res.redeemed.codePreview}\n当前等级：${res.wallet.tierLabel} · 到期时间：${res.wallet.planExpiresLabel||'已生效'}（剩余 ${res.wallet.remainingDays} 天）${quotaLine}\n现在可以直接切换对应模型继续使用了。`};
 }
 if(['status','usage','pay','settings','whoami','account','stop','new'].includes(name)&&args)invalid(help(name));
 if(name==='invite'){
  const modeArg=(args||'').trim().toLowerCase();
  const isPosterArg=['poster','qr','card','image','img','海报','二维码','图片'].includes(modeArg);
  const isTextArg=['text','link','stats','status','文字','仅文字','战绩'].includes(modeArg);
  if(modeArg&&!isPosterArg&&!isTextArg)invalid(help('invite'));
  const u=engine.store.user(a.user_id);
  const summary=engine.referrals.userSummary(u,engine.publicUrl);
  if(!summary.eligible){
   const bindUrl=engine.guestBindUrl(id)||'网页端「绑定账号」入口';
   return {text:`游客账号暂无法生成邀请链接，请先绑定正式账号：\n${bindUrl}`};
  }
  const c=summary.config;
  const wxTip=summary.wechatBound?'':'\n⚠️ 请先完成微信绑定，好友达标后奖励才能正常发放。';
  const wantsPoster=isPosterArg||(source==='wechat'&&!isTextArg);
  const canSendPoster=Boolean(wantsPoster&&typeof runtime?.channel?.stageAttachment==='function'&&(runtime?.channel?.snapshot?.()?.account||engine.store.get(`assistant-binding:${id}`)));
  const posterTip=canSendPoster?'\n🖼️ 你的「个人专属二维码邀请海报」已同步发送，长按图片即可直接转发微信好友或朋友圈。':'';
  const recentLines=(summary.recent||[]).slice(0,5).map(r=>{
   if(r.purchaseStatus==='rewarded')return `  · ${r.username}：已首充 ${r.purchasePlanTier==='max'?'Max':'Pro'}（+${r.rewardDays}天 / +$${Number(r.rewardUsd||0).toFixed(2)}）`;
   if(r.activationStatus==='rewarded')return `  · ${r.username}：已激活（+${r.rewardDays}天，待首充）`;
   if(String(r.activationStatus||'').startsWith('rejected_'))return `  · ${r.username}：未通过防重校验`;
   if(r.inviteeWechatBound)return `  · ${r.username}：已绑微信（微信对话 ${r.inviteeTurns||0}/${c.minWechatTurns} 轮）`;
   return `  · ${r.username}：已注册（待绑定微信）`;
  });
  const recentBlock=recentLines.length?`\n\n最近邀请进度：\n${recentLines.join('\n')}`:'';
  return {
   text:`🎁 邀请好友 · 两阶段阶梯奖励${wxTip}${posterTip}\n你的专属推荐码：${summary.code}\n注册页链接：\n${summary.inviteUrl}\n\n奖励规则：\n1️⃣ 阶段一（拉新激活）：好友打开注册页填写你的推荐码「${summary.code}」完成注册（邮箱验证）+ 绑定新微信 + 在微信聊满 ${c.minWechatTurns} 轮有效对话\n   · 好友立享：${c.invitedTrialTotalDays} 天 Max 体验会员（自然绑定 ${c.naturalTrialDays} 天 + 激活加赠 ${c.inviteeBonusDays} 天，封顶 $${c.trialMaxCapUsd}，仅限 wxbot 站内）\n   · 你立得：+${c.inviterActivationDays} 天会员时长（付费 Pro/Max 直接顺延，免费用户送站内 Max 体验；本月已领 ${summary.monthRewardedCount}/${summary.monthlyCap} 次）\n2️⃣ 阶段二（好友首充）：好友首次付费开通 Pro（¥29）或 Max（¥60）月卡\n   · 双方各得：Pro +$${c.purchaseProUsd} / Max +$${c.purchaseMaxUsd} 永久加油包（永不过期，可用于 wxbot 与外部 API Key）\n\n我的战绩：已邀请 ${summary.totalInvited} 人 · 已激活 ${summary.rewardedCount} 人 · 已首充 ${summary.purchasedCount} 人 · 累计获赠 ${summary.totalRewardDays} 天 + ${formatUsd(summary.totalRewardUsd)} 加油包${recentBlock}\n\n📋 也可直接复制下方推荐文案发给好友：\n${summary.shareText}`,
   sendInvitePoster:canSendPoster,
   inviteUser:u,
   afterCommit:canSendPoster&&source!=='tool'?()=>{void engine.sendInvitePoster(id,{user:u,requestKey:requestId}).catch(()=>{});}:undefined,
  };
 }
 if(name==='pay'){
  const u=engine.store.user(a.user_id);
  const w=engine.payments.walletSummary(u.id);
  const xy=engine.payments.xianyuConfig();
  const pol=engine.payments.quotaPolicy();
  const plans=engine.payments.plansWithPolicy();
  const planLines=plans.map(p=>p.kind==='topup'
   ?`· ${p.name}：¥${p.priceYuan}（+${formatUsd(p.topupUsd)} 永不过期）${p.badge?` · ${p.badge}`:''}`
   :`· ${p.name}：¥${p.priceYuan}（${p.durationDays} 天 · 每周 ${formatUsd(p.weeklyUsd)}）${p.badge?` · ${p.badge}`:''}`
  ).join('\n');
  if(u.role==='guest'){
   const bindUrl=engine.guestBindUrl(id)||'网页端「绑定账号」入口';
   return {text:`游客账号暂不支持直接开通套餐，请先绑定正式账号以防权益丢失：\n${bindUrl}\n\n可选套餐与加油包：\n${planLines}`};
  }
  const link=engine.payments.billingUrl(id);
  const memberLine=w.exempt?'管理员 / 白名单（永久免限）':w.active?`${w.tierLabel} · 剩余 ${w.remainingDays} 天（到期：${w.planExpiresLabel}）`:w.expired?`免费版（原月卡已于 ${w.planExpiresLabel} 到期）`:'免费版';
  const topupLine=w.topupUsd>0?`\n永久加油包余额：${formatUsd(w.topupUsd)}（永不过期）`:'';
  const quotaLine=`免费版每日 ${formatUsd(pol.freeDailyUsd)}/天（仅 Luna）· 新绑微信送 Max 体验（封顶 ${formatUsd(pol.trialMaxWeeklyUsd)}，仅限站内）· 标准月卡 Pro 每周 ${formatUsd(pol.proWeeklyUsd)}（解锁 Terra/Sol + API Key）· 旗舰月卡 Max 每周 ${formatUsd(pol.maxWeeklyUsd)}（全模型含 Astra + API Key）`;
  const extra=[];
  if(xy.enabled){
   extra.push(`闲鱼自助购码：${xy.copyText||xy.storeUrl||xy.hint}`);
  }
  extra.push('已有兑换码直接发送：/redeem 兑换码');
  if(link)extra.push(`网页开通与兑换入口（30 分钟内有效）：\n${link}`);
  return {text:`月卡套餐与永久加油包\n当前状态：${memberLine}${topupLine}\n额度策略：${quotaLine}\n\n可选方案：\n${planLines}\n\n${extra.join('\n')}`};
 }
 if(name==='apikey'){
  const u=engine.store.user(a.user_id);
  if(!u||u.role==='guest'){
   return {text:'游客账号暂不支持获取外部 API Key。请先发送 /account 绑定正式账号，绑定后即可在此获取第三方工具直连 Key。'};
  }
  if(!engine.sub2api?.enabled){
   return {text:'当前服务暂未启用第三方工具 API Key 通道。'};
  }
  const w=engine.payments.walletSummary(u.id);
  const parts=args?args.split(/\s+/).filter(Boolean):[];
  const subCmd=(parts[0]||'').toLowerCase();
  if(['rotate','reset','refresh','重置','刷新'].includes(subCmd)){
   const targetArg=(parts[1]||'').toLowerCase();
   const kind=['balance','bal','topup','余额','加油包'].includes(targetArg)
    ?'balance'
    :(['sub','plan','member','月卡','订阅'].includes(targetArg)?'ext_sub':((w.canUseExternalSubKey||w.exempt||u.role==='admin')?'ext_sub':'balance'));
   const state=engine.sub2api.rotateManagedKey(u,kind,w);
   const newKey=kind==='balance'?state.balKey:state.extSubKey;
   const label=kind==='balance'?'永久加油包 API Key':'月卡直连 API Key';
   return {text:`已重置你的${label}（旧 Key 已立即失效）：\n\n接口地址（Base URL）：\n${state.baseUrl}\n\n新 ${label}：\n${newKey}\n\n请及时更新你在第三方工具中的配置，勿泄露给他人。`};
  }
  const existingLink=engine.sub2api.getLink(u.id);
  const expectedTier=typeof engine.sub2api.effectiveTierFor==='function'?engine.sub2api.effectiveTierFor(u,w):null;
  if(!existingLink||(expectedTier&&existingLink.active_tier!==expectedTier)){
   engine.sub2api.ensureUserLinked(u,w,{forceSync:true});
  }
  const state=engine.sub2api.getLiveState(u,w,{forceRefresh:true});
  if(!state?.linked||!state.reachable){
   return {text:'暂时无法读取你的 API Key，请稍后重试。'};
  }
  const quota=engine.quotaForUser(u,now);
  const lines=[
   '第三方工具直连 API Key（OpenAI 兼容协议）',
   '可直接用于 Codex CLI、Cursor、Cherry Studio、OpenAI SDK 等，与本助手共用同一份额度。',
   '',
   `接口地址（Base URL）：${state.baseUrl}`,
  ];
  if(state.extSubKeyActive&&state.extSubKey){
   const guardNote=state.extSubKeyPausedByGuard
    ?`（当前上游高峰保护中${state.extGuard?.reset5hLabel||state.extGuard?.reset7dLabel?`，预计 ${state.extGuard.reset5hLabel||state.extGuard.reset7dLabel} 恢复`:''}）`
    :'';
   const usageNote=quota?.enabled&&!quota.exempt
    ?`（${quota.tierLabel} · 本周期已用 ${formatUsd(quota.usedUsd,{smallPrecision:true})} / ${formatUsd(quota.limitUsd)}）`
    :(state.subscription?.limitUsd>0
     ?`（${w.exempt||u.role==='admin'?'旗舰月卡 Max · 管理员/白名单':(w.tierLabel||'月卡会员')} · 本周期已用 ${formatUsd(state.subscription.usedUsd||0,{smallPrecision:true})} / ${formatUsd(state.subscription.limitUsd)}）`
     :`（${w.tierLabel||'月卡会员'}）`);
   lines.push('',`月卡直连 Key${usageNote}${guardNote}：`,state.extSubKey);
  }else if(w.tier==='trial_max'||state.isTrial){
   lines.push('',`月卡直连 Key：未解锁（当前为 Max 体验会员，仅限在 wxbot 站内使用；升级正式标准月卡 Pro 或旗舰月卡 Max 后自动开启，发送 /pay 查看）`);
  }else{
   lines.push('',`月卡直连 Key：未解锁（升级标准月卡 Pro $20/7天 或旗舰月卡 Max $50/7天 后自动开启，发送 /pay 查看）`);
  }
  lines.push('',`永久加油包 Key（余额 ${formatUsd(state.balanceUsd)} · 不限周额）：`,state.balKey);
  lines.push('','安全提示：Key 仅限本人使用；如怀疑泄露，发送 /apikey rotate 重置月卡 Key，或 /apikey rotate balance 重置加油包 Key。');
  return {text:lines.join('\n')};
 }
 if(name==='usage'){
  const u=engine.store.user(a.user_id),tierAccess=resolveUserTierAccess(engine,engine.store,a.user_id),curModel=assistantModel(engine.store,id,runtime,tierAccess);
  const summary=engine.assistantCreditsFor?engine.assistantCreditsFor(id,{now}):summarizeAssistantCredits(engine.store.db,id,{now});
  const limit=RUNTIME_LIMITS.guestTurnLimit||30,used=u?.role==='guest'?engine.store.guestTurnsUsed(id):0;
  const w=engine.payments.walletSummary(u.id);
  const quota=engine.quotaForUser(u,now);
  const membershipLine=`当前套餐：${w.exempt?'白名单免计费':w.active?`${w.tierLabel}（剩余 ${w.remainingDays} 天 · 到期 ${w.planExpiresLabel}）`:'免费版（发送 /pay 升级解锁 Terra/Sol/Astra）'}`;
  const text=formatUsageCommandText(summary,{currentModel:curModel,isGuest:u?.role==='guest',guestTurns:u?.role==='guest'?{used,limit,remaining:Math.max(0,limit-used)}:null,membershipLine,quota});
  return {text};
 }
 if(name==='whoami')return {text:`账号：${engine.store.user(a.user_id).role==='guest'?'游客（尚未绑定账号）':engine.store.user(a.user_id).username}\n助手：${a.name}\n角色：${engine.store.user(a.user_id).role==='admin'?'管理员':engine.store.user(a.user_id).role==='guest'?'游客':'普通用户'}\n仅操作当前账号自己的任务、会话和文件。`};
 if(name==='account'){
  const u=engine.store.user(a.user_id),base=(engine.publicUrl||'').replace(/\/+$/,'');
  if(u.role==='guest'){
   const used=engine.store.guestTurnsUsed(id),limit=RUNTIME_LIMITS.guestTurnLimit||30;
   const bindUrl=engine.guestBindUrl(id);
   const link=bindUrl||'在网页端点击「绑定账号」';
   const note=bindUrl?'下方为一次性专属绑定链接（15 分钟内有效），直接在微信或任意浏览器点开即可绑定当前微信空间，保留全部对话、文件、自动任务与微信连接并解除轮数限制：':'绑定账号可永久保留当前对话、文件、自动任务及微信连接并解除轮数限制：';
   return {text:`当前账号：游客（尚未绑定）\n助手：${a.name}\n游客体验额度：已用 ${used}/${limit} 轮（剩余 ${Math.max(0,limit-used)} 轮）\n${note}\n${link}`};
  }
  return {text:`当前账号：${u.username}\n角色：${u.role==='admin'?'管理员':'正式账号'}\n绑定邮箱：${u.email||'尚未绑定（可在网页账号设置中绑定）'}\n助手：${a.name}${base?`\n工作台：${base}/`:''}`};
 }
 if(name==='new'){
  const cancelled=engine.store.cancelPending(id);
  engine.store.thread(id,null);
  return {text:`已开启新对话：后续消息将从全新上下文开始，历史记录与工作区记忆文件仍保留。${cancelled?`（已取消 ${cancelled} 条排队消息）`:''}`,stop:runtime?.active||null,afterCommit:()=>{void runtime?.harness?.close?.().catch(()=>{});}};
 }
 if(name==='settings'){const u=engine.store.user(a.user_id),tierAccess=resolveUserTierAccess(engine,engine.store,a.user_id),curHarness=harnessKindFor(runtime,engine.store,id),curModel=assistantModel(engine.store,id,runtime,tierAccess),pricing=modelPricing(curModel),curEffort=assistantEffort(engine.store,id,runtime),quota=engine.quotaForUser(u,now);const quotaLine=quota?.enabled?(quota.exempt?'\n额度上限：管理员 / 白名单不限额（/quota 查看）':`\n${quota.tierLabel}额度：${formatUsd(quota.limitUsd)} / ${quota.period==='daily'?'天（每日 00:00 重置）':'周（首次使用起 7 天重置）'}${quota.topupUsd>0?`，加油包余额 ${formatUsd(quota.topupUsd)}`:''}（/quota 查看）`):'';const effortLine=curHarness==='agy'?'思考强度：由所选模型档位决定':`思考强度：${formatEffortLabel(curEffort)}${canSwitch?'（/effort 切换）':''}`;return {text:`当前参数（只读）\n执行器：${curHarness}\n模型：${curModel} [${pricing.tierLabel} · ${pricing.priceLabel}/1M]${canSwitch?'（/modellist 查看列表，/model 切换）':''}\n${effortLine}${quotaLine}\n默认时区：Asia/Shanghai（北京时间）\n自动任务：最多 20 个未结束，间隔最短 1 分钟\n待办与收藏：各最多 1000 条，待办截止时间在未来一年内\n附件：每条最多 10 个，网页总量 ${MAX_MEDIA_SIZE/1024/1024} MB\n智能执行：单轮最多 ${RUNTIME_LIMITS.turnTimeout/60000} 分钟，无活动 ${RUNTIME_LIMITS.stallTimeout/60000} 分钟停止\n工具错误：连续 ${RUNTIME_LIMITS.maxToolFailures} 次失败或任务工具同错 ${RUNTIME_LIMITS.sameScheduleErrors} 次停止\n微信：每次新微信输入后最多 ${connection?.replyBudget?.limit||10} 条回复，网页输入不刷新额度\n轻量提醒到点不调用模型；/status 查看实时状态，/quota 查看美元额度与用量。`};}
 if(name==='status'){
  const u=engine.store.user(a.user_id);
  const userLabel=u?.role==='guest'?'游客（尚未绑定账号）':(u?.username||'未知');
  const counts=engine.store.db.prepare('SELECT state,COUNT(*) n FROM outbox WHERE assistant_id=? GROUP BY state').all(id),count=state=>counts.find(r=>r.state===state)?.n||0;
  const budget=connection?.replyBudget,active=runtime?.active,creditPreview=engine.assistantCreditPreviewFor?engine.assistantCreditPreviewFor(id,{now}):assistantCreditPreview(engine.store.db,id,{now}),quota=engine.quotaForUser(u,now);
  const rows=[
   ['用户名',userLabel],
   ['助手',a.name],
   ['套餐等级',quota?.exempt?'管理员 / 白名单':(quota?.tierLabel||'免费版')],
   ['微信',`${engine.connected(id)?'已连接':'未连接'}${connection?.waitingForFirstMessage?'（等待第一条微信消息）':''}`],
   ['执行',active?active.interrupted?'正在停止':active.scheduled?'自动任务执行中':'正在回复':'空闲'],
   ['等待作业',String(engine.store.pending(id).length)],
   ['美元用量',`今日 ${formatUsd(creditPreview.todayUsd,{smallPrecision:true})} · 本月 ${formatUsd(creditPreview.monthUsd,{smallPrecision:true})}（/quota 查看明细）`],
   ...(quota?.enabled?[[quota.period==='daily'?'今日额度':'本周额度',quota.exempt?`${quota.periodLabel} ${formatUsd(quota.usedUsd,{smallPrecision:true})}（不限额）`:`${formatUsd(quota.usedUsd,{smallPrecision:true})} / ${formatUsd(quota.limitUsd)}（剩 ${formatUsd(quota.periodRemainingUsd,{smallPrecision:true})}${quota.topupUsd>0?` + 加油包 ${formatUsd(quota.topupUsd)}`:''}）`]]:[]),
   ['微信投递',`待发送 ${count('pending')}，发送中 ${count('sending')}；历史失败 ${count('failed')}，结果未确认 ${count('unknown')}`],
   ['微信剩余额度',budget?`${budget.remaining}/${budget.limit}（本条回复发送前）`:'暂无'],
   ['当前时间',`${time(now)}（北京时间）`],
  ];
  const table=['| 项目 | 状态 |','| --- | --- |',...rows.map(([k,v])=>`| ${mdCell(k)} | ${mdCell(v)} |`)].join('\n');
  return {text:`实时状态\n${table}\n额度不足时在微信再发一条消息；/tasks 查看任务，/stop 停止执行。`};
 }
 if(name==='tasks'){
  if(words.length>1||args&&!/^[1-9]\d*$/.test(args))invalid('用法：/tasks [页码]，例如 /tasks 2');const page=args?Number(args):1;if(!Number.isSafeInteger(page))invalid('页码无效');
  const total=engine.store.db.prepare('SELECT COUNT(*) n FROM schedules WHERE assistant_id=?').get(id).n,pages=Math.max(1,Math.ceil(total/5));if(page>pages)invalid(`仅有 ${pages} 页，请用 /tasks ${pages}`);
  const tasks=engine.store.db.prepare("SELECT * FROM schedules WHERE assistant_id=? ORDER BY CASE WHEN status IN ('active','paused','queued') THEN 0 ELSE 1 END,created_at DESC,id LIMIT 5 OFFSET ?").all(id,(page-1)*5);
  return {text:tasks.length?`我的自动任务 · 第 ${page}/${pages} 页\n`+tasks.map(t=>`${short(t.name,40)} [${states[t.status]||t.status}]\n${t.id}\n下次 ${time(t.next_run_at)}（北京时间）`).join('\n\n')+`\n\n/task ID 查看详情；/help task 查看管理命令。${page<pages?`下一页 /tasks ${page+1}`:''}`:'还没有自动任务。\n试试 /remind 30m 该喝水了，或 /help remind。'};
 }
 if(name==='task'){
  const [ref,action='show',cursor]=words;if(words.length>3||!['show','history','pause','resume','cancel','run'].includes(action)||(cursor&&action!=='history'))invalid(help('task'));
  const task=resolveTask(engine,id,ref);
  if(action==='show')return {text:taskView(task)};
  if(action==='history'){
   if(cursor&&!/^[1-9]\d*$/.test(cursor))invalid('历史游标无效，请使用上次返回的下一页命令。');
   const h=engine.schedules.history(id,task.id,{limit:3,...(cursor?{before:Number(cursor)}:{})});
   return {text:h.runs.length?`${short(task.name)} · 执行记录\n`+h.runs.map(r=>`${time(r.created_at)} ${r.manual?'试运行':'计划'}：${states[r.state]||r.state}\n微信：${r.deliveries.length?r.deliveries.map(d=>deliveryStates[d.state]||d.state).join('、'):'尚无投递记录'}${r.error?'\n原因：'+short(r.error,160):''}${r.messages.length?'\n结果：'+short(r.messages.at(-1).text,200):''}`).join('\n\n')+(h.nextBefore?`\n下一页：/task ${task.id} history ${h.nextBefore}`:'')+'\n完整内容请看网页任务执行记录。':`${short(task.name)}：还没有执行记录。`};
  }
  const result=engine.schedules.request(id,{action:action==='cancel'?'remove':action,id:task.id,...(action==='run'?{requestId}:{})},now);
  return {text:action==='run'?`已加入真实执行队列：${short(task.name)}\n原计划不变，结果会发送至微信并保存在网页。\n/task ${task.id} history 查看结果。`:`任务「${short(task.name)}」已${{pause:'暂停',resume:'恢复',cancel:'取消'}[action]}。\nID：${task.id}\n${action==='resume'?`下次：${time(result.task.next_run_at)}（北京时间）`:'已经运行的任务允许完成；/stop 可请求停止当前执行。'}`,event:result.message,wake:Boolean(result.jobId)};
 }
 if(name==='remind'){
  const match=args.match(/^(daily|workdays|every|at)\s+(\S+)\s+([\s\S]+)$|^(\S+)\s+([\s\S]+)$/i);if(!match)invalid(help('remind'));
  const type=match[1]?.toLowerCase(),value=match[2]||match[4],prompt=(match[3]||match[5]).trim();let spec;
  if(type==='daily'||type==='workdays')spec={type,time:value,timezone:'Asia/Shanghai'};
  else if(type==='every')spec={type:'interval',minutes:duration(value)};
  else spec={type:'once',at:type==='at'?value:new Date(now+duration(value)*60000).toISOString()};
  const task=engine.schedules.request(id,{action:'add',requestId,name:short(prompt,40),prompt,mode:'reminder',spec},now).task;
  return {text:`已创建轻量提醒：${short(task.name)}\nID：${task.id}\n下次：${time(task.next_run_at)}（北京时间）\n内容：${short(task.prompt,600)}\n/task ${task.id} 查看或管理。微信离线或额度不足时会等待。`};
 }
 if(name==='stop'){
  const count=engine.store.pending(id).length;engine.store.cancelPending(id);engine.schedules.settle();
  return {text:`${runtime?.active?'已请求停止当前执行':'当前没有正在执行的任务'}，已取消 ${count} 个排队作业。\n会话和文件保留，周期规则仍按计划运行；暂停规则请用 /task ID pause。`,stop:runtime?.active||null};
 }
 invalid(`未知命令 /${command.original}。发送 /help 查看支持的命令；如果这是普通文本，请改用 /${'/'+command.original}${args?' '+short(args,80):''}。`);
}
const EMAIL_REMIND_COMMANDS=new Set(['usage','status','model','modellist','effort','settings','account','whoami','pay','tasks']);
function maybeAppendEmailReminder(engine,owner,command,outcome){
 if(outcome.error||!engine.emailConfigured||!owner||owner.role==='guest'||owner.email||!EMAIL_REMIND_COMMANDS.has(command.name))return outcome;
 const base=(engine.publicUrl||'').replace(/\/+$/,'');
 const hint=base
  ?`💡 温馨提示：当前账号尚未绑定邮箱，请前往「账号设置」完成绑定（${base}/account），便于账号安全与后续找回。`
  :'💡 温馨提示：当前账号尚未绑定邮箱，请前往网页端「账号设置」完成绑定，便于账号安全与后续找回。';
 return {...outcome,text:`${outcome.text}\n${hint}`};
}
// Input, command mutation, receipt and optional WeChat outbox commit together.
// Savepoints in store.tx let schedule operations participate in this transaction.
export function submitCommand(engine,id,text,source,key,command,attachments=[],preparedOutcome=null){
 const store=engine.store,sourceKey=`${source}:${key}`,requestId=createHash('sha256').update(`${id}:${sourceKey}`).digest('hex');
 const result=store.tx(()=>{
  const prior=store.db.prepare('SELECT id FROM messages WHERE assistant_id=? AND source_key=?').get(id,sourceKey);
  if(prior){const receipt=store.db.prepare('SELECT id FROM messages WHERE assistant_id=? AND source_key=?').get(id,'command-reply:'+sourceKey);return {message:store.message(prior.id),...(receipt?{reply:store.message(receipt.id)}:{}),duplicate:true};}
  const message=store.addMessage(id,{id:randomUUID(),role:'user',kind:'command',text,source,sourceKey,attachments});
  if(source==='web')engine.uploads?.claim(id,attachments);
  let outcome;
  try{if(attachments.length)invalid('快捷命令请单独发送，不要携带附件。附件已保留在本条消息；如要分析附件，请用普通文字重新发送。');outcome=preparedOutcome||perform(engine,id,command,requestId,Date.now(),source);if(!outcome.error)outcome.mutate?.();}
  catch(error){if(!(error instanceof AppError))throw error;outcome={text:`命令未执行：${error.message}`,error:true};}
  const owner=store.user(store.assistant(id).user_id);
  outcome=maybeAppendEmailReminder(engine,owner,command,outcome);
  // WeChat folds soft line breaks; separate command rows as paragraphs while preserving Markdown tables.
  const reply=store.addMessage(id,{role:'system',kind:'command',source:'command',sourceKey:'command-reply:'+sourceKey,text:formatCommandReplyText(outcome.text),state:outcome.error?'error':'complete'});
  if(source==='wechat')for(const d of engine.textDeliveries(id,reply.text,`command:${reply.id}`))store.queueDelivery(d.id,id,d.payload);
  store.audit(store.assistant(id).user_id,'command-'+command.name,message.id);
  return {message,reply,duplicate:false,...outcome};
 });
 if(result.duplicate)return result;
 if(!result.error)result.afterCommit?.();
 engine.publish(id,'message',result.message);engine.publish(id,'message',result.reply);if(result.event)engine.publish(id,'message',result.event);
 const runtime=engine.runtimes.get(id),run=result.stop;
 if(run&&runtime?.active===run){run.interrupted=true;run.superseded=false;run.inputAbort.abort();void runtime.harness.interrupt().catch(()=>{if(runtime.active===run)return runtime.harness.close();}).catch(error=>engine.publish(id,'error',{message:`停止执行失败：${error.message}`}));}
 engine.publish(id,'assistant',engine.snapshot(id));if(result.wake)engine.wake(id);engine.deliver(id);
 return {message:result.message,reply:result.reply,duplicate:false,command:true};
}

export async function executeCommandFromTool(engine,id,rawRequest,{scheduled=false,now=Date.now()}={}){
 let validated;
 try{
  validated=validateCommandRequest(rawRequest);
 }catch(error){
  throw new AppError(400,error.message);
 }
 const {command:name,args}=validated;
 const mutating=isMutatingToolCommand(name,args);
 if(scheduled){
  if(name==='apikey')throw new AppError(403,'定时任务中不允许读取或重置 API Key，请由用户在对话中亲自查询。');
  if(mutating)throw new AppError(403,'定时任务中不允许修改账号、模型、套餐或通知设置，仅允许只读查询。');
 }
 const store=engine.store;
 const assistant=store.assistant(id);
 if(!assistant)throw new AppError(404,'助手不存在');
 const auditDetail=name==='redeem'?'[redacted]':args.slice(0,120);
 if(['model','modellist','effort'].includes(name)){
  return engine.lock(`model-command:${id}`,async()=>{
   const outcome=await evaluateModelCommand(engine,id,{name,args,original:name},{fromTool:true});
   store.tx(()=>{
    outcome.mutate?.();
    store.audit(assistant.user_id,`tool-command-${name}`,auditDetail);
   });
   outcome.afterCommit?.();
   if(outcome.mutate)engine.publish(id,'assistant',engine.snapshot(id));
   return {ok:true,command:name,text:outcome.text};
  });
 }
 const requestId=randomUUID();
 const outcome=store.tx(()=>{
  const res=perform(engine,id,{name,args,original:name},requestId,now,'tool');
  res.mutate?.();
  store.audit(assistant.user_id,`tool-command-${name}`,auditDetail);
  return res;
 });
 outcome.afterCommit?.();
 if(mutating)engine.publish(id,'assistant',engine.snapshot(id));
 let posterSent=false;
 if(outcome.sendInvitePoster){
  try{
   const p=await engine.sendInvitePoster(id,{user:outcome.inviteUser,requestKey:`tool:${requestId}`});
   posterSent=Boolean(p?.sent);
  }catch{}
 }
 return {ok:true,command:name,text:outcome.text,...(outcome.sendInvitePoster?{posterSent}:{})};
}
