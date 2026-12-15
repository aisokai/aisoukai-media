// dummy-client.mjs — ダミーデータのみを返す偽クライアント。ネットワークも認証情報も使わない。
// 決定的（シード固定）。実装の差し替え先は将来の実クライアントだが、本ファイルは実API接続を持たない。
import { eachDate } from './parse.mjs'

const dateParts = (iso) => { const [year, month, day] = iso.split('-').map(Number); return { year, month, day } }

export function makeDummyDailyResponse({ start, end, metrics, omitValueOn = [], missingOn = [], absentMetrics = [], base = 10 }) {
  const dailyMetricTimeSeries = []
  metrics.forEach((metric, mi) => {
    if (absentMetrics.includes(metric)) return
    const datedValues = []
    eachDate(start, end).forEach((iso, i) => {
      if (missingOn.includes(`${metric}@${iso}`) || missingOn.includes(iso)) return // 日付行なし = 欠測
      if (omitValueOn.includes(`${metric}@${iso}`) || omitValueOn.includes(iso)) { datedValues.push({ date: dateParts(iso) }); return } // value省略 = 0
      datedValues.push({ date: dateParts(iso), value: String(base + ((i * 7 + mi * 3) % 5)) })
    })
    dailyMetricTimeSeries.push({ dailyMetric: metric, timeSeries: { datedValues } })
  })
  return { multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries }] }
}

export const dummyKeywordPages = ({ pages = 2, partial = false } = {}) => {
  const out = []
  for (let p = 0; p < pages; p += 1) {
    out.push({
      searchKeywordsCounts: [
        { searchKeyword: `ダミー語${p}-A`, insightsValue: { value: String(50 - p * 10) } },
        { searchKeyword: `ダミー語${p}-B`, insightsValue: { threshold: '15' } },
      ],
      ...(p === pages - 1 && partial ? { nextPageToken: 'dummy-next' } : {}),
    })
  }
  return out
}
