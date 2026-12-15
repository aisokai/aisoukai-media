// GMB投稿安全対策のオフラインテスト。ダミーデータ・偽クライアント・一時state dirのみ。
// 実クライアント(fetch)が呼ばれた場合は失敗にする。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyJob, finalizeJobFromReadback } from '../scripts/lib/media-apply.mjs'
import { runExecutor } from '../scripts/media-executor.mjs'
import { ROOT, createJob, listJobs, loadGateConfig, saveJob, transitionJob } from '../scripts/lib/media-queue.mjs'
import { buildGmbDraft } from '../scripts/generate-gmb-draft.mjs'
import { validateGmbDraft } from '../scripts/lib/gmb-safety/draft-validate.mjs'
import { appendReviewEvidence, payloadHash } from '../scripts/lib/gmb-safety/evidence.mjs'
import { buildEventKey, listEvents, markInterruptedSends, readEvent, reserveEvent, updateEvent } from '../scripts/lib/gmb-safety/event-store.mjs'
import { assertStateDir } from '../scripts/lib/gmb-safety/state-dir.mjs'
import { classifyReadback, runReadbackPass } from '../scripts/lib/gmb-safety/readback.mjs'
import { isGmbStopped } from '../scripts/lib/gmb-safety/stop.mjs'
import { SendBlockedError, verifySendConditions } from '../scripts/lib/gmb-safety/guard.mjs'
import { validateGmbUrl } from '../scripts/lib/gmb-safety/url.mjs'

// ── 通信禁止の強制: fetch が呼ばれたら即失敗 ──
globalThis.fetch = () => { throw new Error('NETWORK_FORBIDDEN_IN_TEST') }

const HOST = 'media.clinic-dummy.jp'
const SAFETY = Object.freeze({
  policy_version: 'test-policy-v1', language: 'ja', max_chars: 1500,
  canonical_host: HOST, approved_hosts: [HOST], allowed_location_refs: ['loc-dummy-1'],
})
const real = loadGateConfig()
const cfg = (flags = {}) => ({ ...real, flags: { ...real.flags, ...flags } })
const ON = { gmb_post_auto_blog_summary: true, gmb_post_auto_monthly_notice: true }
const GEN = { identity: 'claude-gen', family: 'claude' }
const REV = { identity: 'chatgpt-rev', family: 'chatgpt' }
const PASS_CHECKS = { medical_ad: 'pass', fact: 'pass', personal_info: 'pass', duplicate: 'pass', length: 'pass', url: 'pass' }

function newState() { return assertStateDir(mkdtempSync(join(tmpdir(), 'gmb-state-'))) }

function fakeClient({ create, get } = {}) {
  const calls = { create: 0, get: 0 }
  return {
    calls,
    async createPost() { calls.create += 1; return create ? create(calls.create) : { post_name: `accounts/a/locations/l/localPosts/p${calls.create}`, state: 'PROCESSING' } },
    async getPost(a) { calls.get += 1; return get ? get(a) : { name: a.postName, state: 'LIVE' } },
  }
}

function payloadFor(over = {}) {
  const slug = over.slug ?? '2026-12-01-dummy'
  const url = `https://${HOST}/blog/${slug}`
  const base = {
    post_kind: 'blog_summary', location_ref: 'loc-dummy-1', language: 'ja',
    draft_text: `【ブログ更新】ダミー記事\n\n歯みがきの基本を紹介します。\n\n続きはこちら: ${url}`,
    cta_url: url, source_event_key: buildEventKey({ kind: 'blog_summary', locationRef: 'loc-dummy-1', slug, publishEventId: 'pub-1' }),
  }
  return { ...base, ...over }
}

function reviewed(state, payload, over = {}) {
  return appendReviewEvidence(state, {
    source_event_key: payload.source_event_key, post_kind: payload.post_kind, location_ref: payload.location_ref,
    payload_hash: payloadHash(payload), generator: GEN, reviewer: REV, checks: PASS_CHECKS,
    policy_version: SAFETY.policy_version, result: 'PASS', ...over,
  })
}

// applyJob 用に下書きfixtureとjobを用意する（ROOT/tmp 配下・ダミー）
let seq = 0
function makeJob(payload, { type = 'gmb_blog_summary', approvedBy = 'auto:media-executor', status = 'approved' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gmb-queue-'))
  const rel = `tmp/test-fixtures/gmb-drafts/t${Date.now()}-${seq += 1}.json`
  mkdirSync(join(ROOT, 'tmp/test-fixtures/gmb-drafts'), { recursive: true })
  writeFileSync(join(ROOT, rel), JSON.stringify({ post_kind: payload.post_kind, draft_text: payload.draft_text, cta_url: payload.cta_url, location_ref: payload.location_ref, language: 'ja', source_event_key: payload.source_event_key }))
  let job = createJob({ type, source: 'blog', sourceText: 'dummy', targetChannels: ['gmb'], riskLevel: 'low', config: real })
  job = { ...job, output_paths: [rel] }
  job = transitionJob(job, 'draft_generated')
  job = transitionJob(job, 'review_pending')
  if (status === 'approved') job = transitionJob(job, 'approved', { approved_by: approvedBy, approved_at: job.updated_at })
  saveJob(job, { dir, logPath: join(dir, 'log.jsonl') })
  return { job, dir, logPath: join(dir, 'log.jsonl') }
}

async function apply(payload, { state, client, flags = ON, type, approvedBy, loader } = {}) {
  const { job, dir, logPath } = makeJob(payload, { type, approvedBy })
  const config = cfg(flags)
  return { job, dir, logPath, run: () => applyJob({ id: job.id, apply: true, client, dir, logPath, config, stateDir: state, safety: SAFETY, configLoader: loader ?? (() => config) }) }
}

// ── 1. 投稿種別の完走（生成→レビュー→送信→読み戻し→公開確認） ──
test('blog_summary: 完走（作成受付はscheduled、読み戻しLIVEでexecuted）', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient()
  const a = await apply(p, { state, client })
  const res = await a.run()
  assert.equal(res.job.status, 'scheduled', '作成受付だけではexecutedにしない')
  assert.equal(res.externalResult.publication, 'readback_pending')
  assert.equal(client.calls.create, 1)
  const out = await runReadbackPass({
    stateDir: state, client, now: Date.now() + 2 * 60_000,
    onConfirmed: (rec) => finalizeJobFromReadback({ eventRecord: rec, dir: a.dir, logPath: a.logPath }),
  })
  assert.equal(out[0].result, 'confirmed')
  assert.equal(listJobs({ dir: a.dir })[0].status, 'executed')
  assert.equal(listJobs({ dir: a.dir })[0].external_result.publication, 'confirmed')
})

test('monthly_notice: 月頭お知らせも専用経路で完走し、イベントキーは拠点+年月+種別', async () => {
  const state = newState()
  const key = buildEventKey({ kind: 'monthly_notice', locationRef: 'loc-dummy-1', month: '2027-01' })
  assert.equal(key, 'gmb|loc-dummy-1|monthly_notice|2027-01')
  const p = { post_kind: 'monthly_notice', location_ref: 'loc-dummy-1', language: 'ja', draft_text: '【1月のお知らせ】診療カレンダーを更新しました。', cta_url: null, source_event_key: key }
  reviewed(state, p)
  const client = fakeClient()
  const a = await apply(p, { state, client, type: 'gmb_monthly_notice' })
  assert.equal((await a.run()).job.status, 'scheduled')
  assert.equal(client.calls.create, 1)
})

// ── 2. 対象外種別 ──
test('対象外種別（campaign/update/oral_care_tip/emergency/schedule_change）は自動送信0件', () => {
  const state = newState()
  for (const kind of ['campaign', 'update', 'oral_care_tip', 'emergency_notice', 'schedule_change']) {
    const p = payloadFor({ post_kind: kind, source_event_key: `gmb|loc-dummy-1|${kind}|x` })
    const r = verifySendConditions({ payload: p, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true })
    assert.ok(r.blockers.some((b) => b.code === 'KIND_NOT_AUTO_ELIGIBLE'), kind)
  }
  const unknown = verifySendConditions({ payload: payloadFor({ post_kind: 'delete_post' }), config: cfg(ON), safety: SAFETY, stateDir: state, auto: true })
  assert.ok(unknown.blockers.some((b) => b.code === 'KIND_UNKNOWN'))
})

test('キャンペーン・患者特定・クレーム・個別相談らしき本文は自動送信前にブロック', () => {
  const state = newState()
  for (const text of ['今月のキャンペーンのご案内', 'クレームへのお詫び', '患者様「Aさん」の症例', '個別相談の内容について']) {
    const p = payloadFor({ draft_text: text, cta_url: null })
    const r = verifySendConditions({ payload: p, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true })
    assert.ok(r.blockers.some((b) => b.code === 'ESCALATION_CONTENT'), text)
  }
})

// ── 3. URL ──
test('URL異常（example/localhost/http/IP/未承認/userinfo/port）は送信0件', async () => {
  const bad = [
    'https://aisoukai-media.example/blog/x', 'https://example.com/blog/x', 'https://localhost/blog/x', 'http://' + HOST + '/blog/x',
    'https://127.0.0.1/blog/x', 'https://other.clinic-dummy.jp/blog/x', `https://u:p@${HOST}/blog/x`, `https://${HOST}:8443/blog/x`,
    'not a url', '', 'https://preview-abc.vercel.app/blog/x',
  ]
  for (const u of bad) assert.equal(validateGmbUrl(u, { approvedHosts: [HOST] }).ok, false, u)
  assert.equal(validateGmbUrl(`https://${HOST}/blog/x`, { approvedHosts: [] }).ok, false, '未設定は停止')
  assert.equal(validateGmbUrl('https://aisoukai-media.example/blog/x', { approvedHosts: ['aisoukai-media.example'] }).ok, false, '承認リストに紛れても予約ホストは拒否')
  const state = newState()
  const client = fakeClient()
  for (const u of ['https://aisoukai-media.example/blog/a', 'https://localhost/blog/a']) {
    const p = payloadFor({ cta_url: u, draft_text: `本文 ${u}` }); reviewed(state, p)
    const a = await apply(p, { state, client })
    await assert.rejects(a.run(), SendBlockedError)
  }
  assert.equal(client.calls.create, 0)
})

test('本文URLとCTAが食い違えば送信前ブロック。下書き生成時は公開ドメイン未設定で停止', () => {
  const state = newState()
  const p = payloadFor({ draft_text: `詳細 https://${HOST}/blog/other` })
  const r = verifySendConditions({ payload: p, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true })
  assert.ok(r.blockers.some((b) => b.code === 'URL_INVALID'))
  assert.throws(() => buildGmbDraft({ postType: 'blog_summary', postFile: 'x', publishEventId: 'p', safety: { approved_hosts: [], canonical_host: null }, postsDir: tmpdir() }), /見つかりません|未設定/)
})

test('下書き生成: 公開確定していない記事（draft/未承認/未来日）はファイル存在だけでは生成しない', () => {
  const dir = mkdtempSync(join(tmpdir(), 'posts-'))
  const w = (name, fm) => writeFileSync(join(dir, `${name}.md`), `---\ntitle: T\nexcerpt: 概要です\n${fm}\n---\n本文\n`)
  w('unrev', "date: '2026-12-01'\nreviewed: false\nauto_approved: false")
  w('draftst', "date: '2026-12-01'\nreviewed: true\npublication_status: draft")
  w('future', "date: '2027-12-01'\nreviewed: true")
  w('ok', "date: '2026-12-01'\nreviewed: true\npublication_status: published")
  const gen = (post, extra = {}) => buildGmbDraft({ postType: 'blog_summary', postFile: post, publishEventId: 'pub-1', locationRef: 'loc-dummy-1', safety: SAFETY, postsDir: dir, today: '2026-12-15', ...extra })
  for (const n of ['unrev', 'draftst', 'future']) assert.throws(() => gen(n), /公開確定していません/, n)
  assert.throws(() => gen('ok', { publishEventId: null }), /公開確定イベント/)
  const d = gen('ok')
  assert.equal(d.ctaUrl, `https://${HOST}/blog/ok`)
  assert.match(d.draftText, new RegExp(`${HOST}/blog/ok`))
  assert.deepEqual(validateGmbDraft({ id: 'a', job_id: 'a', post_type: 'blog_summary', post_kind: 'blog_summary', draft_text: d.draftText, cta_url: d.ctaUrl, gate_policy: 'auto_when_enabled', created_at: 'x', location_ref: 'loc-dummy-1', language: 'ja', source_event_key: d.sourceEventKey, payload_hash: d.payloadHash, external_result: null }, { safety: SAFETY }), [])
})

// ── 4. レビュー証拠 ──
test('レビュー証拠: 証拠なし・自己承認・同系統・本文/CTA/拠点変更で停止', async () => {
  const state = newState(); const client = fakeClient()
  const p = payloadFor()
  await assert.rejects((await apply(p, { state, client })).run(), (e) => e.blockers.some((b) => b.code === 'EVIDENCE_MISSING'))
  assert.throws(() => reviewed(state, p, { reviewer: { identity: 'claude-gen', family: 'chatgpt' } }), /自己承認/)
  assert.throws(() => reviewed(state, p, { reviewer: { identity: 'other', family: 'claude' } }), /同一系統/)
  assert.throws(() => reviewed(state, p, { checks: { ...PASS_CHECKS, medical_ad: 'fail' } }), /pass ではありません/)
  reviewed(state, p)
  for (const mod of [{ draft_text: `${p.draft_text}改変` }, { cta_url: `https://${HOST}/blog/changed` }, { location_ref: 'loc-dummy-1 ' }]) {
    const r = verifySendConditions({ payload: { ...p, ...mod }, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true })
    assert.ok(r.blockers.some((b) => ['EVIDENCE_ANOMALY', 'LOCATION_NOT_ALLOWED', 'URL_INVALID'].includes(b.code)), JSON.stringify(mod))
  }
  assert.equal(client.calls.create, 0)
})

test('レビュー証拠: 後からREVOKED・policy_version変更・ログ改ざんで停止', () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const ok = () => verifySendConditions({ payload: p, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true })
  assert.equal(ok().ok, true)
  assert.ok(verifySendConditions({ payload: p, config: cfg(ON), safety: { ...SAFETY, policy_version: 'v2' }, stateDir: state, auto: true }).blockers.some((b) => b.code === 'EVIDENCE_ANOMALY'))
  reviewed(state, p, { result: 'REVOKED' })
  assert.ok(ok().blockers.some((b) => b.code === 'EVIDENCE_NOT_PASS'))
  const f = join(state, 'review-evidence.jsonl')
  writeFileSync(f, readFileSync(f, 'utf8').replace('chatgpt-rev', 'tampered'))
  assert.ok(ok().blockers.some((b) => b.code === 'EVIDENCE_ANOMALY'))
})

test('承認者が生成者と同一なら自己承認として停止', () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const r = verifySendConditions({ payload: p, config: cfg(ON), safety: SAFETY, stateDir: state, auto: false, approvedBy: 'human:claude-gen' })
  assert.ok(r.blockers.some((b) => b.code === 'SELF_APPROVAL'))
})

// ── 5. 医療広告・文字数 ──
test('文字数: 1500字は通り1501字は停止（境界）。医療広告警告は未解消で停止', () => {
  const state = newState()
  const mk = (n) => { const t = 'あ'.repeat(n); return payloadFor({ draft_text: t, cta_url: null, post_kind: 'monthly_notice', source_event_key: `gmb|loc-dummy-1|monthly_notice|2027-0${n === 1500 ? 1 : 2}` }) }
  const p1500 = mk(1500); reviewed(state, p1500)
  assert.equal(verifySendConditions({ payload: p1500, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true }).ok, true)
  const p1501 = mk(1501); reviewed(state, p1501)
  assert.ok(verifySendConditions({ payload: p1501, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true }).blockers.some((b) => b.code === 'TEXT_TOO_LONG'))
  const med = payloadFor({ draft_text: '必ず治る治療です', cta_url: null, post_kind: 'monthly_notice', source_event_key: 'gmb|loc-dummy-1|monthly_notice|2027-03' }); reviewed(state, med)
  assert.ok(verifySendConditions({ payload: med, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true }).blockers.some((b) => b.code === 'MEDICAL_AD_WARNING_UNRESOLVED'))
})

test('対象拠点: 許可リスト空・不一致は送信前ブロック（不一致は重大異常）', () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  assert.ok(verifySendConditions({ payload: p, config: cfg(ON), safety: { ...SAFETY, allowed_location_refs: [] }, stateDir: state, auto: true }).blockers.some((b) => b.code === 'LOCATION_ALLOWLIST_EMPTY'))
  const r = verifySendConditions({ payload: { ...p, location_ref: 'loc-other' }, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true })
  assert.ok(r.blockers.some((b) => b.code === 'LOCATION_NOT_ALLOWED' && b.critical))
})

// ── 6. 重複・並行 ──
test('同一元イベントの送信試行は最大1回（並行・再実行・本文変更でも）', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient({ create: async (n) => { await new Promise((r) => setTimeout(r, 20)); return { post_name: `accounts/a/locations/l/localPosts/p${n}`, state: 'PROCESSING' } } })
  const runs = await Promise.allSettled([1, 2, 3, 4].map(async () => (await apply(p, { state, client })).run()))
  assert.equal(client.calls.create, 1)
  assert.equal(runs.filter((r) => r.status === 'fulfilled').length, 1)
  assert.ok(runs.filter((r) => r.status === 'rejected').every((r) => r.reason.blockers?.some((b) => b.code === 'DUPLICATE_EVENT')))
  const p2 = payloadFor({ draft_text: `${p.draft_text}\n追記` }); reviewed(state, p2)
  await assert.rejects((await apply(p2, { state, client })).run(), (e) => e.blockers.some((b) => b.code === 'DUPLICATE_EVENT'))
  assert.equal(client.calls.create, 1, '文章変更だけで新しい投稿権は発生しない')
})

test('イベント状態: 原子的CAS・不正遷移拒否', () => {
  const state = newState()
  assert.equal(reserveEvent(state, 'k1').ok, true)
  assert.equal(reserveEvent(state, 'k1').ok, false)
  assert.equal(updateEvent(state, 'k1', 'sending', 'denied').ok, false)
  assert.throws(() => updateEvent(state, 'k1', 'reserved', 'confirmed'), /遷移/)
  assert.equal(updateEvent(state, 'k1', 'reserved', 'sending').ok, true)
  assert.equal(updateEvent(state, 'k1', 'reserved', 'sending').ok, false)
  assert.equal(readEvent(state, 'k1').state, 'sending')
})

// ── 7. 途中停止・応答不明 ──
test('応答不明（タイムアウト）: 照合待ち・停止・自動再送なし', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient({ create: () => { throw new Error('ETIMEDOUT') } })
  const a = await apply(p, { state, client })
  await assert.rejects(a.run(), (e) => e.state === 'reconcile_required' && e.stopRequired)
  assert.equal(readEvent(state, p.source_event_key).state, 'reconcile_required')
  assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).stopped, true)
  assert.equal(listJobs({ dir: a.dir })[0].status, 'failed')
  const again = await apply(p, { state, client })
  await assert.rejects(again.run(), SendBlockedError)
  assert.equal(client.calls.create, 1, '再POSTなし')
})

test('明確な拒否(4xx)はdenied+停止、認証段階の失敗はAUTH_ERRORで停止', async () => {
  for (const [err, stop] of [[Object.assign(new Error('x'), { httpStatus: 400, definitive: true }), 'POST_REJECTED'], [Object.assign(new Error('x'), { notSent: true }), 'AUTH_ERROR']]) {
    const state = newState(); const p = payloadFor(); reviewed(state, p)
    const a = await apply(p, { state, client: fakeClient({ create: () => { throw err } }) })
    await assert.rejects(a.run(), (e) => e.state === 'denied' && e.stopCode === stop)
    assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).reason, `stop_file:${stop}`)
  }
})

test('送信直前・直後・応答保存前の停止（sending残り）は照合待ちへ、再送なし', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  reserveEvent(state, p.source_event_key); updateEvent(state, p.source_event_key, 'reserved', 'sending') // 送信記録後にプロセス停止を模擬
  assert.deepEqual(markInterruptedSends(state), [p.source_event_key])
  assert.equal(readEvent(state, p.source_event_key).state, 'reconcile_required')
  const client = fakeClient()
  await assert.rejects((await apply(p, { state, client })).run(), SendBlockedError)
  assert.equal(client.calls.create, 0)
})

test('作成応答にname欠落: 公開未確認として停止', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const a = await apply(p, { state, client: fakeClient({ create: () => ({ post_name: null, state: 'LIVE' }) }) })
  await assert.rejects(a.run(), (e) => e.state === 'unconfirmed')
  assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).stopped, true)
})

// ── 8. 読み戻し ──
test('読み戻し判定: 全状態と取得失敗・上限到達', async () => {
  assert.equal(classifyReadback({ name: 'n', state: 'LIVE' }).action, 'confirmed')
  assert.equal(classifyReadback({ name: 'n', state: 'RECURRING' }).needsExtraCheck, true)
  assert.equal(classifyReadback({ name: 'n', state: 'PROCESSING' }).action, 'retry')
  assert.equal(classifyReadback({ name: 'n', state: 'SCHEDULED' }).action, 'retry')
  assert.equal(classifyReadback({ name: 'n', state: 'REJECTED' }).action, 'rejected')
  for (const bad of [null, {}, { state: 'LIVE' }, { name: 'n' }, { name: 'n', state: 'WEIRD' }]) assert.equal(classifyReadback(bad).action, 'unconfirmed')
  const accept = async (get) => {
    const state = newState(); const p = payloadFor(); reviewed(state, p)
    const client = fakeClient({ get }); await (await apply(p, { state, client })).run(); return { state, client, key: p.source_event_key }
  }
  const r1 = await accept(() => ({ name: 'n', state: 'REJECTED' }))
  await runReadbackPass({ stateDir: r1.state, client: r1.client, now: Date.now() + 2 * 60_000 })
  assert.equal(readEvent(r1.state, r1.key).state, 'post_rejected'); assert.equal(isGmbStopped({ config: cfg(ON), stateDir: r1.state }).stopped, true)
  const r2 = await accept(() => { throw new Error('boom') })
  const o2 = await runReadbackPass({ stateDir: r2.state, client: r2.client, now: Date.now() + 2 * 60_000 })
  assert.equal(o2[0].result, 'fetch_failed_retry'); assert.equal(readEvent(r2.state, r2.key).state, 'accepted_readback_pending')
  const r3 = await accept(() => ({ name: 'n', state: 'PROCESSING' }))
  assert.equal((await runReadbackPass({ stateDir: r3.state, client: r3.client, now: Date.now() + 30_000 }))[0].result, 'not_due')
  assert.equal((await runReadbackPass({ stateDir: r3.state, client: r3.client, now: Date.now() + 25 * 3600_000 }))[0].result, 'unconfirmed_cutoff')
  assert.equal(readEvent(r3.state, r3.key).state, 'unconfirmed')
  assert.equal(r3.client.calls.create, 1, '読み戻し失敗で再投稿しない')
})

// ── 9. フラグ ──
test('フラグ: OFF・設定欠落・実行途中OFFで自動送信0件', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient()
  await assert.rejects((await apply(p, { state, client, flags: {} })).run(), (e) => e.blockers.some((b) => b.code === 'KIND_FLAG_OFF'))
  await assert.rejects((await apply(p, { state, client, flags: { gmb_post_auto_all: true, gmb_post_auto: true } })).run(), (e) => e.blockers.some((b) => b.code === 'KIND_FLAG_OFF'))
  const noCfg = verifySendConditions({ payload: p, config: null, safety: SAFETY, stateDir: state, auto: true })
  assert.ok(noCfg.blockers.some((b) => b.code === 'GMB_STOPPED'))
  assert.ok(verifySendConditions({ payload: p, config: cfg(ON), safety: null, stateDir: state, auto: true }).blockers.some((b) => b.code === 'SAFETY_CONFIG_MISSING'))
  // 実行途中: 1回目のconfig読込ではON、送信直前の再読込ではOFF
  let n = 0
  const a = await apply(p, { state, client, loader: () => { n += 1; return n <= 1 ? cfg(ON) : cfg({}) } })
  await assert.rejects(a.run(), (e) => e.blockers.some((b) => b.code === 'KIND_FLAG_OFF'))
  assert.equal(client.calls.create, 0)
  assert.equal(readEvent(state, p.source_event_key).state, 'denied')
})

test('executor: 緊急停止・実行途中OFF・重大異常で後続を止める。外部通知は注入stubのみ', async () => {
  const state = newState()
  const mkJob = (slug) => {
    const p = payloadFor({ slug }); reviewed(state, p)
    const m = makeJob(p, { status: 'review_pending' }); return { p, ...m }
  }
  // (a) 全フラグOFF
  const a1 = mkJob('2026-12-02-a')
  const notices = []
  const notify = async (m) => { notices.push(m) }
  const off = await runExecutor({ apply: true, config: cfg({}), dir: a1.dir, logPath: a1.logPath, stateDir: state, safety: SAFETY, client: fakeClient(), notify })
  assert.equal(off.executed.length, 0)
  // (b) 緊急停止flag
  const stop = await runExecutor({ apply: true, config: cfg({ ...ON, gmb_emergency_stop: true }), dir: a1.dir, logPath: a1.logPath, stateDir: state, safety: SAFETY, client: fakeClient(), notify })
  assert.match(stop.skipped, /緊急停止/)
  // (c) 1件目が応答不明 → 2件目は送信されない
  const dir = mkdtempSync(join(tmpdir(), 'gmb-q2-')); const logPath = join(dir, 'l.jsonl')
  const ps = ['2026-12-03-b', '2026-12-04-c'].map((slug) => { const p = payloadFor({ slug }); reviewed(state, p); const m = makeJob(p, { status: 'review_pending' }); saveJob(m.job, { dir, logPath }); return p })
  const client = fakeClient({ create: () => { throw new Error('ECONNRESET') } })
  const res = await runExecutor({ apply: true, config: cfg(ON), dir, logPath, stateDir: state, safety: SAFETY, client, notify })
  assert.equal(client.calls.create, 1)
  assert.ok(res.halted)
  assert.deepEqual(notices, [], '失敗時・停止時に外部通知しない')
  assert.equal(ps.length, 2)
})

test('executor: 送信前検証に落ちたjobは承認記録も送信もされずreview_pendingのまま', async () => {
  const state = newState(); const p = payloadFor({ slug: '2026-12-05-noev' }) // 証拠なし
  const m = makeJob(p, { status: 'review_pending' })
  const client = fakeClient()
  const res = await runExecutor({ apply: true, config: cfg(ON), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, client, notify: async () => { throw new Error('通知禁止') } })
  assert.equal(client.calls.create, 0)
  assert.ok(res.executed[0].blocked.includes('EVIDENCE_MISSING'))
  assert.equal(listJobs({ dir: m.dir })[0].status, 'review_pending')
})

// ── 10. 情報保護 ──
test('ログ・停止記録・イベント記録に本文/URL/認証情報が残らない', async () => {
  const state = newState(); const p = payloadFor({ draft_text: `【ブログ更新】秘密の本文ABC https://${HOST}/blog/2026-12-01-dummy` }); reviewed(state, p)
  const a = await apply(p, { state, client: fakeClient({ create: () => { throw new Error('ETIMEDOUT Bearer abcdefghijkl1234') } }) })
  await assert.rejects(a.run())
  const dump = [readFileSync(a.logPath, 'utf8'), readFileSync(join(state, 'GMB_STOP'), 'utf8'), JSON.stringify(listEvents(state)), JSON.stringify(listJobs({ dir: a.dir }))].join('\n')
  assert.ok(!dump.includes('秘密の本文ABC'))
  assert.ok(!dump.includes('abcdefghijkl1234'))
  assert.ok(!dump.includes(HOST))
})

test('state dir は repo 外のみ・未設定はfail closed', () => {
  assert.throws(() => assertStateDir(join(ROOT, 'tmp', 'state-inside')), /repo の外/)
  const files = readdirSync(ROOT)
  assert.ok(!files.includes('review-evidence.jsonl'))
})

test('テスト全体の通信禁止: fetchトラップが有効で、実クライアント(Keychain/OAuth)経路は一切使わない', async () => {
  assert.throws(() => globalThis.fetch('https://example.invalid/'), /NETWORK_FORBIDDEN_IN_TEST/)
  // applyJob は client 未指定だと defaultGmbClient（認証情報を読む実経路）になるため、本テストでは常に偽clientを注入している
})
