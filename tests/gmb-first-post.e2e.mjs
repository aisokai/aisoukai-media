// 承認済み初回月頭お知らせの E2E / dry-run 経路（実送信なし）。偽クライアント・一時state dirのみ。
// 実行: npm run test:gmb-safety（sandbox-execで通信遮断）。実クライアント経路・認証情報には到達しない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyJob, settleJobFromReadback } from '../scripts/lib/media-apply.mjs'
import { listJobs } from '../scripts/lib/media-queue.mjs'
import { buildGmbDraft } from '../scripts/generate-gmb-draft.mjs'
import { loadApprovedPosts } from '../scripts/lib/gmb-safety/approved-posts.mjs'
import { loadSafetyConfig, verifySendConditions } from '../scripts/lib/gmb-safety/guard.mjs'
import { dotted } from '../scripts/lib/gmb-safety/evidence.mjs'
import { runReadbackPass } from '../scripts/lib/gmb-safety/readback.mjs'
import { payloadFromDraft, registerReview } from '../scripts/gmb-register-review.mjs'
import { registerPublication } from '../scripts/gmb-register-publication.mjs'
import { isGmbStopped } from '../scripts/lib/gmb-safety/stop.mjs'
import { findPublicationRecord } from '../scripts/lib/gmb-safety/publication.mjs'
import { GEN, ON, PASS_CHECKS, PUB_OK, REV, bindingOf, cfg, fakeClient, makeJob, newState, writePost } from './helpers/gmb-safety-fixtures.mjs'

globalThis.fetch = () => { throw new Error('NETWORK_FORBIDDEN_IN_TEST') }

const ID = 'monthly-notice-2026-12-first'
const LINK = 'https://aisoukai-media.vercel.app/blog/2026-12-01-monthly-notice'
const REAL = loadSafetyConfig()
// 実設定の非秘密部分（許可ホスト等）はそのまま使い、拠点・信頼主体・送信先指紋だけテスト用ダミーを足す
const SAFETY = { ...REAL, allowed_location_refs: ['loc-dummy-1'], destination_fingerprints: { 'loc-dummy-1': 'fp-dummy-1' }, trusted_identities: [{ ...GEN, role: 'generator' }, { ...REV, role: 'reviewer' }] }
const build = (over = {}) => buildGmbDraft({ postType: 'monthly_notice', month: '2026-12', locationRef: 'loc-dummy-1', approvedPostId: ID, safety: SAFETY, today: '2026-12-16', ...over })
const BIND = (p) => ({ ...bindingOf(p), approved_post_id: ID })
const draftOf = (b) => ({
  post_kind: 'monthly_notice', location_ref: 'loc-dummy-1', language: 'ja', source_event_key: b.sourceEventKey,
  payload_hash: b.payloadHash, draft_text: b.draftText, cta_url: b.ctaUrl,
})

test('実設定: 許可ホストは aisoukai-media.vercel.app のみ。拠点・信頼主体・送信先指紋は空でフェイルクローズ。全GMBフラグOFF', () => {
  assert.equal(REAL.canonical_host, 'aisoukai-media.vercel.app')
  assert.deepEqual(REAL.approved_hosts, ['aisoukai-media.vercel.app'])
  assert.deepEqual(REAL.allowed_location_refs, [])
  assert.deepEqual(REAL.trusted_identities, [])
  assert.deepEqual(REAL.destination_fingerprints, {})
  const gate = JSON.parse(JSON.stringify(cfg()))
  for (const f of ['gmb_post_auto', 'gmb_post_auto_all', 'gmb_post_auto_blog_summary', 'gmb_post_auto_monthly_notice', 'gmb_emergency_stop', 'gmb_readback_live', 'gmb_reply_auto', 'gmb_reply_auto_template', 'launchd_apply_jobs']) assert.equal(gate.flags[f], false, f)
  // 実設定のままでは、フラグを全部ONにしても承認済み文面は送信前ブロックされる（拠点・主体・指紋が空）
  const b = buildGmbDraft({ postType: 'monthly_notice', month: '2026-12', locationRef: 'loc-x', approvedPostId: ID, safety: REAL, today: '2026-12-16' })
  const res = verifySendConditions({ payload: payloadFromDraft(draftOf(b)), config: cfg(ON), safety: REAL, stateDir: newState(), auto: true, binding: BIND(payloadFromDraft(draftOf(b))) })
  assert.equal(res.ok, false)
  const codes = res.blockers.map((x) => x.code)
  for (const c of ['LOCATION_ALLOWLIST_EMPTY', 'DESTINATION_NOT_PINNED', 'EVIDENCE_MISSING']) assert.ok(codes.includes(c), c)
})

test('承認済み固定文面: 承認文面・リンクと完全一致。期限切れ・月違い・sha不一致・加工は生成しない', () => {
  const b = build()
  assert.equal(b.ctaUrl, LINK)
  assert.equal(b.draftText, loadApprovedPosts().posts[0].text)
  assert.ok(b.draftText.startsWith('12月の休診と年末年始のお知らせ\n\nいつも三谷ファミリー歯科クリニックを'))
  assert.ok(b.draftText.includes('12月28日（月）は午前のみ診療し、同日午後から休診いたします。'))
  assert.equal(b.warnings.length, 0)
  assert.ok(b.draftText.length <= 1500)
  assert.doesNotThrow(() => build({ today: '2026-12-21' }))
  assert.throws(() => build({ today: '2026-12-22' }), /期限切れ/)
  assert.throws(() => build({ month: '2027-01' }), /対象月/)
  assert.throws(() => build({ postType: 'blog_summary', postFile: 'x' }), /monthly_notice のみ|公開確定|記事が見つかりません/)
  const tampered = JSON.parse(JSON.stringify(loadApprovedPosts())); tampered.posts[0].text += '追記'
  assert.throws(() => build({ approvedPosts: tampered }), /sha256不一致/)
  // 画像は付けない: payload に画像項目は存在しない
  assert.ok(!('image' in payloadFromDraft(draftOf(b))))
})

test('E2E: 承認済み初回お知らせを レビュー証拠登録→送信前検証→(偽)作成→読み戻しで公開確認 まで通す。送信は1回だけ', async () => {
  const b = build(); const draft = draftOf(b); const payload = payloadFromDraft(draft)
  const state = newState()
  // 証拠なし → 送信前ブロック
  const before = verifySendConditions({ payload, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true, binding: BIND(payload) })
  assert.ok(before.blockers.some((x) => x.code === 'EVIDENCE_MISSING'))
  // 自己承認・未設定主体・ハッシュ不一致・未合格チェックは登録拒否
  const args = { draft, generator: GEN, reviewer: REV, result: 'PASS', passChecks: Object.keys(PASS_CHECKS), stateDir: state, safety: SAFETY }
  assert.throws(() => registerReview({ ...args, reviewer: { identity: GEN.identity, family: 'chatgpt' } }), /自己承認|信頼済み/)
  assert.throws(() => registerReview({ ...args, reviewer: { identity: 'other', family: GEN.family } }), /同一系統|信頼済み/)
  assert.throws(() => registerReview({ ...args, draft: { ...draft, draft_text: `${draft.draft_text}!` } }), /ハッシュ/)
  assert.throws(() => registerReview({ ...args, passChecks: ['medical_ad'] }), /pass ではありません/)
  assert.throws(() => registerReview({ ...args, safety: { ...SAFETY, trusted_identities: [] } }), /信頼済み/)
  registerReview(args)
  const after = verifySendConditions({ payload, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true, binding: BIND(payload), approvedBy: 'auto:media-executor' })
  assert.deepEqual(after.blockers, [])
  // 送信（偽クライアント）→ 読み戻し
  const client = fakeClient(); const config = cfg(ON)
  const m = makeJob(payload, { type: 'gmb_monthly_notice', extra: { approved_post_id: ID } })
  const run = () => applyJob({ id: m.job.id, apply: true, client, dir: m.dir, logPath: m.logPath, config, stateDir: state, safety: SAFETY, safetyLoader: () => SAFETY, publicationCheck: PUB_OK, configLoader: () => config })
  const res = await run()
  assert.equal(res.job.status, 'scheduled'); assert.equal(client.calls.create, 1)
  const out = await runReadbackPass({ stateDir: state, client, now: Date.now() + 2 * 60_000, onSettled: (rec, o) => settleJobFromReadback({ eventRecord: rec, outcome: o, dir: m.dir, logPath: m.logPath }) })
  assert.equal(out[0].result, 'confirmed')
  assert.equal(listJobs({ dir: m.dir })[0].status, 'executed')
  // 重複防止: 同じ元イベントは再実行しても送信されない
  await assert.rejects(run())
  assert.equal(client.calls.create, 1)
})

test('E2E: 応答不明なら自動再投稿せず、以後の送信も止まる。レビュー後に本文を変えれば送信0件', async () => {
  const b = build(); const payload = payloadFromDraft(draftOf(b)); const state = newState()
  registerReview({ draft: draftOf(b), generator: GEN, reviewer: REV, result: 'PASS', passChecks: Object.keys(PASS_CHECKS), stateDir: state, safety: SAFETY })
  const client = fakeClient({ create: () => { throw new Error('timeout') } }); const config = cfg(ON)
  const m = makeJob(payload, { type: 'gmb_monthly_notice', extra: { approved_post_id: ID } })
  const run = () => applyJob({ id: m.job.id, apply: true, client, dir: m.dir, logPath: m.logPath, config, stateDir: state, safety: SAFETY, safetyLoader: () => SAFETY, publicationCheck: PUB_OK, configLoader: () => config })
  await run().catch(() => {})
  assert.equal(client.calls.create, 1)
  await run().catch(() => {})
  assert.equal(client.calls.create, 1, '応答不明のあとに再POSTしない')
  // 承認後に本文を差し替え（別内容）: 証拠のハッシュと一致せず送信されない
  const state2 = newState()
  registerReview({ draft: draftOf(b), generator: GEN, reviewer: REV, result: 'PASS', passChecks: Object.keys(PASS_CHECKS), stateDir: state2, safety: SAFETY })
  const changed = { ...payload, draft_text: `${payload.draft_text}\n追記` }
  const r = verifySendConditions({ payload: changed, config: cfg(ON), safety: SAFETY, stateDir: state2, auto: true, binding: BIND(payload) })
  assert.equal(r.ok, false)
})

test('公開確定記録の登録: 公開確定の記事だけ登録でき、記録は内容版・ホストに結び付く。未公開・不正slug・ホスト未設定は拒否。無効化できる', () => {
  const postsDir = mkdtempSync(join(tmpdir(), 'gmb-posts-')); const state = newState()
  writePost(postsDir, '2026-12-02-ok-article')
  writePost(postsDir, '2026-12-03-draft', { draft: true })
  const base = { stateDir: state, safety: SAFETY, postsDir, today: '2026-12-16', confirmedBy: 'teacher' }
  assert.throws(() => registerPublication({ ...base, slug: '2026-12-03-draft' }), /公開確定していません/)
  assert.throws(() => registerPublication({ ...base, slug: '../etc/passwd' }), /slug/)
  assert.throws(() => registerPublication({ ...base, slug: '2026-12-02-ok-article', safety: { ...SAFETY, canonical_host: null } }), /canonical_host/)
  assert.throws(() => registerPublication({ ...base, slug: '2026-12-02-ok-article', confirmedBy: '' }), /確認者/)
  registerPublication({ ...base, slug: '2026-12-02-ok-article' })
  const rec = findPublicationRecord(state, '2026-12-02-ok-article')
  assert.equal(rec.host, 'aisoukai-media.vercel.app'); assert.equal(rec.slug, '2026-12-02-ok-article'); assert.ok(rec.content_version)
  registerPublication({ ...base, slug: '2026-12-02-ok-article', revoke: true })
  assert.equal(findPublicationRecord(state, '2026-12-02-ok-article'), null)
  void mkdirSync; void writeFileSync; void dotted
})

test('P2-25: 承認の期限・ID・文面・リンクは送信直前にも照合する（生成後に期限切れ・別文面・ID無しは送信0件）', () => {
  const b = build(); const payload = payloadFromDraft(draftOf(b)); const state = newState()
  registerReview({ draft: draftOf(b), generator: GEN, reviewer: REV, result: 'PASS', passChecks: Object.keys(PASS_CHECKS), stateDir: state, safety: SAFETY })
  const v = (over = {}) => verifySendConditions({ payload, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true, binding: BIND(payload), today: '2026-12-16', ...over })
  assert.deepEqual(v().blockers, [])
  assert.deepEqual(v({ today: '2026-12-21' }).blockers, [])
  const late = v({ today: '2026-12-22' }); assert.ok(late.blockers.some((x) => x.code === 'APPROVED_POST_INVALID' && x.critical), '期限切れは重大停止')
  assert.ok(v({ binding: bindingOf(payload) }).blockers.some((x) => x.code === 'APPROVED_POST_REQUIRED'), '承認IDなし')
  assert.ok(v({ binding: { ...BIND(payload), approved_post_id: 'unknown-id' } }).blockers.some((x) => x.code === 'APPROVED_POST_INVALID'))
  // 通常入力による別文面（レビュー証拠・拘束も別に用意しても）は承認済み固定文面でないため送信できない
  const other = { ...payload, draft_text: `${payload.draft_text}\n追記` }
  registerReview({ draft: { ...draftOf(b), draft_text: other.draft_text, payload_hash: undefined }, generator: GEN, reviewer: REV, result: 'PASS', passChecks: Object.keys(PASS_CHECKS), stateDir: state, safety: SAFETY })
  const rb = verifySendConditions({ payload: other, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true, binding: BIND(other), today: '2026-12-16' })
  assert.ok(rb.blockers.some((x) => x.code === 'APPROVED_POST_TEXT_MISMATCH' && x.critical))
  // リンク違い
  const link = { ...payload, cta_url: 'https://aisoukai-media.vercel.app/blog/2026-12-02-other' }
  assert.ok(verifySendConditions({ payload: link, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true, binding: BIND(link), today: '2026-12-16' }).blockers.some((x) => x.code === 'APPROVED_POST_LINK_MISMATCH'))
})

test('P2-27: 読み戻しで本文またはリンクが違えば公開確認済みにしない（jobはexecutedにならず、GMBは停止）', async () => {
  for (const mutate of [(r) => ({ ...r, summary: '別の本文' }), (r) => ({ ...r, cta_url: 'https://aisoukai-media.vercel.app/blog/x' }), (r) => ({ name: r.name, state: r.state })]) {
    const b = build(); const payload = payloadFromDraft(draftOf(b)); const state = newState()
    registerReview({ draft: draftOf(b), generator: GEN, reviewer: REV, result: 'PASS', passChecks: Object.keys(PASS_CHECKS), stateDir: state, safety: SAFETY })
    const config = cfg(ON); const m = makeJob(payload, { type: 'gmb_monthly_notice', extra: { approved_post_id: ID } })
    let sent = null
    const client = fakeClient({ get: (a) => mutate({ name: a.postName, state: 'LIVE', summary: sent.draftText, cta_url: sent.ctaUrl }) })
    const orig = client.createPost.bind(client); client.createPost = (a) => { sent = { draftText: a.draftText, ctaUrl: a.ctaUrl }; return orig(a) }
    await applyJob({ id: m.job.id, apply: true, client, dir: m.dir, logPath: m.logPath, config, stateDir: state, safety: SAFETY, safetyLoader: () => SAFETY, publicationCheck: PUB_OK, configLoader: () => config })
    const out = await runReadbackPass({ stateDir: state, client, now: Date.now() + 2 * 60_000, onSettled: (rec, o) => settleJobFromReadback({ eventRecord: rec, outcome: o, dir: m.dir, logPath: m.logPath }) })
    assert.equal(out[0].result, 'unconfirmed')
    assert.notEqual(listJobs({ dir: m.dir })[0].status, 'executed')
    assert.equal(isGmbStopped({ config, stateDir: state }).stopped, true)
    assert.equal(client.calls.create, 1)
  }
})
