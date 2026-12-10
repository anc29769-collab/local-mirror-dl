// GitHub 代理池：内置一份，还能从本地 / 在线清单补充。
//
// 为什么需要：代理站死得很快（2026-12 实测 10 条里 7 条已经挂掉），
// 写死的池子过两个月就只剩两三条能用。清单要能从外面更新，
// 但更新进来的新线路必须先实测能通才收——否则等于往池子里掺垃圾。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DIR = process.env.MIRROR_BACKUP || process.env.MIRROR_STATE_DIR || '/root/.mirror-backup'
const FILE = join(DIR, 'mirrors.json')
const TTL = 24 * 3600 * 1000
const MAX_EXTRA = 12

// 内置池。别指望它们一直活着，健康档案会管排序，这里只保证「有个起点」。
export const BUILTIN = [
  ['ghfast.top', 'https://ghfast.top/'],
  ['gh-proxy.com', 'https://gh-proxy.com/'],
  ['ghproxy.net', 'https://ghproxy.net/'],
  ['gh.llkk.cc', 'https://gh.llkk.cc/'],
  ['moeyy', 'https://github.moeyy.xyz/'],
  ['gitmirror', 'https://hub.gitmirror.com/'],
  ['ghproxy.cc', 'https://ghproxy.cc/'],
  ['51zhy', 'https://gh.51zhy.xyz/'],
  ['xxooo.cf', 'https://gh.xxooo.cf/'],
  ['ghproxy.cfd', 'https://ghproxy.cfd/'],
]

// 清单地址：优先本地 mirrors.json（可以手改），有环境变量就用它给的远程地址
const DEFAULT_REMOTE = 'https://raw.githubusercontent.com/anc29769-collab/local-mirror-dl/main/mirrors.json'

// 拿一个稳定存在的小文件当探针：只要 proxy + 它 能回 200/206 就算活
const VALIDATE_URL = 'https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-linux-arm64'

export function listSources() {
  const out = [process.env.MIRROR_POOL_FILE || join(HERE, '..', 'mirrors.json')]
  const env = String(process.env.MIRROR_POOL_URL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  out.push(...(env.length ? env : [DEFAULT_REMOTE]))
  return out
}

function normalize(prefix) {
  const p = String(prefix || '').trim()
  if (!/^https?:\/\//.test(p)) return ''
  return p.endsWith('/') ? p : `${p}/`
}

export function idOf(prefix) {
  try {
    return new URL(prefix).hostname.replace(/^www\./, '')
  } catch {
    return String(prefix)
  }
}

/** 清单支持三种写法：JSON 数组、{proxies:[...]}、一行一个前缀的纯文本。 */
export function parseList(text) {
  const raw = String(text || '').trim()
  if (!raw) return []
  try {
    const j = JSON.parse(raw)
    const arr = Array.isArray(j) ? j : Array.isArray(j?.proxies) ? j.proxies : []
    return arr
      .map((e) => (typeof e === 'string' ? e : e?.prefix || e?.url || ''))
      .filter((s) => typeof s === 'string' && s)
  } catch {}
  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && /^https?:\/\//.test(l))
}

export function readCache() {
  try {
    const j = JSON.parse(readFileSync(FILE, 'utf8'))
    const entries = Array.isArray(j?.entries) ? j.entries : []
    return { updatedAt: Number(j?.updatedAt) || 0, entries: entries.filter((e) => e && e.prefix) }
  } catch {
    return { updatedAt: 0, entries: [] }
  }
}

function writeCache(data) {
  try {
    mkdirSync(DIR, { recursive: true })
    writeFileSync(FILE, JSON.stringify(data, null, 2))
  } catch {}
}

/** 当前可用的前缀池：内置 + 缓存里补的（去重）。 */
export function proxies() {
  const out = []
  const seen = new Set()
  const add = (id, prefix) => {
    const p = normalize(prefix)
    if (!p || seen.has(p)) return
    seen.add(p)
    out.push([id || idOf(p), p])
  }
  for (const [id, p] of BUILTIN) add(id, p)
  for (const e of readCache().entries) add(e.id, e.prefix)
  return out
}

async function readSource(src, { fetchImpl, timeoutMs }) {
  if (/^https?:\/\//.test(src)) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const res = await fetchImpl(src, { signal: ac.signal, redirect: 'follow', headers: { 'User-Agent': 'curl/8.5.0' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.text()
    } finally {
      clearTimeout(timer)
    }
  }
  if (!existsSync(src)) throw new Error('清单文件不存在')
  return readFileSync(src, 'utf8')
}

async function validatePrefix(prefix, fetchImpl, timeoutMs) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetchImpl(prefix + VALIDATE_URL, {
      headers: { Range: 'bytes=0-1023', 'User-Agent': 'curl/8.5.0' },
      redirect: 'follow',
      signal: ac.signal,
    })
    if (!res.ok && res.status !== 206) return false
    const reader = res.body?.getReader()
    if (!reader) return false
    let got = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      got += value.length
      if (got >= 1024) break
    }
    try {
      await reader.cancel()
    } catch {}
    return got > 0
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 拉一遍清单，把新线路实测一遍，能通的写进缓存。
 * 缓存 24 小时内不重复拉（除非 force）。
 * 返回 { skipped, added, checked, errors }
 */
export async function refresh({ fetchImpl = fetch, now = Date.now(), validate = true, timeoutMs = 4000, force = false } = {}) {
  const cur = readCache()
  if (!force && cur.updatedAt && now - cur.updatedAt < TTL) {
    return { skipped: true, added: 0, checked: 0, errors: [], total: proxies().length }
  }
  const known = new Set(proxies().map(([, p]) => normalize(p)))
  const found = new Map()
  const errors = []
  let readAny = false
  for (const src of listSources()) {
    try {
      const text = await readSource(src, { fetchImpl, timeoutMs })
      readAny = true
      for (const raw of parseList(text)) {
        const p = normalize(raw)
        if (!p || known.has(p)) continue
        // 别把 GitHub 自己当代理，那等于重复直连
        if (/^https?:\/\/(www\.)?github\.com\//.test(p)) continue
        found.set(p, idOf(p))
      }
    } catch (err) {
      errors.push(`${src}: ${err?.message || err}`)
    }
  }

  const fresh = []
  const list = [...found.keys()]
  for (let i = 0; i < list.length; i += 4) {
    const batch = list.slice(i, i + 4)
    const got = await Promise.all(batch.map((p) => (validate ? validatePrefix(p, fetchImpl, timeoutMs) : Promise.resolve(true))))
    got.forEach((ok, k) => {
      if (ok) fresh.push({ id: found.get(batch[k]), prefix: batch[k] })
    })
  }

  // 一个清单都没读到（比如项目还没发布 mirrors.json）：别把时间戳刷掉，
  // 下次启动再试，不然要等满 24 小时才可能拿到新线路。
  if (!readAny && !fresh.length) {
    return { skipped: false, added: 0, checked: found.size, errors, total: proxies().length, stale: true }
  }

  // 老的补充线路保留（可能还活着，健康档案会排序），新的按上限追加
  const merged = [...cur.entries.filter((e) => !fresh.some((f) => f.prefix === e.prefix)), ...fresh].slice(-MAX_EXTRA)
  writeCache({ updatedAt: now, entries: merged })
  return { skipped: false, added: fresh.length, checked: found.size, errors, total: proxies().length }
}

/** 插件启动时调用：过期才拉，失败不影响下载。 */
export async function ensureFresh(opts = {}) {
  try {
    return await refresh({ timeoutMs: 3500, ...opts })
  } catch (err) {
    return { skipped: true, added: 0, checked: 0, errors: [String(err?.message || err)] }
  }
}
