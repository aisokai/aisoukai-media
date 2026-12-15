// stop.mjs — GMB専用緊急停止。flag(gmb_emergency_stop) または state dir の GMB_STOP ファイルで停止。
// 停止ファイルには理由コードと時刻だけを書く（実値・本文・ID・認証情報は書かない）。
// 解除は先生のみ（AIは停止ファイルを削除しない）。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const STOP_CODES = Object.freeze([
  'AUTH_ERROR', 'LOCATION_MISMATCH', 'EVIDENCE_ANOMALY', 'SEND_OUTCOME_UNKNOWN',
  'POST_REJECTED', 'READBACK_UNCONFIRMED', 'GUARD_BLOCK_CRITICAL',
])
const stopPath = (stateDir) => join(stateDir, 'GMB_STOP')

export function isGmbStopped({ config, stateDir }) {
  if (!config || !config.flags) return { stopped: true, reason: 'config_missing' }
  if (config.flags.gmb_emergency_stop === true) return { stopped: true, reason: 'flag_gmb_emergency_stop' }
  if (!stateDir) return { stopped: true, reason: 'state_dir_missing' }
  if (existsSync(stopPath(stateDir))) {
    let code = 'UNKNOWN'
    try { code = JSON.parse(readFileSync(stopPath(stateDir), 'utf8')).code } catch { /* 破損でも停止扱い */ }
    return { stopped: true, reason: `stop_file:${code}` }
  }
  return { stopped: false, reason: null }
}

export function triggerGmbStop(stateDir, code) {
  const safe = STOP_CODES.includes(code) ? code : 'GUARD_BLOCK_CRITICAL'
  // flag 'wx': 先行停止の理由コードを上書きしない。理由コードごとの記録も別に残す（先行停止があっても各理由を判定できる）
  for (const path of [stopPath(stateDir), `${stopPath(stateDir)}.${safe}`]) {
    try {
      writeFileSync(path, `${JSON.stringify({ code: safe, at: new Date().toISOString() })}\n`, { flag: 'wx' })
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
    }
  }
  return safe
}

export function hasStopCode(stateDir, code) {
  if (existsSync(`${stopPath(stateDir)}.${code}`)) return true
  // 旧形式(理由別ファイルなし)の主停止ファイルに書かれた理由コードも認める
  try { return JSON.parse(readFileSync(stopPath(stateDir), 'utf8')).code === code } catch { return false }
}
