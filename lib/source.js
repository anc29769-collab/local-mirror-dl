// 系统源的生命周期管理：装一次自动配好，卸载自动还原。
// 关键点：只认「自己配的」——state 里记着是谁改的，别把我们没动过的配置还原掉。
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'

// 测试用：改这个环境变量，全套路徑（含备份）都落在临时目录，不碰真机
export const BACKUP = process.env.MIRROR_BACKUP || '/root/.mirror-backup'
const STATE = `${BACKUP}/state.json`
const APT_ENV = process.env.MIRROR_APT_FILE || ''
const APT_SRC = APT_ENV || '/etc/apt/sources.list.d/ubuntu.sources'
const APT_SRC_ALT = '/etc/apt/sources.list'
export const PIP_CONF = process.env.MIRROR_PIP_FILE || '/etc/pip.conf'
// 测试能改路径，别动真机配置
export const NPMRC = process.env.MIRROR_NPMRC || `${homedir()}/.npmrc`
const NPMRC_CHAIN = [NPMRC, '/etc/npmrc', '/usr/local/etc/npmrc', '/usr/etc/npmrc']

export function aptFile() {
  if (APT_ENV) return APT_ENV
  return existsSync(APT_SRC) ? APT_SRC : APT_SRC_ALT
}

export function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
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
    [NPMRC, `${BACKUP}/npmrc.orig`],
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
  const st = readState()
  let n = 0
  const pairs = [
    [`${BACKUP}/ubuntu.sources.orig`, aptFile()],
    [`${BACKUP}/pip.conf.orig`, PIP_CONF],
  ]
  if (st?.written?.npm !== undefined) pairs.push([`${BACKUP}/npmrc.orig`, NPMRC])
  for (const [src, dst] of pairs) {
    if (!existsSync(src)) continue
    try {
      copyFileSync(src, dst)
      n++
    } catch {}
  }
  // 装之前根本没有 .npmrc：我们建的，就删掉
  if (st?.npmCreated && !existsSync(`${BACKUP}/npmrc.orig`)) {
    try {
      unlinkSync(NPMRC)
      n++
    } catch {}
  }
  return n
}

/**
 * 当前 npm registry。
 * 只读配置文件：面板每 1.5 秒刷新一次，用 execFileSync 调 npm 要 300ms+，
 * 那是同步阻塞整个引擎事件循环——下载还在跑的时候会明显卡一下。
 */
export function npmRegistry() {
  for (const f of NPMRC_CHAIN) {
    const m = /^\s*registry\s*=\s*(\S+)/m.exec(readText(f))
    if (m) return m[1].replace(/\/+$/, '')
  }
  const env = String(process.env.npm_config_registry || '').replace(/\/+$/, '')
  return env || 'registry.npmjs.org'
}

/** 需要权威值时用这个（命令行 --status），慢一点但认 npm 的全部配置层。 */
export function npmRegistryExact() {
  try {
    const v = execFileSync('npm', ['config', 'get', 'registry'], { encoding: 'utf8' }).trim()
    return v || npmRegistry()
  } catch {
    return npmRegistry()
  }
}

/** 当前实时状态，面板和命令行都用它。 */
export function snapshot() {
  const st = readState()
  let apt = []
  try {
    apt = [...readText(aptFile()).matchAll(/^URIs:\s*(\S+)/gm)].map((m) => m[1])
  } catch {}
  const pipf = readText(PIP_CONF)
  const pip = (/index-url\s*=\s*(\S+)/.exec(pipf) || [])[1] || '(未配置)'
  return {
    owner: st?.owner || null,
    configuredAt: st?.configuredAt || null,
    apt: [...new Set(apt)],
    pip,
    npm: npmRegistry(),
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
  npmRegistry,
  npmRegistryExact,
}
