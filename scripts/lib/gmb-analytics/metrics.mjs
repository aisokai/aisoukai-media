// metrics.mjs — 集計・比較・threshold判定。欠測を0にしない。
import { eachDate } from './parse.mjs'

export function aggregate(parsed, { start, end }) {
  const want = new Set(eachDate(start, end))
  if (parsed.status === 'fetch_failed') return { status: 'fetch_failed', sum: null, observedDays: 0, missingDays: want.size, totalDays: want.size, complete: false }
  if (parsed.status === 'not_acquired') return { status: 'not_acquired', sum: null, observedDays: 0, missingDays: want.size, totalDays: want.size, complete: false }
  const inRange = parsed.days.filter((d) => want.has(d.date))
  const observed = inRange.filter((d) => d.state === 'value')
  const missing = want.size - observed.length
  if (observed.length === 0) return { status: 'all_missing', sum: null, observedDays: 0, missingDays: want.size, totalDays: want.size, complete: false }
  return {
    status: 'ok', sum: observed.reduce((a, d) => a + d.value, 0), observedDays: observed.length,
    missingDays: missing, totalDays: want.size, complete: missing === 0,
  }
}

// 不完全な増減率は出さない。前期間0は算出しない。
export function compare(cur, prev) {
  if (cur.status !== 'ok' || prev.status !== 'ok') return { rate: null, reason: cur.status !== 'ok' ? cur.status : prev.status }
  if (!cur.complete || !prev.complete) return { rate: null, reason: 'incomplete_data' }
  if (prev.sum === 0) return { rate: null, reason: 'prev_zero' }
  return { rate: (cur.sum - prev.sum) / prev.sum, reason: null }
}

const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
const monthStart = (iso) => `${iso.slice(0, 7)}-01`
const lastDayOf = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate()

// 週次: 基準日(asOf)の前日までに完了した7日間と、その直前7日間
export function weeklyRanges(asOf) {
  const curEnd = addDays(asOf, -1)
  return { cur: { start: addDays(curEnd, -6), end: curEnd }, prev: { start: addDays(curEnd, -13), end: addDays(curEnd, -7) } }
}

// 月次: 完了月と前月。月途中なら前月の同じ経過日数と比較
export function monthlyRanges(asOf, { mode = 'completed' } = {}) {
  const [y, m] = asOf.slice(0, 7).split('-').map(Number)
  if (mode === 'completed') {
    const cy = m === 1 ? y - 1 : y; const cm = m === 1 ? 12 : m - 1
    const py = cm === 1 ? cy - 1 : cy; const pm = cm === 1 ? 12 : cm - 1
    const cur = { start: `${cy}-${String(cm).padStart(2, '0')}-01`, end: `${cy}-${String(cm).padStart(2, '0')}-${lastDayOf(cy, cm)}` }
    const prev = { start: `${py}-${String(pm).padStart(2, '0')}-01`, end: `${py}-${String(pm).padStart(2, '0')}-${lastDayOf(py, pm)}` }
    return { cur, prev }
  }
  // month-to-date（前日まで）。前月が短い場合は両期間を同じ日数にそろえて比較する（日数差による誤った増減を避ける）
  const elapsed = Number(asOf.slice(8)) - 1
  if (elapsed < 1) throw new Error('月途中比較には1日以上の経過が必要です')
  const py = m === 1 ? y - 1 : y; const pm = m === 1 ? 12 : m - 1
  const days = Math.min(elapsed, lastDayOf(py, pm))
  return {
    cur: { start: monthStart(asOf), end: addDays(monthStart(asOf), days - 1) },
    prev: { start: `${py}-${String(pm).padStart(2, '0')}-01`, end: `${py}-${String(pm).padStart(2, '0')}-${String(days).padStart(2, '0')}` },
  }
}

export const dailyAverage = (agg) => (agg.status === 'ok' && agg.observedDays > 0 ? agg.sum / agg.observedDays : null)

// 検索語句: thresholdは実数にしない。ページ欠落時は順位を出さない。
export function summarizeKeywords(parsed, { top = 5 } = {}) {
  if (parsed.status !== 'ok') return { status: parsed.status, ranking: null, belowThresholdCount: 0 }
  const valued = parsed.items.filter((i) => i.state === 'value').sort((a, b) => b.value - a.value)
  return {
    status: 'ok', complete: parsed.complete,
    ranking: parsed.complete ? valued.slice(0, top) : null, // 部分取得は順位を掲載しない
    partialNote: parsed.complete ? null : 'ページ欠落または続きあり: 順位は掲載しません',
    belowThresholdCount: parsed.items.filter((i) => i.state === 'below_threshold').length,
    notAcquiredCount: parsed.items.filter((i) => i.state === 'not_acquired').length,
  }
}
