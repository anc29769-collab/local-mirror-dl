// 系统软件源的自动配置与自动还原。
// 安全原则：只还原「自己写的」——用 state 记录写入内容，当前配置被用户改动过就不碰。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { aptFile, readState, writeState, backupOnce, restore, snapshot } from './source.js'

const PIP_CONF = '/etc/pip.conf'

const APT_MIRRORS = [
  ['华为云', 'https://repo.huaweicloud.com/ubuntu-ports/'],
  ['中科大', 'https://mirrors.ustc.edu.cn/ubuntu-ports/'],
  ['阿里云', 'https://mirrors.aliyun.com/ubuntu-ports/'],
  ['清华', 'https://mirrors.tuna.tsinghua.edu.cn/ubuntu-ports/'],
]

const PYPI_MIRRORS = [
  ['阿里云', 'https://mirrors.aliyun.com/pypi/simple/'],
  ['中科大', 'https://mirrors.ustc.edu.cn/pypi/simple/'],
  ['腾讯', 'https://mirrors.cloud.tencent.com/pypi/simple/'],
  ['清华', 'https://pypi.tuna.tsinghua.edu.cn/simple/'],
]

function codeName() {
  try {
    const m = /VERSION_CODENAME=(\w+)/.exec(readFileSync('/etc/os-release', 'utf8'))
    if (m) return m[1]
  } catch {}
  return 'noble'
}

async function probe(url, ms = 3000) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), ms + 1200)
  const t0 = Date.now()
  let got = 0
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'curl/8.5.0' },
      redirect: 'follow',
      signal: ac.signal,
    })
    if (!res.ok) return { ok: false, speed: 0 }
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      got += value.length
      if (Date.now() - t0 >= ms) break
    }
    try {
      await reader.cancel()
    } catch {}
    return { ok: got > 0, speed: got / Math.max((Date.now() - t0) / 1000, 0.05) }
  } catch {
    return { ok: false, speed: 0 }
  } finally {
    clearTimeout(timer)
  }
}

async function rank(list, urlFor) {
  const rows = await Promise.all(
    list.map(async ([name, base]) => ({ name, base, ...(await probe(urlFor(base))) }))
  )
  return rows.sort((a, b) => (b.ok ? b.speed : -1) - (a.ok ? a.speed : -1))
}

export const fmtSpeed = (v) =>
  v >= 1048576 ? `${(v / 1048576).toFixed(2)} MB/s` : `${Math.max(1, Math.round(v / 1024))} KB/s`

/** 测速一遍，返回最快的一条（不写配置）。 */
export async function measure() {
  const cn = codeName()
  const [aptRows, pipRows] = await Promise.all([
    rank(APT_MIRRORS, (b) => `${b}dists/${cn}/Release`),
    rank(PYPI_MIRRORS, (b) => `${b}pip/`),
  ])
  const bestApt = aptRows.find((r) => r.ok) || null
  const bestPip = pipRows.find((r) => r.ok) || null
  return { aptRows, pipRows, bestApt, bestPip }
}

function renderApt(base) {
  const f = aptFile()
  const lines = readFileSync(f, 'utf8').split('\n')
  // 逐行处理：只改 URIs 行，整行替换，不做字符串内替换（避免把 ports.ubuntu.com 拆坏）
  const out = lines.map((line) => {
    const m = /^(URIs:\s*)(.*)$/.exec(line)
    if (!m) return line
    const urls = m[2].trim().split(/\s+/).filter(Boolean)
    const isUbuntu = urls.some((u) => /ports\.ubuntu\.com|\.ubuntu\.com|archive\.ubuntu\.com/.test(u))
    if (!isUbuntu) return line
    // 保留原后缀形态（ubuntu-ports 还是 ubuntu）
    const keepPorts = urls.some((u) => u.includes('ubuntu-ports'))
    const target = keepPorts && !base.includes('ubuntu-ports') ? `${base.replace(/\/?$/, '/')}ubuntu-ports/` : base
    return m[1] + target
  })
  return out.join('\n')
}

function renderPip(base) {
  return `# dsh-go 插件 local-mirror-dl 自动配置（卸载会自动还原）\n[global]\nindex-url = ${base}\ndisable-pip-version-check = true\ntimeout = 30\n`
}

/** 当前配置文件是否还等于我们当初写进去的内容。 */
function stillOurs(st) {
  if (!st?.written) return false
  try {
    const aptNow = readFileSync(aptFile(), 'utf8')
    const pipNow = existsSync(PIP_CONF) ? readFileSync(PIP_CONF, 'utf8') : ''
    return aptNow === st.written.apt && pipNow === st.written.pip
  } catch {
    return false
  }
}

/**
 * 插件加载时调用：没配过就测速并写入；配过且还是我们写的就跳过（不重复测速）。
 * 返回 { action: 'configured'|'skipped'|'failed', detail }
 */
export async function ensureConfigured({ minSpeed = 100 * 1024 } = {}) {
  const st = readState()
  if (st?.owner === 'local-mirror-dl' && stillOurs(st)) {
    return { action: 'skipped', detail: '已经是配置好的状态' }
  }
  const made = backupOnce()
  let { bestApt, bestPip } = await measure()

  // 引擎刚启动时自己就在占带宽，测出来可能只有几 KB/s。
  // 这种情况下宁可不动现有配置，也不要换成一个更慢的源。
  const pick = (best) => (best && best.speed >= minSpeed ? best : null)
  const useApt = pick(bestApt)
  const usePip = pick(bestPip)
  if (!useApt && !usePip) {
    const fastest = Math.max(bestApt?.speed || 0, bestPip?.speed || 0)
    return {
      action: 'failed',
      detail: fastest
        ? `最快只有 ${fmtSpeed(fastest)}，低于 ${fmtSpeed(minSpeed)} 不动配置`
        : '所有镜像都不通',
    }
  }
  bestApt = useApt
  bestPip = usePip

  const written = {}
  if (bestApt) {
    const body = renderApt(bestApt.base)
    writeFileSync(aptFile(), body)
    written.apt = body
  }
  if (bestPip) {
    const body = renderPip(bestPip.base)
    writeFileSync(PIP_CONF, body)
    written.pip = body
  }
  writeState({
    owner: 'local-mirror-dl',
    configuredAt: new Date().toISOString(),
    apt: bestApt ? `${bestApt.name} ${fmtSpeed(bestApt.speed)}` : null,
    pip: bestPip ? `${bestPip.name} ${fmtSpeed(bestPip.speed)}` : null,
    written,
    backupMade: made,
  })
  return {
    action: 'configured',
    detail: `apt=${bestApt ? bestApt.name : '-'} pip=${bestPip ? bestPip.name : '-'}`,
  }
}

/**
 * 插件卸载/停用时调用：只在配置还是我们写的才还原，用户手动改过就跳过。
 * 返回 { action: 'restored'|'skipped', detail }
 */
export function restoreIfOurs() {
  const st = readState()
  if (st?.owner !== 'local-mirror-dl') return { action: 'skipped', detail: '不是本插件配置的' }
  if (!stillOurs(st)) {
    return { action: 'skipped', detail: '配置已被改动，不自动还原' }
  }
  const n = restore()
  writeState({ ...st, owner: 'local-mirror-dl', configured: false, restoredAt: new Date().toISOString() })
  return { action: n ? 'restored' : 'skipped', detail: `还原 ${n} 个文件` }
}

export { snapshot }
