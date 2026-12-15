// GMB投稿安全対策の純粋ロジックテスト（通常テスト・通信なし・ダミーデータのみ）。
// 実クライアント・通知・認証情報に到達するフロー（applyJob / executor）は tests/gmb-safety.integration.mjs。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildGmbDraft } from '../scripts/generate-gmb-draft.mjs'
import { ROOT } from '../scripts/lib/media-queue.mjs'
import { validateGmbDraft } from '../scripts/lib/gmb-safety/draft-validate.mjs'
import { appendReviewEvidence, payloadHash, readEvidenceLog } from '../scripts/lib/gmb-safety/evidence.mjs'
import {
  buildEventKey, getPostName, listEvents, markInterruptedSends, putPostName, readEvent, redactExpiredPostNames, redactPostName,
  reserveEvent, updateEvent,
} from '../scripts/lib/gmb-safety/event-store.mjs'
import { verifySendConditions } from '../scripts/lib/gmb-safety/guard.mjs'
import { classifyReadback, runReadbackPass } from '../scripts/lib/gmb-safety/readback.mjs'
import { assertStateDir } from '../scripts/lib/gmb-safety/state-dir.mjs'
import { isGmbStopped } from '../scripts/lib/gmb-safety/stop.mjs'
import { validateGmbUrl } from '../scripts/lib/gmb-safety/url.mjs'
import {
  GEN, HOST, ON, PASS_CHECKS, REV, SAFETY, bindingOf, cfg, monthlyPayload, newState, payloadFor, reviewed, writePost,
} from './helpers/gmb-safety-fixtures.mjs'

const verify = (state, p, over = {}) => verifySendConditions({
  payload: p, config: cfg(ON), safety: SAFETY, stateDir: state, auto: true, approvedBy: 'auto:media-executor', binding: bindingOf(p), ...over,
})
const codes = (r) => r.blockers.map((b) => b.code)

// ── 投稿種別・対象外 ──
test('全条件を満たす blog_summary / monthly_notice は検証を通る', () => {
  const state = newState()
  for (const p of [payloadFor(), monthlyPayload()]) { reviewed(state, p); assert.equal(verify(state, p).ok, true, p.post_kind) }
})

test('対象外種別（campaign/update/oral_care_tip/emergency/schedule_change/不明）は自動送信前にブロック', () => {
  const state = newState()
  for (const kind of ['campaign', 'update', 'oral_care_tip', 'emergency_notice', 'schedule_change']) {
    const p = payloadFor({ post_kind: kind, source_event_key: `gmb|loc-dummy-1|${kind}|x` })
    assert.ok(codes(verify(state, p)).includes('KIND_NOT_AUTO_ELIGIBLE'), kind)
  }
  assert.ok(codes(verify(state, payloadFor({ post_kind: 'delete_post' }))).includes('KIND_UNKNOWN'))
})

test('キャンペーン・患者特定・クレーム・個別相談らしき本文は送信前ブロック', () => {
  const state = newState()
  for (const text of ['今月のキャンペーンのご案内', 'クレームへのお詫び', '患者様「Aさん」の症例', '個別相談の内容について']) {
    assert.ok(codes(verify(state, payloadFor({ draft_text: text, cta_url: null }))).includes('ESCALATION_CONTENT'), text)
  }
})

// ── URL ──
test('URL異常（example/localhost/http/IP/未承認/userinfo/port/空）は拒否、未設定は停止', () => {
  const bad = [
    'https://aisoukai-media.example/blog/x', 'https://example.com/blog/x', 'https://localhost/blog/x', `http://${HOST}/blog/x`,
    'https://127.0.0.1/blog/x', 'https://other.clinic-dummy.jp/blog/x', `https://u:p@${HOST}/blog/x`, `https://${HOST}:8443/blog/x`,
    'not a url', '', 'https://preview-abc.vercel.app/blog/x',
  ]
  for (const u of bad) assert.equal(validateGmbUrl(u, { approvedHosts: [HOST] }).ok, false, u)
  assert.equal(validateGmbUrl(`https://${HOST}/blog/x`, { approvedHosts: [] }).ok, false)
  assert.equal(validateGmbUrl('https://aisoukai-media.example/blog/x', { approvedHosts: ['aisoukai-media.example'] }).ok, false)
})

test('本文中のURL: 大文字スキーム・未承認ホスト・CTA不一致はすべてブロック', () => {
  const state = newState()
  for (const text of [`詳細 https://${HOST}/blog/other`, `詳細 HTTPS://evil.clinic-dummy.jp/x`, `詳細 Https://${HOST}/blog/2026-12-01-dummy`]) {
    const p = payloadFor({ draft_text: `${text}\n${payloadFor().cta_url}` })
    assert.ok(codes(verify(state, p)).includes('URL_INVALID'), text)
  }
  for (const u of ['https://aisoukai-media.example/blog/a', 'https://localhost/blog/a']) {
    assert.ok(codes(verify(state, payloadFor({ cta_url: u, draft_text: `本文 ${u}` }))).includes('URL_INVALID'))
  }
  const noUrl = payloadFor({ cta_url: null, draft_text: '本文のみ' })
  assert.ok(codes(verify(state, noUrl)).includes('URL_INVALID'))
})

// ── 下書き生成（公開確定・イベントキー） ──
test('下書き生成: 既存の正規公開判定を共用（未承認/draft/archived/rejected/未来日/承認後改変は生成しない）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'posts-'))
  writePost(dir, 'ok')
  writePost(dir, 'unrev', { reviewed: false })
  writePost(dir, 'draftst', { draft: true })
  writePost(dir, 'archived', { archived: true })
  writePost(dir, 'rejected', { rejection_reason: 'x' })
  writePost(dir, 'future', { date: '2027-12-01', publish_at: '2027-12-01' })
  const stale = writePost(dir, 'stale'); writeFileSync(join(dir, 'stale.md'), readFileSync(join(dir, 'stale.md'), 'utf8').replace('本文です。', '承認後に改変した本文です。'))
  assert.ok(stale)
  const gen = (post) => buildGmbDraft({ postType: 'blog_summary', postFile: post, locationRef: 'loc-dummy-1', safety: SAFETY, postsDir: dir, today: '2026-12-15' })
  for (const n of ['unrev', 'draftst', 'archived', 'rejected', 'future', 'stale']) assert.throws(() => gen(n), /公開確定していません/, n)
  const d = gen('ok')
  assert.equal(d.ctaUrl, `https://${HOST}/blog/ok`)
  assert.equal(d.sourceEventKey, 'gmb|loc-dummy-1|blog|ok|first-publish', '記事ごとに初回公開イベントは1つ（任意IDで複製できない）')
  assert.throws(() => buildGmbDraft({ postType: 'blog_summary', postFile: 'ok', locationRef: 'loc-dummy-1', safety: { approved_hosts: [], canonical_host: null }, postsDir: dir, today: '2026-12-15' }), /未設定/)
  const draftJson = { id: 'a', job_id: 'a', post_type: 'blog_summary', post_kind: 'blog_summary', draft_text: d.draftText, cta_url: d.ctaUrl, gate_policy: 'auto_when_enabled', created_at: 'x', location_ref: 'loc-dummy-1', language: 'ja', source_event_key: d.sourceEventKey, payload_hash: d.payloadHash, external_result: null }
  assert.deepEqual(validateGmbDraft(draftJson, { safety: SAFETY }), [])
  assert.ok(validateGmbDraft({ ...draftJson, draft_text: `${d.draftText}改` }, { safety: SAFETY }).some((e) => /payload_hash/.test(e)))
})

test('イベントキー: 任意の別キーでの送信権複製・種別/拠点すり替えは送信前ブロック（重大）', () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const forged = { ...p, source_event_key: 'gmb|loc-dummy-1|blog|2026-12-01-dummy|pub-2' }
  reviewed(state, forged)
  const r = verify(state, forged)
  assert.ok(r.blockers.some((b) => b.code === 'EVENT_KEY_MISMATCH' && b.critical))
  const m = monthlyPayload('2027-01'); reviewed(state, m)
  assert.ok(codes(verify(state, { ...m, source_event_key: 'gmb|loc-dummy-1|monthly_notice|2027-13' })).includes('EVENT_KEY_MISMATCH'))
  assert.throws(() => buildEventKey({ kind: 'monthly_notice', locationRef: 'x', month: '2027-13' }))
  assert.equal(buildEventKey({ kind: 'monthly_notice', locationRef: 'loc-dummy-1', month: '2027-01' }), 'gmb|loc-dummy-1|monthly_notice|2027-01')
})

// ── 承認内容の固定 ──
test('承認後に下書き（本文・CTA・拠点・イベント）が差し替わると、再レビュー証拠があっても停止', () => {
  const state = newState(); const a = payloadFor(); reviewed(state, a)
  const b = payloadFor({ draft_text: `${a.draft_text}\n(差し替え)` }); reviewed(state, b) // Bに対する別のレビュー証拠
  const r = verify(state, b, { binding: bindingOf(a) }) // jobに固定された承認内容は A
  assert.ok(r.blockers.some((x) => x.code === 'JOB_PAYLOAD_CHANGED_AFTER_APPROVAL' && x.critical))
  assert.ok(verify(state, a, { binding: null }).blockers.some((x) => x.code === 'JOB_BINDING_MISSING'))
  assert.ok(verify(state, a, { binding: { ...bindingOf(a), location_ref: 'loc-other' } }).blockers.some((x) => x.code === 'JOB_PAYLOAD_CHANGED_AFTER_APPROVAL'))
})

// ── レビュー証拠 ──
test('レビュー証拠: 信頼済み主体のみ記録可。自己承認・同系統・未設定主体・不合格は記録拒否', () => {
  const state = newState(); const p = payloadFor()
  assert.throws(() => reviewed(state, p, { reviewer: { identity: 'claude-gen', family: 'chatgpt' } }), /信頼済み|自己承認/)
  assert.throws(() => reviewed(state, p, { reviewer: { identity: 'other', family: 'claude' } }), /信頼済み|同一系統/)
  assert.throws(() => reviewed(state, p, { generator: { identity: 'rogue', family: 'x' } }), /信頼済み/)
  assert.throws(() => reviewed(state, p, { checks: { ...PASS_CHECKS, medical_ad: 'fail' } }), /pass ではありません/)
  assert.throws(() => appendReviewEvidence(state, { ...p, payload_hash: payloadHash(p), generator: GEN, reviewer: REV, checks: PASS_CHECKS, policy_version: 'v', result: 'PASS' }, { safety: { trusted_identities: [] } }), /信頼済み/)
  assert.equal(readEvidenceLog(state).records.length, 0)
})

test('レビュー証拠: なし/REVOKED/policy変更/ログ改ざん/拠点・種別不一致/信頼設定の取消しで停止', () => {
  const state = newState(); const p = payloadFor()
  assert.ok(codes(verify(state, p)).includes('EVIDENCE_MISSING'))
  reviewed(state, p)
  assert.equal(verify(state, p).ok, true)
  assert.ok(codes(verify(state, p, { safety: { ...SAFETY, policy_version: 'v2' } })).includes('EVIDENCE_ANOMALY'))
  assert.ok(codes(verify(state, p, { safety: { ...SAFETY, trusted_identities: [] } })).includes('EVIDENCE_ANOMALY'), '信頼設定から外れた主体の証拠は無効')
  for (const mod of [{ draft_text: `${p.draft_text}改変` }, { cta_url: `https://${HOST}/blog/changed` }]) {
    assert.ok(verify(state, { ...p, ...mod }, { binding: bindingOf({ ...p, ...mod }) }).blockers.some((b) => ['EVIDENCE_ANOMALY', 'URL_INVALID', 'EVENT_KEY_MISMATCH'].includes(b.code)), JSON.stringify(mod))
  }
  reviewed(state, p, { result: 'REVOKED' })
  assert.ok(codes(verify(state, p)).includes('EVIDENCE_NOT_PASS'))
  const f = join(state, 'review-evidence.jsonl')
  writeFileSync(f, readFileSync(f, 'utf8').replace('chatgpt-rev', 'tampered'))
  assert.ok(codes(verify(state, p)).includes('EVIDENCE_ANOMALY'))
})

test('承認者が生成者と同一なら自己承認として停止', () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  assert.ok(codes(verify(state, p, { auto: false, approvedBy: 'human:claude-gen' })).includes('SELF_APPROVAL'))
})

// ── 医療広告・文字数・拠点 ──
test('文字数: 1500字は通り1501字は停止。医療広告警告は未解消で停止', () => {
  const state = newState()
  const mk = (n, month) => ({ ...monthlyPayload(month), draft_text: 'あ'.repeat(n) })
  const p1500 = mk(1500, '2027-01'); reviewed(state, p1500); assert.equal(verify(state, p1500).ok, true)
  const p1501 = mk(1501, '2027-02'); reviewed(state, p1501); assert.ok(codes(verify(state, p1501)).includes('TEXT_TOO_LONG'))
  const med = { ...monthlyPayload('2027-03'), draft_text: '必ず治る治療です' }; reviewed(state, med)
  assert.ok(codes(verify(state, med)).includes('MEDICAL_AD_WARNING_UNRESOLVED'))
})

test('対象拠点: 許可リスト空・不一致は送信前ブロック（不一致は重大異常）', () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  assert.ok(codes(verify(state, p, { safety: { ...SAFETY, allowed_location_refs: [] } })).includes('LOCATION_ALLOWLIST_EMPTY'))
  const other = { ...p, location_ref: 'loc-other' }
  assert.ok(verify(state, other, { binding: bindingOf(other) }).blockers.some((b) => b.code === 'LOCATION_NOT_ALLOWED' && b.critical))
})

// ── フラグ ──
test('フラグ: 種別別OFF・包括フラグのみ・launchd_apply_jobs OFF・設定欠落・安全設定欠落で自動送信不可', () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  assert.ok(codes(verify(state, p, { config: cfg({}) })).includes('KIND_FLAG_OFF'))
  assert.ok(codes(verify(state, p, { config: cfg({ gmb_post_auto_all: true, gmb_post_auto: true }) })).includes('KIND_FLAG_OFF'))
  assert.ok(codes(verify(state, p, { config: cfg({ ...ON, launchd_apply_jobs: false }) })).includes('AUTO_APPLY_FLAG_OFF'))
  assert.ok(codes(verify(state, p, { config: null })).includes('GMB_STOPPED'))
  assert.ok(codes(verify(state, p, { safety: null })).includes('SAFETY_CONFIG_MISSING'))
  assert.ok(codes(verify(state, p, { config: cfg({ ...ON, gmb_emergency_stop: true }) })).includes('GMB_STOPPED'))
  assert.ok(codes(verify(state, p, { stateDir: null })).includes('GMB_STOPPED'))
})

// ── イベント状態・保存 ──
test('イベント状態: 原子的CAS・不正遷移拒否・応答保存前停止は照合待ち', () => {
  const state = newState()
  assert.equal(reserveEvent(state, 'k1').ok, true)
  assert.equal(reserveEvent(state, 'k1').ok, false)
  assert.equal(updateEvent(state, 'k1', 'sending', 'denied').ok, false)
  assert.throws(() => updateEvent(state, 'k1', 'reserved', 'confirmed'), /遷移/)
  assert.equal(updateEvent(state, 'k1', 'reserved', 'sending').ok, true)
  assert.equal(updateEvent(state, 'k1', 'reserved', 'sending').ok, false)
  assert.deepEqual(markInterruptedSends(state), ['k1'])
  assert.equal(readEvent(state, 'k1').state, 'reconcile_required')
  assert.equal(listEvents(state, 'reconcile_required').length, 1)
})

test('投稿リソース名: 履歴と別ファイル・期限つき・無効化で上書き。履歴に含まれない', () => {
  const state = newState(); const t0 = Date.now()
  reserveEvent(state, 'k2'); putPostName(state, 'k2', 'accounts/a/locations/l/localPosts/secret1', t0)
  assert.equal(getPostName(state, 'k2', t0 + 1000), 'accounts/a/locations/l/localPosts/secret1')
  assert.equal(getPostName(state, 'k2', t0 + 26 * 3600_000), null, '期限後は返さない')
  assert.ok(!JSON.stringify(listEvents(state)).includes('secret1'))
  assert.equal(redactExpiredPostNames(state, t0 + 26 * 3600_000), 1)
  reserveEvent(state, 'k3'); putPostName(state, 'k3', 'accounts/a/locations/l/localPosts/secret2'); redactPostName(state, 'k3')
  assert.equal(getPostName(state, 'k3'), null)
})

test('state dir: repo内・repo内を指すsymlink・権限不足は拒否', () => {
  assert.throws(() => assertStateDir(join(ROOT, 'tmp', 'state-inside')), /repo/)
  const outside = mkdtempSync(join(tmpdir(), 'gmb-ln-'))
  mkdirSync(join(ROOT, 'tmp', 'state-target'), { recursive: true })
  const link = join(outside, 'link'); symlinkSync(join(ROOT, 'tmp', 'state-target'), link)
  assert.throws(() => assertStateDir(link), /repo/)
  assert.ok(assertStateDir(join(outside, 'ok')).length > 0)
})

// ── 読み戻し ──
test('読み戻し判定: 全状態・名前不一致・RECURRING・取得不能', () => {
  assert.equal(classifyReadback({ name: 'n', state: 'LIVE' }, 'n').action, 'confirmed')
  assert.equal(classifyReadback({ name: 'other', state: 'LIVE' }, 'n').action, 'unconfirmed', '別投稿のLIVEで確認済みにしない')
  assert.equal(classifyReadback({ name: 'n', state: 'RECURRING' }, 'n').action, 'unconfirmed')
  assert.equal(classifyReadback({ name: 'n', state: 'PROCESSING' }, 'n').action, 'retry')
  assert.equal(classifyReadback({ name: 'n', state: 'SCHEDULED' }, 'n').action, 'retry')
  assert.equal(classifyReadback({ name: 'n', state: 'REJECTED' }, 'n').action, 'rejected')
  for (const bad of [null, {}, { state: 'LIVE' }, { name: 'n' }, { name: 'n', state: 'WEIRD' }]) assert.equal(classifyReadback(bad, 'n').action, 'unconfirmed')
})

async function pending(state, key, name = 'accounts/a/locations/l/localPosts/p1') {
  reserveEvent(state, key); updateEvent(state, key, 'reserved', 'sending')
  putPostName(state, key, name)
  updateEvent(state, key, 'sending', 'accepted_readback_pending', { accepted_at: new Date().toISOString(), readback_attempt: 0 })
}
const stubClient = (getPost) => ({ calls: 0, async getPost(a) { this.calls += 1; return getPost(a) } })
const LATER = () => Date.now() + 2 * 60_000

test('読み戻しパス: LIVE確認でjob反映用コールバック・名前無効化。REJECTED/取得失敗/打ち切り/認証異常を区別', async () => {
  const s1 = newState(); await pending(s1, 'kA'); const settled = []
  const c1 = stubClient((a) => ({ name: a.postName, state: 'LIVE' }))
  assert.equal((await runReadbackPass({ stateDir: s1, client: c1, now: LATER(), onSettled: (r, o) => settled.push([r.event_key, o]) }))[0].result, 'confirmed')
  assert.deepEqual(settled, [['kA', 'confirmed']]); assert.equal(getPostName(s1, 'kA'), null)

  const s2 = newState(); await pending(s2, 'kB')
  await runReadbackPass({ stateDir: s2, client: stubClient(() => ({ name: 'accounts/a/locations/l/localPosts/p1', state: 'REJECTED' })), now: LATER() })
  assert.equal(readEvent(s2, 'kB').state, 'post_rejected'); assert.ok(isGmbStopped({ config: cfg(ON), stateDir: s2 }).stopped)

  const s3 = newState(); await pending(s3, 'kC')
  assert.equal((await runReadbackPass({ stateDir: s3, client: stubClient(() => { throw new Error('boom') }), now: LATER() }))[0].result, 'fetch_failed_retry')
  assert.equal(readEvent(s3, 'kC').state, 'accepted_readback_pending')

  const s4 = newState(); await pending(s4, 'kD')
  const auth = Object.assign(new Error('401'), { httpStatus: 401 })
  assert.equal((await runReadbackPass({ stateDir: s4, client: stubClient(() => { throw auth }), now: LATER() }))[0].result, 'auth_error_stop')
  assert.equal(isGmbStopped({ config: cfg(ON), stateDir: s4 }).reason, 'stop_file:AUTH_ERROR')

  const s5 = newState(); await pending(s5, 'kE')
  const c5 = stubClient(() => ({ name: 'accounts/a/locations/l/localPosts/p1', state: 'PROCESSING' }))
  assert.equal((await runReadbackPass({ stateDir: s5, client: c5, now: Date.now() + 30_000 }))[0].result, 'not_due')
  assert.equal(c5.calls, 0)
  assert.equal((await runReadbackPass({ stateDir: s5, client: c5, now: Date.now() + 25 * 3600_000 }))[0].result, 'unconfirmed_cutoff')
  assert.equal(readEvent(s5, 'kE').state, 'unconfirmed')

  const s6 = newState(); await pending(s6, 'kF')
  await runReadbackPass({ stateDir: s6, client: stubClient(() => ({ name: 'accounts/a/locations/l/localPosts/OTHER', state: 'LIVE' })), now: LATER() })
  assert.equal(readEvent(s6, 'kF').state, 'unconfirmed', '別名のLIVE応答では公開確認済みにしない')
})

// ── 情報保護 ──
test('停止記録・イベント記録に本文/URL/投稿名が残らない（イベント側の確認）', async () => {
  const state = newState(); await pending(state, 'kG', 'accounts/a/locations/l/localPosts/SECRETNAME')
  await runReadbackPass({ stateDir: state, client: stubClient(() => ({ name: 'x', state: 'WEIRD' })), now: LATER() })
  const dump = JSON.stringify(listEvents(state)) + readFileSync(join(state, 'GMB_STOP'), 'utf8')
  assert.ok(!dump.includes('SECRETNAME'))
})
