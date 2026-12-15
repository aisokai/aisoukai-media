// GMBアナリティクス試作のオフラインテスト（ダミーデータのみ・通信禁止を強制）
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseDailyMetric, parseMonthlyKeywords, DAILY_METRICS } from '../scripts/lib/gmb-analytics/parse.mjs'
import { aggregate, compare, monthlyRanges, summarizeKeywords, weeklyRanges } from '../scripts/lib/gmb-analytics/metrics.mjs'
import { buildReport, FORBIDDEN_WORDING, makeRequestLogEntry } from '../scripts/lib/gmb-analytics/report.mjs'
import { dummyKeywordPages, makeDummyDailyResponse } from '../scripts/lib/gmb-analytics/dummy-client.mjs'

globalThis.fetch = () => { throw new Error('NETWORK_FORBIDDEN_IN_TEST') }
const R = { start: '2026-12-01', end: '2026-12-07' }
const resp = (opts = {}) => makeDummyDailyResponse({ ...R, metrics: ['CALL_CLICKS'], ...opts })

test('日付行あり・value省略は0、日付行なしは欠測（0にしない）', () => {
  const p = parseDailyMetric(resp({ omitValueOn: ['2026-12-02'], missingOn: ['2026-12-03'] }), 'CALL_CLICKS', R)
  assert.deepEqual(p.days.find((d) => d.date === '2026-12-02'), { date: '2026-12-02', state: 'value', value: 0 })
  assert.deepEqual(p.days.find((d) => d.date === '2026-12-03'), { date: '2026-12-03', state: 'missing', value: null })
  const a = aggregate(p, R)
  assert.equal(a.missingDays, 1); assert.equal(a.observedDays, 6); assert.equal(a.complete, false)
})

test('指標自体なし=未取得、APIエラー=取得失敗、それぞれ集計はnull', () => {
  const none = aggregate(parseDailyMetric(resp({ absentMetrics: ['CALL_CLICKS'] }), 'CALL_CLICKS', R), R)
  assert.equal(none.status, 'not_acquired'); assert.equal(none.sum, null)
  const err = aggregate(parseDailyMetric({ error: { code: 500 } }, 'CALL_CLICKS', R), R)
  assert.equal(err.status, 'fetch_failed'); assert.equal(err.sum, null)
})

test('増減率: 欠測あり・前期間0・取得失敗では算出しない', () => {
  const full = aggregate(parseDailyMetric(resp(), 'CALL_CLICKS', R), R)
  const gap = aggregate(parseDailyMetric(resp({ missingOn: ['2026-12-03'] }), 'CALL_CLICKS', R), R)
  const zero = aggregate(parseDailyMetric(resp({ base: 0, omitValueOn: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07'] }), 'CALL_CLICKS', R), R)
  assert.equal(zero.sum, 0); assert.equal(zero.complete, true)
  assert.equal(compare(full, gap).reason, 'incomplete_data')
  assert.equal(compare(gap, full).rate, null)
  assert.equal(compare(full, zero).reason, 'prev_zero')
  assert.equal(compare({ status: 'fetch_failed' }, full).reason, 'fetch_failed')
  assert.equal(typeof compare(full, full).rate, 'number')
  assert.equal(compare(full, full).rate, 0)
})

test('検索語句: threshold は閾値未満として扱い実数にしない。続きあり・ページ欠落では順位を出さない', () => {
  const ok = parseMonthlyKeywords(dummyKeywordPages({ pages: 2 }), { expectedPages: 2 })
  assert.equal(ok.complete, true)
  assert.ok(ok.items.some((i) => i.state === 'below_threshold' && i.value === null && i.threshold === 15))
  const s = summarizeKeywords(ok); assert.ok(s.ranking.length > 0); assert.equal(s.belowThresholdCount, 2)
  assert.ok(s.ranking.every((i) => i.state === 'value'))
  const next = summarizeKeywords(parseMonthlyKeywords(dummyKeywordPages({ pages: 2, partial: true }), { expectedPages: 2 }))
  assert.equal(next.ranking, null)
  const lost = summarizeKeywords(parseMonthlyKeywords(dummyKeywordPages({ pages: 1 }), { expectedPages: 3 }))
  assert.equal(lost.ranking, null)
  assert.equal(summarizeKeywords(parseMonthlyKeywords([{ error: {} }])).status, 'fetch_failed')
})

test('週次・月次の期間: 完了7日と直前7日 / 完了月と前月 / 月途中は前月同経過日数', () => {
  assert.deepEqual(weeklyRanges('2026-12-15'), { cur: { start: '2026-12-08', end: '2026-12-14' }, prev: { start: '2026-12-01', end: '2026-12-07' } })
  assert.deepEqual(monthlyRanges('2026-12-15'), { cur: { start: '2026-11-01', end: '2026-11-30' }, prev: { start: '2026-10-01', end: '2026-10-31' } })
  assert.deepEqual(monthlyRanges('2027-01-03'), { cur: { start: '2026-12-01', end: '2026-12-31' }, prev: { start: '2026-11-01', end: '2026-11-30' } })
  assert.deepEqual(monthlyRanges('2026-12-11', { mode: 'mtd' }), { cur: { start: '2026-12-01', end: '2026-12-10' }, prev: { start: '2026-11-01', end: '2026-11-10' } })
  assert.deepEqual(monthlyRanges('2026-03-31', { mode: 'mtd' }).prev, { start: '2026-02-01', end: '2026-02-28' })
})

function dataFor(asOf, kind, { gapMetric = null } = {}) {
  const { cur, prev } = kind === 'weekly' ? weeklyRanges(asOf) : monthlyRanges(asOf)
  const d = {}
  for (const m of DAILY_METRICS.filter((x) => x !== 'BUSINESS_BOOKINGS')) {
    d[m] = {
      cur: makeDummyDailyResponse({ ...cur, metrics: [m], missingOn: m === gapMetric ? [cur.start] : [] }),
      prev: makeDummyDailyResponse({ ...prev, metrics: [m], base: 8 }),
    }
  }
  return d
}

test('週次報告: 行動指標中心・電話クリックを予約/来院と呼ばない・外部通知なし', () => {
  const r = buildReport({ kind: 'weekly', asOf: '2026-12-15', data: dataFor('2026-12-15', 'weekly'), operations: { attempts: 2, live: 1, rejected: 0, unconfirmed: 1, stopped: 0 } })
  assert.match(r.markdown, /電話ボタンのクリック/)
  assert.match(r.markdown, /予約実績: 取得できないため掲載しません|Google経由の予約実績: 取得できないため掲載しません/)
  assert.match(r.markdown, /因果関係は示しません/)
  assert.match(r.markdown, /予約・来院を意味しません/)
  for (const w of FORBIDDEN_WORDING) assert.ok(!r.markdown.includes(w), w)
  assert.ok(!/電話クリック.{0,6}(予約|来院)/.test(r.markdown))
  assert.match(r.html, /<pre/)
})

test('欠測がある指標は取得日数・欠測日数を表示し増減率を掲載しない。値は0に化けない', () => {
  const r = buildReport({ kind: 'weekly', asOf: '2026-12-15', data: dataFor('2026-12-15', 'weekly', { gapMetric: 'CALL_CLICKS' }) })
  const line = r.markdown.split('\n').find((l) => l.startsWith('- 電話ボタンのクリック'))
  assert.match(line, /取得6\/7日 欠測1日/)
  assert.match(line, /欠測あり（増減率は掲載しません）/)
  assert.ok(!/増減 -?\d+\.\d%/.test(line))
  const other = r.markdown.split('\n').find((l) => l.startsWith('- ウェブサイトのクリック'))
  assert.match(other, /増減 -?\d+\.\d%/)
})

test('月次詳細: 日平均を併記、検索語句thresholdは実数化されない、部分取得は順位なし', () => {
  const full = buildReport({ kind: 'monthly', asOf: '2026-12-15', data: dataFor('2026-12-15', 'monthly'), keywords: parseMonthlyKeywords(dummyKeywordPages({ pages: 2 }), { expectedPages: 2 }) })
  assert.match(full.markdown, /日平均 \d+\.\d/)
  assert.match(full.markdown, /閾値未満の語句: 2件（実数には換算しません）/)
  const part = buildReport({ kind: 'monthly', asOf: '2026-12-15', data: dataFor('2026-12-15', 'monthly'), keywords: parseMonthlyKeywords(dummyKeywordPages({ pages: 2, partial: true }), { expectedPages: 2 }) })
  assert.match(part.markdown, /順位は掲載しません/)
  assert.ok(!/ダミー語\d-B: \d/.test(part.markdown))
})

test('取得失敗の指標は報告で取得失敗と区別される。予約実績が取得できれば条件付き主指標に出る', () => {
  const d = dataFor('2026-12-15', 'weekly'); d.WEBSITE_CLICKS = { cur: { error: { code: 503 } }, prev: d.WEBSITE_CLICKS.prev }
  const { cur, prev } = weeklyRanges('2026-12-15')
  d.BUSINESS_BOOKINGS = { cur: makeDummyDailyResponse({ ...cur, metrics: ['BUSINESS_BOOKINGS'], base: 1 }), prev: makeDummyDailyResponse({ ...prev, metrics: ['BUSINESS_BOOKINGS'], base: 1 }) }
  const r = buildReport({ kind: 'weekly', asOf: '2026-12-15', data: d })
  assert.match(r.markdown, /ウェブサイトのクリック: 今期 取得失敗/)
  assert.match(r.markdown, /Google経由の予約実績: 今期 \d+/)
})

test('保存設計: API要求の運用記録に実値・本文・ID・認証情報のフィールドがない', () => {
  const e = makeRequestLogEntry({ metrics: ['CALL_CLICKS'], start: R.start, end: R.end, ok: true })
  assert.deepEqual(Object.keys(e).sort(), ['end', 'metrics', 'ok', 'requested_at', 'start'])
})

test('通信禁止: 分析モジュールはネットワーク・認証情報・ファイル保存のAPIを一切importしない', () => {
  const dir = join(import.meta.dirname, '..', 'scripts', 'lib', 'gmb-analytics')
  for (const f of readdirSync(dir)) {
    const src = readFileSync(join(dir, f), 'utf8')
    assert.ok(!/fetch\(|node:https?|node:net|node:fs|child_process|keychain|process\.env|\.env/i.test(src.replace(/\/\/.*$/gm, '')), f)
  }
  assert.throws(() => globalThis.fetch('https://example.invalid'), /NETWORK_FORBIDDEN_IN_TEST/)
})
