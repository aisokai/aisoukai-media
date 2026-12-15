import test from 'node:test'
import assert from 'node:assert/strict'
import { selectAutoExecutable } from '../scripts/media-executor.mjs'
import { createJob, loadGateConfig, transitionJob } from '../scripts/lib/media-queue.mjs'

const realConfig = loadGateConfig()

function withFlags(flags) {
  return { ...realConfig, flags: { ...realConfig.flags, ...flags } }
}

function makeJob(type, { risk = 'low', status = 'review_pending' } = {}) {
  let job = createJob({
    type, source: 'watcher', sourceText: 'x', targetChannels: ['gmb'], riskLevel: risk, config: realConfig,
  })
  if (status !== 'draft_requested') {
    job = transitionJob(job, 'draft_generated')
    if (status !== 'draft_generated') job = transitionJob(job, status)
  }
  return job
}

test('全フラグOFFでは何も自動実行対象にならない', () => {
  const jobs = [makeJob('gmb_emergency_notice'), makeJob('review_reply'), makeJob('gmb_update')]
  const selected = selectAutoExecutable(jobs, withFlags({}), { variantResolver: () => 'template_only' })
  assert.deepEqual(selected, [])
})

test('第1段階: 包括フラグ(gmb_post_auto/gmb_post_auto_all)ONでも緊急・update・返信は自動対象外', () => {
  const jobs = [makeJob('gmb_emergency_notice'), makeJob('gmb_update'), makeJob('review_reply')]
  const selected = selectAutoExecutable(jobs, withFlags({ gmb_post_auto: true, gmb_post_auto_all: true }), { variantResolver: () => 'normal' })
  assert.deepEqual(selected, [])
})

test('種別別フラグONの種別だけが自動対象になる（blog_summaryとmonthly_noticeは独立）', () => {
  const jobs = [makeJob('gmb_blog_summary'), makeJob('gmb_monthly_notice')]
  assert.deepEqual(selectAutoExecutable(jobs, withFlags({ gmb_post_auto_blog_summary: true })).map((j) => j.type), ['gmb_blog_summary'])
  assert.deepEqual(selectAutoExecutable(jobs, withFlags({ gmb_post_auto_monthly_notice: true })).map((j) => j.type), ['gmb_monthly_notice'])
  assert.deepEqual(selectAutoExecutable(jobs, withFlags({})), [])
})

test('gmb_emergency_stop ONでは種別フラグONでも自動対象にならない', () => {
  const jobs = [makeJob('gmb_blog_summary')]
  assert.deepEqual(selectAutoExecutable(jobs, withFlags({ gmb_post_auto_blog_summary: true, gmb_emergency_stop: true })), [])
})

test('review_reply はフラグONでも自動実行対象にならない（二重ロック）', () => {
  const replyJob = makeJob('review_reply')
  for (const flags of [{ gmb_reply_auto_template: true }, { gmb_reply_auto_template: true, gmb_reply_auto: true }]) {
    const config = withFlags(flags)
    const templateOnly = selectAutoExecutable([replyJob], config, { variantResolver: () => 'template_only' })
    assert.equal(templateOnly.length, 0, 'テンプレ返信variantも対象外')
    const normal = selectAutoExecutable([replyJob], config, { variantResolver: () => 'normal' })
    assert.equal(normal.length, 0, '通常返信variantも対象外')
  }
})

test('high risk job はフラグONでも対象外', () => {
  const job = makeJob('review_reply', { risk: 'high', status: 'human_required' })
  const selected = selectAutoExecutable([job], withFlags({ gmb_reply_auto: true, gmb_reply_auto_template: true }))
  assert.deepEqual(selected, [])
})

test('review_pending 以外のstatusは対象外', () => {
  const approved = makeJob('gmb_blog_summary', { status: 'approved' })
  const selected = selectAutoExecutable([approved], withFlags({ gmb_post_auto_blog_summary: true }))
  assert.deepEqual(selected, [])
})
