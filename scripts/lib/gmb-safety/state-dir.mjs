// state-dir.mjs — 自前の証拠・送信試行記録の置き場（repo外・アクセス制限）。未設定・不適合ならfail closed。
import { chmodSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'))
const inside = (p) => p === REPO_ROOT || p.startsWith(REPO_ROOT + sep)

export function resolveStateDir(env = process.env, opts = {}) {
  const dir = env.GMB_STATE_DIR
  if (!dir) throw new Error('GMB_STATE_DIR が未設定です（repo外の限定領域を指定してください）。送信は停止します')
  return assertStateDir(dir, opts)
}

// readOnly(dry-run): 既存ディレクトリの権限は変更せず、権限検査も行わない（読み取りのみに使う）。通常実行は従来どおり0700を強制
export function assertStateDir(dir, { readOnly = false } = {}) {
  const abs = resolve(dir)
  // 作成前: 既存の最も近い祖先の実体パスで境界判定（symlink経由のrepo内部指定を作成前に拒否）
  let probe = abs
  while (!existsSync(probe)) probe = dirname(probe)
  if (inside(realpathSync(probe)) || inside(abs)) throw new Error('state dir は repo の外に置く必要があります')
  mkdirSync(abs, { recursive: true, mode: 0o700 })
  const real = realpathSync(abs)
  if (inside(real)) throw new Error('state dir の実体が repo 内です')
  if (readOnly) return real
  chmodSync(real, 0o700) // 失敗は例外のまま停止
  if ((statSync(real).mode & 0o077) !== 0) throw new Error('state dir の権限が制限されていません (0700 が必要)')
  return real
}

export const stateSub = (stateDir, name) => {
  const p = join(stateDir, name)
  mkdirSync(p, { recursive: true, mode: 0o700 })
  const real = realpathSync(p)
  // 配下ディレクトリがリンクで state dir の外(特にrepo内)を指していないこと
  if (inside(real) || (real !== join(realpathSync(stateDir), name))) throw new Error('state dir 配下の実体が想定の場所ではありません')
  return p
}
