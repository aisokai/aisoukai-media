#!/usr/bin/env node
// 公開確定記録の登録（追記専用）。実API・通信は一切しない。
// 「本番サイトに記事が公開されていること」を人（または承認済み実行主体）が確認した後に実行する。
// 記事の内容版・公開先ホスト（config の canonical_host）を結び付ける。ローカルで公開可能と判定される記事だけ登録できる。
//
// 使い方:
//   GMB_STATE_DIR=<repo外> node scripts/gmb-register-publication.mjs --slug <slug> --confirmed-by <確認者> [--revoke]
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import matter from 'gray-matter'
import { ROOT } from './lib/media-queue.mjs'
import { loadSafetyConfig } from './lib/gmb-safety/guard.mjs'
import { contentVersionOf, recordPublicationConfirmation } from './lib/gmb-safety/publication.mjs'
import { getPostPublicationStatus, getTodayJst } from './lib/post-publication-status.mjs'
import { resolveStateDir } from './lib/gmb-safety/state-dir.mjs'
import { isValidSlug } from './lib/gmb-safety/url.mjs'

export function registerPublication({ slug, confirmedBy, revoke = false, stateDir, safety, postsDir = join(ROOT, 'content', 'posts'), today = getTodayJst() }) {
  if (!isValidSlug(slug)) throw new Error('slug が不正です')
  if (!confirmedBy) throw new Error('--confirmed-by（確認者）が必要です')
  const host = safety?.canonical_host
  if (!host || !(safety.approved_hosts ?? []).includes(host)) throw new Error('canonical_host が承認済みホストとして設定されていません')
  const path = join(postsDir, `${slug}.md`)
  if (!existsSync(path)) throw new Error(`記事が見つかりません: ${slug}`)
  const { data, content } = matter(readFileSync(path, 'utf8'))
  if (!revoke) {
    const st = getPostPublicationStatus(data, { today, content, path: `content/posts/${slug}.md` })
    if (!st.publishable) throw new Error(`記事は公開確定していません: ${st.reasons.join(' / ')}`)
  }
  recordPublicationConfirmation(stateDir, { slug, contentVersion: contentVersionOf(data, content), host, confirmedBy, revoked: revoke })
  return { slug, host, revoked: revoke }
}

function arg(name) { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined }

function main() {
  const r = registerPublication({ slug: arg('slug'), confirmedBy: arg('confirmed-by'), revoke: process.argv.includes('--revoke'), stateDir: resolveStateDir(), safety: loadSafetyConfig() })
  console.log(`✅ 公開確定記録を${r.revoked ? '無効化として' : ''}登録しました: ${r.slug} (${r.host})`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main() } catch (e) { console.error(`❌ ${e.message}`); process.exit(1) }
}
