// 系统源的生命周期管理：装一次自动配好，卸载自动还原。
// 关键点：只认「自己配的」——state 里记着是谁改的，别把我们没动过的配置还原掉。
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const BACKUP = '/root/.mirror-backup'
const STATE = `${BACKUP}/state.json`
const APT_SRC = '/etc/apt/sources.list.d/ubuntu.sources'
const APT_SRC_ALT = '/etc/apt/sources.list'
const PIP_CONF = '/etc/pip.conf'

export function aptFile() {
  return existsSync(APT_SRC) ? APT_SRC : APT_SRC_ALT
}

export function readState() {
  try {
    return JSON.parse(readFileSync(STATE, 'utf8'))
  } catch {
    return null
  }
}

export function writeState(obj) {
  mkdirSync(BACKUP, { recursive: true })
  writeFileSync(STATE, JSON.stringify(obj, null, 2))
}

/** 只在第一次改之前留原始备份；已经存在就不覆盖（避免把已改过的当原始）。 */
export function backupOnce() {
  mkdirSync(BACKUP, { recursive: true })
  const made = []
  const pairs = [
    [aptFile(), `${BACKUP}/ubuntu.sources.orig`],
    [PIP_CONF, `${BACKUP}/pip.conf.orig`],
  ]
  for (const [src, dst] of pairs) {
    if (existsSync(src) && !existsSync(dst)) {
      copyFileSync(src, dst)
      made.push(dst)
    }
  }
  return made
}

/** 还原成原始配置。返回还原了几个文件。 */
export function restore() {
  let n = 0
  const pairs = [
    [`${BACKUP}/ubuntu.sources.orig`, aptFile()],
    [`${BACKUP}/pip.conf.orig`, PIP_CONF],
  ]
  for (const [src, dst] of pairs) {
    if (!existsSync(src)) continue
    try {
      copyFileSync(src, dst)
      n++
    } catch {}
  }
  return n
}

/** 当前实时状态，面板和命令行都用它。 */
let npmCache = null
let npmCachedAt = 0
function npmRegistry() {
  const now = Date.now()
  if (npmCache !== null && now - npmCachedAt < 60_000) return npmCache
  try {
    npmCache = execFileSync('npm', ['config', 'get', 'registry'], { encoding: 'utf8' }).trim()
  } catch {
    npmCache = npmCache || '(未知)'
  }
  npmCachedAt = now
  return npmCache
}

export function snapshot() {
  const st = readState()
  const apt = [...readFileSync(aptFile(), 'utf8').matchAll(/^URIs:\s*(\S+)/gm)].map((m) => m[1])
  const pipf = existsSync(PIP_CONF) ? readFileSync(PIP_CONF, 'utf8') : ''
  const pip = (/index-url\s*=\s*(\S+)/.exec(pipf) || [])[1] || '(未配置)'
  const npm = npmRegistry()
  return {
    owner: st?.owner || null,
    configuredAt: st?.configuredAt || null,
    apt: [...new Set(apt)],
    pip,
    npm,
    hasBackup: existsSync(`${BACKUP}/ubuntu.sources.orig`),
  }
}

export const source = {
  aptFile,
  readState,
  writeState,
  backupOnce,
  restore,
  snapshot,
}
