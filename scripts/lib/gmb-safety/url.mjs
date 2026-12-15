// url.mjs — GMB専用の厳格なURL検証。公開ドメインは先生が確認・設定するまで空（fail closed）。
// 3段階（下書き生成時 / レビュー時 / 送信直前）で同じ関数を使う。

const RESERVED_SUFFIXES = ['.example', '.invalid', '.test', '.localhost', '.local', '.internal', '.lan']
const RESERVED_EXACT_ROOTS = ['example.com', 'example.net', 'example.org', 'localhost']
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,120}$/

function isIpLiteral(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || /^\[.*\]$/.test(host)
}

function isReservedHost(host) {
  if (isIpLiteral(host)) return true
  if (RESERVED_EXACT_ROOTS.some((r) => host === r || host.endsWith(`.${r}`))) return true
  if (RESERVED_SUFFIXES.some((s) => host.endsWith(s))) return true
  if (host.includes('example')) return true
  return false
}

export function validateGmbUrl(url, { approvedHosts = [] } = {}) {
  if (typeof url !== 'string' || url.trim() === '' || url !== url.trim()) return { ok: false, reason: 'url_missing_or_untrimmed' }
  if (!Array.isArray(approvedHosts) || approvedHosts.length === 0) return { ok: false, reason: 'approved_hosts_unset' }
  let parsed
  try { parsed = new URL(url) } catch { return { ok: false, reason: 'url_unparseable' } }
  if (parsed.protocol !== 'https:') return { ok: false, reason: 'not_https' }
  if (parsed.username || parsed.password) return { ok: false, reason: 'userinfo_forbidden' }
  if (parsed.port) return { ok: false, reason: 'port_forbidden' }
  if (parsed.hash) return { ok: false, reason: 'fragment_forbidden' }
  const host = parsed.hostname.toLowerCase()
  if (isReservedHost(host)) return { ok: false, reason: 'reserved_or_placeholder_host' }
  const approved = approvedHosts.map((h) => String(h).toLowerCase())
  // 承認リスト側に予約ホストが紛れていても通さない
  if (!approved.includes(host) || approved.some((h) => isReservedHost(h) && h === host)) {
    return { ok: false, reason: 'host_not_approved' }
  }
  return { ok: true, host }
}

export function isValidSlug(slug) { return typeof slug === 'string' && SLUG_RE.test(slug) }

// ブログ記事URLの唯一の生成口。canonicalHost は approvedHosts に含まれる値のみ。
export function buildArticleUrl({ slug, canonicalHost, approvedHosts }) {
  if (!isValidSlug(slug)) throw new Error('記事slugが不正です')
  if (typeof canonicalHost !== 'string' || canonicalHost === '') throw new Error('公開ドメイン(canonical_host)が未設定です。先生の確認後に設定されます')
  const url = `https://${canonicalHost.toLowerCase()}/blog/${slug}`
  const check = validateGmbUrl(url, { approvedHosts })
  if (!check.ok) throw new Error(`記事URLが検証に通りません: ${check.reason}`)
  return url
}

export function extractUrls(text) {
  if (typeof text !== 'string') return []
  // http(s)に限らず、任意スキーム(ftp/javascript/data/mailto/tel)・www始まりも「URL」とみなして共通検証にかける
  return text.match(/\b(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|tel:|javascript:|data:|www\.)[^\s)）」』]*/gi) ?? []
}

// 本文中のURLはCTA URLと完全一致するものだけ許可する（同一の確定URLから生成）
export function checkBodyUrls({ draftText, ctaUrl }) {
  const urls = extractUrls(draftText)
  if (urls.some((u) => u !== ctaUrl)) return { ok: false, reason: 'body_url_differs_from_cta' }
  return { ok: true }
}
