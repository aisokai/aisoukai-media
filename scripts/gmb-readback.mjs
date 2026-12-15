#!/usr/bin/env node
// 作成受付済みGMB投稿の公開確認（読み戻し）パス。Humanが明示実行する。自動再投稿はしない。
// 第1段階では実APIを呼ばない: flags.gmb_readback_live が true（先生のみ変更）でない限り、実クライアントは生成されない。
// --dry-run は対象件数の表示とjob復旧のみで、API取得は一切しない。
import { pathToFileURL } from 'node:url'
import { defaultGmbClient, reconcileScheduledJobs, settleJobFromReadback } from './lib/media-apply.mjs'
import { listEvents, redactExpiredPostNames } from './lib/gmb-safety/event-store.mjs'
import { runReadbackPass } from './lib/gmb-safety/readback.mjs'
import { resolveStateDir } from './lib/gmb-safety/state-dir.mjs'
import { loadGateConfig } from './lib/media-queue.mjs'

// テスト隔離用: queue/ログの置き場を環境変数で差し替え可能（未設定なら従来どおり既定のqueue）
const queueOpts = () => ({
  ...(process.env.GMB_MEDIA_QUEUE_DIR ? { dir: process.env.GMB_MEDIA_QUEUE_DIR } : {}),
  ...(process.env.GMB_MEDIA_LOG_PATH ? { logPath: process.env.GMB_MEDIA_LOG_PATH } : {}),
})

async function main() {
  const stateDir = resolveStateDir()
  const dryRun = process.argv.includes('--dry-run')
  const recovered = reconcileScheduledJobs({ stateDir, ...queueOpts() })
  redactExpiredPostNames(stateDir)
  if (recovered.length) console.log(`復旧: 終端状態のjobを反映 (${recovered.length}件)`)
  const pending = listEvents(stateDir, 'accepted_readback_pending')
  if (dryRun) { console.log(`[dry-run] 読み戻し待ち ${pending.length} 件（API取得なし）`); return }
  if (loadGateConfig()?.flags?.gmb_readback_live !== true) {
    console.log('⏭ gmb_readback_live がOFFのため実API読み戻しは行いません（第1段階。ONは先生のみ）')
    return
  }
  const results = await runReadbackPass({
    stateDir, client: defaultGmbClient(),
    onSettled: (record, outcome) => settleJobFromReadback({ eventRecord: record, outcome, ...queueOpts() }),
  })
  for (const r of results) console.log(`${r.result}`)
  if (results.length === 0) console.log('読み戻し対象なし')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(`❌ ${err.message}`); process.exit(1) })
}
