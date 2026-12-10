// 镜像下载 —— 直连太慢时自动换镜像，支持断点续传；装好自动配源，卸载自动还原。
import { existsSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { probeAll, pickBest, smartDownload, fmtSpeed } from './net.js'
import { ensureConfigured, restoreIfOurs, measure, snapshot } from './lifecycle.js'
import { readState, writeState } from './source.js'
import { summary as healthSummary } from './health.js'
import { createQueue } from './queue.js'
import { ensureFresh as refreshPool } from './pool.js'

const CONNECTIONS = 4 // 大文件分段并发的连接数
const SOURCE_TTL = 5000 // 系统源状态缓存：面板 1.5 秒刷一次，不必每次都读盘
const QUEUE_LIMIT = 5

export const name = 'local-mirror-dl'

const DL_DIR = (() => {
  for (const d of ['/sdcard/Download/DSH-Go', '/sdcard/Download']) {
    try {
      if (existsSync(d)) return d
    } catch {}
  }
  return '/tmp'
})()

const state = {
  url: '',
  file: '',
  bytes: 0,
  total: 0,
  pct: 0,
  speed: 0,
  mirror: '',
  parallel: '',
  status: '空闲',
  rows: [],
  src: { apt: '—', pip: '—', npm: '—' },
  srcMsg: '检查中',
}
let abortCtl = null
let jobToken = 0 // 每次任务 +1，旧任务的回调据此自动失效

// 同一时间只跑一个下载，后来的排队（以前是直接拒掉）
const queue = createQueue({ run: runQueued, limit: QUEUE_LIMIT })

function refreshSource(force = false) {
  if (!force && srcCache.val && Date.now() - srcCache.at < SOURCE_TTL) return
  try {
    const s = snapshot()
    srcCache = { at: Date.now(), val: s }
    state.src = {
      apt: (s.apt[0] || '—').replace(/^https?:\/\//, '').replace(/\/$/, ''),
      pip: (s.pip || '—').replace(/^https?:\/\//, '').replace(/\/$/, ''),
      npm: (s.npm || '—').replace(/^https?:\/\//, '').replace(/\/$/, ''),
    }
    state.srcMsg = s.configuredAt ? '已自动配置' : '未配置'
  } catch {
    state.srcMsg = '读取失败'
  }
}
let srcCache = { at: 0, val: null }

/**
 * 清掉超过 2 天没动过的断点文件。
 * 取消/失败时保留 .part 是为了能续传，但一直没人续就白占手机空间。
 */
const PART_RE = /\.([0-9a-f]{10})\.part$/
function cleanStaleParts(dir, maxAgeMs = 2 * 24 * 3600 * 1000) {
  let removed = 0
  try {
    for (const f of readdirSync(dir)) {
      const full = join(dir, f)
      try {
        const st = statSync(full)
        if (Date.now() - st.mtimeMs <= maxAgeMs) continue
        // 只删自己生成的：<name>.<sha1前十位>.part 和 <name>.parts 目录。
        // 用户自己的 x.part 不碰。
        if (PART_RE.test(f)) {
          unlinkSync(full)
          removed++
        } else if (f.endsWith('.parts') && st.isDirectory()) {
          rmSync(full, { recursive: true, force: true })
          removed++
        }
      } catch {}
    }
  } catch {}
  return removed
}

function nameFrom(url) {
  try {
    const u = new URL(url)
    const raw = basename(decodeURIComponent(u.pathname)) || 'download.bin'
    return raw.replace(/[^\w.\-+]+/g, '_').slice(0, 80)
  } catch {
    return 'download.bin'
  }
}

function snapshotData() {
  const live = queue.active ? '下载中' : state.status
  const snap = queue.snapshot()
  const waitingRows = snap.waiting.length
    ? snap.waiting.slice(0, 6).map((w) => [basename(w.file || '') || '—', '排队'])
    : [['—', '—']]
  return {
    pct: Math.max(0, Math.min(100, Math.round(state.pct))),
    label: `${live} ${state.pct ? Math.round(state.pct) + '%' : ''}`.trim().slice(0, 40),
    caption: state.total
      ? `${(state.bytes / 1048576).toFixed(1)} / ${(state.total / 1048576).toFixed(1)} MB · ${fmtSpeed(state.speed)}`
      : `${fmtSpeed(state.speed)}`.trim(),
    mirror: state.mirror || '—',
    parallel: state.parallel || (queue.active ? `分段 ${CONNECTIONS}` : '—'),
    file: state.file || '—',
    queueLabel: snap.waiting.length ? `排队 ${snap.waiting.length}` : '空',
    queue: waitingRows,
    // 还没测过就把历史档案摆出来，至少能看到哪些线路早就不行了
    rows: state.rows.length ? state.rows : healthSummary(),
    apt: state.src.apt,
    pip: state.src.pip,
    npm: state.src.npm,
    srcMsg: state.srcMsg,
  }
}

/** 队列里的一个任务真正跑起来：测速（可复用已有结果）→ 下载 → 校验。 */
async function runQueued(item) {
  const myToken = ++jobToken
  const myCtl = new AbortController()
  abortCtl = myCtl
  item.__cancel = () => myCtl.abort()
  state.url = item.url
  state.file = item.file
  state.bytes = 0
  state.total = 0
  state.pct = 0
  state.speed = 0
  state.mirror = ''
  state.parallel = ''
  state.status = '测速中'

  const job = smartDownload(item.url, item.file, {
    signal: myCtl.signal,
    ranked: item.ranked,
    minSpeed: 400 * 1024,
    probeMs: 3000,
    connections: CONNECTIONS,
    sha256: item.sha256,
    onPick: (p) => {
      if (myToken !== jobToken) return
      state.mirror = `${p.mirror} ${fmtSpeed(p.speed)}`
      state.status = '下载中'
    },
    onStats: (s) => {
      if (myToken !== jobToken) return
      state.bytes = s.bytes || 0
      state.total = s.total || 0
      state.pct = s.pct || 0
      state.speed = s.speed || 0
      if (s.connections) state.parallel = `分段 ${s.connections}`
      if (s.done) state.status = '完成'
    },
  })
  try {
    const res = await job
    if (myToken === jobToken) {
      state.status = res.ok ? (res.verified ? '完成（校验通过）' : '完成') : '失败'
      if (res.ok) state.pct = 100
    }
    return res
  } finally {
    if (abortCtl === myCtl) abortCtl = null
  }
}

/** 排一个下载任务，返回排到第几个。 */
function enqueue(url, ranked) {
  return queue.add(url, { file: join(DL_DIR, nameFrom(url)), ranked })
}

const FILE_EXT = /\.(zip|7z|rar|gz|tgz|bz2|xz|zst|apk|ipa|jar|whl|deb|rpm|iso|img|exe|dmg|pkg|bin|onnx|safetensors|gguf|pt|mp4|mkv|pdf)$/i
const MIRROR_HOST = /github\.com|githubusercontent\.com|huggingface\.co|nodejs\.org|npmjs\.org|maven\.apache\.org/i

/** 剪贴板里常有一串链接（分享文案）。挑最像「一个文件」的那条。 */
function urlFromText(text) {
  const all = [...String(text || '').matchAll(/https?:\/\/[^\s"'<>()，。；、]+/g)].map((m) => m[0])
  if (!all.length) return ''
  const score = (u) => {
    const bare = u.split('?')[0]
    let n = 0
    if (FILE_EXT.test(bare)) n += 3
    if (MIRROR_HOST.test(u)) n += 2
    if (/\/(download|releases)\//.test(u)) n += 1
    return n
  }
  return all.map((u) => [u, score(u)]).sort((a, b) => b[1] - a[1])[0][0]
}

export function apply(ctx) {
  // 记下这次加载的时间：dispose 时用它区分「引擎重启/热重载」和「真的卸载」。
  // 引擎重启也会走 dispose，那种情况绝不能把用户配好的源还原掉。
  const myLoadAt = Date.now()
  try {
    const st = readState()
    if (st?.owner === 'local-mirror-dl') writeState({ ...st, loadedAt: myLoadAt })
  } catch {}

  // 装好就把源测一遍配好；失败也不影响插件其他功能。
  // disposing 标记防止：测速还没跑完插件就被卸载，配置写进去却再也还原不了。
  let disposing = false
  // 顺手把放了超过 2 天的断点文件清掉
  try {
    cleanStaleParts(DL_DIR)
  } catch {}
  // 延后 25 秒再测速：引擎启动时自己就在占带宽，
  // 立刻测会把各源测成几 KB/s，可能选中一个比官方还慢的源。
  const configTimer = setTimeout(() => {
    if (disposing) return
    ensureConfigured()
      .then((r) => {
        if (disposing) return
        state.srcMsg = r.action === 'skipped' ? '已配置' : r.detail
        refreshSource(true)
      })
      .catch(() => {
        if (disposing) return
        state.srcMsg = '自动配置失败'
        refreshSource(true)
      })
  }, 25_000)

  // 代理池清单一天拉一次（缓存 24 小时），拉不到就继续用内置池
  const poolTimer = setTimeout(() => {
    if (disposing) return
    refreshPool({ timeoutMs: 3500 }).catch(() => {})
  }, 60_000)

  ctx.inject(['dshGo'], (ctx) => {
    // ── 胶囊：剪贴板里的链接 → 测速 → 排队下载 ────────────────────────
    ctx.dshGo.on('boost', (scope, event) => {
      const zh = !String(event.locale).startsWith('en')
      const url = urlFromText(scope.clipboard)
      if (!url) return { toast: zh ? '剪贴板里没有下载链接' : 'No download link in the clipboard' }
      if (queue.waiting.length >= QUEUE_LIMIT) return { toast: zh ? '队列满了，先清一下' : 'Queue is full' }

      return {
        pending: { label: zh ? '正在测速' : 'Probing routes', timeoutMs: 30_000 },
        result: async () => {
          const ranked = await probeAll(url, { timeMs: 2500 })
          const best = pickBest(ranked, { minSpeed: 400 * 1024 })
          state.rows = ranked.slice(0, 6).map((r) => [r.name, r.ok ? fmtSpeed(r.speed) : '不通'])
          if (!best) {
            const notFound = ranked.some((r) => /HTTP 404|HTTP 403|HTTP 410/.test(r.error || ''))
            return {
              toast: notFound
                ? zh ? '文件不存在或没有权限' : 'File missing or forbidden'
                : zh ? '所有线路都不通' : 'Every route failed',
            }
          }
          const added = enqueue(url, ranked)
          if (!added.ok) return { toast: zh ? '队列满了' : 'Queue is full' }
          const pos = added.position
          return {
            copy: best.url,
            toast: pos > 1
              ? zh ? `已排队，第 ${pos} 个` : `Queued at #${pos}`
              : `${best.name} ${fmtSpeed(best.speed)}，已开始下载`,
          }
        },
      }
    })

    // ── 面板：下载进度 + 队列 + 系统源状态 ────────────────────────────
    ctx.dshGo.panel('mirrors', {
      view: () => ({
        v: 2,
        type: 'stack',
        title: '镜像下载',
        children: [
          { type: 'text', text: '直连低于 400 KB/s 自动换镜像，断点续传。', tone: 'muted' },
          {
            type: 'progress',
            value: { $: 'data.pct' },
            max: 100,
            label: { $: 'data.label' },
            caption: { $: 'data.caption' },
          },
          {
            type: 'keyValue',
            items: [
              ['线路', { $: 'data.mirror' }],
              ['分段', { $: 'data.parallel' }],
              ['排队', { $: 'data.queueLabel' }],
              ['文件', { $: 'data.file' }],
            ],
          },
          {
            type: 'actions',
            items: [
              { label: '重新测速', action: 'rescan', icon: 'refresh' },
              { label: '取消下载', action: 'cancel', icon: 'stop' },
              { label: '清空队列', action: 'clearQueue', icon: 'clear' },
              { label: '复制路径', action: 'copyPath', icon: 'copy' },
            ],
          },
          { type: 'table', columns: ['排队', '状态'], rows: { $: 'data.queue' } },
          { type: 'divider' },
          { type: 'text', text: { $: 'data.srcMsg' }, style: { size: 'title', weight: 'bold' } },
          {
            type: 'keyValue',
            items: [
              ['apt', { $: 'data.apt' }],
              ['pip', { $: 'data.pip' }],
              ['npm', { $: 'data.npm' }],
            ],
          },
          { type: 'table', columns: ['镜像', '速度'], rows: { $: 'data.rows' } },
        ],
      }),
      data: (scope, emit) => {
        refreshSource()
        emit(snapshotData())
        const t = setInterval(() => emit(snapshotData()), 1500)
        return () => clearInterval(t)
      },
      actions: {
        rescan: async (scope, event) => {
          const zh = !String(event?.locale).startsWith('en')
          return {
            pending: { label: zh ? '正在测速' : 'Probing routes', timeoutMs: 30_000 },
            result: async () => {
              const r = await measure()
              if (r.bestApt || r.bestPip) {
                await ensureConfigured()
                refreshSource(true)
              }
              if (state.url) {
                const ranked = await probeAll(state.url, { timeMs: 2500 })
                state.rows = ranked.slice(0, 6).map((x) => [x.name, x.ok ? fmtSpeed(x.speed) : '不通'])
              }
              return { patch: snapshotData(), toast: zh ? '测速完成' : 'Probe finished' }
            },
          }
        },
        copyPath: () => {
          if (!state.file) return { toast: '还没有下载过' }
          return { copy: state.file, toast: '路径已复制' }
        },
        cancel: () => {
          const r = queue.cancelActive()
          if (!r.ok) return { toast: '没有在跑的下载' }
          state.status = '已取消'
          return { patch: snapshotData(), toast: '已取消' }
        },
        clearQueue: () => {
          const n = queue.clearWaiting()
          return {
            patch: snapshotData(),
            toast: n ? `清掉 ${n} 个排队` : '队列是空的',
          }
        },
      },
    })
  })

  // 插件停用/卸载时自动还原；只还原自己写的配置。
  // 注意：cordis 没有 'dispose' 事件，必须用 ctx.effect 返回清理函数。
  ctx.effect(() => {
    return () => {
      disposing = true
      clearTimeout(configTimer)
      clearTimeout(poolTimer)
      try {
        queue.cancelActive()
      } catch {}
      // 延迟两秒再决定要不要还原：重启/热重载会立刻有新实例写 loadedAt，
      // 只有真的卸载（没人接手）才还原。以前是无条件还原，导致每次重启引擎
      // 源配置都被打回官方，然后再配一遍。
      const timer = setTimeout(() => {
        try {
          const st = readState()
          if (st?.loadedAt && st.loadedAt > myLoadAt) return
          restoreIfOurs()
        } catch {}
      }, 2000)
      timer.unref?.()
    }
  }, 'local-mirror-dl:restore-sources')
}
