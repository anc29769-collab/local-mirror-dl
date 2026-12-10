// 系统软件源的自动配置与自动还原。
// 安全原则：只还原「自己写的」——用 state 记录写入内容，当前配置被用户改动过就不碰。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { aptFile, readState, writeState, backupOnce, restore, snapshot, readText, npmRegistry, NPMRC, PIP_CONF, BACKUP } from './source.js'
const NPM_MIRROR = 'https://registry.npmmirror.com/'

const APT_MIRRORS = [
  ['华为云', 'https://repo.huaweicloud.com/ubuntu-ports/'],
  ['中科大', 'https://mirrors.ustc.edu.cn/ubuntu-ports/'],
  ['阿里云', 'https://mirrors.aliyun.com/ubuntu-ports/'],
  ['清华', 'https://mirrors.tuna.tsinghua.edu.cn/ubuntu-ports/'],
]

// npm 不做测速：官方源换 npmmirror 是「有 vs 没有」的问题，不是快慢问题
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
    const aptNow = st.written.apt === undefined ? null : readFileSync(aptFile(), 'utf8')
    const pipNow = st.written.pip === undefined ? null : existsSync(PIP_CONF) ? readFileSync(PIP_CONF, 'utf8') : ''
    const npmNow = st.written.npm === undefined ? null : readText(NPMRC)
    const same = (now, was) => was === undefined || now === was
    return same(aptNow, st.written.apt) && same(pipNow, st.written.pip) && same(npmNow, st.written.npm)
  } catch {
    return false
  }
}

/** 当前配置是不是已经回到装机原始状态（说明被还原过，可以重新配）。 */
function matchesOriginal() {
  try {
    const pairs = [
      [`${BACKUP}/ubuntu.sources.orig`, aptFile()],
      [`${BACKUP}/pip.conf.orig`, PIP_CONF],
    ]
    for (const [orig, cur] of pairs) {
      if (!existsSync(orig)) continue
      if (readText(orig) !== readText(cur)) return false
    }
    return true
  } catch {
    return false
  }
}

/** 把 registry 写进 .npmrc，保留里面原有的 auth / 私有源等其它行。 */
function renderNpmrc(text) {
  const line = `registry=${NPM_MIRROR}`
  if (!String(text || '').trim()) {
    return `# dsh-go 插件 local-mirror-dl 自动配置（卸载会自动还原）\n${line}\n`
  }
  const lines = String(text).split('\n')
  let hit = false
  const out = lines.map((l) => {
    if (/^\s*registry\s*=/.test(l)) {
      hit = true
      return line
    }
    return l
  })
  if (!hit) out.push(line)
  return out.join('\n')
}

/**
 * 插件加载时调用：没配过就测速并写入；配过且还是我们写的就跳过（不重复测速）。
 * 返回 { action: 'configured'|'skipped'|'failed', detail }
 */
export async function ensureConfigured({ minSpeed = 100 * 1024 } = {}) {
  const st = readState()
  if (st?.owner === 'local-mirror-dl') {
    if (stillOurs(st)) {
      // 老版本只配了 apt/pip：npm 还指着官方源就顺手补上，不用整轮重测
      const cur = npmRegistry()
      if (!cur || /^registry\.npmjs\.org\/?$/.test(cur)) {
        const had = existsSync(NPMRC)
        const body = renderNpmrc(readText(NPMRC))
        writeFileSync(NPMRC, body)
        writeState({
          ...st,
          written: { ...st.written, npm: body },
          npmCreated: had ? st.npmCreated : true,
          npm: 'npmmirror',
        })
        return { action: 'configured', detail: 'npm=npmmirror' }
      }
      return { action: 'skipped', detail: '已经是配置好的状态' }
    }
    // 配置被手动改过：用户有意为之，别每次启动都把他改回去
    // （以前这里会直接覆盖，而卸载时又因为「不是我们写的」不还原，等于永久丢配置）
    // 例外：如果当前内容正好等于装机原始备份，说明是被还原过（不是用户改的），可以重配
    if (st.configured !== false && !matchesOriginal()) {
      return { action: 'user-overridden', detail: '配置已被手动改动，保持原样' }
    }
  }
  const made = backupOnce()
  const { bestApt, bestPip } = await measure()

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

  const written = {}
  let npmNote = null
  let npmCreated = false
  const npmCur = npmRegistry()
  // 只有还是官方源才动；用户自己指过别的源（公司内网、私有 registry）就当他有意为之
  if (!npmCur || /^registry\.npmjs\.org\/?$/.test(npmCur)) {
    const had = existsSync(NPMRC)
    const body = renderNpmrc(readText(NPMRC))
    writeFileSync(NPMRC, body)
    written.npm = body
    npmCreated = !had
    npmNote = 'npmmirror'
  } else {
    npmNote = `保持 ${npmCur}`
  }

  if (useApt) {
    const body = renderApt(useApt.base)
    writeFileSync(aptFile(), body)
    written.apt = body
  }
  if (usePip) {
    const body = renderPip(usePip.base)
    writeFileSync(PIP_CONF, body)
    written.pip = body
  }
  writeState({
    owner: 'local-mirror-dl',
    configuredAt: new Date().toISOString(),
    apt: useApt ? `${useApt.name} ${fmtSpeed(useApt.speed)}` : null,
    pip: usePip ? `${usePip.name} ${fmtSpeed(usePip.speed)}` : null,
    npm: npmNote,
    written,
    npmCreated,
    backupMade: made,
  })
  return {
    action: 'configured',
    detail: `apt=${useApt ? useApt.name : '-'} pip=${usePip ? usePip.name : '-'} npm=${npmNote}`,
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
