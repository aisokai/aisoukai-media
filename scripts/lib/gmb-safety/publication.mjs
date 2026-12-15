// publication.mjs — 送信直前の「元記事が今も公開確定・同一版か」の再確認（既存の正規公開判定を共用）。
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import matter from 'gray-matter'
import { ROOT } from '../media-queue.mjs'
import { getContentVersion } from '../../../src/lib/dmpArticleState.mjs'
import { getPostPublicationStatus, getTodayJst } from '../post-publication-status.mjs'
import { dotted } from './evidence.mjs'
import { stateSub } from './state-dir.mjs'
import { isValidSlug } from './url.mjs'

export function slugFromCtaUrl(url) {
  try { return new URL(url).pathname.match(/^\/blog\/([a-z0-9][a-z0-9-]*)$/)?.[1] ?? null } catch { return null }
}

export function contentVersionOf(data, content) { return dotted(getContentVersion(data, content)) }

// ── 公開確定記録（ローカルで公開可能 ≠ 公開サイトに反映済み）──
// 本番反映の確認後に、先生または承認済みの実行主体が登録する。slug・記事の内容版・公開先ホストを結び付ける。
// 追記専用（連番ファイル）。最新が revoked:true なら無効。第1段階はダミー記録でテストする。
export function recordPublicationConfirmation(stateDir, { slug, contentVersion, host, confirmedBy, revoked = false }) {
  if (!isValidSlug(slug)) throw new Error('公開確定記録の slug が不正です')
  if (!contentVersion || !host || !confirmedBy) throw new Error('公開確定記録には slug / contentVersion / host / confirmedBy が必要です')
  const dir = stateSub(stateDir, 'publications')
  const n = readdirSync(dir).filter((f) => f.startsWith(`${slug}.`)).length + 1
  writeFileSync(join(dir, `${slug}.${String(n).padStart(4, '0')}.json`), `${JSON.stringify({ slug, content_version: contentVersion, host, confirmed_by: confirmedBy, revoked, at: new Date().toISOString() })}\n`, { flag: 'wx', mode: 0o600 })
}

export function findPublicationRecord(stateDir, slug) {
  if (!isValidSlug(slug)) return null
  const dir = stateSub(stateDir, 'publications')
  const files = readdirSync(dir).filter((f) => new RegExp(`^${slug}\\.\\d{4}\\.json$`).test(f)).sort()
  if (files.length === 0) return null
  try {
    const r = JSON.parse(readFileSync(join(dir, files[files.length - 1]), 'utf8'))
    return r.revoked || r.slug !== slug ? null : r // 記録内部のslugが要求と一致しない(別記事の記録のコピー)は無効
  } catch { return null }
}

// 生成時と送信直前で共通: 記録の slug / 内容版 / 公開先ホスト(=CTAのホスト)を全て照合する
export function verifyPublicationRecord(rec, { slug, contentVersion, ctaUrl, approvedHosts }) {
  if (!rec) return { ok: false, reason: 'publication_record_missing' }
  if (rec.slug !== slug) return { ok: false, reason: 'publication_record_slug_mismatch' }
  if (rec.content_version !== contentVersion) return { ok: false, reason: 'publication_record_version_mismatch' }
  let host = null
  try { host = new URL(ctaUrl).hostname } catch { host = null }
  if (!host || rec.host !== host || !(approvedHosts ?? []).includes(rec.host)) return { ok: false, reason: 'publication_record_host_mismatch' }
  return { ok: true }
}

// 既存の evaluatePostFile と同じく、判定には相対パス content/posts/<slug>.md を渡す
export function defaultPublicationCheck({ root = ROOT, today = getTodayJst } = {}) {
  return ({ payload, binding, stateDir, safety }) => {
    const slug = slugFromCtaUrl(payload.cta_url)
    if (!slug) return { ok: false, reason: 'slug_unresolved' }
    const rel = `content/posts/${slug}.md`
    const abs = join(root, rel)
    if (!existsSync(abs)) return { ok: false, reason: 'article_missing' }
    const { data, content } = matter(readFileSync(abs, 'utf8'))
    const st = getPostPublicationStatus(data, { today: typeof today === 'function' ? today() : today, content, path: rel })
    if (!st.publishable) return { ok: false, reason: `not_publishable:${st.blockers.map((b) => b.code).join(',')}` }
    if (!binding?.source_content_version || binding.source_content_version !== contentVersionOf(data, content)) return { ok: false, reason: 'article_version_changed' }
    // 公開確定記録: 記事の内容版・公開先ホストが生成時の固定内容と一致していること
    const rec = stateDir ? findPublicationRecord(stateDir, slug) : null
    return verifyPublicationRecord(rec, { slug, contentVersion: binding.source_content_version, ctaUrl: payload.cta_url, approvedHosts: safety?.approved_hosts })
  }
}
