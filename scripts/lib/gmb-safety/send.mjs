// send.mjs — 投稿送信の唯一の実行口。検証→予約→送信前記録→(直前再確認)→送信→結果分類。
// 応答不明時は自動再POSTしない。重大異常はGMB後続自動送信を停止する。
import { assertSendConditions, SendBlockedError } from './guard.mjs'
import { reserveEvent, updateEvent } from './event-store.mjs'
import { isGmbStopped, triggerGmbStop } from './stop.mjs'
import { payloadHash } from './evidence.mjs'

export class SendOutcomeError extends Error {
  constructor(message, { state, stopCode, cause }) {
    super(message)
    this.name = 'SendOutcomeError'
    this.state = state
    this.stopRequired = true
    this.stopCode = stopCode
    this.cause = cause
  }
}

function classifyFailure(err) {
  if (err?.notSent) return { state: 'denied', stopCode: 'AUTH_ERROR' }                 // トークン段階で失敗=未送信
  if (err?.definitive) return { state: 'denied', stopCode: err.httpStatus === 401 || err.httpStatus === 403 ? 'AUTH_ERROR' : 'POST_REJECTED' }
  return { state: 'reconcile_required', stopCode: 'SEND_OUTCOME_UNKNOWN' }              // 応答不明: 成否を断定しない
}

export async function sendGmbPost({
  payload, client, stateDir, safety, configLoader, approvedBy = null, auto = false,
}) {
  const config = configLoader()
  // 1) 共通検証（失敗時は予約もしない）。重大異常は停止ファイルを作る
  try {
    assertSendConditions({ payload, config, safety, stateDir, auto, approvedBy })
  } catch (err) {
    if (err instanceof SendBlockedError && err.stopRequired && stateDir) {
      triggerGmbStop(stateDir, err.blockers.some((b) => b.code === 'LOCATION_NOT_ALLOWED') ? 'LOCATION_MISMATCH' : 'EVIDENCE_ANOMALY')
    }
    throw err
  }
  const key = payload.source_event_key
  // 2) 送信権の確保（元イベント単位で最大1回）
  const reserved = reserveEvent(stateDir, key, { post_kind: payload.post_kind, payload_hash: payloadHash(payload) })
  if (!reserved.ok) {
    throw new SendBlockedError([{ code: 'DUPLICATE_EVENT', detail: reserved.state, critical: false }])
  }
  // 3) 送信前に「送信中」を永続記録（以降の停止・応答不明は再送せず照合待ちに回す）
  const sending = updateEvent(stateDir, key, 'reserved', 'sending')
  if (!sending.ok) throw new SendBlockedError([{ code: 'STATE_CONFLICT', detail: sending.reason, critical: false }])
  // 4) 送信直前の再確認（実行途中でのフラグOFF・緊急停止）
  const latest = configLoader()
  const stop = isGmbStopped({ config: latest, stateDir })
  const flagOff = auto && latest?.flags?.[payload.post_kind === 'blog_summary' ? 'gmb_post_auto_blog_summary' : 'gmb_post_auto_monthly_notice'] !== true
  if (stop.stopped || flagOff) {
    updateEvent(stateDir, key, 'sending', 'denied', { note: stop.stopped ? stop.reason : 'flag_off_before_send' })
    throw new SendBlockedError([{ code: stop.stopped ? 'GMB_STOPPED' : 'KIND_FLAG_OFF', detail: 'recheck_before_send', critical: false }])
  }
  // 5) 送信（1回のみ。リトライしない）
  let result
  try {
    result = await client.createPost({ draftText: payload.draft_text, ctaUrl: payload.cta_url ?? null })
  } catch (err) {
    const { state, stopCode } = classifyFailure(err)
    updateEvent(stateDir, key, 'sending', state, { note: stopCode })
    triggerGmbStop(stateDir, stopCode)
    throw new SendOutcomeError(`GMB投稿の送信結果: ${state} (${stopCode})。自動再送はしません`, { state, stopCode, cause: err })
  }
  if (!result?.post_name || typeof result.state !== 'string') {
    // 作成応答にnameなし: 公開未確認として停止（再投稿しない）
    updateEvent(stateDir, key, 'sending', 'unconfirmed', { note: 'create_response_missing_name' })
    triggerGmbStop(stateDir, 'READBACK_UNCONFIRMED')
    throw new SendOutcomeError('作成応答に name/state がありません。公開未確認として停止します', { state: 'unconfirmed', stopCode: 'READBACK_UNCONFIRMED' })
  }
  const accepted = updateEvent(stateDir, key, 'sending', 'accepted_readback_pending', {
    post_name: result.post_name, create_state: result.state, accepted_at: new Date().toISOString(), readback_attempt: 0,
  })
  return { accepted: accepted.ok, externalResult: { post_name: result.post_name, state: result.state, publication: 'readback_pending' } }
}
