// 镜像测速与断点续传下载。只用 Node 内置能力，不依赖任何第三方包。
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { rank as healthRank, blacked as healthBlacked, recordMany as healthRecordMany } from './health.js'
import { proxies as poolProxies } from './pool.js'

// 每条镜像的地址改写规则。prefix 型：把原地址接在后面即可。
// GitHub 代理不写死在这里：池子由 lib/pool.js 管（内置 + 在线清单 + 实测过滤），
// 死得快的线路不至于把代码里的表变成一列墓碑。
const REWRITES = [
  // GitHub raw → jsDelivr（国内可达）
  // raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>
  //   → cdn.jsdelivr.net/gh/<owner>/<repo>@<ref>/<path>
  {
    id: 'jsdelivr-raw',
    name: 'jsDelivr',
    match: (u) => u.includes('raw.githubusercontent.com/'),
    apply: (u) => {
      const rest = u.split('raw.githubusercontent.com/')[1] || ''
      const seg = rest.split('/')
      if (seg.length < 4) return u
      const [owner, repo, ref, ...path] = seg
      return `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${ref}/${path.join('/')}`
    },
  },
  // npm
  {
    id: 'npmmirror',
    name: 'npmmirror',
    match: (u) => u.includes('registry.npmjs.org/'),
    apply: (u) => u.replace('registry.npmjs.org/', 'registry.npmmirror.com/'),
  },
  // Maven Central
  {
    id: 'aliyun-maven',
    name: '阿里云 Maven',
    match: (u) => u.includes('repo1.maven.org/maven2/') || u.includes('repo.maven.apache.org/maven2/'),
    apply: (u) =>
      u
        .replace('repo1.maven.org/maven2/', 'maven.aliyun.com/repository/public/')
        .replace('repo.maven.apache.org/maven2/', 'maven.aliyun.com/repository/public/'),
  },
  // HuggingFace 模型 / 数据集 → 国内镜像站（路径结构完全一致）
  {
    id: 'hf-mirror',
    name: 'hf-mirror',
    match: (u) => /^https?:\/\/huggingface\.co\//.test(u),
    apply: (u) => u.replace(/^https?:\/\/huggingface\.co\//, 'https://hf-mirror.com/'),
  },
  // Node.js 官方二进制 → npmmirror 的 node 镜像
  {
    id: 'node-mirror',
    name: 'npmmirror node',
    match: (u) => u.includes('nodejs.org/dist/'),
    apply: (u) => u.replace('nodejs.org/dist/', 'npmmirror.com/mirrors/node/'),
  },
  // Rust 工具链
  {
    id: 'rust-ustc',
    name: '中科大 rust',
    match: (u) => u.includes('static.rust-lang.org/'),
    apply: (u) => u.replace('static.rust-lang.org/', 'mirrors.ustc.edu.cn/rust-static/'),
  },
]

/** 为一条地址生成所有候选线路（直连永远排第一）。 */
export function candidates(url) {
  const out = [{ id: 'direct', name: '直连', url }]
  for (const r of REWRITES) {
    if (r.match(url)) {
      const next = r.apply(url)
      if (next && next !== url && !out.some((x) => x.url === next)) {
        out.push({ id: r.id, name: r.name, url: next })
      }
    }
  }
  const isGithub =
    url.includes('github.com/') ||
    url.includes('githubusercontent.com') ||
    url.includes('github-releases')
  if (isGithub) {
    for (const [id, prefix] of poolProxies()) {
      const next = prefix + url
      if (!out.some((x) => x.url === next)) out.push({ id, name: id, url: next })
    }
  }
  return out
}

export function fmtSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '—'
  if (bytesPerSec >= 1048576) return `${(bytesPerSec / 1048576).toFixed(1)} MB/s`
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KB/s`
}

function withTimeout(ms) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), ms)
  return { signal: ac.signal, done: () => clearTimeout(timer) }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 给一条线路测速：拉一个 Range 片段，量出字节/秒。
 * 任何失败都返回 ok:false，不抛错。
 */
export async function probeOne(cand, { bytes = 512_000, timeMs = 3000, connectMs = 12_000, rampMs = 250 } = {}) {
  // timeMs 只算「收到首字节之后」的测速窗口；建连/首字节单独给 connectMs。
  // 以前两者共用一个计时器，慢网下首字节就要 1~2 秒，窗口直接耗尽 → 全线 AbortError。
  const t = withTimeout(Math.max(timeMs + connectMs, connectMs))
  const started = Date.now()
  let firstByteAt = 0
  let rampAt = 0
  let rampBytes = 0
  let got = 0
  try {
    const res = await fetch(cand.url, {
      headers: {
        Range: `bytes=0-${bytes - 1}`,
        'User-Agent': 'curl/8.5.0',
        Accept: '*/*',
      },
      redirect: 'follow',
      signal: t.signal,
    })
    if (!res.ok && res.status !== 206) {
      return { ...cand, ok: false, speed: 0, error: `HTTP ${res.status}`, status: res.status }
    }
    if (!res.body) return { ...cand, ok: false, speed: 0, error: '无响应体' }
    const ctype = String(res.headers.get('content-type') || '')
    if (/^text\/html/i.test(ctype) && !/\.html?($|\?)/i.test(cand.url)) {
      return { ...cand, ok: false, speed: 0, error: '错误页' }
    }
    const reader = res.body.getReader()
    let complete = false
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        complete = true
        break
      }
      const now = Date.now()
      if (!firstByteAt) firstByteAt = now
      got += value.length
      // 掐掉爬坡段：TCP 慢启动 / CDN 冷启动的头 250ms 会把速度算低一半
      if (!rampAt && now - firstByteAt >= rampMs) {
        rampAt = now
        rampBytes = got
      }
      if (now - firstByteAt >= timeMs) break
    }
    try {
      await reader.cancel()
    } catch {}
    const base = rampAt || firstByteAt || started
    const baseBytes = rampAt ? rampBytes : 0
    const secs = Math.max((Date.now() - base) / 1000, 0.05)
    const speed = Math.max(0, got - baseBytes) / secs
    return {
      ...cand,
      ok: got > 0,
      speed: got > 0 ? Math.max(speed, 1) : 0,
      bytes: got,
      status: res.status,
      complete,
      latency: firstByteAt ? firstByteAt - started : 0,
    }
  } catch (err) {
    const secs = Math.max((Date.now() - started) / 1000, 0.05)
    const speed = got / secs
    // 超时中断但已经收到数据：按已有数据算速度，仍可用
    if (got > 64 * 1024) {
      const base = rampAt || started
      const baseBytes = rampAt ? rampBytes : 0
      const s2 = Math.max(0, got - baseBytes) / Math.max((Date.now() - base) / 1000, 0.05)
      return { ...cand, ok: true, speed: s2 || speed, bytes: got, partial: true, latency: firstByteAt ? firstByteAt - started : 0 }
    }
    return { ...cand, ok: false, speed: 0, error: String(err?.name || err) }
  } finally {
    t.done()
  }
}

/**
 * 并发测所有线路，按「整体可取回」优先、速度其次排序。
 *
 * 三个时间开关：
 *   firstUsableMs —— 只要有一条能用就先返回（默认 1.2s），剩下的交给后台补测；
 *   goodEnough    —— 已经足够快，不用再花钱测别的；
 *   totalMs       —— 总预算，到点拿已有结果开工。
 */
export async function probeAll(
  url,
  {
    timeMs = 3000,
    signal,
    concurrency = 4,
    goodEnough = 1_200_000,
    totalMs = 8_000,
    firstUsableMs = 1200,
    useHealth = true,
    skip = null,
  } = {}
) {
  const deadline = Date.now() + totalMs
  const startedAt = Date.now()
  let list = candidates(url)
  if (skip && skip.size) list = list.filter((c) => !skip.has(c.id))
  if (useHealth) list = healthRank(list)

  const results = []
  const tested = new Set()
  let closed = false
  // 后台还在跑的线路也要入库（下次测速就不用再踩一遍），但不再影响本次返回值
  const onResult = (r) => {
    healthRecordMany([r])
    if (closed) return
    results.push(r)
    tested.add(r.id)
  }

  for (let i = 0; i < list.length; i += concurrency) {
    if (signal?.aborted) throw new Error('aborted')
    const batch = list.slice(i, i + concurrency)
    // 上次刚死过的线路排在队尾：还有预算就测，没预算就跳过——别为它等满 8 秒
    if (batch.every((c) => healthBlacked(c.id)) && results.some((r) => r.ok)) break
    const left = deadline - Date.now()
    // 留出 timeMs 给实际测速，否则「等最慢一条」会把总时间拖过去
    const connectMs = Math.max(1500, Math.min(12_000, left - timeMs))
    const tasks = batch.map((c) =>
      probeOne(c, { timeMs, connectMs })
        .catch(() => ({ ...c, ok: false, speed: 0 }))
        .then((r) => {
          onResult(r)
          return r
        })
    )
    // 关键：不等挂住的线路。只要有一条能用、又过了首屏等待时间，就带着已有结果开工。
    // （以前用 Promise.all 等整批，一条死代理就能把人卡 8 秒。）
    await new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearInterval(iv)
        resolve()
      }
      const iv = setInterval(() => {
        if (Date.now() - startedAt >= firstUsableMs && results.some((r) => r.ok)) finish()
        else if (Date.now() > deadline) finish()
      }, 100)
      if (iv.unref) iv.unref()
      Promise.all(tasks).then(finish, finish)
    })
    const usable = results.filter((r) => r.ok)
    if (usable.some((r) => r.speed >= goodEnough)) break
    if (Date.now() > deadline && usable.length) break
  }
  if (signal?.aborted) throw new Error('aborted')
  closed = true
  // 没来得及测的线路放在队尾：不占测速预算，但下载时还能当后备换
  for (const c of list) {
    if (!tested.has(c.id)) results.push({ ...c, ok: true, speed: 0, untested: true })
  }
  // 小文件会在测速窗口内整段下完：这种线路已经证明可用，排在纯速度之前。
  return results.sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1
    if (!!a.complete !== !!b.complete) return a.complete ? -1 : 1
    if (!!a.untested !== !!b.untested) return a.untested ? 1 : -1
    return (b.speed || 0) - (a.speed || 0)
  })
}

/**
 * 选一条要用的线路：直连够快就用直连，否则用最快的镜像。
 * 测速提前返回时可能还没测到直连（untested），这时也优先直连——
 * 它没有代理层开销，真慢了 5 秒后会自己换线，比一开始就绕代理稳。
 */
export function pickBest(ranked, { minSpeed = 400 * 1024 } = {}) {
  const live = ranked.filter((r) => r.ok)
  if (live.length === 0) return null
  const direct = live.find((r) => r.id === 'direct')
  const mirror = live.find((r) => r.id !== 'direct')
  // 整段小的文件：谁先验证完整就用谁
  if (direct?.complete) return direct
  if (direct && !direct.untested && direct.speed >= minSpeed) return direct
  // 已经实测出够快的镜像，就别赌没测过的直连
  const fastMirror = live.find((r) => r.id !== 'direct' && !r.untested && r.speed >= minSpeed)
  if (fastMirror) return fastMirror
  if (direct?.untested) return direct
  if (mirror) return mirror
  return direct || live[0]
}

/** 把底层异常翻成一句人话，别把 DOMException code 20 这种直接抛给用户。 */
function humanError(err) {
  const name = String(err?.name || '')
  const code = Number(err?.code)
  if (name === 'AbortError' || code === 20) return '已中断'
  if (name === 'TimeoutError' || code === 23) return '超时'
  if (name === 'TypeError') return '连接失败'
  if (typeof err?.code === 'string') return err.code
  return name || String(err?.message || err || '未知错误')
}

/** 把镜像地址还原成原始地址，让同一文件的所有线路共享同一个断点文件。 */
export function canonicalUrl(url) {
  let u = String(url || '')
  // ghfast.top/https://github.com/... → https://github.com/...
  const nested = /^https?:\/\/[^/]+\/(https?:\/\/.+)$/.exec(u)
  if (nested) u = nested[1]
  // jsDelivr: cdn.jsdelivr.net/gh/o/r@ref/p → raw.githubusercontent.com/o/r/ref/p
  const jsd = /^https?:\/\/cdn\.jsdelivr\.net\/gh\/([^/]+)\/([^/@]+)@([^/]+)\/(.+)$/.exec(u)
  if (jsd) u = `https://raw.githubusercontent.com/${jsd[1]}/${jsd[2]}/${jsd[3]}/${jsd[4]}`
  // hf-mirror → huggingface
  u = u.replace(/^https?:\/\/hf-mirror\.com\//, 'https://huggingface.co/')
  return u
}

/** 断点文件名带上原地址的短哈希：不同文件永不共用 .part。 */
export function partFileFor(outFile, url) {
  const key = createHash('sha1').update(canonicalUrl(url)).digest('hex').slice(0, 10)
  return `${outFile}.${key}.part`
}

/** 分段下载的目录名，和单连接断点分开，互不污染。 */
export function partsDirFor(outFile) {
  return `${outFile}.parts`
}

/** 算文件 sha256（流式，几 GB 也不会吃内存）。 */
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })
}

/** 从 checksums 文本里挑出目标文件那一行的 sha256（兼容 `*file` 与 `file` 两种写法）。 */
export function checksumFromSums(text, filename) {
  const base = String(filename || '').split('/').pop()
  if (!base) return ''
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line)
    if (!m) continue
    if (m[2].split('/').pop().trim() === base) return m[1].toLowerCase()
  }
  return ''
}

/** 拉一个 checksums 文件，找出目标文件的 sha256。拿不到就返回空串，不抛错。 */
export async function fetchSums(sumsUrl, filename, { signal, timeoutMs = 15000 } = {}) {
  const t = withTimeout(timeoutMs)
  const stop = () => t.done()
  signal?.addEventListener?.('abort', stop)
  try {
    const res = await fetch(sumsUrl, {
      headers: { 'User-Agent': 'curl/8.5.0' },
      redirect: 'follow',
      signal: signal || t.signal,
    })
    if (!res.ok) return ''
    return checksumFromSums(await res.text(), filename)
  } catch {
    return ''
  } finally {
    stop()
    signal?.removeEventListener?.('abort', stop)
  }
}

/** 文件扩展名本来就该是网页/文本时，不做 HTML 嗅探。 */
function expectsMarkup(file) {
  return /\.(html?|xhtml|svg|xml|txt|md|json|css|js|mjs)$/i.test(file)
}

/** 首块内容像不像一个 HTML 错误页（很多代理不设 content-type）。 */
function looksLikeHtml(buf) {
  if (!buf || buf.length < 8) return false
  // fetch 给的是 Uint8Array，必须先包成 Buffer 才有 encoding 版的 toString
  const head = Buffer.from(buf.buffer ?? buf, buf.byteOffset ?? 0, buf.byteLength ?? buf.length)
    .subarray(0, 512)
    .toString('latin1')
    .trimStart()
    .toLowerCase()
  return head.startsWith('<!doctype html') || head.startsWith('<html') || /^<head[\s>]/.test(head)
}

function sizeOf(file) {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

// 小于这个大小不值得分段：建连开销比省下的时间多
export const MIN_PARALLEL = 4 * 1024 * 1024

/**
 * 下载到文件，带断点续传。onStats 每秒回调一次进度。
 * connections > 1 且文件够大、服务器认 Range 时，自动走分段并发。
 * 返回 { ok, bytes, mirror, file, error }
 */
export async function download(cand, outFile, { onStats, signal, idleTimeoutMs = 20000, connections = 0 } = {}) {
  mkdirSync(dirnameOf(outFile), { recursive: true })
  const part = partFileFor(outFile, cand.url)
  let have = sizeOf(part)
  let total = 0

  const headers = { 'User-Agent': 'curl/8.5.0', Accept: '*/*' }
  if (have > 0) headers.Range = `bytes=${have}-`

  const ac = new AbortController()
  // 记下是谁触发的中断：用户取消 vs 网络僵死超时，报错要能分开
  let abortReason = null
  const onAbort = () => {
    abortReason = 'user'
    ac.abort()
  }
  signal?.addEventListener?.('abort', onAbort)
  let idle = setTimeout(() => {
    abortReason = abortReason || 'idle'
    ac.abort()
  }, idleTimeoutMs)

  const started = Date.now()
  let lastTick = started
  let lastBytes = have
  let speed = 0

  let ws = null
  let reader = null
  let tick = null

  try {
    const res = await fetch(cand.url, { headers, redirect: 'follow', signal: ac.signal })
    if (res.status === 416) {
      // 服务器说区间越界：.part 若已存在就当它完整
      if (have > 0 && existsSync(part)) {
        renameSync(part, outFile)
        return { ok: true, bytes: have, mirror: cand.name, file: outFile, resumed: true }
      }
      return { ok: false, bytes: 0, mirror: cand.name, error: 'HTTP 416 且没有断点文件' }
    }
    if (!res.ok && res.status !== 206) {
      return { ok: false, bytes: have, mirror: cand.name, error: `HTTP ${res.status}`, status: res.status }
    }
    const ctype = String(res.headers.get('content-type') || '')
    if (/^text\/html/i.test(ctype) && !/\.html?($|\?)/i.test(outFile)) {
      return { ok: false, bytes: have, mirror: cand.name, error: '拿到的是错误页' }
    }
    const len = Number(res.headers.get('content-length') || 0)
    const cr = res.headers.get('content-range')
    if (res.status === 200 && have > 0) {
      // 服务器不认 Range，只能从头下
      have = 0
      lastBytes = 0
    }
    if (cr) {
      const m = /\/(\d+)/.exec(cr)
      if (m) total = Number(m[1])
    } else if (len) {
      total = len + have
    }

    // 大文件 + 服务器认 Range：切到分段并发。手机单连接常被限到几十 KB/s，
    // 实测同一资源 8 连接能到单连接的 3 倍。
    // 首次请求没带 Range（还没断点），所以这里不能只看 206：
    // 服务器声明了 accept-ranges: bytes 也照样可以分段。
    const rangeOk = res.status === 206 || /bytes/i.test(String(res.headers.get('accept-ranges') || ''))
    if (connections > 1 && have === 0 && total >= MIN_PARALLEL && rangeOk) {
      try {
        await res.body?.cancel()
      } catch {}
      clearTimeout(idle)
      clearInterval(tick)
      const par = await downloadParallel(cand, outFile, { total, connections, onStats, signal, idleTimeoutMs })
      if (!par.unsupported) return par
      // 服务器不支持多段：回到单连接
      return await download(cand, outFile, { onStats, signal, idleTimeoutMs, connections: 0 })
    }

    ws = createWriteStream(part, { flags: have > 0 ? 'a' : 'w' })
    // 必须接住流的 error，否则写失败时 drain 永不触发，整个 Promise 会挂死
    let wsError = null
    const wsFailed = new Promise((_, reject) => {
      ws.once('error', (e) => {
        wsError = e
        reject(e)
      })
    })
    wsFailed.catch(() => {})

    reader = res.body.getReader()

    tick = setInterval(() => {
      const now = Date.now()
      const dt = (now - lastTick) / 1000
      if (dt >= 0.9) {
        speed = (have - lastBytes) / dt
        lastBytes = have
        lastTick = now
        onStats?.({ bytes: have, total, speed, pct: total ? (have / total) * 100 : 0 })
      }
    }, 1000)

    let sniffed = false
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), wsFailed])
      if (done) break
      if (!sniffed) {
        sniffed = true
        if (!expectsMarkup(outFile) && looksLikeHtml(value)) {
          return { ok: false, bytes: 0, mirror: cand.name, error: '拿到的是错误页' }
        }
      }
      have += value.length
      clearTimeout(idle)
      idle = setTimeout(() => ac.abort(), idleTimeoutMs)
      if (!ws.write(Buffer.from(value))) {
        // 等 drain，但同时盯着流错误
        await Promise.race([new Promise((r) => ws.once('drain', r)), wsFailed])
      }
    }
    if (wsError) throw wsError

    await new Promise((resolve, reject) => {
      ws.end((err) => (err ? reject(err) : resolve()))
      ws.once('error', reject)
    })

    if (total > 0 && have < total) {
      return { ok: false, bytes: have, total, mirror: cand.name, error: `只拿到 ${have}/${total} 字节` }
    }
    renameSync(part, outFile)
    onStats?.({ bytes: have, total: total || have, speed, pct: 100, done: true })
    return { ok: true, bytes: have, total: total || have, mirror: cand.name, file: outFile, speed }
  } catch (err) {
    return {
      ok: false,
      bytes: have,
      total,
      mirror: cand.name,
      error: abortReason === 'idle' ? '网络卡住，已超时' : humanError(err),
      speed,
    }
  } finally {
    clearTimeout(idle)
    if (tick) clearInterval(tick)
    signal?.removeEventListener?.('abort', onAbort)
    // 任何路径都要释放 fd 和连接，否则重试几次就把句柄耗光
    if (ws && !ws.destroyed) {
      try {
        ws.destroy()
      } catch {}
    }
    if (reader) {
      try {
        await reader.cancel()
      } catch {}
    }
  }
}

function dirnameOf(file) {
  const i = file.lastIndexOf('/')
  return i <= 0 ? '.' : file.slice(0, i)
}

/**
 * 分段并发下载：把文件切成 N 段同时拉，每段落成自己的分块文件，最后按顺序拼起来。
 * 分块文件的大小就是进度，所以取消/断网后下次接着下，不用再记额外状态。
 * 服务器不认 Range（回 200）时返回 { unsupported: true }，交给单连接处理。
 */
export async function downloadParallel(
  cand,
  outFile,
  { total, connections = 4, onStats, signal, idleTimeoutMs = 20000 } = {}
) {
  if (!total || total < MIN_PARALLEL) return { ok: false, unsupported: true, error: '文件太小' }
  const n = Math.max(2, Math.min(8, Math.round(connections) || 4))
  const chunk = Math.ceil(total / n)
  const dir = partsDirFor(outFile)
  const metaFile = join(dir, 'meta.json')
  const key = createHash('sha1').update(canonicalUrl(cand.url)).digest('hex').slice(0, 10)
  mkdirSync(dir, { recursive: true })
  let old = null
  try {
    old = JSON.parse(readFileSync(metaFile, 'utf8'))
  } catch {}
  if (!old || old.key !== key || old.total !== total || old.chunk !== chunk) {
    // 分块参数变了，旧分块没法再用
    for (const f of readdirSync(dir)) {
      try {
        rmSync(join(dir, f), { recursive: true, force: true })
      } catch {}
    }
    writeFileSync(metaFile, JSON.stringify({ key, total, chunk, n, createdAt: Date.now() }))
  }

  const parts = []
  for (let i = 0; i < n; i++) {
    const start = i * chunk
    const end = Math.min(start + chunk, total) - 1
    if (start > end) break
    const file = join(dir, `${i}.bin`)
    const len = end - start + 1
    const got = Math.min(sizeOf(file), len)
    parts.push({ i, start, end, len, file, have: got, done: got >= len })
  }

  const ac = new AbortController()
  const onAbort = () => ac.abort()
  signal?.addEventListener?.('abort', onAbort)
  let aborted = false
  if (signal?.aborted) {
    aborted = true
    ac.abort()
  }

  let have = parts.reduce((a, p) => a + p.have, 0)
  let speed = 0
  let lastTick = Date.now()
  let lastBytes = have
  let unsupported = false

  let idle = setTimeout(() => ac.abort(), idleTimeoutMs)
  const touch = () => {
    clearTimeout(idle)
    idle = setTimeout(() => ac.abort(), idleTimeoutMs)
  }
  const tick = setInterval(() => {
    const now = Date.now()
    const dt = (now - lastTick) / 1000
    if (dt < 0.9) return
    speed = (have - lastBytes) / dt
    lastBytes = have
    lastTick = now
    onStats?.({ bytes: have, total, speed, pct: (have / total) * 100, connections: n })
  }, 1000)

  const worker = async (p) => {
    let tries = 0
    while (p.have < p.len) {
      if (ac.signal.aborted) throw new Error('已中断')
      const from = p.start + p.have
      let res
      try {
        res = await fetch(cand.url, {
          headers: {
            Range: `bytes=${from}-${p.end}`,
            'User-Agent': 'curl/8.5.0',
            Accept: '*/*',
          },
          redirect: 'follow',
          signal: ac.signal,
        })
      } catch (err) {
        if (ac.signal.aborted) throw new Error('已中断')
        if (++tries > 2) throw new Error(humanError(err))
        await sleep(400 * tries)
        continue
      }
      if (res.status === 200) {
        // 服务器没认 Range，返回了整份文件：分段没意义，退回单连接
        try {
          await res.body?.cancel()
        } catch {}
        unsupported = true
        throw new Error('RANGE_UNSUPPORTED')
      }
      if (!res.ok && res.status !== 206) {
        if (++tries > 2) throw new Error(`HTTP ${res.status}`)
        await sleep(400 * tries)
        continue
      }
      if (!res.body) throw new Error('无响应体')
      const reader = res.body.getReader()
      const before = p.have
      let fh = null
      try {
        fh = await open(p.file, p.have > 0 ? 'a' : 'w')
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          await fh.write(Buffer.from(value))
          p.have += value.length
          have += value.length
          touch()
        }
      } catch (err) {
        if (ac.signal.aborted) throw new Error('已中断')
        if (++tries > 2) throw new Error(humanError(err))
        await sleep(400 * tries)
        continue
      } finally {
        if (fh) {
          try {
            await fh.close()
          } catch {}
        }
        try {
          await reader.cancel()
        } catch {}
      }
      if (p.have > before) tries = 0
      if (p.have < p.len) {
        if (++tries > 3) throw new Error('分块不完整')
        await sleep(300 * tries)
      }
    }
  }

  try {
    await Promise.all(parts.filter((p) => !p.done).map((p) => worker(p)))
  } catch (err) {
    clearTimeout(idle)
    clearInterval(tick)
    if (unsupported) return { ok: false, unsupported: true, bytes: have, error: '服务器不支持分段' }
    return {
      ok: false,
      bytes: have,
      total,
      mirror: cand.name,
      error: aborted ? '已中断' : String(err?.message || err),
      parallel: n,
    }
  } finally {
    clearTimeout(idle)
    clearInterval(tick)
    signal?.removeEventListener?.('abort', onAbort)
  }

  // 拼文件：按序号顺序追加，顺序错了文件就废了
  const sum = parts.reduce((a, p) => a + sizeOf(p.file), 0)
  if (sum !== total) {
    return { ok: false, bytes: sum, total, mirror: cand.name, error: `分块大小不对 ${sum}/${total}`, parallel: n }
  }
  try {
    await concatFiles(parts.map((p) => p.file), outFile)
  } catch (err) {
    return { ok: false, bytes: sum, total, mirror: cand.name, error: humanError(err), parallel: n }
  }
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
  onStats?.({ bytes: total, total, speed, pct: 100, done: true, connections: n })
  return { ok: true, bytes: total, total, mirror: cand.name, file: outFile, speed, parallel: n }
}

async function concatFiles(list, outFile) {
  await new Promise((resolve, reject) => {
    const out = createWriteStream(outFile, { flags: 'w' })
    out.on('error', reject)
    out.on('finish', resolve)
    let i = 0
    const next = () => {
      if (i >= list.length) {
        out.end()
        return
      }
      const rs = createReadStream(list[i++])
      rs.on('error', reject)
      rs.on('end', next)
      rs.pipe(out, { end: false })
    }
    next()
  })
}

/** 合并两份测速结果：新测到的真数据覆盖旧的，没测过的后备项不覆盖已有结论。 */
export function mergeRanked(base, extra) {
  const map = new Map()
  for (const r of base || []) map.set(r.id, r)
  for (const r of extra || []) {
    const prev = map.get(r.id)
    if (!prev || !r.untested) map.set(r.id, prev ? { ...prev, ...r } : r)
  }
  return [...map.values()]
}

/**
 * 智能下载：先测（只测到够开工就停），按阈值挑一条；中途掉速就换下一条并续传。
 * 剩下的线路在后台继续测，发现明显更快的线路时，如果当前这条太慢就切过去。
 */
export async function smartDownload(url, outFile, opts = {}) {
  const {
    minSpeed = 400 * 1024,
    probeMs = 3000,
    onStats,
    onPick,
    onProbe,
    signal,
    maxTries = Infinity, // 默认试完所有可用线路，靠 deadlineMs 兜底
    deadlineMs = 180_000,
    ranked: preRanked = null,
    connections = 0,
    sha256 = '',
  } = opts

  // 调用方已经测过速就直接复用，别为同一个链接测两遍
  let ranked = preRanked?.length ? preRanked.slice() : await probeAll(url, { timeMs: probeMs, signal })
  const tried = []
  let bytesCarry = sizeOf(partFileFor(outFile, url))
  let lastError = ''

  const deadline = Date.now() + deadlineMs
  // 没有任何线路可用时，别笼统说「都失败」，要说清是资源不存在还是线路不通
  if (!ranked.some((r) => r.ok)) {
    const statuses = ranked.map((r) => r.error || '').filter(Boolean)
    const notFound = statuses.some((e) => /HTTP 404|HTTP 403|HTTP 410/.test(e))
    return {
      ok: false,
      error: notFound ? '文件不存在（HTTP 404）' : '所有线路都不通',
      tries: [],
      bytes: bytesCarry,
      file: outFile,
      ranked,
    }
  }

  // 首屏只测了几条就先开工，剩下的边下边测
  let bg = null
  let bgPromise = null
  if (ranked.some((r) => r.untested)) {
    const skip = new Set(ranked.filter((r) => !r.untested).map((r) => r.id))
    bg = { rows: [], done: false }
    bgPromise = probeAll(url, {
      timeMs: Math.max(1500, Math.min(probeMs, 2500)),
      firstUsableMs: Infinity,
      totalMs: 9000,
      skip,
      signal,
    })
      .then((rows) => {
        bg.rows = rows
        ranked = mergeRanked(ranked, rows)
      })
      .catch(() => {})
      .finally(() => {
        bg.done = true
      })
    onProbe?.()
  }

  // 后台已经测出明显更快的线路时用哪条
  const bgWinner = () => {
    if (!bg?.rows?.length) return null
    return pickBest(
      bg.rows.filter((r) => r.ok && !r.untested && !tried.includes(r.id)),
      { minSpeed }
    )
  }

  for (let attempt = 0; attempt < maxTries; attempt++) {
    if (signal?.aborted) break
    if (attempt > 0 && Date.now() > deadline) {
      lastError = lastError || '超时'
      break
    }
    // 要换线了，等后台补测的结果（最多 1.5 秒），别拿没测过的线路瞎试
    if (attempt > 0 && bg && !bg.done) {
      await Promise.race([bgPromise, sleep(1500)])
    }
    let remaining = ranked.filter((r) => r.ok && !tried.includes(r.id))
    // 剩下的全是从未来得及测的：先给它们补一次短测速，否则等于盲选
    if (remaining.length && remaining.every((r) => r.untested)) {
      const extra = await probeAll(url, {
        timeMs: 1500,
        firstUsableMs: Infinity,
        totalMs: 6000,
        skip: new Set(tried),
        signal,
      })
      ranked = mergeRanked(ranked, extra)
      remaining = ranked.filter((r) => r.ok && !tried.includes(r.id))
    }
    const best = pickBest(remaining, { minSpeed })
    if (!best) break
    tried.push(best.id)
    onPick?.({ mirror: best.name, speed: best.speed, url: best.url })

    // 这一条线路自己的中断开关：掉速 / 出现更快的线路时真的能把它掐掉
    const att = new AbortController()
    const link = () => att.abort()
    signal?.addEventListener?.('abort', link)

    let slowSince = 0
    let switched = false
    const remainingAfter = ranked.filter((r) => r.ok && !tried.includes(r.id)).length
    const res = await download(best, outFile, {
      signal: att.signal,
      connections,
      onStats: (s) => {
        if (s.done) return onStats?.(s)
        onStats?.({ ...s, mirror: best.name })
        // 后面没有可换的线路时就不掐断了，否则等于白断
        if (remainingAfter < 1) return
        // 后台测出一条明显更快的：当前这条又慢，立刻切
        const w = bgWinner()
        if (w && w.speed > Math.max((s.speed || 0) * 3, minSpeed)) {
          switched = true
          att.abort()
          return
        }
        // 连续 5 秒低于阈值的一半 → 真的掐断，换下一条线路续传
        if (s.speed < minSpeed * 0.5) {
          if (!slowSince) slowSince = Date.now()
          else if (Date.now() - slowSince > 5000) {
            switched = true
            att.abort()
          }
        } else slowSince = 0
      },
    })
    signal?.removeEventListener?.('abort', link)

    // 下载本身也证明这条线路可用/不可用：入库，下次测速就能排对顺序。
    // 用户取消、主动换线不算「线路不行」，否则取消两次就把好线路关了小黑屋。
    if (!signal?.aborted && !switched) {
      healthRecordMany([{ id: best.id, ok: res.ok, speed: res.speed || best.speed || 0 }])
    }

    if (res.ok) {
      // 有校验和就验一遍：拼起来的分段、代理转过的字节，都可能悄悄坏掉
      const want = String(sha256 || '').toLowerCase()
      if (want) {
        let got = ''
        try {
          got = await sha256File(res.file)
        } catch {}
        if (got !== want) {
          // 别留一个坏文件冒充「下好了」：删干净，让用户重下
          try {
            rmSync(res.file, { force: true })
          } catch {}
          try {
            rmSync(partFileFor(outFile, url), { force: true })
          } catch {}
          try {
            rmSync(partsDirFor(outFile), { recursive: true, force: true })
          } catch {}
          return {
            ...res,
            ok: false,
            error: `sha256 校验不通过（期望 ${want.slice(0, 8)}…，实际 ${(got || '算不出').slice(0, 8)}…）`,
            sha256: got,
            tries: tried,
          }
        }
        return { ...res, sha256: got, verified: true, tries: tried, switched: switched || undefined }
      }
      return { ...res, tries: tried, switched: switched || undefined }
    }
    if (signal?.aborted) return { ...res, tries: tried }
    lastError = res.error || lastError
    bytesCarry = Math.max(bytesCarry, res.bytes || 0)
    // 只要不是用户主动取消，就换下一条线路继续试。
    // （以前这里遇到「连接失败」这类非 HTTP 错误会直接放弃，
    //   导致明明还有十几条可用线路却一次就报失败。）
  }
  return {
    ok: false,
    error: lastError || '所有线路都失败',
    tries: tried,
    bytes: bytesCarry,
    file: outFile,
    ranked,
  }
}
