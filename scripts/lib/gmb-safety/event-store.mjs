// event-store.mjs — 元イベント一意キー・排他・原子的な状態更新・応答不明時の照合待ち。
// 状態更新は連番ファイルの O_EXCL 作成によるCAS（ロック不要・削除なし）。
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateSub } from './state-dir.mjs'

export const EVENT_STATES = Object.freeze([
  'reserved', 'sending', 'accepted_readback_pending', 'confirmed',
  'denied', 'reconcile_required', 'unconfirmed', 'post_rejected',
])
// 許可遷移（これ以外は拒否）。reconcile_required / denied / unconfirmed / post_rejected / confirmed は終端。
// 終端からの復帰は先生の照合後の別手続き（本第1段階では実装しない）。
const TRANSITIONS = Object.freeze({
  reserved: ['sending', 'denied'],
  sending: ['accepted_readback_pending', 'denied', 'reconcile_required', 'unconfirmed'],
  accepted_readback_pending: ['accepted_readback_pending', 'confirmed', 'post_rejected', 'unconfirmed'],
  confirmed: [], denied: [], reconcile_required: [], unconfirmed: [], post_rejected: [],
})

// 本文由来でないイベントキー。文章変更で新しい投稿権は発生しない。
export function buildEventKey({ kind, locationRef, slug, month, eventRef }) {
  const need = (v, n) => { if (typeof v !== 'string' || v === '') throw new Error(`イベントキーに ${n} が必要です`) }
  need(locationRef, 'locationRef')
  if (kind === 'blog_summary') { need(slug, 'slug'); return `gmb|${locationRef}|blog|${slug}|first-publish` } // 記事ごとに初回公開イベントは1つだけ
  if (kind === 'monthly_notice') {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? '')) throw new Error('monthly_notice には YYYY-MM の対象年月が必要です')
    return `gmb|${locationRef}|monthly_notice|${month}`
  }
  need(eventRef, 'eventRef')
  return `gmb|${locationRef}|${kind}|${eventRef}`
}

// 1イベント = 連番ファイル <hash>.<seq>.json（追記のみ・削除なし）。
// 新しい連番ファイルは O_EXCL(wx) で作るため、同じ連番を作れる実行主体は1つだけ（原子的なCAS）。
const hashOf = (key) => createHash('sha256').update(key).digest('hex')
export const eventRef = (key) => hashOf(key).match(/.{1,16}/g).join('.') // jobへ保存する不透明な参照（投稿リソース名は保存しない）
const seqFile = (dir, h, n) => join(dir, `${h}.${String(n).padStart(4, '0')}.json`)
const nowIso = () => new Date().toISOString()

function latestSeq(dir, h) {
  const re = new RegExp(`^${h}\\.(\\d{4})\\.json$`)
  let max = 0
  for (const f of readdirSync(dir)) {
    const m = f.match(re)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return max
}

export function reserveEvent(stateDir, key, meta = {}) {
  const dir = stateSub(stateDir, 'events')
  const rec = { event_key: key, state: 'reserved', history: [{ state: 'reserved', at: nowIso() }], ...meta }
  try {
    writeFileSync(seqFile(dir, hashOf(key), 1), `${JSON.stringify(rec)}\n`, { flag: 'wx', mode: 0o600 })
    return { ok: true, record: rec }
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
    return { ok: false, reason: 'already_reserved', state: readEvent(stateDir, key)?.state ?? 'unknown' }
  }
}

export function readEvent(stateDir, key) {
  const dir = stateSub(stateDir, 'events')
  const h = hashOf(key)
  const n = latestSeq(dir, h)
  if (n === 0) return null
  try { return JSON.parse(readFileSync(seqFile(dir, h, n), 'utf8')) } catch { return { event_key: key, state: 'reconcile_required', corrupted: true } }
}

export function updateEvent(stateDir, key, from, to, extra = {}) {
  if (!(TRANSITIONS[from] ?? []).includes(to)) throw new Error(`イベント状態遷移が表にありません: ${from} → ${to}`)
  const dir = stateSub(stateDir, 'events')
  const h = hashOf(key)
  const n = latestSeq(dir, h)
  const cur = readEvent(stateDir, key)
  if (!cur || cur.state !== from) return { ok: false, reason: 'state_mismatch', state: cur?.state ?? null }
  const next = { ...cur, ...extra, state: to, history: [...cur.history, { state: to, at: nowIso() }] }
  try {
    writeFileSync(seqFile(dir, h, n + 1), `${JSON.stringify(next)}\n`, { flag: 'wx', mode: 0o600 })
  } catch (err) {
    if (err.code === 'EEXIST') return { ok: false, reason: 'conflict' } // 同時更新: 負けた側は何もしない
    throw err
  }
  return { ok: true, record: next }
}

export function listEvents(stateDir, state = null) {
  const dir = stateSub(stateDir, 'events')
  const hashes = new Set(readdirSync(dir).map((f) => f.match(/^([0-9a-f]{64})\.\d{4}\.json$/)?.[1]).filter(Boolean))
  const out = []
  for (const h of hashes) {
    const n = latestSeq(dir, h)
    try { out.push(JSON.parse(readFileSync(seqFile(dir, h, n), 'utf8'))) } catch { out.push({ event_key: `corrupted:${h}`, state: 'reconcile_required', corrupted: true, history: [{ at: nowIso() }] }) }
  }
  return out.filter((r) => !state || r.state === state)
}

// 送信中のまま残った記録（送信直前・直後・応答保存前の停止）→ 照合待ち。再送はしない。
export function markInterruptedSends(stateDir, { olderThanMs = 0, now = Date.now() } = {}) {
  const hit = []
  for (const r of listEvents(stateDir, 'sending')) {
    const at = Date.parse(r.history[r.history.length - 1].at)
    if (now - at >= olderThanMs) {
      const res = updateEvent(stateDir, r.event_key, 'sending', 'reconcile_required', { note: 'interrupted_in_sending' })
      if (res.ok) hit.push(r.event_key)
    }
  }
  return hit
}

// 投稿リソース名は読み戻しに必要な最小限だけ、イベント履歴とは別ファイルに保持期限つきで置く。
// 履歴(連番ファイル)には含めない。終端状態・期限後は null で上書き（削除ではなく無効化）。
// 通常ファイル(リンクでない)だけを読み書き対象にする（個別ファイルのsymlink経由でrepo内等へ書き込めない）
const isRegular = (f) => { try { const st = lstatSync(f); return st.isFile() && !st.isSymbolicLink() } catch { return false } }
const nameFile = (stateDir, key) => join(stateSub(stateDir, 'names'), `${createHash('sha256').update(key).digest('hex')}.json`)
export const POST_NAME_RETENTION_MS = 25 * 3600_000

export function putPostName(stateDir, key, postName, now = Date.now()) {
  const nf = nameFile(stateDir, key)
  if (existsSync(nf) && !isRegular(nf)) throw new Error('投稿名の保存先が通常ファイルではありません')
  writeFileSync(nf, `${JSON.stringify({ post_name: postName, retain_until: new Date(now + POST_NAME_RETENTION_MS).toISOString() })}\n`, { flag: 'wx', mode: 0o600 })
}

export function getPostName(stateDir, key, now = Date.now()) {
  const f = nameFile(stateDir, key)
  if (!existsSync(f) || !isRegular(f)) return null
  try {
    const r = JSON.parse(readFileSync(f, 'utf8'))
    if (!r.post_name) return null
    if (Date.parse(r.retain_until) < now) { redactPostName(stateDir, key); return null } // 期限切れは読み出し時にも無効化
    return r.post_name
  } catch { return null }
}

export function redactPostName(stateDir, key) {
  const f = nameFile(stateDir, key)
  if (existsSync(f) && isRegular(f)) writeFileSync(f, `${JSON.stringify({ post_name: null, redacted_at: new Date().toISOString() })}\n`, { mode: 0o600 })
}

// 保持期限を過ぎた名前を無効化する（読み戻し打ち切り後の保存制限）
export function redactExpiredPostNames(stateDir, now = Date.now()) {
  const dir = stateSub(stateDir, 'names')
  let n = 0
  for (const f of readdirSync(dir)) {
    if (!isRegular(join(dir, f))) continue // リンク・非通常ファイルは触らない
    try {
      const r = JSON.parse(readFileSync(join(dir, f), 'utf8'))
      if (r.post_name && Date.parse(r.retain_until) < now) { writeFileSync(join(dir, f), `${JSON.stringify({ post_name: null, redacted_at: new Date(now).toISOString() })}\n`, { mode: 0o600 }); n += 1 }
    } catch { /* 破損は無視（再利用されない） */ }
  }
  return n
}
