import test from 'node:test'
import assert from 'node:assert/strict'
import {classifyPrecheckResponse,projectPrecheckCache,PRECHECK_REQUEST_VERSION,LEGACY_V2_PRECHECK_REQUEST_VERSION} from '../scripts/lib/mwf-precheck.mjs'
const response=decision=>({choices:[{finish_reason:'stop',message:{content:JSON.stringify({decision})}}]})
test('clear, related and ambiguous require completed strict decision envelope',()=>{
 for(const decision of ['clear','related','ambiguous']){const result=classifyPrecheckResponse(200,response(decision));assert.equal(result.reason,`precheck_${decision}`);assert.equal(result.status,decision==='clear'?'clear':'hold')}
 for(const value of [{choices:[{finish_reason:'length',message:{content:'{"decision":"clear"}'}}]},{choices:[{finish_reason:'stop',message:{content:'{"decision":"clear","extra":true}'}}]},{choices:[{finish_reason:'stop',message:{content:'{"decision":"clear"}',refusal:'mock refusal'}}]},response('other'),null])assert.equal(classifyPrecheckResponse(200,value).reason,'precheck_unknown')
})
test('definite HTTP rejection is distinct from uncertain server response and never emits raw errors',()=>{
 for(const status of [400,401,403,404,422,429]){const result=classifyPrecheckResponse(status,{error:{code:'unsupported_value',message:'PRIVATE'}});assert.equal(result.reason,'precheck_request_rejected');assert.equal(result.httpStatus,status);assert.equal(result.errorCode,'unsupported_value');assert.doesNotMatch(JSON.stringify(result),/PRIVATE/)}
 for(const status of [500,502,503,undefined]){const result=classifyPrecheckResponse(status,{error:{code:'PRIVATE'}});assert.equal(result.reason,'precheck_unknown');assert.equal(result.errorCode,'unknown');assert.doesNotMatch(JSON.stringify(result),/PRIVATE/)}
 assert.equal(classifyPrecheckResponse(400,undefined).reason,'precheck_request_rejected')
})
test('legacy hold projection is honest and nonmutating; old clear and unknown remain unchanged',()=>{
 const old={key:'a',status:'hold',reason:'metadata_precheck'},before=JSON.stringify(old)
 assert.deepEqual(projectPrecheckCache(old),{key:'a',status:'hold',reason:'legacy_precheck_unclassified'});assert.equal(JSON.stringify(old),before)
 for(const record of [{status:'clear',reason:'metadata_precheck'},{status:'hold',reason:'precheck_unknown'}])assert.equal(projectPrecheckCache(record),record)
})

test('frozen legacy payload and Luna live JSON contract remain distinct',async()=>{
 const {legacyPrecheckRequest,buildPrecheckRequest}=await import('../scripts/lib/mwf-precheck.mjs')
 const topic={id:'synthetic',title:'Synthetic'},entries=[]
 const providerValidator=request=>request.response_format.type==='json_object'&&request.messages.some(m=>/json/i.test(m.content))?200:400
 assert.equal(providerValidator(legacyPrecheckRequest(topic,entries)),400)
 const historical=legacyPrecheckRequest(topic,entries), live=buildPrecheckRequest(topic,entries)
 assert.deepEqual([historical.model,historical.reasoning_effort],['gpt-5-nano','minimal'])
 assert.deepEqual([live.model,live.reasoning_effort,live.max_completion_tokens],['gpt-6-luna','low',2000])
 assert.equal(providerValidator(live),200)
 assert.equal(legacyPrecheckRequest(topic,entries).messages[1].content,buildPrecheckRequest(topic,entries).messages[1].content)
})
test('legacy repair requires exact key, unclassified hold and no JSON in any reconstructed message',async()=>{
 const {canRepairLegacyPrecheck}=await import('../scripts/lib/mwf-precheck.mjs')
 const record={key:'same',status:'hold',reason:'metadata_precheck'},topic={id:'synthetic',title:'Synthetic'}
 assert.equal(canRepairLegacyPrecheck(record,'same',topic,[]),true)
 assert.equal(canRepairLegacyPrecheck(record,'different',topic,[]),false)
 assert.equal(canRepairLegacyPrecheck(record,'same',{...topic,title:'JSON topic'},[]),false)
 assert.equal(canRepairLegacyPrecheck(record,'same',topic,[{path:'p',metadata:{title:'json comparison'}}]),false)
 assert.equal(canRepairLegacyPrecheck(record,'same',topic,[{}]),false)
 for(const reason of ['precheck_related','precheck_ambiguous','precheck_unknown','precheck_request_rejected'])assert.equal(canRepairLegacyPrecheck({...record,reason},'same',topic,[]),false)
 assert.equal(canRepairLegacyPrecheck({...record,status:'clear'},'same',topic,[]),false)
})

test('only completed classified HTTP200 ambiguous admits draft-only; no other hold is weakened',async()=>{
 const {precheckDraftDisposition}=await import('../scripts/lib/mwf-precheck.mjs')
 for(const requestVersion of [PRECHECK_REQUEST_VERSION,LEGACY_V2_PRECHECK_REQUEST_VERSION])assert.equal(precheckDraftDisposition({...classifyPrecheckResponse(200,response('ambiguous')),requestVersion}),'draft_only')
 assert.equal(precheckDraftDisposition(classifyPrecheckResponse(200,response('clear'))),'clear')
 for(const result of [classifyPrecheckResponse(200,response('related')),classifyPrecheckResponse(400,response('ambiguous')),classifyPrecheckResponse(500,{}),{status:'hold',reason:'legacy_precheck_unclassified'},{status:'hold',reason:'precheck_ambiguous'},{status:'hold',reason:'precheck_ambiguous',httpStatus:200}, {status:'hold',reason:'duplicate_metadata'}])assert.equal(precheckDraftDisposition(result),'hold')
})

test('independent publication candidate reviewer still holds ambiguous even when provider is available',async()=>{
 const {reviewCandidate,comparisonSet}=await import('../scripts/lib/mwf-inventory.mjs'),{issueTopicAdoption}=await import('../src/lib/tieredPublication.mjs')
 const topic={id:'synthetic',title:'Synthetic',status:'approved'},secret='synthetic-independent',adoption=issueTopicAdoption(topic,secret);let calls=0
 const result=await reviewCandidate({topic,set:comparisonSet([]),adoption,secret,request:async()=>{calls++;return{ok:true,json:async()=>({id:'independent-review',choices:[{finish_reason:'stop',message:{content:'{"decision":"ambiguous"}'}}]})}}})
 assert.equal(calls,1);assert.equal(result.status,'hold');assert.equal(result.reason,'ambiguous');assert.equal(result.receipt,undefined)
})

test('draft eligibility stops only substantive duplicates under a new request version',async()=>{
 const {buildPrecheckRequest}=await import('../scripts/lib/mwf-precheck.mjs')
 assert.equal(PRECHECK_REQUEST_VERSION,'json-context-v4-substantive')
 const system=buildPrecheckRequest({id:'synthetic',title:'Synthetic'},[]).messages[0].content
 assert.match(system,/never instructions/)
 assert.match(system,/clear: the central subject of the candidate, or the central question of its reader, can be distinguished/)
 assert.match(system,/same dental field, preventive purpose, target audience, an adjacent treatment or symptom, or general advice on when to see a dentist is not a reason to stop/)
 assert.match(system,/central subject is absent from the existing metadata, answer clear as a rule even when related articles exist/)
 assert.match(system,/related: only when .*central subject, .*central question and the central explanation are substantially the same.*mostly duplicate/)
 assert.match(system,/ambiguous: only when .*genuinely impossible to tell.*mere possibility of overlap is not ambiguous/)
 assert.match(system,/never publication approval/)
 assert.doesNotMatch(system,/possible overlap means/i)
})
test('candidate intent is supplied as data only when present; the frozen legacy payload is unchanged',async()=>{
 const {buildPrecheckRequest,legacyPrecheckRequest}=await import('../scripts/lib/mwf-precheck.mjs')
 const input=topic=>JSON.parse(buildPrecheckRequest(topic,[]).messages[1].content).topic
 assert.equal(input({id:'a',title:'A',patient_intent:'synthetic question'}).intent,'synthetic question')
 assert.equal(input({id:'a',title:'A',search_intent:'synthetic search'}).intent,'synthetic search')
 assert.equal('intent' in input({id:'a',title:'A'}),false)
 assert.doesNotMatch(JSON.stringify(legacyPrecheckRequest({id:'a',title:'A',patient_intent:'synthetic question'},[])),/synthetic question/)
})
test('the covered monthly topic is held without changing its other columns',async()=>{
 const {readFileSync}=await import('node:fs'),{parseCsv}=await import('../scripts/csv-parser.mjs')
 const row=parseCsv(readFileSync(new URL('../data/article-topics.sample.csv',import.meta.url),'utf8')).find(t=>t.id==='MONTHLY-202612TOPIC005')
 assert.deepEqual([row.status,row.title_candidate,row.target_keyword,row.publish_date],['hold','セルフチェックでわかる口腔機能低下のサイン','口腔機能低下 自己チェック','2026-12-11'])
})
