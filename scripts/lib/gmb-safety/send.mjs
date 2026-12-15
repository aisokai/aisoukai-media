// send.mjs — 投稿送信の唯一の実行口。検証→予約→送信前記録→(認証後・POST直前の再検証)→送信→結果分類。
// 応答不明時は自動再POSTしない。重大異常はGMB後続自動送信を停止する。
import { SendBlockedError, verifySendConditions } from './guard.mjs'
import { eventRef, putPostName, reserveEvent, updateEvent } from './event-store.mjs'
import { triggerGmbStop } from './stop.mjs'
import { contentSha } from './readback.mjs'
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
  payload, client, stateDir, safetyLoader, configLoader, approvedBy = null, auto = false, binding = null, publicationCheck = null, jobId = null,
}) {
  // 安全設定・gateフラグは検証のたびに再取得する（認証待ち中の取消しを反映）
  let pinned = null // 送信準備(認証)に使う送信先の指紋。以降の再検証で最新設定との一致を要求する
  const check = () => verifySendConditions({ payload, config: configLoader(), safety: safetyLoader(), stateDir, auto, approvedBy, binding, publicationCheck, destinationUsed: pinned })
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
  pinned = safetyLoader().destination_fingerprints?.[payload.location_ref] ?? null
  // 2) 送信権の確保（元イベント単位で最大1回）
  const reserved = reserveEvent(stateDir, key, { post_kind: payload.post_kind, payload_hash: payloadHash(payload), job_id: jobId })
  if (!reserved.ok) throw new SendBlockedError([{ code: 'DUPLICATE_EVENT', detail: reserved.state, critical: false }])
  // 3) 送信前に「送信中」を永続記録（以降の停止・応答不明は再送せず照合待ちに回す）
  const sending = updateEvent(stateDir, key, 'reserved', 'sending')
  if (!sending.ok) throw new SendBlockedError([{ code: 'STATE_CONFLICT', detail: sending.reason, critical: false }])
  // 4) 認証準備の後・実際のPOST直前に全条件を再検証する（クライアントが呼ぶ）
  const beforeSend = async () => {
    const again = check()
    again.blockers = again.blockers.filter((b) => b.code !== 'DUPLICATE_EVENT') // 自身の送信権(予約済み)は重複ではない
    again.ok = again.blockers.length === 0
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
    result = await client.createPost({ draftText: payload.draft_text, ctaUrl: payload.cta_url ?? null, locationRef: payload.location_ref, destinationFingerprint: pinned, beforeSend })
  } catch (err) {
    const { state, stopCode } = classifyFailure(err)
    // 停止ファイルを先に作る（拒否記録だけ残って停止が失われる中断を防ぐ）。運用停止(flag OFF等)は後続全停止にしない
    if (!(err?.preflightBlocked && !err.stopCode)) triggerGmbStop(stateDir, stopCode)
    updateEvent(stateDir, key, 'sending', state, { note: stopCode })
    throw new SendOutcomeError(`GMB投稿の送信結果: ${state} (${stopCode})。自動再送はしません`, { state, stopCode, cause: err })
  }
  if (!result?.post_name || typeof result.state !== 'string') {
    triggerGmbStop(stateDir, 'READBACK_UNCONFIRMED')
    updateEvent(stateDir, key, 'sending', 'unconfirmed', { note: 'create_response_missing_name' })
    throw new SendOutcomeError('作成応答に name/state がありません。公開未確認として停止します', { state: 'unconfirmed', stopCode: 'READBACK_UNCONFIRMED' })
  }
  if (!CREATE_OK_STATES.includes(result.state)) {
    const rejected = result.state === 'REJECTED'
    triggerGmbStop(stateDir, rejected ? 'POST_REJECTED' : 'READBACK_UNCONFIRMED')
    updateEvent(stateDir, key, 'sending', rejected ? 'denied' : 'unconfirmed', { note: `create_state_${rejected ? 'rejected' : 'unexpected'}` })
    throw new SendOutcomeError(`作成応答の状態が想定外です (${rejected ? 'REJECTED' : 'unexpected'})`, { state: rejected ? 'denied' : 'unconfirmed', stopCode: rejected ? 'POST_REJECTED' : 'READBACK_UNCONFIRMED' })
  }
  // POST成功後の永続記録は1つでも失敗したら「成否は確定している(作成済み)が追跡不能」= 照合待ちとして後続全停止
  try {
    putPostName(stateDir, key, result.post_name) // 読み戻し用の最小限・期限つき・履歴とは別ファイル
    const accepted = updateEvent(stateDir, key, 'sending', 'accepted_readback_pending', {
      accepted_at: new Date().toISOString(), readback_attempt: 0,
      expected_summary_sha: contentSha(payload.draft_text), expected_cta_sha: contentSha(payload.cta_url ?? ''), // 公開後の読み戻しで本文・リンクを照合する指紋（実値は保存しない）
    })
    if (!accepted.ok) throw new Error('state_update_conflict')
  } catch (err) {
    try { triggerGmbStop(stateDir, 'SEND_OUTCOME_UNKNOWN') } catch { /* 停止記録自体の失敗でも照合待ちの例外で止める */ }
    try { updateEvent(stateDir, key, 'sending', 'reconcile_required', { note: 'post_create_record_failed' }) } catch { /* 記録不能: 送信中のまま残り、次回起動時に照合待ちへ回収される */ }
    throw new SendOutcomeError('作成後の記録に失敗しました。照合待ちとして停止します', { state: 'reconcile_required', stopCode: 'SEND_OUTCOME_UNKNOWN', cause: err })
  }
  return { accepted: true, externalResult: { publication: 'readback_pending', event_ref: eventRef(key) } }
}
