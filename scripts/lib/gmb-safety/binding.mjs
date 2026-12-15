// binding.mjs — 承認時にも「承認対象の内容」を固定内容と照合する（A→B→Aの差し替えで、Humanが見ていない内容を送らせない）。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../media-queue.mjs'
import { dotted, payloadHash } from './evidence.mjs'

export function currentDraftPayload(job) {
  const rel = (job.output_paths ?? []).find((p) => p.includes('gmb-drafts/') && p.endsWith('.json'))
  if (!rel) return null
  const abs = join(ROOT, rel)
  if (!existsSync(abs)) return null
  const d = JSON.parse(readFileSync(abs, 'utf8'))
  return {
    post_kind: d.post_kind ?? null, location_ref: d.location_ref ?? null, language: d.language ?? 'ja',
    draft_text: d.draft_text ?? null, cta_url: d.cta_url ?? null, source_event_key: d.source_event_key ?? null,
  }
}

// 固定内容(payload_hash)を持つGMB投稿jobは、承認の時点でも現在の下書きと一致している必要がある。
export function assertApprovalBinding(job) {
  if (!job.payload_hash) return
  const cur = currentDraftPayload(job)
  if (!cur) throw new Error('GMB投稿の下書きを確認できないため承認できません')
  if (dotted(payloadHash(cur)) !== job.payload_hash) {
    throw new Error('下書きが生成時の固定内容と一致しないため承認できません（差し替えの可能性）。再生成して再レビューしてください')
  }
}
