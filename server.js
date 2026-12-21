// 우리들의 기록서 v0.7 — PostgreSQL persistent storage (Node 20+)
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

process.umask(0o077);
const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3100);
const {Pool}=require('pg');
if(!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required; refusing temporary storage');
const pool=new Pool({connectionString:process.env.DATABASE_URL,max:3,connectionTimeoutMillis:10000});
const {AsyncLocalStorage}=require('node:async_hooks');
const context=new AsyncLocalStorage();
function db(){return context.getStore().client;}
function metadata(){return context.getStore().meta;}
async function saveMeta(){await db().query('UPDATE public.archive_meta SET data=$1::jsonb WHERE id=1',[JSON.stringify(metadata())]);}
const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const random = bytes => crypto.randomBytes(bytes).toString('base64url');
function passwordHash(pass){const salt=random(16);return `${salt}:${crypto.scryptSync(pass,salt,64).toString('hex')}`}
function passwordOK(pass,hash){try{const [salt,expected]=hash.split(':');const a=Buffer.from(expected,'hex');const b=crypto.scryptSync(pass,salt,a.length);return a.length === b.length && crypto.timingSafeEqual(a,b)}catch{return false}}
function error(status,message){const e=new Error(message);e.status=status;return e}
const text=(x,max=100)=>typeof x==='string'?x.trim().slice(0,max):'';
function codeOK(code){if(typeof code!=='string'||!/^\d{4,8}$/.test(code))throw error(400,'코드는 숫자 4~8자리로 입력해 줘.');return code}
function nameOK(name){name=text(name,18);if(name.length<1)throw error(400,'닉네임을 입력해 줘.');return name}
function passOK(pass){if(typeof pass!=='string'||pass.length<8||pass.length>128)throw error(400,'개인 비밀번호는 8~128자로 설정해 줘.');return pass}
function bookDefault(title,name,id){return {v:6,title,subtitle:'The Book of Us',leather:'wine',paperTheme:'ivory',chapters:[['start','우리의 시작'],['everyday','일상의 조각들'],['outing','함께한 나들이'],['special','특별한 날들'],['photos','사진 아카이브']].map(([id,title])=>({id,title})),members:[{id,name}],photos:[],memories:[],revision:0}}
async function bookRead(code){const r=await db().query('SELECT data FROM public.archive_books WHERE code=$1',[code]);return r.rows[0]?.data||null;}
async function saveBook(code,b){await db().query('INSERT INTO public.archive_books(code,data) VALUES($1,$2::jsonb) ON CONFLICT(code) DO UPDATE SET data=excluded.data',[code,JSON.stringify(b)]);}
function send(res,status,data,headers={}){const ctx=context.getStore();if(ctx){ctx.reply={status,data,headers};return;}writeResponse(res,status,data,headers);}
function writeResponse(res,status,data,headers={}){res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store',...headers});res.end(JSON.stringify(data));}
function cookieString(token,req){const secure=(req.socket.encrypted||((process.env.TRUST_PROXY==='1')&&req.headers['x-forwarded-proto']==='https'))?'; Secure':'';return `archive_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`}
function clearCookie(req){const secure=req.socket.encrypted||((process.env.TRUST_PROXY==='1')&&req.headers['x-forwarded-proto']==='https')?'; Secure':'';return `archive_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`}
async function issueSession(res,req,code,memberId){const token=random(32);metadata().sessions[sha(token)]={code,memberId,expiry:Date.now()+30*86400000};await saveMeta();res.setHeader('Set-Cookie',cookieString(token,req))}
function auth(req){const m=String(req.headers.cookie||'').match(/(?:^|;\s*)archive_session=([^;]+)/);if(!m)throw error(401,'로그인이 필요해.');const token=decodeURIComponent(m[1]);const session=metadata().sessions[sha(token)];if(!session||session.expiry<Date.now())throw error(401,'로그인이 만료됐어. 다시 입장해 줘.');const info=metadata().books[session.code];const user=info?.users.find(u=>u.id===session.memberId);if(!user)throw error(401,'사용자를 찾지 못했어.');return {code:session.code,memberId:session.memberId,role:user.role,name:user.name,tokenHash:sha(token)}}
async function readBody(req,limit=23*1024*1024){let size=0,chunks=[];for await(const part of req){size+=part.length;if(size>limit)throw error(413,'파일이나 기록이 너무 커. 사진 크기를 줄여 줘.');chunks.push(part)}try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw error(400,'요청 내용을 읽을 수 없어.')}}
function checkOrigin(req){const origin=req.headers.origin;if(!origin)return;let parsed;try{parsed=new URL(origin)}catch{throw error(403,'허용되지 않는 요청이야.')}if(parsed.host!==req.headers.host)throw error(403,'다른 사이트에서 보내는 요청은 허용되지 않아.');}
function limitAuth(req){const ip=req.socket.remoteAddress||'unknown',now=Date.now();let a=attempts.get(ip);if(!a||now>a.until){a={count:0,until:now+15*60000};attempts.set(ip,a)}if(++a.count>22)throw error(429,'입력 횟수가 너무 많아. 잠시 후 다시 시도해 줘.');}
const attempts=new Map();
async function publicBook(code){const b=await bookRead(code);if(!b)throw error(404,'해당 기록서를 찾지 못했어.');return b}
function validId(v){if(typeof v!=='string'||!/[A-Za-z0-9]/.test(v)||v.length>80||!/^[-_a-zA-Z0-9]+$/.test(v))throw error(400,'항목 식별자가 올바르지 않아.');return v}
const object = x => x&&typeof x==='object'&&!Array.isArray(x);
const saneNumber=(v,min,max,def)=>typeof v==='number'&&Number.isFinite(v)?Math.min(max,Math.max(min,v)):def;
function cleanEntry(kind,row,actor,previous){if(!object(row))throw error(400,'기록 항목이 올바르지 않아.');const id=validId(row.id);
  if(kind==='chapters')return {id,title:text(row.title,35),order:Number.isInteger(row.order)?Math.max(0,Math.min(80,row.order)):999,color:/^#[0-9a-f]{6}$/i.test(row.color||'')?row.color:'',icon:text(row.icon,12),parentId:text(row.parentId,80),hidden:!!row.hidden};
  if(kind==='memories'){
    if(!Array.isArray(row.items)||row.items.length>100)throw error(400,'한 장의 스티커나 사진이 너무 많아.');
    const items=row.items.map(i=>{if(!object(i)||!['photo','note','sticker'].includes(i.type))throw error(400,'꾸미기 항목이 올바르지 않아.');return {id:validId(i.id),type:i.type,authorId:previous?.items?.find(z=>z.id===i.id)?.authorId||actor,photoId:text(i.photoId,80),text:text(i.text,300),x:saneNumber(i.x,0,100,10),y:saneNumber(i.y,0,100,10),w:saneNumber(i.w,8,100,25),h:saneNumber(i.h,8,100,25),rot:saneNumber(i.rot,-720,720,0)}});
    return {id,title:text(row.title,90),date:text(row.date,20),place:text(row.place,140),chapterId:text(row.chapterId,80),authorId:previous?.authorId||actor,story:text(row.story,8000),items};
  }
  if(kind==='photos'){
    const data=String(row.data||'');if(data.length>700000)throw error(413,'사진 한 장은 약 500KB 이하로 줄여 줘.');
    if(data && !/^assets\/sample[1-4]\.jpg$/.test(data)){
      const m=data.match(/^data:image\/(jpeg|png|webp);base64,([a-zA-Z0-9+/=]+)$/);if(!m)throw error(400,'JPG, PNG, WebP 사진만 올릴 수 있어.');
      const raw=Buffer.from(m[2],'base64');const sig=(m[1]==='jpeg'&&raw[0]===0xff&&raw[1]===0xd8)||(m[1]==='png'&&raw.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))||(m[1]==='webp'&&raw.toString('ascii',0,4)==='RIFF'&&raw.toString('ascii',8,12)==='WEBP');if(!sig)throw error(400,'사진 형식이 올바르지 않아.');
    }
    if(!Array.isArray(row.comments)||row.comments.length>400)throw error(400,'댓글 개수가 너무 많아.');
    const oldComments=previous?.comments||[];
    const comments=row.comments.map((c,i)=>({memberId:oldComments[i]?.memberId||actor,text:text(c.text,250)}));
    return {id,data,caption:text(row.caption,160),album:text(row.album,55),date:text(row.date,20),authorId:previous?.authorId||actor,comments};
  }
  throw error(400,'알 수 없는 기록 항목이야.');
}
const {isDeepStrictEqual}=require('node:util');
function equal(a,b){return isDeepStrictEqual(a,b)}
function applyPatch(book,patch,memberId,role){if(!object(patch)||!object(patch.arrays)||!object(patch.scalars))throw error(400,'저장 정보가 올바르지 않아.');
  const allowed={title:36,subtitle:60,leather:20,paperTheme:20,chapterPolicy:10};
  for(const [key,cfg] of Object.entries(patch.scalars)){
    if(!(key in allowed)||!object(cfg))throw error(400,'수정할 수 없는 설정이야.');
    if(!equal(book[key]??null,cfg.before??null))throw error(409,'다른 친구가 설정을 먼저 변경했어. 새로고침해서 확인해 줘.');
    if(key==='chapterPolicy'){if(role!=='owner'||!['all','owner'].includes(cfg.after))throw error(403,'권한 없음');book[key]=cfg.after;}else if(!['leather','paperTheme'].includes(key))book[key]=text(cfg.after,allowed[key]);
    else{const options=key==='leather'?['wine','forest','midnight','cocoa']:['ivory','cream','sage'];if(!options.includes(cfg.after)&&!/^#[0-9a-f]{6}$/i.test(cfg.after))throw error(400,'지원하지 않는 테마야.');book[key]=cfg.after}
  }
  for(const [kind,changes] of Object.entries(patch.arrays)){
    if(!['chapters','memories','photos'].includes(kind)||!Array.isArray(changes)||changes.length>250)throw error(400,'저장 항목이 올바르지 않아.');
    if(kind==='chapters'&&book.chapterPolicy==='owner'&&role!=='owner')throw error(403,'목차 편집 권한 없음');const list=book[kind];
    for(const change of changes){if(!object(change)||!['put','delete'].includes(change.action))throw error(400,'수정 요청이 올바르지 않아.');const id=validId(change.id),idx=list.findIndex(item=>item.id===id),existing=idx>=0?list[idx]:null;
      if(!equal(existing,change.before??null))throw error(409,'같은 추억을 다른 친구가 수정했어. 저장 전 최신 내용을 다시 불러와 줘.');
      if(change.action==='delete'){if(idx>=0)list.splice(idx,1);continue;}
      const next=cleanEntry(kind,change.after,memberId,existing);if(next.id!==id)throw error(400,'항목 ID가 일치하지 않아.');if(idx>=0)list[idx]=next;else list.push(next);
    }
  }
  if(book.chapters.length>80||book.memories.length>1000||book.photos.length>180)throw error(413,'기록서에 저장할 수 있는 항목 개수를 초과했어.');
  book.chapters.sort((a,b)=>(a.order??999)-(b.order??999));if(!book.chapters.length||book.memories.some(m=>!book.chapters.some(c=>c.id===m.chapterId)))throw error(400,'기록이 연결된 목차를 확인해 줘.');const json=JSON.stringify(book);if(Buffer.byteLength(json)>36*1024*1024)throw error(413,'기록서 저장 용량(36MB)을 초과했어.');
  book.revision=(book.revision||0)+1;
  return book;
}
const staticFiles={'/':'index.html','/index.html':'index.html','/app.js':'app.js','/style.css':'style.css'};
function staticServe(req,res,url){let file=staticFiles[url.pathname];if(/^\/assets\/sample[1-4]\.jpg$/.test(url.pathname))file=url.pathname.slice(1);if(!file){res.writeHead(404);res.end('Not found');return}
  const target=path.join(ROOT,file);try{const data=fs.readFileSync(target);res.writeHead(200,{'content-type':file.endsWith('.js')?'text/javascript; charset=utf-8':file.endsWith('.css')?'text/css; charset=utf-8':file.endsWith('.jpg')?'image/jpeg':'text/html; charset=utf-8','cache-control':'no-store'});res.end(data)}catch{res.writeHead(404);res.end('Not found')}
}
async function api(req,res,url){
  if(req.method==='GET'&&url.pathname==='/api/health')return send(res,200,{status:'ok'});
  if(req.method==='POST'&&url.pathname==='/api/create'){
    limitAuth(req);const b=context.getStore().body;const code=codeOK(b.code),title=text(b.title,36)||'우리들의 기록서',name=nameOK(b.name),pass=passOK(b.password);
    if(metadata().books[code]||await bookRead(code))throw error(409,'이미 다른 모임이 사용 중인 코드야. 다른 번호를 선택해 줘.');
    const id=random(9),inviteKey=random(18);metadata().books[code]={inviteHash:sha(inviteKey),users:[{id,name,passHash:passwordHash(pass),role:'owner'}]};
    await saveBook(code,bookDefault(title,name,id));await saveMeta();await issueSession(res,req,code,id);
    return send(res,201,{book:await publicBook(code),code,memberId:id,name,role:'owner',inviteKey});
  }
  if(req.method==='POST'&&url.pathname==='/api/join'){
    limitAuth(req);const b=context.getStore().body;const code=codeOK(b.code),name=nameOK(b.name),pass=passOK(b.password),invite=String(b.inviteKey||'').trim();const info=metadata().books[code];
    if(!info||!invite||sha(invite)!==info.inviteHash)throw error(403,'코드 또는 초대 암호가 맞지 않아.');
    if(info.users.some(u=>u.name.toLowerCase()===name.toLowerCase()))throw error(409,'이미 쓰는 이름이야. 로그인하거나 다른 닉네임을 입력해 줘.');
    if(info.users.length>=30)throw error(409,'기록서의 친구 정원(30명)을 초과했어.');const id=random(9);
    info.users.push({id,name,passHash:passwordHash(pass),role:'member'});
    const book=await publicBook(code);book.members.push({id,name});book.revision++;await saveBook(code,book);await saveMeta();await issueSession(res,req,code,id);
    return send(res,201,{book,code,memberId:id,name,role:'member'});
  }
  if(req.method==='POST'&&url.pathname==='/api/login'){
    limitAuth(req);const b=context.getStore().body;const code=codeOK(b.code),name=nameOK(b.name),pass=String(b.password||'');const user=metadata().books[code]?.users.find(u=>u.name.toLowerCase()===name.toLowerCase());
    if(!user||!passwordOK(pass,user.passHash))throw error(403,'코드, 닉네임 또는 비밀번호가 맞지 않아.');await issueSession(res,req,code,user.id);return send(res,200,{book:await publicBook(code),code,memberId:user.id,name:user.name,role:user.role});
  }
  if(req.method==='GET'&&(url.pathname==='/api/session'||url.pathname==='/api/book')){
    const a=auth(req),b=await publicBook(a.code);if(url.pathname==='/api/book'&&url.searchParams.get('revision')===String(b.revision))return send(res,200,{unchanged:true,revision:b.revision});
    return send(res,200,{book:b,code:a.code,memberId:a.memberId,name:a.name,role:a.role});
  }
  if(req.method==='POST'&&url.pathname==='/api/save'){
    const a=auth(req),p=context.getStore().body;const current=await publicBook(a.code),copy=structuredClone(current);
    const modified=applyPatch(copy,p,a.memberId,a.role);await saveBook(a.code,modified);return send(res,200,{book:modified});
  }
  if(req.method==='POST'&&url.pathname==='/api/rotate-invite'){
    const a=auth(req);if(a.role!=='owner')throw error(403,'처음 기록서를 만든 사람만 초대 암호를 재발급할 수 있어.');const k=random(18);metadata().books[a.code].inviteHash=sha(k);await saveMeta();return send(res,200,{inviteKey:k});
  }
  if(req.method==='POST'&&url.pathname==='/api/logout'){
    const a=auth(req);delete metadata().sessions[a.tokenHash];await saveMeta();res.setHeader('Set-Cookie',clearCookie(req));return send(res,200,{ok:true});
  }
  throw error(404,'지원하지 않는 요청이야.');
}
async function transaction(req,res,url){
 if(req.method==='GET'&&url.pathname==='/api/health'){await pool.query('SELECT 1 FROM public.archive_meta WHERE id=1');return writeResponse(res,200,{status:'ok'});}
 const body=req.method==='POST'&&['/api/create','/api/join','/api/login','/api/save'].includes(url.pathname)?await readBody(req,url.pathname==='/api/save'?23*1024*1024:10000):null;
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const r=await client.query('SELECT data FROM public.archive_meta WHERE id=1 FOR UPDATE');
  if(!r.rows.length)throw Error('Run setup.sql first');
  const ctx={client,meta:r.rows[0].data,reply:null,body};
  for(const [id,v] of Object.entries(ctx.meta.sessions))if(!v||v.expiry<Date.now())delete ctx.meta.sessions[id];
  await context.run(ctx,()=>api(req,res,url));
  if(!ctx.reply)throw Error('Missing response');
  await client.query('COMMIT');
  writeResponse(res,ctx.reply.status,ctx.reply.data,ctx.reply.headers);
 }catch(e){try{await client.query('ROLLBACK')}catch{}res.removeHeader('Set-Cookie');throw e;}finally{client.release();}
}
const server=http.createServer(async(req,res)=>{
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  try{const url=new URL(req.url,'http://localhost');if(url.pathname.startsWith('/api/')){if(req.method!=='GET')checkOrigin(req);return await transaction(req,res,url)}if(req.method!=='GET')throw error(405,'허용되지 않는 요청이야.');return staticServe(req,res,url)}
  catch(e){if((e.status||500)>=500)console.error(e);if(!res.headersSent)send(res,e.status||500,{error:e.status?e.message:'서버에서 문제가 발생했어.'});else res.end()}
});
server.on('error',e=>{if(e.code==='EADDRINUSE'){console.error(`❌ ${PORT} 포트가 이미 사용 중이야. 다른 PORT를 지정해 줘.`)}else console.error(e);process.exit(1)});
pool.query('SELECT data FROM public.archive_meta WHERE id=1')
  .then(r => {
    if (!r.rows.length) throw new Error('Run setup.sql first');
    server.listen(PORT, '0.0.0.0', () => {
      console.log('Database connected successfully');
      console.log('Server running on port ' + PORT);
    });
  })
  .catch(e => {
    console.error('Database startup failed');
    console.error('Error code:', e.code || 'UNKNOWN');
    console.error('Error message:', String(e.message || '')
      .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[REDACTED]'));
    process.exit(1);
  });
