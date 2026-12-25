import { scrypt, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { AppError } from './store.js';
const GUEST_AGE=30*86400;
const derive=promisify(scrypt), digest=token=>createHash('sha256').update(token).digest('hex');
const EMAIL_RE=/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export function normalizeEmail(raw,{whitelist=process.env.PLATFORM_REGISTRATION_EMAIL_SUFFIX_WHITELIST}={}){
  const email=String(raw||'').trim().toLowerCase();
  if(!email||email.length>120||!EMAIL_RE.test(email))throw new AppError(400,'请输入有效的邮箱地址');
  if(whitelist&&String(whitelist).trim()){
    const allowed=String(whitelist).split(/[\s,;]+/).map(s=>s.trim().toLowerCase().replace(/^@/,'')).filter(Boolean);
    const domain=email.slice(email.lastIndexOf('@')+1);
    if(allowed.length&&!allowed.includes(domain))throw new AppError(400,`当前仅支持以下邮箱后缀注册：${allowed.map(d=>'@'+d).join('、')}`);
  }
  return email;
}
export async function hashPassword(password){
  if(typeof password!=='string'||password.length<10||password.length>128)throw new AppError(400,'密码须为 10–128 个字符');
  const salt=randomBytes(16).toString('hex'),hash=await derive(password,salt,64);return `${salt}:${hash.toString('hex')}`;
}
export async function verifyPassword(password,saved){
  if(typeof password!=='string'||password.length>128)return false;
  const [salt,hex]=saved.split(':'),hash=await derive(password,salt,64),wanted=Buffer.from(hex,'hex');return wanted.length===hash.length&&timingSafeEqual(hash,wanted);
}
export class Auth {
  constructor(store,{secure=false}={}){this.store=store;this.secure=secure;this.attempts=new Map();}
  rate(key,limit=15,window=600000){const now=Date.now(),record=this.attempts.get(key);if(!record||record.until<now){this.attempts.set(key,{n:1,until:now+window});}else if(++record.n>limit)throw new AppError(429,'操作过于频繁，请稍后重试');if(this.attempts.size>10000)for(const[k,v]of this.attempts)if(v.until<now)this.attempts.delete(k);}
  async register(username,password,role='user'){
    if(typeof username!=='string'||! /^[a-zA-Z0-9_.-]{3,32}$/.test(username))throw new AppError(400,'用户名须为 3–32 位字母、数字、下划线、点或短横线');
    if(this.store.userByName(username))throw new AppError(409,'此用户名已注册');
    return this.store.addUser(username,await hashPassword(password),role);
  }
  async registerWithEmail(email,password,{role='user',onBeforeCommit}={}){
    const clean=normalizeEmail(email);
    const hash=await hashPassword(password);
    return this.store.tx(()=>{
      if(this.store.userByEmail(clean)||this.store.userByName(clean))throw new AppError(409,'该邮箱已注册，请直接登录');
      if(onBeforeCommit)onBeforeCommit();
      const created=this.store.addUser(clean,hash,role,{email:clean});
      this.store.audit(created.id,'email-registered',clean);
      return created;
    });
  }
  async login(identifier,password){
    const raw=typeof identifier==='string'?identifier.trim():'';
    let u=raw?this.store.userByName(raw):null;
    if(!u&&raw.includes('@'))u=this.store.userByEmail(raw.toLowerCase());
    const dummy='00000000000000000000000000000000:'+ '00'.repeat(64);
    const valid=await verifyPassword(password,u?.role==='guest'?dummy:u?.password_hash||dummy);
    if(!u||u.role==='guest'||!valid)throw new AppError(401,'邮箱/用户名或密码错误');return this.store.user(u.id);
  }
  session(user){const token=randomBytes(32).toString('hex'),age=user.role==='guest'?GUEST_AGE:604800;this.store.db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(digest(token),user.id,Date.now()+age*1000);this.store.db.prepare('DELETE FROM sessions WHERE expires_at<?').run(Date.now());return {token,age};}
  issue(user,res){const {token,age}=this.session(user);res.setHeader('Set-Cookie',user.role==='guest'?[this.cookie(token,age),this.cookie(token,age,'wxplatform_guest')]:this.cookie(token,age));return token;}
  cookie(token,age=604800,name='wxplatform'){return `${name}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${token?age:0}${this.secure?'; Secure':''}`;}
  token(req,name='wxplatform'){const match=(req.headers.cookie||'').match(new RegExp('(?:^|;\\s*)'+name+'=([a-f0-9]{64})(?:;|$)'));return match?.[1];}
  existingGuest(req,res){
    const token=this.token(req,'wxplatform_guest'),row=token&&this.store.db.prepare("SELECT s.expires_at,u.id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires_at>? AND u.role='guest'").get(digest(token),Date.now());
    if(!row)return null;
    if(res)res.setHeader('Set-Cookie',this.cookie(token,Math.max(1,Math.floor((row.expires_at-Date.now())/1000))));
    return this.store.user(row.id);
  }
  guest(req,res){
    const current=this.current(req);if(current)return current;
    const token=this.token(req,'wxplatform_guest'),row=token&&this.store.db.prepare("SELECT s.expires_at,u.id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires_at>? AND u.role='guest'").get(digest(token),Date.now());
    if(row){res.setHeader('Set-Cookie',this.cookie(token,Math.max(1,Math.floor((row.expires_at-Date.now())/1000))));return this.store.user(row.id);}
    this.rate(`guest:${req.socket.remoteAddress||'unknown'}`,60,3600000);
    const user=this.store.addUser('guest-'+randomBytes(10).toString('hex'),'','guest');this.issue(user,res);return user;
  }
  async bindGuest(user,username,password,res){
    if(typeof username!=='string'||!/^[a-zA-Z0-9_.-]{3,32}$/.test(username))throw new AppError(400,'用户名须为 3–32 位字母、数字、下划线、点或短横线');
    const hash=await hashPassword(password);
    const result=this.store.tx(()=>{
      if(this.store.user(user.id)?.role!=='guest')throw new AppError(409,'游客空间已绑定账号，请使用该账号登录');
      if(this.store.userByName(username))throw new AppError(409,'此用户名已注册；请换一个用户名绑定，或登录已有账号（不会合并游客资料）');
      this.store.db.prepare("UPDATE users SET username=?,password_hash=?,role='user' WHERE id=? AND role='guest'").run(username,hash,user.id);
      this.store.db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
      const upgraded=this.store.user(user.id),session=this.session(upgraded);
      this.store.consumeGuestBindTokensForUser(user.id);this.store.audit(user.id,'guest-account-bound',user.id);return {user:upgraded,...session};
    });
    res.setHeader('Set-Cookie',[this.cookie(result.token,result.age),this.cookie('',0,'wxplatform_guest')]);return result.user;
  }
  async bindGuestByToken(token,username,password,res){
    if(typeof username!=='string'||!/^[a-zA-Z0-9_.-]{3,32}$/.test(username))throw new AppError(400,'用户名须为 3–32 位字母、数字、下划线、点或短横线');
    const hash=await hashPassword(password);
    const result=this.store.tx(()=>{
      const info=this.store.inspectGuestBindToken(token);
      if(!info)throw new AppError(400,'专属绑定链接已失效或已被使用，请在微信发送 /account 获取新链接');
      if(this.store.userByName(username))throw new AppError(409,'此用户名已注册；请换一个用户名绑定');
      const changed=this.store.db.prepare("UPDATE users SET username=?,password_hash=?,role='user' WHERE id=? AND role='guest'").run(username,hash,info.userId);
      if(!changed.changes)throw new AppError(409,'该游客空间已绑定账号，请直接登录');
      this.store.db.prepare('DELETE FROM sessions WHERE user_id=?').run(info.userId);
      this.store.consumeGuestBindTokensForUser(info.userId);
      const upgraded=this.store.user(info.userId),session=this.session(upgraded);
      this.store.audit(info.userId,'guest-account-bound-token',info.assistantId);
      return {user:upgraded,...session};
    });
    res.setHeader('Set-Cookie',[this.cookie(result.token,result.age),this.cookie('',0,'wxplatform_guest')]);return result.user;
  }
  async bindGuestWithEmail(user,email,password,res,{onBeforeCommit}={}){
    const clean=normalizeEmail(email);
    const hash=await hashPassword(password);
    const ts=new Date().toISOString();
    const result=this.store.tx(()=>{
      if(this.store.user(user.id)?.role!=='guest')throw new AppError(409,'游客空间已绑定账号，请使用该账号登录');
      if(this.store.userByEmail(clean)||this.store.userByName(clean))throw new AppError(409,'该邮箱已注册；请换一个邮箱绑定，或直接登录已有账号（不会合并游客资料）');
      if(onBeforeCommit)onBeforeCommit();
      this.store.db.prepare("UPDATE users SET username=?,password_hash=?,role='user',email=?,email_verified_at=? WHERE id=? AND role='guest'").run(clean,hash,clean,ts,user.id);
      this.store.db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
      const upgraded=this.store.user(user.id),session=this.session(upgraded);
      this.store.consumeGuestBindTokensForUser(user.id);this.store.audit(user.id,'guest-account-bound',clean);return {user:upgraded,...session};
    });
    res.setHeader('Set-Cookie',[this.cookie(result.token,result.age),this.cookie('',0,'wxplatform_guest')]);return result.user;
  }
  async bindGuestByTokenWithEmail(token,email,password,res,{onBeforeCommit}={}){
    const clean=normalizeEmail(email);
    const hash=await hashPassword(password);
    const ts=new Date().toISOString();
    const result=this.store.tx(()=>{
      const info=this.store.inspectGuestBindToken(token);
      if(!info)throw new AppError(400,'专属绑定链接已失效或已被使用，请在微信发送 /account 获取新链接');
      if(this.store.userByEmail(clean)||this.store.userByName(clean))throw new AppError(409,'该邮箱已注册；请换一个邮箱绑定');
      if(onBeforeCommit)onBeforeCommit();
      const changed=this.store.db.prepare("UPDATE users SET username=?,password_hash=?,role='user',email=?,email_verified_at=? WHERE id=? AND role='guest'").run(clean,hash,clean,ts,info.userId);
      if(!changed.changes)throw new AppError(409,'该游客空间已绑定账号，请直接登录');
      this.store.db.prepare('DELETE FROM sessions WHERE user_id=?').run(info.userId);
      this.store.consumeGuestBindTokensForUser(info.userId);
      const upgraded=this.store.user(info.userId),session=this.session(upgraded);
      this.store.audit(info.userId,'guest-account-bound-token',`${info.assistantId}:${clean}`);
      return {user:upgraded,...session};
    });
    res.setHeader('Set-Cookie',[this.cookie(result.token,result.age),this.cookie('',0,'wxplatform_guest')]);return result.user;
  }
  current(req){const token=this.token(req);if(!token)return null;const row=this.store.db.prepare('SELECT user_id FROM sessions WHERE hash=? AND expires_at>?').get(digest(token),Date.now());return row?this.store.user(row.user_id):null;}
  logout(req,res){const token=this.token(req);if(token)this.store.db.prepare('DELETE FROM sessions WHERE hash=?').run(digest(token));res.setHeader('Set-Cookie',this.cookie(''));}
  async changePassword(user,oldPassword,newPassword){if(user.role==='guest')throw new AppError(400,'请先绑定账号并设置密码');const u=this.store.userByName(user.username);if(!await verifyPassword(oldPassword,u.password_hash))throw new AppError(400,'原密码不正确');const hash=await hashPassword(newPassword);this.store.tx(()=>{this.store.db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hash,user.id);this.store.db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);});}
}
