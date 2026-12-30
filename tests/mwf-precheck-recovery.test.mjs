import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,existsSync,writeFileSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {runMwfCli} from '../scripts/ops-mwf.mjs'
import {openDeliveryStore,deliveryId,runDelivery} from '../scripts/lib/mwf-delivery.mjs'
import {durableState} from '../scripts/lib/mwf-candidate-supply.mjs'
import {AUTO_IMAGE_OPERATION_VERSION} from '../scripts/lib/mwf-auto-images.mjs'
import {inventoryHash,comparisonSet} from '../scripts/lib/mwf-inventory.mjs'
import {topicContentVersion} from '../src/lib/tieredPublication.mjs'
import {PRECHECK_REQUEST_VERSION} from '../scripts/lib/mwf-precheck.mjs'
// Synthetic state and transports only.
const slot='2026-09-14T08:30:00+09:00',base={id:'topic',title:'Synthetic',category:'その他',status:'approved'},version=topicContentVersion(base)
const OLD_PATH='content/posts/2026-08-01-synthetic-old.md'
function fixture({decision='related',entries=[],prepare}={}){
 const root=mkdtempSync(join(tmpdir(),'mwf-precheck-recovery-')),inventoryRaw=JSON.stringify({payload:{schema:2,entries,quarantine:[],usedTopicIds:[]}}),calls=[]
 let raw
 const options={candidateSupplyEnabled:false,autoImagesEnabled:false,inventoryAnchor:inventoryHash(inventoryRaw),readText:()=>inventoryRaw,now:()=>new Date('2026-09-15T03:00:00Z'),
  env:{MWF_STATE_ROOT:root,MWF_TOPICS_PATH:'/synthetic/topics.csv',MWF_INVENTORY_PATH:'/synthetic/inventory.json',MWF_RUNNER_VERSION:'a'.repeat(40),OPENAI_API_KEY:'synthetic-generator-key',TELEGRAM_BOT_TOKEN:'synthetic-bot',TELEGRAM_CHAT_ID:'synthetic-teacher'},
  serverClient:{prepare:prepare??(async({topicVersion})=>({status:'ready',topicVersion,comparisonHash:comparisonSet(entries).hash})),reflect:async item=>({authenticated:true,source:'production-admin',path:item.path,originBlob:item.blob,blob:item.blob,contentVersion:item.contentVersion,reviewable:true,published:false})},
  spawnImpl:(command,args,spawnOptions)=>{
   if(command==='/opt/homebrew/bin/gh'){
    const endpoint=args[5];let value
    if(endpoint.includes('/git/ref/'))value={object:{sha:'a'.repeat(40)}}
    else if(endpoint.includes('/content/posts?')||endpoint.includes('/data/mwf/claims?'))value=[]
    else value={encoding:'base64',content:Buffer.from(JSON.stringify({images:[]})).toString('base64')}
    return{status:0,stdout:JSON.stringify(value)}
   }
   const op=args[0];if(op==='status')return{status:0,stdout:''};if(op==='show')return{status:1,stdout:''};if(op==='hash-object'){raw=spawnOptions.input;return{status:0,stdout:'b'.repeat(40)}};const path=openDeliveryStore(root).read().find(item=>item.state==='saved')?.path;return{status:0,stdout:op==='rev-parse'?'a'.repeat(40):op==='write-tree'?'c'.repeat(40):op==='commit-tree'?'d'.repeat(40):op==='diff-tree'?path:op==='ls-remote'?`${'d'.repeat(40)} refs/heads/main\n`:''}
  },
  fetchImpl:async(url,request)=>{calls.push({url,request});if(url.includes('openai.com')){const input=JSON.parse(request.body),check=input.messages[0].role==='system';return{ok:true,status:200,json:async()=>({id:'actual-generator',choices:[{finish_reason:'stop',message:{content:check?JSON.stringify({decision}):'## Synthetic\nPublic editorial.'}}]})}}return{ok:true,json:async()=>({ok:true,result:{message_id:1}})}}}
 const store=openDeliveryStore(root)
 const failed=(topic={...base,serverTopicVersion:version})=>store.save({id:deliveryId(slot,base.id),slot,topicId:base.id,topic,state:'generation-failed',stage:'generation',generationReason:null})
 const journal=value=>durableState(join(root,'generated-images'),`image-${version}`).write({status:'regeneration-authorized',topicId:base.id,topicVersion:version,operation:AUTO_IMAGE_OPERATION_VERSION,revokedRejections:[{hash:'a'.repeat(64),revokedAt:'2026-09-14T05:00:00.000Z'}],...value})
 const run=async()=>{let out;const code=await runMwfCli(['--production','--recover-topic',base.id],{productionOptions:options,wait:async()=>{},monotonicNow:()=>0,output:value=>{out=value}});return{code,out}}
 const aiChecks=()=>calls.filter(c=>c.url.includes('openai.com')&&JSON.parse(c.request.body).messages[0].role==='system').length
 return{root,options,calls,store,failed,journal,run,aiChecks,getRaw:()=>raw,item:()=>store.read()[0]}
}
test('a precheck stop is recorded on the delivery record with its decision',async()=>{
 for(const [decision,reason] of [['related','precheck_related'],['other','precheck_unknown']]){
  const f=fixture({decision});f.failed();const {code,out}=await f.run()
  assert.equal(code,1);assert.equal(f.item().state,decision==='related'?'precheck-held':'generation-failed');assert.equal(f.item().generationReason,reason);assert.equal(out.items[0].generationReason,reason);assert.equal(f.getRaw(),undefined)
 }
})
test('a server prepare stop is recorded on the delivery record',async()=>{
 const f=fixture({prepare:async()=>({status:'hold',reason:'prepare_evidence_stale'})});f.failed();await f.run()
 assert.equal(f.item().generationReason,'prepare_evidence_stale');assert.equal(f.aiChecks(),0)
 const silent=fixture({prepare:async()=>({status:'unavailable'})});silent.failed();await silent.run()
 assert.equal(silent.item().generationReason,'server_prepare_pending')
})
test('an exact duplicate records the matched article path, and later success clears it',async()=>{
 const entries=[{path:OLD_PATH,source:'canonical',blob:'e'.repeat(64),gitBlob:'f'.repeat(40),quarantine:false,metadata:{title:'Synthetic',category:'その他'}}]
 for(const prepare of [undefined,async()=>({status:'hold',reason:'duplicate_metadata'})]){
  const f=fixture({entries,prepare});f.failed();f.journal();const {out}=await f.run()
  assert.equal(f.item().generationReason,'duplicate_metadata');assert.equal(f.item().generationMatch,OLD_PATH);assert.equal(out.items[0].generationMatch,OLD_PATH);assert.equal(f.getRaw(),undefined)
 }
 const store=openDeliveryStore(mkdtempSync(join(tmpdir(),'mwf-precheck-clear-')))
 store.save({id:deliveryId(slot,base.id),slot,topicId:base.id,state:'generation-failed',stage:'generation',generationReason:'duplicate_metadata',generationMatch:OLD_PATH})
 await runDelivery({store,slot,onlyTopic:base.id,topicId:base.id,adapters:{generate:async()=>({status:'not-generated',reason:'precheck_related'})}})
 assert.equal(store.read()[0].generationReason,'precheck_related');assert.equal(store.read()[0].generationMatch,'unknown')
})
test('an authorized image regeneration is not stopped by a new or cached overlap judgement',async()=>{
 for(const cached of [false,true]){
  const f=fixture();f.failed();f.journal()
  const cache=join(f.root,'mac-draft-prechecks.jsonl'),key=inventoryHash(`${PRECHECK_REQUEST_VERSION}:${inventoryHash(`${version}:${comparisonSet([]).hash}`)}`),line=JSON.stringify({key,status:'hold',reason:'precheck_related',httpStatus:200})+'\n'
  if(cached)writeFileSync(cache,line)
  const {code}=await f.run()
  assert.equal(code,0);assert.equal(f.item().state,'notified');assert.equal(f.item().generationReason,null);assert.equal(f.aiChecks(),0);assert.match(f.getRaw(),/draft: true/);assert.match(f.getRaw(),/reviewed: false/)
  // No clear verdict is fabricated in the precheck cache.
  if(cached)assert.equal(readFileSync(cache,'utf8'),line);else assert.equal(existsSync(cache),false)
 }
})
test('the exemption also covers later states of the same authorized regeneration',async()=>{
 for(const status of ['saved','deployed-pending','ready','rejected']){const f=fixture();f.failed();f.journal({status});await f.run();assert.equal(f.aiChecks(),0,status)}
})
test('without matching revocation evidence the precheck still applies',async()=>{
 const cases={
  noJournal:f=>f.failed(),
  neverRevoked:f=>{f.failed();f.journal({status:'rejected',revokedRejections:undefined})},
  emptyHistory:f=>{f.failed();f.journal({revokedRejections:[]})},
  otherTopic:f=>{f.failed();f.journal({topicId:'other'})},
  otherVersion:f=>{f.failed();f.journal({topicVersion:'0'.repeat(64)})},
  otherOperation:f=>{f.failed();f.journal({operation:'other'})},
  neverPassedSelection:f=>{f.failed(base);f.journal()},
  corruptJournal:f=>{f.failed();mkdirSync(join(f.root,'generated-images'),{recursive:true});writeFileSync(join(f.root,'generated-images',`image-${version}.json`),'{')},
 }
 for(const [name,arrange] of Object.entries(cases)){
  const f=fixture();arrange(f);await f.run()
  assert.equal(f.aiChecks(),1,name);assert.equal(f.item().state,'precheck-held',name);assert.equal(f.item().generationReason,'precheck_related',name);assert.equal(f.getRaw(),undefined,name)
 }
})

const verdictKey=inventoryHash(`${version}:${comparisonSet([]).hash}`)
const cacheLine=(key,reason)=>JSON.stringify({key,status:'hold',reason,httpStatus:200,errorCode:'unknown'})+'\n'
test('holds judged under older criteria never block the new request version',async()=>{
 const keys={v2:inventoryHash(`json-context-v2:${verdictKey}`),v3:inventoryHash(`json-context-v3-luna:${verdictKey}`),unversioned:verdictKey}
 for(const [name,key] of Object.entries(keys))for(const reason of name==='unversioned'?['precheck_related','precheck_ambiguous']:['precheck_related','precheck_ambiguous','precheck_unknown']){
  const f=fixture({decision:'clear'});f.failed();const path=join(f.root,'mac-draft-prechecks.jsonl'),old=cacheLine(key,reason);writeFileSync(path,old)
  const {code}=await f.run()
  assert.equal(code,0,name);assert.equal(f.aiChecks(),1,name);assert.equal(f.item().state,'notified',name);assert.match(f.getRaw(),/reviewed: false/)
  assert.ok(readFileSync(path,'utf8').startsWith(old),name)
 }
})
test('a hold judged under the new request version is reused without another provider call',async()=>{
 const f=fixture({decision:'clear'});f.failed()
 writeFileSync(join(f.root,'mac-draft-prechecks.jsonl'),cacheLine(inventoryHash(`${PRECHECK_REQUEST_VERSION}:${verdictKey}`),'precheck_related'))
 await f.run()
 assert.equal(f.aiChecks(),0);assert.equal(f.item().generationReason,'precheck_related');assert.equal(f.getRaw(),undefined)
})

function supplyRows(f,rows){
 const spawn=f.options.spawnImpl
 f.options.spawnImpl=(command,args,opts)=>{
  if(args[5]?.includes('article-topics')){
   const csv='id,title,category,status\n'+rows.map(({id,title})=>`${id},${title},その他,approved\n`).join('')
   return{status:0,stdout:JSON.stringify({encoding:'base64',content:Buffer.from(csv).toString('base64')})}
  }
  return spawn(command,args,opts)
 }
}
test('legacy related failure survives seven restarts, without retrying generation or blocking the next slot',async()=>{
 const f=fixture({decision:'clear'}),rows=[base,{id:'next',title:'Next synthetic'}]
 supplyRows(f,rows)
 f.options.now=()=>new Date('2026-09-15T23:30:00Z')
 f.store.save({id:deliveryId(slot,base.id),slot,topicId:base.id,topic:{...base,serverTopicVersion:version},state:'generation-failed',stage:'generation',generationReason:'precheck_related'})
 const log=join(f.root,'events.jsonl'),original=readFileSync(log,'utf8')
 const prepared=[],prepare=f.options.serverClient.prepare
 f.options.serverClient.prepare=async input=>{prepared.push(input.topicId);return prepare(input)}
 let out
 await runMwfCli(['--production'],{productionOptions:f.options,output:value=>out=value})
 assert.deepEqual(out.items.map(item=>item.state),['precheck-held','notified'])
 assert.equal(out.items[0].slot,slot)
 assert.equal(out.items[0].generationMatch,'unknown')
 assert.equal(out.items[1].topicId,'next')
 const after=readFileSync(log,'utf8')
 assert.ok(after.startsWith(original))
 f.journal() // Image revocation is not authority to clear a related hold.
 for(let i=0;i<7;i++)await f.run()
 assert.equal(readFileSync(log,'utf8'),after)
 assert.deepEqual(prepared,['next','next'])
 assert.equal(f.aiChecks(),1)
 assert.equal(f.calls.filter(c=>c.url.includes('telegram')).length,1)
})

test('related hold is rechecked only after an adopted version or comparison change and cannot clear on unverified adoption',async()=>{
 for(const change of ['topic','corpus']){
  const f=fixture(),rows=[base]
  supplyRows(f,rows)
  f.failed()
  let prepared=0,ready=true,entries=[]
  f.options.serverClient.prepare=async({topicVersion})=>{prepared++;return ready?{status:'ready',topicVersion,comparisonHash:comparisonSet(entries).hash}:{status:'hold',reason:'topic_adoption_unproven'}}
  await f.run()
  const initial=f.item().precheckKey,cache=join(f.root,'mac-draft-prechecks.jsonl'),old=readFileSync(cache,'utf8')
  assert.match(initial,/^[a-f0-9]{64}$/)
  assert.equal(JSON.parse(old.trim().split('\n').at(-1)).matchedPath,'unknown')
  await f.run()
  assert.equal(prepared,1)
  if(change==='topic')rows[0]={...base,title:'Updated synthetic'}
  else{
   entries=[{path:OLD_PATH,source:'canonical',blob:'e'.repeat(64),gitBlob:'f'.repeat(40),quarantine:false,metadata:{title:'Other',category:'その他'}}]
   const inventory=JSON.stringify({payload:{schema:2,entries,quarantine:[],usedTopicIds:[]}})
   f.options.readText=()=>inventory
   f.options.inventoryAnchor=inventoryHash(inventory)
  }
  ready=false
  await f.run()
  assert.equal(f.aiChecks(),1)
  assert.equal(f.item().state,'precheck-held')
  ready=true
  if(change==='topic')f.options.fetchImpl=fixture({decision:'clear'}).options.fetchImpl
  await f.run()
  assert.ok(readFileSync(cache,'utf8').startsWith(old))
  if(change==='topic'){
   assert.equal(f.item().state,'notified')
   assert.equal(f.item().topic.serverTopicVersion,topicContentVersion(rows[0]))
   assert.match(f.getRaw(),/reviewed: false/)
  }else{
   assert.equal(f.item().state,'precheck-held')
   assert.notEqual(f.item().precheckKey,initial)
   await f.run()
   assert.equal(f.aiChecks(),2)
   assert.equal(f.getRaw(),undefined)
  }
 }
})

test('retry-only and off-day never reassess a held generation, while a scheduled run with no unused topics can',async()=>{
 const f=fixture(),rows=[base]
 supplyRows(f,rows)
 f.failed()
 await f.run()
 rows[0]={...base,title:'Revised title'}
 const before=readFileSync(join(f.root,'events.jsonl'),'utf8')
 let result
 for(const args of [[],['--retry-only']]){
  await runMwfCli(['--production',...args],{productionOptions:f.options,output:v=>result=v})
  assert.equal(f.aiChecks(),1)
  assert.equal(readFileSync(join(f.root,'events.jsonl'),'utf8'),before)
  f.options.now=()=>new Date('2026-09-15T23:30:00Z')
 }
 await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v})
 assert.equal(result.intakeError,'no-unused-topic')
 assert.equal(f.aiChecks(),2)
 assert.equal(f.item().state,'precheck-held')
 assert.equal(f.getRaw(),undefined)
})
