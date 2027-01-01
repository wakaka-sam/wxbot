import {createRouter,routeTitle} from './router.js';
import {renderMarkdown,copyText} from './markdown.js';
import {createCommandMenu,parseCommand} from './commands.js';
import {createUploads} from './uploads.js';
const $=s=>document.querySelector(s);
function newRequestId(){
 if(typeof crypto.randomUUID==='function')return crypto.randomUUID();
 // Plain HTTP on a LAN still supports getRandomValues, but not randomUUID.
 const bytes=crypto.getRandomValues(new Uint8Array(16));
 bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
 const hex=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
 return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}
let listVersion=0,homeVersion=0;
const accountChannel=typeof BroadcastChannel==='function'?new BroadcastChannel('wxbot-account'):null;
function announceAccount(){homeVersion++;accountChannel?.postMessage('changed');}
let user=null,authMode='login',assistants=[],selected=null,readOnly=false,mode='workspace',adminScope=null,stream=null,selectionVersion=0,selectionAbort=null,loadingList=false;
let messages=new Map(),hasMore=false,historyBusy=false,sending=false,pendingSend=null,pairId=null,pairMessageSeq=0,toastTimer,frame=null,busy=false;
let adminUsers=[],adminShowList=true,adminLoading=false,adminFingerprint='';
let routeVersion=0,pendingRoute=null;
let modelOptions=[],modelLoadedFor=null,modelSwitching=false,effortSwitching=false,resettingSession=false,emailConfigured=false,emailRegisterRequired=false,guestTurnLimit=30,emailCooldownTimer=null,emailCooldownUntil=0,regCooldownTimer=null,regCooldownUntil=0,creatingGuest=null,visitReported=false,activeBindToken=null,activeBindInfo=null;
const programmaticClose=new WeakSet(),autoCloseDialogs=new WeakSet();
const fullDate=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
const drafts=new Map(),phaseNames={offline:'未连接微信',loading:'获取二维码',waiting:'等待扫码',scanned:'等待确认',verifying:'等待配对码',connecting:'连接中',connected:'微信已连接',reconnecting:'微信重连中',paused:'微信已暂停',expired:'微信登录失效',error:'连接异常'};
const date=new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
function node(tag,cls,text){const el=document.createElement(tag);if(cls)el.className=cls;if(text!=null)el.textContent=text;return el;}
function toast(text){$('#toast').textContent=text;$('#toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').hidden=true,3500);}
async function api(path,body,{signal}={}){const timeoutSignal=AbortSignal.timeout(25000);const reqSignal=signal?(typeof AbortSignal.any==='function'?AbortSignal.any([timeoutSignal,signal]):signal):timeoutSignal;const res=await fetch('/api'+path,{method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'Content-Type':'application/json','X-Wxbot-Platform':'1'},body:body===undefined?undefined:JSON.stringify(body),signal:reqSignal});const data=await res.json();if(!res.ok){if(res.status===401&&user&&path!=='/login'){const cur=router.current();if(cur.view!=='auth'&&!cur.unknown)pendingRoute=cur;showAuth();router.sync({view:'auth',tab:'login'},{replace:true,title:routeTitle({view:'auth',tab:'login'})});}throw Object.assign(new Error(data.error||'请求失败'),{status:res.status,code:data.code,details:data.details});}return data;}
function lazyModule(factory){
 let instance=null,loading=null;
 const ensure=()=>{
  if(instance)return Promise.resolve(instance);
  if(!loading)loading=Promise.resolve().then(factory).then(inst=>{instance=inst;return inst;},err=>{loading=null;throw err;});
  return loading;
 };
 return {ensure,get:()=>instance};
}
const organizerLazy=lazyModule(async()=>(await import('./organizer.js')).createOrganizer({api,toast,newRequestId}));
const organizer={
 open:(...args)=>organizerLazy.ensure().then(m=>m.open(...args)),
 saveMessage:(...args)=>organizerLazy.ensure().then(m=>m.saveMessage(...args)),
 currentKind:()=>organizerLazy.get()?.currentKind()??null,
 reset:()=>organizerLazy.get()?.reset(),
};
const workspaceToolsLazy=lazyModule(async()=>(await import('./workspace-tools.js')).createWorkspaceTools({api,toast,saveMessage:(id,seq,button)=>organizer.saveMessage(id,seq,button),onSearchChange:q=>{if(router.current().dialog==='history')router.sync({view:'workspace',dialog:'history',q},{replace:true});}}));
const workspaceTools={
 openSearch:(...args)=>workspaceToolsLazy.ensure().then(m=>m.openSearch(...args)),
 syncSearch:(...args)=>workspaceToolsLazy.ensure().then(m=>m.syncSearch(...args)),
 openNotifications:(...args)=>workspaceToolsLazy.ensure().then(m=>m.openNotifications(...args)),
 currentQuery:()=>workspaceToolsLazy.get()?.currentQuery()??'',
 reset:()=>workspaceToolsLazy.get()?.reset(),
};
const fileBrowserLazy=lazyModule(async()=>(await import('./files.js')).createFileBrowser({api,toast,onStateChange:({memory,filePath,file},{push=false}={})=>{const cur=router.current();if(cur.dialog!=='files')return;const next=cur.view==='admin'&&cur.userId?{view:'admin',userId:cur.userId,dialog:'files',memory,filePath,file}:{view:'workspace',dialog:'files',memory,filePath,file};router.sync(next,{replace:!push});}}));
const fileBrowser={
 open:(...args)=>fileBrowserLazy.ensure().then(m=>m.open(...args)),
 syncState:(...args)=>fileBrowserLazy.ensure().then(m=>m.syncState(...args)),
 isOpenFor:id=>Boolean(fileBrowserLazy.get()?.isOpenFor(id)),
 reset:()=>fileBrowserLazy.get()?.reset(),
};
const openAdminUser=u=>{
 if(user?.role!=='admin')return;
 void navigate({view:'admin',userId:u.id,dialog:null});
};
const adminDashboardLazy=lazyModule(async()=>(await import('./dashboard.js')).createAdminDashboard({container:$('#admin-dashboard-panel'),api,onOpenUser:openAdminUser,onOpenOps:async(opts={})=>{
 if(user?.role!=='admin')return;
 if(opts.userId){await navigate({view:'ops',userId:opts.userId});return;}
 await navigate({view:'ops',userId:''});
 await adminOps.preselectSegment(opts.segment||'all',{sendEmail:Boolean(opts.sendEmail),templateKey:opts.templateKey||''});
},onStateChange:({metric,tokenWindow})=>{
 if(mode==='dashboard')router.sync({view:'dashboard',metric,tokenWindow},{replace:true});
}}));
const adminDashboard={
 getState:()=>adminDashboardLazy.get()?.getState()??{metric:'messages',tokenWindow:'total'},
 setState:(...args)=>adminDashboardLazy.ensure().then(m=>m.setState(...args)),
 hasData:()=>Boolean(adminDashboardLazy.get()?.hasData()),
 refresh:(...args)=>adminDashboardLazy.ensure().then(m=>m.refresh(...args)),
 reset:()=>adminDashboardLazy.get()?.reset(),
};
const adminOpsLazy=lazyModule(async()=>(await import('./ops.js')).createAdminOps({container:$('#admin-ops-panel'),api,toast,newRequestId,onOpenUser:openAdminUser}));
const adminOps={
 preselectUser:(...args)=>adminOpsLazy.ensure().then(m=>m.preselectUser(...args)),
 preselectSegment:(...args)=>adminOpsLazy.ensure().then(m=>m.preselectSegment(...args)),
 refresh:(...args)=>adminOpsLazy.ensure().then(m=>m.refresh(...args)),
 reset:()=>adminOpsLazy.get()?.reset(),
};
const scheduleManagerLazy=lazyModule(async()=>(await import('./schedules.js')).createScheduleManager({api,newRequestId}));
const scheduleManager={
 open:(...args)=>scheduleManagerLazy.ensure().then(m=>m.open(...args)),
 reset:()=>scheduleManagerLazy.get()?.reset(),
};
const webhookManagerLazy=lazyModule(async()=>(await import('./webhooks.js')).createWebhookManager({api,toast}));
const webhookManager={
 open:(...args)=>webhookManagerLazy.ensure().then(m=>m.open(...args)),
 onLiveUpdate:()=>webhookManagerLazy.get()?.onLiveUpdate(),
 reset:()=>webhookManagerLazy.get()?.reset(),
};
const billingManagerLazy=lazyModule(async()=>(await import('./billing.js')).createBillingManager({api,toast,onPaid:()=>{if(user)void refreshList();},onOpenApiKey:()=>{void navigate({view:'workspace',dialog:'apikey'});}}));
const billingManager={
 open:(...args)=>billingManagerLazy.ensure().then(m=>m.open(...args)),
 reset:()=>billingManagerLazy.get()?.reset(),
};
const uploads=createUploads({getAssistant:()=>selected?.id,enabled:()=>canChat()&&!sending&&!pendingSend&&!readOnly&&mode==='workspace',onChange:()=>renderChat(),onError:message=>{$('#send-error').hidden=false;$('#send-error').textContent=message;}});
const commandMenu=createCommandMenu({input:$('#chat-input'),menu:$('#command-menu'),toggle:$('#commands-open'),enabled:()=>Boolean((selected||!user)&&!readOnly&&mode==='workspace'&&!sending&&!pendingSend),canUseCommand:c=>c.restricted!=='model-switch'||Boolean(selected?.canSwitchModel),onChange:()=>renderChat()});
async function withGuestAction(fn){
 if(!user){if(!(await ensureGuestSession()))return;}
 await fn();
}
$('#history-open').onclick=()=>{setSidebar(false);void withGuestAction(()=>{if(selected&&!readOnly&&mode==='workspace')return navigate({view:'workspace',dialog:'history',q:''});});};
$('#notifications-open').onclick=()=>{setSidebar(false);void withGuestAction(()=>{if(selected&&!readOnly&&mode==='workspace')return navigate({view:'workspace',dialog:'notifications'});});};
$('#webhooks-open').onclick=()=>{setSidebar(false);void withGuestAction(()=>{if(selected&&!readOnly&&mode==='workspace')return navigate({view:'workspace',dialog:'webhooks'});});};
$('#billing-open').onclick=()=>{setSidebar(false);if(!user){void navigate({view:'auth',tab:'login'});return;}void navigate({view:'workspace',dialog:'billing'});};
$('#apikey-open').onclick=()=>{setSidebar(false);if(!user){void navigate({view:'auth',tab:'login'});return;}if(user.role==='guest'){toast('绑定正式账号后即可获取第三方工具直连 API Key');void navigate({view:'auth',tab:'register'});return;}void navigate({view:'workspace',dialog:'apikey'});};
$('#invite-open').onclick=()=>{setSidebar(false);if(!user||user.role==='guest'){toast('绑定正式账号后即可获取专属邀请链接');void navigate({view:'auth',tab:'register'});return;}void openInviteDialog();};
$('#billing-limit-topup').onclick=()=>{void navigate({view:'workspace',dialog:'billing'});};
$('#quota-limit-view').onclick=()=>{void openUsageDialog();};
for(const card of document.querySelectorAll('.starter-card')){
 card.onclick=()=>{
  const p=card.dataset.prompt||'';
  if(!p)return;
  if(!canChat()){$('#chat-input').value=p;void navigate({view:'workspace',dialog:'pair'});return;}
  $('#chat-input').value=p;$('#chat-input').focus();renderChat();
 };
}
$('#usage-open-billing').onclick=()=>{autoCloseDialogs.add($('#usage-dialog'));$('#usage-dialog').close();void navigate({view:'workspace',dialog:'billing'});};
$('#todos-open').onclick=()=>{setSidebar(false);void withGuestAction(()=>{if(selected&&!readOnly&&mode==='workspace')return navigate({view:'workspace',dialog:'todos'});});};
$('#collections-open').onclick=()=>{setSidebar(false);void withGuestAction(()=>{if(selected&&!readOnly&&mode==='workspace')return navigate({view:'workspace',dialog:'collections'});});};
$('#schedules-open').onclick=()=>{setSidebar(false);void withGuestAction(()=>{if(selected&&!readOnly&&mode==='workspace')return navigate({view:'workspace',dialog:'schedules'});});};
$('#files-open').onclick=()=>{setSidebar(false);void withGuestAction(()=>{if(!selected)return;return navigate(mode==='admin'&&adminScope?{view:'admin',userId:adminScope,dialog:'files',memory:false,filePath:'',file:''}:{view:'workspace',dialog:'files',memory:false,filePath:'',file:''});});};
function markDialogsProgrammatic(exceptId=null){
 for(const d of document.querySelectorAll('dialog[open]'))if(!exceptId||d.id!==exceptId)programmaticClose.add(d);
}
function closeAllDialogs(exceptId=null){
 markDialogsProgrammatic(exceptId);
 if(exceptId!=='history-dialog'&&exceptId!=='notifications-dialog')workspaceTools.reset();
 if(exceptId!=='organizer-dialog')organizer.reset();
 if(exceptId!=='schedules-dialog')scheduleManager.reset();
 if(exceptId!=='webhooks-dialog')webhookManager.reset();
 if(exceptId!=='billing-dialog')billingManager.reset();
 if(exceptId!=='files-dialog')fileBrowser.reset();
 for(const d of document.querySelectorAll('dialog[open]'))if(!exceptId||d.id!==exceptId)d.close();
}
function showAuth(){listVersion++;loadingList=false;markDialogsProgrammatic();workspaceTools.reset();organizer.reset();commandMenu.reset();uploads.reset();scheduleManager.reset();webhookManager.reset();billingManager.reset();fileBrowser.reset();adminDashboard.reset();adminOps.reset();setSidebar(false);stream?.close();stream=null;user=null;selected=null;mode='workspace';readOnly=false;assistants=[];adminUsers=[];adminScope=null;adminFingerprint='';modelOptions=[];modelLoadedFor=null;modelSwitching=false;resettingSession=false;$('#admin-users').replaceChildren();$('#admin-user-detail').replaceChildren();messages.clear();drafts.clear();hasMore=false;historyBusy=false;pendingSend=null;sending=false;$('#chat-input').value='';selectionVersion++;for(const d of document.querySelectorAll('dialog[open]'))d.close();$('#app-view').hidden=true;$('#auth-view').hidden=false;$('#boot').hidden=true;$('#password').value='';renderMessages();render();}
function renderRegEmailCooldown(){
 const btn=$('#reg-send-code');
 if(!btn)return;
 const left=Math.max(0,Math.ceil((regCooldownUntil-Date.now())/1000));
 if(left>0){btn.disabled=true;btn.textContent=`${left}s 后重发`;}
 else{clearInterval(regCooldownTimer);regCooldownTimer=null;btn.disabled=!emailConfigured;btn.textContent='发送验证码';}
}
let lastInspectedRef='';
async function inspectRegisterInviteCode(rawCode,{quiet=false}={}){
 const banner=$('#auth-referral-banner'),status=$('#reg-invite-status');
 const code=String(rawCode||'').trim().toUpperCase();
 if(!code){
  lastInspectedRef='';
  if(banner){banner.hidden=true;banner.textContent='';}
  if(status){status.hidden=true;status.textContent='';}
  return;
 }
 if(code===lastInspectedRef&&!banner?.hidden)return;
 try{
  const data=await api(`/referrals/inspect?code=${encodeURIComponent(code)}`);
  if(data?.valid){
   lastInspectedRef=data.code;
   if($('#reg-invite-code')&&$('#reg-invite-code').value.trim().toUpperCase()===code)$('#reg-invite-code').value=data.code;
   const c=data.config||{};
   const totalDays=c.invitedTrialTotalDays??7,minTurns=c.minWechatTurns??3,capUsd=c.trialMaxCapUsd??20,maxUsd=c.purchaseMaxUsd??15;
   if(banner){
    banner.hidden=false;
    banner.textContent=`🎁 受好友「${data.inviterUsername}」邀请：注册并绑定新微信聊满 ${minTurns} 轮，立享 ${totalDays} 天 Max 旗舰体验（$${capUsd} 站内封顶），首充最高双方再各得 $${maxUsd} 永久加油包`;
   }
   if(status){status.hidden=false;status.textContent=`✓ 已识别好友「${data.inviterUsername}」的邀请码（${data.code}）`;}
  }else{
   lastInspectedRef='';
   if(banner){banner.hidden=true;banner.textContent='';}
   if(status&&!quiet){status.hidden=false;status.textContent='未识别到有效邀请码（不影响正常注册，可留空）';}
  }
 }catch{
  if(banner){banner.hidden=true;banner.textContent='';}
 }
}
function authTab(register){
 authMode=register?'register':'login';
 $('#login-tab').classList.toggle('selected',!register);
 $('#register-tab').classList.toggle('selected',register);
 const guest=user?.role==='guest',hasToken=Boolean(activeBindToken&&activeBindInfo);
 const useEmailReg=Boolean(register&&emailRegisterRequired);
 $('#auth-username-field').hidden=useEmailReg;
 $('#auth-email-fields').hidden=!useEmailReg;
 if($('#auth-invite-field'))$('#auth-invite-field').hidden=!register;
 $('#username').required=!useEmailReg;
 $('#reg-email').required=useEmailReg;
 $('#reg-code').required=useEmailReg;
 if(!register){
  $('#username-label').textContent='邮箱或用户名';
  $('#username').placeholder='输入邮箱或用户名';
  $('#username').removeAttribute('pattern');
  $('#username').maxLength=120;
  if($('#auth-referral-banner'))$('#auth-referral-banner').hidden=true;
 }else if(!useEmailReg){
  $('#username-label').textContent='用户名';
  $('#username').placeholder='3–32 位字母、数字、点或下划线';
  $('#username').pattern='[a-zA-Z0-9_.-]+';
  $('#username').maxLength=32;
 }
 if(register&&$('#reg-invite-code')){
  const storedRef=new URLSearchParams(location.search).get('ref')||sessionStorage.getItem('wxbot_ref')||'';
  if(!$('#reg-invite-code').value.trim()&&storedRef.trim())$('#reg-invite-code').value=storedRef.trim().toUpperCase();
  void inspectRegisterInviteCode($('#reg-invite-code').value,{quiet:true});
 }
 $('#auth-submit').textContent=register?(hasToken||guest?'绑定账号':'注册'):'登录';
 $('#register-tab').textContent=hasToken?'绑定微信空间':guest?'绑定新账号':'注册账号';
 $('#auth-note').textContent=hasToken?(register?`已识别你的微信游客空间（含 ${activeBindInfo.messageCount} 条记录）。${useEmailReg?'验证邮箱并设置密码':'设置用户名和密码'}后，将保留全部对话、文件、自动任务及微信连接。`:'你正通过微信专属绑定链接进入，切换到「绑定微信空间」即可保留原微信记录。'):guest?(register?`${useEmailReg?'验证邮箱并设置密码':'设置用户名和密码'}，保留当前对话、文件、任务及微信连接。`:'登录已有账号会切回该账号的空间，不会合并游客资料；退出后可返回本浏览器的游客空间。'):(register&&useEmailReg?'使用邮箱验证码注册新账号，注册后可直接用邮箱登录。':'登录账号，继续使用你的助手。');
 $('#password').autocomplete=register?'new-password':'current-password';
 $('#auth-error').hidden=true;
 if(!useEmailReg)$('#reg-code-status').hidden=true;
 renderRegEmailCooldown();
}
if($('#reg-invite-code')){
 $('#reg-invite-code').onchange=()=>void inspectRegisterInviteCode($('#reg-invite-code').value,{quiet:false});
 $('#reg-invite-code').onblur=()=>void inspectRegisterInviteCode($('#reg-invite-code').value,{quiet:false});
}
$('#login-tab').onclick=()=>{authTab(false);if(!$('#auth-view').hidden)router.sync({view:'auth',tab:'login'},{replace:true,title:routeTitle({view:'auth',tab:'login'})});};
$('#register-tab').onclick=()=>{authTab(true);if(!$('#auth-view').hidden)router.sync({view:'auth',tab:'register'},{replace:true,title:routeTitle({view:'auth',tab:'register'})});};
$('#reg-send-code').onclick=async()=>{
 const email=$('#reg-email').value.trim();
 $('#auth-error').hidden=true;$('#reg-code-status').hidden=true;
 if(!email){$('#auth-error').hidden=false;$('#auth-error').textContent='请先输入邮箱地址';$('#reg-email').focus();return;}
 const btn=$('#reg-send-code');btn.disabled=true;btn.textContent='发送中…';
 try{
  const data=await api('/register/send-code',{email});
  regCooldownUntil=Date.now()+(data.cooldownSeconds||60)*1000;
  clearInterval(regCooldownTimer);
  regCooldownTimer=setInterval(renderRegEmailCooldown,1000);
  renderRegEmailCooldown();
  $('#reg-code-status').hidden=false;$('#reg-code-status').textContent=`验证码已发送至 ${data.email}，10 分钟内有效`;
  $('#reg-code').focus();
 }catch(error){
  $('#auth-error').hidden=false;$('#auth-error').textContent=error.message;
  renderRegEmailCooldown();
 }
};
$('#auth-form').onsubmit=async e=>{
 e.preventDefault();$('#auth-submit').disabled=true;$('#auth-error').hidden=true;
 try{
  const useEmailReg=Boolean(authMode==='register'&&emailRegisterRequired);
  const payload=useEmailReg
   ?{email:$('#reg-email').value.trim(),code:$('#reg-code').value.trim(),password:$('#password').value}
   :{username:$('#username').value.trim(),password:$('#password').value};
  if(authMode==='register'){
   if(activeBindToken)payload.bindToken=activeBindToken;else if(user?.role==='guest')payload.bindGuest=true;
   const typedRef=$('#reg-invite-code')?.value?.trim()||'';
   const refCode=typedRef||new URLSearchParams(location.search).get('ref')||sessionStorage.getItem('wxbot_ref')||'';
   if(refCode.trim())payload.inviteCode=refCode.trim();
  }
  const d=await api(authMode==='login'?'/login':'/register',payload);
  if(authMode==='register')try{sessionStorage.removeItem('wxbot_ref');}catch{}
  const wasTokenBind=Boolean(authMode==='register'&&activeBindToken);
  activeBindToken=null;activeBindInfo=null;
  $('#reg-email').value='';$('#reg-code').value='';$('#reg-code-status').hidden=true;
  announceAccount();await enter(d.user,{fromAuthSubmit:true});
  if(wasTokenBind)toast('绑定成功，已为你保留全部对话、文件与微信连接');
 }catch(error){$('#auth-error').hidden=false;$('#auth-error').textContent=error.message;}
 finally{$('#auth-submit').disabled=false;}
};
function visitorId(){
 try{let id=localStorage.getItem('wxbot_vid');if(!id){id=newRequestId().replace(/-/g,'');localStorage.setItem('wxbot_vid',id);}return id;}
 catch{return newRequestId().replace(/-/g,'');}
}
function reportVisit(){
 try{const ref=new URLSearchParams(location.search).get('ref');if(ref&&ref.trim())sessionStorage.setItem('wxbot_ref',ref.trim());}catch{}
 if(visitReported)return;
 visitReported=true;
 void api('/visit',{visitorId:visitorId(),path:location.pathname,mobile:mobile.matches}).catch(()=>{});
}
function updateGuestBanner(gt=null){
 const banner=$('#guest-banner');
 const pill=banner?.querySelector('.guest-pill');
 const text=banner?.querySelector('.guest-banner-text');
 if(!banner||!pill||!text)return;
 const isGuest=!user||user.role==='guest';
 banner.hidden=!isGuest||mode!=='workspace';
 if(!isGuest)return;
 const limit=gt?.limit||guestTurnLimit||30;
 const exceeded=Boolean(gt?.exceeded);
 banner.classList.toggle('is-limit',exceeded);
 if(exceeded){
  pill.textContent=`已达 ${limit} 轮上限`;
  text.textContent='绑定正式账号即可继续对话，原有资料与微信连接完整保留';
 }else if(gt){
  pill.textContent=`游客模式 · 剩余 ${gt.remaining}/${limit} 轮`;
  text.textContent='绑定账号可永久保留对话、文件与微信连接';
 }else{
  pill.textContent='游客模式';
  text.textContent=`最多可体验 ${limit} 轮对话，绑定账号永久保留记录`;
 }
}
function renderAccount(){
 if(!user){
  $('#user-name').textContent='游客';
  $('#user-role').textContent='开始体验后自动创建临时空间';
  $('#user-avatar').textContent='客';
  $('#admin-nav').hidden=true;$('#admin-dashboard-nav').hidden=true;$('#admin-ops-nav').hidden=true;
  $('#guest-nudge').hidden=false;$('#login-open').hidden=false;
  $('#logout').hidden=true;$('#password-open').hidden=true;
  updateGuestBanner(null);
  return;
 }
 const guest=user.role==='guest';
 $('#user-name').textContent=guest?'游客':user.username;
 $('#user-role').textContent=guest?'当前浏览器的私人空间':user.email?user.email:(user.role==='admin'?'管理员':'个人工作空间');
 $('#user-avatar').textContent=guest?'客':user.username[0].toUpperCase();
 $('#admin-nav').hidden=user.role!=='admin';
 $('#admin-dashboard-nav').hidden=user.role!=='admin';
 $('#admin-ops-nav').hidden=user.role!=='admin';
 $('#guest-nudge').hidden=!guest;$('#login-open').hidden=!guest;
 $('#logout').hidden=guest;$('#password-open').hidden=guest;
 updateGuestBanner(guest?selected?.guestTurns:null);
}
async function loadBindToken(token,rv){
 activeBindToken=null;activeBindInfo=null;
 if(!token)return;
 try{
  const info=await api('/guest/bind-token?token='+encodeURIComponent(token));
  if(rv!==routeVersion)return;
  if(info.valid){activeBindToken=token;activeBindInfo=info;authTab(true);}
  else{authTab(true);$('#auth-error').hidden=false;$('#auth-error').textContent=info.reason||'绑定链接已失效';}
 }catch(error){
  if(rv!==routeVersion)return;
  $('#auth-error').hidden=false;$('#auth-error').textContent=error.message;
 }
}
function openAccount(register=true,{keepBindToken=false}={}){if(!keepBindToken){activeBindToken=null;activeBindInfo=null;}setSidebar(false);closeAllDialogs();$('#app-view').hidden=true;$('#auth-view').hidden=false;$('#username').value='';$('#reg-email').value='';$('#reg-code').value='';$('#reg-code-status').hidden=true;$('#password').value='';authTab(register);(register&&emailRegisterRequired?$('#reg-email'):$('#username')).focus();}
$('#account-open').onclick=()=>void navigate({view:'auth',tab:'register'});
$('#login-open').onclick=()=>void navigate({view:'auth',tab:'login'});
$('#guest-banner-bind').onclick=()=>void navigate({view:'auth',tab:'register'});
$('#guest-banner-login').onclick=()=>void navigate({view:'auth',tab:'login'});
$('#guest-limit-bind').onclick=()=>void navigate({view:'auth',tab:'register'});
$('#auth-back').onclick=()=>{void navigate({view:'workspace',dialog:null});};
async function ensureGuestSession(){
 if(user&&selected)return true;
 if(creatingGuest)return creatingGuest;
 const preservedDraft=$('#chat-input').value;
 creatingGuest=(async()=>{
  try{
   const init=async()=>{
    const d=await api('/auth');
    emailConfigured=Boolean(d.emailConfigured);
    emailRegisterRequired=Boolean(d.emailRegisterRequired);
    if(d.guestTurnLimit)guestTurnLimit=d.guestTurnLimit;
    return d.user||(await api('/guest',{})).user;
   };
   const u=navigator.locks?await navigator.locks.request('wxbot-session-initialize',init):await init();
   await enter(u,{keepDraft:preservedDraft,skipRouteApply:true});
   return Boolean(selected);
  }catch(error){
   toast('无法创建游客空间：'+error.message);
   return false;
  }
 })();
 try{return await creatingGuest;}
 finally{creatingGuest=null;}
}
async function enter(u,{fromAuthSubmit=false,keepDraft=null,skipRouteApply=false}={}){
 if(user?.id===u.id){
  user=u;renderAccount();$('#password').value='';
  const target=pendingRoute||router.current();pendingRoute=null;
  if(fromAuthSubmit&&target.view==='auth'){await navigate({view:'workspace',dialog:null},{replace:true});return;}
  if(!$('#auth-view').hidden&&target.view==='auth')return;
  $('#auth-view').hidden=true;$('#app-view').hidden=false;
  stream?.close();if(selected)connectStream(selected.id,selectionVersion,latestMessageSeq());
  if(mode==='dashboard')await adminDashboard.refresh();
  else if(mode==='ops')await adminOps.refresh();
  else if(mode==='admin')await refreshAdminUsers();
  else await refreshList();
  return;
 }
 const rawTarget=pendingRoute||router.current();pendingRoute=null;
 showAuth();user=u;mode='workspace';adminScope=null;selected=null;readOnly=false;pendingSend=null;messages.clear();$('#boot').hidden=true;$('#password').value='';renderAccount();
 if(skipRouteApply){
  $('#auth-view').hidden=true;$('#app-view').hidden=false;
  await refreshList();
  if(keepDraft!=null)$('#chat-input').value=keepDraft;
  render();
  return;
 }
 let target=rawTarget;
 if((fromAuthSubmit&&target.view==='auth')||target.unknown){
  target={view:'workspace',dialog:null};
  router.sync(target,{replace:true});
 }
 await applyRoute(target,{fromPopState:true});
 if(keepDraft!=null&&!$('#chat-input').value)$('#chat-input').value=keepDraft;
}
async function enterAnonymous(){
 const rawTarget=router.current();
 showAuth();user=null;mode='workspace';adminScope=null;selected=null;readOnly=false;pendingSend=null;messages.clear();$('#boot').hidden=true;$('#password').value='';
 renderAccount();
 if(rawTarget.unknown)router.sync({view:'workspace',dialog:null},{replace:true});
 await applyRoute(rawTarget.unknown?{view:'workspace',dialog:null}:rawTarget,{fromPopState:true});
}
async function openHome(){
 const version=++homeVersion;
 try{
  const d=await api('/auth');
  if(version!==homeVersion)return;
  emailConfigured=Boolean(d.emailConfigured);
  emailRegisterRequired=Boolean(d.emailRegisterRequired);
  if(d.guestTurnLimit)guestTurnLimit=d.guestTurnLimit;
  reportVisit();
  if(d.user)await enter(d.user);
  else if(d.hasGuest){const g=await api('/guest',{});if(version===homeVersion)await enter(g.user);}
  else await enterAnonymous();
 }catch(error){
  if(version!==homeVersion)return;
  showAuth();$('#auth-error').hidden=false;$('#auth-error').textContent='无法打开工作台：'+error.message+'。请点击返回主页重试。';
 }
}
async function refreshList(){if(!user||loadingList)return;loadingList=true;const version=++listVersion,owner=user.id,scope=`${mode}:${adminScope}`;try{const data=mode==='admin'&&adminScope?await api(`/admin/users/${adminScope}/assistants`):mode==='admin'?{assistants:[]}:await api('/assistants');if(version!==listVersion||owner!==user?.id||scope!==`${mode}:${adminScope}`)return;if(mode!=='admin'&&data.assistants.some(a=>a.user_id!==owner)){void openHome();return;}assistants=data.assistants;$('#connection-status').textContent='工作台已连接';renderList();if(!selected&&assistants.length)await selectAssistant(assistants[0].id);if(selected){const fresh=assistants.find(a=>a.id===selected.id);if(fresh){selected={...fresh,connection:{...fresh.connection,qr:selected.connection?.qr}};renderChat();}}}catch(error){if(version===listVersion)$('#connection-status').textContent=error.status===401?'登录已过期':'连接中断，正在重试';}finally{if(version===listVersion)loadingList=false;}}
function renderList(){const admin=mode==='admin',dashboard=mode==='dashboard',ops=mode==='ops';$('#main-content').classList.toggle('admin-mode',admin);$('#main-content').classList.toggle('admin-show-list',adminShowList);$('#admin-back').hidden=!admin||adminShowList;$('#admin-users-panel').hidden=!admin;$('#admin-dashboard-panel').hidden=!dashboard;$('#admin-ops-panel').hidden=!ops;$('#chat-panel').hidden=dashboard||ops;$('#workspace-nav').classList.toggle('selected',mode==='workspace');$('#admin-dashboard-nav').classList.toggle('selected',dashboard);$('#admin-ops-nav').classList.toggle('selected',ops);$('#admin-nav').classList.toggle('selected',admin);$('#empty-detail').textContent=admin?'选择一个用户，查看其会话。':'正在打开你的默认助手…';}
function render(){renderList();renderChat();}
const canChat=()=>Boolean(selected?.active&&selected.connection?.phase==='connected'&&selected.connection?.account?.userId);
function renderChat(){
 uploads.render();commandMenu.refresh();
 for(const s of ['#schedules-open','#history-open','#notifications-open','#webhooks-open','#billing-open','#apikey-open','#invite-open','#todos-open','#collections-open'])$(s).hidden=!selected||readOnly||mode!=='workspace';
 renderAdminDetail();renderUsageCard();$('#files-open').hidden=!selected;const empty=!selected;$('#chat-empty').hidden=!empty;$('#chat-content').hidden=empty;
 if(mode==='dashboard'){$('#chat-title').textContent='数据看板';$('#chat-subtitle').textContent='仅管理员可见 · 运营与运行监控';$('#files-open').hidden=true;$('#pair-open').hidden=true;$('#rename-open').hidden=true;$('#chat-controls').hidden=true;$('#guest-limit-gate').hidden=true;$('#billing-limit-gate').hidden=true;$('#quota-limit-gate').hidden=true;updateGuestBanner(null);return;}
 if(mode==='ops'){$('#chat-title').textContent='运营平台';$('#chat-subtitle').textContent='仅管理员可见 · 微信站内信发送与投递追踪';$('#files-open').hidden=true;$('#pair-open').hidden=true;$('#rename-open').hidden=true;$('#chat-controls').hidden=true;$('#guest-limit-gate').hidden=true;$('#billing-limit-gate').hidden=true;$('#quota-limit-gate').hidden=true;updateGuestBanner(null);return;}
 if(!user&&mode==='workspace'){
  for(const s of ['#schedules-open','#history-open','#notifications-open','#webhooks-open','#billing-open','#apikey-open','#todos-open','#collections-open'])$(s).hidden=false;
  $('#files-open').hidden=false;$('#chat-empty').hidden=true;$('#chat-content').hidden=false;
  $('#readonly-banner').hidden=true;$('#guest-limit-gate').hidden=true;$('#billing-limit-gate').hidden=true;$('#quota-limit-gate').hidden=true;$('#chat-controls').hidden=true;$('#rename-open').hidden=true;
  $('#chat-title').textContent='我的助手';$('#chat-subtitle').textContent='未连接微信';
  $('#pair-open').hidden=false;$('#pair-open').disabled=busy;$('#pair-open').textContent='连接微信';$('#pair-open').classList.remove('connected');
  $('#connection-gate').hidden=false;$('#gate-connect').disabled=busy;
  $('#chat-input').disabled=false;$('#send').disabled=!parseCommand($('#chat-input').value)||sending;$('#commands-open').disabled=sending;
  $('#send').textContent=sending?'…':'↑';$('#interrupt').hidden=true;
  $('#chat-input').placeholder='可输入 /help 或 /status，连接微信后开始对话…';
  $('#composer-hint').textContent='输入 / 查看快捷命令 · 开始对话后自动创建游客空间';
  $('#chat-status').textContent='';$('#chat-status').hidden=true;$('#chat-form').hidden=false;
  $('#connection-status').textContent='准备就绪 · 开始对话即创建体验空间';
  updateGuestBanner(null);
  return;
 }
 if(empty){$('#chat-title').textContent=mode==='admin'?'用户与会话':'我的助手';$('#chat-subtitle').textContent='';$('#pair-open').hidden=true;$('#rename-open').hidden=true;$('#chat-controls').hidden=true;$('#guest-limit-gate').hidden=true;$('#billing-limit-gate').hidden=true;$('#quota-limit-gate').hidden=true;updateGuestBanner(null);return;}
 const a=selected,disabled=readOnly||mode!=='workspace',connected=canChat();
 const gt=user?.role==='guest'?a.guestTurns:null,limitReached=Boolean(gt?.exceeded);
 const billingBlocked=Boolean(a.wallet?.blocked);
 const wq=a.weeklyQuota,quotaBlocked=Boolean(wq?.exceeded);
 $('#chat-title').textContent=mode==='admin'?`${adminUsers.find(u=>u.id===adminScope)?.username||'用户'} · ${a.name}`:a.name;$('#chat-subtitle').textContent=phaseNames[a.connection.phase]||a.connection.phase;
 $('#readonly-banner').hidden=!disabled;$('#chat-controls').hidden=disabled;renderModelControls();$('#rename-open').hidden=disabled;$('#pair-open').hidden=disabled;$('#pair-open').disabled=busy;
 $('#pair-open').textContent=connected?'微信已连接':'连接微信';$('#pair-open').classList.toggle('connected',connected);
 $('#connection-gate').hidden=disabled||connected;$('#gate-connect').disabled=busy;
 $('#guest-limit-gate').hidden=disabled||!limitReached;
 $('#billing-limit-gate').hidden=disabled||limitReached||!billingBlocked;
 $('#quota-limit-gate').hidden=disabled||limitReached||billingBlocked||!quotaBlocked;
 if(quotaBlocked&&$('#quota-limit-detail')){const pLabel=wq.period==='daily'?'今日免费额度':wq.tier==='trial_max'?'Max 体验会员额度':'本周额度';const upStr=wq.tier==='free'?`升级标准月卡（¥29/月，每周 $${Number(wq.proWeeklyUsd||20).toFixed(0)}）或购买 ¥15=$15 永久加油包可立即继续；`:wq.tier==='trial_max'?'升级正式月卡 Pro（¥29/月）或 Max（¥60/月）可立即继续并解锁外部 API Key；':'购买 ¥15=$15 永久加油包可立即继续；';$('#quota-limit-detail').textContent=`${pLabel}已用 $${Number(wq.usedUsd||0).toFixed(2)} / $${Number(wq.limitUsd||1).toFixed(2)}，将于 ${wq.resetLabel||wq.weekResetLabel}（北京时间）自动重置；${upStr}仍可发送 /quota 查看明细。`;}
 updateGuestBanner(gt);
 const inputText=pendingSend?.text||$('#chat-input').value,isCmd=Boolean(parseCommand(inputText));
 $('#chat-input').disabled=disabled;$('#send').disabled=disabled||((limitReached||billingBlocked||quotaBlocked)&&!isCmd)||(!connected&&!isCmd)||sending||uploads.busy();$('#commands-open').disabled=disabled||sending||Boolean(pendingSend);
 $('#send').textContent=sending?'…':pendingSend?'重试':'↑';
 $('#interrupt').hidden=disabled||!a.running;
 $('#chat-input').placeholder=limitReached?'游客 30 轮体验已用完，请绑定账号继续对话（仍可输入 /account）…':!connected?'可输入 /help 或 /status，连接微信后聊天…':a.running?'补充新的想法…':'给助手发消息…';
 $('#composer-hint').textContent=limitReached?'绑定正式账号即可解除上限，资料完整保留':!connected?'输入 / 查看快捷命令':a.running?'正在回复 · 可以继续补充':a.connection.waitingForFirstMessage?'受微信限制，新绑定可能要 24 小时后才能在微信收到回复；请先在微信发第一条消息，也可先直接在网页端使用':'Enter 发送 · / 快捷命令';
 const latestDeliveryErr=a.deliveryErrors?.[0];
 $('#chat-status').textContent=!connected?'':a.running?'正在处理你的消息…':latestDeliveryErr?(latestDeliveryErr.state==='unknown'?'部分微信回复未收到微信送达回执（可能被微信侧静默拦截），请在网页查看完整回复。':'部分微信消息发送未成功，可在网页查看完整回复。'):'';
 $('#chat-status').hidden=!$('#chat-status').textContent;$('#chat-form').hidden=disabled;renderPair();
}
function mergeMessages(rows){for(const m of rows)messages.set(m.id,m);scheduleMessages();}
function scheduleMessages(){if(frame)return;frame=requestAnimationFrame(()=>{frame=null;renderMessages();});}
function renderModelControls(){
 const sel=$('#model-select'),effSel=$('#effort-select'),btn=$('#new-session'),picker=$('.model-picker'),effPicker=$('.effort-picker'),controls=$('#chat-controls');
 if(!selected||readOnly||mode!=='workspace'){return;}
 const canSwitch=Boolean(selected.canSwitchModel);
 if(picker)picker.hidden=!canSwitch;
 if(effPicker)effPicker.hidden=!canSwitch||selected.harness==='agy';
 if(controls)controls.classList.toggle('no-model-picker',!canSwitch);
 btn.disabled=resettingSession||sending;
 if(!canSwitch){
  modelOptions=[];
  if(modelLoadedFor?.startsWith(`${selected.id}:`))modelLoadedFor=null;
  sel.disabled=true;
  if(effSel)effSel.disabled=true;
  return;
 }
 const cur=selected.model||'';
 const curPricing=selected.modelPricing||null;
 const list=modelOptions.length?modelOptions:(cur?[{id:cur,name:cur,priceLabel:curPricing?.priceLabel,locked:false}]:[]);
 const items=cur&&!list.some(m=>m.id===cur)?[{id:cur,name:cur,priceLabel:curPricing?.priceLabel,locked:false},...list]:list;
 const fp=items.map(m=>`${m.id}:${m.name}:${m.priceLabel||''}:${m.locked?m.requiredTierLabel:''}`).join('|');
 if(sel.dataset.fp!==fp){
  sel.dataset.fp=fp;
  sel.replaceChildren(...items.map(m=>{
   const o=document.createElement('option');
   o.value=m.id;
   const base=m.name&&m.name!==m.id?`${m.name} (${m.id})`:m.id;
   const lockTag=m.locked?` 🔒${m.requiredTierLabel||'月卡'}`:'';
   const priceTag=m.priceLabel?` · ${m.priceLabel}`:'';
   o.textContent=`${base}${priceTag}${lockTag}`;
   return o;
  }));
 }
 if(cur)sel.value=cur;
 sel.disabled=modelSwitching||!items.length;
 if(effSel){
  const defEffort=selected.defaultEffort||'high';
  const curEffort=selected.effort||defEffort;
  const effortLabels={low:'低',medium:'中',high:'高',xhigh:'极高'};
  for(const opt of effSel.options){
   const base=effortLabels[opt.value]||opt.value;
   opt.textContent=opt.value===defEffort?`${base}（默认）`:base;
  }
  effSel.value=curEffort;
  effSel.disabled=effortSwitching;
 }
}
function fmtUsdShort(v){
 const n=Math.max(0,Number(v)||0);
 if(n===0)return '$0.00';
 if(n<0.01)return `$${n.toFixed(4).replace(/0+$/,'').replace(/\.$/,'')}`;
 return `$${n.toFixed(2)}`;
}
function renderUsageCard(){
 const card=$('#usage-card');
 if(!card)return;
 if(!selected||readOnly||mode!=='workspace'){card.hidden=true;return;}
 const p=selected.modelPricing,q=selected.quota||selected.weeklyQuota,wallet=selected.wallet;
 card.hidden=false;
 card.classList.toggle('is-exceeded',Boolean(q?.exceeded));
 if($('#usage-period-title'))$('#usage-period-title').textContent=q?.tier==='trial_max'?'Max 体验额度（站内）':q?.period==='weekly'?'每周算力额度':'今日免费额度';
 const mb=$('#usage-member-badge');
 if(mb){
  const active=Boolean(wallet?.active);
  mb.hidden=!active;
  if(active)mb.textContent=`${wallet.tier==='trial_max'?'Max体验':wallet.tier==='pro'?'Pro':'Max'} · 剩${wallet.remainingDays}天`;
 }
 if($('#usage-week'))$('#usage-week').textContent=fmtUsdShort(q?.usedUsd||0);
 const limitWrap=$('#usage-limit-wrap');
 if(limitWrap){
  if(q?.enabled&&!q.exempt){
   limitWrap.hidden=false;
   limitWrap.innerHTML=`上限 <strong id="usage-limit">$${Number(q.limitUsd||0).toFixed(2)}</strong>`;
  }else if(q?.exempt){
   limitWrap.hidden=false;
   limitWrap.innerHTML='<strong>不限额</strong>';
  }else{
   limitWrap.hidden=true;
  }
 }
 const priceStr=p?.priceLabel?`${p.tierLabel} ${p.priceLabel}`:'OpenRouter 美元计价';
 const topupStr=q?.topupUsd>0?` · 加油包 $${Number(q.topupUsd).toFixed(2)}`:'';
 const sub=q?.enabled?(q.exempt?priceStr:q.exceeded?`已用完 · ${q.resetLabel} 重置`:`剩 ${fmtUsdShort(q.periodRemainingUsd)}${topupStr}`):priceStr;
 $('#usage-rate').textContent=`${sub} · 点击查看明细`;
}
  const copyKeyText=async(text,label)=>{
   if(!text)return;
   try{await navigator.clipboard.writeText(text);toast(`已复制${label}`);}
   catch{
    const ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.opacity='0';document.body.append(ta);ta.select();
    try{document.execCommand('copy');toast(`已复制${label}`);}catch{toast('复制失败，请手动选中复制');}finally{ta.remove();}
   }
  };
  let apiKeyRevealed={ext_sub:false,balance:false};
  async function loadApiKeyDialog({refresh=false}={}){
   const badge=$('#apikey-tier-badge'),main=$('#apikey-quota-main'),sub=$('#apikey-quota-sub'),errEl=$('#apikey-error'),body=$('#apikey-body');
   if(!body)return;
   errEl.hidden=true;errEl.textContent='';
   if(!body.childNodes.length){main.textContent='加载中…';sub.textContent='';}
   try{
    const data=await api(`/payments/apikey${refresh?'?refresh=1':''}`);
    const s2=data.sub2api,q=data.quota,w=data.wallet;
    badge.textContent=w?.exempt?'白名单不限额':(w?.tierLabel||'免费版');
    if(q?.enabled&&!q.exempt){
     const periodTxt=q.period==='daily'?'今日':'本周期';
     main.textContent=`${periodTxt}已用 $${Number(q.usedUsd||0).toFixed(2)} / $${Number(q.limitUsd||0).toFixed(2)}`;
     sub.textContent=`剩余 $${Number(q.periodRemainingUsd||0).toFixed(2)}${q.topupUsd>0?` · 永久加油包 $${Number(q.topupUsd).toFixed(2)}`:''}${q.resetLabel?` · ${q.resetLabel} 重置`:''}`;
    }else if(q?.exempt){
     main.textContent='白名单不限额';
     sub.textContent=s2?.balanceUsd>0?`永久余额 $${Number(s2.balanceUsd).toFixed(2)}`:'可直接用于第三方工具';
    }else{
     main.textContent=w?.tierLabel||'免费版';
     sub.textContent=s2?.balanceUsd>0?`永久加油包余额 $${Number(s2.balanceUsd).toFixed(2)}`:'';
    }
    if(!s2?.enabled){
     body.replaceChildren(node('p','muted','当前服务暂未启用第三方工具 API Key 通道。'));
     return;
    }
    if(!s2.linked||!s2.reachable){
     const box=node('div','apikey-card');
     box.append(node('p','muted','暂时未能读取你的专属 API Key，请点击刷新重试。'));
     body.replaceChildren(box);
     return;
    }
    const items=[];
    // 1. Base URL card
    const urlCard=node('div','apikey-card');
    const urlRow=node('div','apikey-row');
    const urlInfo=node('div','apikey-info');
    urlInfo.append(node('strong','','接口地址（Base URL · OpenAI 兼容协议）'),node('code','apikey-code',s2.baseUrl));
    const urlBtn=node('button','secondary','复制地址');urlBtn.type='button';urlBtn.onclick=()=>void copyKeyText(s2.baseUrl,'接口地址');
    urlRow.append(urlInfo,urlBtn);
    urlCard.append(urlRow);
    items.push(urlCard);

    const buildKeyCard=({title,desc,key,masked,kind,statusText,statusTone,locked,lockedDesc})=>{
     const card=node('div','apikey-card');
     const head=node('div','apikey-card-head');
     head.append(node('strong','',title));
     if(statusText){
      const st=node('span',`billing-order-status ${statusTone||'is-completed'}`,statusText);
      head.append(st);
     }
     card.append(head);
     if(desc)card.append(node('p','muted',desc));
     if(locked){
      const row=node('div','apikey-row');
      row.append(node('p','muted',lockedDesc||'升级标准月卡 Pro 或旗舰月卡 Max 后自动解锁。'));
      const upBtn=node('button','primary','升级套餐解锁');upBtn.type='button';
      upBtn.onclick=()=>{void navigate({view:'workspace',dialog:'billing'});};
      row.append(upBtn);
      card.append(row);
      return card;
     }
     const row=node('div','apikey-row');
     const codeEl=node('code','apikey-code',apiKeyRevealed[kind]?key:(masked||key));
     const acts=node('div','apikey-row-actions');
     const toggleBtn=node('button','text-button',apiKeyRevealed[kind]?'隐藏':'显示');toggleBtn.type='button';
     toggleBtn.onclick=()=>{apiKeyRevealed[kind]=!apiKeyRevealed[kind];codeEl.textContent=apiKeyRevealed[kind]?key:(masked||key);toggleBtn.textContent=apiKeyRevealed[kind]?'隐藏':'显示';};
     const copyBtn=node('button','primary','复制 Key');copyBtn.type='button';
     copyBtn.onclick=()=>void copyKeyText(key,`${title}（请妥善保管，勿泄露）`);
     const rotBtn=node('button','secondary','重置');rotBtn.type='button';
     rotBtn.onclick=async()=>{
      if(!confirm(`确认重置「${title}」吗？重置后旧 Key 会立即失效，已在第三方工具中配置的旧 Key 需要同步替换。`))return;
      rotBtn.disabled=true;errEl.hidden=true;
      try{
       await api('/payments/apikey/rotate',{kind});
       apiKeyRevealed[kind]=true;
       toast(`已生成新的${title}，旧 Key 已失效`);
       await loadApiKeyDialog({refresh:true});
      }catch(e){errEl.hidden=false;errEl.textContent=e.message||'重置失败';}
      finally{rotBtn.disabled=false;}
     };
     acts.append(toggleBtn,copyBtn,rotBtn);
     row.append(codeEl,acts);
     card.append(row);
     return card;
    };

    // 2. Monthly Subscription API Key
    const guardReset=s2.extGuard?.reason==='upstream_7d_high'?s2.extGuard?.reset7dLabel:(s2.extGuard?.reset5hLabel||s2.extGuard?.reset7dLabel);
    const subStatus=s2.extSubKeyActive
     ?(s2.extSubKeyPausedByGuard?`高峰保护中${guardReset?` · 预计 ${guardReset} 恢复`:''}`:'已启用')
     :'未解锁';
    items.push(buildKeyCard({
     title:'月卡订阅 API Key',
     desc:s2.extSubKeyActive
      ?(s2.extSubKeyPausedByGuard?'当前上游通道处于高峰保护期，外部直连暂缓（微信与网页助手不受影响）。':'Pro / Max 订阅专属，直接消耗你的月卡周期额度，与微信/网页助手共用同一额度池。')
      :'',
     key:s2.extSubKey,
     masked:s2.extSubKeyMasked,
     kind:'ext_sub',
     statusText:subStatus,
     statusTone:s2.extSubKeyActive?(s2.extSubKeyPausedByGuard?'is-pending':'is-completed'):'is-pending',
     locked:!s2.extSubKeyActive||!s2.extSubKey,
     lockedDesc:(w?.tier==='trial_max'||s2.isTrial)
      ?'当前为 Max 体验会员，仅限在 wxbot 站内使用（不含外部 API Key）；升级正式标准月卡 Pro（¥29/月）或旗舰月卡 Max（¥60/月）后自动解锁。'
      :'升级标准月卡 Pro（$20 / 7天）或旗舰月卡 Max（$50 / 7天）后自动解锁，与微信/网页助手共用完整周期额度。',
    }));

    // 3. Permanent Balance API Key
    items.push(buildKeyCard({
     title:'永久加油包 API Key',
     desc:`按你的永久加油包余额（当前 $${Number(s2.balanceUsd||0).toFixed(2)}）实时扣费，不限周期上限；所有正式账号均可用。`,
     key:s2.balKey,
     masked:s2.balKeyMasked,
     kind:'balance',
     statusText:`余额 $${Number(s2.balanceUsd||0).toFixed(2)}`,
     statusTone:s2.balanceUsd>0?'is-completed':'is-pending',
     locked:false,
    }));

    // 4. Quick-start guide for third-party tools
    const guide=node('details','apikey-guide');
    guide.append(node('summary','','第三方工具快速配置说明（Cursor / Cherry Studio / Codex CLI / OpenAI SDK）'));
    const activeKeyForSample=(s2.extSubKeyActive&&s2.extSubKey)?s2.extSubKey:s2.balKey;
    const sampleText=`export OPENAI_BASE_URL="${s2.baseUrl}"\nexport OPENAI_API_KEY="${activeKeyForSample}"\n# 推荐模型：gpt-6-luna / gpt-6.1-terra / gpt-6.2-sol / gpt-6.3-astra`;
    const guideBody=node('div','apikey-guide-body');
    guideBody.append(
     node('p','muted','1. 在 Cursor / Cherry Studio / 沉浸式翻译等工具中选择 OpenAI 兼容接口，分别填入上方「接口地址（Base URL）」与你的 API Key。'),
     node('p','muted','2. 命令行或 OpenAI SDK 可直接配置环境变量（微信端也可随时发送 /apikey 查看或 /apikey rotate 重置）：'),
     node('pre','apikey-snippet',sampleText)
    );
    const copyEnvBtn=node('button','secondary','一键复制环境变量');copyEnvBtn.type='button';
    copyEnvBtn.onclick=()=>void copyKeyText(sampleText,'环境变量配置');
    guideBody.append(copyEnvBtn);
    guide.append(guideBody);
    items.push(guide);

    // 5. Low-key legacy key migration option
    const bindDetails=node('details','billing-sub2api-bind');
    bindDetails.append(node('summary','','已有历史旧 Key 账号？粘贴原 Key 合并余额'));
    const bindForm=document.createElement('form');bindForm.className='input-row';
    const bindInput=document.createElement('input');bindInput.type='password';bindInput.autocomplete='off';bindInput.placeholder='粘贴你原有的有效 sk-... Key';
    const bindBtn=node('button','secondary','校验并合并');bindBtn.type='submit';
    bindForm.onsubmit=async e=>{
     e.preventDefault();
     const rawKey=bindInput.value.trim();if(!rawKey)return;
     bindBtn.disabled=true;errEl.hidden=true;
     try{
      await api('/payments/sub2api/bind-key',{apiKey:rawKey});
      bindInput.value='';toast('已成功合并旧账号与余额');
      await loadApiKeyDialog({refresh:true});
      void refreshList();
     }catch(err){errEl.hidden=false;errEl.textContent=err.message||'绑定失败';}
     finally{bindBtn.disabled=false;}
    };
    bindForm.append(bindInput,bindBtn);bindDetails.append(bindForm);
    items.push(bindDetails);

    body.replaceChildren(...items);
   }catch(e){
    errEl.hidden=false;errEl.textContent=e.message||'读取 API Key 失败';
   }
  }
  async function openApiKeyDialog(){
   const dlg=$('#apikey-dialog');if(!dlg)return;
   apiKeyRevealed={ext_sub:false,balance:false};
   if(!dlg.open)dlg.showModal();
   await loadApiKeyDialog({refresh:false});
  }
  if($('#apikey-refresh'))$('#apikey-refresh').onclick=()=>void loadApiKeyDialog({refresh:true});
  async function openInviteDialog(){
 const dlg=$('#invite-dialog'),codeEl=$('#invite-code'),statsEl=$('#invite-stats'),urlEl=$('#invite-url-preview'),recentEl=$('#invite-recent'),copyBtn=$('#invite-copy-link'),copyShareBtn=$('#invite-copy-share'),descEl=$('#invite-desc'),posterWrap=$('#invite-poster-wrap'),posterImg=$('#invite-poster-img'),posterDl=$('#invite-download-poster');
 if(!dlg)return;
 codeEl.textContent='加载中…';statsEl.textContent='';urlEl.textContent='';recentEl.replaceChildren();
 if(posterWrap)posterWrap.hidden=true;
 if(!dlg.open)dlg.showModal();
 try{
  const data=await api('/referrals/summary');
  if(!data.eligible){codeEl.textContent='请先绑定正式账号';return;}
  const c=data.config||{};
  if(descEl&&c.invitedTrialTotalDays){
   descEl.innerHTML=`<strong>阶段一（拉新激活）</strong>：好友通过专属海报或链接注册、绑定新微信并在微信聊满 ${c.minWechatTurns??3} 轮，好友立享 <strong>${c.invitedTrialTotalDays} 天 Max 体验</strong>（$${c.trialMaxCapUsd??20} 站内封顶，不含 API Key），你得 <strong>+${c.inviterActivationDays??5} 天会员时长</strong>（本月限 ${c.monthlyCap??5} 次）。<br><strong>阶段二（好友首充）</strong>：好友首次开通 Pro / Max 月卡，双方再各得 <strong>$${c.purchaseProUsd??8} / $${c.purchaseMaxUsd??15} 永久加油包</strong>（永不过期，可用外部 API Key）。`;
  }
  codeEl.textContent=data.code;
  const wxTip=data.wechatBound?'':' · 请先绑定微信以领取奖励';
  statsEl.textContent=`已邀请 ${data.totalInvited} 人 · 已激活 ${data.rewardedCount} 人 · 已首充 ${data.purchasedCount||0} 人 · 获赠 ${data.totalRewardDays||0} 天 + $${Number(data.totalRewardUsd||0).toFixed(2)}（本月激活 ${data.monthRewardedCount}/${data.monthlyCap}${wxTip}）`;
  urlEl.textContent=`专属链接：${data.inviteUrl}`;
  if(posterWrap&&posterImg){
   posterImg.src=`/api/referrals/poster?code=${encodeURIComponent(data.code)}`;
   if(posterDl)posterDl.download=`clawbot-invite-${data.code}.png`;
   posterWrap.hidden=false;
  }
  copyBtn.onclick=async()=>{
   if(await copyText(data.inviteUrl))toast('已复制专属邀请链接，快发给好友体验吧');
  };
  if(copyShareBtn){
   copyShareBtn.onclick=async()=>{
    if(await copyText(data.shareText||data.inviteUrl))toast('已复制推荐文案与链接，直接粘贴发给微信好友即可');
   };
  }
  if(!data.recent?.length){
   const empty=document.createElement('p');empty.className='muted';empty.textContent='还没有邀请记录，复制上方推荐文案发给微信好友吧。';recentEl.replaceChildren(empty);
  }else{
   const minTurns=c.minWechatTurns??3;
   recentEl.replaceChildren(...data.recent.map(r=>{
    const row=document.createElement('div');row.className='usage-model-row';
    const left=document.createElement('div');
    const title=document.createElement('strong');title.textContent=r.username;
    const tag=document.createElement('span');tag.className='usage-rate-pill';
    if(r.purchaseStatus==='rewarded')tag.textContent=`已首充 ${r.purchasePlanTier==='max'?'Max':'Pro'}`;
    else if(r.activationStatus==='rewarded')tag.textContent='已激活 · 待首充';
    else if(String(r.activationStatus||'').startsWith('rejected_'))tag.textContent='已跳过';
    else if(r.inviteeWechatBound)tag.textContent=`已连微信（${r.inviteeTurns||0}/${minTurns}轮）`;
    else tag.textContent='待连微信';
    left.append(title,tag);
    const right=document.createElement('span');right.className='usage-model-val';
    const parts=[];
    if(r.rewardDays>0)parts.push(`+${r.rewardDays}天`);
    if(r.rewardUsd>0)parts.push(`+$${Number(r.rewardUsd).toFixed(2)}`);
    right.textContent=parts.length?parts.join(' / '):'进行中';
    row.append(left,right);return row;
   }));
  }
 }catch(error){codeEl.textContent=error.message||'读取邀请信息失败';}
}
async function openUsageDialog(){
 if(!selected)return;
 setSidebar(false);
 const dlg=$('#usage-dialog'),kpis=$('#usage-dialog-kpis'),modelsBox=$('#usage-dialog-models'),modelLine=$('#usage-dialog-model'),note=$('#usage-dialog-note');
 modelLine.textContent='正在读取美元用量明细…';
 kpis.replaceChildren();modelsBox.replaceChildren();note.textContent='';
 if(!dlg.open)dlg.showModal();
 try{
  const data=await api(`/assistants/${selected.id}/usage`);
  const u=data.usage,cp=data.currentPricing,q=data.quota||data.weeklyQuota;
  modelLine.textContent=`当前模型：${data.currentModel||'默认'}${cp?` [${cp.tierLabel} · ${cp.priceLabel}/1M]`:''} · 当前套餐：${q?.exempt?'白名单':(q?.tierLabel||'免费版')}`;
  const makeKpi=(label,usdVal,sub)=>{const box=document.createElement('div');box.className='usage-kpi';const l=document.createElement('span');l.textContent=label;const s=document.createElement('strong');s.textContent=fmtUsdShort(usdVal);const m=document.createElement('small');m.textContent=sub;box.append(l,s,m);return box;};
  const periodSub=q?.enabled?(q.exempt?`${q.turns||0} 轮 · 不限额`:`上限 $${Number(q.limitUsd||0).toFixed(2)} · 剩 ${fmtUsdShort(q.periodRemainingUsd)}`):`${u.today.turns} 轮`;
  const periodTitle=q?.period==='weekly'?(q.sub2apiLinked?`7 天周期（${q.weekRangeLabel||'首次使用起 7 天'}）`:(u.weekEffectiveSinceLabel?`本周（${u.weekEffectiveSinceLabel} 起）`:`本周（${u.weekRangeLabel||'本周'}）`)):`今日免费额度（${u.todayKey}）`;
  kpis.replaceChildren(
   makeKpi(periodTitle,q?.usedUsd??u.today.costUsd,periodSub),
   makeKpi('永久加油包余额',q?.topupUsd||0,q?.topupUsd>0?'永不过期 · 自动顺延抵扣':'¥15 可购 $15 永不过期'),
   makeKpi(`本月（${u.monthKey}）`,u.month.costUsd,`${u.month.turns} 轮`),
   makeKpi('累计用量',u.total.costUsd,`${u.total.turns} 轮`)
  );
  if(!u.monthByModel?.length){
   const empty=document.createElement('p');empty.className='muted';empty.textContent='本月还没有模型消耗记录。';modelsBox.replaceChildren(empty);
  }else{
   modelsBox.replaceChildren(...u.monthByModel.map(item=>{
    const row=document.createElement('div');row.className='usage-model-row';
    const left=document.createElement('div');
    const title=document.createElement('strong');title.textContent=item.model;
    const tag=document.createElement('span');tag.className='usage-rate-pill';tag.textContent=`${item.priceLabel}/1M`;
    left.append(title,tag);
    const right=document.createElement('span');right.className='usage-model-val';right.textContent=`${fmtUsdShort(item.costUsd)} · ${item.turns} 轮`;
    row.append(left,right);return row;
   }));
  }
  const resetNote=q?.period==='weekly'?`首次使用起每 7 天重置`:`每日 00:00（北京时间）重置`;
  const nextResetStr=q?.resetAt?`（下次：${q.resetLabel}）`:(q?.period==='weekly'?'（首次使用后开始计时）':`（下次：${q.resetLabel}）`);
  const upNote=q?.tier==='free'?`升级标准月卡 Pro（¥29/月，每周 $${Number(q.proWeeklyUsd||20).toFixed(0)}）可解锁 Terra / Sol；`:'';
  note.textContent=q?.enabled?(q.exempt?'管理员/白名单免额度限制，按 OpenRouter 官方美元实时单价统计。':`${q.tierLabel}额度 $${Number(q.limitUsd||0).toFixed(2)}，${resetNote}${nextResetStr}；${upNote}发送 /quota 可随时查询。`):'按 OpenRouter 官方美元实时单价统计。';
 }catch(error){
  modelLine.textContent=error.message||'读取美元用量明细失败';
 }
}
$('#usage-card').onclick=()=>{void openUsageDialog();};
async function loadModels(id){
 const loadKey=`${id}:${selected?.harness||''}`;
 if(!id||readOnly||mode!=='workspace'||!selected?.canSwitchModel||modelLoadedFor===loadKey)return;
 modelLoadedFor=loadKey;
 try{
  const data=await api(`/assistants/${id}/models`);
  if(selected?.id!==id||!selected?.canSwitchModel||`${id}:${selected?.harness||''}`!==loadKey)return;
  modelOptions=Array.isArray(data.models)?data.models:[];
  renderModelControls();
 }catch{}
}
$('#model-select').onchange=async()=>{
 if(!selected||!selected.canSwitchModel||readOnly||mode!=='workspace'||modelSwitching)return;
 const id=selected.id,next=$('#model-select').value;
 if(!next||next===selected.model)return;
 modelSwitching=true;renderModelControls();
 try{
  const data=await api(`/assistants/${id}/model`,{model:next});
  if(selected?.id===id){selected=data.assistant;renderChat();}
  toast(`已切换模型：${data.model}`);
 }catch(error){
  toast(error.message);
  if(error.code==='MODEL_TIER_REQUIRED'){void navigate({view:'workspace',dialog:'billing'});}
  renderModelControls();
 }finally{modelSwitching=false;renderModelControls();}
};
$('#effort-select').onchange=async()=>{
 if(!selected||!selected.canSwitchModel||readOnly||mode!=='workspace'||effortSwitching)return;
 const id=selected.id,next=$('#effort-select').value;
 if(!next||next===selected.effort)return;
 effortSwitching=true;renderModelControls();
 try{
  const data=await api(`/assistants/${id}/effort`,{effort:next});
  if(selected?.id===id){selected=data.assistant;renderChat();}
  toast(`已切换思考强度：${data.label||data.effort}`);
 }catch(error){
  toast(error.message);
  renderModelControls();
 }finally{effortSwitching=false;renderModelControls();}
};
$('#new-session').onclick=async()=>{
 if(!selected||readOnly||mode!=='workspace'||resettingSession)return;
 if(selected.running&&!confirm('当前正在回复，确定中断并开启新对话吗？'))return;
 const id=selected.id;resettingSession=true;renderModelControls();
 try{
  const data=await api(`/assistants/${id}/new-session`,{});
  if(selected?.id===id){selected=data.assistant;if(data.message)mergeMessages([data.message]);renderChat();}
  toast('已开启新对话');
 }catch(error){toast(error.message);}
 finally{resettingSession=false;renderModelControls();}
};
function openWorkspaceFileFromChat(relPath){
 if(!selected)return;
 const parts=relPath.split('/');
 const filePath=parts.length>1?parts.slice(0,-1).join('/'):'';
 const target=mode==='admin'&&adminScope
  ?{view:'admin',userId:adminScope,dialog:'files',memory:false,filePath,file:relPath}
  :{view:'workspace',dialog:'files',memory:false,filePath,file:relPath};
 void navigate(target);
}
function findRetryPrompt(list,idx,msg){
 if(msg.job_id){
  const byJob=list.find(item=>item.role==='user'&&item.job_id===msg.job_id&&item.text?.trim());
  if(byJob)return byJob.text.trim();
 }
 for(let j=idx-1;j>=0;j--){
  if(list[j].role==='user'&&list[j].text?.trim())return list[j].text.trim();
 }
 return '';
}
async function retryMessage(text,button){
 if(!selected||readOnly||mode!=='workspace'||sending||pendingSend||!text)return;
 if(!canChat()){$('#chat-input').value=text;$('#chat-input').focus();toast('请先连接微信后再发送');return;}
 const id=selected.id;sending=true;if(button)button.disabled=true;$('#send-error').hidden=true;renderChat();
 try{
  const data=await api(`/assistants/${id}/messages`,{text,requestId:newRequestId()});
  if(selected?.id===id)mergeMessages([data.message,...(data.reply?[data.reply]:[])]);
  toast('已重新发送');
 }catch(error){toast(error.message);}
 finally{if(selected?.id===id){sending=false;renderChat();}}
}
function latestMessageSeq(){let max=0;for(const m of messages.values())if(m.seq>max)max=m.seq;return max;}
function buildMessageNode(m,title,retryPrompt,retryDisabled,showSave){
 const box=node('article',`message ${m.role} ${m.kind}`);
 box.dataset.state=m.state;box.dataset.id=m.id;
 const meta=node('div','message-meta');
 meta.append(node('span','',title),node('time','',date.format(new Date(m.created_at))));
 if(m.text&&m.text.trim()){const copyBtn=node('button','text-button msg-action','复制');copyBtn.type='button';copyBtn.onclick=async()=>{if(await copyText(m.text)){copyBtn.textContent='已复制';setTimeout(()=>{copyBtn.textContent='复制';},1500);}};meta.append(copyBtn);}
 if(retryPrompt){const retryBtn=node('button','text-button msg-action msg-retry','重试');retryBtn.type='button';retryBtn.disabled=retryDisabled;retryBtn.onclick=()=>void retryMessage(retryPrompt,retryBtn);meta.append(retryBtn);}
 if(showSave){const save=node('button','text-button msg-action','收藏');save.type='button';save.onclick=()=>organizer.saveMessage(m.assistant_id,m.seq,save);meta.append(save);}
 box.append(meta);
 if(m.text||!m.attachments?.length){const useMd=(m.role==='assistant'||(m.role==='system'&&m.kind==='command'))&&m.text;const body=node('div',useMd?'message-body markdown':'message-body');if(useMd)body.append(renderMarkdown(m.text,{onWorkspaceFile:openWorkspaceFileFromChat}));else body.textContent=m.text||'…';box.append(body);}
 for(const a of m.attachments||[]){const item=node('div','message-attachment');if(a.id&&!a.error){const url=`/api/assistants/${m.assistant_id}/attachments/${a.id}`;if(a.kind==='image'&&a.mime?.startsWith('image/')){const img=node('img','attachment-preview');img.src=url+'?preview=1';img.alt=a.name;img.title='点击查看原图';img.loading='lazy';img.decoding='async';img.fetchPriority='low';img.style.cursor='zoom-in';img.onclick=()=>window.open(url,'_blank','noopener');item.append(img);}const link=node('a','',`下载 ${a.name}${a.size?' · '+Math.ceil(a.size/1024)+' KB':''}`);link.href=url+'?download=1';link.download=a.name;item.append(link);}else item.append(node('span','',`${a.name}：${a.error||'附件不可用'}`));box.append(item);}
 return box;
}
function renderMessages(){
 const scroll=$('#message-scroll'),follow=scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<100;
 const list=[...messages.values()].sort((a,b)=>a.seq-b.seq);
 const container=$('#messages');
 const existing=new Map();
 for(const el of container.children)if(el.dataset.id)existing.set(el.dataset.id,el);
 const adminName=mode==='admin'?(adminUsers.find(u=>u.id===adminScope)?.username||'用户'):'';
 const retryDisabled=sending||Boolean(pendingSend);
 const desired=list.map((m,idx)=>{
  const title=m.role==='user'?(mode==='admin'?adminName:'你'):m.role==='system'?(m.source==='webhook'?'Webhook 推送':m.kind==='notice'?'系统通知':'系统'):m.kind==='summary'?'最近对话总结':m.kind==='greeting'?'助手问候':m.kind==='progress'?'助手 · 进度':selected?.name||'助手';
  const showRetry=!readOnly&&mode==='workspace'&&(m.state==='error'||m.state==='interrupted');
  const retryPrompt=showRetry?findRetryPrompt(list,idx,m):'';
  const showSave=!readOnly&&mode==='workspace'&&m.state==='complete'&&m.kind!=='command';
  const attKey=m.attachments?.length?JSON.stringify(m.attachments):'';
  const renderKey=`${m.role}\0${m.kind}\0${m.state}\0${title}\0${m.created_at}\0${m.text||''}\0${attKey}\0${retryPrompt}\0${retryDisabled?1:0}\0${showSave?1:0}`;
  const prev=existing.get(m.id);
  if(prev&&prev._renderKey===renderKey)return prev;
  const next=buildMessageNode(m,title,retryPrompt,retryDisabled,showSave);
  next._renderKey=renderKey;
  return next;
 });
 const desiredSet=new Set(desired);
 for(const el of [...container.children])if(!desiredSet.has(el))el.remove();
 for(let i=0;i<desired.length;i++){
  const nodeEl=desired[i],cur=container.children[i];
  if(cur!==nodeEl)container.insertBefore(nodeEl,cur||null);
 }
 $('#conversation-empty').hidden=list.length>0;$('#load-history').hidden=!hasMore;$('#load-history').disabled=historyBusy;if(follow){try{scroll.scrollTo({top:scroll.scrollHeight,behavior:'instant'});}catch{scroll.scrollTop=scroll.scrollHeight;}}
}
async function selectAssistant(id){if(selected?.id===id)return;workspaceTools.reset();organizer.reset();const version=++selectionVersion;selectionAbort?.abort();const ac=selectionAbort=new AbortController();if(selected)drafts.set(selected.id,{text:$('#chat-input').value,pending:pendingSend});stream?.close();stream=null;selected=null;messages.clear();hasMore=false;pendingSend=null;renderMessages();renderChat();try{const [data,history]=await Promise.all([api(`/assistants/${id}`,undefined,{signal:ac.signal}),api(`/assistants/${id}/messages?limit=40`,undefined,{signal:ac.signal})]);if(version!==selectionVersion)return;selected=data.assistant;readOnly=data.readOnly||mode!=='workspace';const draft=drafts.get(id);$('#chat-input').value=draft?.text||'';pendingSend=draft?.pending||null;$('#send-error').hidden=true;hasMore=history.hasMore;mergeMessages(history.messages);render();connectStream(id,version,latestMessageSeq());if(!readOnly&&mode==='workspace')void loadModels(id);}catch(error){if(version===selectionVersion&&error?.name!=='AbortError')toast(error.message);}}
function connectStream(id,version,afterSeq=null){const qs=afterSeq!=null&&Number.isSafeInteger(afterSeq)&&afterSeq>=0?`?after=${afterSeq}`:'';const current=stream=new EventSource(`/api/assistants/${id}/events${qs}`);const valid=()=>stream===current&&version===selectionVersion;current.addEventListener('snapshot',e=>{if(!valid())return;const data=JSON.parse(e.data);selected=data.assistant;readOnly=data.readOnly||mode!=='workspace';if(data.messages?.length)mergeMessages(data.messages);renderChat();$('#connection-status').textContent='实时对话已连接';});current.addEventListener('update',e=>{if(!valid())return;const event=JSON.parse(e.data);if(event.type==='message')mergeMessages([event.data]);if(event.type==='assistant'){const wasAllowed=Boolean(selected?.canSwitchModel),prevHarness=selected?.harness;selected=event.data;assistants=assistants.map(a=>a.id===id?selected:a);render();if((!wasAllowed||prevHarness!==selected?.harness)&&selected?.canSwitchModel&&!readOnly&&mode==='workspace')void loadModels(id);}if(event.type==='webhooks'||event.type==='delivery')webhookManager.onLiveUpdate();if(event.type==='error')toast(event.data.message);if(event.type==='status')$('#chat-status').textContent=event.data.message;});current.onerror=()=>{if(valid())$('#connection-status').textContent='实时连接中断，正在重连';};}
$('#load-history').onclick=async()=>{if(!selected||historyBusy)return;historyBusy=true;const id=selected.id;const oldest=Math.min(...[...messages.values()].map(m=>m.seq));const scroll=$('#message-scroll'),oldHeight=scroll.scrollHeight;try{const data=await api(`/assistants/${id}/messages?before=${oldest}`);if(selected?.id!==id)return;hasMore=data.hasMore;mergeMessages(data.messages);renderMessages();scroll.scrollTop+=scroll.scrollHeight-oldHeight;}catch(error){toast(error.message);}finally{historyBusy=false;}};
$('#chat-form').onsubmit=async e=>{e.preventDefault();if(!user&&mode==='workspace'){const raw=$('#chat-input').value.trim();if(!raw||!parseCommand(raw))return;if(!(await ensureGuestSession()))return;}if(!selected||(!canChat()&&!parseCommand(pendingSend?.text||$('#chat-input').value))||sending||uploads.busy()||readOnly||mode!=='workspace')return;const id=selected.id,text=$('#chat-input').value.trim();if(!text&&!uploads.ids().length&&!pendingSend)return;pendingSend||={text,attachments:uploads.ids(),requestId:newRequestId()};const pending=pendingSend;sending=true;$('#send-error').hidden=true;renderChat();try{const data=await api(`/assistants/${id}/messages`,pending);if(selected?.id===id){mergeMessages([data.message,...(data.reply?[data.reply]:[])]);commandMenu.reset();uploads.clear(id,pending.attachments||[]);if($('#chat-input').value.trim()===pending.text)$('#chat-input').value='';pendingSend=null;if(user?.role==='guest')void refreshList();}else{uploads.clear(id,pending.attachments||[]);drafts.delete(id);}}catch(error){if(selected?.id===id){$('#send-error').hidden=false;$('#send-error').textContent=error.message;if(error.code==='GUEST_TURN_LIMIT'||error.code==='INSUFFICIENT_CREDITS'||error.code==='MEMBERSHIP_REQUIRED'||error.code==='WEEKLY_QUOTA_EXCEEDED')void refreshList();}if(selected?.id===id&&error.status&&error.status<500)pendingSend=null;}finally{if(selected?.id===id){sending=false;renderChat();}}};
$('#chat-input').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();$('#chat-form').requestSubmit();}};
$('#interrupt').onclick=async()=>{try{await api(`/assistants/${selected.id}/interrupt`,{});}catch(error){toast(error.message);}};
$('#rename-open').onclick=()=>{setSidebar(false);$('#assistant-name').value=selected.name;$('#name-error').hidden=true;$('#name-dialog').showModal();};
$('#name-form').onsubmit=async e=>{e.preventDefault();const button=$('#name-form button[type=submit]');if(button.disabled)return;button.disabled=true;try{const data=await api(`/assistants/${selected.id}/rename`,{name:$('#assistant-name').value.trim()});$('#name-dialog').close();selected=data.assistant;await refreshList();render();}catch(error){$('#name-error').hidden=false;$('#name-error').textContent=error.message;}finally{button.disabled=false;}};
function renderPair(){
 if(!$('#pair-dialog').open||selected?.id!==pairId)return;
 const c=selected.connection,connected=c.phase==='connected'&&Boolean(c.account?.userId);
 if(connected&&(selected.lastWechatMessageSeq||0)>pairMessageSeq){autoCloseDialogs.add($('#pair-dialog'));$('#pair-dialog').close();return;}
 $('#pair-title').textContent=connected?'微信连接成功':`连接「${selected.name}」`;
 $('#pair-detail').textContent=connected?'现在可以直接在微信中输入消息，与助手对话（受微信限制，新绑定可能要 24 小时后才能收到微信回复，可先在网页端使用）。':c.detail;
 $('#pair-success').hidden=!connected;$('#pair-qr-panel').hidden=connected;
 $('#qr').hidden=!c.qr;if(c.qr&&$('#qr').src!==c.qr)$('#qr').src=c.qr;
 $('#qr-placeholder').hidden=Boolean(c.qr);$('#qr-placeholder').textContent=c.account?'正在连接微信…':'▦ 连接微信';
 $('#qr-refresh').hidden=Boolean(c.account)&&['connected','connecting','reconnecting'].includes(c.phase);
 $('#qr-refresh').disabled=busy||c.phase==='loading';$('#qr-refresh').textContent=c.qr?'刷新二维码':'生成二维码';
 $('#verify-form').hidden=c.phase!=='verifying';$('#disconnect').hidden=!c.account;$('#verify-form button').disabled=busy;
}
async function openPairDialog(){
 if(!selected||readOnly||mode!=='workspace'||busy)return false;
 const id=selected.id;busy=true;renderChat();
 try{
  const data=await api(`/assistants/${id}`);if(selected?.id!==id)return false;
  selected=data.assistant;pairId=id;pairMessageSeq=selected.lastWechatMessageSeq||0;
  $('#pair-error').hidden=true;$('#pair-code').value='';if(!$('#pair-dialog').open)$('#pair-dialog').showModal();renderPair();
  return true;
 }catch(error){toast(error.message);return false;}finally{busy=false;renderChat();}
}
$('#pair-open').onclick=()=>{if(readOnly||mode!=='workspace'||busy)return;void withGuestAction(()=>{if(selected)return navigate({view:'workspace',dialog:'pair'});});};
async function channelAction(action,body={}){const id=pairId;if(action==='login')pairMessageSeq=selected.lastWechatMessageSeq||0;busy=true;renderPair();try{const data=await api(`/assistants/${id}/channel/${action}`,body);if(selected?.id===id){selected=data.assistant;renderChat();}await refreshList();}catch(error){$('#pair-error').hidden=false;$('#pair-error').textContent=error.message;}finally{busy=false;renderChat();}}
$('#qr-refresh').onclick=()=>channelAction('login');$('#verify-form').onsubmit=e=>{e.preventDefault();channelAction('verify',{code:$('#pair-code').value.trim()});};$('#disconnect').onclick=()=>{if(confirm('断开微信后将无法继续使用助手，当前回复也会停止。历史记录保留，重新连接后可继续。'))channelAction('disconnect');};
$('#workspace-nav').onclick=()=>{setSidebar(false);void navigate({view:'workspace',dialog:null});};
$('.brand').onclick=e=>{if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||e.button!==0)return;e.preventDefault();setSidebar(false);void navigate({view:'workspace',dialog:null});};
function adminTime(value){return value?fullDate.format(new Date(value)):'尚未使用';}
function wechatBadge(u){const phase=u.wechat.phase,b=node('span','wechat-badge '+(u.wechat.connected?'online':['expired','error'].includes(phase)?'failed':['loading','waiting','scanned','verifying','connecting','reconnecting'].includes(phase)?'pending':'offline'),phaseNames[phase]||'未连接微信');return b;}
function activityBadge(u){return node('span','activity-badge '+(u.active24h?'active':'inactive'),u.active24h?'24h活跃':'非活跃');}
function memberBadge(u,{detailed=false}={}){
 if(!u?.wallet?.active)return null;
 const days=Number(u.wallet.remainingDays||0);
 const b=node('span','member-badge',detailed&&days>0?`月卡 · 剩 ${days} 天`:'月卡');
 b.title=u.wallet.planExpiresLabel?`月卡有效，剩余 ${days} 天（到期：${u.wallet.planExpiresLabel}）`:`月卡有效，剩余 ${days} 天`;
 return b;
}
function formatUserWeeklyQuota(q){
 const used=fmtUsdShort(q?.usedUsd||0);
 const prefix=q?.period==='daily'?'日':'周';
 const topup=q?.topupUsd>0?` + 包$${Number(q.topupUsd).toFixed(2)}`:'';
 if(q?.exempt)return `${prefix}已用 ${used}（不限额）`;
 if(q?.enabled){
  const limit=`$${Number(q.limitUsd||0).toFixed(2)}`;
  const rem=fmtUsdShort(q.periodRemainingUsd||0);
  return q.exceeded?`${prefix} ${used}/${limit}（已用完）`:`${prefix} ${used}/${limit}（剩 ${rem}${topup}）`;
 }
 return `已用 ${used}`;
}
function renderAdminDetail(){
 const u=adminUsers.find(u=>u.id===adminScope),el=$('#admin-user-detail');el.hidden=mode!=='admin'||!u||!selected;
 if(!el.hidden){
  const wq=u.weeklyQuota;
  const mb=memberBadge(u,{detailed:true});
  const harnessWrap=node('label','admin-harness-picker');
  const harnessLabel=node('span','','执行器：');
  const harnessSel=document.createElement('select');
  harnessSel.className='admin-harness-select';
  const defH=u.defaultHarness||'codex';
  for(const [val,label] of [['default',`默认 (${defH})`],['codex','codex'],['agy','agy']]){
   const o=document.createElement('option');o.value=val;o.textContent=label;harnessSel.append(o);
  }
  harnessSel.value=u.harnessOverride||'default';
  harnessSel.onchange=async()=>{
   const next=harnessSel.value;
   harnessSel.disabled=true;
   try{
    const res=await api(`/admin/users/${u.id}/harness`,next==='default'?{reset:true}:{harness:next});
    toast(`已将 ${u.username} 的执行器切换为 ${res.harness}${res.override?'':'（跟随默认）'}`);
    await refreshAdminUsers();
    if(selected&&res.assistants?.length){
     const fresh=res.assistants.find(a=>a.id===selected.id);
     if(fresh){selected={...fresh,connection:{...fresh.connection,qr:selected.connection?.qr}};renderChat();}
    }
   }catch(error){
    toast(error.message);
    harnessSel.value=u.harnessOverride||'default';
   }finally{
    harnessSel.disabled=false;
   }
  };
  harnessWrap.append(harnessLabel,harnessSel);
  const usageBtn=node('button','secondary admin-send-notice','用量明细');usageBtn.type='button';
  usageBtn.onclick=()=>void openUsageDialog();
  const sendBtn=node('button','secondary admin-send-notice',u.active24h?'发站内信':'仅活跃可发');sendBtn.type='button';
  sendBtn.disabled=!u.active24h;
  sendBtn.title=u.active24h?'在运营平台向该活跃用户发送微信站内信':'该用户近 24 小时未发过消息，运营平台不可发送';
  sendBtn.onclick=()=>void navigate({view:'ops',userId:u.id});
  const quotaSpan=node('span','admin-detail-credits'+(wq?.exceeded?' is-exceeded':''),`额度：${formatUserWeeklyQuota(wq)}`);
  el.replaceChildren(
   activityBadge(u),
   ...(mb?[mb]:[]),
   wechatBadge(u),
   harnessWrap,
   quotaSpan,
   node('span','',`创建时间：${adminTime(u.created_at)}`),
   node('span','',`最近使用：${adminTime(u.lastUsedAt)}`),
   node('span','',`${u.messageCount} 条消息`),
   usageBtn,
   sendBtn
  );
 }
}
function renderAdminUsers(){
 const query=$('#admin-search').value.trim().toLocaleLowerCase(),filter=$('#admin-filter').value,sort=$('#admin-sort').value;
 const list=adminUsers.filter(u=>{
  if(!u.username.toLocaleLowerCase().includes(query))return false;
  if(filter==='member')return Boolean(u.wallet?.active);
  if(filter==='active')return Boolean(u.active24h);
  if(filter==='inactive')return !u.active24h;
  if(filter==='connected')return Boolean(u.wechat.connected);
  if(filter==='disconnected'||filter==='offline')return !u.wechat.connected;
  return true;
 });
 list.sort((a,b)=>sort==='credits'?((b.weeklyQuota?.used||0)-(a.weeklyQuota?.used||0)||(b.credits?.total||0)-(a.credits?.total||0)||((b.lastUsedAt||'').localeCompare(a.lastUsedAt||''))):sort==='name'?a.username.localeCompare(b.username,'zh-CN'):sort==='created'?b.created_at.localeCompare(a.created_at):((b.lastUsedAt||'').localeCompare(a.lastUsedAt||'')||b.created_at.localeCompare(a.created_at)));
 $('#admin-total').textContent=adminUsers.length;$('#admin-active').textContent=adminUsers.filter(u=>u.active24h).length;$('#admin-connected').textContent=adminUsers.filter(u=>u.wechat.connected).length;
 $('#admin-results').textContent=`显示 ${list.length} / ${adminUsers.length} 位用户`;$('#admin-empty').hidden=list.length>0;
 const fingerprint=JSON.stringify([list,adminScope]);
 if(fingerprint!==adminFingerprint){
  const focused=document.activeElement?.closest('.admin-user')?.dataset.id,scroll=$('#admin-users').scrollTop;adminFingerprint=fingerprint;
  $('#admin-users').replaceChildren(...list.map(u=>{
   const b=node('button','admin-user');b.type='button';b.dataset.id=u.id;b.classList.toggle('selected',u.id===adminScope);b.setAttribute('aria-pressed',String(u.id===adminScope));
   const head=node('span','admin-user-heading');head.append(node('strong','',u.username),activityBadge(u));
   const mb=memberBadge(u);if(mb)head.append(mb);
   if(u.harnessOverride)head.append(node('small',`dash-pill harness-${u.harness}`,u.harness));
   if(['admin','guest'].includes(u.role))head.append(node('small','admin-role',u.role==='guest'?'游客':'管理员'));
   const wq=u.quota||u.weeklyQuota;
   const creditLine=node('span','admin-user-credits'+(wq?.exceeded?' is-exceeded':Number(wq?.usedUsd||0)>0?' has-credits':''),`额度：${formatUserWeeklyQuota(wq)}`);
   b.append(head,wechatBadge(u),creditLine,node('span','admin-user-time',`创建：${adminTime(u.created_at)}`),node('span','admin-user-time',`最近使用：${adminTime(u.lastUsedAt)}`),node('span','admin-user-footer',`${u.messageCount} 条消息${u.running?' · 正在回复':''}`));b.onclick=()=>void navigate({view:'admin',userId:u.id,dialog:null});return b;
  }));
  $('#admin-users').scrollTop=scroll;if(focused)[...$('#admin-users').children].find(el=>el.dataset.id===focused)?.focus({preventScroll:true});
 }
 renderAdminDetail();
}
async function refreshAdminUsers(){
 if(!user||mode!=='admin'||adminLoading)return;adminLoading=true;const owner=user.id;$('#admin-refresh').disabled=true;
 try{const data=await api('/admin/users');if(user?.id!==owner||mode!=='admin')return;adminUsers=data.users;renderAdminUsers();$('#admin-users-panel').classList.remove('stale');$('#admin-user-detail').classList.remove('stale');$('#admin-refresh-status').textContent='每 15 秒更新 · 最近使用按用户发送消息计算';}
 catch(error){if(user?.id===owner&&mode==='admin'){$('#admin-users-panel').classList.add('stale');$('#admin-user-detail').classList.add('stale');$('#admin-refresh-status').textContent='更新失败，当前显示上次数据；请刷新重试。';}}
 finally{adminLoading=false;$('#admin-refresh').disabled=false;}
}
async function selectAdminUser(u){
 adminScope=u.id;adminShowList=false;renderAdminUsers();renderList();
 if(u.assistantId)await selectAssistant(u.assistantId);
 else{selectionVersion++;stream?.close();stream=null;selected=null;messages.clear();renderChat();$('#empty-detail').textContent='该用户还没有助手会话。';}
}
function currentAdminListRoute(){
 return {view:'admin',userId:null,dialog:null,q:$('#admin-search').value.trim(),filter:$('#admin-filter').value,sort:$('#admin-sort').value};
}
function syncAdminListQuery(){
 renderAdminUsers();
 if(mode==='admin'&&!adminScope)router.sync(currentAdminListRoute(),{replace:true});
}
function renderEmailCooldown(){
 const btn=$('#email-send-code');
 if(!btn)return;
 const left=Math.max(0,Math.ceil((emailCooldownUntil-Date.now())/1000));
 if(left>0){btn.disabled=true;btn.textContent=`${left}s 后重发`;}
 else{clearInterval(emailCooldownTimer);emailCooldownTimer=null;btn.disabled=!emailConfigured;btn.textContent='发送验证码';}
}
function renderAccountSettings(){
 const bound=Boolean(user?.email);
 $('#account-email-badge').textContent=bound?'已绑定':'未绑定';
 $('#account-email-badge').classList.toggle('bound',bound);
 $('#account-email-current').textContent=bound?`当前绑定邮箱：${user.email}（重新验证新邮箱可直接换绑）`:(emailConfigured?'绑定邮箱后可用于账号标识与后续通知找回。':'平台邮件服务暂未配置，暂时无法发送验证码。');
 $('#email-unbind').hidden=!bound;
 $('#email-verify-submit').disabled=!emailConfigured;
 renderEmailCooldown();
}
function openPasswordDialog(){
 $('#old-password').value='';$('#new-password').value='';$('#password-error').hidden=true;
 $('#account-email-input').value=user?.email||'';$('#account-email-code').value='';
 $('#email-status').hidden=true;$('#email-error').hidden=true;
 renderAccountSettings();
 if(!$('#password-dialog').open)$('#password-dialog').showModal();
}
$('#email-send-code').onclick=async()=>{
 const email=$('#account-email-input').value.trim();
 $('#email-error').hidden=true;$('#email-status').hidden=true;
 if(!email){$('#email-error').hidden=false;$('#email-error').textContent='请先输入邮箱地址';return;}
 const btn=$('#email-send-code');btn.disabled=true;btn.textContent='发送中…';
 try{
  const data=await api('/account/email/send-code',{email});
  emailCooldownUntil=Date.now()+(data.cooldownSeconds||60)*1000;
  clearInterval(emailCooldownTimer);
  emailCooldownTimer=setInterval(renderEmailCooldown,1000);
  renderEmailCooldown();
  $('#email-status').hidden=false;$('#email-status').textContent=`验证码已发送至 ${data.email}，10 分钟内有效`;
  $('#account-email-code').focus();
 }catch(error){
  $('#email-error').hidden=false;$('#email-error').textContent=error.message;
  renderEmailCooldown();
 }
};
$('#email-bind-form').onsubmit=async e=>{
 e.preventDefault();
 const email=$('#account-email-input').value.trim(),code=$('#account-email-code').value.trim();
 $('#email-error').hidden=true;$('#email-status').hidden=true;
 const btn=$('#email-verify-submit');btn.disabled=true;
 try{
  const data=await api('/account/email/verify',{email,code});
  user=data.user;renderAccount();renderAccountSettings();
  $('#account-email-code').value='';
  $('#email-status').hidden=false;$('#email-status').textContent=`邮箱 ${user.email} 绑定成功`;
  toast('邮箱绑定成功');
 }catch(error){
  $('#email-error').hidden=false;$('#email-error').textContent=error.message;
 }finally{btn.disabled=!emailConfigured;}
};
$('#email-unbind').onclick=async()=>{
 if(!user?.email||!confirm(`确定解除当前邮箱（${user.email}）的绑定吗？`))return;
 $('#email-error').hidden=true;$('#email-status').hidden=true;
 try{
  const data=await api('/account/email/unbind',{});
  user=data.user;renderAccount();renderAccountSettings();
  $('#account-email-input').value='';
  toast('已解除邮箱绑定');
 }catch(error){$('#email-error').hidden=false;$('#email-error').textContent=error.message;}
};
$('#admin-dashboard-nav').onclick=()=>{if(user?.role!=='admin')return;setSidebar(false);void navigate({view:'dashboard',...adminDashboard.getState()});};
$('#admin-ops-nav').onclick=()=>{if(user?.role!=='admin')return;setSidebar(false);void navigate({view:'ops',userId:''});};
$('#admin-nav').onclick=()=>{if(user?.role!=='admin')return;setSidebar(false);void navigate(currentAdminListRoute());};
$('#admin-back').onclick=()=>{if(user?.role!=='admin')return;void navigate(currentAdminListRoute());};
$('#admin-refresh').onclick=refreshAdminUsers;
$('#admin-search').oninput=syncAdminListQuery;$('#admin-filter').onchange=syncAdminListQuery;$('#admin-sort').onchange=syncAdminListQuery;
$('#logout').onclick=async()=>{try{await api('/logout',{});pendingRoute=null;router.sync({view:'workspace',dialog:null},{replace:true});showAuth();$('#auth-view').hidden=true;$('#boot').hidden=false;await openHome();announceAccount();}catch(error){toast(error.message);}};
$('#password-open').onclick=()=>{if(!user||user.role==='guest')return;setSidebar(false);void navigate({view:'workspace',dialog:'password'});};
$('#password-form').onsubmit=async e=>{e.preventDefault();const b=$('#password-form button[type=submit]');b.disabled=true;try{await api('/password',{oldPassword:$('#old-password').value,newPassword:$('#new-password').value});autoCloseDialogs.add($('#password-dialog'));$('#password-dialog').close();toast('密码已更新，其他登录会话已失效');}catch(error){$('#password-error').hidden=false;$('#password-error').textContent=error.message;}finally{b.disabled=false;}};
$('#gate-connect').onclick=()=>$('#pair-open').click();
const mobile=matchMedia('(max-width: 800px)');let drawerOpen=false;
function setSidebar(open){
 drawerOpen=open&&mobile.matches;$('#sidebar').classList.toggle('open',drawerOpen);$('#sidebar-backdrop').hidden=!drawerOpen;
 $('#menu-open').setAttribute('aria-expanded',String(drawerOpen));$('#main-content').inert=drawerOpen;
 $('#sidebar').inert=mobile.matches&&!drawerOpen;
 if(drawerOpen){$('#sidebar').setAttribute('role','dialog');$('#sidebar').setAttribute('aria-modal','true');$('#sidebar-close').focus();}
 else{$('#sidebar').removeAttribute('role');$('#sidebar').removeAttribute('aria-modal');if(mobile.matches&&!$('#app-view').hidden)$('#menu-open').focus();}
}
$('#menu-open').onclick=()=>setSidebar(true);$('#sidebar-close').onclick=()=>setSidebar(false);$('#sidebar-backdrop').onclick=()=>setSidebar(false);
document.addEventListener('keydown',e=>{
 if(!drawerOpen)return;if(e.key==='Escape'){e.preventDefault();setSidebar(false);}
 if(e.key==='Tab'){const els=[...$('#sidebar').querySelectorAll('a,button')].filter(el=>!el.hidden&&el.getClientRects().length&&!el.disabled),first=els[0],last=els.at(-1);if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}}
});
mobile.addEventListener('change',()=>setSidebar(false));setSidebar(false);
function resizeViewport(){document.documentElement.style.setProperty('--app-height',`${window.visualViewport?.height||innerHeight}px`);document.documentElement.style.setProperty('--app-top',`${window.visualViewport?.offsetTop||0}px`);}
window.visualViewport?.addEventListener('resize',resizeViewport);window.visualViewport?.addEventListener('scroll',resizeViewport);window.addEventListener('resize',resizeViewport);resizeViewport();
for(const b of document.querySelectorAll('[data-close]'))b.onclick=()=>document.getElementById(b.dataset.close).close();
let pollTick=0;
setInterval(()=>{
 if(!user||document.hidden||mode==='ops')return;
 pollTick++;
 if(mode==='dashboard'){if(pollTick%6===0)void adminDashboard.refresh();return;}
 if(mode==='admin'){
  const interval=adminScope&&!adminShowList?6:3;
  if(pollTick%interval===0)void refreshAdminUsers();
  return;
 }
 const sseHealthy=Boolean(selected&&stream&&stream.readyState===EventSource.OPEN);
 if(!sseHealthy||pollTick%12===0)void refreshList();
},5000);
window.addEventListener('pagehide',()=>stream?.close());
window.addEventListener('pageshow',e=>{if(e.persisted&&selected)connectStream(selected.id,selectionVersion,latestMessageSeq());});
async function applyRoute(route,{fromPopState=false}={}){
 const rv=++routeVersion;
 if(!user){
  if(route.view==='auth'){openAccount(route.tab==='register',{keepBindToken:Boolean(route.bindToken)});router.setTitle(routeTitle(route));if(route.bindToken)await loadBindToken(route.bindToken,rv);return;}
  if(route.view==='dashboard'||route.view==='ops'||route.view==='admin'){
   pendingRoute=route;openAccount(false);router.sync({view:'auth',tab:'login'},{replace:true,title:routeTitle({view:'auth',tab:'login'})});return;
  }
  if(route.view==='workspace'&&!route.dialog){
   $('#auth-view').hidden=true;$('#app-view').hidden=false;closeAllDialogs();mode='workspace';render();router.setTitle(routeTitle(route));return;
  }
  if(route.view==='workspace'&&route.dialog){
   if(route.dialog==='billing'&&route.billingToken){
    $('#auth-view').hidden=true;$('#app-view').hidden=false;closeAllDialogs('billing-dialog');mode='workspace';render();
    void billingManager.open({token:route.billingToken});
    router.setTitle(routeTitle(route));return;
   }
   if(route.dialog==='password'||route.dialog==='account'||route.dialog==='billing'||route.dialog==='apikey'){
    pendingRoute=route;openAccount(false);router.sync({view:'auth',tab:'login'},{replace:true,title:routeTitle({view:'auth',tab:'login'})});return;
   }
   const ok=await ensureGuestSession();
   if(!ok||rv!==routeVersion)return;
  }
 }
 if(route.view==='auth'){
  if(user.role!=='guest'&&!route.bindToken){
   const fallback={view:'workspace',dialog:null};
   router.sync(fallback,{replace:true});
   await applyRoute(fallback,{fromPopState:true});
   return;
  }
  openAccount(route.tab==='register',{keepBindToken:Boolean(route.bindToken)});
  router.setTitle(routeTitle(route));
  if(route.bindToken)await loadBindToken(route.bindToken,rv);
  return;
 }
 $('#auth-view').hidden=true;$('#app-view').hidden=false;$('#password').value='';setSidebar(false);

 if(route.view==='dashboard'){
  if(user.role!=='admin'){
   toast('需要管理员权限');
   const fallback={view:'workspace',dialog:null};
   router.sync(fallback,{replace:true});
   await applyRoute(fallback,{fromPopState:true});
   return;
  }
  closeAllDialogs();
  await adminDashboard.setState({metric:route.metric,tokenWindow:route.tokenWindow});
  if(rv!==routeVersion)return;
  const entering=mode!=='dashboard';
  if(entering){selectionVersion++;stream?.close();stream=null;selected=null;messages.clear();mode='dashboard';adminScope=null;assistants=[];render();}
  router.setTitle(routeTitle(route));
  if(entering||!adminDashboard.hasData())await adminDashboard.refresh();
  return;
 }

 if(route.view==='ops'){
  if(user.role!=='admin'){
   toast('需要管理员权限');
   const fallback={view:'workspace',dialog:null};
   router.sync(fallback,{replace:true});
   await applyRoute(fallback,{fromPopState:true});
   return;
  }
  closeAllDialogs();
  if(route.userId){await adminOps.preselectUser(route.userId);if(rv!==routeVersion)return;}
  const entering=mode!=='ops';
  if(entering){selectionVersion++;stream?.close();stream=null;selected=null;messages.clear();mode='ops';adminScope=null;assistants=[];render();}
  router.setTitle(routeTitle(route));
  await adminOps.refresh();
  return;
 }

 if(route.view==='admin'){
  if(user.role!=='admin'){
   toast('需要管理员权限');
   const fallback={view:'workspace',dialog:null};
   router.sync(fallback,{replace:true});
   await applyRoute(fallback,{fromPopState:true});
   return;
  }
  if(!route.userId){
   closeAllDialogs();
   if($('#admin-search').value!==(route.q||''))$('#admin-search').value=route.q||'';
   if($('#admin-filter').value!==(route.filter||'all'))$('#admin-filter').value=route.filter||'all';
   if($('#admin-sort').value!==(route.sort||'recent'))$('#admin-sort').value=route.sort||'recent';
   selectionVersion++;stream?.close();stream=null;selected=null;messages.clear();
   mode='admin';adminScope=null;adminShowList=true;assistants=[];
   render();renderAdminUsers();router.setTitle(routeTitle(route));
   await refreshAdminUsers();
   return;
  }
  if(route.dialog!=='files')closeAllDialogs();
  if(mode!=='admin'){selectionVersion++;stream?.close();stream=null;selected=null;messages.clear();mode='admin';assistants=[];render();}
  if(!adminUsers.some(item=>item.id===route.userId)){await refreshAdminUsers();if(rv!==routeVersion)return;}
  const matched=adminUsers.find(item=>item.id===route.userId);
  if(!matched){
   toast('未找到该用户');
   const fallback=currentAdminListRoute();
   router.sync(fallback,{replace:true});
   await applyRoute(fallback,{fromPopState:true});
   return;
  }
  if(adminScope!==matched.id||adminShowList||(!selected&&matched.assistantId)){
   await selectAdminUser(matched);
   if(rv!==routeVersion)return;
  }
  if(route.dialog==='files'){
   closeAllDialogs('files-dialog');
   if(selected){
    if(fileBrowser.isOpenFor(selected.id))fileBrowser.syncState({memory:route.memory,filePath:route.filePath,file:route.file});
    else fileBrowser.open(selected.id,true,{memory:route.memory,path:route.filePath,file:route.file});
   }else{
    router.sync({view:'admin',userId:matched.id,dialog:null},{replace:true});
   }
  }
  router.setTitle(routeTitle(route,{username:matched.username}));
  return;
 }

 // Workspace view
 const switchingToWorkspace=mode!=='workspace';
 if(switchingToWorkspace||!selected){
  if(switchingToWorkspace){closeAllDialogs();selectionVersion++;stream?.close();stream=null;selected=null;messages.clear();mode='workspace';adminScope=null;}
  await refreshList();
  if(rv!==routeVersion)return;
  render();
 }

 const dlg=route.dialog||null;
 const keepMap={schedules:'schedules-dialog',todos:'organizer-dialog',collections:'organizer-dialog',files:'files-dialog',history:'history-dialog',notifications:'notifications-dialog',webhooks:'webhooks-dialog',billing:'billing-dialog',apikey:'apikey-dialog',pair:'pair-dialog',password:'password-dialog',account:'password-dialog'};
 closeAllDialogs(dlg?keepMap[dlg]:null);
 if(!dlg){router.setTitle(routeTitle(route,{assistantName:selected?.name}));return;}
 if(dlg==='billing'){
  void billingManager.open({token:route.billingToken||null});
  router.setTitle(routeTitle(route));return;
 }
 if(dlg==='apikey'){
  if(user.role==='guest'){toast('绑定正式账号后即可获取第三方工具直连 API Key');router.sync({view:'workspace',dialog:null},{replace:true});router.setTitle(routeTitle({view:'workspace',dialog:null},{assistantName:selected?.name}));return;}
  void openApiKeyDialog();
  router.setTitle(routeTitle(route));return;
 }
 if(dlg==='password'||dlg==='account'){
  if(user.role==='guest'){router.sync({view:'workspace',dialog:null},{replace:true});router.setTitle(routeTitle({view:'workspace',dialog:null},{assistantName:selected?.name}));return;}
  openPasswordDialog();router.setTitle(routeTitle(route));return;
 }
 if(!selected||readOnly){
  router.sync({view:'workspace',dialog:null},{replace:true});
  router.setTitle(routeTitle({view:'workspace',dialog:null},{assistantName:selected?.name}));
  return;
 }
 if(dlg==='schedules'){if(!$('#schedules-dialog').open)scheduleManager.open(selected.id);}
 else if(dlg==='todos'){if(!$('#organizer-dialog').open||organizer.currentKind()!=='todo')void organizer.open(selected.id,'todo');}
 else if(dlg==='collections'){if(!$('#organizer-dialog').open||organizer.currentKind()!=='collection')void organizer.open(selected.id,'collection');}
 else if(dlg==='files'){
  if(fileBrowser.isOpenFor(selected.id))fileBrowser.syncState({memory:route.memory,filePath:route.filePath,file:route.file});
  else fileBrowser.open(selected.id,false,{memory:route.memory,path:route.filePath,file:route.file});
 }
 else if(dlg==='history'){
  if(!$('#history-dialog').open)workspaceTools.openSearch(selected.id,route.q||'');
  else if((route.q||'')!==workspaceTools.currentQuery())workspaceTools.syncSearch(route.q||'');
 }
 else if(dlg==='notifications'){if(!$('#notifications-dialog').open)void workspaceTools.openNotifications(selected.id);}
 else if(dlg==='webhooks'){if(!$('#webhooks-dialog').open)void webhookManager.open(selected.id);}
 else if(dlg==='pair'){
  if(!$('#pair-dialog').open){
   const ok=await openPairDialog();
   if(!ok&&rv===routeVersion){router.sync({view:'workspace',dialog:null},{replace:true});router.setTitle(routeTitle({view:'workspace',dialog:null},{assistantName:selected?.name}));return;}
  }
 }
 router.setTitle(routeTitle(route,{assistantName:selected?.name}));
}

const router=createRouter({onNavigate:(route,meta)=>applyRoute(route,meta)});
async function navigate(route,{replace=false}={}){
 router.sync(route,{replace});
 await applyRoute(route,{fromPopState:false});
}

for(const [elId,expected] of [['files-dialog','files'],['schedules-dialog','schedules'],['organizer-dialog',null],['history-dialog','history'],['notifications-dialog','notifications'],['webhooks-dialog','webhooks'],['billing-dialog','billing'],['apikey-dialog','apikey'],['pair-dialog','pair'],['password-dialog',null]]){
 const dlg=document.getElementById(elId);
 dlg.addEventListener('close',()=>{
  if(dlg.open)return;
  if(programmaticClose.delete(dlg))return;
  const cur=router.current();
  const matches=expected?cur.dialog===expected:(elId==='organizer-dialog'?(cur.dialog==='todos'||cur.dialog==='collections'):(cur.dialog==='password'||cur.dialog==='account'));
  if(!matches)return;
  const parent=cur.view==='admin'&&cur.userId?{view:'admin',userId:cur.userId,dialog:null}:{view:'workspace',dialog:null};
  const isAuto=autoCloseDialogs.delete(dlg);
  const who=cur.view==='admin'?adminUsers.find(u=>u.id===cur.userId)?.username:selected?.name;
  router.sync(parent,{replace:isAuto,title:routeTitle(parent,cur.view==='admin'?{username:who}:{assistantName:who})});
 });
}

if(accountChannel)accountChannel.onmessage=()=>{void openHome();};
router.start();
await openHome();
