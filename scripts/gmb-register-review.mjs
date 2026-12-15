#!/usr/bin/env node
// 独立レビュー証拠の登録（追記専用・ハッシュ連鎖）。実API・通信は一切しない。
// 下書きJSONから最終payloadを再構築してSHA-256を再計算し、下書きに保存されたハッシュと一致する場合だけ記録する。
// 生成者・レビュー者は config/gmb-safety.json の trusted_identities に設定された組だけ。
// 自己承認（同一identity/同一系統）・未設定主体・未合格チェックは appendReviewEvidence が拒否する。
// 注意: 実行主体の暗号的認証は第1段階の範囲外。identity は呼び出し側の申告で、設定済みの組との照合のみ行う。
//
// 使い方:
//   GMB_STATE_DIR=<repo外> node scripts/gmb-register-review.mjs --draft <下書きJSON> \
//     --generator <identity>:<family> --reviewer <identity>:<family> --result PASS|FAIL|REVOKED \
//     [--checks medical_ad,fact,personal_info,duplicate,length,url（pass にする項目。PASS には全6項目が必須）] [--dry-run: 形式確認のみ・記録しない]
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { loadSafetyConfig } from './lib/gmb-safety/guard.mjs'
import { REQUIRED_CHECKS, appendReviewEvidence, payloadHash } from './lib/gmb-safety/evidence.mjs'
import { resolveStateDir } from './lib/gmb-safety/state-dir.mjs'

export function payloadFromDraft(draft) {
  return {
    post_kind: draft.post_kind ?? null, location_ref: draft.location_ref ?? null, language: draft.language ?? 'ja', topic_type: 'STANDARD',
    draft_text: draft.draft_text ?? null, cta_url: draft.cta_url ?? null, source_event_key: draft.source_event_key ?? null,
  }
}

function parseWho(v, label) {
  const [identity, family] = String(v ?? '').split(':')
  if (!identity || !family) throw new Error(`${label} は <identity>:<family> の形式で指定してください`)
  return { identity, family }
}

export function registerReview({ draft, generator, reviewer, result, passChecks = [], stateDir, safety, write }) {
  const payload = payloadFromDraft(draft)
  const hash = payloadHash(payload)
  if (draft.payload_hash && draft.payload_hash !== hash) throw new Error('下書きの内容が生成時のハッシュと一致しません（改変の疑い）。レビュー証拠は記録しません')
  const checks = Object.fromEntries(REQUIRED_CHECKS.map((c) => [c, passChecks.includes(c) ? 'pass' : 'not_checked']))
  const input = {
    source_event_key: payload.source_event_key, post_kind: payload.post_kind, location_ref: payload.location_ref, payload_hash: hash,
    generator, reviewer, checks, policy_version: safety?.policy_version, result,
  }
  return appendReviewEvidence(stateDir, input, { safety, write })
}

function arg(name) { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined }

function main() {
  const draftPath = arg('draft')
  if (!draftPath) throw new Error('--draft <下書きJSON> が必要です')
  const dryRun = process.argv.includes('--dry-run')
  const draft = JSON.parse(readFileSync(draftPath, 'utf8'))
  const passChecks = (arg('checks') ?? '').split(',').filter(Boolean)
  const stateDir = resolveStateDir(process.env, { readOnly: dryRun })
  if (dryRun) {
    parseWho(arg('generator'), '--generator'); parseWho(arg('reviewer'), '--reviewer')
    console.log('[dry-run] 記録しません。ハッシュ:', payloadHash(payloadFromDraft(draft)).slice(0, 16) + '…')
    return
  }
  const rec = registerReview({
    draft, generator: parseWho(arg('generator'), '--generator'), reviewer: parseWho(arg('reviewer'), '--reviewer'),
    result: arg('result'), passChecks, stateDir, safety: loadSafetyConfig(),
  })
  console.log(`✅ レビュー証拠を記録しました: ${rec.result} (${rec.source_event_key})`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main() } catch (e) { console.error(`❌ ${e.message}`); process.exit(1) }
}
