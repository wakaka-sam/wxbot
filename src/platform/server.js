import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlatformStore, AppError } from './store.js';
import { Auth, normalizeEmail } from './auth.js';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { Engine } from './engine.js';
import { renderPersonalInvitePoster } from './invite-card.js';
import { createMailer } from './mailer.js';
import { RUNTIME_LIMITS } from './runtime-limits.js';
import { listHarnessModels, switchAssistantModel, switchAssistantEffort, assistantModel, defaultModel, defaultReasoningEffort, harnessKindFor, canSwitchModel, setUserModelSwitchAccess, modelSwitchPolicy, resolveUserTierAccess } from './models.js';
import { canTierUseModel, modelPricing, summarizeAssistantCredits, SUGGESTED_PLANS } from './credits.js';
import { buildAdminDashboard } from './dashboard.js';
import { startMailNotifications, mailOwner } from './mail-notifications.js';
import {searchMessages,messageContext} from './history-search.js';
import {notificationPreferences,updateNotifications} from './notification-preferences.js';
import {normalizeSchedule,nextSchedule} from './schedule-time.js';
import { Uploads } from './uploads.js';
import { MEDIA_ID } from './attachments.js';
import {listWorkspace,previewWorkspaceFile,openWorkspaceFile,changeMemory} from './workspace-files.js';
import { describeMedia } from '../media.js';
import { Downloads, handleDownloads } from '../downloads.js';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const publicFiles={'/router.js':['router.js','text/javascript; charset=utf-8'],'/markdown.js':['markdown.js','text/javascript; charset=utf-8'],'/organizer.js':['organizer.js','text/javascript; charset=utf-8'],'/workspace-tools.js':['workspace-tools.js','text/javascript; charset=utf-8'],'/webhooks.js':['webhooks.js','text/javascript; charset=utf-8'],'/billing.js':['billing.js','text/javascript; charset=utf-8'],'/task-templates.js':['../../src/platform/task-templates.js','text/javascript; charset=utf-8'],'/':['index.html','text/html; charset=utf-8'],'/commands.js':['commands.js','text/javascript; charset=utf-8'],'/command-catalog.js':['../../src/platform/command-catalog.js','text/javascript; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],'/dashboard.js':['dashboard.js','text/javascript; charset=utf-8'],'/ops.js':['ops.js','text/javascript; charset=utf-8'],'/uploads.js':['uploads.js','text/javascript; charset=utf-8'],'/files.js':['files.js','text/javascript; charset=utf-8'],'/schedules.js':['schedules.js','text/javascript; charset=utf-8'],'/style.css':['style.css','text/css; charset=utf-8'],'/favicon.svg':['../favicon.svg','image/svg+xml']};
const appRoutePatterns=[/^\/$/,/^\/(?:login|register|dashboard|schedules|todos|collections|files|history|notifications|webhooks|billing|apikey|pair|password|account)$/,/^\/admin\/ops$/,/^\/admin\/users$/,/^\/admin\/users\/[a-f0-9-]+(?:\/files)?$/i];
const isAppRoute=p=>{const c=p.length>1?p.replace(/\/+$/,''):p;return appRoutePatterns.some(r=>r.test(c));};
async function readLimitedBody(req,maxBytes,overMsg='请求体过大'){
 const declared=Number(req.headers['content-length']);
 if(Number.isFinite(declared)&&declared>maxBytes)throw new AppError(413,overMsg);
 const chunks=[];let total=0;
 for await(const chunk of req){total+=chunk.length;if(total>maxBytes)throw new AppError(413,overMsg);chunks.push(chunk);}
 return Buffer.concat(chunks);
}
async function parseWebhookBody(req){
 const rawType=String(req.headers['content-type']||'').trim();
 const mediaType=rawType.split(';')[0].trim().toLowerCase();
 const headerReqId=req.headers['idempotency-key']||req.headers['x-idempotency-key']||req.headers['x-request-id'];
 const fallbackRequestId=typeof headerReqId==='string'&&headerReqId.trim()?headerReqId.trim():undefined;
 if(mediaType==='multipart/form-data'){
  const buf=await readLimitedBody(req,22*1024*1024,'表单请求体不能超过 22 MB');
  let form;
  try{form=await new Response(buf,{headers:{'content-type':rawType}}).formData();}
  catch{throw new AppError(400,'multipart/form-data 格式解析失败');}
  const input={images:[]};
  for(const [key,value] of form.entries()){
   if(typeof value==='string'){
    if(key==='title')input.title=value;
    else if(key==='text'||key==='content'||key==='message')input.text=value;
    else if(key==='format')input.format=value;
    else if(key==='requestId'||key==='idempotencyKey')input.requestId=value;
    else if((key==='imageUrl'||key==='image_url'||key==='image')&&value.trim())input.images.push(value.trim());
   }else if(value&&typeof value.arrayBuffer==='function'){
    const bytes=Buffer.from(await value.arrayBuffer());
    input.images.push({bytes,name:value.name||'image.png'});
   }
  }
  if(!input.requestId&&fallbackRequestId)input.requestId=fallbackRequestId;
  return input;
 }
 if(mediaType==='text/plain'){
  const buf=await readLimitedBody(req,16*1024,'纯文本请求不能超过 16 KB');
  return {text:buf.toString('utf8'),...(fallbackRequestId?{requestId:fallbackRequestId}:{})};
 }
 if(!mediaType||mediaType==='application/json'||mediaType.endsWith('+json')){
  const buf=await readLimitedBody(req,28*1024*1024,'JSON 请求体不能超过 28 MB');
  let parsed={};
  if(buf.length){
   try{parsed=JSON.parse(buf.toString('utf8'));}
   catch{throw new AppError(400,'JSON 格式无效');}
  }
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new AppError(400,'JSON 请求体须为对象');
  if(!parsed.requestId&&!parsed.idempotencyKey&&fallbackRequestId)parsed.requestId=fallbackRequestId;
  return parsed;
 }
 throw new AppError(415,'不支持的 Content-Type，请使用 application/json、multipart/form-data 或 text/plain');
}
const staticCache=new Map();
const previewInFlight=new Map();
let previewActive=0;
const previewQueue=[];
const withPreviewSlot=fn=>new Promise((resolveSlot,rejectSlot)=>{
 const run=()=>{previewActive++;Promise.resolve().then(fn).then(resolveSlot,rejectSlot).finally(()=>{previewActive--;const next=previewQueue.shift();if(next)next();});};
 if(previewActive<2)run();else previewQueue.push(run);
});
const PIL_THUMB_SCRIPT=`
import sys, io
from PIL import Image, ImageOps
data = sys.stdin.buffer.read()
im = Image.open(io.BytesIO(data))
try:
    im = ImageOps.exif_transpose(im)
except Exception:
    pass
resample = getattr(getattr(Image, 'Resampling', Image), 'LANCZOS', getattr(Image, 'ANTIALIAS', 1))
im.thumbnail((720, 720), resample)
out = io.BytesIO()
fmt = 'WEBP'
try:
    if im.mode not in ('RGB', 'RGBA'):
        im = im.convert('RGBA' if 'A' in im.getbands() else 'RGB')
    im.save(out, format='WEBP', quality=72, method=4)
except Exception:
    fmt = 'JPEG'
    out = io.BytesIO()
    if im.mode != 'RGB':
        im = im.convert('RGB')
    im.save(out, format='JPEG', quality=75, optimize=True)
sys.stdout.buffer.write((fmt + '\\n').encode('ascii') + out.getvalue())
`;
function renderThumbnail(bytes){
 return withPreviewSlot(()=>new Promise(resolveThumb=>{
  const proc=spawn('python3',['-c',PIL_THUMB_SCRIPT],{stdio:['pipe','pipe','ignore']});
  const chunks=[];let total=0,settled=false;
  const finish=val=>{if(!settled){settled=true;clearTimeout(timer);resolveThumb(val);}};
  const timer=setTimeout(()=>{try{proc.kill('SIGKILL');}catch{}finish(null);},8000);
  proc.stdout.on('data',c=>{total+=c.length;if(total<=4*1024*1024)chunks.push(c);else{try{proc.kill('SIGKILL');}catch{}finish(null);}});
  proc.on('error',()=>finish(null));
  proc.on('close',code=>{
   if(code!==0||!chunks.length)return finish(null);
   const raw=Buffer.concat(chunks);
   const nl=raw.indexOf(10);
   if(nl<=0)return finish(null);
   const fmt=raw.subarray(0,nl).toString('ascii').trim();
   const body=raw.subarray(nl+1);
   if(!body.length||body.length>=bytes.length)return finish(null);
   finish({bytes:body,mime:fmt==='WEBP'?'image/webp':'image/jpeg',ext:fmt==='WEBP'?'webp':'jpg'});
  });
  proc.stdin.on('error',()=>{});
  proc.stdin.end(bytes);
 }));
}
async function getOrBuildPreview(previewDir,cacheKey,loadOriginal){
 for(const [ext,mime] of [['webp','image/webp'],['jpg','image/jpeg']]){
  try{const cached=await readFile(join(previewDir,`${cacheKey}.${ext}`));if(cached.length)return {bytes:cached,mime};}catch{}
 }
 if(previewInFlight.has(cacheKey))return previewInFlight.get(cacheKey);
 const job=(async()=>{
  const orig=await loadOriginal();
  if(!orig)return null;
  if(orig.bytes.length<=48*1024||orig.mime==='image/gif')return orig;
  const thumb=await renderThumbnail(orig.bytes);
  if(!thumb)return orig;
  try{await mkdir(previewDir,{recursive:true,mode:0o700});await writeFile(join(previewDir,`${cacheKey}.${thumb.ext}`),thumb.bytes,{mode:0o600});}catch{}
  return {bytes:thumb.bytes,mime:thumb.mime};
 })();
 previewInFlight.set(cacheKey,job);
 try{return await job;}finally{previewInFlight.delete(cacheKey);}
}
const etagMatches=(header,etag)=>{
 if(!header||!etag)return false;
 const target=etag.replace(/^W\//,'');
 return String(header).split(',').some(part=>{
  const item=part.trim();
  return item==='*'||item===etag||item.replace(/^W\//,'')===target;
 });
};
async function loadStaticAsset(relPath){
 const fullPath=join(root,'public/platform',relPath);
 const st=await stat(fullPath);
 const cached=staticCache.get(fullPath);
 if(cached&&cached.mtimeMs===st.mtimeMs&&cached.size===st.size)return cached;
 const data=await readFile(fullPath);
 const etag=`"${createHash('sha256').update(data).digest('hex').slice(0,16)}"`;
 const entry={mtimeMs:st.mtimeMs,size:st.size,data,etag};
 staticCache.set(fullPath,entry);
 return entry;
}
const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
 'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"};
export async function createPlatform({dir=resolve(process.env.PLATFORM_DATA_DIR||join(root,'platform-data')),publicUrl=process.env.PLATFORM_PUBLIC_URL,adminUsername=process.env.PLATFORM_ADMIN_USERNAME||'admin',adminPassword=process.env.PLATFORM_ADMIN_PASSWORD,engineOptions={},downloadTokenFile=process.env.WXBOT_DOWNLOAD_TOKEN_FILE,sendMail,emailRegisterRequired}={}){
 const downloads=new Downloads(join(dir,'downloads'),{publicUrl});
 const mailer=createMailer({sendMail});
 const store=new PlatformStore(dir),auth=new Auth(store,{secure:publicUrl?.startsWith('https://')}),engine=new Engine(store,dir,{publicUrl,emailConfigured:mailer.configured,mailer,publishDownload:(...args)=>downloads.publish(...args),...engineOptions});
 const resolveEmailRegisterRequired=()=>{
  if(emailRegisterRequired!==undefined)return Boolean(emailRegisterRequired);
  const raw=String(process.env.PLATFORM_EMAIL_VERIFY_REGISTER??'auto').trim().toLowerCase();
  if(['1','true','yes','on'].includes(raw))return true;
  if(['0','false','no','off'].includes(raw))return false;
  return Boolean(mailer.configured);
 };
 const verifyRegistrationCode=(email,code)=>{
  const cleanCode=String(code||'').trim();
  if(!/^\d{6}$/.test(cleanCode))throw new AppError(400,'请输入 6 位数字邮箱验证码');
  auth.rate(`reg-verify:${email}`,20,3600000);
  const rec=store.latestRegisterEmailVerification(email);
  if(!rec||rec.expires_at<Date.now())throw new AppError(400,'验证码已过期或不存在，请重新发送');
  if(rec.attempts>=5){store.consumeRegisterEmailVerification(rec.id);throw new AppError(400,'验证码错误次数过多，请重新发送');}
  const expected=Buffer.from(rec.code_hash,'hex');
  const actual=createHash('sha256').update(`register:${email}:${cleanCode}`).digest();
  if(expected.length!==actual.length||!timingSafeEqual(expected,actual)){
   store.bumpRegisterEmailVerificationAttempt(rec.id);
   throw new AppError(400,'验证码不正确，请核对后重试');
  }
  return rec;
 };
 if(!store.users().some(u=>u.role==='admin')){if(!adminPassword){store.close();throw new Error('首次启动请设置 PLATFORM_ADMIN_PASSWORD（至少 10 位），用于初始化管理员');}await auth.register(adminUsername,adminPassword,'admin');}
 if(process.env.PLATFORM_MAIL_USER_ID)mailOwner(store);
 engine.uploads=new Uploads(store,dir);await engine.uploads.cleanup({recover:true});await engine.ops.cleanup({recover:true});
 await engine.init();
 if(engine.sub2api?.enabled)engine.sub2api.startExternalQuotaGuard();
 const mailNotifications=process.env.PLATFORM_MAIL_NOTIFY==='1'?await startMailNotifications(engine,join(dir,'mail-notify.sock')):null;
 const clients=new Map();let closing=false;
 const sendEvent=(res,type,data)=>{if(res.writableLength>1024*1024)res.destroy();else res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);};
 engine.on('event',event=>{for(const[res,c]of clients){if(c.assistantId!==event.assistantId)continue;if(!auth.current(c.req)){res.end();clients.delete(res);continue;}sendEvent(res,'update',event);}});
 const heartbeat=setInterval(()=>{for(const[res,c]of clients){if(!auth.current(c.req)){res.end();clients.delete(res);}else res.write(': heartbeat\n\n');}},15000);heartbeat.unref();
 let cleaning=downloads.cleanup().catch(()=>{});
 const cleanup=setInterval(()=>{cleaning=cleaning.then(async()=>{await downloads.cleanup();await engine.uploads.cleanup();await engine.ops.cleanup();}).catch(()=>{});},600000);cleanup.unref();
 const server=http.createServer(async(req,res)=>{
  const send=(status,data,type='application/json; charset=utf-8')=>{res.writeHead(status,{...headers,'Content-Type':type});res.end(type.startsWith('application/json')?JSON.stringify(data):data);};
  try{
   if(closing)return send(503,{error:'服务正在重启'});
   const port=server.address()?.port,origins=[`http://127.0.0.1:${port}`,`http://localhost:${port}`,...(publicUrl?[new URL(publicUrl).origin]:[])];
   if(!origins.some(o=>new URL(o).host===req.headers.host))return send(403,{error:'不允许此访问地址'});
   const url=new URL(req.url,origins[0]);let body={};
   if(await handleDownloads(req,res,url,downloads,downloadTokenFile))return;
   // Open third-party webhook ingestion endpoint: authenticated solely by high-entropy webhook token (never cookies).
   const webhookMatch=url.pathname.match(/^\/webhooks(?:\/([^/]+))?\/?$/);
   if(webhookMatch&&(req.method!=='GET'||webhookMatch[1])){
    if(req.method!=='POST')return send(405,{error:'Webhook 仅支持 POST 请求',code:'METHOD_NOT_ALLOWED'});
    const ip=req.socket.remoteAddress||'unknown';
    auth.rate(`webhook-ip:${ip}`,60,60000);
    let rawToken='';
    if(webhookMatch[1]){
     try{rawToken=decodeURIComponent(webhookMatch[1]);}
     catch{throw new AppError(400,'Webhook Token 编码无效','WEBHOOK_TOKEN_INVALID');}
    }
    if(!rawToken){
     const headerToken=req.headers['x-webhook-token'];
     if(typeof headerToken==='string'&&headerToken.trim())rawToken=headerToken.trim();
     else if(typeof req.headers.authorization==='string'&&/^Bearer\s+(.+)$/i.test(req.headers.authorization.trim())){
      rawToken=req.headers.authorization.trim().replace(/^Bearer\s+/i,'').trim();
     }
    }
    if(!rawToken)throw new AppError(401,'缺少 Webhook Token，请放在 URL 路径或 Authorization: Bearer 请求头中','WEBHOOK_TOKEN_REQUIRED');
    const hook=engine.webhooks.findByToken(rawToken);
    if(!hook)throw new AppError(404,'Webhook 不存在或已失效','WEBHOOK_NOT_FOUND');
    auth.rate(`webhook:${hook.id}`,30,60000);
    const input=await parseWebhookBody(req);
    const result=await engine.webhooks.dispatch(engine,hook,input,{sourceIp:ip});
    return send(result.duplicate?200:202,result);
   }
   // Alipay server-to-server async notification callback: authenticated by Alipay RSA2 signature.
   if(url.pathname==='/api/payments/alipay/notify'){
    if(req.method!=='POST')return send(405,'method not allowed','text/plain; charset=utf-8');
    const ip=req.socket.remoteAddress||'unknown';
    auth.rate(`alipay-notify:${ip}`,180,60000);
    const rawBuf=await readLimitedBody(req,256*1024,'回调内容过大');
    try{
     const result=engine.payments.handleAlipayNotify(rawBuf.toString('utf8'));
     return send(200,result.ack||'success','text/plain; charset=utf-8');
    }catch(error){
     return send(400,'failure','text/plain; charset=utf-8');
    }
   }
   // External auto-fulfillment API (e.g. Xianyu / Agiso / custom bot dynamic card issuing): authenticated by Bearer token.
   if(url.pathname==='/api/payments/fulfill/issue-code'){
    if(req.method!=='POST')return send(405,{error:'仅支持 POST 请求',code:'METHOD_NOT_ALLOWED'});
    const ip=req.socket.remoteAddress||'unknown';
    auth.rate(`fulfill-ip:${ip}`,60,60000);
    let rawToken='';
    if(typeof req.headers['x-fulfill-token']==='string'&&req.headers['x-fulfill-token'].trim())rawToken=req.headers['x-fulfill-token'].trim();
    else if(typeof req.headers.authorization==='string'&&/^Bearer\s+(.+)$/i.test(req.headers.authorization.trim())){
     rawToken=req.headers.authorization.trim().replace(/^Bearer\s+/i,'').trim();
    }
    if(!engine.payments.fulfillToken())throw new AppError(503,'动态发卡接口尚未配置 PLATFORM_FULFILL_TOKEN','FULFILL_NOT_CONFIGURED');
    if(!engine.payments.verifyFulfillToken(rawToken))throw new AppError(401,'发卡接口鉴权失败','FULFILL_UNAUTHORIZED');
    const rawBuf=await readLimitedBody(req,64*1024,'请求体过大');
    const mediaType=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
    let payload={};
    if(mediaType==='application/x-www-form-urlencoded'){
     payload=Object.fromEntries(new URLSearchParams(rawBuf.toString('utf8')).entries());
    }else if(rawBuf.length){
     try{payload=JSON.parse(rawBuf.toString('utf8'));}
     catch{throw new AppError(400,'请求体 JSON 无效');}
    }
    const result=engine.payments.issueFulfillRedeemCode({
     externalOrderId:payload.externalOrderId||payload.orderId||payload.tid||payload.order_no,
     planId:payload.planId||payload.plan_id||payload.skuId||payload.sku_id,
     kind:payload.kind,
     tier:payload.tier,
     topupUsd:payload.topupUsd!=null?Number(payload.topupUsd):undefined,
     durationDays:payload.durationDays!=null?Number(payload.durationDays):(payload.days!=null?Number(payload.days):undefined),
     credits:payload.credits!=null?Number(payload.credits):undefined,
     planName:payload.planName||payload.plan_name,
     channel:payload.channel||'xianyu',
     note:payload.note||'',
     expiresInDays:payload.expiresInDays,
    });
    return send(result.duplicate?200:201,result);
   }
   // Internal BotMux unified billing sync API (authenticated by dedicated Bearer token).
   if(url.pathname.startsWith('/api/internal/botmux/')){
    const ip=req.socket.remoteAddress||'unknown';
    auth.rate(`botmux-sync:${ip}`,240,60000);
    let rawToken='';
    if(typeof req.headers['x-botmux-sync-token']==='string'&&req.headers['x-botmux-sync-token'].trim())rawToken=req.headers['x-botmux-sync-token'].trim();
    else if(typeof req.headers.authorization==='string'&&/^Bearer\s+(.+)$/i.test(req.headers.authorization.trim())){
     rawToken=req.headers.authorization.trim().replace(/^Bearer\s+/i,'').trim();
    }
    if(!engine.botmuxBilling.syncToken())throw new AppError(503,'BotMux 同步接口尚未配置 PLATFORM_BOTMUX_SYNC_TOKEN','BOTMUX_SYNC_NOT_CONFIGURED');
    if(!engine.botmuxBilling.verifySyncToken(rawToken))throw new AppError(401,'BotMux 同步接口鉴权失败','BOTMUX_SYNC_UNAUTHORIZED');
    if(url.pathname==='/api/internal/botmux/quota-states'){
     if(req.method!=='GET')return send(405,{error:'仅支持 GET 请求'});
     return send(200,engine.botmuxBilling.quotaStates(url.searchParams.get('larkAppId')||''));
    }
    if(url.pathname==='/api/internal/botmux/usage'){
     if(req.method!=='POST')return send(405,{error:'仅支持 POST 请求'});
     const rawBuf=await readLimitedBody(req,512*1024,'请求体过大');
     let payload={};
     if(rawBuf.length){try{payload=JSON.parse(rawBuf.toString('utf8'));}catch{throw new AppError(400,'请求体 JSON 无效');}}
     return send(200,engine.botmuxBilling.ingestUsage({larkAppId:payload.larkAppId,events:payload.events}));
    }
    if(url.pathname==='/api/internal/botmux/billing-link'){
     if(req.method!=='POST')return send(405,{error:'仅支持 POST 请求'});
     const rawBuf=await readLimitedBody(req,32*1024,'请求体过大');
     let payload={};
     if(rawBuf.length){try{payload=JSON.parse(rawBuf.toString('utf8'));}catch{throw new AppError(400,'请求体 JSON 无效');}}
     return send(200,engine.botmuxBilling.createBillingLink({larkAppId:payload.larkAppId,callerOpenId:payload.callerOpenId}));
    }
    return send(404,{error:'接口不存在'});
   }
   // Clean path redirect for personal referral links (/c/<slug> -> HttpOnly cookie -> 302 /register)
   const refJumpMatch=req.method==='GET'?url.pathname.match(/^\/c\/([A-Za-z0-9_-]{4,24})\/?$/):null;
   if(refJumpMatch){
    const ip=req.socket.remoteAddress||'unknown';
    auth.rate(`ref-jump:${ip}`,120,60000);
    const info=engine.referrals.inspectCode(refJumpMatch[1]);
    const jumpHeaders={...headers,'Location':'/register','Cache-Control':'no-store'};
    if(info)jumpHeaders['Set-Cookie']=`wxbot_ref=${info.code}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${auth.secure?'; Secure':''}`;
    res.writeHead(302,jumpHeaders);
    res.end();
    return;
   }
   // Strip legacy ?ref= query parameter via 302 redirect while silently preserving attribution in cookie
   if(req.method==='GET'&&url.pathname==='/register'&&url.searchParams.has('ref')){
    const ip=req.socket.remoteAddress||'unknown';
    auth.rate(`ref-jump:${ip}`,120,60000);
    const info=engine.referrals.inspectCode(url.searchParams.get('ref')||'');
    const cleanSearch=new URLSearchParams(url.searchParams);
    cleanSearch.delete('ref');
    const qs=cleanSearch.toString();
    const jumpHeaders={...headers,'Location':qs?`/register?${qs}`:'/register','Cache-Control':'no-store'};
    if(info)jumpHeaders['Set-Cookie']=`wxbot_ref=${info.code}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${auth.secure?'; Secure':''}`;
    res.writeHead(302,jumpHeaders);
    res.end();
    return;
   }
   // External links may load the public shell. Never exempt API requests or writes.
   const publicGet=req.method==='GET'&&(Object.hasOwn(publicFiles,url.pathname)||isAppRoute(url.pathname));
   if(!publicGet){
    if(req.headers.origin&&!origins.includes(req.headers.origin))return send(403,{error:'不允许跨站访问'});
    if(req.headers['sec-fetch-site']==='cross-site')return send(403,{error:'不允许跨站访问'});
   }
   if(req.method==='POST'){
    if(req.headers['x-wxbot-platform']!=='1')return send(403,{error:'缺少操作校验标识'});
    if(url.pathname==='/api/admin/notices/images'){
     const user=auth.current(req);if(!user)throw new AppError(401,'请先登录');
     if(user.role!=='admin')throw new AppError(403,'需要管理员权限');
     auth.rate(`admin-notice-upload:${user.id}`,30,60000);
     if(Number(req.headers['content-length'])>20*1024*1024)throw new AppError(413,'每张图片最多 20 MB');
     const name=url.searchParams.get('name');if(!name||name.length>500)throw new AppError(400,'需要图片文件名（最多 500 字符）');
     return send(201,{image:await engine.ops.receiveImage(user,name,req)});
    }
    const uploadMatch=url.pathname.match(/^\/api\/assistants\/([a-f0-9-]+)\/uploads$/);
    if(uploadMatch){
     const user=auth.current(req);if(!user)throw new AppError(401,'请先登录');
     const id=uploadMatch[1];store.owned(id,user);engine.requireActive(id);engine.requireConnected(id);
     auth.rate(`upload:${user.id}`,30,60000);
     if(Number(req.headers['content-length'])>20*1024*1024)throw new AppError(413,'每个文件最多 20 MB');
     const name=url.searchParams.get('name');if(!name||name.length>500)throw new AppError(400,'需要文件名（最多 500 字符）');
     return send(201,{attachment:await engine.uploads.receive(id,name,req)});
    }
    const maxBody=url.pathname.endsWith('/memory/save')?262144:65536;const chunks=[];let length=0;for await(const c of req){length+=c.length;if(length>maxBody)throw new AppError(413,'请求过大');chunks.push(c);}try{body=length?JSON.parse(Buffer.concat(chunks).toString()):{};}catch{throw new AppError(400,'请求格式无效');}
    if(!body||typeof body!=='object'||Array.isArray(body))throw new AppError(400,'请求格式无效');
   }else if(req.method!=='GET')return send(405,{error:'请求方法不支持'});
   const path=url.pathname,user=auth.current(req),ip=req.socket.remoteAddress||'unknown';
   if(path==='/api/auth'&&req.method==='GET'){
    const hasGuest=!user&&Boolean(auth.existingGuest(req,null));
    return send(200,{user,hasGuest,emailConfigured:mailer.configured,emailRegisterRequired:resolveEmailRegisterRequired(),guestTurnLimit:RUNTIME_LIMITS.guestTurnLimit||30});
   }
   if(path==='/api/visit'&&req.method==='POST'){
    auth.rate(`visit:${ip}`,120,60000);
    const vid=typeof body.visitorId==='string'&&/^[a-zA-Z0-9_-]{8,64}$/.test(body.visitorId)?body.visitorId:null;
    if(vid){
     const day=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
     const visitPath=typeof body.path==='string'&&body.path.startsWith('/')?body.path.slice(0,120):'/';
     const activeUser=user||auth.existingGuest(req,null);
     store.recordVisit({visitorId:vid,day,path:visitPath,isMobile:Boolean(body.mobile),userId:activeUser?.id||null});
    }
    return send(200,{ok:true});
   }
   if(path==='/api/guest'&&req.method==='POST')return send(200,{user:auth.guest(req,res)});
   if(path==='/api/guest/bind-token'&&req.method==='GET'){
    auth.rate(`bind-inspect:${ip}`,60,60000);
    const info=store.inspectGuestBindToken(url.searchParams.get('token')||'');
    if(!info)return send(200,{valid:false,reason:'该专属绑定链接已失效或已被使用，请在微信发送 /account 获取新链接。'});
    return send(200,{valid:true,assistantName:info.assistantName,messageCount:info.messageCount,expiresAt:info.expiresAt});
   }
   if(path==='/api/referrals/inspect'&&req.method==='GET'){
    auth.rate(`ref-inspect:${ip}`,60,60000);
    const info=engine.referrals.inspectCode(url.searchParams.get('code')||'');
    if(!info)return send(200,{valid:false});
    return send(200,{valid:true,code:info.code,inviterUsername:info.inviterUsername,config:engine.referrals.config()});
   }
   // Scoped checkout endpoints for WeChat billing links (no full-session privilege escalation).
   if(path==='/api/payments/token-session'&&req.method==='GET'){
    auth.rate(`billing-token:${ip}`,60,60000);
    const info=engine.payments.inspectBillingToken(url.searchParams.get('token')||'');
    if(!info)return send(200,{valid:false,reason:'该专属充值链接已过期，请在微信发送 /pay 获取新的充值链接。'});
    return send(200,{valid:true,username:info.username,role:info.role,expiresAt:info.expiresAt,...(await engine.payments.userBillingOverview(info.userId))});
   }
   if(path==='/api/payments/token-orders'&&req.method==='POST'){
    auth.rate(`billing-token-order:${ip}`,20,60000);
    const info=engine.payments.inspectBillingToken(body.token||'');
    if(!info)throw new AppError(401,'该专属充值链接已过期，请在微信发送 /pay 获取新链接','BILLING_TOKEN_INVALID');
    const targetUser=store.user(info.userId);
    const result=await engine.payments.createOrder(targetUser,{planId:body.planId,isMobile:Boolean(body.isMobile),assistantId:info.assistantId});
    return send(201,result);
   }
   if(path==='/api/payments/token-redeem'&&req.method==='POST'){
    auth.rate(`redeem-ip:${ip}`,20,3600000);
    const info=engine.payments.inspectBillingToken(body.token||'');
    if(!info)throw new AppError(401,'该专属充值链接已过期，请在微信发送 /pay 获取新链接','BILLING_TOKEN_INVALID');
    auth.rate(`redeem-user:${info.userId}`,20,3600000);
    const targetUser=store.user(info.userId);
    return send(200,engine.payments.redeemCode(targetUser,body.code,{source:'token-web'}));
   }
   const tokenOrderMatch=path.match(/^\/api\/payments\/token-orders\/([A-Za-z0-9_-]+)(?:\/(cancel))?$/);
   if(tokenOrderMatch){
    auth.rate(`billing-token-poll:${ip}`,120,60000);
    const rawTok=req.method==='GET'?(url.searchParams.get('token')||''):(body.token||'');
    const info=engine.payments.inspectBillingToken(rawTok);
    if(!info)throw new AppError(401,'该专属充值链接已过期，请在微信发送 /pay 获取新链接','BILLING_TOKEN_INVALID');
    const[,orderId,op]=tokenOrderMatch;
    if(op==='cancel'){
     if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
     return send(200,await engine.payments.cancelOrder(orderId,info.userId));
    }
    if(req.method!=='GET')throw new AppError(405,'请求方法不支持');
    return send(200,await engine.payments.syncOrder(orderId,{userId:info.userId,syncUpstream:url.searchParams.get('sync')!=='0'}));
   }
   if(path==='/api/register/send-code'&&req.method==='POST'){
    if(!mailer.configured)throw new AppError(503,'平台邮件服务暂未配置，请联系管理员');
    const email=normalizeEmail(body.email);
    if(store.userByEmail(email)||store.userByName(email))throw new AppError(409,'该邮箱已注册，请直接登录');
    auth.rate(`reg-email-cool:${email}`,1,60000);
    auth.rate(`reg-email-addr:${email}`,5,3600000);
    auth.rate(`reg-email-ip:${ip}`,15,3600000);
    const code=String(randomInt(100000,1000000));
    const codeHash=createHash('sha256').update(`register:${email}:${code}`).digest('hex');
    const vid=store.createRegisterEmailVerification({email,codeHash,expiresAt:Date.now()+10*60*1000});
    try{await mailer.sendRegistrationEmail({to:email,code});}
    catch(err){store.consumeRegisterEmailVerification(vid);throw new AppError(502,`验证码发送失败，请稍后重试（${err.message}）`);}
    store.audit(user?.id||null,'register-email-code-sent',email);
    return send(200,{ok:true,email,expiresInSeconds:600,cooldownSeconds:60});
   }
   if(path==='/api/register'&&req.method==='POST'){
    const bindToken=typeof body.bindToken==='string'&&body.bindToken.trim()?body.bindToken.trim():null;
    const cookieRefMatch=(req.headers.cookie||'').match(/(?:^|;\s*)wxbot_ref=([A-Za-z0-9_-]{4,24})(?:;|$)/);
    const rawCookieRef=cookieRefMatch?.[1]||null;
    const inviteCode=(typeof body.inviteCode==='string'&&body.inviteCode.trim()?body.inviteCode.trim():null)||rawCookieRef;
    const applyReferral=registeredUser=>{
     if(!registeredUser?.id)return;
     if(rawCookieRef){
      const clearRef=`wxbot_ref=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${auth.secure?'; Secure':''}`;
      const prev=res.getHeader('Set-Cookie');
      res.setHeader('Set-Cookie',!prev?clearRef:(Array.isArray(prev)?[...prev,clearRef]:[prev,clearRef]));
     }
     if(inviteCode)try{engine.referrals.recordPendingReferral(registeredUser.id,inviteCode);}catch{}
     try{engine.tryGrantWechatBindTrial(registeredUser.id);}catch{}
     try{engine.referrals.tryFulfillActivation(engine,registeredUser.id);}catch{}
     if(engine.sub2api?.enabled&&registeredUser.role!=='guest'){
      try{engine.sub2api.ensureUserLinked(registeredUser,engine.payments.walletSummary(registeredUser.id));}catch{}
     }
    };
    const requireEmail=resolveEmailRegisterRequired();
    const useEmail=requireEmail||Boolean(typeof body.email==='string'&&body.email.trim());
    if(useEmail){
     if(requireEmail&&!mailer.configured)throw new AppError(503,'平台邮件服务暂未配置，暂时无法注册，请联系管理员');
     const email=normalizeEmail(body.email);
     if(bindToken){
      auth.rate(`register:${ip}`,10,3600000);
      const rec=verifyRegistrationCode(email,body.code);
      const u=await auth.bindGuestByTokenWithEmail(bindToken,email,body.password,res,{onBeforeCommit:()=>{if(!store.consumeRegisterEmailVerification(rec.id))throw new AppError(400,'验证码已失效，请重新发送');}});
      applyReferral(u);
      return send(201,{user:u});
     }
     if(body.bindGuest===true&&user?.role!=='guest')throw new AppError(401,'游客会话已失效，请返回主页重试；如果已绑定，请登录该账号');
     auth.rate(`register:${ip}`,10,3600000);
     const rec=verifyRegistrationCode(email,body.code);
     const consume=()=>{if(!store.consumeRegisterEmailVerification(rec.id))throw new AppError(400,'验证码已失效，请重新发送');};
     const u=user?.role==='guest'?await auth.bindGuestWithEmail(user,email,body.password,res,{onBeforeCommit:consume}):await auth.registerWithEmail(email,body.password,{onBeforeCommit:consume});
     if(user?.role!=='guest')auth.issue(u,res);
     applyReferral(u);
     return send(201,{user:u});
    }
    if(bindToken){
     auth.rate(`register:${ip}`,10,3600000);
     const u=await auth.bindGuestByToken(bindToken,body.username,body.password,res);
     applyReferral(u);
     return send(201,{user:u});
    }
    if(body.bindGuest===true&&user?.role!=='guest')throw new AppError(401,'游客会话已失效，请返回主页重试；如果已绑定，请登录该账号');
    auth.rate(`register:${ip}`,10,3600000);
    const u=user?.role==='guest'?await auth.bindGuest(user,body.username,body.password,res):await auth.register(body.username,body.password);
    if(user?.role!=='guest')auth.issue(u,res);
    applyReferral(u);
    return send(201,{user:u});
   }
   if(path==='/api/login'&&req.method==='POST'){auth.rate(`login:${ip}`,30);const u=await auth.login(body.username??body.email,body.password);auth.issue(u,res);return send(200,{user:u});}
   if(path==='/api/logout'&&req.method==='POST'){auth.logout(req,res);for(const[r,c]of clients)if(!auth.current(c.req)){r.end();clients.delete(r);}return send(200,{ok:true});}
   if(path==='/health')return send(200,{ok:true});
   if(!path.startsWith('/api/')){
    if(req.method!=='GET')throw new AppError(405,'请求方法不支持');
    const file=Object.hasOwn(publicFiles,path)?publicFiles[path]:isAppRoute(path)?publicFiles['/']:null;if(!file)throw new AppError(404,'页面不存在');
    const asset=await loadStaticAsset(file[0]);
    const staticHeaders={...headers,'Cache-Control':'public, no-cache','ETag':asset.etag,'Content-Type':file[1]};
    if(etagMatches(req.headers['if-none-match'],asset.etag)){res.writeHead(304,staticHeaders);res.end();return;}
    res.writeHead(200,{...staticHeaders,'Content-Length':asset.data.length});res.end(asset.data);return;
   }
   if(!user)throw new AppError(401,'请先登录');
   if(path==='/api/password'&&req.method==='POST'){await auth.changePassword(user,body.oldPassword,body.newPassword);auth.issue(user,res);return send(200,{ok:true});}
   if(path==='/api/account/email/send-code'&&req.method==='POST'){
    if(user.role==='guest')throw new AppError(400,'请先绑定正式账号后再绑定邮箱');
    if(!mailer.configured)throw new AppError(503,'平台邮件服务暂未配置，请联系管理员');
    const email=String(body.email||'').trim().toLowerCase();
    if(!email||email.length>120||!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email))throw new AppError(400,'请输入有效的邮箱地址');
    const existing=store.userByEmail(email);
    if(existing&&existing.id!==user.id)throw new AppError(409,'该邮箱已被其他账号绑定');
    if(existing&&existing.id===user.id)throw new AppError(400,'当前账号已绑定此邮箱');
    auth.rate(`email-cool:${user.id}`,1,60000);
    auth.rate(`email-user:${user.id}`,5,3600000);
    auth.rate(`email-addr:${email}`,5,3600000);
    const code=String(randomInt(100000,1000000));
    const codeHash=createHash('sha256').update(`${user.id}:${email}:${code}`).digest('hex');
    const vid=store.createEmailVerification({userId:user.id,email,codeHash,expiresAt:Date.now()+10*60*1000});
    try{await mailer.sendVerificationEmail({to:email,code,username:user.username});}
    catch(err){store.consumeEmailVerification(vid);throw new AppError(502,`验证码发送失败，请稍后重试（${err.message}）`);}
    store.audit(user.id,'email-code-sent',email);
    return send(200,{ok:true,email,expiresInSeconds:600,cooldownSeconds:60});
   }
   if(path==='/api/account/email/verify'&&req.method==='POST'){
    if(user.role==='guest')throw new AppError(400,'请先绑定正式账号后再绑定邮箱');
    const email=String(body.email||'').trim().toLowerCase(),code=String(body.code||'').trim();
    if(!email||!/^\d{6}$/.test(code))throw new AppError(400,'请输入 6 位数字验证码');
    auth.rate(`email-verify:${user.id}`,20,3600000);
    const rec=store.latestEmailVerification(user.id,email);
    if(!rec||rec.expires_at<Date.now())throw new AppError(400,'验证码已过期或不存在，请重新发送');
    if(rec.attempts>=5){store.consumeEmailVerification(rec.id);throw new AppError(400,'验证码错误次数过多，请重新发送');}
    const expected=Buffer.from(rec.code_hash,'hex');
    const actual=createHash('sha256').update(`${user.id}:${email}:${code}`).digest();
    if(expected.length!==actual.length||!timingSafeEqual(expected,actual)){
     store.bumpEmailVerificationAttempt(rec.id);
     throw new AppError(400,'验证码不正确，请核对后重试');
    }
    const updated=store.tx(()=>{
     const other=store.userByEmail(email);
     if(other&&other.id!==user.id)throw new AppError(409,'该邮箱已被其他账号绑定');
     store.consumeEmailVerification(rec.id);
     const u=store.setUserEmail(user.id,email);
     store.audit(user.id,'email-bound',email);
     return u;
    });
    try{engine.tryGrantWechatBindTrial(user.id);}catch{}
    try{engine.referrals.tryFulfillActivation(engine,user.id);}catch{}
    if(engine.sub2api?.enabled){try{engine.sub2api.ensureUserLinked(updated,engine.payments.walletSummary(user.id));}catch{}}
    return send(200,{ok:true,user:updated});
   }
   if(path==='/api/account/email/unbind'&&req.method==='POST'){
    if(user.role==='guest')throw new AppError(400,'游客账号没有绑定邮箱');
    const updated=store.tx(()=>{
     const u=store.setUserEmail(user.id,null);
     store.audit(user.id,'email-unbound',user.id);
     return u;
    });
    return send(200,{ok:true,user:updated});
   }
   if(path==='/api/assistants'){
    if(req.method==='GET'){const a=store.assistants(user.id)[0];if(a&&!engine.runtimes.has(a.id))await engine.activate(a.id,user);return send(200,{assistants:engine.list(user.id),activeLimit:1});}
    throw new AppError(409,'默认助手已创建，不支持新增助手','SINGLE_ASSISTANT');
   }
   if(path==='/api/referrals/summary'){
    if(req.method!=='GET')throw new AppError(405,'请求方法不支持');
    const base=(publicUrl||`http://${req.headers.host}`).replace(/\/+$/,'');
    return send(200,engine.referrals.userSummary(user,base));
   }
   if(path==='/api/referrals/poster'){
    if(req.method!=='GET')throw new AppError(405,'请求方法不支持');
    if(user.role==='guest')throw new AppError(403,'请先绑定正式账号后再生成个人专属邀请海报','GUEST_BIND_REQUIRED');
    const base=(publicUrl||`http://${req.headers.host}`).replace(/\/+$/,'');
    const summary=engine.referrals.userSummary(user,base);
    const png=await renderPersonalInvitePoster({
     code:summary.code,
     inviteUrl:summary.inviteUrl,
     inviterName:user.username,
     config:summary.config,
    });
    const download=url.searchParams.get('download')==='1';
    res.writeHead(200,{
     ...headers,
     'Content-Type':'image/png',
     'Content-Length':png.length,
     'Cache-Control':'private, max-age=300',
     ...(download?{'Content-Disposition':`attachment; filename="clawbot-invite-${summary.code}.png"`}:{}),
    });
    res.end(png);
    return;
   }
   if(path==='/api/payments/summary'){
    if(req.method!=='GET')throw new AppError(405,'请求方法不支持');
    const overview=await engine.payments.userBillingOverview(user.id);
    const sub2api=engine.sub2api.getLiveState(user,overview.wallet);
    if(sub2api?.linked&&sub2api.reachable&&overview.wallet){
     overview.wallet={...overview.wallet,topupUsd:sub2api.balanceUsd,topupMicroUsd:sub2api.balanceMicroUsd,sub2apiLinked:true};
    }
    return send(200,{...overview,sub2api});
   }
   if(path==='/api/payments/sub2api'||path==='/api/payments/apikey'){
    if(req.method!=='GET')throw new AppError(405,'请求方法不支持');
    const rawWallet=engine.payments.walletSummary(user.id);
    const autoProvision=path==='/api/payments/apikey'||url.searchParams.get('autoProvision')==='1';
    if(autoProvision&&engine.sub2api.enabled&&user.role!=='guest'){
     const existingLink=engine.sub2api.getLink(user.id);
     const expectedTier=typeof engine.sub2api.effectiveTierFor==='function'?engine.sub2api.effectiveTierFor(user,rawWallet):null;
     if(!existingLink||(expectedTier&&existingLink.active_tier!==expectedTier)){
      try{engine.sub2api.ensureUserLinked(user,rawWallet,{forceSync:true});}catch{}
     }
    }
    const sub2api=engine.sub2api.getLiveState(user,rawWallet,{forceRefresh:url.searchParams.get('refresh')==='1'});
    const quota=engine.quotaForUser(user);
    const wallet=rawWallet&&sub2api?.linked&&sub2api.reachable?{...rawWallet,topupUsd:sub2api.balanceUsd,topupMicroUsd:sub2api.balanceMicroUsd,sub2apiLinked:true}:rawWallet;
    return send(200,{sub2api,quota,wallet,role:user.role,username:user.username});
   }
   if(path==='/api/payments/sub2api/rotate-key'||path==='/api/payments/apikey/rotate'){
    if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
    if(user.role==='guest')throw new AppError(403,'游客账号请先绑定正式账号后再管理 API Key','GUEST_BIND_REQUIRED');
    if(!engine.sub2api.enabled)throw new AppError(503,'外部 API Key 通道尚未启用');
    auth.rate(`sub2api-rotate:${user.id}`,10,3600000);
    const rawWallet=engine.payments.walletSummary(user.id);
    const sub2api=engine.sub2api.rotateManagedKey(user,body.kind==='balance'?'balance':'ext_sub',rawWallet);
    const quota=engine.quotaForUser(user);
    const wallet=rawWallet&&sub2api?.linked&&sub2api.reachable?{...rawWallet,topupUsd:sub2api.balanceUsd,topupMicroUsd:sub2api.balanceMicroUsd,sub2apiLinked:true}:rawWallet;
    return send(200,{ok:true,sub2api,quota,wallet});
   }
   if(path==='/api/payments/sub2api/provision'){
    if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
    if(user.role==='guest')throw new AppError(403,'游客账号请先绑定正式账号后再开通 Sub2API 互通','GUEST_BIND_REQUIRED');
    if(!engine.sub2api.enabled)throw new AppError(503,'Sub2API 额度互通尚未启用');
    auth.rate(`sub2api-provision:${user.id}`,10,60000);
    const wallet=engine.payments.walletSummary(user.id);
    engine.sub2api.ensureUserLinked(user,wallet,{forceSync:true});
    return send(200,{ok:true,sub2api:engine.sub2api.getLiveState(user,wallet,{forceRefresh:true})});
   }
   if(path==='/api/payments/sub2api/bind-key'){
    if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
    auth.rate(`sub2api-bind:${user.id}`,10,3600000);
    const wallet=engine.payments.walletSummary(user.id);
    const sub2api=engine.sub2api.bindByExistingApiKey(user,body.apiKey,wallet);
    for(const a of store.assistants(user.id))engine.publish(a.id,'assistant',engine.snapshot(a.id));
    return send(200,{ok:true,sub2api});
   }
   if(path==='/api/payments/orders'){
    if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
    auth.rate(`payment-create:${user.id}`,20,60000);
    return send(201,await engine.payments.createOrder(user,{planId:body.planId,isMobile:Boolean(body.isMobile)}));
   }
   if(path==='/api/payments/redeem'){
    if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
    auth.rate(`redeem-ip:${ip}`,20,3600000);
    auth.rate(`redeem-user:${user.id}`,20,3600000);
    return send(200,engine.payments.redeemCode(user,body.code,{source:'web'}));
   }
   const orderMatch=path.match(/^\/api\/payments\/orders\/([A-Za-z0-9_-]+)(?:\/(cancel))?$/);
   if(orderMatch){
    const[,orderId,op]=orderMatch;
    if(op==='cancel'){
     if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
     auth.rate(`payment-cancel:${user.id}`,30,60000);
     return send(200,await engine.payments.cancelOrder(orderId,user.id));
    }
    if(req.method!=='GET')throw new AppError(405,'请求方法不支持');
    auth.rate(`payment-poll:${user.id}`,120,60000);
    return send(200,await engine.payments.syncOrder(orderId,{userId:user.id,syncUpstream:url.searchParams.get('sync')!=='0'}));
   }
   if(path.startsWith('/api/admin/')){
    if(user.role!=='admin')throw new AppError(403,'需要管理员权限');
    if(path==='/api/admin/notices'){
     if(req.method==='GET'){const limit=url.searchParams.get('limit');return send(200,{notices:engine.ops.listNotices({limit:limit?Number(limit):30})});}
     if(req.method==='POST'){auth.rate(`admin-notice:${user.id}`,30,60000);const result=engine.ops.sendNotice(engine,user,body);return send(result.duplicate?200:201,result);}
     throw new AppError(405,'请求方法不支持');
    }
    const imageMatch=path.match(/^\/api\/admin\/notices\/images\/([a-f0-9-]+)$/);
    if(imageMatch){
     if(req.method!=='GET')throw new AppError(405,'图片资源只读');
     const meta=engine.ops.getImageMeta(imageMatch[1]);if(!meta)throw new AppError(404,'图片不存在');
     const wantPreview=url.searchParams.get('preview')==='1';
     const imgEtag=`"ops-${meta.id}${wantPreview?'-p720':''}"`;
     if(etagMatches(req.headers['if-none-match'],imgEtag)){
      res.writeHead(304,{...headers,'Cache-Control':'private, max-age=86400, immutable','ETag':imgEtag});
      res.end();return;
     }
     let outBytes,outMime=meta.mime;
     if(wantPreview){
      const previewDir=join(dir,'preview-cache');
      const resObj=await getOrBuildPreview(previewDir,`ops_${meta.id}`,async()=>({bytes:await engine.ops.readImage(meta.id),mime:meta.mime}));
      if(resObj){outBytes=resObj.bytes;outMime=resObj.mime;}
     }
     if(!outBytes)outBytes=await engine.ops.readImage(meta.id);
     res.writeHead(200,{
      ...headers,
      'Cache-Control':'private, max-age=86400, immutable',
      'ETag':imgEtag,
      'Content-Disposition':`inline; filename*=UTF-8''${encodeURIComponent(meta.name.toWellFormed())}`,
      'Content-Type':outMime,
      'Content-Length':outBytes.length,
     });
     res.end(outBytes);return;
    }
    const noticeMatch=path.match(/^\/api\/admin\/notices\/([a-f0-9-]+)$/);
    if(noticeMatch){
     if(req.method!=='GET')throw new AppError(405,'站内信记录只读');
     return send(200,{notice:engine.ops.getNotice(noticeMatch[1])});
    }
    const modelGrantMatch=path.match(/^\/api\/admin\/users\/([a-f0-9-]+)\/model-switch$/);
    if(modelGrantMatch){
     if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
     const targetUser=store.user(modelGrantMatch[1]);if(!targetUser)throw new AppError(404,'用户不存在');
     const enabled=body.reset?null:Boolean(body.enabled);
     const expiresAt=body.expiresAt||null;
     setUserModelSwitchAccess(store,targetUser.id,enabled,{expiresAt,reset:Boolean(body.reset)});
     store.audit(user.id,'model-switch-access',`${targetUser.id}:${body.reset?'reset':enabled?('on'+(expiresAt?`@${expiresAt}`:'')):'off'}`);
     const allowedNow=canSwitchModel(store,targetUser);
     for(const a of store.assistants(targetUser.id)){const rt=engine.runtimes.get(a.id);if(!allowedNow&&rt?.harness){rt.harness.setModel?.(defaultModel(harnessKindFor(rt,store,a.id)));rt.harness.setReasoningEffort?.(defaultReasoningEffort());}engine.publish(a.id,'assistant',engine.snapshot(a.id));}
     return send(200,{ok:true,userId:targetUser.id,canSwitchModel:allowedNow});
    }
    const harnessMatch=path.match(/^\/api\/admin\/users\/([a-f0-9-]+)\/harness$/);
    if(harnessMatch){
     if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
     const targetUser=store.user(harnessMatch[1]);if(!targetUser)throw new AppError(404,'用户不存在');
     const target=body.reset?'default':body.harness;
     const result=await engine.switchUserHarness(targetUser.id,target);
     store.audit(user.id,'user-harness',`${targetUser.id}:${result.override||'default'}`);
     return send(200,{ok:true,...result,assistants:engine.list(targetUser.id)});
    }
    if(path==='/api/admin/payments/overview'){
     if(req.method!=='GET')throw new AppError(405,'请求方法不支持');
     const limit=url.searchParams.get('limit');
     return send(200,engine.payments.adminOverview({limit:limit?Number(limit):30}));
    }
    if(path==='/api/admin/payments/config'){
     if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
     const overview=engine.payments.adminUpdateConfig(user,body);
     for(const a of store.assistants())engine.publish(a.id,'assistant',engine.snapshot(a.id));
     return send(200,overview);
    }
    if(path==='/api/admin/payments/xianyu'){
     if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
     return send(200,{xianyu:engine.payments.adminUpdateXianyuConfig(user,body)});
    }
    if(path==='/api/admin/payments/redeem-codes'){
     if(req.method!=='GET')throw new AppError(405,'请求方法不支持');
     return send(200,engine.payments.adminListRedeemCodes({status:url.searchParams.get('status')||'',batchId:url.searchParams.get('batchId')||'',limit:url.searchParams.get('limit')?Number(url.searchParams.get('limit')):50}));
    }
    if(path==='/api/admin/payments/redeem-codes/batch'){
     if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
     auth.rate(`admin-redeem-batch:${user.id}`,30,60000);
     return send(201,engine.payments.adminGenerateRedeemBatch(user,body));
    }
    const revokeMatch=path.match(/^\/api\/admin\/payments\/redeem-codes\/([a-f0-9-]+)\/revoke$/);
    if(revokeMatch){
     if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
     return send(200,engine.payments.adminRevokeRedeemCode(user,revokeMatch[1]));
    }
    const walletAdjMatch=path.match(/^\/api\/admin\/payments\/users\/([a-f0-9-]+)\/adjust$/);
    if(walletAdjMatch){
     if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
     const result=engine.payments.adminAdjustWallet(user,walletAdjMatch[1],body);
     if(engine.sub2api?.enabled){
      try{
       const targetU=store.user(walletAdjMatch[1]);
       if(targetU&&targetU.role!=='guest'){
        engine.sub2api.ensureUserLinked(targetU,result.wallet,{forceSync:true});
        const deltaTopup=Number(body.topupUsd)||0;
        if(deltaTopup>0){
         engine.sub2api.syncCreditBalance(targetU,{addUsd:deltaTopup,refId:`admin-adj:${Date.now()}:${targetU.id}`,note:body.note||'管理员赠送余额',wallet:result.wallet});
        }
       }
      }catch{}
     }
     for(const a of store.assistants(walletAdjMatch[1]))engine.publish(a.id,'assistant',engine.snapshot(a.id));
     return send(200,result);
    }
    if(path==='/api/admin/botmux/bindings'){
     if(req.method==='GET')return send(200,{bindings:engine.botmuxBilling.listBindings(url.searchParams.get('larkAppId')||null)});
     if(req.method==='POST'){
      if(body.action==='delete')return send(200,engine.botmuxBilling.deleteBinding({larkAppId:body.larkAppId,callerOpenId:body.callerOpenId}));
      return send(200,{binding:engine.botmuxBilling.upsertBinding({larkAppId:body.larkAppId,callerOpenId:body.callerOpenId,userId:body.userId,username:body.username,displayName:body.displayName,enabled:body.enabled!==false})});
     }
     throw new AppError(405,'请求方法不支持');
    }
    if(req.method!=='GET')throw new AppError(405,'管理员视图只读');
    if(path==='/api/admin/users')return send(200,{users:engine.adminUsers()});
    if(path==='/api/admin/dashboard')return send(200,buildAdminDashboard(engine));
    if(path==='/api/admin/feedbacks')return send(200,{feedbacks:store.listFeedbacks({limit:Number(url.searchParams.get('limit'))||50}),total:store.feedbackCount()});
    const match=path.match(/^\/api\/admin\/users\/([a-f0-9-]+)\/assistants$/);
    if(match){store.audit(user.id,'view-user',match[1]);return send(200,{user:store.user(match[1]),assistants:engine.list(match[1])});}
    throw new AppError(404,'接口不存在');
   }
   const match=path.match(/^\/api\/assistants\/([a-f0-9-]+)(?:\/(.+))?$/);if(!match)throw new AppError(404,'接口不存在');
   const[,id,action='']=match,a=store.owned(id,user,req.method==='GET'),readOnly=a.user_id!==user.id;
   if(action==='organizer'){
    if(readOnly)throw new AppError(403,'只能管理自己的待办和收藏');
    auth.rate(`organizer:${user.id}`,120,60000);
    const request=req.method==='GET'?{kind:url.searchParams.get('kind'),action:'list',filter:url.searchParams.get('filter')||undefined,q:url.searchParams.get('q')||undefined,tag:url.searchParams.get('tag')||undefined,page:Number(url.searchParams.get('page')||1)}:body;
    const result=engine.organizer.request(id,request);engine.publish(id,'organizer',{});return send(200,result);
   }
   if(['history/search','history/context','notifications'].includes(action)){
    if(readOnly)throw new AppError(403,'只能查看或设置自己的助手');
    if(action==='notifications'){
     if(req.method==='GET')return send(200,notificationPreferences(store,id));
     const result=updateNotifications(store,id,body);store.audit(user.id,'notifications',id);engine.deliver(id);return send(200,result);
    }
    if(req.method!=='GET')throw new AppError(405,'历史查询只读');
    auth.rate(`search:${user.id}`,60,60000);
    return send(200,action==='history/search'?searchMessages(store,id,{q:url.searchParams.get('q'),before:Number(url.searchParams.get('before')||Number.MAX_SAFE_INTEGER)}):messageContext(store,id,Number(url.searchParams.get('seq'))));
   }
   if(action==='schedules/preview'){
    if(readOnly)throw new AppError(403,'只能管理自己的自动任务');
    if(req.method!=='POST')throw new AppError(405,'请提交时间规则');
    const now=Date.now(),spec=normalizeSchedule(body.spec,now),times=[];let after=now;
    for(let i=0;i<3;i++){const next=nextSchedule(spec,after,now);if(next===null)break;times.push(next);if(spec.type==='once')break;after=next;}
    return send(200,{spec,times});
   }
   if(action==='schedules'||action.startsWith('schedules/')){
    if(readOnly)throw new AppError(403,'只能管理自己的自动任务');
    if(action!=='schedules'){const m=action.match(/^schedules\/([a-f0-9-]+)\/runs$/);if(!m||req.method!=='GET')throw new AppError(404,'接口不存在');return send(200,engine.schedules.history(id,m[1],{before:Number(url.searchParams.get('before')||Number.MAX_SAFE_INTEGER)}));}
    if(req.method==='GET')return send(200,engine.schedules.request(id,{action:'list'}));
    auth.rate(`schedule:${user.id}`,60,60000);
    return send(200,engine.requestSchedule(id,body));
   }
   if(action==='webhooks'||action.startsWith('webhooks/')){
    if(readOnly)throw new AppError(403,'只能管理自己的 Webhook');
    const baseUrl=(publicUrl||`http://${req.headers.host}`).replace(/\/+$/,'');
    if(action==='webhooks'){
     if(req.method==='GET'){const limit=url.searchParams.get('limit');return send(200,{...engine.webhooks.list(id,{limit:limit?Number(limit):30}),publicBaseUrl:baseUrl});}
     if(req.method==='POST'){auth.rate(`webhook-mgmt:${user.id}`,30,60000);return send(201,engine.webhooks.create(id,body,{publicUrl:baseUrl,actorId:user.id}));}
     throw new AppError(405,'请求方法不支持');
    }
    const wm=action.match(/^webhooks\/([a-f0-9-]+)\/(update|rotate|delete|test)$/);
    if(!wm)throw new AppError(404,'接口不存在');
    if(req.method!=='POST')throw new AppError(405,'请求方法不支持');
    const[,wid,op]=wm;
    if(op==='update'){auth.rate(`webhook-mgmt:${user.id}`,60,60000);return send(200,engine.webhooks.update(id,wid,body,{actorId:user.id}));}
    if(op==='rotate'){auth.rate(`webhook-mgmt:${user.id}`,30,60000);return send(200,engine.webhooks.rotate(id,wid,{publicUrl:baseUrl,actorId:user.id}));}
    if(op==='delete'){auth.rate(`webhook-mgmt:${user.id}`,30,60000);return send(200,engine.webhooks.remove(id,wid,{actorId:user.id}));}
    if(op==='test'){
     auth.rate(`webhook-test:${user.id}`,10,60000);
     const hook=engine.webhooks.getOwned(id,wid);
     const result=await engine.webhooks.dispatch(engine,hook,{title:'连通性测试',text:'这是一条来自 Webhook 管理页的测试推送，收到即表示图文推送通道正常。'},{sourceIp:ip});
     return send(200,result);
    }
   }
   const workspace=join(dir,'assistants',id,'harness','workspace');
   if(action==='files'){
    if(req.method!=='GET')throw new AppError(405,'文件目录只读');
    if(readOnly)store.audit(user.id,'view-workspace',id);
    return send(200,await listWorkspace(workspace,url.searchParams.get('path')||'',Number(url.searchParams.get('offset')||0),url.searchParams.get('memory')==='1'));
   }
   if(action==='files/preview'||action==='files/download'||action==='files/image'){
    if(req.method!=='GET')throw new AppError(405,'文件只读');
    const filePath=url.searchParams.get('path')||'';
    if(readOnly)store.audit(user.id,'view-workspace-file',id);
    if(action==='files/preview')return send(200,await previewWorkspaceFile(workspace,filePath));
    const {file,stat,name}=await openWorkspaceFile(workspace,filePath);
    let contentType='application/octet-stream';
    if(action==='files/image'){
     try{if(stat.size>20*1024*1024)throw new AppError(413,'图片过大，请下载查看');const bytes=Buffer.alloc(32),part=await file.read(bytes,0,32,0);const description=describeMedia(bytes.subarray(0,part.bytesRead),name);if(description.kind!=='image')throw new AppError(400,'此文件不是可预览图片');contentType=description.mime;}catch(e){await file.close();throw e;}
     const wantPreview=url.searchParams.get('preview')==='1';
     const wsKey=createHash('sha256').update(`${id}:${filePath}:${stat.size}:${stat.mtimeMs}`).digest('hex').slice(0,24);
     const wsEtag=`"ws-${wsKey}${wantPreview?'-p720':''}"`;
     if(etagMatches(req.headers['if-none-match'],wsEtag)){
      await file.close();
      res.writeHead(304,{...headers,'Cache-Control':'private, no-cache','ETag':wsEtag});
      res.end();return;
     }
     if(wantPreview&&stat.size>48*1024&&contentType!=='image/gif'){
      const previewDir=join(dir,'preview-cache');
      const resObj=await getOrBuildPreview(previewDir,`ws_${wsKey}`,async()=>{
       const buf=Buffer.alloc(stat.size);
       let off=0;
       while(off<stat.size){const r=await file.read(buf,off,stat.size-off,off);if(!r.bytesRead)break;off+=r.bytesRead;}
       return {bytes:off===stat.size?buf:buf.subarray(0,off),mime:contentType};
      });
      await file.close();
      if(resObj){
       res.writeHead(200,{...headers,'Cache-Control':'private, no-cache','ETag':wsEtag,'Content-Type':resObj.mime,'Content-Length':resObj.bytes.length,'Content-Disposition':`inline; filename*=UTF-8''${encodeURIComponent(name.toWellFormed()).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))}`});
       res.end(resObj.bytes);return;
      }
      return send(404,{error:'图片不可预览'});
     }
     res.writeHead(200,{...headers,'Cache-Control':'private, no-cache','ETag':wsEtag,'Content-Type':contentType,'Content-Length':stat.size,'Content-Disposition':`inline; filename*=UTF-8''${encodeURIComponent(name.toWellFormed()).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))}`});
     if(!stat.size){await file.close();res.end();return;}
     const stream=file.createReadStream({start:0,end:stat.size-1});stream.on('error',()=>res.destroy());res.on('close',()=>stream.destroy());stream.pipe(res);return;
    }
    res.writeHead(200,{...headers,'Content-Type':contentType,'Content-Length':stat.size,'Content-Disposition':`${action==='files/image'?'inline':'attachment'}; filename*=UTF-8''${encodeURIComponent(name.toWellFormed()).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))}`});
    if(!stat.size){await file.close();res.end();return;}
    const stream=file.createReadStream({start:0,end:stat.size-1});stream.on('error',()=>res.destroy());res.on('close',()=>stream.destroy());stream.pipe(res);return;
   }
   if(action==='memory/save'||action==='memory/delete'){
    if(req.method!=='POST')throw new AppError(405,'请使用保存或删除操作');
    auth.rate(`memory:${user.id}`,60,60000);
    const result=await changeMemory(workspace,join(dir,'assistants',id,'harness','memory-history'),{path:body.path,content:body.content,version:body.version,remove:action==='memory/delete'});
    store.audit(user.id,action,id);return send(200,result);
   }
   if(req.method==='GET'){
    if(action==='')return send(200,{assistant:engine.snapshot(id),readOnly});
    if(action==='usage'){
      const runtime=engine.runtimes.get(id);
      const owner=store.user(a.user_id);
      const tierAccess=resolveUserTierAccess(engine,store,a.user_id);
      const currentModel=assistantModel(store,id,runtime,tierAccess);
      const quota=engine.quotaForUser(owner);
      const rawWallet=engine.payments.walletSummary(a.user_id);
      const wallet=rawWallet&&quota?.sub2apiLinked?{...rawWallet,topupUsd:quota.topupUsd,topupMicroUsd:quota.topupMicroUsd}:rawWallet;
      return send(200,{
        currentModel,
        currentPricing:modelPricing(currentModel),
        usage:engine.assistantCreditsFor?engine.assistantCreditsFor(id):summarizeAssistantCredits(store.db,id),
        quota,
        weeklyQuota:quota,
        wallet,
        plans:engine.payments.plansWithPolicy(),
        suggestedPlans:SUGGESTED_PLANS,
      });
    }
    if(action==='models'){
      if(readOnly)throw new AppError(403,'只读模式不能修改模型');
      if(!canSwitchModel(store,user)){
        const msg=modelSwitchPolicy()==='registered'&&user.role==='guest'?'游客账号暂不支持切换模型，请先绑定正式账号':'当前账号暂未开放模型切换权限';
        throw new AppError(403,msg,'MODEL_SWITCH_FORBIDDEN');
      }
      const runtime=engine.runtimes.get(id);
      const tierAccess=resolveUserTierAccess(engine,store,a.user_id);
      const current=assistantModel(store,id,runtime,tierAccess);
      const models=(await listHarnessModels(engine,id,{forceRefresh:url.searchParams.get('refresh')==='1'})).map(m=>{
        const pricing=modelPricing(m.id);
        const locked=!canTierUseModel(tierAccess.tier,m.id,{exempt:tierAccess.exempt});
        return {...m,...pricing,locked};
      });
      return send(200,{current,currentPricing:modelPricing(current),defaultModel:defaultModel(harnessKindFor(runtime,store,id)),userTier:tierAccess.tier,exempt:tierAccess.exempt,models});
    }
    if(action.startsWith('attachments/')){
      const mediaId=action.slice('attachments/'.length);
      if(!MEDIA_ID.test(mediaId))throw new AppError(404,'附件不存在');
      const attachment=store.attachment(id,mediaId);
      if(!attachment||attachment.error)throw new AppError(404,'附件不存在或下载失败');
      const wantDownload=url.searchParams.get('download')==='1';
      const wantPreview=!wantDownload&&url.searchParams.get('preview')==='1';
      const attEtag=`"att-${id.slice(0,8)}-${mediaId}${wantPreview?'-p720':wantDownload?'-dl':''}"`;
      if(readOnly)store.audit(user.id,'view-attachment',id);
      if(etagMatches(req.headers['if-none-match'],attEtag)){
       res.writeHead(304,{...headers,'Cache-Control':'private, max-age=86400, immutable','ETag':attEtag});
       res.end();return;
      }
      const loadOriginal=async()=>{
       const runtime=await engine.runtime(a);
       let raw;try{raw=await engine.readAttachment(id,attachment,runtime);}catch{throw new AppError(404,'附件文件已不可用');}
       const desc=describeMedia(raw,attachment.name);
       return {bytes:raw,mime:desc.mime,kind:desc.kind};
      };
      let outBytes,outMime,inline;
      if(wantPreview&&(attachment.kind==='image'||String(attachment.mime||'').startsWith('image/'))){
       const previewDir=join(dir,'preview-cache');
       const resObj=await getOrBuildPreview(previewDir,`${id}_${mediaId}`,async()=>{
        const orig=await loadOriginal();
        return orig.kind==='image'?orig:null;
       });
       if(resObj){outBytes=resObj.bytes;outMime=resObj.mime;inline=true;}
      }
      if(!outBytes){
       const orig=await loadOriginal();
       inline=orig.kind==='image'&&!wantDownload;
       outBytes=orig.bytes;
       outMime=inline?orig.mime:'application/octet-stream';
      }
      res.writeHead(200,{
       ...headers,
       'Cache-Control':'private, max-age=86400, immutable',
       'ETag':attEtag,
       'Content-Disposition':`${inline?'inline':'attachment'}; filename*=UTF-8''${encodeURIComponent(attachment.name.toWellFormed())}`,
       'Content-Type':outMime,
       'Content-Length':outBytes.length,
      });
      res.end(outBytes);return;
    }
    if(action==='messages'){
      const before=Number(url.searchParams.get('before')||Number.MAX_SAFE_INTEGER),limit=Number(url.searchParams.get('limit')||100);
      if(!Number.isSafeInteger(before)||before<1||!Number.isInteger(limit)||limit<1||limit>200)throw new AppError(400,'分页参数无效');
      if(readOnly)store.audit(user.id,'view-history',id);
      const messages=store.messages(id,{before,limit});return send(200,{messages,hasMore:messages.length===limit});
    }
    if(action==='events'){
      if([...clients.values()].filter(c=>c.userId===user.id).length>=20)throw new AppError(429,'打开的实时页面过多');
      const afterRaw=url.searchParams.get('after');
      const afterSeq=afterRaw!==null&&afterRaw!==''?Number(afterRaw):null;
      const useIncremental=afterSeq!==null&&Number.isSafeInteger(afterSeq)&&afterSeq>=0;
      res.writeHead(200,{...headers,'Content-Type':'text/event-stream',Connection:'keep-alive','X-Accel-Buffering':'no'});
      clients.set(res,{req,userId:user.id,assistantId:id});req.on('close',()=>clients.delete(res));
      const initialMessages=useIncremental?store.messagesAfter(id,{after:afterSeq}):store.messages(id);
      sendEvent(res,'snapshot',{assistant:engine.snapshot(id),messages:initialMessages,readOnly});return;
    }
    throw new AppError(404,'接口不存在');
   }
   if(action==='activate'||action==='deactivate')throw new AppError(410,'默认助手无需激活或停止，请使用微信连接管理');
   if(action==='rename'){store.rename(id,user,body.name);return send(200,{assistant:engine.snapshot(id)});}
   if(action==='messages'){auth.rate(`message:${user.id}`,120,60000);return send(202,await engine.submit(id,body.text,'web',body.requestId,body.attachments));}
   if(action==='interrupt'){await engine.interrupt(id);return send(200,{assistant:engine.snapshot(id)});}
   if(action==='model'){if(!canSwitchModel(store,user)){const msg=modelSwitchPolicy()==='registered'&&user.role==='guest'?'游客账号暂不支持切换模型，请先绑定正式账号':'当前账号暂未开放模型切换权限';throw new AppError(403,msg,'MODEL_SWITCH_FORBIDDEN');}auth.rate(`model:${user.id}`,30,60000);return send(200,await switchAssistantModel(engine,id,body.model));}
   if(action==='effort'){if(!canSwitchModel(store,user)){const msg=modelSwitchPolicy()==='registered'&&user.role==='guest'?'游客账号暂不支持切换思考强度，请先绑定正式账号':'当前账号暂未开放思考强度切换权限';throw new AppError(403,msg,'MODEL_SWITCH_FORBIDDEN');}auth.rate(`effort:${user.id}`,30,60000);return send(200,switchAssistantEffort(engine,id,body.effort));}
   if(action==='new-session'){auth.rate(`new-session:${user.id}`,30,60000);return send(200,await engine.resetSession(id));}
   if(action.startsWith('channel/'))return send(200,{assistant:await engine.channelCommand(id,action.slice(8),body)});
   throw new AppError(404,'接口不存在');
  }catch(error){if(!res.headersSent)send(error.status||400,{error:error.message,code:error.code||'ERROR',details:error.details});else res.end();}
 });
 return{server,store,auth,engine,downloads,async close(){closing=true;engine.sub2api?.stopExternalQuotaGuard?.();await mailNotifications?.close();clearInterval(heartbeat);clearInterval(cleanup);for(const res of clients.keys())res.end();clients.clear();await new Promise(resolveClose=>server.close(resolveClose));await engine.close();await cleaning;await downloads.close();store.close();}};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const port=Number(process.env.PLATFORM_PORT||3211);if(!Number.isInteger(port)||port<1||port>65535)throw new Error('PLATFORM_PORT 无效');
 const app=await createPlatform();app.server.listen(port,process.env.PLATFORM_HOST||'127.0.0.1',()=>console.log(`ClawBot Platform → http://127.0.0.1:${port}`));
 let closing=false;for(const signal of ['SIGTERM','SIGINT'])process.on(signal,async()=>{if(closing)return;closing=true;await app.close();});
}
