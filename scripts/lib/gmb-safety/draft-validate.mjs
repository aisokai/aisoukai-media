// draft-validate.mjs — 下書きJSONの検証（レビュー時の第2段階: URL・hash・文字数・種別）。
import { containsSecrets, detectMedicalAdWarnings, GATE_POLICIES } from '../media-queue.mjs'
import { GMB_POST_KINDS, detectEscalationContent } from './kinds.mjs'
import { payloadHash } from './evidence.mjs'
import { checkBodyUrls, validateGmbUrl } from './url.mjs'

const REQUIRED = ['id', 'job_id', 'post_type', 'draft_text', 'gate_policy', 'created_at']

export function validateGmbDraft(draft, { safety, limit = 1500 } = {}) {
  const errors = []
  for (const field of REQUIRED) {
    if (draft[field] === undefined || draft[field] === null) errors.push(`${field} がありません`)
  }
  if (draft.post_type && !(draft.post_type in GMB_POST_KINDS)) errors.push(`post_type が固定enum外です: "${draft.post_type}"`)
  if (draft.gate_policy && !GATE_POLICIES.includes(draft.gate_policy)) errors.push(`gate_policy が固定enum外です: "${draft.gate_policy}"`)
  if (typeof draft.draft_text === 'string' && draft.draft_text.length > limit) errors.push(`draft_text が文字数上限 (${limit}) を超えています`)
  for (const field of ['draft_text', 'cta_url', 'source_post']) {
    if (containsSecrets(draft[field])) errors.push(`${field} に秘密値らしき文字列が含まれています`)
  }
  if (draft.external_result !== null && draft.external_result !== undefined) errors.push('external_result が null ではありません')
  if (typeof draft.draft_text === 'string') {
    if (detectMedicalAdWarnings(draft.draft_text).length > 0) errors.push('医療広告警告が未解消です (送信前ブロック対象)')
    if (detectEscalationContent(draft.draft_text).length > 0 && GMB_POST_KINDS[draft.post_type]?.autoEligible) {
      errors.push('自動投稿対象外の内容 (キャンペーン/患者特定/クレーム/個別相談) を含みます')
    }
    const b = checkBodyUrls({ draftText: draft.draft_text, ctaUrl: draft.cta_url ?? null })
    if (!b.ok) errors.push(`本文URLが不正です: ${b.reason}`)
  }
  if (draft.cta_url) {
    const u = validateGmbUrl(draft.cta_url, { approvedHosts: safety?.approved_hosts })
    if (!u.ok) errors.push(`cta_url が検証に通りません: ${u.reason}`)
  } else if (draft.post_type === 'blog_summary') errors.push('blog_summary に cta_url がありません')
  if (GMB_POST_KINDS[draft.post_type]?.autoEligible) {
    if (!draft.source_event_key) errors.push('source_event_key がありません')
    if (!draft.location_ref) errors.push('location_ref がありません')
    const expected = payloadHash({
      post_kind: draft.post_kind ?? draft.post_type, location_ref: draft.location_ref, language: draft.language ?? 'ja',
      draft_text: draft.draft_text, cta_url: draft.cta_url ?? null, source_event_key: draft.source_event_key,
    })
    if (draft.payload_hash !== expected) errors.push('payload_hash が最終payloadと一致しません')
  }
  return errors
}
