// GMB安全対策テスト用の共通ダミーフィクスチャ。通信・認証情報・実データなし。
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import matter from 'gray-matter'
import { getReviewedContentFingerprint } from '../../src/lib/reviewContentFingerprint.mjs'
import { ROOT, createJob, loadGateConfig, saveJob, transitionJob } from '../../scripts/lib/media-queue.mjs'
import { appendReviewEvidence, dotted, payloadHash } from '../../scripts/lib/gmb-safety/evidence.mjs'
import { buildEventKey } from '../../scripts/lib/gmb-safety/event-store.mjs'
import { assertStateDir } from '../../scripts/lib/gmb-safety/state-dir.mjs'

export const HOST = 'media.clinic-dummy.jp'
export const GEN = { identity: 'claude-gen', family: 'claude' }
export const REV = { identity: 'chatgpt-rev', family: 'chatgpt' }
export const SAFETY = Object.freeze({
  policy_version: 'test-policy-v1', language: 'ja', max_chars: 1500,
  canonical_host: HOST, approved_hosts: [HOST], allowed_location_refs: ['loc-dummy-1'],
  trusted_identities: [{ ...GEN, role: 'generator' }, { ...REV, role: 'reviewer' }],
  destination_fingerprints: { 'loc-dummy-1': 'fp-dummy-1' },
})
export const PASS_CHECKS = { medical_ad: 'pass', fact: 'pass', personal_info: 'pass', duplicate: 'pass', length: 'pass', url: 'pass' }

export const real = loadGateConfig()
export const ON = { gmb_post_auto_blog_summary: true, gmb_post_auto_monthly_notice: true, launchd_apply_jobs: true }
export const cfg = (flags = {}) => ({ ...real, flags: { ...real.flags, ...flags } })
export const newState = () => assertStateDir(mkdtempSync(join(tmpdir(), 'gmb-state-')))

export function payloadFor(over = {}) {
  const slug = over.slug ?? '2026-12-01-dummy'
  const url = `https://${HOST}/blog/${slug}`
  return {
    post_kind: 'blog_summary', location_ref: 'loc-dummy-1', language: 'ja',
    draft_text: `【ブログ更新】ダミー記事\n\n歯みがきの基本を紹介します。\n\n続きはこちら: ${url}`,
    cta_url: url, source_event_key: buildEventKey({ kind: 'blog_summary', locationRef: 'loc-dummy-1', slug }),
    ...over,
  }
}

export function monthlyPayload(month = '2027-01', text = '【1月のお知らせ】診療カレンダーを更新しました。') {
  return {
    post_kind: 'monthly_notice', location_ref: 'loc-dummy-1', language: 'ja', draft_text: text, cta_url: null,
    source_event_key: buildEventKey({ kind: 'monthly_notice', locationRef: 'loc-dummy-1', month }),
  }
}

export const PUB_OK = () => ({ ok: true })
export const bindingOf = (p) => ({ payload_hash: dotted(payloadHash(p)), source_event_key: p.source_event_key, location_ref: p.location_ref, source_content_version: 'ver.1' })

export function reviewed(state, payload, over = {}) {
  return appendReviewEvidence(state, {
    source_event_key: payload.source_event_key, post_kind: payload.post_kind, location_ref: payload.location_ref,
    payload_hash: payloadHash(payload), generator: GEN, reviewer: REV, checks: PASS_CHECKS,
    policy_version: SAFETY.policy_version, result: 'PASS', ...over,
  }, { safety: SAFETY })
}

// 承認済み・公開確定の記事ファイル（既存の正規判定を通る）を作る
export function writePost(dir, name, fm = {}, body = '本文です。\n') {
  const base = { title: 'ダミー記事', excerpt: '歯みがきの基本を紹介します。', date: '2026-12-01', publish_at: '2026-12-01', draft: false, ...fm }
  const content = matter(matter.stringify(body, base)).content
  const data = { ...base }
  if (fm.reviewed !== false && fm.__approve !== false) {
    Object.assign(data, { reviewed: true, reviewed_at: '2026-12-01', reviewed_by: '先生' })
    data.reviewed_content_hash = getReviewedContentFingerprint(data, content)
  }
  delete data.__approve
  writeFileSync(join(dir, `${name}.md`), matter.stringify(body, data))
  return data
}

// applyJob 用: ROOT/tmp 配下の下書きfixtureと、binding付きの承認済みjob
let seq = 0
export function makeJob(payload, { type = 'gmb_blog_summary', approvedBy = 'auto:media-executor', status = 'approved', bind = true, extra = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gmb-queue-'))
  const rel = `tmp/test-fixtures/gmb-drafts/t${Date.now()}-${seq += 1}.json`
  mkdirSync(join(ROOT, 'tmp/test-fixtures/gmb-drafts'), { recursive: true })
  const writeDraft = (p) => writeFileSync(join(ROOT, rel), JSON.stringify({
    post_kind: p.post_kind, draft_text: p.draft_text, cta_url: p.cta_url, location_ref: p.location_ref, language: 'ja', source_event_key: p.source_event_key,
  }))
  writeDraft(payload)
  let job = createJob({ type, source: 'blog', sourceText: 'dummy', targetChannels: ['gmb'], riskLevel: 'low', config: real })
  job = { ...job, output_paths: [rel], ...(bind ? bindingOf(payload) : {}), ...extra }
  job = transitionJob(job, 'draft_generated')
  job = transitionJob(job, 'review_pending')
  if (status === 'approved') job = transitionJob(job, 'approved', { approved_by: approvedBy, approved_at: job.updated_at })
  const logPath = join(dir, 'log.jsonl')
  saveJob(job, { dir, logPath })
  return { job, dir, logPath, rewriteDraft: writeDraft }
}

// 偽クライアント: 実クライアントと同じ契約（拠点参照の一致確認・認証後のbeforeSend呼び出し）を守る
export function fakeClient({ create, get, configuredLocationRef = 'loc-dummy-1', configuredFingerprint = 'fp-dummy-1', authDelay = null } = {}) {
  const calls = { create: 0, get: 0 }
  let last = { draftText: null, ctaUrl: null }
  return {
    calls,
    async createPost({ locationRef, destinationFingerprint, beforeSend, draftText = null, ctaUrl = null }) {
      last = { draftText, ctaUrl }
      if (locationRef !== configuredLocationRef || destinationFingerprint !== configuredFingerprint) { const e = new Error('location mismatch'); e.notSent = true; e.stopCode = 'LOCATION_MISMATCH'; throw e }
      if (authDelay) await authDelay()
      if (beforeSend) await beforeSend()
      calls.create += 1
      return create ? create(calls.create) : { post_name: `accounts/a/locations/l/localPosts/p${calls.create}`, state: 'PROCESSING' }
    },
    async getPost(a) { calls.get += 1; return get ? get(a) : { name: a.postName, state: 'LIVE', summary: last.draftText, cta_url: last.ctaUrl } },
  }
}
