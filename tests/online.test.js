'use strict';
const {test,after}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const os=require('node:os');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'our-memory-v06-'));
const port=36000+crypto.randomInt(10000);
const url=`http://127.0.0.1:${port}`;
const server=spawn(process.execPath,['server.js'],{cwd:path.resolve(__dirname,'..'),env:{...process.env,PORT:String(port),DATA_DIR:tmp}});
server.stdout.on('data',()=>{});server.stderr.on('data',msg=>process.stderr.write(msg));
after(()=>{server.kill();fs.rmSync(tmp,{recursive:true,force:true})});
async function ready(){for(let n=0;n<100;n++){try{const r=await fetch(url+'/api/health');if(r.ok)return;}catch{}await new Promise(r=>setTimeout(r,80));}throw new Error('서버 시작 실패')}
function client(){let cookie='';return {async get(path){return fetch(url+path,{headers:cookie?{cookie}:{} })},async post(path,data){const r=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json',...(cookie?{cookie}:{})},body:JSON.stringify(data)});if(r.headers.has('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];return r;}}}
const chapter='start';
test('온라인 가입, 권한, 기록 저장, 다중 사용자 동기화, 충돌 감지',async()=>{
 await ready();const owner=client(),friend=client(),anonymous=client(),outsider=client();const code=String(crypto.randomInt(10000,99999));
 let r=await owner.post('/api/create',{code,title:'추억 백과사전',name:'책지기',password:'owner-pass-123'});assert.equal(r.status,201);const created=await r.json();assert.equal(created.book.members.length,1);assert.ok(created.inviteKey.length>=20);
 r=await outsider.get('/api/book');assert.equal(r.status,401);
 r=await friend.post('/api/join',{code,inviteKey:'wrong',name:'친구1',password:'friend-pass-123'});assert.equal(r.status,403);
 r=await friend.post('/api/join',{code,inviteKey:created.inviteKey,name:'친구1',password:'friend-pass-123'});assert.equal(r.status,201);const joined=await r.json();assert.equal(joined.book.members.length,2);
 const entry={id:'memory001',title:'첫 번째 추억',date:'2026-12-18',chapterId:chapter,place:'카페',story:'우리 같이 기록을 남겼어.',items:[]};
 r=await owner.post('/api/save',{scalars:{},arrays:{memories:[{action:'put',id:entry.id,before:null,after:entry}]}});assert.equal(r.status,200);
 const snapshot=(await (await friend.get('/api/book')).json()).book;assert.equal(snapshot.memories.length,1);assert.equal(snapshot.memories[0].authorId,created.memberId);
 const friendEntry={id:'memory002',title:'두 번째 추억',date:'2026-12-18',chapterId:chapter,place:'공원',story:'친구가 작성했어.',items:[]};
 r=await friend.post('/api/save',{scalars:{},arrays:{memories:[{action:'put',id:friendEntry.id,before:null,after:friendEntry}]}});assert.equal(r.status,200);
 const newer=(await (await owner.get('/api/book')).json()).book;assert.equal(newer.memories.length,2);assert.equal(newer.memories.find(e=>e.id==='memory002').authorId,joined.memberId);
 // 실제 JPG를 사진 아카이브에 저장하고 다른 친구가 댓글을 남기는 상황.
 const jpg=fs.readFileSync(path.resolve(__dirname,'../assets/sample1.jpg'));
 const photo={id:'photo001',data:'data:image/jpeg;base64,'+jpg.toString('base64'),caption:'우리의 첫 사진',album:'겨울 여행',date:'2026-12-18',comments:[]};
 r=await owner.post('/api/save',{scalars:{},arrays:{photos:[{action:'put',id:photo.id,before:null,after:photo}]}});assert.equal(r.status,200);
 const oldPhoto=(await (await friend.get('/api/book')).json()).book.photos.find(p=>p.id==='photo001');assert.equal(oldPhoto.caption,'우리의 첫 사진');
 const commented={...oldPhoto,comments:[...oldPhoto.comments,{memberId:'someone-else',text:'이날 정말 재밌었어!'}]};
 r=await friend.post('/api/save',{scalars:{},arrays:{photos:[{action:'put',id:'photo001',before:oldPhoto,after:commented}]}});assert.equal(r.status,200);
 const newPhoto=(await (await owner.get('/api/book')).json()).book.photos.find(p=>p.id==='photo001');assert.equal(newPhoto.comments[0].memberId,joined.memberId);

 const before=snapshot.memories[0],after={...before,title:'기억 업데이트'};
 r=await friend.post('/api/save',{scalars:{},arrays:{memories:[{action:'put',id:'memory001',before,after}]}});assert.equal(r.status,200);
 r=await owner.post('/api/save',{scalars:{},arrays:{memories:[{action:'put',id:'memory001',before,after:{...before,title:'경합 수정'}}]}});assert.equal(r.status,409);
 r=await friend.post('/api/rotate-invite',{});assert.equal(r.status,403);
 r=await owner.post('/api/rotate-invite',{});assert.equal(r.status,200);const invite2=(await r.json()).inviteKey;assert.notEqual(invite2,created.inviteKey);
 r=await outsider.post('/api/join',{code,inviteKey:created.inviteKey,name:'새친구',password:'new-friend-pass'});assert.equal(r.status,403);
 r=await outsider.post('/api/join',{code,inviteKey:invite2,name:'새친구',password:'new-friend-pass'});assert.equal(r.status,201);
 r=await owner.post('/api/logout',{});assert.equal(r.status,200);r=await owner.get('/api/book');assert.equal(r.status,401);
 r=await owner.post('/api/login',{code,name:'책지기',password:'wrong'});assert.equal(r.status,403);
 r=await owner.post('/api/login',{code,name:'책지기',password:'owner-pass-123'});assert.equal(r.status,200);
 r=await owner.post('/api/create',{code,title:'중복',name:'가짜',password:'owner-pass-123'});assert.equal(r.status,409);
 const newCode=String(crypto.randomInt(10000,99999));r=await outsider.post('/api/create',{code:newCode,title:'새 기록서',name:'다른방',password:'separate-pass'});assert.equal(r.status,201);const separate=(await outsider.get('/api/book'));const sep=(await separate.json()).book;assert.equal(sep.memories.length,0);
});
