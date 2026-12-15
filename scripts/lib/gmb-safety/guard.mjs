// guard.mjs — 送信直前の共通検証。通常下書き・緊急お知らせ・自動/手動のすべての投稿送信がここを通る。
// 条件が1つでも欠けたら blockers に積んで送信しない。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, containsSecrets, detectMedicalAdWarnings, getTodayJst } from '../media-queue.mjs'
import { loadApprovedPosts, resolveApprovedPost } from './approved-posts.mjs'
import { GMB_POST_KINDS, detectEscalationContent } from './kinds.mjs'
import { checkBodyUrls, validateGmbUrl } from './url.mjs'
import { dotted, findValidEvidence, payloadHash } from './evidence.mjs'
import { isGmbStopped } from './stop.mjs'
import { readEvent } from './event-store.mjs'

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
// 元イベントキーを payload から再構築して照合する（任意のキーによる送信権の複製を防ぐ）
export function expectedEventKey(payload) {
  const loc = payload?.location_ref
  if (!loc) return null
  if (payload.post_kind === 'blog_summary') {
    let slug = null
    try { slug = new URL(payload.cta_url).pathname.match(/^\/blog\/([a-z0-9][a-z0-9-]*)$/)?.[1] ?? null } catch { slug = null }
    return slug ? `gmb|${loc}|blog|${slug}|first-publish` : null
  }
  if (payload.post_kind === 'monthly_notice') {
    const m = String(payload.source_event_key ?? '').match(/\|monthly_notice\|(\d{4}-(?:0[1-9]|1[0-2]))$/)
    return m ? `gmb|${loc}|monthly_notice|${m[1]}` : null
  }
  return payload.source_event_key && String(payload.source_event_key).startsWith(`gmb|${loc}|${payload.post_kind}|`) ? payload.source_event_key : null
}

// binding: 生成時にjobへ固定した { payload_hash, source_event_key, location_ref }（承認後の差し替え検知）
export function verifySendConditions({ payload, config, safety, stateDir, auto = false, approvedBy = null, binding = null, publicationCheck = null, destinationUsed = null, today = null, approvedPosts }) {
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

  // 送信先の固定: 拠点の内部参照ごとに、先生が確認した送信先の指紋(account/location由来)が設定されていること
  const pinnedFp = safety.destination_fingerprints?.[payload.location_ref]
  if (!pinnedFp) block('DESTINATION_NOT_PINNED', null, false)
  // 送信準備に使った送信先と、最新の固定設定が一致すること（認証待ち中の設定変更を検知）
  else if (destinationUsed && destinationUsed !== pinnedFp) block('DESTINATION_CHANGED', null, true)

  // 公開確定の再確認（blog連動）: 元記事が今も公開確定・同一版であること
  if (payload.post_kind === 'blog_summary') {
    if (typeof publicationCheck !== 'function') block('PUBLICATION_CHECK_MISSING')
    else {
      const pc = publicationCheck({ payload, binding, stateDir, safety })
      if (!pc.ok) block('SOURCE_ARTICLE_NOT_PUBLISHED', pc.reason, true)
    }
  }

  // 自動送信の対象種別と種別別フラグ（既存の包括フラグでは解禁されない）
  if (auto) {
    if (config?.flags?.launchd_apply_jobs !== true) block('AUTO_APPLY_FLAG_OFF', 'launchd_apply_jobs')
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
  // 既に送信権が使われた元イベントは、送信前(dry-run含む)の検証でも重複として扱う
  if (stateDir && payload.source_event_key && readEvent(stateDir, payload.source_event_key)) block('DUPLICATE_EVENT', 'already_used')
  if (!payload.source_event_key) block('EVENT_KEY_MISSING')
  else if (expectedEventKey(payload) !== payload.source_event_key) block('EVENT_KEY_MISMATCH', null, true)
  // 承認時にjobへ固定した内容と、送信直前のpayloadの一致（承認後の本文・CTA・拠点・イベント差し替え）
  if (!binding?.payload_hash) block('JOB_BINDING_MISSING', null, true)
  else if (binding.payload_hash !== dotted(payloadHash(payload)) || binding.source_event_key !== payload.source_event_key || binding.location_ref !== payload.location_ref) {
    block('JOB_PAYLOAD_CHANGED_AFTER_APPROVAL', null, true)
  }
  // 承認済み固定文面の拘束（初回専用）: require_approved_post が true の間は、承認済み固定文面と完全一致するものだけが送信できる。
  // 承認ID・期限・対象月・文面・リンクを送信直前に再確認する（生成後に期限が切れた下書き・別文面は送信しない）。
  if (safety.require_approved_post === true) {
    if (!binding?.approved_post_id) block('APPROVED_POST_REQUIRED', null, true)
    else {
      try {
        const month = String(payload.source_event_key ?? '').match(/\|monthly_notice\|(\d{4}-(?:0[1-9]|1[0-2]))$/)?.[1] ?? null
        const entry = resolveApprovedPost({ id: binding.approved_post_id, postKind: payload.post_kind, month, today: today ?? getTodayJst(), ...(approvedPosts !== undefined ? { approvedPosts } : {}) })
        if (payload.draft_text !== entry.text) block('APPROVED_POST_TEXT_MISMATCH', null, true)
        if (payload.cta_url !== `https://${String(safety.canonical_host ?? '').toLowerCase()}/blog/${entry.cta_slug}`) block('APPROVED_POST_LINK_MISMATCH', null, true)
      } catch (err) { block('APPROVED_POST_INVALID', String(err.message).slice(0, 80), true) }
    }
  }
  if ((payload.language ?? 'ja') !== (safety.language ?? 'ja')) block('LANGUAGE_MISMATCH')

  // 独立レビュー証拠 + 最終payload hash
  if (stateDir && payload.source_event_key) {
    const hash = payloadHash(payload)
    const ev = findValidEvidence(stateDir, { sourceEventKey: payload.source_event_key, hash, policyVersion: safety.policy_version, postKind: payload.post_kind, locationRef: payload.location_ref, safety })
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
