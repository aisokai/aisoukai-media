import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createProductionRuntime,createGithubServerTransport} from '../scripts/lib/mwf-production.mjs'
import {runMwfCli as runMwfCliImpl} from '../scripts/ops-mwf.mjs'
const runMwfCli=(args,options)=>runMwfCliImpl(args,{wait:async()=>{},monotonicNow:()=>0,...options})
import {openDeliveryStore} from '../scripts/lib/mwf-delivery.mjs'
import {comparisonProjection} from '../scripts/lib/mwf-human-comparisons.mjs'
import {inventoryHash,comparisonSet} from '../scripts/lib/mwf-inventory.mjs'
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'mwf-mac-server-')),inventoryRaw=JSON.stringify({unsigned:true,payload:{schema:2,entries:[],quarantine:[],usedTopicIds:[]}}),calls=[],git=[],topic={id:'topic',title:'Synthetic',category:'その他',status:'approved'}
 const env={MWF_STATE_ROOT:root,MWF_TOPICS_PATH:'/synthetic/topics.csv',MWF_INVENTORY_PATH:'/synthetic/inventory.json',MWF_RUNNER_VERSION:'a'.repeat(40),OPENAI_API_KEY:'synthetic-generator-key',TELEGRAM_BOT_TOKEN:'synthetic-bot',TELEGRAM_CHAT_ID:'synthetic-teacher'}
 let raw,adopted=true,serverReady=true,published=false
 const options={candidateSupplyEnabled:false,autoImagesEnabled:false,env,inventoryAnchor:inventoryHash(inventoryRaw),readText:()=>inventoryRaw,now:()=>new Date('2026-09-13T23:30:00Z'),serverClient:{prepare:async({topicVersion})=>({status:serverReady?'ready':'hold',reason:'topic_adoption_unproven',topicVersion,comparisonHash:comparisonSet([]).hash}),reflect:async item=>({status:'draft-review-required',reason:'server_reviewer_configuration_missing',authenticated:true,source:'production-admin',path:item.path,originBlob:item.blob,blob:published?'e'.repeat(64):item.blob,contentVersion:published?'f'.repeat(64):item.contentVersion,reviewable:true,published})},
 spawnImpl:(command,args,options)=>{
  if(command==='/opt/homebrew/bin/gh'){
   assert.equal(args[0],'api');assert.equal(args[2],'github.com');assert.equal(args[4],'GET');assert.deepEqual(Object.keys(options.env).sort(),['GH_NO_UPDATE_NOTIFIER','GH_PROMPT_DISABLED','HOME','PATH'])
   const endpoint=args[5];let value
   if(endpoint.includes('topic-adoptions')){if(!adopted)return{status:1,stderr:'HTTP 404'};value={encoding:'base64',content:'e30='}}
   else if(endpoint.includes('article-topics'))value={encoding:'base64',content:Buffer.from('id,title,category,status\ntopic,Synthetic,その他,approved\n').toString('base64')}
   else if(endpoint.includes('/git/ref/'))value={object:{sha:'a'.repeat(40)}}
   else if(endpoint.includes('/content/posts?')||endpoint.includes('/data/mwf/claims?'))value=[]
   else value={encoding:'base64',content:Buffer.from(JSON.stringify({images:[]})).toString('base64')}
   return{status:0,stdout:JSON.stringify(value)}
  }
  git.push({args,options});const op=args[0];if(op==='status')return{status:0,stdout:''};if(op==='show')return{status:1,stdout:''};if(op==='hash-object'){raw=options.input;return{status:0,stdout:'b'.repeat(40)}};const path=openDeliveryStore(root).read()[0]?.path;return{status:0,stdout:op==='rev-parse'?'a'.repeat(40):op==='write-tree'?'c'.repeat(40):op==='commit-tree'?'d'.repeat(40):op==='diff-tree'?path:op==='ls-remote'?`${'d'.repeat(40)} refs/heads/main\n`:''}
 },fetchImpl:async(url,options)=>{calls.push({url,options});if(url.includes('openai.com')){const input=JSON.parse(options.body);assert.equal(input.model,'gpt-6-luna');assert.equal(input.reasoning_effort,'low');return{ok:true,status:200,json:async()=>({id:'actual-generator',choices:[{finish_reason:'stop',message:{content:input.messages[0].role==='system'?'{"decision":"clear"}':'## Synthetic\nPublic editorial.'}}]})}}return{ok:true,json:async()=>({ok:true,result:{message_id:1}})}}}
 return{root,options,calls,git,getRaw:()=>raw,setAdopted:v=>adopted=v,setReady:v=>serverReady=v,setPublished:v=>published=v,topic}
}
test('Mac without admin/GitHub secret generates only unreviewed draft, syncs using native helper and notifies exact server pending reflection',async()=>{const f=fixture();let result;assert.equal(await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v}),0);assert.match(f.getRaw(),/draft: true/);assert.match(f.getRaw(),/reviewed: false/);assert.doesNotMatch(f.getRaw(),/tiered_review_proof/);assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,2);assert.equal(f.git.find(c=>c.args[0]==='push').options.env.GIT_CONFIG_VALUE_0,'!/opt/homebrew/bin/gh auth git-credential');assert.equal(result.items[0].state,'notified');await runMwfCli(['--production'],{productionOptions:f.options,output:()=>{}});assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,2)})
test('missing adoption sends one intake alert without generation; stale server ready prevents generation',async()=>{const f=fixture();f.setAdopted(false);let result;assert.equal(await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v}),1);assert.equal(result.candidateHolds[0].reason,'topic_adoption_missing');assert.equal(f.calls.filter(c=>!c.url.includes('telegram')).length,0);assert.equal(f.git.some(c=>c.args[0]==='push'),false);f.setAdopted(true);f.setReady(false);await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v});assert.equal(f.calls.filter(c=>!c.url.includes('telegram')).length,0)})
test('server-verified published bytes can differ from original draft but must bind its origin hash',async()=>{const f=fixture();f.setPublished(true);assert.equal(await runMwfCli(['--production'],{productionOptions:f.options,output:()=>{}}),0);const item=openDeliveryStore(f.root).read()[0];assert.equal(item.deliveredBlob,'e'.repeat(64));assert.equal(item.serverPublished,true);assert.match(f.calls.at(-1).options.body,/公開反映/)})
test('saved sync retry continues with broken new intake and no regeneration',async()=>{const f=fixture(),spawn=f.options.spawnImpl;f.options.spawnImpl=(c,a,o)=>a[0]==='push'?{status:1,stdout:''}:spawn(c,a,o);await runMwfCli(['--production'],{productionOptions:f.options,output:()=>{}});assert.equal(openDeliveryStore(f.root).read()[0].state,'sync-failed');f.options.spawnImpl=spawn;f.options.readText=()=>{throw Error('broken inventory')};delete f.options.env.OPENAI_API_KEY;await runMwfCli(['--production'],{productionOptions:f.options,output:()=>{}});assert.equal(openDeliveryStore(f.root).read()[0].state,'notified');assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,2)})
test('protected candidate is rejected before any generation transport',async()=>{const f=fixture(),runtime=createProductionRuntime(f.options);const result=await runtime.adapters.generate({slot:runtime.slot,topic:{...f.topic,sensitive_data:'true'},idempotencyKey:'synthetic'});assert.equal(result.status,'not-generated');assert.equal(f.calls.filter(c=>!c.url.includes('telegram')).length,0)})


test('server transport uses only existing native GitHub auth at the fixed origin and never forwards failure details',async()=>{
 const native={PATH:'/synthetic'},calls=[]
 let failed=false
 const transport=createGithubServerTransport({native,spawnImpl:(command,args,options)=>{
  calls.push('auth');assert.equal(command,'/opt/homebrew/bin/gh');assert.deepEqual(args,['auth','token','--hostname','github.com']);assert.equal(options.env,native)
  return failed?{status:1,stderr:'synthetic-private-diagnostic'}:{status:0,stdout:'synthetic_existing_github_identity\n'}
 },request:async(url,options)=>{calls.push('request');assert.equal(options.headers.Authorization,'Bearer synthetic_existing_github_identity');assert.equal(options.headers['Content-Type'],'application/json');return{ok:true}}})
 await assert.rejects(transport('https://unrelated.invalid',{}),/server_auth_destination_rejected/)
 assert.equal(calls.length,0)
 assert.equal((await transport('https://aisoukai-media.vercel.app/api/mwf',{headers:{'Content-Type':'application/json'}})).ok,true)
 failed=true
 await assert.rejects(transport('https://aisoukai-media.vercel.app/api/mwf',{}),{message:'server_auth_unavailable'})
 assert.deepEqual(calls,['auth','request','auth'])
})

test('native comparison rejects unknown historical listing without fetching article bytes or generating',async()=>{
 const f=fixture(),spawn=f.options.spawnImpl;let bodyReads=0
 f.options.spawnImpl=(command,args,options)=>{const endpoint=args[5]??'';if(endpoint.includes('/content/posts?'))return{status:0,stdout:JSON.stringify([{type:'file',path:'content/posts/2026-08-01-unknown.md',sha:'e'.repeat(40)}])};if(endpoint.includes('/content/posts/')){bodyReads++;throw Error('historical_body_read_forbidden')}return spawn(command,args,options)}
 await runMwfCli(['--production'],{productionOptions:f.options,output:()=>{}})
 assert.equal(bodyReads,0);assert.equal(f.calls.filter(c=>!c.url.includes('telegram')).length,0)
})

test('explicit Tuesday recovery uses true elapsed Monday slot, filters one topic, default Tuesday stays retry only',async()=>{
 const f=fixture();f.options.now=()=>new Date('2026-09-15T03:00:00Z');let result
 await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v});assert.equal(f.calls.filter(c=>!c.url.includes('telegram')).length,0)
 await runMwfCli(['--production','--recover-topic','topic'],{productionOptions:f.options,output:v=>result=v})
 assert.equal(result.items.length,1);assert.equal(result.items[0].topicId,'topic');assert.equal(result.items[0].slot,'2026-09-14T08:30:00+09:00');assert.equal(result.items[0].state,'notified')
 f.options.now=()=>new Date('2026-09-17T03:00:00Z');await runMwfCli(['--production','--recover-topic','topic'],{productionOptions:f.options,output:v=>result=v})
 assert.equal(result.items[0].slot,'2026-09-14T08:30:00+09:00');assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,2)
})
test('recovery cannot select another topic or execute unrelated queued work',async()=>{
 const f=fixture(),store=openDeliveryStore(f.root)
 store.save({id:'d'.repeat(64),slot:'2026-09-11T08:30:00+09:00',topicId:'other',state:'selected',stage:'generation'})
 let result;await runMwfCli(['--production','--recover-topic','missing'],{productionOptions:f.options,output:v=>result=v})
 assert.equal(result.items.length,0);assert.equal(result.lastSuccessAt,null);assert.equal(f.calls.filter(c=>!c.url.includes('telegram')).length,0);assert.equal(store.read()[0].state,'selected')
})
test('occupied recovery slot fails before selection or paid work',async()=>{
 const f=fixture(),store=openDeliveryStore(f.root);store.save({id:'d'.repeat(64),slot:'2026-09-14T08:30:00+09:00',topicId:'other',state:'selected',stage:'generation'})
 let result;await runMwfCli(['--production','--recover-topic','topic'],{productionOptions:f.options,output:v=>result=v})
 assert.equal(result.intakeError,'slot_or_topic_already_reserved');assert.equal(f.calls.filter(c=>!c.url.includes('telegram')).length,0);assert.equal(store.read().length,1)
})
test('metadata runtime check only GETs authenticated fixed diagnostics and emits allowlisted metadata',async()=>{
 const f=fixture(),spawn=f.options.spawnImpl
 f.options.spawnImpl=(command,args,options)=>args[0]==='auth'?{status:0,stdout:'synthetic_existing_github_identity\n'}:spawn(command,args,options)
 let calls=0;f.options.fetchImpl=async(url,options)=>{calls++;assert.equal(url,'https://aisoukai-media.vercel.app/api/mwf');assert.equal(options.method,'GET');return{ok:true,url,redirected:false,json:async()=>({status:'server-authority',aiReviewerAvailable:false,adoptionCount:9,inventoryAnchor:f.options.inventoryAnchor,ignored:'must not emit'})}}
 let result;assert.equal(await runMwfCli(['--production','--check-runtime'],{productionOptions:f.options,output:v=>result=v}),0)
 assert.equal(calls,1);assert.equal(result.adoptionCount,9);assert.equal(result.serverReviewerAvailable,false);assert.equal(Object.hasOwn(result,'ignored'),false);assert.equal(openDeliveryStore(f.root).read().length,0);assert.equal(f.git.some(c=>c.args[0]==='push'),false)
})

test('targeted later-day recovery resumes saved artifact and its original slot without regenerating',async()=>{
 const f=fixture(),spawn=f.options.spawnImpl
 f.options.spawnImpl=(command,args,options)=>args[0]==='push'?{status:1,stdout:''}:spawn(command,args,options)
 await runMwfCli(['--production','--recover-topic','topic'],{productionOptions:f.options,output:()=>{}})
 assert.equal(openDeliveryStore(f.root).read()[0].state,'sync-failed')
 f.options.spawnImpl=spawn;f.options.now=()=>new Date('2026-09-17T03:00:00Z');let result
 await runMwfCli(['--production','--recover-topic','topic'],{productionOptions:f.options,output:v=>result=v})
 assert.equal(result.items[0].state,'notified');assert.equal(result.items[0].slot,'2026-09-14T08:30:00+09:00');assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,2)
})

test('precheck provider rejection remains classified on replay without another call',async()=>{
 const f=fixture();let calls=0,result
 f.options.fetchImpl=async(url)=>{if(url.includes('telegram'))return{ok:true,json:async()=>({ok:true,result:{message_id:1}})};calls++;return{ok:false,status:400,json:async()=>({error:{code:'unsupported_value',message:'DO_NOT_EMIT'}})}}
 for(let i=0;i<2;i++){await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v});assert.equal(result.candidateHolds[0].reason,'precheck_request_rejected');assert.doesNotMatch(JSON.stringify(result),/DO_NOT_EMIT/)}
 assert.equal(calls,1)
})
test('known cached unknown is retained without cache mutation or provider call',async()=>{
 const {writeFileSync,readFileSync}=await import('node:fs'),{topicContentVersion}=await import('../src/lib/tieredPublication.mjs')
 const f=fixture(),path=join(f.root,'mac-draft-prechecks.jsonl'),key=inventoryHash(`${topicContentVersion(f.topic)}:${comparisonSet([]).hash}`),raw=JSON.stringify({key,status:'hold',reason:'precheck_unknown'})+'\n'
 writeFileSync(path,raw);let result
 await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v})
 assert.equal(result.candidateHolds[0].reason,'precheck_unknown');assert.equal(f.calls.filter(c=>!c.url.includes('telegram')).length,0);assert.equal(readFileSync(path,'utf8'),raw)
})

test('proven invalid legacy request is repaired once under new key without changing old record',async()=>{
 const {writeFileSync,readFileSync}=await import('node:fs'),{topicContentVersion}=await import('../src/lib/tieredPublication.mjs')
 for(const outcome of ['related','timeout']){
 const f=fixture(),path=join(f.root,'mac-draft-prechecks.jsonl'),key=inventoryHash(`${topicContentVersion(f.topic)}:${comparisonSet([]).hash}`),raw=JSON.stringify({key,status:'hold',reason:'metadata_precheck'})+'\n'
 writeFileSync(path,raw);let calls=0,result
 f.options.fetchImpl=async(url,options)=>{if(url.includes('telegram'))return{ok:true,json:async()=>({ok:true,result:{message_id:1}})};calls++;assert.ok(JSON.parse(options.body).messages.some(m=>/json/i.test(m.content)));if(outcome==='timeout')throw Error('synthetic timeout');return{status:200,ok:true,json:async()=>({choices:[{finish_reason:'stop',message:{content:'{"decision":"related"}'}}]})}}
 for(let i=0;i<2;i++)await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v})
 assert.equal(calls,1);assert.equal(result.candidateHolds[0].reason,outcome==='related'?'precheck_related':'precheck_unknown');assert.ok(readFileSync(path,'utf8').startsWith(raw));assert.equal(openDeliveryStore(f.root).read().length,0)
 }
})

test('cached ambiguous creates one unreviewed draft and review request after exact server reflection without rechecking provider',async()=>{
 const {writeFileSync}=await import('node:fs'),{topicContentVersion}=await import('../src/lib/tieredPublication.mjs'),{PRECHECK_REQUEST_VERSION}=await import('../scripts/lib/mwf-precheck.mjs')
 for(const requestVersion of [PRECHECK_REQUEST_VERSION]){
 const f=fixture(),legacyKey=inventoryHash(`${topicContentVersion(f.topic)}:${comparisonSet([]).hash}`),key=inventoryHash(`${requestVersion}:${legacyKey}`)
 writeFileSync(join(f.root,'mac-draft-prechecks.jsonl'),JSON.stringify({key,status:'hold',reason:'precheck_ambiguous',httpStatus:200,errorCode:'unknown'})+'\n')
 let result
 for(let i=0;i<2;i++)assert.equal(await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v}),0)
 assert.equal(result.items.length,1);assert.equal(result.items[0].state,'notified');assert.match(f.getRaw(),/draft: true/);assert.match(f.getRaw(),/reviewed: false/);assert.match(f.getRaw(),/auto_approved: false/);assert.doesNotMatch(f.getRaw(),/tiered_review_proof/)
 const item=openDeliveryStore(f.root).read()[0];assert.equal(item.topic.metadataReviewReason,'metadata_review_required');assert.equal(item.serverPublished,false);assert.equal(item.deliveredBlob,item.blob)
 assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,1);assert.equal(f.calls.filter(c=>c.url.includes('telegram')).length,1);assert.match(f.calls.at(-1).options.body,/先生の内容確認・承認/)
 }
})
test('related, rejected and unknown prechecks never generate',async()=>{
 for(const kind of ['related','http','unknown']){
 const f=fixture();let calls=0,result
 f.options.fetchImpl=async(url)=>{if(url.includes('telegram'))return{ok:true,json:async()=>({ok:true,result:{message_id:1}})};calls++;return{status:kind==='http'?400:200,ok:kind!=='http',json:async()=>kind==='related'?{choices:[{finish_reason:'stop',message:{content:'{"decision":"related"}'}}]}:{}}}
 await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v})
 assert.equal(calls,1);assert.equal(result.items.length,0);assert.equal(f.getRaw(),undefined);assert.equal(f.git.some(c=>c.args[0]==='push'),false)
 }
})

test('ambiguous evidence under legacy key is preserved and rejudged once under the new request version',async()=>{
 const {writeFileSync,readFileSync}=await import('node:fs'),{topicContentVersion}=await import('../src/lib/tieredPublication.mjs')
 const f=fixture(),path=join(f.root,'mac-draft-prechecks.jsonl'),key=inventoryHash(`${topicContentVersion(f.topic)}:${comparisonSet([]).hash}`),raw=JSON.stringify({key,status:'hold',reason:'precheck_ambiguous',httpStatus:200,requestVersion:'json-context-v2'})+'\n'
 writeFileSync(path,raw);let result
 let calls=0
 f.options.fetchImpl=async url=>{if(url.includes('telegram'))return{ok:true,json:async()=>({ok:true,result:{message_id:1}})};calls++;return{status:200,ok:true,json:async()=>({choices:[{finish_reason:'stop',message:{content:'{"decision":"related"}'}}]})}}
 for(let i=0;i<2;i++)await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v})
 assert.equal(calls,1);assert.equal(result.items.length,0);assert.equal(result.candidateHolds[0].reason,'precheck_related');assert.ok(readFileSync(path,'utf8').startsWith(raw))
})

test('Mac selects next topic after Human approval using receipts and metadata only',async()=>{
 const {metadataEntry}=await import('../scripts/lib/mwf-inventory.mjs'),{signBlogEvidence}=await import('../src/lib/tieredPublication.mjs')
 const f=fixture(),spawn=f.options.spawnImpl,path='content/posts/2026-09-18-existing.md',old=Buffer.from('---\ntitle: Prior\nexcerpt: Prior excerpt\ncategory: その他\nreviewed: false\n---\nSynthetic body'),raw=Buffer.from(old.toString().replace('reviewed: false','reviewed: true')),entry=metadataEntry({path,raw:old,source:'canonical'}),approved=metadataEntry({path,raw,source:'canonical'})
 const inventoryRaw=JSON.stringify({payload:{schema:2,entries:[entry],quarantine:[],usedTopicIds:[]}}),receipt=signBlogEvidence('human-approved-baseline',{path,rawVersion:inventoryHash(raw),contentVersion:'a'.repeat(64),humanAction:'authenticated_admin_approve',reviewedBy:'Synthetic',reviewedAt:'2026-09-19T01:00:00Z'},'synthetic'),receiptPath=`data/mwf/human-approvals/${inventoryHash(raw)}.json`
 f.options.readText=()=>inventoryRaw;f.options.inventoryAnchor=inventoryHash(inventoryRaw);f.options.serverClient.prepare=async({topicVersion})=>({status:'ready',topicVersion,comparisonHash:comparisonSet([entry,comparisonProjection({path,sha:approved.gitBlob},entry.metadata)].sort((a,b)=>`${a.path}:${a.blob}`.localeCompare(`${b.path}:${b.blob}`))).hash})
 let bodyReads=0
 f.options.spawnImpl=(command,args,options)=>{const endpoint=args[5]??'';if(endpoint.includes('contents/content/posts?'))return{status:0,stdout:JSON.stringify([{type:'file',path,sha:approved.gitBlob}])};if(endpoint.includes('contents/content/posts/')){bodyReads++;throw Error('forbidden_body_read')};if(endpoint.includes('human-approvals?'))return{status:0,stdout:JSON.stringify([{type:'file',path:receiptPath}])};if(endpoint.includes(receiptPath))return{status:0,stdout:JSON.stringify({encoding:'base64',content:Buffer.from(JSON.stringify(receipt)).toString('base64')})};return spawn(command,args,options)}
 let result;assert.equal(await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v}),0);assert.equal(result.items[0].state,'notified');assert.equal(bodyReads,0)
})

test('backfill CLI pins planned date and topic version and passes draft-only through prepare and reflection',async()=>{
 const {writeFileSync}=await import('node:fs'),{topicContentVersion}=await import('../src/lib/tieredPublication.mjs')
 const f=fixture(),spawn=f.options.spawnImpl,topic={id:'MONTHLY-202609TOPIC008',title:'Synthetic',category:'その他',status:'approved',publish_date:'2026-09-18'},topicVersion=topicContentVersion(topic),file=join(f.root,'backfill-plan.json')
 writeFileSync(file,JSON.stringify({schema:1,publicationMode:'draft-only',canonicalRevision:'a'.repeat(40),items:[{topicId:topic.id,plannedDate:topic.publish_date,topicVersion}]}))
 f.options.now=()=>new Date('2026-09-19T03:00:00Z')
 f.options.spawnImpl=(command,args,options)=>{if((args[5]??'').includes('article-topics')){assert.ok(args[5].endsWith(`ref=${'a'.repeat(40)}`));return{status:0,stdout:JSON.stringify({encoding:'base64',content:Buffer.from(`id,title,category,status,publish_date\n${topic.id},Synthetic,その他,approved,2026-09-18\n`).toString('base64')})}}return spawn(command,args,options)}
 f.options.serverClient.prepare=async value=>{assert.equal(value.publicationMode,'draft-only');assert.equal(value.topicVersion,topicVersion);return{status:'ready',topicVersion,comparisonHash:comparisonSet([]).hash}}
 const reflect=f.options.serverClient.reflect;f.options.serverClient.reflect=async item=>{assert.equal(item.deliveryMode,'backfill');return reflect(item)}
 let result;for(let i=0;i<2;i++)assert.equal(await runMwfCli(['--production','--backfill',file],{productionOptions:f.options,output:v=>result=v}),0)
 assert.equal(result.results.length,1);assert.match(f.getRaw(),/date: "2026-09-18"/);assert.match(f.getRaw(),/draft: true/);assert.equal(openDeliveryStore(f.root).read()[0].deliveryMode,'backfill');assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,2)
})

test('runtime persists missing image status and reports shortage on existing review request', async()=>{
 const f=fixture()
 await runMwfCli(['--production'],{productionOptions:f.options,output:()=>{}})
 assert.match(f.getRaw(),/image: ""/)
 assert.match(f.getRaw(),/image_selection_status: "missing"/)
 assert.match(f.calls.find(c=>c.url.includes('telegram')).options.body,/画像不足/)
 assert.equal(f.calls.filter(c=>c.url.includes('telegram')).length,1)
})
test('runtime pins image mapping and file metadata to one revision and selects only exact topic',async()=>{
 const f=fixture(),spawn=f.options.spawnImpl,revision='a'.repeat(40),imagePath='/images/library/general/synthetic.png'
 const asset={path:imagePath,alt:'Synthetic exact image',license_status:'pending_review',content_sha256:'b'.repeat(64),git_blob:'c'.repeat(40),topic_assignment:{topic_id:'topic',title:'Synthetic',status:'visually_matched',evidence:'synthetic_visual_check'},draft_use_authorization:{topic_id:'topic',content_sha256:'b'.repeat(64),evidence:'synthetic_permission'}}
 let treeCalls=0
 f.options.spawnImpl=(command,args,options)=>{
  const endpoint=args[5]??''
  if(endpoint.includes('contents/data/image-library.json')){assert.ok(endpoint.endsWith(`ref=${revision}`));return{status:0,stdout:JSON.stringify({encoding:'base64',content:Buffer.from(JSON.stringify({images:[asset]})).toString('base64')})}}
  if(endpoint.includes('git/trees/')){assert.ok(endpoint.endsWith(`${revision}?recursive=1`));treeCalls++;return{status:0,stdout:JSON.stringify({truncated:false,tree:[{path:`public${imagePath}`,type:'blob',mode:'100644',sha:asset.git_blob}]})}}
  return spawn(command,args,options)
 }
 await runMwfCli(['--production'],{productionOptions:f.options,output:()=>{}})
 assert.match(f.getRaw(),/image: "\/images\/library\/general\/synthetic.png"/)
 assert.match(f.getRaw(),/image_selection_status: "assigned_pending_review"/)
 assert.match(f.getRaw(),/reviewed: false/)
 assert.doesNotMatch(f.calls.find(c=>c.url.includes('telegram')).options.body,/画像不足/)
 assert.equal(treeCalls,1)
})

test('intake failure sends metadata only once per slot and never reports successful article delivery',async()=>{
 const f=fixture();f.setReady(false);let result
 for(let i=0;i<2;i++)assert.equal(await runMwfCli(['--production'],{productionOptions:f.options,output:value=>result=value}),1)
 const notices=f.calls.filter(c=>c.url.includes('telegram'));assert.equal(notices.length,1);assert.equal(result.intakeError,'candidate-holds');assert.equal(result.intakeNotification,'sent');assert.equal(result.lastSuccessAt,null);assert.equal(result.items.length,0)
 const payload=JSON.parse(notices[0].options.body);assert.match(payload.text,/対象日分の新規記事は作成していません/);assert.match(payload.text,/2026-09-14/);assert.doesNotMatch(payload.text,/synthetic-generator-key|topic_adoption_unproven|受付が停止/)
 assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,0)
})

function intakeFixture(rows,{missing=[],unavailable=[],serverReason='comparison_current_changed'}={}){
 const f=fixture(),spawn=f.options.spawnImpl,adoptionReads=[],prepared=[]
 f.options.now=()=>new Date('2026-09-27T23:30:00Z')
 f.options.spawnImpl=(command,args,options)=>{
  const endpoint=args[5]??''
  if(endpoint.includes('article-topics'))return{status:0,stdout:JSON.stringify({encoding:'base64',content:Buffer.from('id,title,category,status,publish_date\n'+rows.map(([id,date])=>`${id},SYNTHETIC_TITLE,その他,approved,${date??''}`).join('\n')+'\n').toString('base64')})}
  if(endpoint.includes('topic-adoptions/')){const id=endpoint.split('topic-adoptions/')[1].split('.json')[0];adoptionReads.push(id);if(missing.includes(id))return{status:1,stderr:'HTTP 404'};if(unavailable.includes(id))return{status:1,stderr:'PRIVATE_TRANSPORT_DETAIL HTTP 503'}}
  return spawn(command,args,options)
 }
 f.options.serverClient.prepare=async input=>{prepared.push(input.topicId);return{status:'hold',reason:serverReason}}
 return{...f,adoptionReads,prepared}
}
test('scheduled selection defers future dates before adoption lookup and excludes them from failure count',async()=>{
 const f=intakeFixture([['future','2026-10-01'],['today','2026-09-28'],['past','2026-09-25'],['unscheduled','']]);let result
 for(let i=0;i<2;i++)assert.equal(await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v}),1)
 assert.deepEqual(f.adoptionReads,['today','past','unscheduled','today','past','unscheduled']);assert.deepEqual(f.prepared,f.adoptionReads)
 assert.equal(result.deferredCount,1);assert.equal(result.candidateHolds.length,3);assert.equal(result.holdCounts.comparisons,3)
 const notices=f.calls.filter(c=>c.url.includes('telegram'));assert.equal(notices.length,1);const text=JSON.parse(notices[0].options.body).text
 assert.match(text,/運用側で確認が必要/);assert.match(text,/予定日前のため待機1件/);assert.match(text,/SYNTHETIC_TITLE/);assert.doesNotMatch(text,/comparison_current_changed|future/)
 assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,0)
})
test('invalid calendar dates hold before lookup; leap day is accepted and future-only slots remain unsuccessful',async()=>{
 const f=intakeFixture([['badLeap','2026-02-29'],['badDay','2026-04-31'],['badFormat','2026-9-28'],['goodLeap','2024-02-29']]);let result
 await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v})
 assert.deepEqual(f.adoptionReads,['goodLeap']);assert.equal(result.holdCounts.dateInvalid,3);assert.equal(result.candidateHolds.length,4)
 const future=intakeFixture([['future','2026-10-01']]);openDeliveryStore(future.root).save({id:'f'.repeat(64),slot:'2026-09-25T08:30:00+09:00',topicId:'old',state:'notified',notifiedAt:'2026-09-25T00:00:00Z'})
 assert.equal(await runMwfCli(['--production'],{productionOptions:future.options,output:v=>result=v}),1)
 assert.equal(result.ok,false);assert.equal(result.intakeError,'no-due-topic');assert.equal(result.deferredCount,1);assert.equal(result.candidateHolds.length,0);assert.equal(future.adoptionReads.length,0);assert.equal(result.lastSuccessAt,'2026-09-25T00:00:00Z')
})
test('missing adoption and temporary retrieval failure have different safe counts and next actions',async()=>{
 const f=intakeFixture([['missing','2026-09-28'],['unavailable','2026-09-28'],['unverified','2026-09-28']],{missing:['missing'],unavailable:['unavailable'],serverReason:'topic_adoption_unproven'});let result
 await runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v})
 assert.deepEqual(result.candidateHolds.map(h=>h.reason),['topic_adoption_missing','topic_adoption_unavailable','topic_adoption_unproven'])
 assert.equal(result.holdCounts.adoptionMissing,1);assert.equal(result.holdCounts.adoptionUnavailable,1);assert.equal(result.holdCounts.adoptionUnverified,1);assert.deepEqual(f.prepared,['unverified'])
 const text=JSON.parse(f.calls.find(c=>c.url.includes('telegram')).options.body).text
 assert.match(text,/確認するテーマ：2件/);assert.match(text,/採用済みであることを確認できません/);assert.match(text,/採用情報を取得できませんでした/);assert.match(text,/article-topics\?id=missing/);assert.doesNotMatch(text,/PRIVATE|HTTP|topic_adoption/)
})

function overlapFixture(candidates,titles,{unavailable=false}={}){
 const f=fixture(),spawn=f.options.spawnImpl,adoptionReads=[],prepared=[],metadataReads=[]
 const entries=titles.map((title,index)=>({path:`content/posts/2026-09-01-synthetic-${index}.md`,source:'canonical',blob:'b'.repeat(64),gitBlob:String(index+1).repeat(40),quarantine:false,metadata:{title,excerpt:'Synthetic excerpt',category:'その他'}}))
 const inventoryRaw=JSON.stringify({payload:{schema:2,entries,quarantine:[],usedTopicIds:[]}})
 f.options.readText=()=>inventoryRaw;f.options.inventoryAnchor=inventoryHash(inventoryRaw);f.options.now=()=>new Date('2026-10-06T23:30:00Z')
 f.options.serverClient.prepare=async input=>{prepared.push(input);throw Error('unadopted must never prepare')}
 f.options.spawnImpl=(command,args,options)=>{
  const endpoint=args[5]??''
  if(endpoint.includes('contents/content/posts/'))throw Error('article body read forbidden')
  if(endpoint.includes('article-topics'))return{status:0,stdout:JSON.stringify({encoding:'base64',content:Buffer.from('id,title,category,status,publish_date\n'+candidates.map(([id,title,date='2026-10-07'])=>`${id},${title},その他,approved,${date}`).join('\n')+'\n').toString('base64')})}
  if(endpoint.includes('contents/content/posts?')){metadataReads.push(endpoint);return unavailable?{status:1,stderr:'HTTP 503 PRIVATE_RAW_DETAIL'}:{status:0,stdout:JSON.stringify(entries.map(e=>({type:'file',path:e.path,sha:e.gitBlob})))}}
  if(endpoint.includes('topic-adoptions/')){adoptionReads.push(endpoint);return{status:1,stderr:'HTTP 404'}}
  return spawn(command,args,options)
 }
 return{...f,adoptionReads,metadataReads,prepared}
}
test('exact and potential overlap are checked once before adoption and distinct themes still require adoption',async()=>{
 const existing=['インプラントのメンテナンスはどれくらい必要？','急な歯の痛みで予約するときに伝えるとよいこと','歯科定期検診は何ヶ月ごとが目安？受診間隔の考え方','親知らずは抜くべき？相談の目安とレントゲンで見るポイント']
 const candidates=[['exact1',existing[0]],['exact2',existing[1]],['related1','歯科定期検診の頻度と通う目安'],['related2','親知らずは抜くべき？相談の目安と判断材料'],['distinct','歯科定期検診で確認すること｜むし歯・歯ぐき・噛み合わせのチェック'],['future',existing[0],'2026-10-09']]
 const f=overlapFixture(candidates,existing);let result
 assert.equal(await runMwfCli(['--production'],{productionOptions:f.options,output:value=>result=value}),1)
 assert.deepEqual(result.candidateHolds.map(h=>h.reason),['duplicate_metadata','duplicate_metadata','metadata_related','metadata_related','topic_adoption_missing'])
 assert.equal(f.metadataReads.length,1);assert.equal(f.adoptionReads.length,1);assert.match(f.adoptionReads[0],/distinct.json/);assert.equal(result.deferredCount,1)
 assert.equal(f.prepared.length,0);assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,0)
 const text=JSON.parse(f.calls.find(c=>c.url.includes('telegram')).options.body).text
 assert.match(text,/重複を避けて見送り2件/);assert.match(text,/内容が重なる可能性/)
 assert.match(text,/article-topics\?id=distinct/);assert.doesNotMatch(text,/article-topics\?id=(exact|related)/)
})
test('future-only and existing-slot retries do not perform early comparison or adoption lookup',async()=>{
 const f=overlapFixture([['future','Synthetic','2026-10-09']],['Synthetic']),runtime=createProductionRuntime(f.options)
 const future=await runtime.select({items:[],slot:runtime.slot});assert.equal(future.deferredCount,1)
 const existing={slot:runtime.slot,topicId:'saved',topic:{id:'saved'}}
 assert.deepEqual(await runtime.select({items:[existing],slot:runtime.slot}),{topicId:'saved',topic:{id:'saved'}})
 assert.equal(f.metadataReads.length,0);assert.equal(f.adoptionReads.length,0);assert.equal(f.calls.length,0)
})
test('unavailable comparison metadata is an operator hold before any adoption lookup or AI',async()=>{
 const f=overlapFixture([['a','Synthetic A'],['b','Synthetic B']],[],{unavailable:true});let result
 await runMwfCli(['--production'],{productionOptions:f.options,output:value=>result=value})
 assert.deepEqual(result.candidateHolds.map(h=>h.reason),['comparison_metadata_unavailable','comparison_metadata_unavailable'])
 assert.equal(f.metadataReads.length,1);assert.equal(f.adoptionReads.length,0);assert.equal(f.prepared.length,0)
 assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,0)
 const text=JSON.parse(f.calls.find(c=>c.url.includes('telegram')).options.body).text
 assert.match(text,/運用側で確認が必要/);assert.doesNotMatch(text,/PRIVATE_RAW_DETAIL|approved|採用済みであることを確認できません/)
})

test('topic-only CLI does not enter article generation, independent review, sync or publication',async()=>{
 const f=fixture();let result
 assert.equal(await runMwfCli(['--production','--prepare-topics-only'],{productionOptions:f.options,output:value=>result=value}),1)
 assert.equal(result.status,'topic-preparation');assert.equal(result.candidateSupply.status,'disabled');assert.equal(f.calls.length,0);assert.equal(openDeliveryStore(f.root).read().length,0);assert.equal(f.git.some(c=>c.args[0]==='push'),false)
})

function generatedFixture(check){
 const f=fixture(),baseSpawn=f.options.spawnImpl,baseFetch=f.options.fetchImpl,blobs=new Map();let head='a'.repeat(40),tree=[],library={images:[]},images=0,vision=0,updates=0,reads=0;
 const bytes=Buffer.alloc(40);Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes);bytes.write('IHDR',12);bytes.writeUInt32BE(1536,16);bytes.writeUInt32BE(1024,20);
 f.options.autoImagesEnabled=true;
 f.options.spawnImpl=(command,args,options)=>{
  if(command!=='/opt/homebrew/bin/gh')return baseSpawn(command,args,options);
  const path=args[5].replace('repos/aisokai/aisoukai-media/',''),method=args[4],body=options.input?JSON.parse(options.input):null;let value;
  if(path==='git/ref/heads/main')value={object:{sha:head}};
  else if(path.startsWith('contents/data/image-library.json?'))value={encoding:'base64',content:Buffer.from(JSON.stringify(library)).toString('base64')};
  else if(method==='GET'&&path.startsWith('git/commits/'))value={tree:{sha:'c'.repeat(40)}};
  else if(method==='GET'&&path.startsWith('git/trees/'))value={truncated:false,tree:library.images.map(i=>({path:`public${i.path}`,sha:i.git_blob,type:'blob',mode:'100644'}))};
  else if(path==='git/blobs'){const sha=String(blobs.size+1).padStart(40,'0');blobs.set(sha,body);value={sha};}
  else if(path==='git/trees'){tree=body.tree;value={sha:'d'.repeat(40)};}
  else if(path==='git/commits')value={sha:'e'.repeat(40)};
  else if(path==='git/refs/heads/main'){assert.equal(body.force,false);updates++;head=body.sha;library=JSON.parse(blobs.get(tree.find(t=>t.path==='data/image-library.json').sha).content);value={object:{sha:head}};}
  else return baseSpawn(command,args,options);
  return{status:0,stdout:JSON.stringify(value)};
 };
 f.options.fetchImpl=async(url,options)=>{
  if(url.includes('/images/generations')){images++;return{ok:true,headers:new Headers({'x-request-id':'req_synthetic'}),json:async()=>({data:[{b64_json:bytes.toString('base64')}]})};}
  if(url.includes('/images/library/generated/')){
   reads++
   return check(bytes,reads,options,openDeliveryStore(f.root).read()[0])
  }
  if(url.includes('openai.com')&&Array.isArray(JSON.parse(options.body).messages?.[1]?.content)){vision++;return{ok:true,json:async()=>({id:'chatcmpl-synthetic',choices:[{finish_reason:'stop',message:{content:JSON.stringify({suitable:true,medicalAccuracy:true,notMisleading:true,noIdentifiablePeople:true})}}]})};}
  return baseFetch(url,options);
 };
 return{...f,counts:()=>({images,vision,updates,reads}),asset:()=>library.images[0],journal:()=>JSON.parse(readFileSync(join(f.root,'generated-images',`image-${library.images[0].generation_provenance.topic_version}.json`),'utf8'))}
}
const pngResponse=bytes=>({ok:true,status:200,headers:new Headers({'content-type':'image/png'}),arrayBuffer:async()=>bytes})
test('adopted topic times out then resumes the journaled image on the next slot without registration or regeneration',async()=>{
 let deployed=false
 const f=generatedFixture(bytes=>deployed?pngResponse(bytes):{ok:false,status:404})
 let result;assert.equal(await runMwfCli(['--production'],{productionOptions:f.options,output:value=>result=value}),1);
 assert.equal(result.items[0].generationReason,'image_deployment_pending');assert.equal(result.intakeNotification,'sent');assert.match(f.calls.at(-1).options.body,/画像は保存済み/);assert.deepEqual(f.counts(),{images:1,vision:1,updates:1,reads:41});assert.equal(f.getRaw(),undefined);assert.equal(f.git.some(c=>c.args[0]==='push'),false);
 assert.equal(result.items[0].state,'image-timeout')
 assert.equal(result.items[0].imageCheck.httpStatus,404)
 assert.equal(f.journal().status,'deployed-pending')
 assert.equal(f.journal().deployment.httpStatus,404)
 deployed=true;f.options.now=()=>new Date('2026-09-15T23:30:00Z');await runMwfCli(['--production'],{productionOptions:f.options,output:value=>result=value});assert.equal(result.intakeError,'no-unused-topic');
 assert.deepEqual(f.counts(),{images:1,vision:1,updates:1,reads:42});assert.equal(result.items[0].state,'notified');assert.match(f.getRaw(),/image_content_hash: "[a-f0-9]{64}"/);assert.match(f.getRaw(),/draft: true/);assert.match(f.getRaw(),/reviewed: false/);assert.match(f.getRaw(),/auto_approved: false/);
 assert.equal(f.journal().status,'ready')
 assert.equal(f.calls.filter(c=>c.url.includes('telegram')&&c.options.body.includes('記事を1件作成しました')).length,1)
});

test('production CLI continues a deployed-image wait to one article, admin reflection and one clear notice',async()=>{
 const f=fixture(),bytes=Buffer.from('synthetic-image-bytes'),{createHash}=await import('node:crypto'),hash=createHash('sha256').update(bytes).digest('hex'),image=`/images/library/generated/${hash}.png`,spawn=f.options.spawnImpl,fetch=f.options.fetchImpl,reflect=f.options.serverClient.reflect
 const asset={path:image,alt:'合成画像',content_sha256:hash,git_blob:'b'.repeat(40),license_status:'approved',license_source:'synthetic',license_note:'Synthetic permitted fixture',topic_assignment:{topic_id:'topic',title:'Synthetic',status:'visually_matched',evidence:'synthetic'}}
 f.options.spawnImpl=(command,args,options)=>{
  const endpoint=args[5]??''
  if(command==='/opt/homebrew/bin/gh'&&endpoint.includes('contents/data/image-library.json'))return{status:0,stdout:JSON.stringify({encoding:'base64',content:Buffer.from(JSON.stringify({images:[asset]})).toString('base64')})}
  if(command==='/opt/homebrew/bin/gh'&&endpoint.includes('git/trees/'))return{status:0,stdout:JSON.stringify({truncated:false,tree:[{path:`public${image}`,type:'blob',mode:'100644',sha:'b'.repeat(40)}]})}
  return spawn(command,args,options)
 }
 let imageReads=0,reflections=0,waits=0
 f.options.fetchImpl=async(url,options)=>url.endsWith(image)?{ok:++imageReads>2,headers:new Headers({'content-type':'image/png'}),arrayBuffer:async()=>bytes}:fetch(url,options)
 f.options.serverClient.reflect=async item=>++reflections===1?{status:'draft-review-required'}:reflect(item)
 let result
 assert.equal(await runMwfCli(['--production'],{productionOptions:f.options,wait:async()=>{waits++},output:value=>result=value}),0)
 assert.equal(waits,3);assert.equal(imageReads,3);assert.equal(reflections,2);assert.equal(result.items[0].state,'notified');assert.match(f.getRaw(),/draft: true/)
 assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,2)
 const notices=f.calls.filter(c=>c.url.includes('telegram'));assert.equal(notices.length,1)
 const text=JSON.parse(notices[0].options.body).text;assert.match(text,/記事を1件作成しました。/);assert.match(text,/先生の内容確認・承認/);assert.doesNotMatch(text,/content\/posts|内容版|[a-f0-9]{64}/)
 await runMwfCli(['--production','--retry-only'],{productionOptions:f.options,output:()=>{}})
 assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,2);assert.equal(f.calls.filter(c=>c.url.includes('telegram')).length,1)
})

test('retry-only image resume rechecks current adoption and cannot fall back to a new image or image-free draft',async()=>{
 for(const ready of [false,true]){
  const f=fixture();f.setReady(ready)
  const {deliveryId}=await import('../scripts/lib/mwf-delivery.mjs'),slot='2026-09-14T08:30:00+09:00'
  openDeliveryStore(f.root).save({id:deliveryId(slot,'topic'),slot,topicId:'topic',topic:f.topic,state:'generation-failed',stage:'generation',generationReason:'image_deployment_pending'})
  await runMwfCli(['--production','--retry-only'],{productionOptions:f.options,output:()=>{}})
  assert.equal(f.getRaw(),undefined);assert.equal(f.calls.some(c=>c.url.includes('/images/generations')),false)
  assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,ready?1:0)
 }
})

test('first pending GET checkpoints exact bytes before network and reaches one review request without a redundant GET',async()=>{
 const observed=[]
 const f=generatedFixture((bytes,n,options,item)=>{
  observed.push([item.state,item.imageHash,options.method,Boolean(options.signal)])
  if(n===1)throw Object.assign(Error('DO_NOT_LOG'),{name:'TimeoutError'})
  return pngResponse(bytes)
 })
 let result,waits=0
 const run=()=>runMwfCli(['--production'],{productionOptions:f.options,output:v=>result=v,wait:async()=>{waits++}})
 assert.equal(await run(),0)
 assert.equal(await run(),0)
 assert.equal(waits,1)
 assert.deepEqual(observed,Array(2).fill(['image-waiting',f.journal().hash,'GET',true]))
 assert.deepEqual(f.counts(),{images:1,vision:1,updates:1,reads:2})
 assert.equal(result.items[0].state,'notified')
 assert.equal(f.calls.filter(c=>c.url.includes('telegram')).length,1)
 assert.equal(f.calls.filter(c=>c.url.includes('openai')).length,2)
 const log=readFileSync(join(f.root,'events.jsonl'),'utf8')
 assert.match(log,/"detail":"timeout"/)
 assert.doesNotMatch(log,/generation-failed|DO_NOT_LOG/)
})
test('permanent public verification failures never regenerate, re-register, or deliver a draft on restart',async()=>{
 for(const [reason,response] of [
  ['image_http_error',{ok:false,status:403}],
  ['image_content_type_mismatch',{ok:true,status:200,headers:new Headers({'content-type':'text/html'})}],
  ['image_hash_mismatch',pngResponse(Buffer.from('other'))],
 ]){
  const f=generatedFixture(()=>response)
  let result
  for(const args of [[],['--retry-only'],[]])await runMwfCli(['--production',...args],{productionOptions:f.options,output:v=>result=v})
  assert.equal(result.items[0].state,'image-failed')
  assert.equal(result.items[0].generationReason,reason)
  assert.equal(result.items[0].imageCheck.httpStatus,response.status)
  assert.equal(f.journal().status,'deployment-failed')
  assert.equal(f.journal().deployment.reason,reason)
  assert.deepEqual(f.counts(),{images:1,vision:1,updates:1,reads:1})
  assert.equal(f.getRaw(),undefined)
  assert.equal(f.calls.filter(c=>c.url.includes('telegram')).length,1)
 }
})
test('retry cannot use a replacement generated image, or extend the lifetime limit by restarting',async()=>{
 for(const replaced of [true,false]){
  const f=generatedFixture(()=>({ok:false,status:503}))
  let result
  const run=args=>runMwfCli(['--production',...args],{productionOptions:f.options,output:v=>result=v})
  await run([])
  assert.equal(result.items[0].state,'image-timeout')
  if(replaced){
   f.asset().path=`/images/library/generated/${'f'.repeat(64)}.png`
   f.asset().content_sha256='f'.repeat(64)
  }
  await run(['--retry-only'])
  await run([])
  assert.equal(result.items[0].state,'image-failed')
  assert.equal(result.items[0].generationReason,replaced?'image_resume_unproven':'image_deployment_timeout')
  assert.deepEqual(f.counts(),{images:1,vision:1,updates:1,reads:replaced?41:82})
  assert.equal(f.getRaw(),undefined)
 }
})

test('a transient inventory or server outage pauses a pinned GET wait until retry-only can verify the same image',async()=>{
 for(const outage of ['inventory','unavailable','unknown','pending']){
  const f=generatedFixture((bytes,n)=>n===1?{ok:false,status:404}:pngResponse(bytes))
  const {spawnImpl,serverClient}=f.options,prepare=serverClient.prepare
  let blocked=false,waits=0,result
  f.options.spawnImpl=(command,args,options)=>blocked&&outage==='inventory'&&args[5]?.includes('image-library.json')?{status:1,stderr:'HTTP 503'}:spawnImpl(command,args,options)
  serverClient.prepare=async input=>blocked&&outage!=='inventory'?{status:outage}:prepare(input)
  const run=args=>runMwfCli(['--production',...args],{productionOptions:f.options,output:v=>result=v,wait:async()=>{waits++;blocked=true}})
  assert.equal(await run([]),1)
  assert.equal(await run(['--retry-only']),1)
  assert.equal(waits,1)
  assert.equal(result.items[0].state,'image-waiting')
  assert.deepEqual(result.items[0].imageCheck,{httpStatus:404,detail:'http',blockedBy:outage==='inventory'?'image_inventory_unavailable':'image_server_unavailable'})
  const original=f.journal().hash
  assert.equal(openDeliveryStore(f.root).read()[0].imageHash,original)
  assert.equal(f.getRaw(),undefined)
  assert.deepEqual(f.counts(),{images:1,vision:1,updates:1,reads:1})
  blocked=false
  assert.equal(await run(['--retry-only']),0)
  assert.equal(await run(['--retry-only']),0)
  assert.equal(result.items[0].state,'notified')
  assert.equal(f.journal().hash,original)
  assert.deepEqual(f.counts(),{images:1,vision:1,updates:1,reads:2})
  assert.equal(f.calls.filter(c=>c.url.includes('telegram')).length,1)
 }
})
