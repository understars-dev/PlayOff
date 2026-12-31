// Real local Cloudflare runtime with temporary D1 and Durable Objects.
const {before,after,test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {createRequire}=require('node:module');
const requireWrangler=createRequire(require.resolve('wrangler/package.json'));
const {Miniflare,convertV4MiniflareOptions}=requireWrangler('miniflare');
const {buildSync}=requireWrangler('esbuild');
let mf,db;
before(async()=>{
 const script=buildSync({entryPoints:['worker/index.ts'],bundle:true,format:'esm',platform:'neutral',write:false}).outputFiles[0].text;
 const options={modules:true,script,compatibilityDate:'2026-12-01',cf:false,d1Databases:{DB:'playoff-test',GAMES_DB:'games-test'},durableObjects:{ROOMS:{className:'TournamentRoom',useSQLite:true}},r2Buckets:{IMAGES:'images-test'}};
 mf=new Miniflare(convertV4MiniflareOptions?convertV4MiniflareOptions(options):options);
 db=await mf.getD1Database('DB');await db.exec(readFileSync('migrations/0001_init.sql','utf8'));
});
after(async()=>{if(mf)await mf.dispose();});
async function api(path,token,body){let headers={};if(token)headers.authorization=`Bearer ${token}`;if(body!==undefined)headers['content-type']='application/json';const r=await mf.dispatchFetch(`http://localhost/api/${path}`,{method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,data:await r.json()};}
function scoped(match,extra={}){return {matchId:match.id,openedAt:match.openedAt,...extra};}
async function setup(mode='manual',timerSeconds=0,participants=2){
 const created=await api('create',null,{name:'Fixture',candidates:[{name:'A'},{name:'B'},{name:'C'},{name:'D'}],settings:{mode,timerSeconds}});assert.equal(created.status,200);const {id,organizerToken}=created.data;const tokens=[organizerToken];
 for(let i=1;i<participants;i++){const j=await api(`${id}/join`,null,{name:`Player ${i}`});assert.equal(j.status,200);tokens.push(j.data.sessionToken);}
 const start=await api(`${id}/start`,organizerToken,{});assert.equal(start.status,200);return {id,tokens,match:start.data.match};
}
async function snapshot(id,token){const r=await api(id,token);assert.equal(r.status,200);return r.data;}
async function assertConsistent(id,match){const s=await snapshot(id);const m=s.tournament.matches.find(m=>m.id===match.id);const stored=await db.prepare('SELECT data FROM matches WHERE id=? AND tournament_id=?').bind(match.id,id).first();assert.deepEqual(JSON.parse(stored.data),m);const row=await db.prepare('SELECT COUNT(*) n FROM votes WHERE match_id=?').bind(match.id).first();if(m.status==='complete')assert.equal(row.n,m.votesA+m.votesB);return {s,m};}
test('simultaneous final votes advance the bracket once and reject stale actions',async()=>{
 const {id,tokens,match}=await setup('automatic',0,3);
 const votes=await Promise.all(tokens.map((token,i)=>api(`${id}/vote`,token,scoped(match,{candidateId:i===2?match.b:match.a}))));assert.deepEqual(votes.map(r=>r.status),[200,200,200]);
 const {s,m}=await assertConsistent(id,match);assert.equal(s.tournament.currentMatchId,null);assert.equal(m.status,'complete');assert.equal(m.winner,match.a);assert.equal(m.votesA,2);assert.equal(m.votesB,1);
 const next=await api(`${id}/next`,tokens[0],{});assert.equal(next.status,200);assert.notEqual(next.data.match.id,match.id);
 const old=await api(`${id}/close`,tokens[0],scoped(match));assert.equal(old.status,409);assert.equal((await snapshot(id)).tournament.currentMatchId,next.data.match.id);
});
test('concurrent manual close and vote agree with the exact votes accepted',async()=>{
 const {id,tokens,match}=await setup();assert.equal((await api(`${id}/vote`,tokens[0],scoped(match,{candidateId:match.a}))).status,200);
 const [close,vote]=await Promise.all([api(`${id}/close`,tokens[0],scoped(match)),api(`${id}/vote`,tokens[1],scoped(match,{candidateId:match.a}))]);assert.equal(close.status,200);assert.ok([200,409].includes(vote.status));
 const {m}=await assertConsistent(id,match);assert.equal(m.status,'complete');assert.equal(m.votesA,vote.status===200?2:1);
});
test('duplicate and rejected votes do not create a confirmed selection',async()=>{
 const {id,tokens,match}=await setup();const bad=await api(`${id}/vote`,tokens[1],scoped(match,{candidateId:'not-in-match'}));assert.equal(bad.status,409);let s=await snapshot(id,tokens[1]);assert.equal(s.hasVoted,false);assert.equal(s.myVote,null);
 const results=await Promise.all([api(`${id}/vote`,tokens[1],scoped(match,{candidateId:match.a})),api(`${id}/vote`,tokens[1],scoped(match,{candidateId:match.b}))]);assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);s=await snapshot(id,tokens[1]);assert.equal(s.hasVoted,true);assert.equal(s.myVote,results[0].status===200?match.a:match.b);assert.equal(s.counts.votes,1);
});
test('restarting a round rejects in-flight votes from its previous revision',async()=>{
 const {id,tokens,match}=await setup();assert.equal((await api(`${id}/vote`,tokens[1],scoped(match,{candidateId:match.a}))).status,200);assert.equal((await api(`${id}/restart`,tokens[0],scoped(match))).status,200);
 const s=await snapshot(id,tokens[1]);const current=s.tournament.matches.find(m=>m.id===match.id);assert.ok(current.openedAt>match.openedAt);assert.equal(s.myVote,null);assert.equal(s.counts.votes,0);
 const late=await api(`${id}/vote`,tokens[1],scoped(match,{candidateId:match.a}));assert.equal(late.status,409);assert.equal((await api(`${id}/vote`,tokens[1],scoped(current,{candidateId:match.b}))).status,200);assert.equal((await snapshot(id,tokens[1])).myVote,match.b);
});
test('simultaneous timeout reads settle a round once; late votes are rejected',async()=>{
 const {id,tokens,match}=await setup('manual',30);assert.equal((await api(`${id}/vote`,tokens[0],scoped(match,{candidateId:match.a}))).status,200);
 // Simulate elapsed time in a disposable local D1 database, not production.
 const row=await db.prepare('SELECT state_json FROM tournaments WHERE id=?').bind(id).first();const t=JSON.parse(row.state_json);const expired=t.matches.find(m=>m.id===match.id);expired.openedAt=Date.now()-31000;await db.prepare('UPDATE tournaments SET state_json=? WHERE id=?').bind(JSON.stringify(t),id).run();
 const [a,b]=await Promise.all([snapshot(id),snapshot(id)]);assert.deepEqual(a.tournament,b.tournament);const {m}=await assertConsistent(id,match);assert.equal(m.status,'complete');assert.equal(m.votesA,1);const late=await api(`${id}/vote`,tokens[1],scoped(expired,{candidateId:match.b}));assert.equal(late.status,409);
});
test('ordinary timeout tie stays open for explicit revote or organizer decision',async()=>{
 const {id,tokens,match}=await setup('manual',30);const row=await db.prepare('SELECT state_json FROM tournaments WHERE id=?').bind(id).first();const t=JSON.parse(row.state_json);const expired=t.matches.find(m=>m.id===match.id);expired.openedAt=Date.now()-31000;await db.prepare('UPDATE tournaments SET state_json=? WHERE id=?').bind(JSON.stringify(t),id).run();const s=await snapshot(id);assert.equal(s.timerExpired,true);assert.equal(s.tournament.currentMatchId,match.id);assert.equal((await api(`${id}/vote`,tokens[1],scoped(expired,{candidateId:match.a}))).status,409);assert.equal((await api(`${id}/choose-winner`,tokens[0],scoped(expired,{candidateId:match.a}))).status,200);assert.equal((await assertConsistent(id,match)).m.winner,match.a);
});
test('timer alarm closes a match without any client polling', {timeout:40000}, async()=>{
 const {id,tokens,match}=await setup('manual',30);assert.equal((await api(`${id}/vote`,tokens[0],scoped(match,{candidateId:match.a}))).status,200);
 // Inspect D1 directly; do not send a GET that could settle the deadline itself.
 const end=Date.now()+35000;
 let stored;
 do {await new Promise(r=>setTimeout(r,500));stored=await db.prepare('SELECT data FROM matches WHERE id=?').bind(match.id).first();if(JSON.parse(stored.data).status==='complete')break;}while(Date.now()<end);
 const m=JSON.parse(stored.data);assert.equal(m.status,'complete');assert.equal(m.winner,match.a);assert.equal(m.votesA,1);
});
test('large bracket fits D1 transactions and preserves 128 candidates',async()=>{
 const created=await api('create',null,{name:'Large bracket',candidates:Array.from({length:128},(_,i)=>({name:`Candidate ${i+1}`}))});assert.equal(created.status,200);const {id,organizerToken}=created.data;const s=await snapshot(id);assert.equal(s.tournament.candidates.length,128);const start=await api(`${id}/start`,organizerToken,{});assert.equal(start.status,200);assert.equal((await api(`${id}/reset`,organizerToken,{})).status,200);const reset=await snapshot(id);assert.equal(reset.status,'lobby');assert.equal(reset.tournament.candidates.length,128);assert.equal(reset.tournament.currentMatchId,null);
});
test('room participants still receive WebSocket updates after serialized writes', {timeout:5000}, async()=>{
 const {id,tokens,match}=await setup();const upgrade=await mf.dispatchFetch(`http://localhost/api/ws/${id}`,{headers:{Upgrade:'websocket'}});assert.equal(upgrade.status,101);const socket=upgrade.webSocket;assert.ok(socket);socket.accept();
 try{const received=new Promise(resolve=>socket.addEventListener('message',e=>resolve(JSON.parse(e.data)),{once:true}));const result=await api(`${id}/vote`,tokens[1],scoped(match,{candidateId:match.a}));assert.equal(result.status,200);assert.deepEqual(await received,{type:'update'});}finally{socket.close();}
});
