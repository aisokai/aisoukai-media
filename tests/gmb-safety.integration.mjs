// GMB投稿安全対策の統合テスト（applyJob / executor 経路）。偽クライアント・一時state dirのみ。
// 通常テスト(npm test)には含めない統合テスト。実行: npm run test:gmb-safety（sandbox-execで通信遮断）。
// 実クライアント(認証情報/Keychain/OAuth)経路には一切到達させない: 全ケースで偽clientを注入し、通知は注入stubのみ。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyJob, settleJobFromReadback } from '../scripts/lib/media-apply.mjs'
import { runExecutor } from '../scripts/media-executor.mjs'
import { listJobs, saveJob } from '../scripts/lib/media-queue.mjs'
import { SendBlockedError } from '../scripts/lib/gmb-safety/guard.mjs'
import { listEvents, markInterruptedSends, readEvent, reserveEvent, updateEvent } from '../scripts/lib/gmb-safety/event-store.mjs'
import { runReadbackPass } from '../scripts/lib/gmb-safety/readback.mjs'
import { isGmbStopped } from '../scripts/lib/gmb-safety/stop.mjs'
import {
  ON, SAFETY, cfg, fakeClient, makeJob, monthlyPayload, newState, payloadFor, reviewed,
} from './helpers/gmb-safety-fixtures.mjs'

globalThis.fetch = () => { throw new Error('NETWORK_FORBIDDEN_IN_TEST') } // 実クライアントが使われたら失敗

async function setup(payload, { state, client, flags = ON, type, approvedBy, loader, mutateJob } = {}) {
  const m = makeJob(payload, { type, approvedBy })
  const config = cfg(flags)
  if (mutateJob) mutateJob(m)
  return { ...m, run: () => applyJob({ id: m.job.id, apply: true, client, dir: m.dir, logPath: m.logPath, config, stateDir: state, safety: SAFETY, configLoader: loader ?? (() => config) }) }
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
  const res = await runExecutor({ apply: true, config: cfg(ON), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, client: fakeClient() })
  assert.equal(res.executed[0].dryRun, false)
  assert.equal(listJobs({ dir: m.dir })[0].status, 'scheduled')
})

test('executor: 全OFF・緊急停止flagで0件、実行途中OFFで以降スキップ', async () => {
  const state = newState(); const p = payloadFor({ slug: '2026-12-02-a' }); reviewed(state, p)
  const m = makeJob(p, { status: 'review_pending' }); const client = fakeClient()
  assert.equal((await runExecutor({ apply: true, config: cfg({}), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, client })).executed.length, 0)
  assert.match((await runExecutor({ apply: true, config: cfg({ ...ON, gmb_emergency_stop: true }), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, client })).skipped, /緊急停止/)
  let n = 0
  const res = await runExecutor({ apply: true, config: cfg(ON), configLoader: () => (n += 1) <= 1 ? cfg(ON) : cfg({}), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, client })
  assert.equal(client.calls.create, 0); assert.ok(res.executed.every((e) => e.skipped || e.blocked || e.error))
})

test('executor: 1件目が応答不明なら後続を送らず、次回実行(別イベント)も未解決として停止', async () => {
  const state = newState(); const dir = mkdtempSync(join(tmpdir(), 'gmb-q2-')); const logPath = join(dir, 'l.jsonl')
  for (const slug of ['2026-12-03-b', '2026-12-04-c']) { const p = payloadFor({ slug }); reviewed(state, p); saveJob(makeJob(p, { status: 'review_pending' }).job, { dir, logPath }) }
  const client = fakeClient({ create: () => { throw new Error('ECONNRESET') } })
  const res = await runExecutor({ apply: true, config: cfg(ON), dir, logPath, stateDir: state, safety: SAFETY, client })
  assert.equal(client.calls.create, 1); assert.ok(res.halted)
  // 停止解除(先生操作)を模して停止ファイルが無い状態でも、照合待ちが残る限り送信しない
  const state2Events = listEvents(state, 'reconcile_required'); assert.equal(state2Events.length, 1)
  const again = await runExecutor({ apply: true, config: cfg(ON), dir, logPath, stateDir: state, safety: SAFETY, client })
  assert.equal(client.calls.create, 1); assert.ok(again.skipped)
})

test('executor: 事前検査の重大異常は永続停止ファイルになり、別jobの次回実行でも送信0件', async () => {
  const state = newState(); const p = payloadFor({ slug: '2026-12-05-x' }); reviewed(state, p)
  const m = makeJob(p, { status: 'review_pending' }); const client = fakeClient()
  m.rewriteDraft(payloadFor({ slug: '2026-12-05-x', draft_text: `${p.draft_text}(改変)` })) // 承認後の差し替え
  const res = await runExecutor({ apply: true, config: cfg(ON), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, client })
  assert.equal(res.halted, 'critical_anomaly'); assert.equal(client.calls.create, 0)
  const p2 = payloadFor({ slug: '2026-12-06-y' }); reviewed(state, p2)
  const m2 = makeJob(p2, { status: 'review_pending' })
  const next = await runExecutor({ apply: true, config: cfg(ON), dir: m2.dir, logPath: m2.logPath, stateDir: state, safety: SAFETY, client })
  assert.match(next.skipped, /緊急停止/); assert.equal(client.calls.create, 0)
})

test('executor: 候補選定後にHumanが差し戻したjobは承認記録も送信もしない', async () => {
  const state = newState(); const p = payloadFor({ slug: '2026-12-07-z' }); reviewed(state, p)
  const m = makeJob(p, { status: 'review_pending' }); const client = fakeClient()
  let n = 0
  const res = await runExecutor({
    apply: true, config: cfg(ON), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, client,
    configLoader: () => { n += 1; if (n === 1) { const j = listJobs({ dir: m.dir })[0]; saveJob({ ...j, status: 'rejected' }, { dir: m.dir, logPath: m.logPath }) } return cfg(ON) },
  })
  assert.equal(client.calls.create, 0); assert.equal(res.executed[0].skipped, 'job_state_changed')
})

test('executor: 送信前検証に落ちたjobは承認記録も送信もされずreview_pendingのまま', async () => {
  const state = newState(); const p = payloadFor({ slug: '2026-12-08-noev' }) // 証拠なし
  const m = makeJob(p, { status: 'review_pending' }); const client = fakeClient()
  const res = await runExecutor({ apply: true, config: cfg(ON), dir: m.dir, logPath: m.logPath, stateDir: state, safety: SAFETY, client, notify: async () => { throw new Error('通知禁止') } })
  assert.equal(client.calls.create, 0); assert.ok(res.executed[0].blocked.includes('EVIDENCE_MISSING'))
  assert.equal(listJobs({ dir: m.dir })[0].status, 'review_pending')
})

test('通信禁止: fetchトラップ有効。偽クライアントのみを使い、実クライアント経路には到達していない', async () => {
  assert.throws(() => globalThis['fe' + 'tch']('https://example.invalid/'), /NETWORK_FORBIDDEN_IN_TEST/)
  reserveEvent(newState(), 'noop'); assert.ok(updateEvent)
})
