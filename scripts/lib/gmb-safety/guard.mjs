// guard.mjs — 送信直前の共通検証。通常下書き・緊急お知らせ・自動/手動のすべての投稿送信がここを通る。
// 条件が1つでも欠けたら blockers に積んで送信しない。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, containsSecrets, detectMedicalAdWarnings } from '../media-queue.mjs'
import { GMB_POST_KINDS, detectEscalationContent } from './kinds.mjs'
import { checkBodyUrls, validateGmbUrl } from './url.mjs'
import { findValidEvidence, payloadHash } from './evidence.mjs'
import { isGmbStopped } from './stop.mjs'

export const SAFETY_CONFIG_PATH = join(ROOT, 'config', 'gmb-safety.json')

export function loadSafetyConfig(path = SAFETY_CONFIG_PATH) {
  if (!existsSync(path)) return null
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

export class SendBlockedError extends Error {
  constructor(blockers) {
    super(`GMB送信前検証でブロックされました: ${blockers.map((b) => b.code).join(', ')}`)
    this.name = 'SendBlockedError'
    this.blockers = blockers
    this.stopRequired = blockers.some((b) => b.critical)
  }
}

// payload: { post_kind, location_ref, language, draft_text, cta_url, source_event_key }
export function verifySendConditions({ payload, config, safety, stateDir, auto = false, approvedBy = null }) {
  const blockers = []
  const block = (code, detail = null, critical = false) => blockers.push({ code, detail, critical })

  const stop = isGmbStopped({ config, stateDir })
  if (stop.stopped) block('GMB_STOPPED', stop.reason)
  if (!safety) { block('SAFETY_CONFIG_MISSING'); return { ok: false, blockers } }

  const kind = GMB_POST_KINDS[payload?.post_kind]
  if (!kind) { block('KIND_UNKNOWN', payload?.post_kind ?? null); return { ok: false, blockers } }

  // 対象拠点
  const allowed = safety.allowed_location_refs ?? []
  if (allowed.length === 0) block('LOCATION_ALLOWLIST_EMPTY')
  else if (!allowed.includes(payload.location_ref)) block('LOCATION_NOT_ALLOWED', null, true)

  // 自動送信の対象種別と種別別フラグ（既存の包括フラグでは解禁されない）
  if (auto) {
    if (!kind.autoEligible) block('KIND_NOT_AUTO_ELIGIBLE', payload.post_kind)
    else if (config?.flags?.[kind.flag] !== true) block('KIND_FLAG_OFF', kind.flag)
  }

  // 本文
  const text = payload.draft_text
  if (typeof text !== 'string' || text.trim() === '') block('TEXT_EMPTY')
  else {
    const max = safety.max_chars ?? 1500
    if (text.length > max) block('TEXT_TOO_LONG', `${text.length}>${max}`)
    if (detectMedicalAdWarnings(text).length > 0) block('MEDICAL_AD_WARNING_UNRESOLVED')
    if (containsSecrets(text)) block('SECRET_LIKE_TEXT')
    if (detectEscalationContent(text).length > 0) block('ESCALATION_CONTENT')
  }

  // URL（送信直前の第3段階検証）
  if (payload.cta_url !== null && payload.cta_url !== undefined) {
    const u = validateGmbUrl(payload.cta_url, { approvedHosts: safety.approved_hosts })
    if (!u.ok) block('URL_INVALID', u.reason)
  } else if (payload.post_kind === 'blog_summary') {
    block('URL_INVALID', 'blog_summary_requires_cta_url')
  }
  if (typeof text === 'string') {
    const b = checkBodyUrls({ draftText: text, ctaUrl: payload.cta_url ?? null })
    if (!b.ok) block('URL_INVALID', b.reason)
    if (payload.post_kind === 'blog_summary' && payload.cta_url && !text.includes(payload.cta_url)) {
      block('URL_INVALID', 'cta_url_not_in_body')
    }
  }
  if (!payload.source_event_key) block('EVENT_KEY_MISSING')
  if ((payload.language ?? 'ja') !== (safety.language ?? 'ja')) block('LANGUAGE_MISMATCH')

  // 独立レビュー証拠 + 最終payload hash
  if (stateDir && payload.source_event_key) {
    const hash = payloadHash(payload)
    const ev = findValidEvidence(stateDir, { sourceEventKey: payload.source_event_key, hash, policyVersion: safety.policy_version })
    if (!ev.ok) block(ev.code, ev.reason, ev.code === 'EVIDENCE_ANOMALY')
    else {
      // 自己承認禁止: 承認者が生成者と同一でない
      const approver = String(approvedBy ?? '').replace(/^(human|auto):/, '')
      if (approver && approver === ev.evidence.generator.identity) block('SELF_APPROVAL', null, true)
    }
  } else if (!stateDir) block('STATE_DIR_MISSING')

  return { ok: blockers.length === 0, blockers }
}

export function assertSendConditions(args) {
  const res = verifySendConditions(args)
  if (!res.ok) throw new SendBlockedError(res.blockers)
  return res
}
