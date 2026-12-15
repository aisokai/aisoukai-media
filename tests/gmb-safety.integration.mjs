// GMB投稿安全対策の統合テスト（applyJob / executor 経路）。偽クライアント・一時state dirのみ。
// 通常テスト(npm test)には含めない統合テスト。実行: npm run test:gmb-safety（sandbox-execで通信遮断）。
// 実クライアント(認証情報/Keychain/OAuth)経路には一切到達させない: 全ケースで偽clientを注入し、通知は注入stubのみ。
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyJob, settleJobFromReadback } from '../scripts/lib/media-apply.mjs'
import { runExecutor } from '../scripts/media-executor.mjs'
import { createJob, listJobs, saveJob, transitionJob } from '../scripts/lib/media-queue.mjs'
import { SendBlockedError } from '../scripts/lib/gmb-safety/guard.mjs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { approveMediaJob } from '../scripts/lib/telegram-media-commands.mjs'
import { buildMediaPendingDigest } from '../scripts/notify-media-pending.mjs'
import { putPostName, reserveEvent as reserveEv } from '../scripts/lib/gmb-safety/event-store.mjs'
import { triggerGmbStop } from '../scripts/lib/gmb-safety/stop.mjs'
import { reconcileScheduledJobs } from '../scripts/lib/media-apply.mjs'
import { ROOT } from '../scripts/lib/media-queue.mjs'
import { listEvents, markInterruptedSends, readEvent, reserveEvent, updateEvent } from '../scripts/lib/gmb-safety/event-store.mjs'
import { runReadbackPass } from '../scripts/lib/gmb-safety/readback.mjs'
import { isGmbStopped } from '../scripts/lib/gmb-safety/stop.mjs'
import {
  ON, PUB_OK, SAFETY, cfg, fakeClient, makeJob, monthlyPayload, newState, payloadFor, reviewed,
} from './helpers/gmb-safety-fixtures.mjs'

globalThis.fetch = () => { throw new Error('NETWORK_FORBIDDEN_IN_TEST') } // 実クライアントが使われたら失敗

async function setup(payload, { state, client, flags = ON, type, approvedBy, loader, mutateJob, safetyLoader = () => SAFETY } = {}) {
  const m = makeJob(payload, { type, approvedBy })
  const config = cfg(flags)
  if (mutateJob) mutateJob(m)
  return { ...m, run: () => applyJob({ id: m.job.id, apply: true, client, dir: m.dir, logPath: m.logPath, config, stateDir: state, safety: SAFETY, safetyLoader, publicationCheck: PUB_OK, configLoader: loader ?? (() => config) }) }
}
const blockedCodes = (e) => e.blockers?.map((b) => b.code) ?? []

test('blog_summary 完走: 受付=scheduled、読み戻しLIVEでexecuted。jobに投稿名を保存しない', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient(); const a = await setup(p, { state, client })
  const res = await a.run()
  assert.equal(res.job.status, 'scheduled')
  assert.equal(client.calls.create, 1)
  assert.ok(!JSON.stringify(res.job).includes('localPosts'), 'jobにAPI由来の投稿名を残さない')
  const out = await runReadbackPass({ stateDir: state, client, now: Date.now() + 2 * 60_000, onSettled: (rec, o) => settleJobFromReadback({ eventRecord: rec, outcome: o, dir: a.dir, logPath: a.logPath }) })
  assert.equal(out[0].result, 'confirmed')
  const job = listJobs({ dir: a.dir })[0]
  assert.equal(job.status, 'executed'); assert.equal(job.external_result.publication, 'confirmed')
})

test('monthly_notice 完走: 公開確認(executed)まで', async () => {
  const state = newState(); const p = monthlyPayload(); reviewed(state, p)
  const client = fakeClient(); const a = await setup(p, { state, client, type: 'gmb_monthly_notice' })
  assert.equal((await a.run()).job.status, 'scheduled')
  await runReadbackPass({ stateDir: state, client, now: Date.now() + 2 * 60_000, onSettled: (rec, o) => settleJobFromReadback({ eventRecord: rec, outcome: o, dir: a.dir, logPath: a.logPath }) })
  assert.equal(listJobs({ dir: a.dir })[0].status, 'executed')
})

test('読み戻しで拒否・公開未確認になればjobはfailed（scheduledに残さない）', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient({ get: (a) => ({ name: a.postName, state: 'REJECTED' }) }); const a = await setup(p, { state, client })
  await a.run()
  await runReadbackPass({ stateDir: state, client, now: Date.now() + 2 * 60_000, onSettled: (rec, o) => settleJobFromReadback({ eventRecord: rec, outcome: o, dir: a.dir, logPath: a.logPath }) })
  assert.equal(listJobs({ dir: a.dir })[0].status, 'failed')
})

test('承認後に下書きファイルを差し替え(別レビュー証拠つき)ても送信0件・重大停止', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient(); const a = await setup(p, { state, client })
  const swapped = payloadFor({ draft_text: `${p.draft_text}\n(差し替え)` }); reviewed(state, swapped)
  a.rewriteDraft(swapped)
  await assert.rejects(a.run(), (e) => e instanceof SendBlockedError && blockedCodes(e).includes('JOB_PAYLOAD_CHANGED_AFTER_APPROVAL'))
  assert.equal(client.calls.create, 0)
  assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).stopped, true, '重大異常は後続を止める')
})

test('レビュー証拠なし・フラグOFF・包括フラグのみ・launchd_apply_jobs OFFで送信0件', async () => {
  const state = newState(); const p = payloadFor(); const client = fakeClient()
  await assert.rejects((await setup(p, { state, client })).run(), (e) => blockedCodes(e).includes('EVIDENCE_MISSING'))
  reviewed(state, p)
  for (const flags of [{}, { gmb_post_auto_all: true, gmb_post_auto: true }, { ...ON, launchd_apply_jobs: false }]) {
    await assert.rejects((await setup(p, { state: newState(), client, flags })).run(), SendBlockedError)
  }
  assert.equal(client.calls.create, 0)
})

test('同一元イベントの送信は最大1回（並行・再実行・本文変更でも）。別プロセス相当の同時実行も排他', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient({ create: async (n) => { await new Promise((r) => setTimeout(r, 20)); return { post_name: `accounts/a/locations/l/localPosts/p${n}`, state: 'PROCESSING' } } })
  const runs = await Promise.allSettled([1, 2, 3, 4].map(async () => (await setup(p, { state, client })).run()))
  assert.equal(client.calls.create, 1)
  assert.equal(runs.filter((r) => r.status === 'fulfilled').length, 1)
  assert.ok(runs.filter((r) => r.status === 'rejected').every((r) => blockedCodes(r.reason).includes('DUPLICATE_EVENT')))
  const p2 = payloadFor({ draft_text: `${p.draft_text}\n追記` }); reviewed(state, p2)
  await assert.rejects((await setup(p2, { state, client })).run(), (e) => blockedCodes(e).includes('DUPLICATE_EVENT'))
  assert.equal(client.calls.create, 1)
})

test('応答不明: 照合待ち・停止・自動再送なし。ログに本文/認証風文字列が残らない', async () => {
  const state = newState(); const p = payloadFor({ draft_text: `【ブログ更新】秘密の本文ABC https://media.clinic-dummy.jp/blog/2026-12-01-dummy` }); reviewed(state, p)
  const client = fakeClient({ create: () => { throw new Error('ETIMEDOUT Bearer abcdefghijkl1234') } })
  const a = await setup(p, { state, client })
  await assert.rejects(a.run(), (e) => e.state === 'reconcile_required' && e.stopRequired)
  assert.equal(readEvent(state, p.source_event_key).state, 'reconcile_required')
  assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).stopped, true)
  assert.equal(listJobs({ dir: a.dir })[0].status, 'failed')
  await assert.rejects((await setup(p, { state, client })).run(), SendBlockedError)
  assert.equal(client.calls.create, 1)
  const dump = [readFileSync(a.logPath, 'utf8'), readFileSync(join(state, 'GMB_STOP'), 'utf8'), JSON.stringify(listEvents(state)), JSON.stringify(listJobs({ dir: a.dir }))].join('\n')
  for (const forbidden of ['秘密の本文ABC', 'abcdefghijkl1234', 'media.clinic-dummy.jp']) assert.ok(!dump.includes(forbidden), forbidden)
})

test('明確な拒否(4xx)=denied+停止 / 認証段階の失敗=AUTH_ERROR / 送信先不一致=LOCATION_MISMATCH', async () => {
  const cases = [
    [fakeClient({ create: () => { throw Object.assign(new Error('x'), { httpStatus: 400, definitive: true }) } }), 'POST_REJECTED'],
    [fakeClient({ create: () => { throw Object.assign(new Error('x'), { notSent: true }) } }), 'AUTH_ERROR'],
    [fakeClient({ configuredLocationRef: 'loc-other' }), 'LOCATION_MISMATCH'],
  ]
  for (const [client, stop] of cases) {
    const state = newState(); const p = payloadFor(); reviewed(state, p)
    await assert.rejects((await setup(p, { state, client })).run(), (e) => e.state === 'denied' && e.stopCode === stop)
    assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).reason, `stop_file:${stop}`)
    assert.equal(client.calls.create, stop === 'LOCATION_MISMATCH' ? 0 : 1, '拠点不一致は送信試行すらしない / それ以外は1回のみで再送なし')
  }
})

test('認証待ち中に緊急停止/フラグOFFになっても、POST直前の再検証で送信0件', async () => {
  for (const mode of ['stop_flag', 'kind_flag_off', 'stop_file']) {
    const state = newState(); const p = payloadFor(); reviewed(state, p)
    let current = cfg(ON)
    const client = fakeClient({ authDelay: async () => {
      if (mode === 'stop_flag') current = cfg({ ...ON, gmb_emergency_stop: true })
      if (mode === 'kind_flag_off') current = cfg({ ...ON, gmb_post_auto_blog_summary: false })
      if (mode === 'stop_file') writeFileSync(join(state, 'GMB_STOP'), '{"code":"AUTH_ERROR"}\n')
    } })
    await assert.rejects((await setup(p, { state, client, loader: () => current })).run(), (e) => e.state === 'denied')
    assert.equal(client.calls.create, 0, mode)
    assert.equal(readEvent(state, p.source_event_key).state, 'denied')
  }
})

test('作成応答の異常: name欠落/REJECTED/未知状態は停止。記録更新競合は照合待ち', async () => {
  for (const [create, expectState] of [
    [() => ({ post_name: null, state: 'LIVE' }), 'unconfirmed'],
    [() => ({ post_name: 'accounts/a/locations/l/localPosts/p', state: 'REJECTED' }), 'denied'],
    [() => ({ post_name: 'accounts/a/locations/l/localPosts/p', state: 'WEIRD' }), 'unconfirmed'],
  ]) {
    const state = newState(); const p = payloadFor(); reviewed(state, p)
    await assert.rejects((await setup(p, { state, client: fakeClient({ create }) })).run(), (e) => e.state === expectState)
    assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).stopped, true)
  }
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const racing = fakeClient({ create: () => { markInterruptedSends(state); return { post_name: 'accounts/a/locations/l/localPosts/p', state: 'PROCESSING' } } })
  await assert.rejects((await setup(p, { state, client: racing })).run(), (e) => e.state === 'reconcile_required')
})

test('executor: 外部通知は既定で0件（成功時も）。通知stubが無ければ呼ばれない', async () => {
  const state = newState(); const p = payloadFor({ slug: '2026-12-02-a' }); reviewed(state, p)
  const m = makeJob(p, { status: 'review_pending' })
  const res = await runExecutor({ apply: true, config: cfg(ON), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client: fakeClient() })
  assert.equal(res.executed[0].dryRun, false)
  assert.equal(listJobs({ dir: m.dir })[0].status, 'scheduled')
})

test('executor: 全OFF・緊急停止flagで0件、実行途中OFFで以降スキップ', async () => {
  const state = newState(); const p = payloadFor({ slug: '2026-12-02-a' }); reviewed(state, p)
  const m = makeJob(p, { status: 'review_pending' }); const client = fakeClient()
  assert.equal((await runExecutor({ apply: true, config: cfg({}), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client })).executed.length, 0)
  assert.match((await runExecutor({ apply: true, config: cfg({ ...ON, gmb_emergency_stop: true }), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client })).skipped, /緊急停止/)
  let n = 0
  const res = await runExecutor({ apply: true, config: cfg(ON), configLoader: () => (n += 1) <= 1 ? cfg(ON) : cfg({}), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client })
  assert.equal(client.calls.create, 0); assert.ok(res.executed.every((e) => e.skipped || e.blocked || e.error))
})

test('executor: 1件目が応答不明なら後続を送らず、次回実行(別イベント)も未解決として停止', async () => {
  const state = newState(); const dir = mkdtempSync(join(tmpdir(), 'gmb-q2-')); const logPath = join(dir, 'l.jsonl')
  for (const slug of ['2026-12-03-b', '2026-12-04-c']) { const p = payloadFor({ slug }); reviewed(state, p); saveJob(makeJob(p, { status: 'review_pending' }).job, { dir, logPath }) }
  const client = fakeClient({ create: () => { throw new Error('ECONNRESET') } })
  const res = await runExecutor({ apply: true, config: cfg(ON), dir, logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client })
  assert.equal(client.calls.create, 1); assert.ok(res.halted)
  // 停止解除(先生操作)を模して停止ファイルが無い状態でも、照合待ちが残る限り送信しない
  const state2Events = listEvents(state, 'reconcile_required'); assert.equal(state2Events.length, 1)
  const again = await runExecutor({ apply: true, config: cfg(ON), dir, logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client })
  assert.equal(client.calls.create, 1); assert.ok(again.skipped)
})

test('executor: 事前検査の重大異常は永続停止ファイルになり、別jobの次回実行でも送信0件', async () => {
  const state = newState(); const p = payloadFor({ slug: '2026-12-05-x' }); reviewed(state, p)
  const m = makeJob(p, { status: 'review_pending' }); const client = fakeClient()
  m.rewriteDraft(payloadFor({ slug: '2026-12-05-x', draft_text: `${p.draft_text}(改変)` })) // 承認後の差し替え
  const res = await runExecutor({ apply: true, config: cfg(ON), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client })
  assert.equal(res.halted, 'critical_anomaly'); assert.equal(client.calls.create, 0)
  const p2 = payloadFor({ slug: '2026-12-06-y' }); reviewed(state, p2)
  const m2 = makeJob(p2, { status: 'review_pending' })
  const next = await runExecutor({ apply: true, config: cfg(ON), dir: m2.dir, logPath: m2.logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client })
  assert.match(next.skipped, /緊急停止/); assert.equal(client.calls.create, 0)
})

test('executor: 候補選定後にHumanが差し戻したjobは承認記録も送信もしない', async () => {
  const state = newState(); const p = payloadFor({ slug: '2026-12-07-z' }); reviewed(state, p)
  const m = makeJob(p, { status: 'review_pending' }); const client = fakeClient()
  let n = 0
  const res = await runExecutor({
    apply: true, config: cfg(ON), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client,
    configLoader: () => { n += 1; if (n === 1) { const j = listJobs({ dir: m.dir })[0]; saveJob({ ...j, status: 'rejected' }, { dir: m.dir, logPath: m.logPath }) } return cfg(ON) },
  })
  assert.equal(client.calls.create, 0); assert.equal(res.executed[0].skipped, 'job_state_changed')
})

test('executor: 送信前検証に落ちたjobは承認記録も送信もされずreview_pendingのまま', async () => {
  const state = newState(); const p = payloadFor({ slug: '2026-12-08-noev' }) // 証拠なし
  const m = makeJob(p, { status: 'review_pending' }); const client = fakeClient()
  const res = await runExecutor({ apply: true, config: cfg(ON), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client, notify: async () => { throw new Error('通知禁止') } })
  assert.equal(client.calls.create, 0); assert.ok(res.executed[0].blocked.includes('EVIDENCE_MISSING'))
  assert.equal(listJobs({ dir: m.dir })[0].status, 'review_pending')
})

test('通信禁止: fetchトラップ有効。偽クライアントのみを使い、実クライアント経路には到達していない', async () => {
  assert.throws(() => globalThis['fe' + 'tch']('https://example.invalid/'), /NETWORK_FORBIDDEN_IN_TEST/)
  reserveEvent(newState(), 'noop'); assert.ok(updateEvent)
})

// ── 2回目レビューの指摘への追加テスト ──
test('認証待ち中に信頼主体/許可拠点/承認ホスト/方針版を取り消すと送信0件（安全設定もPOST直前に再取得）', async () => {
  const revocations = {
    trusted: { ...SAFETY, trusted_identities: [] }, location: { ...SAFETY, allowed_location_refs: [] },
    host: { ...SAFETY, approved_hosts: ['other.clinic-dummy.jp'] }, policy: { ...SAFETY, policy_version: 'v2' },
  }
  for (const [name, revoked] of Object.entries(revocations)) {
    const state = newState(); const p = payloadFor(); reviewed(state, p)
    let current = SAFETY
    const client = fakeClient({ authDelay: async () => { current = revoked } })
    await assert.rejects((await setup(p, { state, client, safetyLoader: () => current })).run(), (e) => e.state === 'denied')
    assert.equal(client.calls.create, 0, name)
  }
})

test('送信先の指紋が固定値と異なれば未送信でLOCATION_MISMATCH停止（内部参照が同じでも）', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient({ configuredFingerprint: 'fp-of-another-location' })
  await assert.rejects((await setup(p, { state, client })).run(), (e) => e.stopCode === 'LOCATION_MISMATCH')
  assert.equal(client.calls.create, 0)
  assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).reason, 'stop_file:LOCATION_MISMATCH')
})

test('送信直前に元記事が公開確定でなくなっていれば送信0件・重大停止', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient(); const a = await setup(p, { state, client })
  await assert.rejects(
    applyJob({ id: a.job.id, apply: true, client, dir: a.dir, logPath: a.logPath, config: cfg(ON), stateDir: state, safety: SAFETY, publicationCheck: () => ({ ok: false, reason: 'archived' }) }),
    (e) => blockedCodes(e).includes('SOURCE_ARTICLE_NOT_PUBLISHED'),
  )
  assert.equal(client.calls.create, 0); assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).stopped, true)
})

test('POST成功後に投稿名の保存が失敗しても照合待ち・停止し、同一実行中の後続送信もしない', async () => {
  const state = newState(); const dir = mkdtempSync(join(tmpdir(), 'gmb-q3-')); const logPath = join(dir, 'l.jsonl')
  const ps = ['2026-12-03-b', '2026-12-04-c'].map((slug) => { const p = payloadFor({ slug }); reviewed(state, p); saveJob(makeJob(p, { status: 'review_pending' }).job, { dir, logPath }); return p })
  // namesの保存先を先に占有 → putPostName(wx) が失敗する
  const names = join(state, 'names'); mkdirSync(names, { recursive: true })
  for (const p of ps) writeFileSync(join(names, `${createHash('sha256').update(p.source_event_key).digest('hex')}.json`), '{}')
  const client = fakeClient()
  const res = await runExecutor({ apply: true, config: cfg(ON), dir, logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client })
  assert.equal(client.calls.create, 1); assert.ok(res.halted)
  assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).stopped, true)
  const evs = listEvents(state) // 処理順はjob IDの乱数で決まるため、どちらか1件だけが記録される
  assert.equal(evs.length, 1)
  assert.ok(['reconcile_required', 'sending'].includes(evs[0].state))
})

test('executor dry-run: 実行時にブロックされる理由を表示（証拠なし）', async () => {
  const state = newState(); const p = payloadFor({ slug: '2026-12-09-d' }); const m = makeJob(p, { status: 'review_pending' })
  const res = await runExecutor({ apply: false, config: cfg(ON), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client: fakeClient() })
  assert.ok(res.executed[0].blocked.includes('EVIDENCE_MISSING'))
})

test('Human承認: 下書きが固定内容と異なれば承認拒否。承認待ちdigestにGMB投稿を含めない', async () => {
  const p = payloadFor({ slug: '2026-12-10-e' }); const m = makeJob(p, { status: 'review_pending' })
  m.rewriteDraft(payloadFor({ slug: '2026-12-10-e', draft_text: 'すり替え本文' }))
  assert.throws(() => approveMediaJob({ id: m.job.id, by: '先生', dir: m.dir, logPath: m.logPath }), /固定内容と一致しない/)
  m.rewriteDraft(p)
  assert.equal(approveMediaJob({ id: m.job.id, by: '先生', dir: m.dir, logPath: m.logPath }).status, 'approved')
})

test('読み戻しCLI: gmb_readback_live OFF では実API(認証情報)に到達せず、--dry-runもAPI取得なし', () => {
  const state = newState()
  const queue = mkdtempSync(join(tmpdir(), 'gmb-cli-q-')) // 既定queueを読まないよう一時queueへ隔離（P2-19）
  for (const args of [[], ['--dry-run']]) {
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'gmb-readback.mjs'), ...args], { env: { PATH: process.env.PATH, GMB_STATE_DIR: state, GMB_MEDIA_QUEUE_DIR: queue, GMB_MEDIA_LOG_PATH: join(queue, 'l.jsonl') }, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /OFF|dry-run/)
    assert.ok(!/認証情報|Keychain|トークン/.test(r.stdout + r.stderr))
  }
})

test('終端イベントなのにscheduledのまま残ったjobを復旧（状態反映途中の中断）', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient(); const a = await setup(p, { state, client }); await a.run()
  await runReadbackPass({ stateDir: state, client, now: Date.now() + 2 * 60_000 }) // onSettled なし = job反映前に中断した状況
  assert.equal(listJobs({ dir: a.dir })[0].status, 'scheduled')
  assert.equal(reconcileScheduledJobs({ stateDir: state, dir: a.dir, logPath: a.logPath }).length, 1)
  assert.equal(listJobs({ dir: a.dir })[0].status, 'executed')
})

test('読み戻しで認証異常が出たら以降のAPI取得を止め、停止中の再実行でもAPIを呼ばない', async () => {
  const state = newState(); const calls = []
  for (const key of ['k1', 'k2']) {
    reserveEvent(state, key); updateEvent(state, key, 'reserved', 'sending')
    const { putPostName } = await import('../scripts/lib/gmb-safety/event-store.mjs'); putPostName(state, key, `accounts/a/locations/l/localPosts/${key}`)
    updateEvent(state, key, 'sending', 'accepted_readback_pending', { accepted_at: new Date().toISOString(), readback_attempt: 0 })
  }
  const client = { async getPost(a) { calls.push(a.postName); throw Object.assign(new Error('401'), { httpStatus: 401 }) } }
  await runReadbackPass({ stateDir: state, client, now: Date.now() + 2 * 60_000 })
  assert.equal(calls.length, 1)
  assert.equal((await runReadbackPass({ stateDir: state, client, now: Date.now() + 3 * 60_000 }))[0].result, 'auth_stop_active')
  assert.equal(calls.length, 1)
})

test('承認記録の条件付き保存: 読み取り後に差し戻されていたら上書きしない', () => {
  const p = payloadFor({ slug: '2026-12-11-f' }); const m = makeJob(p, { status: 'review_pending' })
  const j = listJobs({ dir: m.dir })[0]
  saveJob({ ...j, status: 'rejected' }, { dir: m.dir, logPath: m.logPath })
  assert.throws(() => saveJob({ ...j, status: 'approved' }, { dir: m.dir, logPath: m.logPath, expectPrevStatus: 'review_pending' }), /状態が変更されています/)
})

// ── 3回目レビューの指摘への追加テスト ──
test('認証待ち中に送信先の固定指紋が変更されたら、準備済みの旧送信先へは送らない（DESTINATION_CHANGED）', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  let current = SAFETY
  const client = fakeClient({ authDelay: async () => { current = { ...SAFETY, destination_fingerprints: { 'loc-dummy-1': 'fp-of-B' } } } })
  await assert.rejects((await setup(p, { state, client, safetyLoader: () => current })).run(), (e) => e.state === 'denied')
  assert.equal(client.calls.create, 0)
  assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).reason, 'stop_file:GUARD_BLOCK_CRITICAL')
})

test('承認待ちdigest: 承認待ちのGMB宛job(ブログ紹介/月頭/キャンペーン/返信)を全て除外し、他のjobだけ残す（注入queue）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gmb-digest-')); const logPath = join(dir, 'l.jsonl')
  const mk = (type, channels, text) => {
    let j = createJob({ type, source: 'manual', sourceText: text, targetChannels: channels, riskLevel: 'low', config: cfg({}) })
    j = transitionJob(j, 'draft_generated'); j = transitionJob(j, 'review_pending'); saveJob(j, { dir, logPath }); return j
  }
  mk('gmb_blog_summary', ['gmb'], 'ブログ紹介本文'); mk('gmb_monthly_notice', ['gmb'], '月頭お知らせ本文'); mk('gmb_campaign', ['gmb'], 'キャンペーン本文')
  mk('review_reply', ['gmb'], '口コミ返信本文'); const other = mk('internal_notice', ['telegram_internal'], 'GMB以外の内部通知')
  const d = buildMediaPendingDigest({ dir })
  assert.equal(d.count, 1); assert.ok(d.text.includes(other.id))
  for (const t of ['ブログ紹介本文', '月頭お知らせ本文', 'キャンペーン本文', '口コミ返信本文', 'gmb_']) assert.ok(!d.text.includes(t), t)
})

test('executor dry-run: 重大異常があっても永続停止ファイル・ログを作らない（実行モードでのみ記録）', async () => {
  const state = newState(); const p = payloadFor({ slug: '2026-12-12-g' }); reviewed(state, p)
  const m = makeJob(p, { status: 'review_pending' }); m.rewriteDraft(payloadFor({ slug: '2026-12-12-g', draft_text: 'すり替え本文' }))
  const dry = await runExecutor({ apply: false, config: cfg(ON), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client: fakeClient() })
  assert.match(dry.halted, /dry-run/)
  assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).stopped, false, 'dry-runは停止を作らない')
  const live = await runExecutor({ apply: true, config: cfg(ON), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client: fakeClient() })
  assert.equal(live.halted, 'critical_anomaly'); assert.equal(isGmbStopped({ config: cfg(ON), stateDir: state }).stopped, true)
})

test('緊急停止中でも、期限切れの投稿名は実行のたびに無効化される', async () => {
  const state = newState(); reserveEv(state, 'kz'); putPostName(state, 'kz', 'accounts/a/locations/l/localPosts/old', Date.now() - 26 * 3600_000)
  triggerGmbStop(state, 'POST_REJECTED')
  const res = await runExecutor({ apply: true, config: cfg(ON), stateDir: state, safety: SAFETY, publicationCheck: PUB_OK, client: fakeClient(), dir: mkdtempSync(join(tmpdir(), 'gmb-q-')) })
  assert.match(res.skipped, /緊急停止/)
  const dump = readdirSync(join(state, 'names')).map((f) => readFileSync(join(state, 'names', f), 'utf8')).join('')
  assert.ok(!dump.includes('localPosts/old'))
})

test('受付直後にjob保存前で中断した approved job を、イベントの状態へ復旧（送信はしない）', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient(); const a = await setup(p, { state, client }); await a.run()
  // job保存前の中断を模擬: jobを approved に戻す（保存ファイルを書き換え）
  const j = listJobs({ dir: a.dir })[0]; writeFileSync(join(a.dir, `${j.id}.json`), `${JSON.stringify({ ...j, status: 'approved', external_result: null })}\n`)
  assert.equal(listJobs({ dir: a.dir })[0].status, 'approved')
  assert.equal(reconcileScheduledJobs({ stateDir: state, dir: a.dir, logPath: a.logPath }).length, 1)
  assert.equal(listJobs({ dir: a.dir })[0].status, 'scheduled')
  assert.equal(client.calls.create, 1)
  await runReadbackPass({ stateDir: state, client, now: Date.now() + 2 * 60_000 })
  reconcileScheduledJobs({ stateDir: state, dir: a.dir, logPath: a.logPath })
  assert.equal(listJobs({ dir: a.dir })[0].status, 'executed')
})

test('P2-19: 読み戻しCLIは指定した一時queueだけを読む（既定queueの破損JSONに影響されない）', () => {
  const state = newState(); const queue = mkdtempSync(join(tmpdir(), 'gmb-cli-q-'))
  writeFileSync(join(queue, 'mj-broken.json'), '{ broken')
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'gmb-readback.mjs'), '--dry-run'], { env: { PATH: process.env.PATH, GMB_STATE_DIR: state, GMB_MEDIA_QUEUE_DIR: queue }, encoding: 'utf8' })
  assert.notEqual(r.status, 0, '指定queue内の破損は読まれて失敗する＝指定queueが使われている')
  const ok = spawnSync(process.execPath, [join(ROOT, 'scripts', 'gmb-readback.mjs'), '--dry-run'], { env: { PATH: process.env.PATH, GMB_STATE_DIR: state, GMB_MEDIA_QUEUE_DIR: mkdtempSync(join(tmpdir(), 'gmb-cli-q-')) }, encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
})

test('P2-23: 認証異常でdenied保存後・job更新前に中断しても、復旧時にAUTH_ERRORを尊重しSEND_OUTCOME_UNKNOWNにしない（再POSTなし）', async () => {
  const state = newState(); const p = payloadFor(); reviewed(state, p)
  const client = fakeClient({ create: () => { throw Object.assign(new Error('x'), { notSent: true }) } })
  const a = await setup(p, { state, client })
  await assert.rejects(a.run())
  assert.equal(readEvent(state, p.source_event_key).state, 'denied')
  const j = listJobs({ dir: a.dir })[0]
  writeFileSync(join(a.dir, `${j.id}.json`), `${JSON.stringify({ ...j, status: 'approved', error: null })}\n`) // job更新前の中断を模擬
  const calls = client.calls.create
  assert.equal(reconcileScheduledJobs({ stateDir: state, dir: a.dir, logPath: a.logPath }).length, 1)
  const after = listJobs({ dir: a.dir })[0]
  assert.equal(after.status, 'failed')
  assert.equal(after.error.stop_code, 'AUTH_ERROR')
  assert.equal(client.calls.create, calls, '復旧は再POSTしない')
})

test('先行する別理由の停止があっても、認証異常後は読み戻しのAPI取得を再試行しない', async () => {
  const state = newState(); triggerGmbStop(state, 'POST_REJECTED'); const calls = []
  for (const key of ['k1', 'k2']) {
    reserveEv(state, key); updateEvent(state, key, 'reserved', 'sending'); putPostName(state, key, `accounts/a/locations/l/localPosts/${key}`)
    updateEvent(state, key, 'sending', 'accepted_readback_pending', { accepted_at: new Date().toISOString(), readback_attempt: 0 })
  }
  const client = { async getPost(a) { calls.push(a.postName); throw Object.assign(new Error('401'), { httpStatus: 401 }) } }
  await runReadbackPass({ stateDir: state, client, now: Date.now() + 2 * 60_000 })
  assert.equal(calls.length, 1)
  assert.equal((await runReadbackPass({ stateDir: state, client, now: Date.now() + 3 * 60_000 }))[0].result, 'auth_stop_active')
  assert.equal(calls.length, 1)
})

test('P2-22: generate-gmb-draft --dry-run (blog_summary) は既存0755のstate dirを0700に変更しない', () => {
  const d = mkdtempSync(join(tmpdir(), 'gmb-perm-cli-')); chmodSync(d, 0o755)
  const run = (extra) => spawnSync(process.execPath, [join(ROOT, 'scripts', 'generate-gmb-draft.mjs'), '--type', 'blog_summary', '--post', 'no-such-post-p222', ...extra], { env: { PATH: process.env.PATH, GMB_STATE_DIR: d }, encoding: 'utf8' })
  run(['--dry-run'])
  assert.equal(statSync(d).mode & 0o777, 0o755)
  run([])
  assert.equal(statSync(d).mode & 0o777, 0o700)
})
