// 镜像下载 —— 直连太慢时自动换镜像，支持断点续传；装好自动配源，卸载自动还原。
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { probeAll, pickBest, smartDownload, fmtSpeed } from './net.js'
import { ensureConfigured, restoreIfOurs, measure, snapshot } from './lifecycle.js'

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
  status: '空闲',
  rows: [],
  src: { apt: '—', pip: '—', npm: '—' },
  srcMsg: '检查中',
}
let abortCtl = null
let task = null
let draining = null   // 已取消但还没彻底收尾的旧任务
let jobSeq = 0        // 每次新任务 +1，旧任务的回调据此自动失效

function refreshSource() {
  try {
    const s = snapshot()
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

/**
 * 清掉超过 2 天没动过的断点文件。
 * 取消/失败时保留 .part 是为了能续传，但一直没人续就白占手机空间。
 */
function cleanStaleParts(dir, maxAgeMs = 2 * 24 * 3600 * 1000) {
  let removed = 0
  try {
    for (const f of readdirSync(dir)) {
      if (!f.includes('.part')) continue
      const full = join(dir, f)
      try {
        if (Date.now() - statSync(full).mtimeMs > maxAgeMs) {
          unlinkSync(full)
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
  const live = task ? '下载中' : state.status
  return {
    pct: Math.max(0, Math.min(100, Math.round(state.pct))),
    label: `${live} ${state.pct ? Math.round(state.pct) + '%' : ''}`.trim().slice(0, 40),
    caption: state.total
      ? `${(state.bytes / 1048576).toFixed(1)} / ${(state.total / 1048576).toFixed(1)} MB · ${fmtSpeed(state.speed)}`
      : `${fmtSpeed(state.speed)}`.trim(),
    mirror: state.mirror || '—',
    file: state.file || '—',
    rows: state.rows.length ? state.rows : [['—', '—']],
    apt: state.src.apt,
    pip: state.src.pip,
    npm: state.src.npm,
    srcMsg: state.srcMsg,
  }
}

async function runDownload(url, ranked) {
  if (task) return { ok: false, busy: true }
  // 上一个任务刚被取消、还在关句柄：等它收完尾再开新的，避免抢同一个 .part
  if (draining) {
    try {
      await draining
    } catch {}
    draining = null
    if (task) return { ok: false, busy: true }
  }
  const myId = ++jobSeq
  state.url = url
  state.file = join(DL_DIR, nameFrom(url))
  state.bytes = 0
  state.total = 0
  state.pct = 0
  state.speed = 0
  state.mirror = ''
  state.status = '测速中'

  abortCtl = new AbortController()
  const job = smartDownload(url, state.file, {
    signal: abortCtl.signal,
    ranked,
    minSpeed: 400 * 1024,
    probeMs: 3000,
    onPick: (p) => {
      if (myId !== jobSeq) return
      state.mirror = `${p.mirror} ${fmtSpeed(p.speed)}`
      state.status = '下载中'
    },
    onStats: (s) => {
      if (myId !== jobSeq) return
      state.bytes = s.bytes || 0
      state.total = s.total || 0
      state.pct = s.pct || 0
      state.speed = s.speed || 0
      if (s.done) state.status = '完成'
    },
  })
  task = job
  try {
    const res = await job
    if (myId === jobSeq) {
      state.status = res.ok ? '完成' : '失败'
      if (res.ok) state.pct = 100
    }
    return res
  } finally {
    if (task === job) {
      task = null
      abortCtl = null
    }
  }
}

function urlFromText(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>()，。；]+/)
  return m ? m[0] : ''
}

export function apply(ctx) {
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
        refreshSource()
      })
      .catch(() => {
        if (disposing) return
        state.srcMsg = '自动配置失败'
        refreshSource()
      })
  }, 25_000)

  ctx.inject(['dshGo'], (ctx) => {
    // ── 胶囊：剪贴板里的链接 → 测速 → 后台下载 ────────────────────────
    ctx.dshGo.on('boost', (scope, event) => {
      const zh = !String(event.locale).startsWith('en')
      const url = urlFromText(scope.clipboard)
      if (!url) return { toast: zh ? '剪贴板里没有下载链接' : 'No download link in the clipboard' }
      if (task) return { toast: zh ? '已有下载在跑，先取消' : 'A download is already running' }

      return {
        pending: { label: zh ? '正在测速' : 'Probing routes', timeoutMs: 30_000 },
        result: async () => {
          const ranked = await probeAll(url, { timeMs: 2500 })
          const best = pickBest(ranked, { minSpeed: 400 * 1024 })
          state.rows = ranked.slice(0, 6).map((r) => [r.name, r.ok ? fmtSpeed(r.speed) : '不通'])
          if (!best) return { toast: zh ? '所有线路都不通' : 'Every route failed' }
          runDownload(url, ranked).catch(() => {})
          return { copy: best.url, toast: `${best.name} ${fmtSpeed(best.speed)}，已开始下载` }
        },
      }
    })

    // ── 面板：下载进度 + 系统源状态 ────────────────────────────────────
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
              ['文件', { $: 'data.file' }],
            ],
          },
          {
            type: 'actions',
            items: [
              { label: '重新测速', action: 'rescan', icon: 'refresh' },
              { label: '取消下载', action: 'cancel', icon: 'stop' },
            ],
          },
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
                refreshSource()
              }
              if (state.url) {
                const ranked = await probeAll(state.url, { timeMs: 2500 })
                state.rows = ranked.slice(0, 6).map((x) => [x.name, x.ok ? fmtSpeed(x.speed) : '不通'])
              }
              return { patch: snapshotData(), toast: zh ? '测速完成' : 'Probe finished' }
            },
          }
        },
        cancel: () => {
          const job = task
          if (job) {
            abortCtl?.abort()
            // 立刻腾出位置，用户可以马上重下；旧任务在后台把句柄收干净
            task = null
            abortCtl = null
            jobSeq++ // 让旧任务后续的 onStats/结果不再覆盖界面
            draining = job.finally(() => {})
            draining.catch(() => {})
          }
          state.status = '已取消'
          return { patch: snapshotData(), toast: '已取消' }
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
      try {
        restoreIfOurs()
      } catch {}
    }
  }, 'local-mirror-dl:restore-sources')
}
