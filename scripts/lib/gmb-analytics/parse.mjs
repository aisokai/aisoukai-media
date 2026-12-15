// parse.mjs — Performance API 形式の応答（ダミー）を判定付きで正規化する。外部通信なし。
// 判定:
//   日付行あり・value省略 → 0（実績ゼロ）
//   日付行なし            → missing（欠測。0にしない）
//   指標自体なし          → not_acquired（未取得・対象外）
//   APIエラー             → fetch_failed
//   threshold             → below_threshold（閾値未満。実数に変換しない）

export const DAILY_METRICS = Object.freeze([
  'CALL_CLICKS', 'WEBSITE_CLICKS', 'BUSINESS_DIRECTION_REQUESTS', 'BUSINESS_BOOKINGS',
  'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', 'BUSINESS_IMPRESSIONS_DESKTOP_MAPS',
  'BUSINESS_IMPRESSIONS_MOBILE_SEARCH', 'BUSINESS_IMPRESSIONS_MOBILE_MAPS',
])

export const isoDate = (d) => `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`

export function eachDate(start, end) {
  const out = []
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10))
  return out
}

// response: { error?: {...} } | { multiDailyMetricTimeSeries: [{ dailyMetric, dailySubEntityType?, timeSeries:{datedValues:[...]}}] }
export function parseDailyMetric(response, metric, { start, end }) {
  if (response?.error) return { metric, status: 'fetch_failed', days: [] }
  const entry = (response?.multiDailyMetricTimeSeries ?? [])
    .flatMap((m) => m.dailyMetricTimeSeries ?? [m])
    .find((m) => m.dailyMetric === metric)
  if (!entry) return { metric, status: 'not_acquired', days: [] }
  const byDate = new Map()
  for (const row of entry.timeSeries?.datedValues ?? []) {
    if (!row?.date) continue
    // value省略のみ0。null・非数・負値・非整数文字列は不正値として取得済みにしない（欠測扱い）
    if (row.value === undefined) { byDate.set(isoDate(row.date), 0); continue }
    const n = typeof row.value === 'string' && /^\d+$/.test(row.value) ? Number(row.value) : (Number.isInteger(row.value) && row.value >= 0 ? row.value : NaN)
    byDate.set(isoDate(row.date), Number.isFinite(n) ? n : 'invalid')
  }
  const days = eachDate(start, end).map((date) => (
    byDate.has(date) && byDate.get(date) !== 'invalid' ? { date, state: 'value', value: byDate.get(date) }
      : { date, state: byDate.has(date) ? 'invalid' : 'missing', value: null }
  ))
  return { metric, status: 'ok', days }
}

// 月次検索語句。insightsValue は value か threshold のどちらか。
export function parseMonthlyKeywords(pages, { expectedPages = null } = {}) {
  const items = []
  let complete = true
  if (!Array.isArray(pages) || pages.length === 0) return { status: 'fetch_failed', items: [], complete: false }
  for (const page of pages) {
    if (page?.error) return { status: 'fetch_failed', items: [], complete: false }
    for (const k of page.searchKeywordsCounts ?? []) {
      const v = k.insightsValue ?? {}
      const okNum = (x) => (typeof x === 'string' && /^\d+$/.test(x)) || (Number.isInteger(x) && x >= 0)
      if (v.threshold !== undefined && okNum(v.threshold)) items.push({ keyword: k.searchKeyword, state: 'below_threshold', threshold: Number(v.threshold), value: null })
      else if (v.value !== undefined && okNum(v.value)) items.push({ keyword: k.searchKeyword, state: 'value', value: Number(v.value) })
      else items.push({ keyword: k.searchKeyword, state: 'not_acquired', value: null })
    }
  }
  const last = pages[pages.length - 1]
  if (last.nextPageToken) complete = false                                   // 最終ページに続きがある
  if (expectedPages !== null && pages.length < expectedPages) complete = false // ページ欠落
  return { status: 'ok', items, complete }
}
