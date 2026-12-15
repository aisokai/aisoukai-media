// send.mjs — 投稿送信の唯一の実行口。検証→予約→送信前記録→(認証後・POST直前の再検証)→送信→結果分類。
// 応答不明時は自動再POSTしない。重大異常はGMB後続自動送信を停止する。
import { SendBlockedError, verifySendConditions } from './guard.mjs'
import { eventRef, putPostName, reserveEvent, updateEvent } from './event-store.mjs'
import { triggerGmbStop } from './stop.mjs'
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
  if (err?.stopCode === 'LOCATION_MISMATCH') return { state: 'denied', stopCode: 'LOCATION_MISMATCH' } // 送信先不一致（未送信）
  if (err?.preflightBlocked) return { state: 'denied', stopCode: err.stopCode ?? 'GUARD_BLOCK_CRITICAL' }  // POST直前の再検証で停止（未送信）
  if (err?.notSent) return { state: 'denied', stopCode: 'AUTH_ERROR' }                                      // 認証段階の失敗（未送信）
  if (err?.definitive) return { state: 'denied', stopCode: err.httpStatus === 401 || err.httpStatus === 403 ? 'AUTH_ERROR' : 'POST_REJECTED' }
  return { state: 'reconcile_required', stopCode: 'SEND_OUTCOME_UNKNOWN' }                                  // 応答不明: 成否を断定しない
}

const CREATE_OK_STATES = Object.freeze(['PROCESSING', 'LIVE'])

export async function sendGmbPost({
  payload, client, stateDir, safety, configLoader, approvedBy = null, auto = false, binding = null,
}) {
  const check = () => verifySendConditions({ payload, config: configLoader(), safety, stateDir, auto, approvedBy, binding })
  // 1) 共通検証（失敗時は予約もしない）。重大異常は停止ファイルを作る
  const first = check()
  if (!first.ok) {
    const err = new SendBlockedError(first.blockers)
    if (err.stopRequired && stateDir) {
      triggerGmbStop(stateDir, first.blockers.some((b) => b.code === 'LOCATION_NOT_ALLOWED') ? 'LOCATION_MISMATCH' : 'EVIDENCE_ANOMALY')
    }
    throw err
  }
  const key = payload.source_event_key
  // 2) 送信権の確保（元イベント単位で最大1回）
  const reserved = reserveEvent(stateDir, key, { post_kind: payload.post_kind, payload_hash: payloadHash(payload) })
  if (!reserved.ok) throw new SendBlockedError([{ code: 'DUPLICATE_EVENT', detail: reserved.state, critical: false }])
  // 3) 送信前に「送信中」を永続記録（以降の停止・応答不明は再送せず照合待ちに回す）
  const sending = updateEvent(stateDir, key, 'reserved', 'sending')
  if (!sending.ok) throw new SendBlockedError([{ code: 'STATE_CONFLICT', detail: sending.reason, critical: false }])
  // 4) 認証準備の後・実際のPOST直前に全条件を再検証する（クライアントが呼ぶ）
  const beforeSend = async () => {
    const again = check()
    if (!again.ok) {
      const e = new Error(`POST直前の再検証で停止: ${again.blockers.map((b) => b.code).join(',')}`)
      e.preflightBlocked = true
      e.stopCode = again.blockers.some((b) => b.critical) ? 'GUARD_BLOCK_CRITICAL' : null
      throw e
    }
  }
  // 5) 送信（1回のみ。リトライしない）
  let result
  try {
    await beforeSend() // 認証を伴わない偽/実クライアントでも最低1回は直前検証する
    result = await client.createPost({ draftText: payload.draft_text, ctaUrl: payload.cta_url ?? null, locationRef: payload.location_ref, beforeSend })
  } catch (err) {
    const { state, stopCode } = classifyFailure(err)
    updateEvent(stateDir, key, 'sending', state, { note: stopCode })
    // 単なる運用停止(flag OFF等)は後続全停止にしない。重大・不明・拒否のみ停止ファイルを作る
    if (!(err?.preflightBlocked && !err.stopCode)) triggerGmbStop(stateDir, stopCode)
    throw new SendOutcomeError(`GMB投稿の送信結果: ${state} (${stopCode})。自動再送はしません`, { state, stopCode, cause: err })
  }
  if (!result?.post_name || typeof result.state !== 'string') {
    updateEvent(stateDir, key, 'sending', 'unconfirmed', { note: 'create_response_missing_name' })
    triggerGmbStop(stateDir, 'READBACK_UNCONFIRMED')
    throw new SendOutcomeError('作成応答に name/state がありません。公開未確認として停止します', { state: 'unconfirmed', stopCode: 'READBACK_UNCONFIRMED' })
  }
  if (!CREATE_OK_STATES.includes(result.state)) {
    const rejected = result.state === 'REJECTED'
    updateEvent(stateDir, key, 'sending', rejected ? 'denied' : 'unconfirmed', { note: `create_state_${rejected ? 'rejected' : 'unexpected'}` })
    triggerGmbStop(stateDir, rejected ? 'POST_REJECTED' : 'READBACK_UNCONFIRMED')
    throw new SendOutcomeError(`作成応答の状態が想定外です (${rejected ? 'REJECTED' : 'unexpected'})`, { state: rejected ? 'denied' : 'unconfirmed', stopCode: rejected ? 'POST_REJECTED' : 'READBACK_UNCONFIRMED' })
  }
  putPostName(stateDir, key, result.post_name) // 読み戻し用の最小限・期限つき・履歴とは別ファイル
  const accepted = updateEvent(stateDir, key, 'sending', 'accepted_readback_pending', {
    create_state: result.state, accepted_at: new Date().toISOString(), readback_attempt: 0,
  })
  if (!accepted.ok) {
    // 作成は成功したが記録更新が競合した: 成否は確定していないため照合待ちとして停止
    triggerGmbStop(stateDir, 'SEND_OUTCOME_UNKNOWN')
    throw new SendOutcomeError('作成後の状態更新が競合しました。照合待ちとして停止します', { state: 'reconcile_required', stopCode: 'SEND_OUTCOME_UNKNOWN' })
  }
  return { accepted: true, externalResult: { publication: 'readback_pending', event_ref: eventRef(key) } }
}
