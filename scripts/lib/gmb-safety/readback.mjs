// readback.mjs — 作成受付と公開確認の分離。読み戻し状態の判定と再確認スケジュール。
import { createHash } from 'node:crypto'
import { getPostName, listEvents, redactPostName, updateEvent } from './event-store.mjs'
import { hasStopCode, triggerGmbStop } from './stop.mjs'

// 初回案: 1,5,15,60分, 6時間, 24時間後。24時間で打ち切り（運用上の提案値）
export const READBACK_SCHEDULE_MIN = Object.freeze([1, 5, 15, 60, 360, 1440])
export const READBACK_CUTOFF_MIN = 1440

// requestedName: 要求した投稿リソース名。応答のnameが一致しない場合は別投稿の応答として未確認扱い。
// 本文・リンクの照合用ハッシュ（実値ではなく指紋のみを保存・比較する）。改行コードと前後の空白は正規化する
const norm = (v) => String(v ?? '').replace(/\r\n/g, '\n').trim()
export const contentSha = (v) => createHash('sha256').update(norm(v)).digest('hex')

// expected: { summarySha, ctaSha }。LIVE でも本文・リンクが一致しない（または照合材料がない）場合は公開確認済みにしない（停止側）
export function classifyReadback(res, requestedName = null, expected = null) {
  const state = res?.state
  if (!res || typeof res !== 'object' || !res.name || typeof state !== 'string') return { action: 'unconfirmed', reason: 'missing_name_or_state' }
  if (requestedName !== null && res.name !== requestedName) return { action: 'unconfirmed', reason: 'name_mismatch' }
  switch (state) {
    case 'LIVE': {
      if (!expected?.summarySha || expected.ctaSha === undefined || expected.ctaSha === null) return { action: 'unconfirmed', reason: 'expected_content_missing' }
      if (typeof res.summary !== 'string') return { action: 'unconfirmed', reason: 'summary_not_returned' }
      if (contentSha(res.summary) !== expected.summarySha) return { action: 'unconfirmed', reason: 'summary_mismatch' }
      if (contentSha(res.cta_url ?? '') !== expected.ctaSha) return { action: 'unconfirmed', reason: 'cta_url_mismatch' }
      return { action: 'confirmed', reason: 'live' }
    }
    // 第1段階は定期投稿を作らない。RECURRINGは予定外 = 追加確認が必要なので公開確認済みにしない
    case 'RECURRING': return { action: 'unconfirmed', reason: 'unexpected_recurring', needsExtraCheck: true }
    case 'PROCESSING': return { action: 'retry', reason: 'processing' }
    case 'SCHEDULED': return { action: 'retry', reason: 'scheduled_wait' }
    case 'REJECTED': return { action: 'rejected', reason: 'rejected' }
    default: return { action: 'unconfirmed', reason: 'unknown_state' }
  }
}

export function nextReadbackDueMs(attempt) {
  const m = READBACK_SCHEDULE_MIN[attempt]
  return m === undefined ? null : m * 60_000
}

const isAuthError = (err) => err?.notSent === true || err?.httpStatus === 401 || err?.httpStatus === 403

// 1回の読み戻しパス。client.getPost({postName}) は注入（テストは偽クライアント）。
// onSettled(record, outcome): 終端(confirmed / post_rejected / unconfirmed)に達したイベントをjobへ反映する。
export async function runReadbackPass({ stateDir, client, now = Date.now(), onSettled = null }) {
  const out = []
  // 認証異常で停止中は、再試行の読み取りも行わない（先生の確認・停止解除まで）
  if (hasStopCode(stateDir, 'AUTH_ERROR')) return [{ key: null, result: 'auth_stop_active' }]
  const settle = async (rec, outcome) => { redactPostName(stateDir, rec.event_key); if (onSettled) await onSettled(rec, outcome) }
  for (const ev of listEvents(stateDir, 'accepted_readback_pending')) {
    const accepted = Date.parse(ev.accepted_at ?? ev.history[ev.history.length - 1].at)
    const attempt = ev.readback_attempt ?? 0
    const due = nextReadbackDueMs(attempt)
    const elapsedMin = (now - accepted) / 60_000
    if (due === null || elapsedMin >= READBACK_CUTOFF_MIN + 1) {
      const r = updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'unconfirmed', { note: 'readback_cutoff' })
      if (r.ok) { triggerGmbStop(stateDir, 'READBACK_UNCONFIRMED'); await settle(r.record, 'unconfirmed') }
      out.push({ key: ev.event_key, result: 'unconfirmed_cutoff' })
      continue
    }
    if (now - accepted < due) { out.push({ key: ev.event_key, result: 'not_due' }); continue }
    const postName = getPostName(stateDir, ev.event_key, now)
    if (!postName) {
      const r = updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'unconfirmed', { note: 'post_name_unavailable' })
      triggerGmbStop(stateDir, 'READBACK_UNCONFIRMED')
      if (r.ok) await settle(r.record, 'unconfirmed')
      out.push({ key: ev.event_key, result: 'unconfirmed' })
      continue
    }
    let res = null
    try { res = await client.getPost({ postName }) } catch (err) {
      if (isAuthError(err)) { // 認証・権限異常は一時障害として扱わず即時停止（状態は保持し、先生の解除後に再開）
        triggerGmbStop(stateDir, 'AUTH_ERROR')
        out.push({ key: ev.event_key, result: 'auth_error_stop' })
        break // 認証・権限異常では以降のAPI取得も行わない
      }
      updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'accepted_readback_pending', { readback_attempt: attempt + 1 })
      out.push({ key: ev.event_key, result: 'fetch_failed_retry' })
      continue
    }
    const verdict = classifyReadback(res, postName, { summarySha: ev.expected_summary_sha, ctaSha: ev.expected_cta_sha })
    if (verdict.action === 'confirmed') {
      const r = updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'confirmed', { confirmed: true }) // API由来の状態値は保存しない
      if (r.ok) await settle(r.record, 'confirmed')
      out.push({ key: ev.event_key, result: 'confirmed' })
    } else if (verdict.action === 'retry') {
      updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'accepted_readback_pending', { readback_attempt: attempt + 1 })
      out.push({ key: ev.event_key, result: 'retry' })
    } else if (verdict.action === 'rejected') {
      triggerGmbStop(stateDir, 'POST_REJECTED') // 停止を先に永続化
      const r = updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'post_rejected', {})
      if (r.ok) await settle(r.record, 'post_rejected')
      out.push({ key: ev.event_key, result: 'rejected' })
    } else {
      triggerGmbStop(stateDir, 'READBACK_UNCONFIRMED')
      const r = updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'unconfirmed', { note: verdict.reason })
      if (r.ok) await settle(r.record, 'unconfirmed')
      out.push({ key: ev.event_key, result: 'unconfirmed' })
    }
  }
  return out
}
