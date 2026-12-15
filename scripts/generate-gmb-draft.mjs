#!/usr/bin/env node
// GMB Post Draft Generator。
// GMB投稿用の下書きを content/gmb-drafts/ に JSON + Markdown で保存する。
// GMB APIは呼ばない。投稿IDは発行しない。external_result は常に null。
//
// 使い方:
//   node scripts/generate-gmb-draft.mjs --type update --input "お知らせ本文の元ネタ"
//   node scripts/generate-gmb-draft.mjs --type blog_summary --post <slug>

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import matter from 'gray-matter'
import {
  ROOT, createJob, detectMedicalAdWarnings, getJstTimestamp, getTodayJst, redactSecrets, saveJob, transitionJob,
} from './lib/media-queue.mjs'
import { GMB_POST_KINDS } from './lib/gmb-safety/kinds.mjs'
import { loadSafetyConfig } from './lib/gmb-safety/guard.mjs'
import { buildArticleUrl, checkBodyUrls, validateGmbUrl } from './lib/gmb-safety/url.mjs'
import { buildEventKey } from './lib/gmb-safety/event-store.mjs'
import { getPostPublicationStatus } from './lib/post-publication-status.mjs'
import { contentVersionOf, findPublicationRecord, verifyPublicationRecord } from './lib/gmb-safety/publication.mjs'
import { resolveStateDir } from './lib/gmb-safety/state-dir.mjs'
import { dotted, payloadHash } from './lib/gmb-safety/evidence.mjs'
import { resolveApprovedPost } from './lib/gmb-safety/approved-posts.mjs'

export const GMB_DRAFTS_DIR = join(ROOT, 'content', 'gmb-drafts')
const POSTS_DIR = join(ROOT, 'content', 'posts')
const GMB_LIMIT = 1500

// GMB投稿タイプ (固定enum) → media queue job type の固定対応表。
// blog_summary と monthly_notice は専用 job type（専用フラグ・専用gate）。他は自動送信の対象外。
export const GMB_POST_TYPES = Object.freeze(
  Object.fromEntries(Object.entries(GMB_POST_KINDS).map(([k, v]) => [k, v.jobType])),
)

const TEMPLATES = Object.freeze({
  update: (body) => `【お知らせ】${body}\n\n今後とも医療法人藍想会をよろしくお願いいたします。`,
  emergency_notice: (body) => `【お知らせ】${body}とさせていただきます。ご迷惑をおかけいたしますが、ご理解のほどお願い申し上げます。詳細はお電話にてお問い合わせください。`,
  schedule_change: (body) => `【診療時間変更のお知らせ】${body}。お間違えのないようご来院ください。詳細はお電話にてお問い合わせください。`,
  campaign: (body) => `【ご案内】${body}\n\n詳しくは受付またはお電話にてお気軽にお問い合わせください。`,
  blog_summary: (body, { title, url }) => `【ブログ更新】${title}\n\n${body}\n\n続きはこちら: ${url}`,
  monthly_notice: (body, { month }) => `【${Number(month.slice(5))}月のお知らせ】${body}\n\n今後とも医療法人藍想会をよろしくお願いいたします。`,
  oral_care_tip: (body) => `【お口の健康メモ】${body}\n\n気になる症状がある場合は、お早めにご相談ください。`,
})

// 記事が「公開確定」か。既存の正規判定(getPostPublicationStatus)を共用する。ファイルの存在だけでは公開済みと判定しない。
export function assertPostPublished(data, { today = getTodayJst(), content = '', path } = {}) {
  const status = getPostPublicationStatus(data, { today, content, path })
  if (!status.publishable) {
    const why = status.reasons.length ? status.reasons.join(' / ') : '公開条件を満たしません'
    throw new Error(`記事は公開確定していません: ${why}`)
  }
}

export function buildGmbDraft({
  postType, inputText, postFile = null, locationRef = null, month = null,
  safety = loadSafetyConfig(), postsDir = POSTS_DIR, today = getTodayJst(), publicationRecordLookup = null,
  approvedPostId = null, approvedPosts,
}) {
  if (!(postType in GMB_POST_TYPES)) {
    throw new Error(`post_type が固定enum外です: "${postType}"`)
  }

  // 入力経由の秘密値混入を遮断 (JSON / Markdown の全保存経路がこの値を使う)
  let body = redactSecrets(String(inputText ?? '').trim())
  let title = null
  let ctaUrl = null
  let slug = null
  let sourceContentVersion = null

  if (postType === 'blog_summary') {
    if (!postFile) throw new Error('blog_summary には --post <slug> が必要です')
    slug = postFile.replace(/\.md$/, '')
    const path = join(postsDir, `${slug}.md`)
    if (!existsSync(path)) throw new Error(`記事が見つかりません: ${postFile}`)
    const { data, content } = matter(readFileSync(path, 'utf8'))
    assertPostPublished(data, { today, content, path: `content/posts/${slug}.md` }) // 既存の証拠検証と同じ相対パス
    // 下書き生成時の第1段階URL検証。公開ドメイン未設定・不正なら停止（推測のURLは作らない）
    ctaUrl = buildArticleUrl({ slug, canonicalHost: safety?.canonical_host, approvedHosts: safety?.approved_hosts })
    sourceContentVersion = contentVersionOf(data, content)
    // 公開可能(ローカル判定)だけでは足りない: 本番反映済みを示す公開確定記録(slug・内容版・公開先)が必要
    const rec = publicationRecordLookup ? publicationRecordLookup(slug) : null
    const pv = verifyPublicationRecord(rec, { slug, contentVersion: sourceContentVersion, ctaUrl, approvedHosts: safety?.approved_hosts })
    if (!pv.ok) throw new Error(`公開確定記録が条件を満たさないため、ブログ連動投稿は生成できません (${pv.reason})`)
    title = redactSecrets(String(data.title ?? ''))
    body = redactSecrets(String(data.excerpt ?? ''))
  }
  if (postType === 'monthly_notice' && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? '')) {
    throw new Error('monthly_notice には --month YYYY-MM が必要です')
  }
  // 承認済み固定文面: 月頭お知らせのみ。文面は承認時のまま（テンプレートで加工しない）。リンクは承認済みslugから共通の生成口で作る
  let approvedText = null
  if (approvedPostId) {
    if (postType !== 'monthly_notice') throw new Error('承認済み固定文面は monthly_notice のみ対応です')
    const approved = resolveApprovedPost({ id: approvedPostId, postKind: postType, month, today, ...(approvedPosts !== undefined ? { approvedPosts } : {}) })
    approvedText = approved.text
    ctaUrl = buildArticleUrl({ slug: approved.cta_slug, canonicalHost: safety?.canonical_host, approvedHosts: safety?.approved_hosts })
    body = approvedText
  }
  if (!body) throw new Error('--input (または記事のexcerpt) が空です')

  const draftText = redactSecrets(approvedText ?? (postType === 'blog_summary'
    ? TEMPLATES.blog_summary(body, { title, url: ctaUrl })
    : postType === 'monthly_notice' ? TEMPLATES.monthly_notice(body, { month }) : TEMPLATES[postType](body)))
  if (approvedText !== null && draftText !== approvedText) throw new Error('承認済み固定文面が加工されるため生成を停止しました')

  const warnings = detectMedicalAdWarnings(draftText)
  if (draftText.length > GMB_LIMIT) warnings.push(`文字数上限 (${GMB_LIMIT}) を超えています`)
  if (ctaUrl) {
    const u = validateGmbUrl(ctaUrl, { approvedHosts: safety?.approved_hosts })
    if (!u.ok) throw new Error(`CTA URLが検証に通りません: ${u.reason}`)
  }
  const bodyUrls = checkBodyUrls({ draftText, ctaUrl })
  if (!bodyUrls.ok) throw new Error(`本文中のURLがCTAと一致しません: ${bodyUrls.reason}`)

  // 元イベント一意キー（本文は含めない）。位置情報が無い種別は null（送信前検証でブロックされる）
  let sourceEventKey = null
  if (locationRef) {
    if (postType === 'blog_summary') sourceEventKey = buildEventKey({ kind: postType, locationRef, slug })
    else if (postType === 'monthly_notice') sourceEventKey = buildEventKey({ kind: postType, locationRef, month })
  }
  const payload = {
    post_kind: postType, location_ref: locationRef, language: 'ja', topic_type: 'STANDARD',
    draft_text: draftText, cta_url: ctaUrl, source_event_key: sourceEventKey,
  }
  return { draftText, ctaUrl, warnings, locationRef, sourceEventKey, sourceContentVersion, payloadHash: payloadHash(payload) }
}

export function generateGmbDraft({ postType, inputText, postFile = null, dryRun = false, locationRef = null, month = null, publicationRecordLookup = null, approvedPostId = null, safety, today }) {
  const { draftText, ctaUrl, warnings, sourceEventKey, sourceContentVersion, payloadHash: hash } = buildGmbDraft({ postType, inputText, postFile, locationRef, month, publicationRecordLookup, approvedPostId, ...(safety !== undefined ? { safety } : {}), ...(today !== undefined ? { today } : {}) })
  const jobType = GMB_POST_TYPES[postType]

  let job = createJob({
    type: jobType,
    source: postFile ? 'blog' : 'manual',
    sourceText: inputText ?? (approvedPostId ? `approved:${approvedPostId}` : `blog_summary: ${postFile}`),
    targetChannels: ['gmb'],
    riskLevel: postType === 'campaign' ? 'medium' : 'low',
  })
  // 承認対象の内容を job に固定する（immutable）。承認後の下書き差し替えは送信直前に検知される
  job = { ...job, payload_hash: dotted(hash), source_event_key: sourceEventKey, location_ref: locationRef, source_content_version: sourceContentVersion, approved_post_id: approvedPostId }
  job = transitionJob(job, 'draft_generated')
  job = transitionJob(job, 'review_pending')

  const draft = {
    id: job.id,
    job_id: job.id,
    post_type: postType,
    post_kind: postType,
    location_ref: locationRef,
    language: 'ja',
    source_event_key: sourceEventKey,
    payload_hash: hash,
    draft_text: draftText,
    cta_url: ctaUrl,
    source_post: postFile,
    warnings,
    gate_policy: job.gate_policy,
    external_result: null,
    created_at: getJstTimestamp(),
  }

  if (!dryRun) {
    mkdirSync(GMB_DRAFTS_DIR, { recursive: true })
    const jsonPath = join(GMB_DRAFTS_DIR, `${job.id}.json`)
    const mdPath = join(GMB_DRAFTS_DIR, `${job.id}.md`)
    writeFileSync(jsonPath, `${JSON.stringify(draft, null, 2)}\n`)
    writeFileSync(mdPath, `# GMB投稿下書き (${postType})\n\n${draftText}\n`)
    job = { ...job, output_paths: [relative(ROOT, jsonPath), relative(ROOT, mdPath)] }
    saveJob(job)
  }

  return { job, draft }
}

function getArg(name) {
  const idx = process.argv.indexOf(`--${name}`)
  return idx >= 0 ? process.argv[idx + 1] : undefined
}

function main() {
  const postType = getArg('type')
  const inputText = getArg('input')
  const postFile = getArg('post')
  const locationRef = getArg('location') ?? null
  const month = getArg('month') ?? null
  const approvedPostId = getArg('approved-id') ?? null
  const dryRun = process.argv.includes('--dry-run')
  if (!postType || (!inputText && !postFile && !approvedPostId)) {
    console.error('使い方: node scripts/generate-gmb-draft.mjs --type <update|emergency_notice|schedule_change|campaign|blog_summary|monthly_notice|oral_care_tip> (--input "本文" | --post <slug>) [--location <拠点内部参照>] [--month YYYY-MM] [--approved-id <承認済み固定文面ID>] [--dry-run]')
    process.exit(1)
  }
  try {
    let publicationRecordLookup = null
    if (postType === 'blog_summary') {
      const stateDir = resolveStateDir(process.env, { readOnly: dryRun }) // dry-runは既存state dirの権限を変えない
      publicationRecordLookup = (slug) => findPublicationRecord(stateDir, slug)
    }
    const { job, draft } = generateGmbDraft({ postType, inputText, postFile, dryRun, locationRef, month, publicationRecordLookup, approvedPostId })
    console.log(`✅ GMB投稿下書きを生成しました (${dryRun ? 'dry-run・保存なし' : '保存済み'})`)
    console.log(`   job: ${job.id} [${job.status}] gate=${job.gate_policy}`)
    for (const warning of draft.warnings) console.warn(`   ⚠ ${warning}`)
    console.log('   GMB APIは呼びません。投稿はHuman Gateです。')
  } catch (error) {
    console.error(`❌ ${error.message}`)
    process.exit(1)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
