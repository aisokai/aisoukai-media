// readback.mjs — 作成受付と公開確認の分離。読み戻し状態の判定と再確認スケジュール。
import { listEvents, updateEvent } from './event-store.mjs'
import { triggerGmbStop } from './stop.mjs'

// 初回案: 1,5,15,60分, 6時間, 24時間後。24時間で打ち切り（運用上の提案値）
export const READBACK_SCHEDULE_MIN = Object.freeze([1, 5, 15, 60, 360, 1440])
export const READBACK_CUTOFF_MIN = 1440

export function classifyReadback(res) {
  const state = res?.state
  if (!res || typeof res !== 'object' || !res.name || typeof state !== 'string') return { action: 'unconfirmed', reason: 'missing_name_or_state' }
  switch (state) {
    case 'LIVE': return { action: 'confirmed', reason: 'live' }
    case 'RECURRING': return { action: 'confirmed', reason: 'recurring', needsExtraCheck: true }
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

// 1回の読み戻しパス。client.getPost({postName}) は注入（テストは偽クライアント）。
export async function runReadbackPass({ stateDir, client, now = Date.now(), onConfirmed = null }) {
  const out = []
  for (const ev of listEvents(stateDir, 'accepted_readback_pending')) {
    const accepted = Date.parse(ev.accepted_at ?? ev.history[ev.history.length - 1].at)
    const attempt = ev.readback_attempt ?? 0
    const due = nextReadbackDueMs(attempt)
    const elapsedMin = (now - accepted) / 60_000
    if (due === null || elapsedMin >= READBACK_CUTOFF_MIN + 1) {
      const r = updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'unconfirmed', { note: 'readback_cutoff' })
      if (r.ok) triggerGmbStop(stateDir, 'READBACK_UNCONFIRMED')
      out.push({ key: ev.event_key, result: 'unconfirmed_cutoff' })
      continue
    }
    if (now - accepted < due) { out.push({ key: ev.event_key, result: 'not_due' }); continue }
    let res = null
    try { res = ev.post_name ? await client.getPost({ postName: ev.post_name }) : null } catch { res = null }
    const verdict = classifyReadback(res)
    if (verdict.action === 'confirmed') {
      const r = updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'confirmed', { confirmed_state: res.state })
      if (r.ok && onConfirmed) await onConfirmed(r.record)
      out.push({ key: ev.event_key, result: 'confirmed' })
    } else if (verdict.action === 'retry') {
      updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'accepted_readback_pending', { readback_attempt: attempt + 1 })
      out.push({ key: ev.event_key, result: 'retry' })
    } else if (verdict.action === 'rejected') {
      updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'post_rejected', {})
      triggerGmbStop(stateDir, 'POST_REJECTED')
      out.push({ key: ev.event_key, result: 'rejected' })
    } else {
      // 取得不能・name欠落・不明状態: 公開未確認として停止（自動再投稿はしない）
      if (!ev.post_name || res) {
        updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'unconfirmed', { note: verdict.reason })
        triggerGmbStop(stateDir, 'READBACK_UNCONFIRMED')
        out.push({ key: ev.event_key, result: 'unconfirmed' })
      } else {
        // 一時的な取得失敗は次回予定時刻に再試行（上限=24時間で打ち切り）
        updateEvent(stateDir, ev.event_key, 'accepted_readback_pending', 'accepted_readback_pending', { readback_attempt: attempt + 1 })
        out.push({ key: ev.event_key, result: 'fetch_failed_retry' })
      }
    }
  }
  return out
}
