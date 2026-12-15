#!/usr/bin/env node
// ダミーデータだけで週次・月次の報告を生成するデモ。実API・認証情報・外部通知なし。
// 使い方: node scripts/gmb-analytics-demo.mjs --out <出力ディレクトリ> [--as-of YYYY-MM-DD]
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DAILY_METRICS, parseMonthlyKeywords } from './lib/gmb-analytics/parse.mjs'
import { monthlyRanges, weeklyRanges } from './lib/gmb-analytics/metrics.mjs'
import { buildReport } from './lib/gmb-analytics/report.mjs'
import { dummyKeywordPages, makeDummyDailyResponse } from './lib/gmb-analytics/dummy-client.mjs'

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined }
const out = arg('out')
if (!out) { console.error('使い方: --out <出力ディレクトリ> [--as-of YYYY-MM-DD]'); process.exit(1) }
const asOf = arg('as-of') ?? '2026-12-15'
mkdirSync(resolve(out), { recursive: true })

for (const kind of ['weekly', 'monthly']) {
  const { cur, prev } = kind === 'weekly' ? weeklyRanges(asOf) : monthlyRanges(asOf)
  const data = {}
  for (const m of DAILY_METRICS.filter((x) => x !== 'BUSINESS_BOOKINGS')) {
    data[m] = { cur: makeDummyDailyResponse({ ...cur, metrics: [m] }), prev: makeDummyDailyResponse({ ...prev, metrics: [m], base: 8 }) }
  }
  const keywords = kind === 'monthly' ? parseMonthlyKeywords(dummyKeywordPages({ pages: 2 }), { expectedPages: 2 }) : null
  const r = buildReport({ kind, asOf, data, keywords, operations: { attempts: 0, live: 0, rejected: 0, unconfirmed: 0, stopped: 0 } })
  writeFileSync(join(resolve(out), `gmb-${kind}-dummy.md`), `${r.markdown}\n`)
  writeFileSync(join(resolve(out), `gmb-${kind}-dummy.html`), `${r.html}\n`)
  console.log(`✅ ${kind}: ${cur.start}〜${cur.end} (ダミー)`)
}
