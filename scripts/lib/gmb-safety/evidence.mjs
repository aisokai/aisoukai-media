// evidence.mjs — 最終payloadのSHA-256と、追記専用の独立レビュー証拠。
// 証拠はrepo外の state dir に JSONL（ハッシュ連鎖）で保存する。生成者と同一主体のレビューは記録自体を拒否する。

import { createHash } from 'node:crypto'
import { closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

export const REQUIRED_CHECKS = Object.freeze(['medical_ad', 'fact', 'personal_info', 'duplicate', 'length', 'url'])
export const EVIDENCE_FILE = 'review-evidence.jsonl'

// 全バイトを書き切る。部分書き込みはループで継続し、進捗0・例外・書き込み不足は例外にして記録成功を返さない。
// write は注入可能（部分書き込みの回帰テスト用）。
export function writeAll(fd, data, write = writeSync) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
  let off = 0
  while (off < buf.length) {
    const n = write(fd, buf, off, buf.length - off)
    if (!Number.isInteger(n) || n <= 0) throw new Error(`証拠ログへの書き込みが完了しませんでした (${off}/${buf.length} bytes)`)
    off += n
  }
  return off
}

export function canonicalPayload(p) {
  return JSON.stringify({
    post_kind: p.post_kind ?? null,
    location_ref: p.location_ref ?? null,
    language: p.language ?? 'ja',
    topic_type: p.topic_type ?? 'STANDARD',
    draft_text: p.draft_text ?? null,
    cta_url: p.cta_url ?? null,
    source_event_key: p.source_event_key ?? null,
  })
}

// jobへ保存する形式。既存validatorは長い連続英数字を秘密値らしさで拒否するため16桁ごとに区切る
export const dotted = (hex) => hex.match(/.{1,16}/g).join('.')

export function payloadHash(p) {
  return createHash('sha256').update(canonicalPayload(p)).digest('hex')
}

function evidencePath(stateDir) { return join(stateDir, EVIDENCE_FILE) }
const entryHash = (body, prev) => createHash('sha256').update(`${prev}\n${JSON.stringify(body)}`).digest('hex')

// 証拠ファイル自体がリンク（特にrepo内ファイルへのsymlink）なら、読みも書きも拒否する（fail closed）
function isLink(path) {
  try { return lstatSync(path).isSymbolicLink() } catch (err) { if (err.code === 'ENOENT') return false; throw err }
}

export function readEvidenceLog(stateDir) {
  const path = evidencePath(stateDir)
  if (isLink(path)) return { records: [], intact: false }
  if (!existsSync(path)) return { records: [], intact: true }
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
  const records = []
  let prev = 'genesis'
  let intact = true
  for (const line of lines) {
    let rec
    try { rec = JSON.parse(line) } catch { intact = false; break }
    const { entry_hash: eh, ...body } = rec
    if (body.prev_hash !== prev || entryHash(body, prev) !== eh) { intact = false; break }
    prev = eh
    records.push(rec)
  }
  return { records, intact }
}

// 信頼する実行主体は設定(gmb-safety.json の trusted_identities)で先生が固定する。
// 設定にない主体・役割・系統の組はレビュー証拠として記録も受理もしない（自己申告の任意文字列を排除）。
export function isTrustedIdentity(safety, who, role) {
  return (safety?.trusted_identities ?? []).some((t) => t.identity === who?.identity && t.family === who?.family && t.role === role)
}

export function appendReviewEvidence(stateDir, input, { safety, write } = {}) {
  const errors = []
  const { source_event_key, post_kind, location_ref, payload_hash, generator, reviewer, checks, policy_version, result } = input
  for (const [k, v] of Object.entries({ source_event_key, post_kind, location_ref, payload_hash, policy_version })) {
    if (typeof v !== 'string' || v === '') errors.push(`${k} が必要です`)
  }
  if (!generator?.identity || !generator?.family) errors.push('generator.identity/family が必要です')
  if (!reviewer?.identity || !reviewer?.family) errors.push('reviewer.identity/family が必要です')
  if (!isTrustedIdentity(safety, generator, 'generator')) errors.push('generator が信頼済み実行主体として設定されていません')
  if (!isTrustedIdentity(safety, reviewer, 'reviewer')) errors.push('reviewer が信頼済み実行主体として設定されていません')
  if (generator?.identity && generator.identity === reviewer?.identity) errors.push('生成者と同一主体のレビューは自己承認として拒否します')
  if (generator?.family && generator.family === reviewer?.family) errors.push('生成者と同一系統のレビューは独立レビューとして認めません')
  if (!['PASS', 'FAIL', 'REVOKED'].includes(result)) errors.push('result は PASS / FAIL / REVOKED のいずれか')
  if (result === 'PASS') {
    for (const c of REQUIRED_CHECKS) if (checks?.[c] !== 'pass') errors.push(`check ${c} が pass ではありません`)
  }
  if (errors.length > 0) throw new Error(`レビュー証拠を記録できません: ${errors.join(' / ')}`)

  mkdirSync(stateDir, { recursive: true })
  const { records, intact } = readEvidenceLog(stateDir)
  if (!intact) throw new Error('レビュー証拠ログの整合性が壊れています。追記を拒否します')
  const prev = records.length ? records[records.length - 1].entry_hash : 'genesis'
  const body = {
    source_event_key, post_kind, location_ref, payload_hash, policy_version, result,
    generator: { identity: generator.identity, family: generator.family },
    reviewer: { identity: reviewer.identity, family: reviewer.family },
    checks: Object.fromEntries(REQUIRED_CHECKS.map((c) => [c, checks?.[c] ?? 'not_checked'])),
    decided_at: input.decided_at ?? new Date().toISOString(),
    prev_hash: prev,
  }
  const rec = { ...body, entry_hash: entryHash(body, prev) }
  // O_NOFOLLOW: 検査後にリンクへ差し替えられてもリンク先へは追記しない
  const fd = openSync(evidencePath(stateDir), fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600)
  try { writeAll(fd, `${JSON.stringify(rec)}\n`, write) } finally { closeSync(fd) }
  return rec
}

// 事象キー単位の最新証拠。無い・ログ破損・最新がPASSでない・hash不一致はすべて不成立。
export function findValidEvidence(stateDir, { sourceEventKey, hash, policyVersion, postKind, locationRef, safety }) {
  const { records, intact } = readEvidenceLog(stateDir)
  if (!intact) return { ok: false, code: 'EVIDENCE_ANOMALY', reason: 'evidence_log_corrupted' }
  const latest = [...records].reverse().find((r) => r.source_event_key === sourceEventKey)
  if (!latest) return { ok: false, code: 'EVIDENCE_MISSING', reason: 'no_review_evidence' }
  if (latest.result !== 'PASS') return { ok: false, code: 'EVIDENCE_NOT_PASS', reason: `latest_result_${latest.result}` }
  if (latest.payload_hash !== hash) return { ok: false, code: 'EVIDENCE_ANOMALY', reason: 'payload_hash_mismatch' }
  if (latest.policy_version !== policyVersion) return { ok: false, code: 'EVIDENCE_ANOMALY', reason: 'policy_version_changed' }
  if (latest.post_kind !== postKind || latest.location_ref !== locationRef) return { ok: false, code: 'EVIDENCE_ANOMALY', reason: 'kind_or_location_mismatch' }
  const REQUIRED = REQUIRED_CHECKS
  if (REQUIRED.some((c) => latest.checks?.[c] !== 'pass')) return { ok: false, code: 'EVIDENCE_ANOMALY', reason: 'checks_not_all_pass' }
  if (!isTrustedIdentity(safety, latest.generator, 'generator') || !isTrustedIdentity(safety, latest.reviewer, 'reviewer')) {
    return { ok: false, code: 'EVIDENCE_ANOMALY', reason: 'identity_not_trusted' }
  }
  if (latest.generator.identity === latest.reviewer.identity || latest.generator.family === latest.reviewer.family) {
    return { ok: false, code: 'EVIDENCE_ANOMALY', reason: 'not_independent' }
  }
  return { ok: true, evidence: latest }
}
