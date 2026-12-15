// media-apply.mjs
// 外部送信の唯一の共通経路 (Phase 3)。
// gmb-apply.mjs (先生の明示CLI) と media-executor.mjs (フラグON時の自動実行) から使う。
//
// 安全条件 (すべて満たさない限り送信しない):
//   1. job が content/media-queue/ に存在し validator を通ること
//   2. status が approved であること (承認はHuman または auto:flag 経由で記録済み)
//   3. type が GMB系 (review_reply / gmb_update / gmb_emergency_notice / gmb_campaign /
//      temporary_closure_notice / schedule_change_notice の gmb channel分) であること
//   4. apply=true が明示されていること (デフォルトは dry-run)
// 送信後は external_result に ID を保存し executed へ遷移、JSONLに記録する。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ROOT, appendMediaLog, createJob, getJstTimestamp, listJobs, loadGateConfig, redactSecrets, saveJob, transitionJob, validateJob,
} from './media-queue.mjs'
import { loadJob } from './telegram-media-commands.mjs'
import { resolvePostKind } from './gmb-safety/kinds.mjs'
import { SendBlockedError, loadSafetyConfig, verifySendConditions } from './gmb-safety/guard.mjs'
import { SendOutcomeError, sendGmbPost } from './gmb-safety/send.mjs'
import { resolveStateDir } from './gmb-safety/state-dir.mjs'
import { eventRef, listEvents } from './gmb-safety/event-store.mjs'
import { STOP_CODES } from './gmb-safety/stop.mjs'
import { defaultPublicationCheck } from './gmb-safety/publication.mjs'

export const GMB_APPLYABLE_TYPES = Object.freeze([
  'review_reply', 'gmb_update', 'gmb_blog_summary', 'gmb_monthly_notice', 'gmb_emergency_notice', 'gmb_campaign',
  'temporary_closure_notice', 'schedule_change_notice',
  'delete_review_reply', 'delete_gmb_post',
])

// 破壊的操作 (削除)。常に human_gate。実行時に --by の明示も必須。
export const DELETE_TYPES = Object.freeze(['delete_review_reply', 'delete_gmb_post'])

export function defaultGmbClient() {
  // 遅延import: テストや dry-run では実clientを生成しない
  return {
    async replyReview({ reviewId, comment }) {
      const { putReviewReply } = await import('./gmb-api.mjs')
      return putReviewReply({ reviewId, comment })
    },
    async createPost({ draftText, ctaUrl, locationRef, destinationFingerprint, beforeSend }) {
      const { createLocalPost } = await import('./gmb-api.mjs')
      return createLocalPost({ draftText, ctaUrl, locationRef, destinationFingerprint, beforeSend })
    },
    async getPost({ postName }) {
      const { getLocalPost } = await import('./gmb-api.mjs')
      return getLocalPost({ postName })
    },
    async deleteReply({ reviewId }) {
      const { deleteReviewReply } = await import('./gmb-api.mjs')
      return deleteReviewReply({ reviewId })
    },
    async deletePost({ postName }) {
      const { deleteLocalPost } = await import('./gmb-api.mjs')
      return deleteLocalPost({ postName })
    },
  }
}

// 削除リクエストを queue item として作成する (Human Gate必須の入口)。
// 直接削除は存在しない。承認 → applyJob (--by 必須) でのみ実行される。
export function createDeleteRequest({ kind, target, by, dir, logPath, config }) {
  if (!DELETE_TYPES.includes(kind)) {
    throw new Error(`削除typeが固定enum外です: "${kind}" (delete_review_reply / delete_gmb_post)`)
  }
  if (!target) throw new Error('削除対象 (review_id / post_name) が必要です')
  if (!by) throw new Error('--by <氏名> が必要です (破壊的操作はHuman Gate)')
  let job = createJob({
    type: kind,
    source: 'manual',
    sourceText: `${kind}: ${target} (requested by ${by})`,
    targetChannels: ['gmb'],
    riskLevel: 'high', // 破壊的操作は常にhigh → gate表でも human_gate
    config,
  })
  job = { ...job, delete_target: target }
  job = transitionJob(job, 'draft_generated')
  job = transitionJob(job, 'human_required')
  saveJob(job, { dir, logPath })
  appendMediaLog({ event: 'delete_requested', job_id: job.id, kind, target, by: `human:${by}` }, logPath)
  return job
}

// job の output_paths から送信payloadを組み立てる (純関数に近い形でテスト可能)
export function buildApplyPayload(job) {
  if (DELETE_TYPES.includes(job.type)) {
    const target = job.delete_target ?? job.source_text?.match(/^delete_\w+:\s*(\S+)/)?.[1]
    if (!target) throw new Error(`削除対象が job に記録されていません: ${job.id}`)
    return job.type === 'delete_review_reply'
      ? { kind: 'delete_reply', reviewId: target }
      : { kind: 'delete_post', postName: target }
  }
  if (job.type === 'review_reply') {
    const replyPath = (job.output_paths ?? []).find((p) => p.includes('gmb-reviews/replies/') && p.endsWith('.json'))
    if (!replyPath) throw new Error(`返信案ファイルが output_paths にありません: ${job.id}`)
    const abs = join(ROOT, replyPath)
    if (!existsSync(abs)) throw new Error(`返信案ファイルが見つかりません: ${replyPath}`)
    const draft = JSON.parse(readFileSync(abs, 'utf8'))
    if (!draft.draft_text) throw new Error(`draft_text が空です: ${replyPath}`)
    return { kind: 'reply', reviewId: draft.review_id, comment: draft.draft_text, sourcePath: replyPath }
  }

  // GMB投稿系: gmb-drafts または emergency-drafts の gmb 文面
  const gmbDraftPath = (job.output_paths ?? []).find((p) => p.includes('gmb-drafts/') && p.endsWith('.json'))
  if (gmbDraftPath) {
    const abs = join(ROOT, gmbDraftPath)
    if (!existsSync(abs)) throw new Error(`下書きが見つかりません: ${gmbDraftPath}`)
    const draft = JSON.parse(readFileSync(abs, 'utf8'))
    return {
      kind: 'post', draftText: draft.draft_text, ctaUrl: draft.cta_url ?? null, sourcePath: gmbDraftPath,
      postKind: resolvePostKind({ jobType: job.type, draftKind: draft.post_kind ?? null }),
      locationRef: draft.location_ref ?? null,
      language: draft.language ?? 'ja',
      sourceEventKey: draft.source_event_key ?? null,
    }
  }
  const emergencyGmbPath = (job.output_paths ?? []).find((p) => p.includes('emergency-drafts/') && p.endsWith('/gmb.md'))
  if (emergencyGmbPath) {
    const abs = join(ROOT, emergencyGmbPath)
    if (!existsSync(abs)) throw new Error(`下書きが見つかりません: ${emergencyGmbPath}`)
    return {
      kind: 'post', draftText: readFileSync(abs, 'utf8').trim(), ctaUrl: null, sourcePath: emergencyGmbPath,
      postKind: resolvePostKind({ jobType: job.type }), locationRef: job.location_ref ?? null,
      language: 'ja', sourceEventKey: job.source_event_key ?? `gmb|emergency|${job.id}`,
    }
  }
  throw new Error(`GMB送信対象の下書きが output_paths にありません: ${job.id}`)
}

// 投稿payloadを送信前検証用の形に揃える
export function jobBinding(job) {
  return {
    payload_hash: job.payload_hash ?? null, source_event_key: job.source_event_key ?? null, location_ref: job.location_ref ?? null,
    source_content_version: job.source_content_version ?? null, approved_post_id: job.approved_post_id ?? null,
  }
}

export function toGuardPayload(payload) {
  return {
    post_kind: payload.postKind, location_ref: payload.locationRef, language: payload.language ?? 'ja',
    draft_text: payload.draftText, cta_url: payload.ctaUrl ?? null, source_event_key: payload.sourceEventKey,
  }
}

export async function applyJob({
  id, apply = false, client = null, dir, logPath, config, executedBy = null,
  stateDir = null, safety = undefined, safetyLoader = null, configLoader = null, publicationCheck = undefined,
}) {
  const job = loadJob(id, { dir })

  const { errors } = validateJob(job, { config })
  if (errors.length > 0) throw new Error(`job が invalid です: ${errors.join(' / ')}`)
  if (job.status !== 'approved') {
    throw new Error(`status が approved ではありません: ${job.status} (承認後にのみ実行できます)`)
  }
  if (!job.approved_by) {
    throw new Error(`approved_by が記録されていません: ${job.id} (承認経路を通っていないjobは実行できません)`)
  }
  if (!job.approved_at) {
    throw new Error(`approved_at が記録されていません: ${job.id}`)
  }
  if (!GMB_APPLYABLE_TYPES.includes(job.type)) {
    throw new Error(`apply対象外の type です: ${job.type}`)
  }
  if (!job.target_channels?.includes('gmb')) {
    throw new Error(`target_channels に gmb が含まれていません: ${job.id} (他媒体の実行は未実装)`)
  }
  // 破壊的操作 (削除) の追加条件: 実行者の --by 明示が必須 (Human Gate固定)
  if (DELETE_TYPES.includes(job.type) && !executedBy) {
    throw new Error('削除の実行には --by <氏名> が必要です (破壊的操作はHuman Gate。自動実行されません)')
  }

  const payload = buildApplyPayload(job)
  const autoApproved = String(job.approved_by).startsWith('auto:')

  // GMB投稿は送信前の共通検証・排他・読み戻し管理を必ず通る（通常下書き / 緊急お知らせ / 自動 / 手動 共通）
  if (payload.kind === 'post') {
    const loader = configLoader ?? (() => config ?? loadGateConfig())
    const loadSafety = safetyLoader ?? (() => (safety === undefined ? loadSafetyConfig() : safety))
    const pubCheck = publicationCheck === undefined ? defaultPublicationCheck() : publicationCheck
    const resolvedState = stateDir ?? (() => { try { return resolveStateDir() } catch { return null } })()
    if (!apply) {
      const sendCheck = verifySendConditions({
        payload: toGuardPayload(payload), config: loader(), safety: loadSafety(), stateDir: resolvedState,
        auto: autoApproved, approvedBy: job.approved_by, binding: jobBinding(job), publicationCheck: pubCheck,
      })
      return { dryRun: true, job, payload, sendCheck }
    }
    const gmbClient = client ?? defaultGmbClient()
    try {
      const sent = await sendGmbPost({
        payload: toGuardPayload(payload), client: gmbClient, stateDir: resolvedState, safetyLoader: loadSafety, publicationCheck: pubCheck,
        configLoader: loader, approvedBy: job.approved_by, auto: autoApproved, binding: jobBinding(job), jobId: job.id,
      })
      // 作成受付 = scheduled（公開確認前）。executed への遷移は読み戻しで公開確認後のみ。
      const accepted = transitionJob(job, 'scheduled', { external_result: { ...sent.externalResult } })
      saveJob(accepted, { dir, logPath })
      appendMediaLog({ event: 'apply_accepted_readback_pending', job_id: job.id, type: job.type, kind: 'post' }, logPath)
      return { dryRun: false, job: accepted, payload, externalResult: sent.externalResult }
    } catch (err) {
      if (err instanceof SendBlockedError) {
        // 送信していない。jobの状態は変えず、理由コードのみ記録（本文・実値は記録しない）
        appendMediaLog({ event: 'apply_blocked', job_id: job.id, codes: err.blockers.map((b) => b.code) }, logPath)
        throw err
      }
      if (err instanceof SendOutcomeError) {
        const failed = transitionJob(job, 'failed', { error: { message: err.state, stop_code: err.stopCode }, retry_count: (job.retry_count ?? 0) + 1 })
        saveJob(failed, { dir, logPath })
        appendMediaLog({ event: 'apply_failed', job_id: job.id, outcome: err.state, stop_code: err.stopCode }, logPath)
      }
      throw err
    }
  }

  if (!apply) {
    return { dryRun: true, job, payload }
  }

  const gmb = client ?? defaultGmbClient()
  let externalResult
  try {
    if (payload.kind === 'reply') {
      externalResult = await gmb.replyReview({ reviewId: payload.reviewId, comment: payload.comment })
    } else if (payload.kind === 'delete_reply') {
      externalResult = await gmb.deleteReply({ reviewId: payload.reviewId })
    } else if (payload.kind === 'delete_post') {
      externalResult = await gmb.deletePost({ postName: payload.postName })
    } else {
      throw new Error(`不明なpayload kindです: ${payload.kind}`)
    }
  } catch (err) {
    // 失敗は該当jobのみ failed。秘密値が混ざらないようredact。
    const failed = transitionJob(job, 'failed', {
      error: { message: redactSecrets(String(err.message)) },
      retry_count: (job.retry_count ?? 0) + 1,
    })
    saveJob(failed, { dir, logPath })
    appendMediaLog({ event: 'apply_failed', job_id: job.id, error: redactSecrets(String(err.message)) }, logPath)
    throw err
  }

  const executed = transitionJob(job, 'executed', {
    executed_at: getJstTimestamp(),
    external_result: externalResult,
  })
  saveJob(executed, { dir, logPath })
  appendMediaLog({
    event: 'apply_executed', job_id: job.id, type: job.type, kind: payload.kind,
    external_result: externalResult,
    ...(executedBy ? { executed_by: `human:${executedBy}` } : {}),
  }, logPath)

  return { dryRun: false, job: executed, payload, externalResult }
}

// 読み戻しの終端結果をjobへ反映する（scheduled → executed / failed）。投稿リソース名はjobに保存しない。
export function settleJobFromReadback({ eventRecord, outcome, dir, logPath }) {
  const ref = eventRef(eventRecord.event_key)
  const job = listJobs({ dir, status: 'scheduled' }).find((j) => j.external_result?.event_ref === ref)
  if (!job) return null
  if (outcome === 'confirmed') {
    const executed = transitionJob(job, 'executed', {
      executed_at: getJstTimestamp(),
      external_result: { ...job.external_result, publication: 'confirmed' },
    })
    saveJob(executed, { dir, logPath })
    return executed
  }
  const failed = transitionJob(job, 'failed', {
    error: { message: `readback_${outcome}`, stop_code: outcome === 'post_rejected' ? 'POST_REJECTED' : 'READBACK_UNCONFIRMED' },
    external_result: { ...job.external_result, publication: outcome },
  })
  saveJob(failed, { dir, logPath })
  return failed
}

function deniedStopCode(rec) {
  if (STOP_CODES.includes(rec.note)) return rec.note
  if (typeof rec.note === 'string' && rec.note.startsWith('create_state_rejected')) return 'POST_REJECTED'
  return 'GUARD_BLOCK_CRITICAL' // 理由不明のdeniedも停止側へ（SEND_OUTCOME_UNKNOWNとは区別）
}

// 終端/受付済みイベントがあるのにjobが追随していない状態（受付直後・状態反映途中の中断）を復旧する。
// 対象: scheduled（終端イベント）と approved（送信後にscheduled保存前で中断）。送信は一切しない。
export function reconcileScheduledJobs({ stateDir, dir, logPath }) {
  const settled = []
  const events = listEvents(stateDir)
  for (const rec of events) {
    const outcome = { confirmed: 'confirmed', post_rejected: 'post_rejected', unconfirmed: 'unconfirmed' }[rec.state]
    if (!outcome) continue
    const job = settleJobFromReadback({ eventRecord: rec, outcome, dir, logPath })
    if (job) settled.push(job.id)
  }
  // 受付直後にjob保存前で中断した approved job を、イベントの状態へ前進させる
  const byKey = new Map(events.map((r) => [r.event_key, r]))
  for (const job of listJobs({ dir, status: 'approved' })) {
    const rec = job.source_event_key ? byKey.get(job.source_event_key) : null
    if (!rec || rec.job_id !== job.id || ['reserved', 'sending'].includes(rec.state)) continue // 自分のjobが送信権を持つイベントだけ
    const ref = { publication: 'readback_pending', event_ref: eventRef(rec.event_key) }
    if (['accepted_readback_pending', 'confirmed'].includes(rec.state)) {
      let j = transitionJob(job, 'scheduled', { external_result: ref })
      saveJob(j, { dir, logPath })
      if (rec.state === 'confirmed') {
        j = transitionJob(j, 'executed', { executed_at: getJstTimestamp(), external_result: { ...ref, publication: 'confirmed' } })
        saveJob(j, { dir, logPath })
      }
      settled.push(j.id)
    } else {
      // 保存済みの denied は理由コード(認証異常等)を尊重する。それ以外(reconcile_required等)は成否不明のまま。
      const stop = rec.state === 'denied' ? deniedStopCode(rec) : 'SEND_OUTCOME_UNKNOWN'
      const j = transitionJob(job, 'failed', { error: { message: `event_${rec.state}`, stop_code: stop } })
      saveJob(j, { dir, logPath })
      settled.push(j.id)
    }
  }
  return settled
}
