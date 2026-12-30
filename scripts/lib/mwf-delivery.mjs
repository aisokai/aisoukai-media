import {summarizeSlotArticles} from './mwf-intake-notice.mjs'
import {backfillId} from './mwf-backfill.mjs'
// Durable, article-scoped delivery. No credentials, network or publication here.
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, openSync, writeSync, fsyncSync, closeSync, renameSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import matter from 'gray-matter'
import { verifyTieredCertificate } from '../../src/lib/tieredPublication.mjs'
import { getContentVersion } from '../../src/lib/dmpArticleState.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')
const ID = /^[a-f0-9]{64}$/
export function deliveryId(slot, topicId) {
  if (!/^\d{4}-\d{2}-\d{2}T08:30:00\+09:00$/.test(slot) || !/^[A-Za-z0-9_-]{1,100}$/.test(topicId)) throw new Error('invalid_slot_or_topic')
  const d = new Date(slot)
  if (!Number.isFinite(+d) || new Date(+d + 9*3600000).toISOString().slice(0,10) !== slot.slice(0,10) || ![1,3,5].includes(new Date(+d + 9*3600000).getUTCDay())) throw new Error('invalid_schedule_day')
  return hash(`${slot}\0${topicId}`)
}
export function validateDraft(raw, verificationSecret) {
  if (typeof raw !== 'string' || raw.length > 500000) throw new Error('invalid_draft')
  const { data, content } = matter(raw)
  if (((data.draft !== true || data.reviewed !== false || data.auto_approved !== false) && !verifyTieredCertificate(data,content,verificationSecret)) || !content.trim() || typeof data.title !== 'string') throw new Error('unreviewed_draft_required')
  return { blob: hash(raw), contentVersion: getContentVersion(data, content), ...(ID.test(data.source_topic_version??'')?{sourceTopicVersion:data.source_topic_version}:{}) }
}
function append(path, value) {
  const fd = openSync(path, 'a', 0o600)
  try { writeSync(fd, JSON.stringify(value) + '\n'); fsyncSync(fd) } finally { closeSync(fd) }
}
export function openDeliveryStore(root) {
  root = resolve(root)
  const journal = join(root, 'events.jsonl')
  const artifacts = join(root, 'artifacts')
  function events() {
    if (!existsSync(journal)) return []
    const raw = readFileSync(journal, 'utf8')
    // A torn final record is attention, never silently discarded or overwritten.
    if (raw && !raw.endsWith('\n')) throw new Error('journal_incomplete')
    return raw.split('\n').filter(Boolean).map(line => JSON.parse(line))
  }
  return {
    root,
    read() {
      const items = {}
      for (const event of events()) {
        if (!ID.test(event.id)) throw new Error('invalid_journal_id')
        items[event.id] = { ...items[event.id], ...event }
      }
      return Object.values(items)
    },
    intakeNotice(slot, notice) {
      deliveryId(slot, 'intake-notice')
      const path=join(root,'intake-notifications.jsonl')
      if(notice!==undefined){append(path,{slot,status:notice,updatedAt:new Date().toISOString()});return notice}
      if(!existsSync(path))return null
      const raw=readFileSync(path,'utf8');if(raw&&!raw.endsWith('\n'))throw Error('intake_notice_journal_incomplete')
      const records=raw.split('\n').filter(Boolean).map(line=>JSON.parse(line))
      if(records.some(record=>!['sending','sent','not-sent','unknown'].includes(record.status)))throw Error('intake_notice_journal_invalid')
      return records.filter(record=>record.slot===slot).at(-1)?.status??null
    },
    save(item) { append(journal, { ...item, updatedAt: new Date().toISOString() }) },
    artifact(id, raw, reviewed = false) {
      if (!ID.test(id)) throw new Error('invalid_id')
      const path = join(artifacts, `${id}${reviewed ? '-reviewed' : ''}.md`)
      if (raw !== undefined && !existsSync(path)) {
        // Persist fully before making deterministic artifact visible.
        const temporary = join(artifacts, `${id}.${randomUUID()}.tmp`)
        const fd = openSync(temporary, 'wx', 0o600)
        try { writeSync(fd, raw); fsyncSync(fd) } finally { closeSync(fd) }
        renameSync(temporary, path)
      }
      return existsSync(path) ? readFileSync(path, 'utf8') : null
    },
    acquire() {
      mkdirSync(artifacts, { recursive: true, mode: 0o700 })
      const db = new DatabaseSync(join(root, 'run.sqlite'))
      try { db.exec('BEGIN IMMEDIATE') } catch { db.close(); throw new Error('already_running') }
      // OS-managed SQLite lock is released on process death. No stale timeout,
      // PID reuse, delete, or competing rename takeover can release another run.
      return () => { try { db.exec('ROLLBACK') } finally { db.close() } }
    },
  }
}
const relatedHold=item=>item.state==='precheck-held'||item.state==='generation-failed'&&item.generationReason==='precheck_related'
const imageWait=item=>['image-waiting','image-timeout'].includes(item.state)||item.state==='generation-failed'&&item.generationReason==='image_deployment_pending'
const MAX_DEPLOYMENT_READS=82 // Two full polling budgets, including initial checks, across restarts.
export function deliveryStatus(store, now = new Date(), onlyTopic) {
  const items = store.read().filter(i=>!onlyTopic||i.topicId===onlyTopic)
  let next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 30))
  next = new Date(+next - 86400000)
  while (+next <= +now || ![1,3,5].includes(new Date(+next + 9*3600000).getUTCDay())) next = new Date(+next + 86400000)
  return { nextScheduledAt: next.toISOString(), status: items.length ? 'tracked' : 'not-run', schedule: 'Mon/Wed/Fri 08:30 Asia/Tokyo',
    lastSuccessAt: items.filter(i => i.state === 'notified').map(i => i.notifiedAt).sort().at(-1) ?? null,
    items: items.map(({ id, slot, topicId, state, stage, updatedAt, contentVersion, generationReason, generationMatch, imageCheck }) => ({ id, slot, topicId, state, stage, updatedAt, contentVersion, ...(imageCheck?{imageCheck}:{}), ...(generationReason?{generationReason}:{}), ...(generationMatch?{generationMatch}:{}) })) }
}
function slotSummary(items,slot){
 const summary=summarizeSlotArticles(items,slot)
 summary.imageWaiting+=items.filter(item=>item.slot===slot&&['image-waiting','image-timeout'].includes(item.state)).length
 return summary
}
export function summarizeIntakeHolds(holds){
 const counts={adoptionMissing:0,adoptionUnverified:0,adoptionUnavailable:0,comparisons:0,dateInvalid:0,duplicate:0,precheck:0,other:0}
 for(const {reason} of holds){
  const group=reason==='topic_adoption_missing'?'adoptionMissing':reason==='topic_adoption_unproven'?'adoptionUnverified':reason==='topic_adoption_unavailable'?'adoptionUnavailable':reason==='topic_date_invalid'?'dateInvalid':reason==='duplicate_metadata'?'duplicate':typeof reason==='string'&&/^(?:canonical_evidence_|comparison_|approval_|approved_|inventory_|history_|canonical_listing_|unsupported_canonical_)/.test(reason)?'comparisons':typeof reason==='string'&&/^(?:precheck_|legacy_precheck_|generation_configuration_missing)/.test(reason)?'precheck':'other'
  counts[group]++
 }
 return counts
}
export async function runDelivery({ store, slot, topicId, adapters, retryOnly = false, select, verificationSecret, onlyTopic, backfill, continuation = false, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), monotonicNow = () => performance.now() }) {
  const release = store.acquire()
  // One budget for this invocation, shared by image and admin deployment reads.
  const started = monotonicNow()
  let waits = 0
  const pauseForDeployment = async () => {
    if (!continuation || waits >= 40 || monotonicNow() - started + 15000 > 600000) return false
    waits++
    await wait(15000)
    return monotonicNow() - started < 600000
  }
  try {
    let items = store.read()
    if(backfill){const existing=items.find(i=>i.topicId===onlyTopic);if(existing&&(existing.deliveryMode!=='backfill'||existing.slot!==slot||existing.topic?.serverTopicVersion!==backfill.topicVersion))return{...deliveryStatus(store,new Date(),onlyTopic),ok:false,intakeError:'backfill_existing_topic_conflict'}}
    if(onlyTopic&&!backfill){const existing=items.find(i=>i.topicId===onlyTopic);if(existing)slot=existing.slot}
    let intakeError = onlyTopic&&!backfill&&items.some(i=>i.deliveryMode!=='backfill'&&i.slot===slot&&i.topicId!==onlyTopic)?'slot_or_topic_already_reserved':null
    if(intakeError)retryOnly=true
    let candidateHolds = [],deferredCount=0
    let topic,canReassess=!retryOnly
    if (!backfill && items.some(i => i.slot === slot && (!onlyTopic || i.topicId === onlyTopic) && imageWait(i))) retryOnly = true
    if (!retryOnly && select) {
      try {
        const selection = await select({ items, slot })
        candidateHolds=selection?.holds??[]
        deferredCount=Number.isSafeInteger(selection?.deferredCount)&&selection.deferredCount>0?selection.deferredCount:0
        if (!selection || selection.holdOnly) { retryOnly = true; intakeError = candidateHolds.length?'candidate-holds':deferredCount?'no-due-topic':'no-unused-topic' }
        else { topicId = selection.topicId; topic = selection.topic }
      } catch(error) { retryOnly = true; canReassess=false; intakeError = ['candidate_configuration_missing','historical_inventory_evidence_missing','preserved_artifact_changed'].includes(error?.message)?error.message:'topic-intake-failed' }
    }
    if (!retryOnly) {
      const id = backfill?backfillId(slot,topicId):deliveryId(slot, topicId)
      // One topic per scheduled slot, and one scheduled generation per topic.
      if (items.some(i => ((!backfill&&i.deliveryMode!=='backfill'&&i.slot === slot) || i.topicId === topicId) && i.id !== id)) intakeError = 'slot_or_topic_already_reserved'
      if (!intakeError && !items.some(i => i.id === id)) { store.save({ id, slot, topicId, ...(backfill?{deliveryMode:'backfill',plannedDate:backfill.plannedDate}:{}), ...(topic ? { topic } : {}), state: 'selected', stage: 'generation' }); items = store.read() }
    }
    for (let item of items) {
      if(onlyTopic&&item.topicId!==onlyTopic)continue
      if(!onlyTopic&&['backfill','restore'].includes(item.deliveryMode))continue
      const save = patch => { item = { ...item, ...patch }; store.save(item) }
      try {
        if (['notified','notification-unknown','generation-unknown','conflict','image-failed'].includes(item.state)) continue
        if (item.state === 'sending') { save({ state: 'notification-unknown', stage: 'notification' }); continue }
        const reassessing=relatedHold(item)
        if(reassessing){
          if(!canReassess||intakeError==='slot_or_topic_already_reserved')continue
          // Legacy records do not identify the original corpus. Establish a conservative
          // baseline without authorizing another generation or changing old journal lines.
          let revision
          try{revision=await adapters.relatedRevision?.(item)}catch{continue}
          if(!revision?.topic){
            if(revision?.key&&ID.test(revision.key)&&revision.key!==item.precheckKey)
              save({state:'precheck-held',stage:'precheck',precheckKey:revision.key,generationMatch:'unknown'})
            continue
          }
          save({state:'selected',stage:'generation',topic:revision.topic,generationReason:null,generationMatch:null,precheckKey:null})
        }
        let raw = store.artifact(item.id, undefined, item.certified===true)
        if (['selected','preparing','generating','generation-failed'].includes(item.state)||imageWait(item)) {
          if (!raw && item.state === 'generating') { save({ state: 'generation-unknown' }); continue }
          if (!raw && retryOnly && !reassessing && !imageWait(item)) continue
          if (!raw) {
            let result
            let resumeImageWait = imageWait(item)||Boolean(item.imageHash)
            do {
              if((item.imageAttempts??0)>=MAX_DEPLOYMENT_READS){
                save({state:'image-failed',stage:'image',generationReason:'image_deployment_timeout'})
                break
              }
              // Production checkpoints before every public GET and immediately before
              // article generation. A crash during a GET cannot imply a paid article call.
              if(!adapters.checkpointedGeneration)save({state:'generating',stage:'generation'})
              else if(!resumeImageWait)save({state:'preparing',stage:'generation'})
              const checkpointImage=(imageHash,imageJournal)=>{
                if(!ID.test(imageHash)||item.imageHash&&item.imageHash!==imageHash)throw Error('image_identity_changed')
                save({state:'image-waiting',stage:'image',imageHash,imageJournal,imageAttempts:(item.imageAttempts??0)+1,generationReason:'image_deployment_pending'})
              }
              const beforeArticle=()=>save({state:'generating',stage:'generation',generationReason:null})
              result = await adapters.generate({ idempotencyKey: item.id, topicId: item.topicId, slot: item.slot, topic: item.topic, resumeImageWait, imageHash:item.imageHash, imageJournal:item.imageJournal, checkpointImage, beforeArticle })
              if (result?.status === 'generated') break
              const generationReason=typeof result?.reason==='string'&&/^[a-z_]{1,80}$/.test(result.reason)?result.reason:null
              const generationMatch=typeof result?.match==='string'&&/^content\/posts\/[A-Za-z0-9_-]{1,200}\.md$/.test(result.match)?result.match:null
              if(result?.status!=='not-generated'){
                save({state:'generation-unknown',generationReason,generationMatch});break
              }
              if(generationReason==='precheck_related'){
                save({state:'precheck-held',stage:'precheck',generationReason,generationMatch:generationMatch??'unknown',precheckKey:ID.test(result.precheckKey)?result.precheckKey:null});break
              }
              // A prerequisite read failed before the next GET. Keep the last
              // verified identity and HTTP observation, then yield until a later run.
              if(imageWait(item)&&ID.test(item.imageHash)&&['image_server_unavailable','image_inventory_unavailable'].includes(generationReason)){
                if(item.imageCheck?.blockedBy!==generationReason)save({state:'image-waiting',imageCheck:{...item.imageCheck,blockedBy:generationReason}})
                break
              }
              const imageCheck={httpStatus:Number.isInteger(result.httpStatus)?result.httpStatus:null,detail:['http','network','timeout'].includes(result.detail)?result.detail:null}
              if(['image_http_error','image_content_type_mismatch','image_hash_mismatch','image_resume_unproven'].includes(generationReason)){
                save({state:'image-failed',stage:'image',generationReason,imageCheck});break
              }
              if(generationReason!=='image_deployment_pending'){
                save({state:'generation-failed',generationReason,generationMatch});break
              }
              save({state:'image-waiting',stage:'image',generationReason,imageCheck})
              resumeImageWait=true
              if(item.imageAttempts>=MAX_DEPLOYMENT_READS){
                save({state:'image-failed',generationReason:'image_deployment_timeout'});break
              }
              if(!await pauseForDeployment()){
                if(continuation)save({state:'image-timeout'})
                break
              }
            } while (true)
            if (result?.status !== 'generated') continue
            raw = result.raw
            validateDraft(raw, verificationSecret)
            store.artifact(item.id, raw)
            save({generatedAt:new Date().toISOString()})
          }
          save({ state: 'saved', stage: 'sync', imageCheck:null, generationReason:null, generationMatch:null, ...validateDraft(raw, verificationSecret), path: `content/posts/${item.slot.slice(0,10)}-mwf-${item.id}.md` })
        }
        if (!raw || validateDraft(raw, verificationSecret).blob !== item.blob) throw new Error('artifact_mismatch')
        if (item.deliveryMode!=='backfill' && item.state==='saved' && !item.reviewAttempted && adapters.review) {
          save({reviewAttempted:true,stage:'independent-review'})
          const reviewed=await adapters.review({raw,path:item.path,expectedBaseBlob:item.expectedBaseBlob})
          if (reviewed?.status==='certified') {
            const metadata=validateDraft(reviewed.raw,verificationSecret)
            store.artifact(item.id,reviewed.raw,true)
            raw=reviewed.raw
            save({...metadata,certified:true,stage:'sync'})
          } else save({reviewReason:reviewed?.reason??'review_unavailable',stage:'sync'})
        }
        if (['saved','sync-failed'].includes(item.state)) {
          if(item.deliveryMode==='backfill'&&item.certified===true)throw Error('backfill_must_remain_draft')
          const result = await adapters.sync({ ...item, raw })
          if (result?.status !== 'synced' || result.blob !== item.blob || !/^[a-f0-9]{40,64}$/.test(result.commit ?? '')) {
            save({ state: result?.status === 'conflict' ? 'conflict' : 'sync-failed', stage: 'sync' }); continue
          }
          save({ state: 'pending-reflection', stage: 'reflection', commit: result.commit })
        }
        if (['pending-reflection','reviewable','notification-failed'].includes(item.state)) {
          let proof, reflectionVerified = false, serverProof
          do {
            proof = await adapters.reflect(item)
            serverProof=adapters.serverAuthority===true&&proof?.originBlob===item.blob&&ID.test(proof?.contentVersion??'')&&ID.test(proof?.blob??'')&&typeof proof?.published==='boolean'
            if ((item.deliveryMode==='backfill'&&(proof?.published!==false||proof?.blob!==item.blob)) || proof?.authenticated !== true || proof.source !== 'production-admin' || proof.path !== item.path || (!serverProof&&(proof.contentVersion !== item.contentVersion || proof.blob !== item.blob || proof.published !== (item.certified===true))) || proof.reviewable !== true || (adapters.serverAuthority===true&&!serverProof)) {
              save({ state: 'pending-reflection', stage: 'reflection' });
              if (['draft-review-required','server-reviewed'].includes(proof?.status) && await pauseForDeployment()) continue
              break
            }
            reflectionVerified = true
            break
          } while (true)
          if (!reflectionVerified) continue
          save({ state: 'reviewable', stage: 'notification', ...(serverProof?{deliveredBlob:proof.blob,deliveredContentVersion:proof.contentVersion,serverPublished:proof.published,reviewReason:proof.reason??null}:{}) })
          // Never retry an ambiguous send automatically; Telegram lacks an idempotency key.
          save({ state: 'sending' })
          const result = await adapters.notify({ idempotencyKey: item.id, path: item.path, contentVersion: item.deliveredContentVersion??item.contentVersion, published:item.serverPublished??item.certified===true })
          save({ state: result?.status === 'sent' ? 'notified' : result?.status === 'not-sent' ? 'notification-failed' : 'notification-unknown', ...(result?.status === 'sent' ? { notifiedAt: new Date().toISOString() } : {}) })
        }
      } catch {
        if(relatedHold(item)||imageWait(item)||item.state==='preparing')continue
        save({ state: item.state === 'sending' ? 'notification-unknown' : item.state === 'generating' ? 'generation-unknown' : item.stage === 'sync' ? 'sync-failed' : 'pending-reflection' })
      }
    }
    if(!intakeError&&slot&&!backfill){const imageWait=store.read().filter(item=>item.slot===slot&&['generation-failed','image-timeout','image-failed'].includes(item.state)&&/^image_[a-z_]+$/.test(item.generationReason??''));if(imageWait.length){intakeError='image-preparation-pending';candidateHolds=[...candidateHolds,...imageWait.map(item=>({topicId:item.topicId,reason:item.generationReason}))]}}
    const holdCounts=summarizeIntakeHolds(candidateHolds)
    let intakeNotification
    if(intakeError&&slot&&!backfill&&adapters.notifyIntake&&store.intakeNotice){
      // The exclusive run lock and durable pre-send state prevent repeat sends,
      // including a timeout or process death after Telegram may have accepted it.
      const previous=store.intakeNotice(slot)
      if(previous)intakeNotification=previous==='sending'?'unknown':previous
      else{
        store.intakeNotice(slot,'sending')
        try{const notice=await adapters.notifyIntake({slot,reason:intakeError,heldCount:candidateHolds.length,holdCounts,deferredCount,candidateHolds,articleSummary:slotSummary(store.read(),slot)});intakeNotification=['sent','not-sent'].includes(notice?.status)?notice.status:'unknown'}catch{intakeNotification='unknown'}
        store.intakeNotice(slot,intakeNotification)
      }
    }
    const status = deliveryStatus(store,new Date(),onlyTopic)
    return { ...status, intakeError, candidateHolds, holdCounts, deferredCount, ...(intakeNotification?{intakeNotification}:{}), ok: !intakeError && status.items.length > 0 && status.items.every(i => i.state === 'notified') }
  } finally { release() }
}
