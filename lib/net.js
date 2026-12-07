// 镜像测速与断点续传下载。只用 Node 内置能力，不依赖任何第三方包。
import { createWriteStream, existsSync, statSync, renameSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'

// 每条镜像的地址改写规则。prefix 型：把原地址接在后面即可。
// GH 代理都支持 releases/download、raw.githubusercontent、archive 这几类地址。
const GH_PROXIES = [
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

// 换成同协议的国内直源（不是代理，是官方镜像站）。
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
    for (const [id, prefix] of GH_PROXIES) {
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

/**
 * 给一条线路测速：拉一个 Range 片段，量出字节/秒。
 * 任何失败都返回 ok:false，不抛错。
 */
export async function probeOne(cand, { bytes = 384_000, timeMs = 3000, connectMs = 12_000 } = {}) {
  // timeMs 只算「收到首字节之后」的测速窗口；建连/首字节单独给 connectMs。
  // 以前两者共用一个计时器，慢网下首字节就要 1~2 秒，窗口直接耗尽 → 全线 AbortError。
  const t = withTimeout(Math.max(timeMs + connectMs, connectMs))
  const started = Date.now()
  let firstByteAt = 0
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
      return { ...cand, ok: false, speed: 0, error: `HTTP ${res.status}` }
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
      if (!firstByteAt) firstByteAt = Date.now()
      got += value.length
      if (Date.now() - firstByteAt >= timeMs) break
    }
    try {
      await reader.cancel()
    } catch {}
    const base = firstByteAt || started
    const secs = Math.max((Date.now() - base) / 1000, 0.05)
    const speed = got / secs
    return { ...cand, ok: got > 0, speed, bytes: got, status: res.status, complete }
  } catch (err) {
    const secs = Math.max((Date.now() - started) / 1000, 0.05)
    const speed = got / secs
    // 超时中断但已经收到数据：按已有数据算速度，仍可用
    if (got > 64 * 1024) return { ...cand, ok: true, speed, bytes: got, partial: true }
    return { ...cand, ok: false, speed: 0, error: String(err?.name || err) }
  } finally {
    t.done()
  }
}

/** 并发测所有线路，按「整体可取回」优先、速度其次排序。 */
export async function probeAll(
  url,
  { timeMs = 3000, signal, concurrency = 3, goodEnough = 1_200_000, totalMs = 8_000 } = {}
) {
  const deadline = Date.now() + totalMs
  const list = candidates(url)
  // 不能一次全发：11 条并发会互相抢带宽，每条都跑不满就被自己的超时掐掉，
  // 结果全部 AbortError，看起来像「所有线路都不通」。分批测。
  const results = new Array(list.length)
  for (let i = 0; i < list.length; i += concurrency) {
    if (signal?.aborted) throw new Error('aborted')
    const batch = list.slice(i, i + concurrency)
    const left = deadline - Date.now()
    // 留出 timeMs 给实际测速，否则「等最慢一条」会把总时间拖过去
    const connectMs = Math.max(1200, Math.min(12_000, left - timeMs))
    const got = await Promise.all(
      batch.map((c) => probeOne(c, { timeMs, connectMs }).catch(() => ({ ...c, ok: false, speed: 0 })))
    )
    got.forEach((r, k) => {
      results[i + k] = r
    })
    // 已经有一条足够快的线路，就不用再等后面几批了
    if (results.some((r) => r && r.ok && r.speed >= goodEnough)) break
    // 总时间到点：拿已测到的结果开工，别让用户干等
    if (Date.now() > deadline && results.some((r) => r && r.ok)) break
  }
  if (signal?.aborted) throw new Error('aborted')
  // 没来得及测的线路放在队尾：不占测速预算，但下载时还能当后备换
  const tested = new Set(results.filter(Boolean).map((r) => r.id))
  for (const c of list) {
    if (!tested.has(c.id)) results.push({ ...c, ok: true, speed: 0, untested: true })
  }
  const list2 = results.filter(Boolean)
  // 小文件会在测速窗口内整段下完：这种线路已经证明可用，排在纯速度之前。
  return list2.sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1
    if (!!a.complete !== !!b.complete) return a.complete ? -1 : 1
    return (b.speed || 0) - (a.speed || 0)
  })
}

/** 选一条要用的线路：直连够快就用直连，否则用最快的镜像。 */
export function pickBest(ranked, { minSpeed = 400 * 1024 } = {}) {
  const live = ranked.filter((r) => r.ok)
  if (live.length === 0) return null
  const direct = live.find((r) => r.id === 'direct')
  const mirror = live.find((r) => r.id !== 'direct')
  // 整段小的文件：谁先验证完整就用谁
  if (direct?.complete) return direct
  if (direct && direct.speed >= minSpeed) return direct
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
  return u
}

/** 断点文件名带上原地址的短哈希：不同文件永不共用 .part。 */
export function partFileFor(outFile, url) {
  const key = createHash('sha1').update(canonicalUrl(url)).digest('hex').slice(0, 10)
  return `${outFile}.${key}.part`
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

/**
 * 下载到文件，带断点续传。onStats 每秒回调一次进度。
 * 返回 { ok, bytes, mirror, file, error }
 */
export async function download(cand, outFile, { onStats, signal, idleTimeoutMs = 20000 } = {}) {
  mkdirSync(dirname(outFile), { recursive: true })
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
      return { ok: false, bytes: have, mirror: cand.name, error: `HTTP ${res.status}` }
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

/**
 * 智能下载：先测所有线路，按阈值挑一条；中途掉速就换下一条并续传。
 * 这就是「直连太慢自动换镜像」的核心。
 */
export async function smartDownload(url, outFile, opts = {}) {
  const {
    minSpeed = 400 * 1024,
    probeMs = 3000,
    onStats,
    onPick,
    signal,
    maxTries = Infinity,   // 默认试完所有可用线路，靠 deadlineMs 兜底
    deadlineMs = 180_000,
    ranked: preRanked = null,
  } = opts

  // 调用方已经测过速就直接复用，别为同一个链接测两遍
  const ranked = preRanked?.length
    ? opts.ranked
    : await probeAll(url, { timeMs: probeMs, signal })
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
    }
  }

  for (let attempt = 0; attempt < maxTries; attempt++) {
    if (signal?.aborted) break
    // 试完还有可用线路、且没超总时间预算，就继续换线
    if (attempt > 0 && Date.now() > deadline) {
      lastError = lastError || '超时'
      break
    }
    const remaining = ranked.filter((r) => r.ok && !tried.includes(r.id))
    const best = pickBest(remaining, { minSpeed })
    if (!best) break
    tried.push(best.id)
    onPick?.({ mirror: best.name, speed: best.speed, url: best.url })

    // 这一条线路自己的中断开关：掉速时真的能把它掐掉
    const att = new AbortController()
    const link = () => att.abort()
    signal?.addEventListener?.('abort', link)

    let slowSince = 0
    let switched = false
    const remainingAfter = ranked.filter((r) => r.ok && !tried.includes(r.id)).length
    const res = await download(best, outFile, {
      signal: att.signal,
      onStats: (s) => {
        if (s.done) return onStats?.(s)
        onStats?.({ ...s, mirror: best.name })
        // 后面没有可换的线路时就不掐断了，否则等于白断
        if (remainingAfter < 1) return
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

    if (res.ok) return { ...res, tries: tried }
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
  }
}
