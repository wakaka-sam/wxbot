import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { AppError } from './store.js';
import { RUNTIME_LIMITS } from './runtime-limits.js';
import { splitWechatText, collapseRepetitiveSpans, capWechatChunks } from './wechat-split.js';
import { parseCommand,submitCommand,executeCommandFromTool } from './commands.js';
import {submitMemoryCommand} from './memory-commands.js';
import {submitModelCommand,assistantModel,savedAssistantModel,assistantEffort,savedAssistantEffort,defaultReasoningEffort,defaultScheduleEffort,defaultScheduleModel,canAssistantSwitchModel,defaultHarnessKind,harnessKindFor,resolveUserHarness,setUserHarnessOverride,userHarnessOverride,resolveUserTierAccess} from './models.js';
import {assistantCreditPreview,buildQuotaSummary,calculateCostMicroUsd,formatUsd,modelPricing,resolveCreditsScope,shanghaiBoundaries,summarizeAllUsersQuota,summarizeAssistantCredits,summarizePlatformCredits,summarizeUserQuota} from './credits.js';
import {Payments} from './payments.js';
import {BotmuxBilling} from './botmux-billing.js';
import {Sub2ApiBridge} from './sub2api-bridge.js';
import {Referrals} from './referrals.js';
import {renderPersonalInvitePoster} from './invite-card.js';
import {RetentionMailer} from './retention-emails.js';
import {notificationPreferences,isQuiet,notificationKind,buildDigests,tickWindowReminders,windowReminderInvalid} from './notification-preferences.js';
import {Organizer} from './organizer.js';
import { Operations, latestActivityAt, isActiveUser } from './ops.js';
import { Webhooks } from './webhooks.js';
import { Schedules } from './schedules.js';
import { migrateSingleAssistant } from './single-assistant.js';
import { WechatChannel } from './adapters/wechat.js';
import { CodexHarness } from './adapters/codex.js';
import { AgyHarness } from './adapters/agy.js';
import { normalizeAttachments, prepareAttachments } from './attachments.js';
import { validateSend, sendHash } from '../send-client.js';
import { executeHistoryQuery } from './history-search.js';
import {
  scheduleIsolationEnabled,
  shouldRolloverSession,
  archiveSessionTopic,
  getSessionTopics,
  getSessionMeta,
  setSessionMeta,
  formatTopicIndex,
  buildRolloverHandoff,
  recordSessionActivity,
  recordScheduleBridge,
  getPendingScheduleBridge,
  clearScheduleBridge,
  formatScheduleBridge,
} from './session-lifecycle.js';
// Also discard tool-status notifications queued by older deployments.
const TOOL_STATUS_TEXTS=new Set(['正在执行命令…','正在修改工作文件…','正在查询网页…','正在与子代理协作…','正在调用工具…']);
const uuidFor=value=>{const h=createHash('sha256').update(value).digest('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20,32)}`;};
function buildMigratedHistory(messages,excludeIds,maxBytes=24576){
  const lines=[];
  for(const m of messages){
    if(excludeIds.has(m.id))continue;
    const role=m.role==='user'?'用户':'助手';
    const files=(m.attachments||[]).map(a=>a.name).filter(Boolean);
    const body=[m.text?.trim(),files.length?`[附件：${files.join(', ')}]`:""].filter(Boolean).join(' ');
    if(!body)continue;
    const ts=m.created_at?m.created_at.slice(0,19).replace('T',' '):'';
    lines.push(`[${role}${ts?' '+ts:''}] ${body}`);
  }
  if(!lines.length)return '';
  const kept=[];let used=0;
  for(let i=lines.length-1;i>=0;i--){
    const bytes=Buffer.byteLength(lines[i]+'\n');
    if(kept.length&&used+bytes>maxBytes)break;
    kept.push(lines[i]);used+=bytes;
  }
  kept.reverse();
  return '以下是该助手切换到新执行器前的近期历史对话记录（仅作上下文衔接参考，以用户最新输入和 /workspace 记忆文件为准）：\n'+kept.join('\n')+'\n\n';
}
export class Engine extends EventEmitter {
  constructor(store,dir,{channelFactory=o=>new WechatChannel(o),harnessFactory=o=>(o.harness||process.env.PLATFORM_HARNESS||'codex')==='agy'?new AgyHarness(o):new CodexHarness(o),publishDownload,listModels,publicUrl,emailConfigured=false,mailer=null,webhookOptions={},paymentOptions={},sub2apiOptions={}}={}){
    super();Object.assign(this,{store,dir,channelFactory,harnessFactory,publishDownload,listModels,publicUrl:publicUrl||'',emailConfigured:Boolean(emailConfigured||mailer?.configured),mailer});this.runtimes=new Map();this.opening=new Map();this.locks=new Map();this.closed=false;this.schedules=new Schedules(store);this.organizer=new Organizer(store);this.ops=new Operations(store,dir);this.webhooks=new Webhooks(store,dir,webhookOptions);
    this.payments=new Payments(store,{publicUrl:this.publicUrl,...paymentOptions,onOrderCompleted:(order,wallet)=>this.notifyOrderCompleted(order,wallet),onRedeemCompleted:(record,userId,wallet,meta)=>this.notifyRedeemCompleted(record,userId,wallet,meta)});
    this.referrals=new Referrals(store);
    this.retentionMailer=new RetentionMailer(store,{mailer:this.mailer,publicUrl:this.publicUrl});
    this.botmuxBilling=new BotmuxBilling(this);
    this.sub2api=new Sub2ApiBridge(store,sub2apiOptions);
  }
  publish(id,type,data){this.emit('event',{assistantId:id,type,data});}
  async init(){await migrateSingleAssistant(this.store,this.dir);this.store.recover();this.schedules.settle();for(const a of this.store.assistants()){const r=await this.runtime(a);if(a.active){await r.channel.start();this.reconcile(a.id,r);this.wake(a.id);this.deliver(a.id);}}this.tickSchedules();this.scheduleTimer=setInterval(()=>this.tickSchedules(),10000);this.scheduleTimer.unref();}
  tickSchedules(now=Date.now()){
    if(this.closed)return;
    try{this.organizer.tick(this,now);}catch(error){for(const id of this.runtimes.keys())this.publish(id,'error',{message:`待办检查失败：${error.message}`});}
    tickWindowReminders(this,now);
    void this.payments.reconcilePendingOrders(now).catch(()=>{});
    void this.retentionMailer.tick(this,now).catch(()=>{});
    for(const id of this.runtimes.keys())this.deliver(id,now);
    for(const task of this.schedules.due(now)){
      if(!this.connected(task.assistant_id))continue;
      if(task.mode!=='reminder'){
        const a=this.store.assistant(task.assistant_id),owner=a&&this.store.user(a.user_id);
        if(owner&&!this.payments.checkAccess(owner).allowed)continue;
        if(owner&&this.weeklyQuotaForUser(owner,now)?.exceeded)continue;
      }
      try{const result=this.schedules.enqueue(task.id,now);if(result){this.publish(result.assistantId,'message',result.message);this.wake(result.assistantId);}}
      catch(error){this.publish(task.assistant_id,'error',{message:`自动任务入队失败：${error.message}`});}
    }
  }
  organizeFromTool(id,run,request){
    if(this.closed||this.runtimes.get(id)?.active!==run||run.interrupted)throw new AppError(409,'资料管理轮次已结束');
    this.requireActive(id);
    if(run.scheduled&&!['list','get','recent'].includes(request?.action))throw new AppError(403,'自动执行期间不能修改待办或收藏');
    const result=this.organizer.request(id,request);this.publish(id,'organizer',{});return result;
  }
  scheduleFromTool(id,run,request){
    if(this.closed||this.runtimes.get(id)?.active!==run||run.interrupted)throw new AppError(409,'任务管理轮次已结束');
    this.requireActive(id);
    if(run.scheduled&&!['list','history'].includes(request?.action))throw new AppError(403,'自动执行期间不能创建或修改自动任务');
    return this.requestSchedule(id,request);
  }
  requestSchedule(id,request){
    const result=this.schedules.request(id,request);
    if(result.message)this.publish(id,'message',result.message);
    if(result.jobId)this.wake(id);
    this.publish(id,'schedules',{});return result;
  }
  async runtime(a){
    if(this.runtimes.has(a.id))return this.runtimes.get(a.id);
    if(this.opening.has(a.id))return this.opening.get(a.id);
    const opening=(async()=>{
      const dir=join(this.dir,'assistants',a.id);await mkdir(dir,{recursive:true,mode:0o700});
      const channel=this.channelFactory({dir:join(dir,'channel'),bridgeOptions:{publishDownload:this.publishDownload},validateBinding:account=>{
        if(!account.id||!account.userId)throw new Error('微信未返回完整账号身份，请重新扫码');
        this.store.tx(()=>{
          const key=`binding:${account.id}`,owner=this.store.get(key);
          if(owner&&owner!==a.id)throw new Error('此微信连接已绑定其他助手，请回到原助手继续会话');
          const prior=this.store.get(`assistant-binding:${a.id}`);
          // A fresh bot is a connection, not a different human. Keep the owner
          // pinned to the WeChat user while allowing that user's bot to rotate.
          if(prior&&prior.userId!==account.userId)throw new Error('本次扫码的微信账号与原绑定账号不一致，请使用原来的微信账号');
          if(prior&&prior.id!==account.id){
            const oldKey=`binding:${prior.id}`;
            if(this.store.get(oldKey)===a.id)this.store.db.prepare('DELETE FROM settings WHERE key=?').run(oldKey);
            for(const row of this.store.deliveries(a.id)){
              const payload=JSON.parse(row.payload);
              if(payload.binding?.accountId!==prior.id||payload.binding?.userId!==account.userId)continue;
              payload.binding.accountId=account.id;
              this.store.db.prepare("UPDATE outbox SET payload=? WHERE id=? AND state='pending'").run(JSON.stringify(payload),row.id);
            }
            this.store.audit(a.user_id,'wechat-bot-rebound',a.id);
          }
          this.store.set(key,a.id);this.store.set(`assistant-binding:${a.id}`,{id:account.id,userId:account.userId});
        });
        queueMicrotask(()=>{
          try{this.tryGrantWechatBindTrial(a.user_id,{wechatUserId:account.userId,assistantId:a.id});}catch{}
          try{this.referrals.tryFulfillActivation(this,a.user_id,{wechatUserId:account.userId});}catch{}
        });
      }});
      const defaultKind=resolveUserHarness(this.store,a.user_id);
      const savedModel=savedAssistantModel(this.store,a.id,defaultKind);
      const savedEffort=savedAssistantEffort(this.store,a.id);
      const harness=this.harnessFactory({dir:join(dir,'harness'),userId:a.user_id,harness:defaultKind,apiKeyResolver:()=>this.resolveCodexApiKeyForUser(a.user_id),...(savedModel?{model:savedModel}:{}),...(savedEffort?{reasoningEffort:savedEffort}:{})});
      const resolvedKind=harness?.kind||defaultKind;
      if(resolvedKind!==defaultKind){
        const kindModel=savedAssistantModel(this.store,a.id,resolvedKind);
        if(kindModel)harness?.setModel?.(kindModel);
      }
      const r={channel,harness,draining:null,delivering:null,active:null,command:Promise.resolve(),stateStamp:'',lastPhase:null,connectionStop:null,wakeTimer:null};
      this.runtimes.set(a.id,r);
      channel.on('input',input=>{try{Promise.resolve(this.submit(a.id,input.text,'wechat',input.id,input.attachments)).catch(error=>this.publish(a.id,'error',{message:error.message}));}catch(error){this.publish(a.id,'error',{message:error.message});}});
      channel.on('state',state=>{
        const previous=r.lastPhase;r.lastPhase=state.phase;
        const stamp=JSON.stringify(state);if(stamp!==r.stateStamp){r.stateStamp=stamp;this.publish(a.id,'assistant',this.snapshot(a.id));}
        if(this.connected(a.id)){
          this.wake(a.id);this.deliver(a.id);
        }else if(!this.closed&&(previous==='connected'||r.active)){
          void this.pauseDisconnected(a.id,r).catch(error=>this.publish(a.id,'error',{message:error.message}));
        }
      });
      return r;
    })();this.opening.set(a.id,opening);try{return await opening;}finally{this.opening.delete(a.id);}
  }
  connected(id){const c=this.runtimes.get(id)?.channel.snapshot();return Boolean(c?.phase==='connected'&&c.account?.userId);}
  requireConnected(id){if(!this.connected(id))throw new AppError(409,'请先连接微信，连接成功后才能使用助手','WECHAT_REQUIRED');}
  pauseDisconnected(id,r){
    if(r.connectionStop)return r.connectionStop;
    const stopping=Promise.resolve().then(async()=>{await this.interrupt(id);await r.draining;await r.harness.close();});
    r.connectionStop=stopping.finally(()=>{r.connectionStop=null;if(!this.closed&&this.connected(id))this.wake(id);});
    return r.connectionStop;
  }
  resolveCodexApiKeyForUser(userId){
    if(!this.sub2api?.enabled||!userId)return null;
    const owner=this.store.user(userId);
    if(!owner||owner.role==='guest'||owner.role==='admin')return null;
    const wallet=this.payments.walletSummary(userId);
    const quota=this.quotaForUser(owner);
    return this.sub2api.resolveCodexApiKey(owner,wallet,quota);
  }
  applySub2ApiLiveQuota(base,live){
    if(!live?.linked||!live.reachable)return base;
    const usedMicro=Math.max(0,Number(live.subscription?.usedMicroUsd)||0);
    const topupMicro=Math.max(0,Number(live.balanceMicroUsd)||0);
    const limitMicro=base.limitMicroUsd;
    const periodRemMicro=Math.max(0,limitMicro-usedMicro);
    const totalRemMicro=periodRemMicro+topupMicro;
    const pct=limitMicro>0?Math.min(100,Math.round((usedMicro/limitMicro)*100)):0;
    const rollingWeekly=base.period==='weekly';
    const resetAt=rollingWeekly?(live.subscription?.resetAt||null):base.resetAt;
    const resetLabel=rollingWeekly?(live.subscription?.resetLabel||'首次使用起 7 天'):base.resetLabel;
    const weekRangeLabel=rollingWeekly?(live.subscription?.rangeLabel||'首次使用起 7 天'):base.weekRangeLabel;
    return {
      ...base,
      usedMicroUsd:usedMicro,
      usedUsd:Math.round((usedMicro/1e6)*10000)/10000,
      periodRemainingMicroUsd:periodRemMicro,
      periodRemainingUsd:Math.round((periodRemMicro/1e6)*10000)/10000,
      topupMicroUsd:topupMicro,
      topupUsd:live.balanceUsd,
      totalRemainingMicroUsd:totalRemMicro,
      totalRemainingUsd:Math.round((totalRemMicro/1e6)*10000)/10000,
      used:Math.round(usedMicro/1000),
      remaining:Math.round(totalRemMicro/1000),
      percent:pct,
      nearLimit:Boolean(base.enabled&&usedMicro>=Math.round(limitMicro*0.8)&&periodRemMicro>0),
      usingTopup:Boolean(base.enabled&&periodRemMicro<=0&&topupMicro>0),
      exceeded:Boolean(base.enabled&&totalRemMicro<=0),
      resetAt,
      resetLabel,
      weekStart:rollingWeekly?(live.subscription?.windowStart||null):base.weekStart,
      weekResetAt:resetAt,
      weekResetLabel:resetLabel,
      weekRangeLabel,
      rollingWindow:rollingWeekly,
      sub2apiLinked:true,
      sub2apiBalanceUsd:live.balanceUsd,
    };
  }
  managedUsageForPlatform({sinceIso=null,forceRefresh=false}={}){
    if(!this.sub2api?.enabled)return null;
    return this.sub2api.getManagedUsageRows({sinceIso,forceRefresh});
  }
  managedUsageForUser(userId,{sinceIso=null,forceRefresh=false}={}){
    if(!this.sub2api?.enabled||!userId)return null;
    return this.sub2api.getManagedUsageRows({sinceIso,userId,forceRefresh});
  }
  assistantCreditPreviewFor(id,{now=Date.now()}={}){
    const a=this.store.assistant(id);
    const scope=resolveCreditsScope();
    const sub2apiUsage=a?.user_id?this.managedUsageForUser(a.user_id,{sinceIso:scope.sinceIso}):null;
    return assistantCreditPreview(this.store.db,id,{now,sub2apiUsage});
  }
  assistantCreditsFor(id,{now=Date.now()}={}){
    const a=this.store.assistant(id);
    const scope=resolveCreditsScope();
    const sub2apiUsage=a?.user_id?this.managedUsageForUser(a.user_id,{sinceIso:scope.sinceIso}):null;
    return summarizeAssistantCredits(this.store.db,id,{now,sub2apiUsage});
  }
  quotaForUser(user,now=Date.now()){
    if(!user)return null;
    const access=this.payments.checkAccess(user,now);
    const base=summarizeUserQuota(this.store.db,user,{now,tier:access.tier,exempt:access.exempt,topupMicroUsd:access.topupMicroUsd,policy:this.payments.quotaPolicy()});
    if(this.sub2api?.enabled&&user.role!=='guest'&&!access.exempt){
      const live=this.sub2api.getLiveState(user);
      if(live?.linked&&live.reachable)return this.applySub2ApiLiveQuota(base,live);
    }
    return base;
  }
  weeklyQuotaForUser(user,now=Date.now()){return this.quotaForUser(user,now);}
  snapshot(id){const a=this.store.assistant(id),r=this.runtimes.get(id),owner=a&&this.store.user(a.user_id),limit=RUNTIME_LIMITS.guestTurnLimit||30,used=owner?.role==='guest'?this.store.guestTurnsUsed(id):0,tierAccess=resolveUserTierAccess(this,this.store,a?.user_id),curModel=assistantModel(this.store,id,r,tierAccess),curHarness=harnessKindFor(r,this.store,id),quota=owner?this.quotaForUser(owner):null,rawWallet=owner?this.payments.walletSummary(owner.id):null,wallet=rawWallet&&quota?.sub2apiLinked?{...rawWallet,topupUsd:quota.topupUsd,topupMicroUsd:quota.topupMicroUsd}:rawWallet;return {...a,harness:curHarness,harnessOverride:a?userHarnessOverride(this.store,a.user_id):null,model:curModel,effort:assistantEffort(this.store,id,r),defaultEffort:defaultReasoningEffort(),modelPricing:modelPricing(curModel),usageSummary:this.assistantCreditPreviewFor(id),quota,weeklyQuota:quota,wallet,canSwitchModel:canAssistantSwitchModel(this.store,id),guestTurns:owner?.role==='guest'?{used,limit,remaining:Math.max(0,limit-used),exceeded:used>=limit}:null,active:Boolean(a.active),running:Boolean(r?.active),pending:this.store.pending(id).length,lastWechatMessageSeq:this.store.lastWechatMessageSeq(id),connection:r?.channel.snapshot()||{phase:'offline',detail:'助手尚未激活',qr:null,account:null},deliveryErrors:this.store.deliveryErrors(id)};}
  list(userId){return this.store.assistants(userId).map(a=>{const s=this.snapshot(a.id);return {...s,connection:{...s.connection,qr:undefined}};});}
  async switchUserHarness(userId,targetHarness){
    return this.lock(userId,async()=>{
      const result=setUserHarnessOverride(this.store,userId,targetHarness);
      for(const a of this.store.assistants(userId)){
        const r=this.runtimes.get(a.id);
        if(r&&r.harness?.kind!==result.harness){
          if(r.active){r.active.interrupted=true;r.active.superseded=false;r.active.inputAbort.abort();await r.harness.interrupt().catch(()=>{});}
          if(r.draining)await r.draining.catch(()=>{});
          await r.harness.close().catch(()=>{});
          const savedModel=savedAssistantModel(this.store,a.id,result.harness);
          const savedEffort=savedAssistantEffort(this.store,a.id);
          const nextHarness=this.harnessFactory({dir:join(this.dir,'assistants',a.id,'harness'),userId:a.user_id,harness:result.harness,apiKeyResolver:()=>this.resolveCodexApiKeyForUser(a.user_id),...(savedModel?{model:savedModel}:{}),...(savedEffort?{reasoningEffort:savedEffort}:{})});
          const resolvedKind=nextHarness?.kind||result.harness;
          if(resolvedKind!==result.harness){
            const kindModel=savedAssistantModel(this.store,a.id,resolvedKind);
            if(kindModel)nextHarness?.setModel?.(kindModel);
          }
          r.harness=nextHarness;
          r.topicsShownThread=null;
          if(a.active&&this.connected(a.id)&&this.store.pending(a.id).length)this.wake(a.id);
        }
        this.publish(a.id,'assistant',this.snapshot(a.id));
      }
      return {userId,...result};
    });
  }
  adminUsers(){
    const assistants=new Map(this.store.assistants().map(a=>[a.user_id,a]));
    const stats=new Map(this.store.conversationStats().map(s=>[s.assistant_id,s]));
    const nowMs=Date.now();
    const {todayStart}=shanghaiBoundaries(nowMs);
    const day7Start=shanghaiBoundaries(nowMs-6*86400000).todayStart;
    const day30Start=shanghaiBoundaries(nowMs-29*86400000).todayStart;
    const scope=resolveCreditsScope();
    const sub2apiUsage=this.managedUsageForPlatform({sinceIso:scope.sinceIso});
    const liveBatch=this.sub2api?.enabled?this.sub2api.getBatchLiveState({now:nowMs}):null;
    const creditStats=summarizePlatformCredits(this.store.db,{todayStart,day7Start,day30Start,sub2apiUsage});
    const quotaBatch=summarizeAllUsersQuota(this.store.db,{now:nowMs});
    const policy=this.payments.quotaPolicy();
    const users=this.store.users();
    const walletsByUser=this.payments.walletSummariesByUser(users,nowMs);
    return users.map(u=>{
      const a=assistants.get(u.id),runtime=a&&this.runtimes.get(a.id),connection=runtime?.channel.snapshot();
      const linked=Boolean(connection?.account?.userId),connected=Boolean(a?.active&&linked&&connection.phase==='connected');
      const phase=connection?.phase==='connected'&&!connected?'offline':connection?.phase||'offline';
      const lastUsedAt=stats.get(a?.id)?.lastUsedAt||null;
      const active24h=isActiveUser(latestActivityAt(lastUsedAt,connection?.replyBudget?.lastInboundAt),nowMs);
      const cu=a?.id?creditStats.byAssistant.get(a.id):null;
      const credits={
        today:cu?.todayCredits||0,
        last7d:cu?.last7dCredits||0,
        total:cu?.totalCredits||0,
        costUsd:cu?Math.round(cu.totalCostUsd*100)/100:0,
        todayCostUsd:cu?Math.round(cu.todayCostUsd*100)/100:0,
        last7dCostUsd:cu?Math.round(cu.last7dCostUsd*100)/100:0,
      };
      const baseWallet=walletsByUser.get(u.id);
      const qUsage=quotaBatch.byUser.get(u.id);
      const baseQuota=buildQuotaSummary(u,{
        tier:baseWallet.tier,
        dailyUsedMicroUsd:qUsage?.dailyUsedMicroUsd||0,
        dailyTurns:qUsage?.dailyTurns||0,
        weeklyUsedMicroUsd:qUsage?.weeklyUsedMicroUsd||0,
        weeklyTurns:qUsage?.weeklyTurns||0,
        topupMicroUsd:baseWallet.topupMicroUsd||0,
        exempt:baseWallet.exempt,
        policy,
        windows:quotaBatch.windows,
      });
      const live=u.role!=='guest'&&!baseWallet.exempt?liveBatch?.get(u.id):null;
      const quota=live?this.applySub2ApiLiveQuota(baseQuota,live):baseQuota;
      const wallet=live?{...baseWallet,topupUsd:live.balanceUsd,topupMicroUsd:live.balanceMicroUsd}:baseWallet;
      const harness=a?harnessKindFor(runtime,this.store,a.id):resolveUserHarness(this.store,u.id);
      const harnessOverride=userHarnessOverride(this.store,u.id);
      return {...u,assistantId:a?.id||null,assistantName:a?.name||null,harness,harnessOverride,defaultHarness:defaultHarnessKind(),
        messageCount:stats.get(a?.id)?.messageCount||0,lastUsedAt,active24h,credits,wallet,quota,weeklyQuota:quota,
        running:Boolean(runtime?.active),wechat:{phase,connected,linked}};
    });
  }
  async lock(userId,fn){const previous=this.locks.get(userId)||Promise.resolve();const next=previous.catch(()=>{}).then(fn);this.locks.set(userId,next);try{return await next;}finally{if(this.locks.get(userId)===next)this.locks.delete(userId);}}
  async activate(id,user,stopId){return this.lock(user.id,async()=>{
    const {stopped}=this.store.activate(id,user,stopId);
    if(stopped)await this.stopRuntime(stopped);
    try{const r=await this.runtime(this.store.assistant(id));await r.channel.start();this.reconcile(id,r);this.wake(id);this.deliver(id);}
    catch(error){this.store.deactivate(id,user);throw error;}
    this.publish(id,'assistant',this.snapshot(id));return this.snapshot(id);
  });}
  async deactivate(id,user){return this.lock(user.id,async()=>{this.store.deactivate(id,user);await this.stopRuntime(id);return this.snapshot(id);});}
  async stopRuntime(id){const r=this.runtimes.get(id);if(r?.wakeTimer){clearTimeout(r.wakeTimer);r.wakeTimer=null;}this.store.cancelPending(id);this.schedules.settle();if(r){await r.command.catch(()=>{});await r.channel.stop();if(r.active){r.active.interrupted=true;r.active.inputAbort.abort();await r.harness.interrupt().catch(()=>{});}await r.draining;await r.harness.close();}this.publish(id,'assistant',this.snapshot(id));}
  requireActive(id){const a=this.store.assistant(id);if(!a?.active)throw new AppError(409,'请先激活此助手','INACTIVE');return a;}
  async channelCommand(id,action,body={}){
    const a=this.requireActive(id),r=await this.runtime(a);
    const next=r.command.catch(()=>{}).then(async()=>{this.requireActive(id);if(action==='login')await r.channel.login();else if(action==='verify')await r.channel.verify(body.code);else if(action==='disconnect'){await r.channel.disconnect();await this.pauseDisconnected(id,r);}else throw new AppError(404,'操作不存在');return this.snapshot(id);});
    r.command=next;return next;
  }
  reconcile(id,r){for(const m of r.channel.history())Promise.resolve(this.submit(id,m.text,'wechat',m.id,m.attachments)).catch(error=>this.publish(id,'error',{message:error.message}));}
  submit(id,text,source='web',key=randomUUID(),attachments=[]){
    this.requireActive(id);attachments=source==='wechat'?normalizeAttachments(attachments):this.uploads?.resolve(id,attachments)||[];
    if(typeof text!=='string'||(!text.trim()&&!attachments.length)||text.length>20000)throw new AppError(400,'消息须为 1–20000 个字符');
    if(typeof key!=='string'||key.length>500)throw new AppError(400,'请求标识无效');
    const command=parseCommand(text);if(command){
      const handler=command.name==='memory'?submitMemoryCommand:['model','modellist','effort'].includes(command.name)?submitModelCommand:submitCommand;
      return handler(this,id,text.trim(),source,key,command,attachments);
    }
    if(source==='web')this.requireConnected(id);
    const assistantRow=this.store.assistant(id),owner=assistantRow&&this.store.user(assistantRow.user_id),guestLimit=RUNTIME_LIMITS.guestTurnLimit||30;
    if(owner?.role==='guest'){
      const used=this.store.guestTurnsUsed(id);
      if(used>=guestLimit){
        if(source==='web')throw new AppError(403,`游客体验已达到 ${guestLimit} 轮对话上限，请先绑定账号继续使用（现有对话、文件与微信连接都会完整保留）。`,'GUEST_TURN_LIMIT',{used,limit:guestLimit});
        const link=this.guestBindUrl(id)||'网页端「绑定账号」入口';
        const notice=this.publicUrl
          ?`游客体验已达到 ${guestLimit} 轮对话上限，暂停继续回复。\n请直接点开下方专属链接绑定账号（15 分钟内有效、一次性使用），即可解除限制并保留全部对话、文件、自动任务与微信连接：\n${link}\n如链接过期，发送 /account 可重新获取。`
          :`游客体验已达到 ${guestLimit} 轮对话上限，暂停继续回复。\n请在${link}绑定账号即可解除限制，原有对话、文件、自动任务与微信连接都会完整保留（也可发送 /account 查看状态）。`;
        const sk=`${source}:${key}`;
        const blocked=this.store.tx(()=>{
          const existing=this.store.db.prepare('SELECT * FROM messages WHERE assistant_id=? AND source_key=?').get(id,sk);
          if(existing)return {message:this.store.message(existing.id),duplicate:true,blocked:true};
          const m=this.store.addMessage(id,{role:'user',kind:'chat',source,sourceKey:sk,text:text.trim(),attachments});
          const reply=this.store.addMessage(id,{role:'system',kind:'status',source:'system',sourceKey:'guest-limit:'+sk,text:notice,state:'error'});
          for(const d of this.textDeliveries(id,notice,`guest-limit:${reply.id}`))this.store.queueDelivery(d.id,id,d.payload);
          return {message:m,reply,duplicate:false,blocked:true};
        });
        if(!blocked.duplicate){this.publish(id,'message',blocked.message);this.publish(id,'message',blocked.reply);this.publish(id,'assistant',this.snapshot(id));this.deliver(id);}
        return blocked;
      }
    }
    const billingAccess=this.payments.checkAccess(owner);
    if(!billingAccess.allowed){
      if(source==='web')throw new AppError(402,'当前月卡未开通或已到期，请先开通或兑换月卡后继续使用。','MEMBERSHIP_REQUIRED',{planExpiresAt:billingAccess.planExpiresAt,billingUrl:'/billing'});
      const link=this.payments.billingUrl(id)||'网页端「月卡与充值」入口';
      const notice=this.publicUrl
        ?`当前月卡未开通或已到期，已暂停继续回复。\n¥60 / 月，购买月卡兑换码后直接发送 /redeem 兑换码 即可秒续期 30 天，或点开下方链接充值兑换（30 分钟内有效）：\n${link}\n发送 /pay 查看全部开通方式。`
        :`当前月卡未开通或已到期，已暂停继续回复。\n请在${link}开通月卡，或直接发送 /redeem 兑换码 立即续期 30 天（发送 /pay 查看开通方式）。`;
      const sk=`${source}:${key}`;
      const blocked=this.store.tx(()=>{
        const existing=this.store.db.prepare('SELECT * FROM messages WHERE assistant_id=? AND source_key=?').get(id,sk);
        if(existing)return {message:this.store.message(existing.id),duplicate:true,blocked:true};
        const m=this.store.addMessage(id,{role:'user',kind:'chat',source,sourceKey:sk,text:text.trim(),attachments});
        const reply=this.store.addMessage(id,{role:'system',kind:'status',source:'system',sourceKey:'billing-limit:'+sk,text:notice,state:'error'});
        for(const d of this.textDeliveries(id,notice,`billing-limit:${reply.id}`))this.store.queueDelivery(d.id,id,d.payload);
        return {message:m,reply,duplicate:false,blocked:true};
      });
      if(!blocked.duplicate){this.publish(id,'message',blocked.message);this.publish(id,'message',blocked.reply);this.publish(id,'assistant',this.snapshot(id));this.deliver(id);}
      return blocked;
    }
    const quota=this.quotaForUser(owner);
    if(quota?.exceeded){
      const upgradeTip=quota.tier==='free'
        ?`升级标准月卡（¥29/月，每周 ${formatUsd(quota.proWeeklyUsd)}）或购买永久加油包（¥15=$15）即可立即继续（发送 /pay 查看）。`
        :quota.tier==='trial_max'
          ?`升级正式标准月卡 Pro（¥29/月）或旗舰月卡 Max（¥60/月）即可继续使用并解锁外部 API Key（发送 /pay 查看）。`
          :'可购买 ¥15=$15 永久加油包（永不过期）立即扩容，或升级旗舰月卡（发送 /pay 查看）。';
      const periodName=quota.period==='daily'?'今日免费额度':quota.tier==='trial_max'?'Max 体验会员额度':'本周额度';
      if(source==='web')throw new AppError(429,`${periodName}已用完（已用 ${formatUsd(quota.usedUsd,{smallPrecision:true})} / ${formatUsd(quota.limitUsd)}），将于 ${quota.resetLabel}（北京时间）自动重置。${upgradeTip}`,'WEEKLY_QUOTA_EXCEEDED',{usedUsd:quota.usedUsd,limitUsd:quota.limitUsd,used:quota.used,limit:quota.limit,remaining:0,period:quota.period,tier:quota.tier,member:quota.member,resetAt:quota.resetAt,resetLabel:quota.resetLabel});
      const notice=`${periodName}已用完（已用 ${formatUsd(quota.usedUsd,{smallPrecision:true})} / ${formatUsd(quota.limitUsd)}），已暂停继续回复。\n额度将于 ${quota.resetLabel}（北京时间）自动重置。\n${upgradeTip}\n发送 /quota 查看详细账单。`;
      const sk=`${source}:${key}`;
      const blocked=this.store.tx(()=>{
        const existing=this.store.db.prepare('SELECT * FROM messages WHERE assistant_id=? AND source_key=?').get(id,sk);
        if(existing)return {message:this.store.message(existing.id),duplicate:true,blocked:true};
        const m=this.store.addMessage(id,{role:'user',kind:'chat',source,sourceKey:sk,text:text.trim(),attachments});
        const reply=this.store.addMessage(id,{role:'system',kind:'status',source:'system',sourceKey:'quota-limit:'+sk,text:notice,state:'error'});
        for(const d of this.textDeliveries(id,notice,`quota-limit:${reply.id}`))this.store.queueDelivery(d.id,id,d.payload);
        return {message:m,reply,duplicate:false,blocked:true};
      });
      if(!blocked.duplicate){this.publish(id,'message',blocked.message);this.publish(id,'message',blocked.reply);this.publish(id,'assistant',this.snapshot(id));this.deliver(id);}
      return blocked;
    }
    if(text.trimStart().startsWith('//'))text=text.trimStart().slice(1);
    const messageId=randomUUID();
    const outbound=source==='web'?this.textDeliveries(id,text.trim(),`user:${messageId}`,'[User]: '):[];
    // Commit the input, model job and channel mirror together; retries cannot lose or duplicate the mirror.
    const result=this.store.submit(id,text.trim(),source,`${source}:${key}`,'chat',{messageId,outbound,attachments,onSubmit:message=>{if(source==='web')this.uploads?.claim(id,message.attachments);}});if(result.duplicate)return result;
    this.publish(id,'message',result.message);
    if(source==='wechat')this.publish(id,'assistant',this.snapshot(id));
    this.deliver(id);
    const r=this.runtimes.get(id);
    if(r?.active){r.active.superseded=true;r.active.interrupted=true;r.active.inputAbort.abort();void r.harness.interrupt().catch(()=>{});this.publish(id,'status',{message:'收到新输入，正在中断当前回复并调整方向'});}
    const rawDebounce=Number(process.env.PLATFORM_WECHAT_DEBOUNCE_MS||0);
    const debounceMs=source==='wechat'&&Number.isFinite(rawDebounce)&&rawDebounce>0?Math.min(rawDebounce,10000):0;
    if(debounceMs&&r&&!r.active&&!r.draining){
      if(r.wakeTimer)clearTimeout(r.wakeTimer);
      r.wakeTimer=setTimeout(()=>{r.wakeTimer=null;this.wake(id);},debounceMs);
      r.wakeTimer.unref?.();
    }else{
      if(r?.wakeTimer){clearTimeout(r.wakeTimer);r.wakeTimer=null;}
      this.wake(id);
    }
    return result;
  }
  textDeliveries(id,text,key,prefix=''){
    const r=this.runtimes.get(id),binding=r?.channel.snapshot().account||this.store.get(`assistant-binding:${id}`);
    if(!binding||!text.trim())return [];
    const size=1200-Array.from(prefix).length;
    if(prefix){
      const chunks=splitWechatText(text,size,{preserveExact:true});
      return chunks.map((chunk,i)=>({id:uuidFor(`${key}:${i}`),payload:{text:prefix+chunk,binding:{accountId:binding.id,userId:binding.userId}}}));
    }
    const sanitized=collapseRepetitiveSpans(text).text;
    const rawMax=Number(process.env.PLATFORM_WECHAT_MAX_CHUNKS||20);
    const maxChunks=Number.isFinite(rawMax)&&rawMax>=2?Math.floor(rawMax):20;
    const chunks=capWechatChunks(splitWechatText(sanitized,size,{preserveExact:false}),{maxChunks,totalChars:Array.from(sanitized).length});
    return chunks.map((chunk,i)=>({id:uuidFor(`${key}:${i}`),payload:{text:chunk,binding:{accountId:binding.id,userId:binding.userId}}}));
  }
  notifyAdminsFeedback(feedback){
    if(!feedback?.id)return;
    const roleLabel=feedback.role==='admin'?'管理员':feedback.role==='guest'?'游客':'正式账号';
    const sourceLabel=feedback.source==='wechat'?'微信':'网页';
    const noticeText=[
      `📩 收到用户反馈 [#${feedback.id.slice(0,8)}]`,
      `用户：${feedback.username}（${roleLabel}）· 来源：${sourceLabel}`,
      `模型：${feedback.model||'默认'} · 思考：${feedback.effort||defaultReasoningEffort()}`,
      `内容：${feedback.content}`,
    ].join('\n');
    const wechatText=noticeText.replace(/\n+/g,'\n\n');
    const admins=this.store.users().filter(u=>u.role==='admin');
    let notified=false;
    for(const admin of admins){
      for(const a of this.store.assistants(admin.id)){
        const sourceKey=`feedback-notice:${feedback.id}`;
        const existing=this.store.db.prepare('SELECT id FROM messages WHERE assistant_id=? AND source_key=?').get(a.id,sourceKey);
        if(existing){notified=true;continue;}
        const msg=this.store.tx(()=>{
          const m=this.store.addMessage(a.id,{role:'system',kind:'notice',text:wechatText,source:'feedback',sourceKey});
          for(const d of this.textDeliveries(a.id,wechatText,`feedback:${feedback.id}:${a.id}`)){
            this.store.queueDelivery(d.id,a.id,{...d.payload,notice:'admin'});
          }
          return m;
        });
        notified=true;
        this.publish(a.id,'message',msg);
        this.deliver(a.id);
      }
    }
    if(notified)this.store.markFeedbackNotified(feedback.id);
  }
  enqueueText(id,text,key,jobId=null,notice=null){
    notice||=jobId&&this.store.db.prepare('SELECT kind FROM jobs WHERE id=?').get(jobId)?.kind==='schedule'?'task':'reply';
    for(const delivery of this.textDeliveries(id,text,key))this.store.queueDelivery(delivery.id,id,{...delivery.payload,notice},jobId);
    this.deliver(id);
  }
  async historyFromTool(id,run,request){
    const r=this.runtimes.get(id);
    if(this.closed||r?.active!==run||run.interrupted)throw new AppError(409,'历史检索轮次已结束');
    this.requireActive(id);
    return executeHistoryQuery(this.store,id,request);
  }
  async commandFromTool(id,run,request){
    const r=this.runtimes.get(id);
    if(this.closed||r?.active!==run||run.interrupted)throw new AppError(409,'平台指令轮次已结束');
    this.requireActive(id);
    return executeCommandFromTool(this,id,request,{scheduled:Boolean(run.scheduled)});
  }
  async sendFromTool(id,run,binding,request){
    return this.lock(`send:${id}`,()=>this.sendToolPayload(id,run,binding,request));
  }
  async sendToolPayload(id,run,binding,{requestId,text,attachment}){
    validateSend(text,attachment);
    const r=this.runtimes.get(id);
    if(this.closed||r?.active!==run||run.interrupted)throw new AppError(409,'发送轮次已结束');
    this.requireActive(id);this.requireConnected(id);
    const current=r.channel.snapshot().account;
    if(!binding||current?.id!==binding.id||current?.userId!==binding.userId)throw new AppError(409,'本轮微信绑定已失效，请重新连接后再发送');
    const deliveryId=uuidFor(`wxbot-send:${id}:${run.jobId}:${requestId}`);
    const payload={text,binding:{accountId:binding.id,userId:binding.userId},notice:run.scheduled?'task':'direct'};
    const prior=this.store.delivery(deliveryId);
    const contentHash=attachment?sendHash(text,attachment):null;
    const previous=prior?JSON.parse(prior.payload):null;
    if(prior&&(attachment?previous.contentHash!==contentHash||JSON.stringify(previous.binding)!==JSON.stringify(payload.binding):JSON.stringify(previous)!==JSON.stringify(payload)))throw new AppError(409,'同一 request-id 不能修改正文、附件或接收账号');
    if(!prior){
      if(attachment){
        payload.attachment=await r.channel.stageAttachment(attachment);payload.contentHash=contentHash;
        if(this.closed||r.active!==run||run.interrupted)throw new AppError(409,'发送轮次已结束');
        this.requireActive(id);this.requireConnected(id);
        const latest=r.channel.snapshot().account;
        if(latest?.id!==binding.id||latest?.userId!==binding.userId)throw new AppError(409,'本轮微信绑定已失效');
      }
      const message=this.store.tx(()=>{
        const m=this.store.addMessage(id,{id:deliveryId,role:'assistant',text,source:'wxbot-send',jobId:run.jobId,attachments:payload.attachment?[payload.attachment]:[]});
        this.store.queueDelivery(deliveryId,id,payload,run.jobId);return m;
      });
      this.publish(id,'message',message);
    }
    // An already-running delivery loop may have taken its pending snapshot
    // before this request was committed. Join successive drains until this
    // receipt settles, rather than reporting a queued message as a failure.
    do{
      this.deliver(id);
      if(!r.delivering)break;
      await r.delivering;
    }while(!this.closed&&!run.interrupted&&this.store.assistant(id)?.active&&r.blockedQuotaEpoch==null&&!r.notificationDeferred&&['pending','sending'].includes(this.store.delivery(deliveryId).state));
    const receipt=this.store.delivery(deliveryId);
    if(receipt.state!=='failed'&&text.trim())run.explicitTexts.add(text.trim());
    const unresolved=['pending','sending'].includes(receipt.state);
    const budget=r.channel.snapshot().replyBudget;
    const replyBudget=budget?{remaining:budget.remaining,limit:budget.limit}:undefined;
    return {id:deliveryId,status:unresolved?'unknown':receipt.state,...(replyBudget?{replyBudget}:{}),error:receipt.error||(unresolved?
      (r.blockedQuotaEpoch!=null?'消息已入队等待微信回复额度；请让用户在微信发送消息后继续，不要换 request-id 重发':'消息已入队，尚未确认微信接收；请先核实，不要换 request-id 重发'):null)};
  }
  deliver(id,now=Date.now()){
    const r=this.runtimes.get(id);if(!r||r.delivering||this.closed||!this.store.assistant(id)?.active)return;
    if(!this.connected(id))return;
    if(r.blockedQuotaEpoch!=null&&r.blockedQuotaEpoch===(r.channel.snapshot().replyBudget?.epoch??0))return;
    r.blockedQuotaEpoch=null;r.notificationDeferred=false;
    // Install the drain guard before send() can synchronously emit channel state.
    r.delivering=Promise.resolve().then(async()=>{
      const prefs=notificationPreferences(this.store,id);buildDigests(this,id,prefs,now);
      for(const row of this.store.deliveries(id)){
        if(this.closed||!this.store.assistant(id)?.active||!this.connected(id))break;
        if(this.store.delivery(row.id)?.state!=='pending')continue;
        const p=JSON.parse(row.payload),notice=notificationKind(this.store,row,p);
        if(!this.organizer.reminderValid(id,p)){this.store.deliveryState(row.id,'skipped','待办已完成或修改');continue;}
        if(notice==='window'){const reason=windowReminderInvalid(this,id,p,prefs,now);if(reason){this.store.deliveryState(row.id,'skipped',reason);continue;}}
        if(notice==='progress'&&prefs.finalOnly){this.store.deliveryState(row.id,'skipped','按通知偏好仅推送最终回复');continue;}
        if((!['direct','window','admin','webhook-direct'].includes(notice)&&isQuiet(prefs,now))||(notice==='task'&&!p.attachment&&prefs.digestMinutes)){r.notificationDeferred=true;continue;}
        if(!p.attachment&&TOOL_STATUS_TEXTS.has(p.text.trim())){this.store.deliveryState(row.id,'skipped');continue;}
        this.store.deliveryState(row.id,'sending');
        try{const preReadBytes=p.attachment?(p.attachmentSource==='ops'?await this.ops.readImage(p.attachment.id):p.attachmentSource==='webhook'?await this.webhooks.readImage(p.attachment.id):undefined):undefined;
          const result=p.attachment?await r.channel.sendAttachment(p.attachment,row.id,p.binding,preReadBytes):await r.channel.send(p.text,row.id,p.binding);
          if(result.status==='blocked'){
            this.store.deliveryState(row.id,'pending',result.error);
            r.blockedQuotaEpoch=result.budgetEpoch??r.channel.snapshot().replyBudget?.epoch??0;
            this.publish(id,'delivery',{id:row.id});break;
          }
          if(result.download){
            const noticeId=uuidFor(`download-notice:${row.id}`),text=result.download.text;
            const message=this.store.tx(()=>{
              const m=this.store.message(noticeId)||this.store.addMessage(id,{id:noticeId,role:'assistant',text,source:'download-fallback',jobId:row.job_id});
              this.store.queueDelivery(noticeId,id,{text,binding:p.binding},row.job_id);
              return m;
            });
            this.publish(id,'message',message);
            result.error=`${result.error||'附件发送结果未确认'}；备用下载链接已加入发送队列`;
          }
          const finalState=result.status==='sent'?'sent':result.status==='unknown'?'unknown':'failed';
          this.store.deliveryState(row.id,finalState,result.error||null);
          if(finalState!=='sent')this.publish(id,'assistant',this.snapshot(id));}
        catch(error){this.store.deliveryState(row.id,'failed',error.message);this.publish(id,'assistant',this.snapshot(id));}
        this.publish(id,'delivery',{id:row.id});
      }
    }).catch(error=>{r.notificationDeferred=true;this.publish(id,'error',{message:`通知队列暂时不可用：${error.message}`});}).finally(()=>{r.delivering=null;if(!this.closed&&this.store.assistant(id)?.active&&this.store.deliveries(id).length&&!r.notificationDeferred&&
      (r.blockedQuotaEpoch==null||r.blockedQuotaEpoch!==(r.channel.snapshot().replyBudget?.epoch??0)))queueMicrotask(()=>this.deliver(id));});r.delivering.catch(()=>{});
  }
  wake(id){
    if(this.closed||!this.store.assistant(id)?.active)return;
    const r=this.runtimes.get(id);if(!r){void this.runtime(this.store.assistant(id)).then(()=>this.wake(id)).catch(e=>this.publish(id,'error',{message:e.message}));return;}
    if(r.draining||r.connectionStop||!this.connected(id))return;
    r.draining=this.drain(id,r).finally(()=>{r.draining=null;if(!this.closed&&this.store.assistant(id)?.active&&this.store.pending(id).length)this.wake(id);});
    r.draining.catch(error=>this.publish(id,'error',{message:error.message}));
  }
  async drain(id,r){
    while(!this.closed&&this.store.assistant(id)?.active&&this.connected(id)&&!r.connectionStop){
      const jobs=this.store.pending(id);if(!jobs.length)break;
      const boundary=jobs.findIndex(j=>j.kind!=='chat');
      const selected=jobs[0].kind!=='chat'?[jobs[0]]:jobs.slice(0,boundary<0?20:Math.min(boundary,20));
      const job=selected[0];for(const j of selected)this.store.jobState(j.id,'running');
      const run=r.active={interrupted:false,submitted:false,superseded:false,inputAbort:new AbortController(),items:new Map(),jobId:job.id,scheduled:job.kind==='schedule',explicitTexts:new Set()};this.publish(id,'assistant',this.snapshot(id));
      const sendBinding=r.channel.snapshot().account;
      const sendMessage=(item,complete=false)=>{
        // Keep blank lines inside a single completed message. textDeliveries
        // alone handles size limits; web deltas remain immediate. Waiting also
        // lets an explicit send suppress the identical automatic reply.
        if(!complete)return;
        if(run.explicitTexts.has(item.text.trim())){item.sent=item.text.length;return;}
        if(item.text.length>item.sent){
          this.enqueueText(id,item.text.slice(item.sent),`${item.id}:${item.sent}`,job.id,item.phase==='commentary'?'progress':run.scheduled?'task':'reply');item.sent=item.text.length;
        }
      };
      try{
        const scheduleName=job.schedule_id?(this.store.db.prepare('SELECT name FROM schedules WHERE id=?').get(job.schedule_id)?.name||'定时任务'):'定时任务';
        if(job.execution_mode==='reminder'){
          const message=this.store.tx(()=>{const m=this.store.addMessage(id,{role:'assistant',text:job.reminder_text,source:'reminder',jobId:job.id});for(const d of this.textDeliveries(id,m.text,`reminder:${job.id}`))this.store.queueDelivery(d.id,id,d.payload,job.id);this.store.jobState(job.id,'done');return m;});
          recordScheduleBridge(this.store,id,{jobId:job.id,scheduleName,messageSeq:message.seq,text:job.reminder_text});
          this.publish(id,'message',message);this.deliver(id);continue;
        }
        const a=this.store.assistant(id),owner=a&&this.store.user(a.user_id);
        const billingAccess=this.payments.checkAccess(owner);
        if(!billingAccess.allowed){
          const link=this.payments.billingUrl(id);
          const msgText=link
            ?`当前月卡未开通或已到期，已暂停执行。购买月卡后发送 /redeem 兑换码，或点开链接续费：\n${link}`
            :`当前月卡未开通或已到期，已暂停执行。请前往网页端「月卡与充值」续费或发送 /redeem 兑换码。`;
          for(const j of selected)this.store.jobState(j.id,'failed','月卡未开通或已到期，已暂停执行');
          const m=this.store.addMessage(id,{role:'system',kind:'status',text:msgText,state:'error',jobId:job.id});
          this.publish(id,'message',m);this.enqueueText(id,m.text,`billing-blocked:${job.id}`,job.id);
          continue;
        }
        const targetHarness=r.harness.kind||a.harness,migrating=Boolean(r.harness.kind&&a.harness&&r.harness.kind!==a.harness);
        const selectedMsgIds=new Set(selected.map(j=>j.message_id).filter(Boolean));
        const isScheduled=job.kind==='schedule';
        const isolatedSchedule=isScheduled&&scheduleIsolationEnabled();
        let rolloverHandoff=null;
        let rolledOver=false;
        if(!isScheduled&&!migrating&&a.thread_id){
          const check=await shouldRolloverSession(this.store,a,{harnessDir:join(this.dir,'assistants',id,'harness'),excludeMessageIds:selectedMsgIds});
          if(check.rollover){
            rolledOver=true;
            archiveSessionTopic(this.store,id,{fromSeq:check.startSeq,toSeq:check.lastPriorSeq});
            rolloverHandoff=buildRolloverHandoff(this.store,id,selectedMsgIds,getSessionTopics(this.store,id));
          }
        }
        const migratedHistory=migrating?buildMigratedHistory(this.store.recent(id,40),selectedMsgIds):"";
        const tierAccess=resolveUserTierAccess(this,this.store,a.user_id);
        const baseModel=assistantModel(this.store,id,r,tierAccess);
        const scheduleModel=isScheduled?defaultScheduleModel(targetHarness):null;
        const desiredModel=scheduleModel||baseModel;
        if(desiredModel&&r.harness.model&&r.harness.model!==desiredModel)r.harness.setModel?.(desiredModel);
        const baseEffort=assistantEffort(this.store,id,r);
        const scheduleEffort=isScheduled?defaultScheduleEffort():null;
        const desiredEffort=scheduleEffort||baseEffort;
        if(desiredEffort&&r.harness.reasoningEffort!==desiredEffort){if(typeof r.harness.setReasoningEffort==='function')r.harness.setReasoningEffort(desiredEffort);else r.harness.reasoningEffort=desiredEffort;}
        if(scheduleModel||scheduleEffort)run.restoreAfterSchedule={targetHarness,baseModel:scheduleModel?baseModel:null,baseEffort:scheduleEffort?baseEffort:null};
        let activeMainThreadId=a.thread_id;
        const preparedThread=await r.harness.prepare({
          threadId:(migrating||rolledOver||isolatedSchedule)?null:a.thread_id,
          ephemeral:isolatedSchedule,
          onThread:isolatedSchedule?()=>{}:thread=>{
            activeMainThreadId=thread;
            if(migrating){
              if(!savedAssistantModel(this.store,id,targetHarness,{enforceAccess:false})&&this.store.get(`assistant-model:${id}`)){
                this.store.delete(`assistant-model:${id}`);
                this.store.delete(`assistant-model-harness:${id}`);
              }
              this.store.setHarness(id,targetHarness,thread);
            }else{
              this.store.thread(id,thread);
            }
          },
        });
        if(!isolatedSchedule&&preparedThread?.threadId)activeMainThreadId=preparedThread.threadId;
        if(this.closed||!this.store.assistant(id)?.active||!this.connected(id))throw Object.assign(new Error('助手已停止'),{code:'interrupted'});
        const attachments=selected.flatMap(j=>this.store.message(j.message_id)?.attachments||[]);
        const prepared=await prepareAttachments(attachments,a=>this.readAttachment(id,a,r),{signal:run.inputAbort.signal,stage:(file,options)=>r.harness.stageAttachment(file,options)});
        if(run.interrupted||this.closed)throw Object.assign(new Error('本轮已中断'),{code:'interrupted'});
        if(prepared.notices.length){
          const m=this.store.addMessage(id,{role:'system',kind:'status',text:'附件处理提示：\n'+prepared.notices.join('\n'),jobId:job.id});
          this.publish(id,'message',m);this.enqueueText(id,m.text,`attachment-status:${job.id}`,job.id);
        }
        let scheduleBridgeText='',bridgedJobIds=[],topicIndexText='';
        if(!isScheduled){
          const pendingBridge=getPendingScheduleBridge(this.store,id);
          if(pendingBridge.length){
            const formatted=formatScheduleBridge(pendingBridge,{excludeMaxSeq:rolloverHandoff?.coveredMaxSeq||0});
            scheduleBridgeText=formatted.text;
            bridgedJobIds=formatted.bridgedJobIds;
          }
          if(!rolloverHandoff&&activeMainThreadId&&r.topicsShownThread!==activeMainThreadId){
            topicIndexText=formatTopicIndex(getSessionTopics(this.store,id));
          }
        }
        const prompt=[migratedHistory,rolloverHandoff?.text||'',topicIndexText,scheduleBridgeText,selected.map(j=>j.prompt).join('\n\n[后续输入]\n'),prepared.text,prepared.notices.length?'附件预览说明（预览不等于完整内容，有原文件路径时可直接读取；不要编造未读取内容）：\n'+prepared.notices.join('\n'):''].filter(Boolean).join('\n\n');
        run.submitted=true;
        const channelSnap=r.channel.snapshot();
        const runtimeSignals={scheduled:isScheduled,turnTimeoutMs:RUNTIME_LIMITS.turnTimeout,stallTimeoutMs:RUNTIME_LIMITS.stallTimeout,replyBudget:channelSnap?.replyBudget?{remaining:channelSnap.replyBudget.remaining,limit:channelSnap.replyBudget.limit}:null,model:desiredModel,effort:targetHarness==='agy'?null:desiredEffort,usageSummary:assistantCreditPreview(this.store.db,id),weeklyQuota:owner?this.weeklyQuotaForUser(owner):null};
        const task=r.harness.run({text:prompt,images:prepared.images,runtimeSignals,threadId:isolatedSchedule?(preparedThread?.threadId||null):null,ephemeral:isolatedSchedule,onCommand:request=>this.commandFromTool(id,run,request),onHistory:request=>this.historyFromTool(id,run,request),onOrganize:request=>this.organizeFromTool(id,run,request),onSchedule:request=>this.scheduleFromTool(id,run,request),onSend:request=>this.sendFromTool(id,run,sendBinding,request),onEvent:event=>{
          if(r.active!==run)return;
          if(event.type==='started'){if(run.interrupted||!this.connected(id))void r.harness.interrupt().catch(()=>{});return;}
          if(run.interrupted||!this.connected(id))return;
          // Tool lifecycle events are internal; only assistant messages reach users.
          if(!['delta','message'].includes(event.type))return;
          let item=run.items.get(event.itemId);
          if(!item){const kind=job.kind==='summary'?'summary':event.phase==='commentary'?'progress':'chat';const m=this.store.addMessage(id,{role:'assistant',kind,state:'streaming',source:'harness',jobId:job.id});item={id:m.id,text:'',sent:0,phase:event.phase};run.items.set(event.itemId,item);}
          item.phase=event.phase||item.phase;
          item.text=event.type==='delta'?item.text+event.delta:event.text;
          const message=this.store.updateMessage(item.id,item.text,event.type==='message'?'complete':'streaming');
          this.publish(id,'message',message);sendMessage(item,event.type==='message');
        }});
        const runResult=await task;
        if(runResult?.usage){try{const usedHarness=runResult.harness||r.harness.kind||a.harness||'agy',usedModel=runResult.model||r.harness.appliedModel||r.harness.model||assistantModel(this.store,id,r,tierAccess);const usageSeq=this.store.recordTokenUsage(id,{jobId:job.id,harness:usedHarness,model:usedModel,...runResult.usage});if(usageSeq&&owner)this.settleTurnQuota(id,owner,{usageSeq,usedModel,usedHarness,jobId:job.id,usage:runResult.usage});}catch{}}
        if(run.interrupted||!this.connected(id))throw Object.assign(new Error('微信连接已断开'),{code:'interrupted'});for(const item of run.items.values()){sendMessage(item,true);this.publish(id,'message',this.store.updateMessage(item.id,item.text,'complete'));}
        for(const j of selected)this.store.jobState(j.id,'done');
        if(isolatedSchedule){
          const delivered=this.store.db.prepare("SELECT id FROM messages WHERE assistant_id=? AND job_id=? AND role='assistant' AND kind='chat' ORDER BY seq ASC").all(id,job.id).map(row=>this.store.message(row.id));
          const summaryText=delivered.map(m=>m.text?.trim()).filter(Boolean).join('\n\n')||runResult?.text||'';
          const attNames=delivered.flatMap(m=>(m.attachments||[]).map(att=>att.name).filter(Boolean));
          recordScheduleBridge(this.store,id,{jobId:job.id,scheduleName,messageSeq:delivered.at(-1)?.seq||null,text:summaryText,attachments:attNames});
        }else if(job.kind==='chat'){
          const firstTurnSeq=selected.map(j=>this.store.message(j.message_id)?.seq).filter(Boolean).sort((x,y)=>x-y)[0];
          recordSessionActivity(this.store,id,{threadId:activeMainThreadId||this.store.assistant(id)?.thread_id,usage:runResult?.usage,startSeq:firstTurnSeq?Math.max(0,firstTurnSeq-1):0});
          if(activeMainThreadId)r.topicsShownThread=activeMainThreadId;
          if(bridgedJobIds.length)clearScheduleBridge(this.store,id,bridgedJobIds);
          this.maybeNudgeWechatGuest(id,a,selected);
          const hasWechatInput=selected.some(j=>j.message_id&&this.store.message(j.message_id)?.source==='wechat');
          if(hasWechatInput){
            try{this.referrals.tryFulfillActivation(this,a.user_id);}catch{}
            this.maybeNudgeWechatInvite(id,a,selected);
          }
        }
      }catch(error){
        if(error?.usage){try{const aErr=this.store.assistant(id),ownerErr=aErr&&this.store.user(aErr.user_id),usedHarness=error.harness||r.harness.kind||aErr?.harness||'agy',usedModel=error.model||r.harness.appliedModel||r.harness.model||assistantModel(this.store,id,r);const usageSeq=this.store.recordTokenUsage(id,{jobId:job.id,harness:usedHarness,model:usedModel,...error.usage});if(usageSeq&&ownerErr)this.settleTurnQuota(id,ownerErr,{usageSeq,usedModel,usedHarness,jobId:job.id,usage:error.usage});}catch{}}
        const interrupted=run.interrupted||this.closed||error.code==='interrupted';
        for(const item of run.items.values()){sendMessage(item,true);this.publish(id,'message',this.store.updateMessage(item.id,item.text,interrupted?'interrupted':'error'));}
        const requeue=run.superseded&&!run.submitted&&!this.closed&&this.store.assistant(id)?.active;
        for(const j of selected)this.store.jobState(j.id,requeue?'pending':interrupted?'interrupted':'failed',error.message);
        if(!interrupted){const m=this.store.addMessage(id,{role:'system',kind:'status',text:`执行失败：${error.message}`,state:'error',jobId:job.id});this.publish(id,'message',m);this.enqueueText(id,m.text,`error:${m.id}`,job.id);await r.harness.close();}
      }finally{
        if(run.restoreAfterSchedule){
          const {targetHarness:th,baseModel:bm,baseEffort:be}=run.restoreAfterSchedule;
          if(bm){const m=savedAssistantModel(this.store,id,th)||bm;r.harness.setModel?.(m);}
          if(be){const e=savedAssistantEffort(this.store,id)||be;if(typeof r.harness.setReasoningEffort==='function')r.harness.setReasoningEffort(e);else r.harness.reasoningEffort=e;}
        }
        this.schedules.settle();r.active=null;this.publish(id,'assistant',this.snapshot(id));
      }
    }
  }
  async readAttachment(id,attachment,r=this.runtimes.get(id)){if(this.uploads?.has(id,attachment.id))return this.uploads.read(id,attachment.id);if(this.ops?.hasImage(attachment.id))return this.ops.readImage(attachment.id);if(this.webhooks?.hasImage(attachment.id))return this.webhooks.readImage(attachment.id);return r.channel.readAttachment(attachment);}
  async interrupt(id){const r=this.runtimes.get(id);this.store.cancelPending(id);this.schedules.settle();if(r?.active){r.active.interrupted=true;r.active.inputAbort.abort();await r.harness.interrupt();}}
  async resetSession(id){
    this.requireActive(id);
    const r=this.runtimes.get(id);
    const cancelled=this.store.cancelPending(id);
    if(r?.active){r.active.interrupted=true;r.active.superseded=false;r.active.inputAbort.abort();await r.harness.interrupt().catch(()=>{});}
    if(r?.draining)await r.draining.catch(()=>{});
    const prevMeta=getSessionMeta(this.store,id);
    const maxSeq=this.store.db.prepare('SELECT coalesce(max(seq),0) AS s FROM messages WHERE assistant_id=?').get(id)?.s||0;
    if(maxSeq>0)archiveSessionTopic(this.store,id,{fromSeq:prevMeta?.startSeq||0,toSeq:maxSeq});
    setSessionMeta(this.store,id,null);
    clearScheduleBridge(this.store,id);
    if(r)r.topicsShownThread=null;
    this.store.thread(id,null);
    await r?.harness?.close?.().catch(()=>{});
    const text=`已开启新对话：后续消息将从全新上下文开始，历史记录与工作区记忆文件仍保留。${cancelled?`（已取消 ${cancelled} 条排队消息）`:''}`;
    const message=this.store.addMessage(id,{role:'system',kind:'status',source:'system',text});
    this.store.audit(this.store.assistant(id).user_id,'new-session',id);
    this.publish(id,'message',message);
    this.publish(id,'assistant',this.snapshot(id));
    return {assistant:this.snapshot(id),message};
  }
  settleTurnQuota(id,owner,{usageSeq,usedModel,usedHarness,jobId,usage}){
    try{
      if(this.sub2api?.enabled&&owner?.id)this.sub2api.invalidateCache(owner.id);
      const turnMicro=calculateCostMicroUsd({model:usedModel,...usage});
      if(turnMicro<=0)return;
      const quotaBefore=this.quotaForUser(owner);
      if(!quotaBefore?.enabled||quotaBefore.exempt)return;
      // Non-Codex harnesses (e.g. Agy / Gemini) bypass Sub2API's proxy, so sync their OpenRouter USD cost
      // into Sub2API's unified subscription & balance ledger atomically and idempotently.
      let sub2Synced=false;
      if(this.sub2api?.enabled&&usedHarness!=='codex'&&owner.role!=='guest'){
        try{
          const wallet=this.payments.walletSummary(owner.id);
          const syncRes=this.sub2api.syncExternalUsage(owner,{
            costUsd:turnMicro/1e6,
            refId:`wxbot-${usedHarness||'ext'}:${usageSeq}`,
            note:`wxbot:${usedHarness||'ext'}:${usedModel||'unknown'}`,
            wallet,
          });
          sub2Synced=Boolean(syncRes?.synced||syncRes?.duplicate);
        }catch{}
      }
      const quotaAfter=sub2Synced?this.quotaForUser(owner):quotaBefore;
      // If user is linked to Sub2API on codex harness (deducted by proxy) or just synced via syncExternalUsage,
      // Sub2API already deducted users.balance directly; avoid double-deducting local wallet.
      const sub2Direct=Boolean(sub2Synced||(this.sub2api?.enabled&&usedHarness==='codex'&&this.sub2api.getLink(owner.id)));
      if(!sub2Direct&&quotaAfter.usedMicroUsd>quotaAfter.limitMicroUsd&&quotaAfter.topupMicroUsd>0){
        const overflow=Math.min(turnMicro,quotaAfter.usedMicroUsd-quotaAfter.limitMicroUsd);
        if(overflow>0){
          this.payments.deductTopupOverflow(owner.id,{usageSeq,overflowMicroUsd:overflow,model:usedModel,harness:usedHarness,jobId});
        }
      }
      // 80% gentle warning once per period
      const latestQuota=this.quotaForUser(owner);
      if(latestQuota?.nearLimit){
        const warnKey=`quota-warn:${owner.id}:${latestQuota.periodKey}`;
        if(!this.store.get(warnKey)){
          this.store.set(warnKey,{at:Date.now(),percent:latestQuota.percent});
          const pName=latestQuota.period==='daily'?'今日免费额度':latestQuota.tier==='trial_max'?'Max 体验会员额度':'本周额度';
          const tail=latestQuota.topupUsd>0
            ?`永久加油包余额 ${formatUsd(latestQuota.topupUsd)}，用完周期额度后会自动无缝抵扣。`
            :(latestQuota.tier==='free'
              ?`将于 ${latestQuota.resetLabel} 重置；如需更高额度或解锁 Terra/Sol/Astra，发送 /pay 查看月卡与加油包，也可发送 /invite 邀请好友赚会员时长。`
              :latestQuota.tier==='trial_max'
                ?`体验额度封顶 ${formatUsd(latestQuota.limitUsd)}；如需正式月卡及外部 API Key，发送 /pay 查看，也可发送 /invite 邀请好友赚会员延期。`
                :`将于 ${latestQuota.resetLabel} 重置；如需临时扩容可发送 /pay 了解 ¥15=$15 永久加油包，也可发送 /invite 邀请好友赚会员延期与永久加油包。`);
          const text=`💡 温馨提示：${pName}已用 ${formatUsd(latestQuota.usedUsd,{smallPrecision:true})} / ${formatUsd(latestQuota.limitUsd)}（${latestQuota.percent}%）。${tail}`;
          const m=this.store.addMessage(id,{role:'system',kind:'status',source:'system',sourceKey:`quota-warn:${owner.id}:${latestQuota.periodKey}`,text});
          this.publish(id,'message',m);
          this.enqueueText(id,text,`quota-warn:${owner.id}:${latestQuota.periodKey}`);
        }
      }
    }catch{}
  }
  notifyOrderCompleted(order,wallet){
    if(!order?.user_id)return;
    const isTopup=order.plan_kind==='topup'||Number(order.topup_micro_usd)>0;
    if(this.sub2api?.enabled){
      const owner=this.store.user(order.user_id);
      try{
        if(isTopup)this.sub2api.syncCreditBalance(owner,{addUsd:(Number(order.topup_micro_usd)||0)/1e6,refId:`order:${order.id}`,note:order.plan_name,wallet});
        else this.sub2api.syncRedeemMembership(owner,{tier:order.plan_tier||wallet?.tier,planExpiresAt:wallet?.planExpiresAt});
      }catch{}
    }
    const text=isTopup
      ?`✅ 永久加油包到账：${order.plan_name}（+${formatUsd((Number(order.topup_micro_usd)||0)/1e6)}）\n当前永久加油包余额：${formatUsd(wallet?.topupUsd||0)}（永不过期，周期额度用完后自动抵扣）。`
      :`✅ 月卡开通成功：${order.plan_name}（+${Number(order.duration_days)||30} 天）\n当前等级：${wallet?.tierLabel||'月卡会员'} · 到期时间：${wallet?.planExpiresLabel||'已生效'}（剩余 ${wallet?.remainingDays??30} 天）\n现在可以直接继续使用助手并切换高阶模型了。`;
    for(const a of this.store.assistants(order.user_id)){
      const sourceKey=`payment-completed:${order.id}`;
      const existing=this.store.db.prepare('SELECT id FROM messages WHERE assistant_id=? AND source_key=?').get(a.id,sourceKey);
      if(!existing){
        const msg=this.store.tx(()=>{
          const m=this.store.addMessage(a.id,{role:'system',kind:'notice',text,source:'payment',sourceKey});
          for(const d of this.textDeliveries(a.id,text,`payment:${order.id}:${a.id}`))this.store.queueDelivery(d.id,a.id,{...d.payload,notice:'direct'});
          return m;
        });
        this.publish(a.id,'message',msg);
        this.deliver(a.id);
      }
      this.publish(a.id,'assistant',this.snapshot(a.id));
    }
    if(!isTopup){
      const paidTier=order.plan_tier||wallet?.tier;
      if(paidTier==='pro'||paidTier==='max'){
        try{this.referrals.tryFulfillPurchase(this,order.user_id,{planTier:paidTier,orderRef:`order:${order.id}`});}catch{}
      }
    }
  }
  notifyRedeemCompleted(record,userId,wallet,{source='web'}={}){
    if(!userId||!record?.id)return;
    const isTopup=record.kind==='topup';
    if(this.sub2api?.enabled){
      const owner=this.store.user(userId);
      try{
        if(isTopup)this.sub2api.syncCreditBalance(owner,{addUsd:record.topupUsd,refId:`redeem:${record.id}`,note:record.planName,wallet});
        else this.sub2api.syncRedeemMembership(owner,{tier:record.tier||wallet?.tier,planExpiresAt:wallet?.planExpiresAt});
      }catch{}
    }
    const text=isTopup
      ?`✅ 永久加油包兑换成功：${record.planName}（+${formatUsd(record.topupUsd)}）\n当前永久加油包余额：${formatUsd(wallet?.topupUsd||0)}（永不过期）。`
      :`✅ 月卡兑换成功：${record.planName}（+${Number(record.durationDays)||30} 天）${record.conversionNote?`\n${record.conversionNote}`:''}\n当前等级：${wallet?.tierLabel||'月卡会员'} · 到期时间：${wallet?.planExpiresLabel||record.planExpiresLabel||'已生效'}（剩余 ${wallet?.remainingDays??30} 天）\n现在可以直接切换对应模型继续使用了。`;
    for(const a of this.store.assistants(userId)){
      if(source!=='wechat-command'){
        const sourceKey=`redeem-completed:${record.id}`;
        const existing=this.store.db.prepare('SELECT id FROM messages WHERE assistant_id=? AND source_key=?').get(a.id,sourceKey);
        if(!existing){
          const msg=this.store.tx(()=>{
            const m=this.store.addMessage(a.id,{role:'system',kind:'notice',text,source:'payment',sourceKey});
            for(const d of this.textDeliveries(a.id,text,`redeem:${record.id}:${a.id}`))this.store.queueDelivery(d.id,a.id,{...d.payload,notice:'direct'});
            return m;
          });
          this.publish(a.id,'message',msg);
          this.deliver(a.id);
        }
      }
      this.publish(a.id,'assistant',this.snapshot(a.id));
    }
    if(!isTopup){
      const paidTier=record.tier||wallet?.tier;
      if(paidTier==='pro'||paidTier==='max'){
        try{this.referrals.tryFulfillPurchase(this,userId,{planTier:paidTier,orderRef:`redeem:${record.id}`});}catch{}
      }
    }
  }
  pushDirectNotice(userId,key,text,source='referral'){
    for(const a of this.store.assistants(userId)){
      const existing=this.store.db.prepare('SELECT id FROM messages WHERE assistant_id=? AND source_key=?').get(a.id,key);
      if(!existing){
        const msg=this.store.tx(()=>{
          const m=this.store.addMessage(a.id,{role:'system',kind:'notice',text,source,sourceKey:key});
          for(const d of this.textDeliveries(a.id,text,`${key}:${a.id}`))this.store.queueDelivery(d.id,a.id,{...d.payload,notice:'direct'});
          return m;
        });
        this.publish(a.id,'message',msg);
        this.deliver(a.id);
      }
      this.publish(a.id,'assistant',this.snapshot(a.id));
    }
  }
  async sendInvitePoster(id,{user=null,requestKey=null,baseUrl=null}={}){
    const a=this.store.assistant(id);
    if(!a||!a.active)return {sent:false,reason:'inactive'};
    const owner=user||this.store.user(a.user_id);
    if(!owner||owner.role==='guest')return {sent:false,reason:'guest'};
    const r=this.runtimes.get(id);
    if(!r?.channel||typeof r.channel.stageAttachment!=='function')return {sent:false,reason:'unsupported_channel'};
    const binding=r.channel.snapshot()?.account||this.store.get(`assistant-binding:${id}`);
    if(!binding?.id||!binding?.userId)return {sent:false,reason:'not_connected'};
    const summary=this.referrals.userSummary(owner,baseUrl||this.publicUrl);
    if(!summary.eligible)return {sent:false,reason:'ineligible'};
    const sourceKey=requestKey?`invite-poster:${requestKey}`:null;
    if(sourceKey){
      const existing=this.store.db.prepare('SELECT id FROM messages WHERE assistant_id=? AND source_key=?').get(id,sourceKey);
      if(existing)return {sent:true,duplicate:true,code:summary.code,inviteUrl:summary.inviteUrl,messageId:existing.id};
    }
    const pngBytes=await renderPersonalInvitePoster({
      code:summary.code,
      inviteUrl:summary.inviteUrl,
      inviterName:owner.username,
      config:summary.config,
    });
    const staged=await r.channel.stageAttachment({
      name:`clawbot-invite-${summary.code}.png`,
      kind:'image',
      data:pngBytes.toString('base64'),
    });
    const deliveryId=sourceKey?uuidFor(`invite-poster:${id}:${sourceKey}`):randomUUID();
    const payload={text:'',binding:{accountId:binding.id,userId:binding.userId},attachment:staged,notice:'direct'};
    const message=this.store.tx(()=>{
      const dup=sourceKey&&this.store.db.prepare('SELECT id FROM messages WHERE assistant_id=? AND source_key=?').get(id,sourceKey);
      if(dup)return this.store.message(dup.id);
      const m=this.store.addMessage(id,{id:deliveryId,role:'system',kind:'command',source:'command',sourceKey,text:'',attachments:[staged]});
      this.store.queueDelivery(deliveryId,id,payload);
      return m;
    });
    this.publish(id,'message',message);
    this.deliver(id);
    return {sent:true,code:summary.code,inviteUrl:summary.inviteUrl,messageId:message.id};
  }
  tryGrantWechatBindTrial(userId,{wechatUserId=null,assistantId=null,now=Date.now()}={}){
    if(!userId)return {granted:false,reason:'no_user'};
    let resolvedWxId=wechatUserId;
    let resolvedAssistantId=assistantId;
    if(!resolvedWxId){
      for(const a of this.store.assistants(userId)){
        const binding=this.store.get(`assistant-binding:${a.id}`);
        if(binding?.userId){resolvedWxId=binding.userId;resolvedAssistantId=resolvedAssistantId||a.id;break;}
      }
    }
    if(!resolvedWxId)return {granted:false,reason:'wechat_required'};
    const outcome=this.payments.grantWechatBindTrial(userId,{
      wechatUserId:resolvedWxId,
      assistantId:resolvedAssistantId,
      emailConfigured:this.emailConfigured,
      now,
    });
    if(!outcome.granted)return outcome;
    if(this.sub2api?.enabled){
      try{
        const owner=this.store.user(userId);
        this.sub2api.syncRedeemMembership(owner,{tier:'trial_max',planExpiresAt:outcome.planExpiresAt});
      }catch{}
    }
    // Never inject unsolicited messages on QR scan (WeChat blocks sends before the user's first message,
    // and pairing must keep chat history clean). Push updated assistant snapshot so Web UI updates immediately.
    for(const a of this.store.assistants(userId)){
      this.publish(a.id,'assistant',this.snapshot(a.id));
    }
    return outcome;
  }
  notifyReferralRewarded(outcome){
    if(!outcome?.referralId)return;
    if(outcome.inviteeDays>0){
      if(this.sub2api?.enabled){
        try{
          const invitee=this.store.user(outcome.inviteeUserId);
          const w=this.payments.walletSummary(outcome.inviteeUserId);
          this.sub2api.syncRedeemMembership(invitee,{tier:w?.tier||'trial_max',planExpiresAt:w?.planExpiresAt});
        }catch{}
      }
      const isTrial=outcome.inviteeTier==='trial_max';
      const msg=isTrial
        ?`🎁 好友邀请激活加赠已到账：你在微信已完成 ${outcome.turns||3} 轮对话，已为你额外延长 +${outcome.inviteeDays} 天「Max 体验会员」（当前剩余 ${outcome.inviteeRemainingDays} 天，站内额度封顶 ${formatUsd(outcome.trialCapUsd||20)}，仅限 wxbot 内使用）。\n后续首次开通正式 Pro/Max 月卡，你和好友还将再各得最高 $15 永久加油包！`
        :`🎁 好友邀请激活加赠已到账：已为你的当前正式月卡顺延 +${outcome.inviteeDays} 天（当前剩余 ${outcome.inviteeRemainingDays} 天）。`;
      this.pushDirectNotice(outcome.inviteeUserId,`referral-invitee:${outcome.referralId}`,msg,'referral');
    }
    if(outcome.inviterDays>0){
      if(this.sub2api?.enabled){
        try{
          const inviter=this.store.user(outcome.inviterUserId);
          const w=this.payments.walletSummary(outcome.inviterUserId);
          this.sub2api.syncRedeemMembership(inviter,{tier:w?.tier||'trial_max',planExpiresAt:w?.planExpiresAt});
        }catch{}
      }
      const isPaid=outcome.inviterTier==='pro'||outcome.inviterTier==='max';
      const msg=isPaid
        ?`🎉 邀请激活奖励已到账：好友 ${outcome.inviteeUsername} 已绑定微信并完成 ${outcome.turns||3} 轮有效对话，已为你的「${outcome.inviterTierLabel}」顺延 +${outcome.inviterDays} 天（当前剩余 ${outcome.inviterRemainingDays} 天）。\n好友后续首次开通 Pro/Max 月卡时，双方还将各得 $8 / $15 永久加油包！发送 /invite 查看详情。`
        :`🎉 邀请激活奖励已到账：好友 ${outcome.inviteeUsername} 已绑定微信并完成 ${outcome.turns||3} 轮有效对话，已为你发放 +${outcome.inviterDays} 天「Max 体验会员」（当前剩余 ${outcome.inviterRemainingDays} 天，仅限 wxbot 站内使用，额度封顶 ${formatUsd(outcome.trialCapUsd||20)}）。\n好友后续首次开通 Pro/Max 月卡时，双方还将各得 $8 / $15 永久加油包！发送 /invite 查看详情。`;
      this.pushDirectNotice(outcome.inviterUserId,`referral-inviter-act:${outcome.referralId}`,msg,'referral');
    }
  }
  notifyReferralPurchaseRewarded(outcome){
    if(!outcome?.referralId)return;
    if(outcome.inviteeUsd>0){
      if(this.sub2api?.enabled){
        try{
          const invitee=this.store.user(outcome.inviteeUserId);
          const w=this.payments.walletSummary(outcome.inviteeUserId);
          this.sub2api.syncCreditBalance(invitee,{addUsd:outcome.inviteeUsd,refId:`referral-purchase-invitee:${outcome.referralId}`,note:`受邀首充加赠（${outcome.planLabel}）`,wallet:w});
        }catch{}
      }
      this.pushDirectNotice(
        outcome.inviteeUserId,
        `referral-purchase-invitee:${outcome.referralId}`,
        `🎉 受邀首充奖励已到账：感谢首次开通「${outcome.planLabel}」，已为你额外发放 +${formatUsd(outcome.inviteeUsd)} 永久加油包（永不过期，可跨助手与外部 API Key 使用）。发送 /quota 查看余额！`,
        'referral'
      );
    }
    if(outcome.inviterUsd>0){
      if(this.sub2api?.enabled){
        try{
          const inviter=this.store.user(outcome.inviterUserId);
          const w=this.payments.walletSummary(outcome.inviterUserId);
          this.sub2api.syncCreditBalance(inviter,{addUsd:outcome.inviterUsd,refId:`referral-purchase-inviter:${outcome.referralId}`,note:`好友首充成交奖（${outcome.inviteeUsername} · ${outcome.planLabel}）`,wallet:w});
        }catch{}
      }
      this.pushDirectNotice(
        outcome.inviterUserId,
        `referral-purchase-inviter:${outcome.referralId}`,
        `🎉 好友首充成交奖已到账：好友 ${outcome.inviteeUsername} 已首次开通「${outcome.planLabel}」，为你发放 +${formatUsd(outcome.inviterUsd)} 永久加油包（永不过期，可用于 wxbot 与外部 API Key）。发送 /invite 查看战绩！`,
        'referral'
      );
    }
  }
  maybeNudgeWechatInvite(id,assistant,selectedJobs){
    try{
      const user=this.store.user(assistant.user_id);
      if(!user||user.role==='guest'||user.role==='admin')return;
      const key=`invite-wechat-nudge:${user.id}`;
      if(this.store.get(key))return;
      const turns=this.referrals.countQualifyingWechatTurns(user.id);
      if(turns<5)return;
      const cfg=this.referrals.config();
      this.store.set(key,{at:Date.now(),turns});
      const text=`💡 用得顺手？发送 /invite 获取你的专属推荐文案与链接：好友绑定微信聊满 ${cfg.minWechatTurns} 轮立享 ${cfg.invitedTrialTotalDays} 天 Max 体验，你得 +${cfg.inviterActivationDays} 天会员时长，好友首充月卡双方再各得最高 $${cfg.purchaseMaxUsd} 永久加油包。`;
      const m=this.store.addMessage(id,{role:'system',kind:'notice',source:'referral',sourceKey:`invite-nudge:${user.id}`,text});
      this.publish(id,'message',m);
      this.enqueueText(id,text,`invite-nudge:${user.id}`);
    }catch{}
  }
  guestBindUrl(id){
    const base=(this.publicUrl||'').replace(/\/+$/,'');
    if(!base)return null;
    const a=this.store.assistant(id),u=a&&this.store.user(a.user_id);
    if(!u||u.role!=='guest')return null;
    const {token}=this.store.issueGuestBindToken(u.id,id);
    return `${base}/register?bind_token=${encodeURIComponent(token)}`;
  }
  maybeNudgeWechatGuest(id,assistant,selectedJobs){
    try{
      if(!this.publicUrl)return;
      const fromWechat=selectedJobs.some(j=>j.message_id&&this.store.message(j.message_id)?.source==='wechat');
      if(!fromWechat)return;
      const user=this.store.user(assistant.user_id);
      if(!user||user.role!=='guest')return;
      const wechatCount=this.store.db.prepare("SELECT COUNT(*) n FROM messages WHERE assistant_id=? AND role='user' AND source='wechat'").get(id).n;
      const key=`guest-wechat-nudge:${id}`;
      const prev=this.store.get(key)||{count:0,lastAt:0};
      const now=Date.now();
      const shouldSend=(prev.count===0&&wechatCount>=5)||(prev.count===1&&wechatCount>=25&&now-prev.lastAt>=7*86400000);
      if(!shouldSend)return;
      const registerUrl=this.guestBindUrl(id)||`${this.publicUrl.replace(/\/+$/,'')}/register`;
      const text=`温馨提示：你当前使用的是游客空间，清除浏览器缓存或游客凭证过期后可能无法找回记录。\n点开下方专属链接即可绑定账号（15 分钟内有效、一次性使用），完整保留当前对话、文件、自动任务与微信连接：\n${registerUrl}\n也可随时发送 /account 重新获取绑定链接。`;
      this.store.set(key,{count:prev.count+1,lastAt:now,wechatCount});
      const m=this.store.addMessage(id,{role:'system',kind:'status',source:'system',text});
      this.publish(id,'message',m);
      this.enqueueText(id,text,`guest-nudge:${id}:${prev.count+1}`);
    }catch{}
  }
  async close(){this.closed=true;clearInterval(this.scheduleTimer);this.sub2api?.stopExternalQuotaGuard?.();await Promise.all([...this.locks.values()].map(p=>p.catch(()=>{})));for(const r of this.runtimes.values()){if(r.wakeTimer){clearTimeout(r.wakeTimer);r.wakeTimer=null;}await r.command.catch(()=>{});await r.channel.stop();if(r.active){r.active.interrupted=true;r.active.inputAbort.abort();await r.harness.interrupt().catch(()=>{});}}
    await Promise.all([...this.runtimes.values()].map(async r=>{await r.connectionStop;await r.draining;await r.delivering;await r.harness.close();await r.channel.close();}));}
}
