// report.mjs — 週次（簡易）・月次（詳細）の行動中心報告。ローカル閲覧用のMarkdown/HTMLを文字列で返す。
// 電話クリックを予約・来院・電話成立と表現しない。欠測があれば取得日数・欠測日数を表示し増減率は出さない。
import { aggregate, compare, dailyAverage, monthlyRanges, summarizeKeywords, weeklyRanges } from './metrics.mjs'
import { parseDailyMetric } from './parse.mjs'

export const PRIMARY = Object.freeze([
  ['CALL_CLICKS', '電話ボタンのクリック'], ['WEBSITE_CLICKS', 'ウェブサイトのクリック'], ['BUSINESS_DIRECTION_REQUESTS', '経路のリクエスト'],
])
export const CONDITIONAL = Object.freeze([['BUSINESS_BOOKINGS', 'Google経由の予約実績']])
export const AUX = Object.freeze([
  ['BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', '表示(PC検索)'], ['BUSINESS_IMPRESSIONS_DESKTOP_MAPS', '表示(PCマップ)'],
  ['BUSINESS_IMPRESSIONS_MOBILE_SEARCH', '表示(モバイル検索)'], ['BUSINESS_IMPRESSIONS_MOBILE_MAPS', '表示(モバイルマップ)'],
])
export const FORBIDDEN_WORDING = Object.freeze(['電話成立', '来院数', '予約の電話', '予約につながった電話'])

const pct = (r) => `${(r * 100).toFixed(1)}%`
const REASONS = Object.freeze({
  incomplete_data: '欠測あり（増減率は掲載しません）', prev_zero: '前期間が0（増減率は算出しません）',
  not_acquired: '未取得・対象外', fetch_failed: '取得失敗', all_missing: '全日欠測（0ではありません）',
})

function row(label, cur, prev, { avg = false } = {}) {
  const c = compare(cur, prev)
  const val = cur.status === 'ok' ? `${cur.sum}` : (REASONS[cur.status] ?? cur.status)
  const covOf = (a) => `取得${a.observedDays}/${a.totalDays}日 欠測${a.missingDays}日`
  const cov = `${covOf(cur)} / 前期 ${covOf(prev)}`
  const prevVal = prev.status === 'ok' ? `${prev.sum}` : (REASONS[prev.status] ?? prev.status)
  const change = c.rate === null ? (REASONS[c.reason] ?? c.reason) : pct(c.rate)
  const a = avg ? ` / 日平均 ${dailyAverage(cur)?.toFixed(1) ?? '—'}（前期 ${dailyAverage(prev)?.toFixed(1) ?? '—'}）` : ''
  return { label, val, prevVal, change, cov, a }
}

export function buildReport({ kind, asOf, data, keywords = null, mode = 'completed', operations = null }) {
  if (!['weekly', 'monthly'].includes(kind)) throw new Error('kind は weekly / monthly')
  const { cur, prev } = kind === 'weekly' ? weeklyRanges(asOf) : monthlyRanges(asOf, { mode })
  const avg = kind === 'monthly'
  const mk = (metric) => {
    const resp = data[metric]
    const c = aggregate(parseDailyMetric(resp?.cur ?? { error: true }, metric, cur), cur)
    const p = aggregate(parseDailyMetric(resp?.prev ?? { error: true }, metric, prev), prev)
    return { c, p }
  }
  const sections = [['主指標', PRIMARY], ['条件付き主指標', CONDITIONAL], ['補助指標', AUX]]
  const lines = [`# GMB ${kind === 'weekly' ? '週次（簡易）' : '月次（詳細）'}報告（ダミーデータ試作）`, '',
    `基準日: ${asOf} / 対象期間: ${cur.start}〜${cur.end} / 比較期間: ${prev.start}〜${prev.end}${mode === 'mtd' && kind === 'monthly' ? '（月途中: 前月と同じ日数にそろえて比較）' : ''}`, '']
  const table = []
  for (const [title, list] of sections) {
    lines.push(`## ${title}`, '')
    for (const [metric, label] of list) {
      if (metric === 'BUSINESS_BOOKINGS' && (data[metric] === undefined)) { lines.push(`- ${label}: 取得できないため掲載しません（未取得・対象外）`); continue }
      const { c, p } = mk(metric)
      const r = row(label, c, p, { avg })
      table.push(r)
      lines.push(`- ${r.label}: 今期 ${r.val}${r.a}（${r.cov}） / 前期 ${r.prevVal} / 増減 ${r.change}`)
    }
    lines.push('')
  }
  if (kind === 'monthly' && keywords) {
    const k = summarizeKeywords(keywords)
    lines.push('## 検索語句（補助）', '')
    if (k.status !== 'ok') lines.push(`- ${REASONS[k.status] ?? k.status}`)
    else {
      if (k.ranking) k.ranking.forEach((i, n) => lines.push(`${n + 1}. ${i.keyword}: ${i.value}`))
      else lines.push(`- ${k.partialNote}`)
      lines.push(`- 閾値未満の語句: ${k.belowThresholdCount}件（実数には換算しません）`)
    }
    lines.push('')
  }
  if (operations) {
    lines.push('## 運用品質', '', `- 投稿試行 ${operations.attempts} / LIVE ${operations.live} / REJECTED ${operations.rejected} / 公開未確認 ${operations.unconfirmed} / 停止 ${operations.stopped}`,
      '- 投稿本数と行動指標は並べて表示するだけで、投稿が行動を増やしたという因果関係は示しません。', '')
  }
  lines.push('---', '注: 電話ボタンのクリックは電話の成立・予約・来院を意味しません。本報告はダミーデータによる試作で、外部通知は行いません。')
  const markdown = lines.join('\n')
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const html = `<!doctype html><meta charset="utf-8"><title>GMB ${kind}報告(ダミー)</title><pre style="font-family:system-ui;white-space:pre-wrap">${esc(markdown)}</pre>`
  return { markdown, html, ranges: { cur, prev } }
}

// API要求の運用記録（値を含めない）。保存はしない: 呼び出し側が受け取る。
export function makeRequestLogEntry({ metrics, start, end, ok }) {
  return { requested_at: new Date().toISOString(), metrics: [...metrics], start, end, ok: Boolean(ok) }
}
