#!/usr/bin/env node
// Media Executor (Phase 4)。auto_when_enabled フラグON時のみ動く自動実行器。
// launchd から --apply 付きで定期実行される想定。
//
// 動作:
//   1. review_pending の GMB系 job を走査
//   2. effectiveGatePolicy が auto_after_notify (= 該当フラグON) のものだけを
//      auto承認 (approved_by: auto:<flags>) → applyJob で送信 → Telegram事後通知
//   3. フラグが全てOFFなら何もしない (安全側デフォルト)
//
// review_reply は返信案の template_id から variant を判定し、
// テンプレ返信のみ解禁 (gmb_reply_auto_template) と通常返信解禁 (gmb_reply_auto) を区別する。
// risk_level=high の job は resolveGatePolicy 段階で human_gate のため対象外。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertActiveHost } from './lib/active-host-guard.mjs'
import {
  ROOT, appendMediaLog, effectiveGatePolicy, getJstTimestamp, listJobs, loadGateConfig,
  saveJob, transitionJob,
} from './lib/media-queue.mjs'
import { GMB_APPLYABLE_TYPES, applyJob, buildApplyPayload, jobBinding, reconcileScheduledJobs, toGuardPayload } from './lib/media-apply.mjs'
import { SendBlockedError, loadSafetyConfig, verifySendConditions } from './lib/gmb-safety/guard.mjs'
import { defaultPublicationCheck } from './lib/gmb-safety/publication.mjs'
import { isAutoEligibleJobType } from './lib/gmb-safety/kinds.mjs'
import { isGmbStopped, triggerGmbStop } from './lib/gmb-safety/stop.mjs'
import { listEvents, markInterruptedSends, redactExpiredPostNames } from './lib/gmb-safety/event-store.mjs'
import { resolveStateDir } from './lib/gmb-safety/state-dir.mjs'

// 返信テンプレ → flag binding variant の固定対応表
const TEMPLATE_VARIANT = Object.freeze({
  thanks_no_text: 'template_only',
  thanks_short: 'short_positive',
  thanks_normal: 'normal',
  apology_low_rating: 'normal',
  calm_hostile: 'normal',
})

export function resolveReplyVariant(job) {
  const replyPath = (job.output_paths ?? []).find((p) => p.includes('gmb-reviews/replies/') && p.endsWith('.json'))
  if (!replyPath) return 'normal'
  const abs = join(ROOT, replyPath)
  if (!existsSync(abs)) return 'normal'
  try {
    const draft = JSON.parse(readFileSync(abs, 'utf8'))
    return TEMPLATE_VARIANT[draft.template_id] ?? 'normal'
  } catch {
    return 'normal'
  }
}

// 自動実行対象の選定 (純関数: テスト可能)
export function selectAutoExecutable(jobs, config, { variantResolver = resolveReplyVariant } = {}) {
  return jobs.filter((job) => {
    if (job.status !== 'review_pending') return false
    if (!GMB_APPLYABLE_TYPES.includes(job.type)) return false
    if (!job.target_channels?.includes('gmb')) return false
    if (job.risk_level === 'high') return false
    // 第1段階: 自動送信は blog_summary / monthly_notice のみ（他種別は常にHuman Gate）
    if (!isAutoEligibleJobType(job.type)) return false
    const policy = job.gate_by_channel?.gmb ?? job.gate_policy
    if (policy !== 'auto_when_enabled') return false
    const variant = job.type === 'review_reply' ? variantResolver(job) : null
    const effective = effectiveGatePolicy({ type: job.type, channel: 'gmb', policy, variant, config })
    return effective === 'auto_after_notify'
  })
}

export async function runExecutor({
  apply = false, config = loadGateConfig(), client = null, dir, logPath,
  stateDir = null, safety, safetyLoader = null, configLoader = null, notify = null, publicationCheck = undefined,
} = {}) {
  // 保持期限を過ぎた投稿名の無効化は、設定・停止の状態に関わらず最初に行う（設定欠落・緊急停止の長期化で期限切れの値を残さない）
  if (stateDir && apply) redactExpiredPostNames(stateDir)
  if (!config) {
    return { executed: [], skipped: 'gate config なし (全てhuman_gate扱い)' }
  }
  const loader = configLoader ?? (() => config)
  const preStop = isGmbStopped({ config, stateDir })
  if (preStop.stopped) return { executed: [], skipped: `GMB緊急停止中 (${preStop.reason})` }
  // 前回の未解決（送信中のまま・照合待ち・公開未確認）が残っていれば、解決するまで後続の自動送信を禁止する
  if (stateDir) {
    // dry-runでも未解決の確認は行う（読み取りのみ）。状態更新・停止記録・job復旧は実行モードに限る
    if (apply) {
      reconcileScheduledJobs({ stateDir, dir, logPath }) // 終端なのにscheduledのまま残ったjobを復旧
      markInterruptedSends(stateDir, { olderThanMs: 5 * 60_000 })
    }
    if (listEvents(stateDir).some((r) => ['reconcile_required', 'unconfirmed'].includes(r.state))) {
      if (apply) triggerGmbStop(stateDir, 'SEND_OUTCOME_UNKNOWN')
      return { executed: [], skipped: 'GMB未解決の送信記録あり（照合待ち/公開未確認）。先生の確認まで停止' }
    }
    if (listEvents(stateDir, 'sending').length > 0) return { executed: [], skipped: 'GMB送信中の記録あり。解決まで実行しません' }
  }
  const candidates = selectAutoExecutable(listJobs({ dir }), config)
  const executed = []
  let halted = null

  for (const job of candidates) {
    // 実行途中のフラグOFF・緊急停止を各jobの直前に再評価する
    const liveConfig = loader()
    const live = isGmbStopped({ config: liveConfig, stateDir })
    if (live.stopped) { halted = live.reason; break }
    if (selectAutoExecutable([job], liveConfig).length === 0) {
      executed.push({ id: job.id, type: job.type, skipped: 'flag_off_during_run' })
      continue
    }
    // 送信前検証を承認記録より先に実施（dry-runでも実施し、実行時にブロックされる理由を表示する）: 不成立なら承認も送信もせず review_pending のまま残す
    {
      const safetyCfg = (safetyLoader ?? (() => (safety === undefined ? loadSafetyConfig() : safety)))()
      let check
      try {
        check = verifySendConditions({
          payload: toGuardPayload(buildApplyPayload(job)), config: liveConfig, safety: safetyCfg, stateDir, auto: true, approvedBy: 'auto:media-executor', binding: jobBinding(job),
          publicationCheck: publicationCheck === undefined ? defaultPublicationCheck() : publicationCheck,
        })
      } catch (err) {
        check = { ok: false, blockers: [{ code: 'PAYLOAD_BUILD_FAILED', detail: String(err.message).slice(0, 80), critical: false }] }
      }
      if (!check.ok) {
        executed.push({ id: job.id, type: job.type, blocked: check.blockers.map((b) => b.code) })
        if (apply) appendMediaLog({ event: 'executor_job_blocked', job_id: job.id, codes: check.blockers.map((b) => b.code) }, logPath)
        if (check.blockers.some((b) => b.critical)) {
          // 永続停止は実行モード(apply)のみ。dry-runは表示確認用なので停止を記録せず、結果で伝える
          if (apply && stateDir) triggerGmbStop(stateDir, 'GUARD_BLOCK_CRITICAL')
          halted = apply ? 'critical_anomaly' : 'critical_anomaly(dry-run: 停止は記録しません)'; break
        }
        continue
      }
    }
    if (!apply) {
      executed.push({ id: job.id, type: job.type, dryRun: true })
      continue
    }
    // 候補選定後にHumanが差し戻した可能性があるため、承認記録の直前にjobを再取得して状態を確認する
    {
      const fresh = listJobs({ dir }).find((j) => j.id === job.id)
      if (!fresh || fresh.status !== 'review_pending') { executed.push({ id: job.id, type: job.type, skipped: 'job_state_changed' }); continue }
    }
    try {
      // auto承認を記録してからapply (Human承認と区別される)
      const approved = transitionJob(job, 'approved', {
        approved_by: 'auto:media-executor',
        approved_at: getJstTimestamp(),
      })
      saveJob(approved, { dir, logPath, expectPrevStatus: 'review_pending' }) // 承認記録は条件付き更新（直前の差し戻しを上書きしない）
      const result = await applyJob({ id: job.id, apply: true, client, dir, logPath, config: liveConfig, stateDir, safety, safetyLoader, configLoader: loader, publicationCheck })
      executed.push({ id: job.id, type: job.type, dryRun: false, externalResult: result.externalResult })
      if (notify) await notify(
        `🤖 自動実行 (事後通知): ${job.id} ${job.type}\nID: ${JSON.stringify(result.externalResult)}\n問題があれば gmb-apply --delete-... で取り消せます`,
      )
    } catch (err) {
      // applyJob内でfailed遷移済み。executor全体は止めない。
      executed.push({ id: job.id, type: job.type, error: err.message })
      appendMediaLog({ event: 'executor_job_failed', job_id: job.id, error: String(err.message) }, logPath)
      // 認証異常・拠点不一致・証拠異常・送信成否不明など重大異常は、GMBの後続自動送信を止める
      // 重大異常、または想定外の例外（送信後の記録失敗など成否を判断できないもの）は後続を止める。通常のブロックだけ継続
      if (err.stopRequired || !(err instanceof SendBlockedError)) { halted = err.stopCode ?? 'unexpected_error'; break }
    }
  }

  return { executed, candidates: candidates.length, ...(halted ? { halted } : {}) }
}

async function main() {
  const apply = process.argv.includes('--apply')
  let stateDir = null
  try { stateDir = resolveStateDir() } catch { /* 未設定は送信前検証でブロックされる */ }
  const { executed, candidates, skipped, halted } = await runExecutor({ apply, stateDir, configLoader: () => loadGateConfig() })
  if (skipped) {
    console.log(`⏭ ${skipped}`)
    return
  }
  console.log(`🤖 media executor: 対象 ${candidates ?? 0} 件 (${apply ? '実行' : 'dry-run'})`)
  for (const e of executed) {
    if (e.error) console.error(`   ❌ ${e.id}: ${e.error}`)
    else if (e.skipped) console.log(`   ⏭ ${e.id}: スキップ (${e.skipped})`)
    else if (e.blocked) console.log(`   ⛔ ${e.id}: 送信前検証でブロック (${e.blocked.join(', ')})`)
    else console.log(`   ${e.dryRun ? '[dry-run] ' : '📨 受付(公開確認待ち) '}${e.id} ${e.type}`)
  }
  if (halted) console.log(`   ⏹ GMB後続自動送信を停止しました (${halted})`)
  if (executed.length === 0) console.log('   対象なし (フラグOFF または 該当jobなし)')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assertActiveHost()
  main().catch((err) => {
    console.error(`❌ ${err.message}`)
    process.exit(1)
  })
}
