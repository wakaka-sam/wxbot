import {createOrganizer} from './organizer.js';
import {createWorkspaceTools} from './workspace-tools.js';
import {createCommandMenu,parseCommand} from './commands.js';
import {createUploads} from './uploads.js';
import {createScheduleManager} from './schedules.js';
import {createFileBrowser} from './files.js';
import {createAdminDashboard} from './dashboard.js';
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
let user=null,authMode='login',assistants=[],selected=null,readOnly=false,mode='workspace',adminScope=null,stream=null,selectionVersion=0,loadingList=false;
let messages=new Map(),hasMore=false,historyBusy=false,sending=false,pendingSend=null,pairId=null,pairMessageSeq=0,toastTimer,frame=null,busy=false;
let adminUsers=[],adminShowList=true,adminLoading=false,adminFingerprint='';
const fullDate=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
const drafts=new Map(),phaseNames={offline:'未连接微信',loading:'获取二维码',waiting:'等待扫码',scanned:'等待确认',verifying:'等待配对码',connecting:'连接中',connected:'微信已连接',reconnecting:'微信重连中',paused:'微信已暂停',expired:'微信登录失效',error:'连接异常'};
const date=new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
function node(tag,cls,text){const el=document.createElement(tag);if(cls)el.className=cls;if(text!=null)el.textContent=text;return el;}
function toast(text){$('#toast').textContent=text;$('#toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').hidden=true,3500);}
async function api(path,body){const res=await fetch('/api'+path,{method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'Content-Type':'application/json','X-Wxbot-Platform':'1'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(25000)});const data=await res.json();if(!res.ok){if(res.status===401&&user&&path!=='/login')showAuth();throw Object.assign(new Error(data.error||'请求失败'),{status:res.status,code:data.code,details:data.details});}return data;}
const organizer=createOrganizer({api,toast,newRequestId});
const workspaceTools=createWorkspaceTools({api,toast,saveMessage:(id,seq,button)=>organizer.saveMessage(id,seq,button)});
const fileBrowser=createFileBrowser({api,toast});
const adminDashboard=createAdminDashboard({container:$('#admin-dashboard-panel'),api,onOpenUser:async u=>{
 if(user?.role!=='admin')return;
 selectionVersion++;stream?.close();stream=null;selected=null;messages.clear();mode='admin';adminScope=u.id;adminShowList=false;assistants=[];render();await refreshAdminUsers();
 const matched=adminUsers.find(item=>item.id===u.id)||u;await selectAdminUser(matched);
}});
const scheduleManager=createScheduleManager({api,newRequestId});
const uploads=createUploads({getAssistant:()=>selected?.id,enabled:()=>canChat()&&!sending&&!pendingSend&&!readOnly&&mode==='workspace',onChange:()=>renderChat(),onError:message=>{$('#send-error').hidden=false;$('#send-error').textContent=message;}});
const commandMenu=createCommandMenu({input:$('#chat-input'),menu:$('#command-menu'),toggle:$('#commands-open'),enabled:()=>Boolean(selected&&!readOnly&&mode==='workspace'&&!sending&&!pendingSend),onChange:()=>renderChat()});
for(const [selector,method] of [['#history-open','openSearch'],['#notifications-open','openNotifications']])$(selector).onclick=()=>{if(selected&&!readOnly&&mode==='workspace'){setSidebar(false);void workspaceTools[method](selected.id);}};
for(const [selector,kind] of [['#todos-open','todo'],['#collections-open','collection']])$(selector).onclick=()=>{if(selected&&!readOnly&&mode==='workspace'){setSidebar(false);void organizer.open(selected.id,kind);}};
$('#guide-open').onclick=()=>{setSidebar(false);$('#chat-input').value='/guide';$('#chat-input').dispatchEvent(new Event('input'));$('#chat-form').requestSubmit();};
$('#schedules-open').onclick=()=>{if(selected&&!readOnly&&mode==='workspace'){setSidebar(false);scheduleManager.open(selected.id);}};
$('#files-open').onclick=()=>{if(selected)fileBrowser.open(selected.id,readOnly||mode!=='workspace');};
function showAuth(){listVersion++;loadingList=false;workspaceTools.reset();organizer.reset();commandMenu.reset();uploads.reset();scheduleManager.reset();fileBrowser.reset();adminDashboard.reset();setSidebar(false);stream?.close();stream=null;user=null;selected=null;mode='workspace';readOnly=false;assistants=[];adminUsers=[];adminScope=null;adminFingerprint='';$('#admin-users').replaceChildren();$('#admin-user-detail').replaceChildren();messages.clear();drafts.clear();hasMore=false;historyBusy=false;pendingSend=null;sending=false;$('#chat-input').value='';selectionVersion++;for(const d of document.querySelectorAll('dialog[open]'))d.close();$('#app-view').hidden=true;$('#auth-view').hidden=false;$('#boot').hidden=true;$('#password').value='';renderMessages();render();}
function authTab(register){authMode=register?'register':'login';$('#login-tab').classList.toggle('selected',!register);$('#register-tab').classList.toggle('selected',register);const guest=user?.role==='guest';$('#auth-submit').textContent=register?(guest?'绑定账号':'注册'):'登录';$('#register-tab').textContent=guest?'绑定新账号':'注册账号';$('#auth-note').textContent=guest?(register?'设置用户名和密码，保留当前对话、文件、任务及微信连接。':'登录已有账号会切回该账号的空间，不会合并游客资料；退出后可返回本浏览器的游客空间。'):'登录账号，继续使用你的助手。';$('#password').autocomplete=register?'new-password':'current-password';$('#auth-error').hidden=true;}
$('#login-tab').onclick=()=>authTab(false);$('#register-tab').onclick=()=>authTab(true);
$('#auth-form').onsubmit=async e=>{e.preventDefault();$('#auth-submit').disabled=true;$('#auth-error').hidden=true;try{const d=await api(authMode==='login'?'/login':'/register',{username:$('#username').value.trim(),password:$('#password').value,...(authMode==='register'&&user?.role==='guest'?{bindGuest:true}:{})});announceAccount();await enter(d.user);}catch(error){$('#auth-error').hidden=false;$('#auth-error').textContent=error.message;}finally{$('#auth-submit').disabled=false;}};
function renderAccount(){const guest=user.role==='guest';$('#user-name').textContent=guest?'游客':user.username;$('#user-role').textContent=guest?'当前浏览器的私人空间':user.role==='admin'?'管理员':'个人工作空间';$('#user-avatar').textContent=guest?'客':user.username[0].toUpperCase();$('#admin-nav').hidden=user.role!=='admin';$('#admin-dashboard-nav').hidden=user.role!=='admin';$('#guest-nudge').hidden=!guest;$('#login-open').hidden=!guest;$('#logout').hidden=guest;$('#password-open').hidden=guest;}
function openAccount(register=true){setSidebar(false);$('#app-view').hidden=true;$('#auth-view').hidden=false;$('#username').value='';$('#password').value='';authTab(register);$('#username').focus();}
$('#account-open').onclick=()=>openAccount(true);$('#login-open').onclick=()=>openAccount(false);
$('#auth-back').onclick=()=>{if(user){$('#auth-view').hidden=true;$('#app-view').hidden=false;$('#password').value='';}else void openHome();};
async function enter(u){
 if(user?.id===u.id){user=u;renderAccount();$('#auth-view').hidden=true;$('#app-view').hidden=false;$('#password').value='';stream?.close();if(selected)connectStream(selected.id,selectionVersion);await refreshList();return;}
 showAuth();user=u;mode='workspace';adminScope=null;selected=null;readOnly=false;pendingSend=null;messages.clear();$('#auth-view').hidden=true;$('#app-view').hidden=false;$('#boot').hidden=true;$('#password').value='';renderAccount();await refreshList();render();
}
async function openHome(){
 const version=++homeVersion;try{const initialize=async()=>{const d=await api('/auth');return d.user|| (await api('/guest',{})).user;};const u=navigator.locks?await navigator.locks.request('wxbot-session-initialize',initialize):await initialize();if(version!==homeVersion)return;await enter(u);}
 catch(error){if(version!==homeVersion)return;showAuth();$('#auth-error').hidden=false;$('#auth-error').textContent='无法打开工作台：'+error.message+'。请点击返回主页重试。';}
}
async function refreshList(){if(!user||loadingList)return;loadingList=true;const version=++listVersion,owner=user.id,scope=`${mode}:${adminScope}`;try{const data=mode==='admin'&&adminScope?await api(`/admin/users/${adminScope}/assistants`):mode==='admin'?{assistants:[]}:await api('/assistants');if(version!==listVersion||owner!==user?.id||scope!==`${mode}:${adminScope}`)return;if(mode!=='admin'&&data.assistants.some(a=>a.user_id!==owner)){void openHome();return;}assistants=data.assistants;$('#connection-status').textContent='工作台已连接';renderList();if(!selected&&assistants.length)await selectAssistant(assistants[0].id);if(selected){const fresh=assistants.find(a=>a.id===selected.id);if(fresh){selected={...fresh,connection:{...fresh.connection,qr:selected.connection?.qr}};renderChat();}}}catch(error){if(version===listVersion)$('#connection-status').textContent=error.status===401?'登录已过期':'连接中断，正在重试';}finally{if(version===listVersion)loadingList=false;}}
function renderList(){const admin=mode==='admin',dashboard=mode==='dashboard';$('#main-content').classList.toggle('admin-mode',admin);$('#main-content').classList.toggle('admin-show-list',adminShowList);$('#admin-back').hidden=!admin||adminShowList;$('#admin-users-panel').hidden=!admin;$('#admin-dashboard-panel').hidden=!dashboard;$('#chat-panel').hidden=dashboard;$('#workspace-nav').classList.toggle('selected',mode==='workspace');$('#admin-dashboard-nav').classList.toggle('selected',dashboard);$('#admin-nav').classList.toggle('selected',admin);$('#empty-detail').textContent=admin?'选择一个用户，查看其会话。':'正在打开你的默认助手…';}
function render(){renderList();renderChat();}
const canChat=()=>Boolean(selected?.active&&selected.connection?.phase==='connected'&&selected.connection?.account?.userId);
function renderChat(){
 uploads.render();commandMenu.refresh();
 for(const s of ['#schedules-open','#history-open','#notifications-open','#todos-open','#collections-open','#guide-open'])$(s).hidden=!selected||readOnly||mode!=='workspace';
 renderAdminDetail();$('#files-open').hidden=!selected;const empty=!selected;$('#chat-empty').hidden=!empty;$('#chat-content').hidden=empty;
 if(mode==='dashboard'){$('#chat-title').textContent='数据看板';$('#chat-subtitle').textContent='仅管理员可见 · 运营与运行监控';$('#files-open').hidden=true;$('#pair-open').hidden=true;$('#rename-open').hidden=true;return;}
 if(empty){$('#chat-title').textContent=mode==='admin'?'用户与会话':'我的助手';$('#chat-subtitle').textContent='';$('#pair-open').hidden=true;$('#rename-open').hidden=true;return;}
 const a=selected,disabled=readOnly||mode!=='workspace',connected=canChat();
 $('#chat-title').textContent=mode==='admin'?`${adminUsers.find(u=>u.id===adminScope)?.username||'用户'} · ${a.name}`:a.name;$('#chat-subtitle').textContent=phaseNames[a.connection.phase]||a.connection.phase;
 $('#readonly-banner').hidden=!disabled;$('#rename-open').hidden=disabled;$('#pair-open').hidden=disabled;$('#pair-open').disabled=busy;
 $('#pair-open').textContent=connected?'微信已连接':'连接微信';$('#pair-open').classList.toggle('connected',connected);
 $('#connection-gate').hidden=disabled||connected;$('#gate-connect').disabled=busy;
 $('#chat-input').disabled=disabled;$('#send').disabled=disabled||(!connected&&!parseCommand(pendingSend?.text||$('#chat-input').value))||sending||uploads.busy();$('#commands-open').disabled=disabled||sending||Boolean(pendingSend);
 $('#send').textContent=sending?'…':pendingSend?'重试':'↑';
 $('#interrupt').hidden=disabled||!a.running;
 $('#chat-input').placeholder=!connected?'可输入 /help 或 /status，连接微信后聊天…':a.running?'补充新的想法…':'给助手发消息…';
 $('#composer-hint').textContent=!connected?'输入 / 查看快捷命令':a.running?'正在回复 · 可以继续补充':a.connection.waitingForFirstMessage?'请先在微信发送第一条消息，收到后即可接收微信回复':'Enter 发送 · / 快捷命令';
 $('#chat-status').textContent=!connected?'':a.running?'正在处理你的消息…':a.deliveryErrors?.length?'部分微信消息发送未成功，可在网页查看完整回复。':'';
 $('#chat-status').hidden=!$('#chat-status').textContent;$('#chat-form').hidden=disabled;renderPair();
}
function mergeMessages(rows){for(const m of rows)messages.set(m.id,m);scheduleMessages();}
function scheduleMessages(){if(frame)return;frame=requestAnimationFrame(()=>{frame=null;renderMessages();});}
function renderMessages(){const scroll=$('#message-scroll'),follow=scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<100;const list=[...messages.values()].sort((a,b)=>a.seq-b.seq);$('#messages').replaceChildren(...list.map(m=>{const box=node('article',`message ${m.role} ${m.kind}`);box.dataset.state=m.state;box.dataset.id=m.id;const title=m.role==='user'?(mode==='admin'?adminUsers.find(u=>u.id===adminScope)?.username||'用户':'你'):m.role==='system'?'系统':m.kind==='summary'?'最近对话总结':m.kind==='greeting'?'助手问候':m.kind==='progress'?'助手 · 进度':selected?.name||'助手';const meta=node('div','message-meta');meta.append(node('span','',title),node('time','',date.format(new Date(m.created_at))));if(!readOnly&&mode==='workspace'&&m.state==='complete'&&m.kind!=='command'){const save=node('button','text-button','收藏');save.type='button';save.onclick=()=>organizer.saveMessage(m.assistant_id,m.seq,save);meta.append(save);}box.append(meta);if(m.text||!m.attachments?.length)box.append(node('div','message-body',m.text||'…'));for(const a of m.attachments||[]){const item=node('div','message-attachment');if(a.id&&!a.error){const url=`/api/assistants/${m.assistant_id}/attachments/${a.id}`;if(a.kind==='image'&&a.mime?.startsWith('image/')){const img=node('img','attachment-preview');img.src=url;img.alt=a.name;img.loading='lazy';item.append(img);}const link=node('a','',`下载 ${a.name}${a.size?' · '+Math.ceil(a.size/1024)+' KB':''}`);link.href=url+'?download=1';link.download=a.name;item.append(link);}else item.append(node('span','',`${a.name}：${a.error||'附件不可用'}`));box.append(item);}return box;}));$('#conversation-empty').hidden=list.length>0;$('#load-history').hidden=!hasMore;$('#load-history').disabled=historyBusy;if(follow)scroll.scrollTop=scroll.scrollHeight;}
async function selectAssistant(id){if(selected?.id===id)return;workspaceTools.reset();organizer.reset();const version=++selectionVersion;if(selected)drafts.set(selected.id,{text:$('#chat-input').value,pending:pendingSend});stream?.close();stream=null;selected=null;messages.clear();hasMore=false;pendingSend=null;renderMessages();renderChat();try{const data=await api(`/assistants/${id}`);if(version!==selectionVersion)return;selected=data.assistant;readOnly=data.readOnly||mode!=='workspace';const draft=drafts.get(id);$('#chat-input').value=draft?.text||'';pendingSend=draft?.pending||null;$('#send-error').hidden=true;render();const history=await api(`/assistants/${id}/messages`);if(version!==selectionVersion)return;hasMore=history.hasMore;mergeMessages(history.messages);connectStream(id,version);}catch(error){if(version===selectionVersion)toast(error.message);}}
function connectStream(id,version){const current=stream=new EventSource(`/api/assistants/${id}/events`);const valid=()=>stream===current&&version===selectionVersion;current.addEventListener('snapshot',e=>{if(!valid())return;const data=JSON.parse(e.data);selected=data.assistant;readOnly=data.readOnly||mode!=='workspace';mergeMessages(data.messages);renderChat();$('#connection-status').textContent='实时对话已连接';});current.addEventListener('update',e=>{if(!valid())return;const event=JSON.parse(e.data);if(event.type==='message')mergeMessages([event.data]);if(event.type==='assistant'){selected=event.data;assistants=assistants.map(a=>a.id===id?selected:a);render();}if(event.type==='error')toast(event.data.message);if(event.type==='status')$('#chat-status').textContent=event.data.message;});current.onerror=()=>{if(valid())$('#connection-status').textContent='实时连接中断，正在重连';};}
$('#load-history').onclick=async()=>{if(!selected||historyBusy)return;historyBusy=true;const id=selected.id;const oldest=Math.min(...[...messages.values()].map(m=>m.seq));const scroll=$('#message-scroll'),oldHeight=scroll.scrollHeight;try{const data=await api(`/assistants/${id}/messages?before=${oldest}`);if(selected?.id!==id)return;hasMore=data.hasMore;mergeMessages(data.messages);renderMessages();scroll.scrollTop+=scroll.scrollHeight-oldHeight;}catch(error){toast(error.message);}finally{historyBusy=false;}};
$('#chat-form').onsubmit=async e=>{e.preventDefault();if(!selected||(!canChat()&&!parseCommand(pendingSend?.text||$('#chat-input').value))||sending||uploads.busy()||readOnly||mode!=='workspace')return;const id=selected.id,text=$('#chat-input').value.trim();if(!text&&!uploads.ids().length&&!pendingSend)return;pendingSend||={text,attachments:uploads.ids(),requestId:newRequestId()};const pending=pendingSend;sending=true;$('#send-error').hidden=true;renderChat();try{const data=await api(`/assistants/${id}/messages`,pending);if(selected?.id===id){mergeMessages([data.message,...(data.reply?[data.reply]:[])]);commandMenu.reset();uploads.clear(id,pending.attachments||[]);if($('#chat-input').value.trim()===pending.text)$('#chat-input').value='';pendingSend=null;}else{uploads.clear(id,pending.attachments||[]);drafts.delete(id);}}catch(error){if(selected?.id===id){$('#send-error').hidden=false;$('#send-error').textContent=error.message;}if(selected?.id===id&&error.status&&error.status<500)pendingSend=null;}finally{if(selected?.id===id){sending=false;renderChat();}}};
$('#chat-input').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();$('#chat-form').requestSubmit();}};
$('#interrupt').onclick=async()=>{try{await api(`/assistants/${selected.id}/interrupt`,{});}catch(error){toast(error.message);}};
$('#rename-open').onclick=()=>{setSidebar(false);$('#assistant-name').value=selected.name;$('#name-error').hidden=true;$('#name-dialog').showModal();};
$('#name-form').onsubmit=async e=>{e.preventDefault();const button=$('#name-form button[type=submit]');if(button.disabled)return;button.disabled=true;try{const data=await api(`/assistants/${selected.id}/rename`,{name:$('#assistant-name').value.trim()});$('#name-dialog').close();selected=data.assistant;await refreshList();render();}catch(error){$('#name-error').hidden=false;$('#name-error').textContent=error.message;}finally{button.disabled=false;}};
function renderPair(){
 if(!$('#pair-dialog').open||selected?.id!==pairId)return;
 const c=selected.connection,connected=c.phase==='connected'&&Boolean(c.account?.userId);
 if(connected&&(selected.lastWechatMessageSeq||0)>pairMessageSeq){$('#pair-dialog').close();return;}
 $('#pair-title').textContent=connected?'微信连接成功':`连接「${selected.name}」`;
 $('#pair-detail').textContent=connected?'现在可以直接在微信中输入消息，与助手对话。':c.detail;
 $('#pair-success').hidden=!connected;$('#pair-qr-panel').hidden=connected;
 $('#qr').hidden=!c.qr;if(c.qr&&$('#qr').src!==c.qr)$('#qr').src=c.qr;
 $('#qr-placeholder').hidden=Boolean(c.qr);$('#qr-placeholder').textContent=c.account?'正在连接微信…':'▦ 连接微信';
 $('#qr-refresh').hidden=Boolean(c.account)&&['connected','connecting','reconnecting'].includes(c.phase);
 $('#qr-refresh').disabled=busy||c.phase==='loading';$('#qr-refresh').textContent=c.qr?'刷新二维码':'生成二维码';
 $('#verify-form').hidden=c.phase!=='verifying';$('#disconnect').hidden=!c.account;$('#verify-form button').disabled=busy;
}
$('#pair-open').onclick=async()=>{
 const id=selected.id;busy=true;renderChat();
 try{
  const data=await api(`/assistants/${id}`);if(selected?.id!==id)return;
  selected=data.assistant;pairId=id;pairMessageSeq=selected.lastWechatMessageSeq||0;
  $('#pair-error').hidden=true;$('#pair-code').value='';$('#pair-dialog').showModal();renderPair();
 }catch(error){toast(error.message);}finally{busy=false;renderChat();}
};
async function channelAction(action,body={}){const id=pairId;if(action==='login')pairMessageSeq=selected.lastWechatMessageSeq||0;busy=true;renderPair();try{const data=await api(`/assistants/${id}/channel/${action}`,body);if(selected?.id===id){selected=data.assistant;renderChat();}await refreshList();}catch(error){$('#pair-error').hidden=false;$('#pair-error').textContent=error.message;}finally{busy=false;renderChat();}}
$('#qr-refresh').onclick=()=>channelAction('login');$('#verify-form').onsubmit=e=>{e.preventDefault();channelAction('verify',{code:$('#pair-code').value.trim()});};$('#disconnect').onclick=()=>{if(confirm('断开微信后将无法继续使用助手，当前回复也会停止。历史记录保留，重新连接后可继续。'))channelAction('disconnect');};
async function showWorkspace(){setSidebar(false);selectionVersion++;stream?.close();stream=null;selected=null;messages.clear();mode='workspace';adminScope=null;await refreshList();render();}
$('#workspace-nav').onclick=showWorkspace;
function adminTime(value){return value?fullDate.format(new Date(value)):'尚未使用';}
function wechatBadge(u){const phase=u.wechat.phase,b=node('span','wechat-badge '+(u.wechat.connected?'online':['expired','error'].includes(phase)?'failed':['loading','waiting','scanned','verifying','connecting','reconnecting'].includes(phase)?'pending':'offline'),phaseNames[phase]||'未连接微信');return b;}
function renderAdminDetail(){
 const u=adminUsers.find(u=>u.id===adminScope),el=$('#admin-user-detail');el.hidden=mode!=='admin'||!u||!selected;
 if(!el.hidden)el.replaceChildren(wechatBadge(u),node('span','',`创建时间：${adminTime(u.created_at)}`),node('span','',`最近使用：${adminTime(u.lastUsedAt)}`),node('span','',`${u.messageCount} 条消息`));
}
function renderAdminUsers(){
 const query=$('#admin-search').value.trim().toLocaleLowerCase(),filter=$('#admin-filter').value,sort=$('#admin-sort').value;
 const list=adminUsers.filter(u=>u.username.toLocaleLowerCase().includes(query)&&(filter==='all'||u.wechat.connected===(filter==='connected')));
 list.sort((a,b)=>sort==='name'?a.username.localeCompare(b.username,'zh-CN'):sort==='created'?b.created_at.localeCompare(a.created_at):((b.lastUsedAt||'').localeCompare(a.lastUsedAt||'')||b.created_at.localeCompare(a.created_at)));
 $('#admin-total').textContent=adminUsers.length;$('#admin-connected').textContent=adminUsers.filter(u=>u.wechat.connected).length;
 $('#admin-results').textContent=`显示 ${list.length} / ${adminUsers.length} 位用户`;$('#admin-empty').hidden=list.length>0;
 const fingerprint=JSON.stringify([list,adminScope]);
 if(fingerprint!==adminFingerprint){
  const focused=document.activeElement?.closest('.admin-user')?.dataset.id,scroll=$('#admin-users').scrollTop;adminFingerprint=fingerprint;
  $('#admin-users').replaceChildren(...list.map(u=>{
   const b=node('button','admin-user');b.type='button';b.dataset.id=u.id;b.classList.toggle('selected',u.id===adminScope);b.setAttribute('aria-pressed',String(u.id===adminScope));
   const head=node('span','admin-user-heading');head.append(node('strong','',u.username));if(['admin','guest'].includes(u.role))head.append(node('small','admin-role',u.role==='guest'?'游客':'管理员'));
   b.append(head,wechatBadge(u),node('span','admin-user-time',`创建：${adminTime(u.created_at)}`),node('span','admin-user-time',`最近使用：${adminTime(u.lastUsedAt)}`),node('span','admin-user-footer',`${u.messageCount} 条消息${u.running?' · 正在回复':''}`));b.onclick=()=>selectAdminUser(u);return b;
  }));
  $('#admin-users').scrollTop=scroll;if(focused)[...$('#admin-users').children].find(el=>el.dataset.id===focused)?.focus({preventScroll:true});
 }
 renderAdminDetail();
}
async function refreshAdminUsers(){
 if(!user||mode!=='admin'||adminLoading)return;adminLoading=true;const owner=user.id;$('#admin-refresh').disabled=true;
 try{const data=await api('/admin/users');if(user?.id!==owner||mode!=='admin')return;adminUsers=data.users;renderAdminUsers();$('#admin-users-panel').classList.remove('stale');$('#admin-user-detail').classList.remove('stale');$('#admin-refresh-status').textContent='每 5 秒更新 · 最近使用按用户发送消息计算';}
 catch(error){if(user?.id===owner&&mode==='admin'){$('#admin-users-panel').classList.add('stale');$('#admin-user-detail').classList.add('stale');$('#admin-refresh-status').textContent='更新失败，当前显示上次数据；请刷新重试。';}}
 finally{adminLoading=false;$('#admin-refresh').disabled=false;}
}
async function selectAdminUser(u){
 adminScope=u.id;adminShowList=false;renderAdminUsers();renderList();
 if(u.assistantId)await selectAssistant(u.assistantId);
 else{selectionVersion++;stream?.close();stream=null;selected=null;messages.clear();renderChat();$('#empty-detail').textContent='该用户还没有助手会话。';}
}
$('#admin-dashboard-nav').onclick=async()=>{if(user?.role!=='admin')return;setSidebar(false);selectionVersion++;stream?.close();stream=null;selected=null;messages.clear();mode='dashboard';adminScope=null;assistants=[];render();await adminDashboard.refresh();};
$('#admin-nav').onclick=async()=>{setSidebar(false);selectionVersion++;stream?.close();stream=null;selected=null;messages.clear();mode='admin';adminScope=null;adminShowList=true;assistants=[];render();renderAdminUsers();await refreshAdminUsers();};
$('#admin-back').onclick=()=>{adminShowList=true;renderList();$('#admin-users .selected')?.focus({preventScroll:true});};
$('#admin-refresh').onclick=refreshAdminUsers;
$('#admin-search').oninput=renderAdminUsers;$('#admin-filter').onchange=renderAdminUsers;$('#admin-sort').onchange=renderAdminUsers;
$('#logout').onclick=async()=>{try{await api('/logout',{});showAuth();$('#auth-view').hidden=true;$('#boot').hidden=false;await openHome();announceAccount();}catch(error){toast(error.message);}};
$('#password-open').onclick=()=>{setSidebar(false);$('#old-password').value='';$('#new-password').value='';$('#password-error').hidden=true;$('#password-dialog').showModal();};
$('#password-form').onsubmit=async e=>{e.preventDefault();const b=$('#password-form button[type=submit]');b.disabled=true;try{await api('/password',{oldPassword:$('#old-password').value,newPassword:$('#new-password').value});$('#password-dialog').close();toast('密码已更新，其他登录会话已失效');}catch(error){$('#password-error').hidden=false;$('#password-error').textContent=error.message;}finally{b.disabled=false;}};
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
let dashTick=0;
setInterval(()=>{if(!user||document.hidden)return;if(mode==='dashboard'){if(++dashTick%3===0)void adminDashboard.refresh();}else{dashTick=0;void(mode==='admin'?refreshAdminUsers():refreshList());}},5000);
window.addEventListener('pagehide',()=>stream?.close());
window.addEventListener('pageshow',e=>{if(e.persisted&&selected)connectStream(selected.id,selectionVersion);});
if(accountChannel)accountChannel.onmessage=()=>{void openHome();};
await openHome();
