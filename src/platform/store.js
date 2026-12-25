import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
export class AppError extends Error {
  constructor(status, message, code = 'ERROR', details) { super(message); Object.assign(this, { status, code, details }); }
}
const decodeMessage = row => row ? {...row,attachments:JSON.parse(row.attachments||'[]')} : row;
const now = () => new Date().toISOString();
export class PlatformStore {
  constructor(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
    this.db = new DatabaseSync(join(dir, 'platform.sqlite')); chmodSync(join(dir, 'platform.sqlite'), 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE COLLATE NOCASE,password_hash TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'user',created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS assistants(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 0,harness TEXT NOT NULL DEFAULT 'codex',channel TEXT NOT NULL DEFAULT 'wechat',thread_id TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,assistant_id TEXT NOT NULL REFERENCES assistants(id),role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,state TEXT NOT NULL,source TEXT NOT NULL,source_key TEXT,job_id TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(assistant_id,source_key));
      CREATE INDEX IF NOT EXISTS messages_assistant ON messages(assistant_id,seq);
      CREATE TABLE IF NOT EXISTS jobs(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,assistant_id TEXT NOT NULL REFERENCES assistants(id),message_id TEXT,prompt TEXT NOT NULL,kind TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_assistant ON jobs(assistant_id,state,seq);
      CREATE TABLE IF NOT EXISTS outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,assistant_id TEXT NOT NULL REFERENCES assistants(id),payload TEXT NOT NULL,state TEXT NOT NULL,error TEXT,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,actor_id TEXT,action TEXT NOT NULL,target_id TEXT,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS token_usage(seq INTEGER PRIMARY KEY AUTOINCREMENT,assistant_id TEXT NOT NULL REFERENCES assistants(id),job_id TEXT,harness TEXT NOT NULL,model TEXT NOT NULL,input_tokens INTEGER NOT NULL DEFAULT 0,output_tokens INTEGER NOT NULL DEFAULT 0,cached_read_tokens INTEGER NOT NULL DEFAULT 0,cached_write_tokens INTEGER NOT NULL DEFAULT 0,thought_tokens INTEGER NOT NULL DEFAULT 0,total_tokens INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS token_usage_assistant ON token_usage(assistant_id,created_at);
      CREATE INDEX IF NOT EXISTS token_usage_created ON token_usage(created_at);
      CREATE TABLE IF NOT EXISTS web_visits(day TEXT NOT NULL,visitor_id TEXT NOT NULL,first_at TEXT NOT NULL,last_at TEXT NOT NULL,views INTEGER NOT NULL DEFAULT 1,path TEXT NOT NULL DEFAULT '/',is_mobile INTEGER NOT NULL DEFAULT 0,user_id TEXT,PRIMARY KEY(day,visitor_id));
      CREATE INDEX IF NOT EXISTS web_visits_day ON web_visits(day);
      CREATE TABLE IF NOT EXISTS email_verifications(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),email TEXT NOT NULL,code_hash TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,expires_at INTEGER NOT NULL,used_at TEXT,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS email_verifications_user ON email_verifications(user_id,created_at);
      CREATE TABLE IF NOT EXISTS register_email_verifications(id TEXT PRIMARY KEY,email TEXT NOT NULL,code_hash TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,expires_at INTEGER NOT NULL,used_at TEXT,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS register_email_verifications_email ON register_email_verifications(email,created_at);
      CREATE TABLE IF NOT EXISTS guest_bind_tokens(hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),assistant_id TEXT NOT NULL REFERENCES assistants(id),expires_at INTEGER NOT NULL,used_at TEXT,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS guest_bind_tokens_user ON guest_bind_tokens(user_id,created_at);
      CREATE TABLE IF NOT EXISTS feedbacks(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),assistant_id TEXT NOT NULL REFERENCES assistants(id),username TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'user',source TEXT NOT NULL,content TEXT NOT NULL,model TEXT,effort TEXT,notified_admin INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS feedbacks_created ON feedbacks(created_at DESC);`);
    if(!this.db.prepare('PRAGMA table_info(messages)').all().some(c=>c.name==='attachments'))this.db.exec("ALTER TABLE messages ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'");
    for(const [table,columns] of Object.entries({users:{email:'TEXT',email_verified_at:'TEXT'},jobs:{started_at:'TEXT',finished_at:'TEXT',error:'TEXT',execution_mode:"TEXT NOT NULL DEFAULT 'agent'",reminder_text:'TEXT',manual:"INTEGER NOT NULL DEFAULT 0",request_id:'TEXT'},outbox:{job_id:'TEXT',updated_at:'TEXT'}})){
      const existing=new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name));
      for(const [column,type] of Object.entries(columns))if(!existing.has(column))this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS outbox_job ON outbox(job_id); CREATE INDEX IF NOT EXISTS outbox_assistant_state ON outbox(assistant_id,state,seq); CREATE INDEX IF NOT EXISTS messages_created_role ON messages(created_at,role,assistant_id); CREATE UNIQUE INDEX IF NOT EXISTS jobs_manual_request ON jobs(assistant_id,request_id); CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users(lower(email)) WHERE email IS NOT NULL AND email != '';");
  }
  tx(fn) {
    const depth=this.transactionDepth||0,savepoint=`nested_${depth}`;this.db.exec(depth?`SAVEPOINT ${savepoint}`:'BEGIN IMMEDIATE');this.transactionDepth=depth+1;
    try{const result=fn();this.db.exec(depth?`RELEASE ${savepoint}`:'COMMIT');return result;}
    catch(error){if(depth){this.db.exec(`ROLLBACK TO ${savepoint}`);this.db.exec(`RELEASE ${savepoint}`);}else this.db.exec('ROLLBACK');throw error;}
    finally{this.transactionDepth=depth;}
  }
  user(id) { return this.db.prepare('SELECT id,username,role,email,email_verified_at,created_at FROM users WHERE id=?').get(id); }
  userByName(name) { return this.db.prepare('SELECT * FROM users WHERE username=?').get(name); }
  userByEmail(email) { return this.db.prepare('SELECT id,username,role,email,email_verified_at,created_at FROM users WHERE lower(email)=lower(?)').get(email); }
  setUserEmail(userId, email) {
    const clean = email ? String(email).trim().toLowerCase() : null;
    try {
      this.db.prepare('UPDATE users SET email=?,email_verified_at=? WHERE id=?').run(clean, clean ? now() : null, userId);
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) throw new AppError(409, '该邮箱已被其他账号绑定');
      throw e;
    }
    return this.user(userId);
  }
  addUser(username, hash, role='user', { email = null } = {}) {
    const id=randomUUID();
    const cleanEmail = email ? String(email).trim().toLowerCase() : null;
    const ts = now();
    try { this.tx(()=>{this.db.prepare('INSERT INTO users(id,username,password_hash,role,email,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)').run(id,username,hash,role,cleanEmail,cleanEmail?ts:null,ts);this.createAssistant(id,'我的助手');}); }
    catch(e) { if (String(e.message).includes('UNIQUE')) throw new AppError(409, cleanEmail ? '该邮箱已注册，请直接登录' : '此用户名已注册'); throw e; }
    return this.user(id);
  }
  users() { return this.db.prepare(`SELECT u.id,u.username,u.role,u.email,u.email_verified_at,u.created_at,COUNT(a.id) AS assistants,COALESCE(SUM(a.active),0) AS active FROM users u LEFT JOIN assistants a ON a.user_id=u.id GROUP BY u.id ORDER BY u.created_at`).all(); }
  guestTurnsUsed(assistantId) {
    return this.db.prepare("SELECT COUNT(*) n FROM jobs WHERE assistant_id=? AND kind='chat' AND state IN ('done','running','pending')").get(assistantId).n;
  }
  recordVisit({ visitorId, day, path = '/', isMobile = false, userId = null }) {
    const ts = now();
    this.db.prepare(`INSERT INTO web_visits(day,visitor_id,first_at,last_at,views,path,is_mobile,user_id) VALUES(?,?,?,?,1,?,?,?)
      ON CONFLICT(day,visitor_id) DO UPDATE SET views=views+1,last_at=excluded.last_at,path=excluded.path,is_mobile=MAX(web_visits.is_mobile,excluded.is_mobile),user_id=COALESCE(excluded.user_id,web_visits.user_id)`).run(day, visitorId, ts, ts, path, isMobile ? 1 : 0, userId);
  }
  createEmailVerification({ userId, email, codeHash, expiresAt }) {
    const id = randomUUID(), ts = now();
    this.tx(() => {
      this.db.prepare('UPDATE email_verifications SET used_at=? WHERE user_id=? AND used_at IS NULL').run(ts, userId);
      this.db.prepare('INSERT INTO email_verifications(id,user_id,email,code_hash,attempts,expires_at,used_at,created_at) VALUES(?,?,?,?,0,?,NULL,?)').run(id, userId, email.toLowerCase(), codeHash, expiresAt, ts);
    });
    return id;
  }
  latestEmailVerification(userId, email) {
    return this.db.prepare('SELECT * FROM email_verifications WHERE user_id=? AND lower(email)=lower(?) AND used_at IS NULL ORDER BY created_at DESC LIMIT 1').get(userId, email);
  }
  bumpEmailVerificationAttempt(id) {
    this.db.prepare('UPDATE email_verifications SET attempts=attempts+1 WHERE id=?').run(id);
  }
  consumeEmailVerification(id) {
    this.db.prepare('UPDATE email_verifications SET used_at=? WHERE id=?').run(now(), id);
  }
  createRegisterEmailVerification({ email, codeHash, expiresAt }) {
    const id = randomUUID(), ts = now(), clean = String(email || '').trim().toLowerCase();
    this.tx(() => {
      this.db.prepare('UPDATE register_email_verifications SET used_at=? WHERE lower(email)=lower(?) AND used_at IS NULL').run(ts, clean);
      this.db.prepare('INSERT INTO register_email_verifications(id,email,code_hash,attempts,expires_at,used_at,created_at) VALUES(?,?,?,0,?,NULL,?)').run(id, clean, codeHash, expiresAt, ts);
    });
    return id;
  }
  latestRegisterEmailVerification(email) {
    return this.db.prepare('SELECT * FROM register_email_verifications WHERE lower(email)=lower(?) AND used_at IS NULL ORDER BY created_at DESC LIMIT 1').get(String(email || '').trim().toLowerCase());
  }
  bumpRegisterEmailVerificationAttempt(id) {
    this.db.prepare('UPDATE register_email_verifications SET attempts=attempts+1 WHERE id=?').run(id);
  }
  consumeRegisterEmailVerification(id) {
    return this.db.prepare('UPDATE register_email_verifications SET used_at=? WHERE id=? AND used_at IS NULL').run(now(), id).changes;
  }
  issueGuestBindToken(userId, assistantId, ttlMs = 15 * 60 * 1000) {
    const token = randomBytes(24).toString('base64url');
    const hash = createHash('sha256').update(token).digest('hex');
    const expiresAt = Date.now() + ttlMs, ts = now();
    this.tx(() => {
      this.db.prepare('DELETE FROM guest_bind_tokens WHERE expires_at<?').run(Date.now());
      this.db.prepare('INSERT INTO guest_bind_tokens(hash,user_id,assistant_id,expires_at,used_at,created_at) VALUES(?,?,?,?,NULL,?)').run(hash, userId, assistantId, expiresAt, ts);
    });
    return { token, expiresAt };
  }
  inspectGuestBindToken(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
    const hash = createHash('sha256').update(token).digest('hex');
    const row = this.db.prepare(`SELECT t.hash,t.user_id,t.assistant_id,t.expires_at,u.role,a.name AS assistant_name,
      (SELECT COUNT(*) FROM messages m WHERE m.assistant_id=t.assistant_id) AS message_count
      FROM guest_bind_tokens t JOIN users u ON u.id=t.user_id JOIN assistants a ON a.id=t.assistant_id
      WHERE t.hash=? AND t.used_at IS NULL AND t.expires_at>? AND u.role='guest'`).get(hash, Date.now());
    return row ? { hash: row.hash, userId: row.user_id, assistantId: row.assistant_id, assistantName: row.assistant_name, messageCount: Number(row.message_count) || 0, expiresAt: row.expires_at } : null;
  }
  consumeGuestBindTokensForUser(userId) {
    this.db.prepare('UPDATE guest_bind_tokens SET used_at=? WHERE user_id=? AND used_at IS NULL').run(now(), userId);
  }
  conversationStats() { return this.db.prepare(`SELECT assistant_id,COUNT(*) AS messageCount,
    MAX(CASE WHEN role='user' THEN created_at END) AS lastUsedAt
    FROM messages GROUP BY assistant_id`).all(); }
  audit(actor,action,target) { this.db.prepare('INSERT INTO audit(actor_id,action,target_id,created_at) VALUES(?,?,?,?)').run(actor,action,target,now()); }
  set(key,value) { this.db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(key,JSON.stringify(value)); }
  get(key) { const row=this.db.prepare('SELECT value FROM settings WHERE key=?').get(key); return row?JSON.parse(row.value):null; }
  delete(key) { this.db.prepare('DELETE FROM settings WHERE key=?').run(key); }
  assistant(id) { return this.db.prepare('SELECT * FROM assistants WHERE id=?').get(id); }
  owned(id,user,readOnly=false) {
    const a=this.assistant(id);
    // Mail content in history/files remains private even from other platform admins.
    if(a && a.user_id===process.env.PLATFORM_MAIL_USER_ID && a.user_id!==user.id)throw new AppError(404,'助手不存在');
    if(!a || (a.user_id!==user.id && !(readOnly && user.role==='admin'))) throw new AppError(404,'助手不存在');
    return a;
  }
  assistants(userId) { return userId ? this.db.prepare('SELECT * FROM assistants WHERE user_id=? ORDER BY created_at').all(userId) : this.db.prepare('SELECT * FROM assistants ORDER BY created_at').all(); }
  createAssistant(userId,name) {
    if(typeof name!=='string'||!name.trim()||name.trim().length>60) throw new AppError(400,'助手名称须为 1–60 个字符');
    if(this.assistants(userId).length) throw new AppError(409,'每位用户只有一个默认助手','SINGLE_ASSISTANT');
    const id=randomUUID(),ts=now(); this.db.prepare('INSERT INTO assistants(id,user_id,name,active,created_at,updated_at) VALUES(?,?,?,1,?,?)').run(id,userId,name.trim(),ts,ts); return this.assistant(id);
  }
  activate(id,user) {
    this.owned(id,user);
    this.db.prepare('UPDATE assistants SET active=1,updated_at=? WHERE id=?').run(now(),id);
    return {assistant:this.assistant(id),stopped:null};
  }
  deactivate(id,user) { this.owned(id,user); this.db.prepare('UPDATE assistants SET active=0,updated_at=? WHERE id=?').run(now(),id); this.audit(user.id,'deactivate',id); }
  rename(id,user,name){this.owned(id,user); if(typeof name!=='string'||!name.trim()||name.trim().length>60)throw new AppError(400,'名称须为 1–60 个字符');this.db.prepare('UPDATE assistants SET name=?,updated_at=? WHERE id=?').run(name.trim(),now(),id);}
  thread(id,threadId){this.db.prepare('UPDATE assistants SET thread_id=?,updated_at=? WHERE id=?').run(threadId,now(),id);}
  setHarness(id,harness,threadId){this.db.prepare('UPDATE assistants SET harness=?,thread_id=?,updated_at=? WHERE id=?').run(harness,threadId,now(),id);}
  messages(id,{before=Number.MAX_SAFE_INTEGER,limit=100}={}){return this.db.prepare('SELECT * FROM messages WHERE assistant_id=? AND seq<? ORDER BY seq DESC LIMIT ?').all(id,before,limit).reverse().map(decodeMessage);}
  messagesAfter(id,{after=0,limit=200}={}){return this.db.prepare('SELECT * FROM messages WHERE assistant_id=? AND seq>? ORDER BY seq ASC LIMIT ?').all(id,after,limit).map(decodeMessage);}
  lastWechatMessageSeq(id){return this.db.prepare("SELECT COALESCE(MAX(seq),0) seq FROM messages WHERE assistant_id=? AND role='user' AND source='wechat'").get(id).seq;}
  recent(id,limit=10){return this.db.prepare("SELECT * FROM messages WHERE assistant_id=? AND kind='chat' AND role IN ('user','assistant') AND (text<>'' OR attachments<>'[]') ORDER BY seq DESC LIMIT ?").all(id,limit).reverse().map(decodeMessage);}
  message(id){return decodeMessage(this.db.prepare('SELECT * FROM messages WHERE id=?').get(id));}
  attachment(assistantId,id){const row=this.db.prepare("SELECT j.value FROM messages m,json_each(m.attachments) j WHERE m.assistant_id=? AND m.attachments!='[]' AND instr(m.attachments,?)>0 AND json_extract(j.value,'$.id')=? LIMIT 1").get(assistantId,id,id);return row?JSON.parse(row.value):null;}
  addMessage(a,{id=randomUUID(),role,kind='chat',text='',state='complete',source='system',sourceKey=null,jobId=null,attachments=[]}){
    const ts=now();this.db.prepare('INSERT INTO messages(id,assistant_id,role,kind,text,state,source,source_key,job_id,created_at,updated_at,attachments) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,a,role,kind,text,state,source,sourceKey,jobId,ts,ts,JSON.stringify(attachments));return this.message(id);
  }
  updateMessage(id,text,state='streaming'){this.db.prepare('UPDATE messages SET text=?,state=?,updated_at=? WHERE id=?').run(text,state,now(),id);return this.message(id);}
  submit(id,text,source,key,kind='chat',{messageId,outbound=[],attachments=[],onSubmit}={}){
    return this.tx(()=>{
      const prior=key&&this.db.prepare('SELECT * FROM messages WHERE assistant_id=? AND source_key=?').get(id,key); if(prior){
        // Backfill metadata for previously ingested WeChat history, without rerunning the model.
        if(attachments.length&&!decodeMessage(prior).attachments.length)this.db.prepare('UPDATE messages SET attachments=? WHERE id=?').run(JSON.stringify(attachments),prior.id);
        if(source==='wechat'&&attachments.length&&text===''&&prior.text==='请查看我发送的附件。'){
          this.db.prepare("UPDATE messages SET text='' WHERE id=?").run(prior.id);
          this.db.prepare("UPDATE jobs SET prompt='' WHERE message_id=? AND state='pending'").run(prior.id);
        }
        const message=this.message(prior.id);onSubmit?.(message);return {message,duplicate:true};
      }
      if(this.pending(id).length>=100)throw new AppError(429,'等待中的消息过多，请稍后发送');
      const jobId=randomUUID();
      const message=kind==='chat'?this.addMessage(id,{id:messageId,role:'user',text,source,sourceKey:key,jobId,attachments}):null;
      this.db.prepare('INSERT INTO jobs(id,assistant_id,message_id,prompt,kind,state,created_at) VALUES(?,?,?,?,?,?,?)').run(jobId,id,message?.id||null,text,kind,'pending',now());
      for(const delivery of outbound)this.queueDelivery(delivery.id,id,delivery.payload);
      onSubmit?.(message);return {message,jobId,duplicate:false};
    });
  }
  pending(id){return this.db.prepare("SELECT * FROM jobs WHERE assistant_id=? AND state='pending' ORDER BY seq").all(id);}
  jobState(id,state,error=null){const ts=now();this.db.prepare("UPDATE jobs SET state=?,error=?,started_at=CASE WHEN ?='running' THEN COALESCE(started_at,?) ELSE started_at END,finished_at=CASE WHEN ? IN ('done','failed','interrupted','cancelled') THEN ? ELSE NULL END WHERE id=?").run(state,error,state,ts,state,ts,id);}
  cancelPending(id){this.db.prepare("UPDATE jobs SET state='cancelled',finished_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE assistant_id=? AND state='pending'").run(id);}
  recover(){this.db.prepare("UPDATE jobs SET state='interrupted',error='服务重启，执行结果未确认；未自动重试',finished_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE state='running'").run();this.db.prepare("UPDATE messages SET state='interrupted' WHERE state='streaming'").run();this.db.prepare("UPDATE outbox SET state='unknown',error='服务重启，发送结果待确认' WHERE state='sending'").run();}
  queueDelivery(id,a,payload,jobId=null){this.db.prepare('INSERT OR IGNORE INTO outbox(id,assistant_id,payload,state,created_at,job_id,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,a,JSON.stringify(payload),'pending',now(),jobId,now());}
  delivery(id){return this.db.prepare('SELECT * FROM outbox WHERE id=?').get(id);}
  deliveries(a){return this.db.prepare("SELECT * FROM outbox WHERE assistant_id=? AND state='pending' ORDER BY seq").all(a);}
  deliveryState(id,state,error=null){this.db.prepare('UPDATE outbox SET state=?,error=?,updated_at=? WHERE id=?').run(state,error,now(),id);}
  deliveryErrors(a){return this.db.prepare("SELECT id,state,error,created_at FROM outbox WHERE assistant_id=? AND state IN ('failed','unknown') ORDER BY seq DESC LIMIT 10").all(a);}
  recordTokenUsage(assistantId,{jobId=null,harness='agy',model='',inputTokens=0,outputTokens=0,cachedReadTokens=0,cachedWriteTokens=0,thoughtTokens=0,totalTokens=0,createdAt=now()}={}){
    const n=v=>Math.max(0,Math.round(Number(v)||0));
    const input=n(inputTokens),output=n(outputTokens),cachedRead=n(cachedReadTokens),cachedWrite=n(cachedWriteTokens),thought=n(thoughtTokens);
    const total=n(totalTokens)||(input+output+cachedRead+cachedWrite);
    if(!total&&!input&&!output&&!cachedRead&&!cachedWrite&&!thought)return 0;
    const info=this.db.prepare('INSERT INTO token_usage(assistant_id,job_id,harness,model,input_tokens,output_tokens,cached_read_tokens,cached_write_tokens,thought_tokens,total_tokens,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(assistantId,jobId,String(harness||'agy'),String(model||'unknown'),input,output,cachedRead,cachedWrite,thought,total,createdAt);
    return Number(info.lastInsertRowid)||0;
  }
  addFeedback({id=randomUUID(),userId,assistantId,username,role='user',source='web',content,model=null,effort=null,notifiedAdmin=0,createdAt=now()}){
    this.db.prepare('INSERT OR IGNORE INTO feedbacks(id,user_id,assistant_id,username,role,source,content,model,effort,notified_admin,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,userId,assistantId,String(username||'unknown'),String(role||'user'),String(source||'web'),String(content||''),model,effort,notifiedAdmin?1:0,createdAt);
    return this.db.prepare('SELECT * FROM feedbacks WHERE id=?').get(id);
  }
  markFeedbackNotified(id){this.db.prepare('UPDATE feedbacks SET notified_admin=1 WHERE id=?').run(id);}
  listFeedbacks({limit=30}={}){return this.db.prepare('SELECT * FROM feedbacks ORDER BY created_at DESC LIMIT ?').all(Math.max(1,Math.min(200,Number(limit)||30)));}
  feedbackCount(){return this.db.prepare('SELECT COUNT(*) n FROM feedbacks').get().n;}
  close(){this.db.close();}
}
