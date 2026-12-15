// state-dir.mjs — 自前の証拠・送信試行記録の置き場（repo外・アクセス制限）。未設定ならfail closed。
import { chmodSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

export function resolveStateDir(env = process.env) {
  const dir = env.GMB_STATE_DIR
  if (!dir) throw new Error('GMB_STATE_DIR が未設定です（repo外の限定領域を指定してください）。送信は停止します')
  return assertStateDir(dir)
}

export function assertStateDir(dir) {
  const abs = resolve(dir)
  if (abs === REPO_ROOT || abs.startsWith(REPO_ROOT + sep)) {
    throw new Error('state dir は repo の外に置く必要があります')
  }
  mkdirSync(abs, { recursive: true, mode: 0o700 })
  try { chmodSync(abs, 0o700) } catch { /* 権限変更不可でも続行せず後続検査 */ }
  return realpathSync(abs)
}

export const stateSub = (stateDir, name) => {
  const p = join(stateDir, name)
  mkdirSync(p, { recursive: true, mode: 0o700 })
  return p
}
