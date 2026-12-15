// approved-posts.mjs — 三谷が承認した固定文面（初回投稿など）の読み込みと検証。
// 文面・月・リンク先は承認時の内容に固定し、sha256 不一致・期限切れ・種別/月の不一致は使わない（fail closed）。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../media-queue.mjs'

export const APPROVED_POSTS_PATH = join(ROOT, 'config', 'gmb-approved-posts.json')

export function loadApprovedPosts(path = APPROVED_POSTS_PATH) {
  if (!existsSync(path)) return null
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

// today は 'YYYY-MM-DD'（JST）。valid_until 当日まで有効、翌日以降は使わない。
export function resolveApprovedPost({ id, postKind, month = null, today, approvedPosts = loadApprovedPosts() }) {
  const entry = (approvedPosts?.posts ?? []).find((p) => p.id === id)
  if (!entry) throw new Error(`承認済み固定文面が見つかりません: ${id}`)
  if (entry.post_kind !== postKind) throw new Error('承認済み固定文面の種別が一致しません')
  if (entry.month !== month) throw new Error('承認済み固定文面の対象月が一致しません')
  if (typeof entry.text !== 'string' || createHash('sha256').update(entry.text).digest('hex') !== entry.text_sha256) {
    throw new Error('承認済み固定文面が承認時の内容と一致しません（sha256不一致）')
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.valid_until ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(today ?? '')) throw new Error('承認の有効期限を判定できません')
  if (today > entry.valid_until) throw new Error(`承認済み固定文面は期限切れです（有効期限 ${entry.valid_until}）。改めて確認してください`)
  return entry
}
