#!/usr/bin/env node
// 作成受付済みGMB投稿の公開確認（読み戻し）パス。Humanが明示実行する。自動再投稿はしない。
// 実APIを呼ぶため、第1段階では実行しない（テストは偽クライアントで runReadbackPass を検証）。
import { pathToFileURL } from 'node:url'
import { defaultGmbClient, settleJobFromReadback } from './lib/media-apply.mjs'
import { redactExpiredPostNames } from './lib/gmb-safety/event-store.mjs'
import { runReadbackPass } from './lib/gmb-safety/readback.mjs'
import { resolveStateDir } from './lib/gmb-safety/state-dir.mjs'

async function main() {
  const stateDir = resolveStateDir()
  const results = await runReadbackPass({
    stateDir, client: defaultGmbClient(),
    onSettled: (record, outcome) => settleJobFromReadback({ eventRecord: record, outcome }),
  })
  redactExpiredPostNames(stateDir)
  for (const r of results) console.log(`${r.result}: ${r.key.split('|').slice(2, 4).join('|')}`)
  if (results.length === 0) console.log('読み戻し対象なし')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(`❌ ${err.message}`); process.exit(1) })
}
