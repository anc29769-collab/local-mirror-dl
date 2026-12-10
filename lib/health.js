// 线路健康档案：记住每条镜像最近的表现。
//
// 为什么要这个：线路池里一半以上的 GitHub 代理是死的（实测 10 条里 7 条
// TypeError / 超时）。每次测速都从头去等它们超时，用户点一下要干等 8 秒才
// 看到第一个字节。把「刚死过的」记下来，下次直接排到队尾不花预算。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const DIR = process.env.MIRROR_BACKUP || process.env.MIRROR_STATE_DIR || '/root/.mirror-backup'
const FILE = `${DIR}/lines.json`
const BLACK_MS = 6 * 3600 * 1000   // 连续失败两次 → 6 小时内不再花预算测它
const STALE_MS = 7 * 24 * 3600 * 1000
const MAX_FAIL = 2

let cache = null

function empty() {
  return { v: 1, lines: {} }
}

export function load() {
  if (cache) return cache
  let db = empty()
  try {
    const raw = JSON.parse(readFileSync(FILE, 'utf8'))
    if (raw && typeof raw.lines === 'object') db = raw
  } catch {}
  // 顺手丢掉一周没动过的记录，文件不会越积越大
  const now = Date.now()
  for (const [id, r] of Object.entries(db.lines)) {
    if (!r || now - (r.updatedAt || 0) > STALE_MS) delete db.lines[id]
  }
  cache = db
  return cache
}

export function save() {
  if (!cache) return
  try {
    mkdirSync(DIR, { recursive: true })
    writeFileSync(FILE, JSON.stringify(cache, null, 2))
  } catch {}
}

export function info(id) {
  return load().lines[id] || null
}

export function blacked(id, now = Date.now()) {
  const r = info(id)
  return !!(r && r.blackUntil && r.blackUntil > now)
}

/** 一批测速结果一次性入库：成功记速度、清零失败；失败累计，连续两次拉黑。 */
export function recordMany(rows, now = Date.now()) {
  if (!Array.isArray(rows) || !rows.length) return
  const db = load()
  let dirty = false
  for (const r of rows) {
    if (!r || !r.id) continue
    const prev = db.lines[r.id] || { ok: 0, fail: 0, speed: 0 }
    if (r.ok) {
      db.lines[r.id] = {
        ok: (prev.ok || 0) + 1,
        fail: 0,
        speed: Math.round(r.speed || 0),
        blackUntil: 0,
        updatedAt: now,
      }
    } else {
      const fail = (prev.fail || 0) + 1
      db.lines[r.id] = {
        ok: prev.ok || 0,
        fail,
        speed: prev.speed || 0,
        // 直连是唯一保底：网络抖动一下也不该把它关小黑屋
        blackUntil: fail >= MAX_FAIL && r.id !== 'direct' ? now + BLACK_MS : 0,
        updatedAt: now,
      }
    }
    dirty = true
  }
  if (dirty) save()
}

export function record(id, res) {
  recordMany([{ id, ...res }])
}

/** 排顺序：直连永远第一（够快就根本不该绕），其余按健康度，再按最近速度。 */
export function rank(list, now = Date.now()) {
  return [...list].sort((a, b) => {
    if (a.id === b.id) return 0
    if (a.id === 'direct') return -1
    if (b.id === 'direct') return 1
    const ba = blacked(a.id, now)
    const bb = blacked(b.id, now)
    if (ba !== bb) return ba ? 1 : -1
    const fa = info(a.id)?.fail ? 1 : 0
    const fb = info(b.id)?.fail ? 1 : 0
    if (fa !== fb) return fa - fb
    return (info(b.id)?.speed || 0) - (info(a.id)?.speed || 0)
  })
}

/** 面板用：把档案压成几行给你看哪些线路还能用。不给 ids 就列全部。 */
export function summary(ids) {
  const db = load()
  const list = ids && ids.length ? ids : Object.keys(db.lines)
  return list
    .map((id) => {
      const r = db.lines[id]
      if (!r) return [id, '没测过']
      if (blacked(id)) return [id, `暂停 ${Math.round((r.blackUntil - Date.now()) / 60000)} 分钟`]
      if (r.fail) return [id, `刚失败 ${r.fail} 次`]
      const s = r.speed >= 1048576 ? `${(r.speed / 1048576).toFixed(1)} MB/s` : `${Math.max(1, Math.round(r.speed / 1024))} KB/s`
      return [id, s]
    })
    .slice(0, 8)
}
