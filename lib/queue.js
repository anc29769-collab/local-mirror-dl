// 下载队列：同一时间只跑一个任务，后来的排队等着。
// 单独抽出来是为了能测——纯状态机，不依赖 dshGo 桥。
//
// 以前第二个链接会被直接拒绝（「已有下载在跑」），用户得自己盯着等。
// 现在排队，面板能看到「还在等几个」。

export function createQueue({ run, limit = 5, historySize = 5, onChange } = {}) {
  const waiting = []
  const history = []
  let active = null
  let seq = 0
  let pumping = false

  const notify = () => {
    try {
      onChange?.()
    } catch {}
  }

  function snapshot() {
    return {
      active: active
        ? {
            id: active.id,
            url: active.url,
            file: active.file,
            pct: active.pct || 0,
            status: active.status,
          }
        : null,
      waiting: waiting.map((i) => ({ id: i.id, file: i.file, status: i.status })),
      history: history.map((i) => ({ file: i.file, status: i.status, error: i.error || '' })),
      busy: !!active,
    }
  }

  async function pump() {
    if (pumping) return
    pumping = true
    try {
      while (!active && waiting.length) {
        const item = waiting.shift()
        active = item
        item.status = 'running'
        notify()
        try {
          const res = await run(item)
          item.status = res?.ok ? 'done' : 'failed'
          item.error = res?.error || ''
        } catch (err) {
          item.status = 'failed'
          item.error = String(err?.message || err)
        }
        active = null
        history.unshift({ file: item.file, status: item.status, error: item.error })
        if (history.length > historySize) history.pop()
        notify()
      }
    } finally {
      pumping = false
    }
  }

  /** 加一个任务。队满返回 { ok:false, reason:'queue-full' }。 */
  function add(url, extra = {}) {
    if (waiting.length >= limit) return { ok: false, reason: 'queue-full', waiting: waiting.length }
    const item = { id: ++seq, url, file: extra.file || '', status: 'waiting', pct: 0, ...extra }
    waiting.push(item)
    notify()
    pump()
    return { ok: true, item, position: waiting.length + (active ? 1 : 0) }
  }

  /** 取消正在跑的那个（排队的保留）。 */
  function cancelActive() {
    if (!active) return { ok: false, reason: 'idle' }
    const file = active.file
    active.__cancel?.()
    return { ok: true, file }
  }

  /** 清掉还没开始的。 */
  function clearWaiting() {
    const n = waiting.length
    waiting.length = 0
    notify()
    return n
  }

  return {
    add,
    snapshot,
    cancelActive,
    clearWaiting,
    get active() {
      return active
    },
    get waiting() {
      return waiting
    },
    get history() {
      return history
    },
  }
}
