// publication.mjs — 送信直前の「元記事が今も公開確定・同一版か」の再確認（既存の正規公開判定を共用）。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import matter from 'gray-matter'
import { ROOT } from '../media-queue.mjs'
import { getContentVersion } from '../../../src/lib/dmpArticleState.mjs'
import { getPostPublicationStatus, getTodayJst } from '../post-publication-status.mjs'
import { dotted } from './evidence.mjs'

export function slugFromCtaUrl(url) {
  try { return new URL(url).pathname.match(/^\/blog\/([a-z0-9][a-z0-9-]*)$/)?.[1] ?? null } catch { return null }
}

export function contentVersionOf(data, content) { return dotted(getContentVersion(data, content)) }

// 既存の evaluatePostFile と同じく、判定には相対パス content/posts/<slug>.md を渡す
export function defaultPublicationCheck({ root = ROOT, today = getTodayJst } = {}) {
  return ({ payload, binding }) => {
    const slug = slugFromCtaUrl(payload.cta_url)
    if (!slug) return { ok: false, reason: 'slug_unresolved' }
    const rel = `content/posts/${slug}.md`
    const abs = join(root, rel)
    if (!existsSync(abs)) return { ok: false, reason: 'article_missing' }
    const { data, content } = matter(readFileSync(abs, 'utf8'))
    const st = getPostPublicationStatus(data, { today: typeof today === 'function' ? today() : today, content, path: rel })
    if (!st.publishable) return { ok: false, reason: `not_publishable:${st.blockers.map((b) => b.code).join(',')}` }
    if (!binding?.source_content_version || binding.source_content_version !== contentVersionOf(data, content)) return { ok: false, reason: 'article_version_changed' }
    return { ok: true }
  }
}
