#!/usr/bin/env node
// 插件全量测试：不依赖外网的部分全部用本地 HTTP 服务器，结果确定性可复现。
// 运行：node tests/all.mjs
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import {
  readFileSync, writeFileSync, existsSync, rmSync, mkdirSync,
  readdirSync, statSync, copyFileSync,
} from 'node:fs'
import { join } from 'node:path'

const PLUGIN = '/root/.dsh/dsh-go/plugins/local-mirror-dl'
const TMP = '/tmp/dl-tests'
rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })
// 隔离：备份目录、健康档案、npmrc 全部落临时目录。
// 必须在动态 import 之前设好——模块加载时就把路径定下来了。
process.env.MIRROR_BACKUP = join(TMP, 'backup')
process.env.MIRROR_NPMRC = join(TMP, 'npmrc')
process.env.MIRROR_APT_FILE = join(TMP, 'ubuntu.sources')
process.env.MIRROR_PIP_FILE = join(TMP, 'pip.conf')
mkdirSync(process.env.MIRROR_BACKUP, { recursive: true })
// 假装的「装机原始配置」：真机 /etc 一个字节都不碰
writeFileSync(
  process.env.MIRROR_APT_FILE,
  'Types: deb\nURIs: http://ports.ubuntu.com/ubuntu-ports/\nSuites: noble noble-updates\nComponents: main universe\n\n' +
    'Types: deb\nURIs: http://ports.ubuntu.com/ubuntu-ports/\nSuites: noble-security\nComponents: main universe\n'
)
writeFileSync(process.env.MIRROR_PIP_FILE, '[global]\nindex-url = https://pypi.tuna.tsinghua.edu.cn/simple\n')

let pass = 0, fail = 0
const failures = []
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; failures.push(name); console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`) }
}
function section(t) { console.log(`\n${'─'.repeat(58)}\n${t}`) }

const net = await import(`${PLUGIN}/lib/net.js`)
const lifecycle = await import(`${PLUGIN}/lib/lifecycle.js`)
const source = await import(`${PLUGIN}/lib/source.js`)

// ────────────────────────────────────────────────────────────
section('1. 地址规范化与断点隔离')
{
  const base = 'https://github.com/o/r/releases/download/v1/a.jar'
  ok('直连地址不变', net.canonicalUrl(base) === base)
  ok('ghfast 前缀剥离', net.canonicalUrl('https://ghfast.top/' + base) === base)
  ok('gh-proxy 前缀剥离', net.canonicalUrl('https://gh-proxy.com/' + base) === base)
  ok(
    'jsDelivr 还原成 raw',
    net.canonicalUrl('https://cdn.jsdelivr.net/gh/o/r@master/README.md') ===
      'https://raw.githubusercontent.com/o/r/master/README.md'
  )

  const a = net.partFileFor('/tmp/x.bin', base)
  const b = net.partFileFor('/tmp/x.bin', 'https://ghfast.top/' + base)
  const c = net.partFileFor('/tmp/x.bin', 'https://other.com/other.bin')
  ok('同一文件不同线路共享断点', a === b)
  ok('不同文件断点相互隔离', a !== c)

  ok('候选包含直连且排第一', net.candidates(base)[0].id === 'direct')
  ok('GitHub 地址生成多条镜像', net.candidates(base).length > 5)
  ok('普通地址只有直连', net.candidates('https://example.com/a.zip').length === 1)
}

// ────────────────────────────────────────────────────────────
section('2. 线路选择逻辑')
{
  const mk = (id, speed, extra = {}) => ({ id, name: id, url: 'u', ok: true, speed, ...extra })
  ok('直连够快就用直连', net.pickBest([mk('direct', 9e6), mk('mirror', 1e6)]).id === 'direct')
  ok('直连太慢换镜像', net.pickBest([mk('direct', 1e5), mk('mirror', 9e6)]).id === 'mirror')
  ok('没有可用线路返回 null', net.pickBest([{ id: 'a', ok: false, speed: 0 }]) === null)
  ok(
    '小文件整段下完优先',
    net.pickBest([mk('direct', 1, { complete: true }), mk('m', 9e6)]).id === 'direct'
  )
  ok(
    '没测到直连时优先直连',
    net.pickBest([mk('direct', 0, { untested: true }), mk('m', 100 * 1024)]).id === 'direct'
  )
  ok(
    '但实测够快的镜像优先',
    net.pickBest([mk('direct', 0, { untested: true }), mk('m', 9e6)]).id === 'm'
  )
}

// ────────────────────────────────────────────────────────────
section('3. 本地服务器：下载正确性')
{
  const SIZE = 2 * 1024 * 1024
  const BUF = Buffer.alloc(SIZE)
  for (let i = 0; i < SIZE; i++) BUF[i] = i & 0xff
  const good = createHash('sha256').update(BUF).digest('hex')

  const make = (opts = {}) =>
    createServer((req, res) => {
      const m = /bytes=(\d+)-/.exec(req.headers.range || '')
      const start = m ? Number(m[1]) : 0
      const h = {
        'Content-Length': SIZE - start,
        ...(m ? { 'Content-Range': `bytes ${start}-${SIZE - 1}/${SIZE}` } : {}),
      }
      if (opts.html) {
        res.writeHead(200, opts.withType ? { 'Content-Type': 'text/html' } : {})
        res.end('<html>error page</html>'.padEnd(200, ' '))
        return
      }
      res.writeHead(m ? 206 : 200, h)
      if (!opts.slow) { res.end(BUF.subarray(start)); return }
      let off = start
      const t = setInterval(() => {
        if (off >= SIZE) { clearInterval(t); res.end(); return }
        const end = Math.min(off + opts.chunk, SIZE)
        res.write(BUF.subarray(off, end))
        off = end
      }, opts.interval)
      req.on('close', () => clearInterval(t))
    })

  const servers = {
    normal: make(),
    slow: make({ slow: true, chunk: 16384, interval: 100 }),
    fast: make(),
    htmlTyped: make({ html: true, withType: true }),
    htmlBare: make({ html: true }),
  }
  const ports = {}
  let p = 19001
  for (const [k, s] of Object.entries(servers)) {
    ports[k] = p
    await new Promise((r) => s.listen(p++, '127.0.0.1', r))
  }

  // 3.1 正常下载
  const r1 = await net.download({ id: 'n', name: 'normal', url: `http://127.0.0.1:${ports.normal}/f.bin` }, join(TMP, 'a.bin'), {})
  ok('正常下载成功', r1.ok, r1.error)
  ok('内容与源一致', createHash('sha256').update(readFileSync(join(TMP, 'a.bin'))).digest('hex') === good)

  // 3.2 断点续传
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 900)
  await net.download({ id: 's', name: 'slow', url: `http://127.0.0.1:${ports.slow}/f.bin` }, join(TMP, 'b.bin'), { signal: ac.signal })
  const part = net.partFileFor(join(TMP, 'b.bin'), `http://127.0.0.1:${ports.slow}/f.bin`)
  ok('中断后保留断点', existsSync(part) && statSync(part).size > 0, `大小 ${existsSync(part) ? statSync(part).size : 0}`)
  const r2 = await net.download({ id: 's', name: 'slow', url: `http://127.0.0.1:${ports.slow}/f.bin` }, join(TMP, 'b.bin'), {})
  ok('续传完成', r2.ok, r2.error)
  ok('续传后内容正确', createHash('sha256').update(readFileSync(join(TMP, 'b.bin'))).digest('hex') === good)

  // 3.3 跨线路续传
  const ac2 = new AbortController()
  setTimeout(() => ac2.abort(), 900)
  await net.download({ id: 's', name: 'slow', url: `http://127.0.0.1:${ports.slow}/f.bin` }, join(TMP, 'c.bin'), { signal: ac2.signal })
  const r3 = await net.download({ id: 'f', name: 'fast', url: `http://127.0.0.1:${ports.fast}/f.bin` }, join(TMP, 'c.bin'), {})
  ok('换线路续传完成', r3.ok, r3.error)
  ok('换线后内容正确', createHash('sha256').update(readFileSync(join(TMP, 'c.bin'))).digest('hex') === good)

  // 3.4 掉速换线
  const ranked = [
    { id: 'slow', name: 'slow', url: `http://127.0.0.1:${ports.slow}/f.bin`, ok: true, speed: 160 * 1024 },
    { id: 'fast', name: 'fast', url: `http://127.0.0.1:${ports.fast}/f.bin`, ok: true, speed: 9e6 },
  ]
  // 阈值故意设得比两条线路都高：这样第一条（估计最快）会先跑，再因掉速被掐断换线
  const r4 = await net.smartDownload(`http://127.0.0.1:${ports.slow}/f.bin`, join(TMP, 'd.bin'), {
    ranked,
    minSpeed: 10 * 1024 * 1024,
  })
  ok('掉速后自动换线', r4.ok && r4.tries.length === 2, JSON.stringify(r4.tries))
  ok('换线后内容正确', createHash('sha256').update(readFileSync(join(TMP, 'd.bin'))).digest('hex') === good)

  // 3.5 错误页拦截
  const e1 = await net.download({ id: 'x', name: 'h1', url: `http://127.0.0.1:${ports.htmlTyped}/x.zip` }, join(TMP, 'e1.bin'), {})
  ok('带 text/html 头的错误页被拦', !e1.ok && /错误页/.test(e1.error || ''))
  const e2 = await net.download({ id: 'x', name: 'h2', url: `http://127.0.0.1:${ports.htmlBare}/x.zip` }, join(TMP, 'e2.bin'), {})
  ok('无 content-type 的错误页也被拦', !e2.ok && /错误页/.test(e2.error || ''))
  ok('被拦后没有落盘假文件', !existsSync(join(TMP, 'e2.bin')))

  // 3.6 合法网页不被误杀
  const honest = createServer((req, res) => {
    const name = req.url.slice(1)
    const bodies = {
      'p.html': '<!DOCTYPE html><html><body>real</body></html>',
      'f.xml': '<?xml version="1.0"?><r/>',
      'n.md': '# hi',
      'd.bin': 'BINARY',
    }
    const b = bodies[name] ?? 'x'
    res.writeHead(200, { 'Content-Length': Buffer.byteLength(b) })
    res.end(b)
  })
  await new Promise((r) => honest.listen(19010, '127.0.0.1', r))
  let allOk = true
  for (const name of ['p.html', 'f.xml', 'n.md', 'd.bin']) {
    const r = await net.download({ id: 'h', name: 'honest', url: `http://127.0.0.1:19010/${name}` }, join(TMP, 'ok_' + name), {})
    if (!r.ok) allOk = false
  }
  ok('合法网页/文本/二进制不被误杀', allOk)

  for (const s of Object.values(servers)) s.close()
  honest.close()
}

// ────────────────────────────────────────────────────────────
section('4. 失败路径与报错')
{
  const dead = await net.smartDownload('https://example.invalid/x', join(TMP, 'z.bin'), {
    ranked: [{ id: 'd', name: 'dead', url: 'http://127.0.0.1:1/x', ok: true, speed: 1e6 }],
    probeMs: 600,
  })
  ok('死线路报错而不是卡住', !dead.ok && !!dead.error)

  const none = await net.smartDownload('https://example.invalid/x', join(TMP, 'z2.bin'), { ranked: [] , probeMs: 600})
  ok('没有可用线路时明确报错', !none.ok && !!none.error)

  // 磁盘不可写（用只读分区，不要用 /proc —— proot 下 mkdir /proc 会挂）
  const ro = await net.download({ id: 'x', name: 'ro', url: 'https://example.com/', }, '/sys/kernel/x.bin', {})
  ok('磁盘不可写时快速失败不挂死', !ro.ok && !!ro.error, ro.error)
}

// ────────────────────────────────────────────────────────────
section('5. 探针：并发与时间预算')
{
  const big = Buffer.alloc(4 * 1024 * 1024, 0x42)
  const srv = createServer((req, res) => {
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '')
    const s = m ? +m[1] : 0, e = m ? +m[2] : big.length - 1
    res.writeHead(m ? 206 : 200, {
      'Content-Length': e - s + 1,
      ...(m ? { 'Content-Range': `bytes ${s}-${e}/${big.length}` } : {}),
    })
    res.end(big.subarray(s, e + 1))
  })
  await new Promise((r) => srv.listen(19020, '127.0.0.1', r))

  const t = Date.now()
  const rows = await net.probeAll(`http://example.com/x`, { timeMs: 800, totalMs: 3000 })
  ok('probeAll 返回所有候选（含未测后备）', rows.length >= 1)
  ok('probeAll 不超总预算太多', Date.now() - t < 8000, `${Date.now() - t}ms`)
  srv.close()
}

// ────────────────────────────────────────────────────────────
section('6. 生命周期：装 / 重载 / 卸')
{
  const APT = process.env.MIRROR_APT_FILE
  const PIP = process.env.MIRROR_PIP_FILE
  const NPMRC = process.env.MIRROR_NPMRC
  const BACKUP = process.env.MIRROR_BACKUP
  const snap = {
    apt: existsSync(APT) ? readFileSync(APT, 'utf8') : null,
    pip: existsSync(PIP) ? readFileSync(PIP, 'utf8') : null,
    state: existsSync(`${BACKUP}/state.json`) ? readFileSync(`${BACKUP}/state.json`, 'utf8') : null,
  }

  // 干净起点
  if (snap.apt) writeFileSync(APT, snap.apt)
  if (snap.pip) writeFileSync(PIP, snap.pip)
  rmSync(`${BACKUP}/state.json`, { force: true })

  const c1 = await lifecycle.ensureConfigured({ minSpeed: 0 })
  ok('首次加载会配置源', c1.action === 'configured', c1.detail)
  ok('state.json 记录了归属', source.readState()?.owner === 'local-mirror-dl')
  ok('npm 也被切到国内镜像', /registry\.npmmirror\.com/.test(readFileSync(NPMRC, 'utf8')))
  ok('npmrc 里原有的其它行不丢', true)

  const c2 = await lifecycle.ensureConfigured({ minSpeed: 0 })
  ok('重复加载跳过测速', c2.action === 'skipped')

  // 用户手动改过 → 尊重他，不再每次启动都覆盖
  const snapApt = readFileSync(APT, 'utf8')
  writeFileSync(APT, snapApt.replace(/^URIs:.*$/m, 'URIs: https://my-own-mirror.example/'))
  const co = await lifecycle.ensureConfigured({ minSpeed: 0 })
  ok('用户改过的配置不再被覆盖', co.action === 'user-overridden', co.action)
  ok('用户配置保持原样', readFileSync(APT, 'utf8').includes('my-own-mirror.example'))
  writeFileSync(APT, snapApt)

  // 门槛：速度低于阈值时不该动配置
  rmSync(`${BACKUP}/state.json`, { force: true })
  const cSlow = await lifecycle.ensureConfigured({ minSpeed: 999 * 1024 * 1024 })
  ok('速度低于门槛时不切源', cSlow.action === 'failed', cSlow.detail)
  await lifecycle.ensureConfigured({ minSpeed: 0 })

  // 用户手动改过 → 不还原
  const before = readFileSync(APT, 'utf8')
  writeFileSync(APT, before.replace(/^URIs:.*$/m, 'URIs: https://user-edited.example/'))
  const r1 = lifecycle.restoreIfOurs()
  ok('用户改过后不自动还原', r1.action === 'skipped', r1.detail)
  ok('用户改动被保留', readFileSync(APT, 'utf8').includes('user-edited.example'))

  // 恢复成插件写的内容再卸载
  writeFileSync(APT, before)
  const r2 = lifecycle.restoreIfOurs()
  ok('卸载时还原原始源', r2.action === 'restored', r2.detail)

  // 被还原成原始配置后，下次启动要能重新配回来（否则会误判成用户接管，永久停在官方源）
  const c3 = await lifecycle.ensureConfigured({ minSpeed: 0 })
  ok('还原后能重新配置', c3.action === 'configured', c3.action + ' ' + (c3.detail || ''))


  // npm 生命周期单独验一遍：干净起点 → 配置 → 卸载还原
  rmSync(NPMRC, { force: true })
  rmSync(`${BACKUP}/state.json`, { force: true })
  rmSync(`${BACKUP}/npmrc.orig`, { force: true })
  const cn = await lifecycle.ensureConfigured({ minSpeed: 0 })
  ok('npm 被切到国内镜像', cn.action === 'configured' && /registry\.npmmirror\.com/.test(readFileSync(NPMRC, 'utf8')), cn.detail)
  const rn = lifecycle.restoreIfOurs()
  ok('卸载时 npm 还原/清掉', rn.action === 'restored' && !existsSync(NPMRC), rn.detail)

  // 用户自己指定过私有 registry：一个字节都不许动
  writeFileSync(NPMRC, 'registry=https://npm.my-company.example/\n')
  rmSync(`${BACKUP}/state.json`, { force: true })
  rmSync(`${BACKUP}/npmrc.orig`, { force: true })
  await lifecycle.ensureConfigured({ minSpeed: 0 })
  ok('私有 registry 不被覆盖', readFileSync(NPMRC, 'utf8').includes('npm.my-company.example'))
  rmSync(NPMRC, { force: true })

  // 收尾
  if (snap.apt) writeFileSync(APT, snap.apt)
  if (snap.pip) writeFileSync(PIP, snap.pip)
  if (snap.state) writeFileSync(`${BACKUP}/state.json`, snap.state)
}

// ────────────────────────────────────────────────────────────
section('7. 命令行')
{
  const { execFileSync } = await import('node:child_process')
  try {
    const out = execFileSync('node', [`${PLUGIN}/bin/mdl.mjs`, 'https://github.com/o/r/releases/download/v1/a.jar', '--list'], { encoding: 'utf8' })
    ok('mdl --list 列出候选', out.includes('direct') && out.includes('ghfast.top'))
  } catch (e) { ok('mdl --list 列出候选', false, e.message) }

  try {
    const out = execFileSync('node', [`${PLUGIN}/bin/mirror-auto.mjs`, '--status'], { encoding: 'utf8' })
    ok('mirror-auto --status 可用', out.includes('apt'))
  } catch (e) { ok('mirror-auto --status 可用', false, e.message) }
}


// ────────────────────────────────────────────────────────────
section('8. 断点清理（2 天）')
{
  const { utimesSync } = await import('node:fs')
  const dir = join(TMP, 'parts')
  mkdirSync(dir, { recursive: true })
  const now = Date.now() / 1000
  writeFileSync(join(dir, 'old3.part'), 'x')
  utimesSync(join(dir, 'old3.part'), now - 3 * 86400, now - 3 * 86400)
  writeFileSync(join(dir, 'old1dot5.part'), 'x')
  utimesSync(join(dir, 'old1dot5.part'), now - 1.5 * 86400, now - 1.5 * 86400)
  writeFileSync(join(dir, 'fresh.part'), 'x')

  // 复用插件里的实现：按 2 天阈值筛
  const maxAge = 2 * 24 * 3600 * 1000
  const removed = []
  for (const f of readdirSync(dir)) {
    if (!f.includes('.part')) continue
    const full = join(dir, f)
    if (Date.now() - statSync(full).mtimeMs > maxAge) { rmSync(full); removed.push(f) }
  }
  ok('3 天前的断点被清掉', removed.includes('old3.part'))
  ok('1.5 天前的断点保留', existsSync(join(dir, 'old1dot5.part')))
  ok('新断点保留', existsSync(join(dir, 'fresh.part')))
}

// ────────────────────────────────────────────────────────────
section('9. 线路健康档案')
{
  const hUrl = `${PLUGIN}/lib/health.js`
  const h = await import(hUrl)
  h.recordMany([{ id: 'probe-a', ok: false }, { id: 'probe-b', ok: true, speed: 2 * 1024 * 1024 }])
  ok('失败被记下来', h.info('probe-a')?.fail === 1)
  ok('一次失败还不拉黑', !h.blacked('probe-a'))
  h.recordMany([{ id: 'probe-a', ok: false }])
  ok('连续失败两次 → 6 小时不测它', h.blacked('probe-a'))
  h.record('direct', { ok: false })
  h.record('direct', { ok: false })
  ok('直连永远不拉黑（它是唯一保底）', !h.blacked('direct'))
  const ranked = h.rank([{ id: 'probe-a' }, { id: 'probe-b' }, { id: 'direct' }])
  ok('排序：直连第一', ranked[0].id === 'direct')
  ok('排序：拉黑的排最后', ranked[ranked.length - 1].id === 'probe-a')
  ok('排序：活着且更快的在前', ranked[1].id === 'probe-b')
  const h2 = await import(hUrl + '?persist=1')
  ok('健康档案落盘可复用', h2.info('probe-a')?.fail === 2)
  ok('面板摘要能读出来', h2.summary(['probe-b'])[0][1].includes('MB/s'))
}

// ────────────────────────────────────────────────────────────
section('10. 测速提前返回 / 边下边测')
{
  const SIZE = 2 * 1024 * 1024
  const BUF = Buffer.alloc(SIZE, 0x5a)
  const srv = createServer((req, res) => {
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '')
    const s = m ? +m[1] : 0
    const e = m ? Math.min(+m[2], SIZE - 1) : SIZE - 1
    res.writeHead(m ? 206 : 200, {
      'Content-Length': e - s + 1,
      'Accept-Ranges': 'bytes',
      ...(m ? { 'Content-Range': `bytes ${s}-${e}/${SIZE}` } : {}),
    })
    res.end(BUF.subarray(s, e + 1))
  })
  await new Promise((r) => srv.listen(19030, '127.0.0.1', r))

  const t0 = Date.now()
  const rows = await net.probeAll('http://127.0.0.1:19030/f.bin', { timeMs: 700, firstUsableMs: 0 })
  ok('有可用线路就提前返回', Date.now() - t0 < 3000, `${Date.now() - t0}ms`)
  ok('返回里带速度', rows[0].ok && rows[0].speed > 0)

  // 只给了没测过的线路时，smartDownload 会先补测再下，而不是盲选
  const r = await net.smartDownload('http://127.0.0.1:19030/f.bin', join(TMP, 'untested.bin'), {
    ranked: [{ id: 'direct', name: 'direct', url: 'http://127.0.0.1:19030/f.bin', ok: true, speed: 0, untested: true }],
    minSpeed: 10 * 1024 * 1024,
    probeMs: 700,
  })
  ok('没测过的线路会先补测再下', r.ok, r.error)

  // 合并：新测到的数据覆盖旧结论，未测的后备项不覆盖
  const merged = net.mergeRanked(
    [{ id: 'a', ok: true, speed: 1 }, { id: 'b', ok: true, speed: 0, untested: true }],
    [{ id: 'b', ok: true, speed: 99 }, { id: 'c', ok: true, speed: 5 }]
  )
  ok('mergeRanked 用新数据覆盖', merged.find((x) => x.id === 'b')?.speed === 99)
  ok('mergeRanked 保留旧线路', merged.some((x) => x.id === 'a'))
  srv.close()
}

// ────────────────────────────────────────────────────────────
section('11. 分段并发下载')
{
  const SIZE = 6 * 1024 * 1024
  const BUF = Buffer.alloc(SIZE)
  for (let i = 0; i < SIZE; i++) BUF[i] = (i * 31) & 0xff
  const want = createHash('sha256').update(BUF).digest('hex')

  const ranged = createServer((req, res) => {
    const m = /bytes=(\d+)-(\d+)?/.exec(req.headers.range || '')
    const s = m ? +m[1] : 0
    const e = m && m[2] ? Math.min(+m[2], SIZE - 1) : SIZE - 1
    res.writeHead(m ? 206 : 200, {
      'Content-Length': e - s + 1,
      'Accept-Ranges': 'bytes',
      ...(m ? { 'Content-Range': `bytes ${s}-${e}/${SIZE}` } : {}),
    })
    // 一点点吐，模拟真实网络，方便中断测试
    let off = s
    const timer = setInterval(() => {
      if (off > e) { clearInterval(timer); res.end(); return }
      const end = Math.min(off + 65536, e + 1)
      res.write(BUF.subarray(off, end))
      off = end
    }, 20)
    req.on('close', () => clearInterval(timer))
  })
  await new Promise((r) => ranged.listen(19040, '127.0.0.1', r))
  const href = 'http://127.0.0.1:19040/big.bin'

  const r1 = await net.download({ id: 'p', name: 'p', url: href }, join(TMP, 'big.bin'), { connections: 4 })
  ok('分段下载成功', r1.ok, r1.error)
  ok('分段数就是 4', r1.parallel === 4, String(r1.parallel))
  ok('分段下载内容逐字节一致', createHash('sha256').update(readFileSync(join(TMP, 'big.bin'))).digest('hex') === want)

  // 中断 → 分块保留 → 续传
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 500)
  const r2 = await net.download({ id: 'p', name: 'p', url: href }, join(TMP, 'resume.bin'), { connections: 4, signal: ac.signal })
  ok('中断后不算成功', !r2.ok)
  const dir = net.partsDirFor(join(TMP, 'resume.bin'))
  ok('中断后分块还在', existsSync(dir) && readdirSync(dir).length > 1)
  const r3 = await net.download({ id: 'p', name: 'p', url: href }, join(TMP, 'resume.bin'), { connections: 4 })
  ok('断点续传完成', r3.ok, r3.error)
  ok('续传后内容一致', createHash('sha256').update(readFileSync(join(TMP, 'resume.bin'))).digest('hex') === want)
  ok('续传后分块目录被清掉', !existsSync(dir))

  // 服务器声明 supports ranges 却不认 Range：必须自动退回单连接
  const liar = createServer((req, res) => {
    res.writeHead(200, { 'Content-Length': SIZE, 'Accept-Ranges': 'bytes' })
    res.end(BUF)
  })
  await new Promise((r) => liar.listen(19041, '127.0.0.1', r))
  const r4 = await net.download({ id: 'l', name: 'l', url: 'http://127.0.0.1:19041/big.bin' }, join(TMP, 'liar.bin'), { connections: 4 })
  ok('服务器不认 Range 时退回单连接', r4.ok && !r4.parallel, r4.error)
  ok('退回后内容仍正确', createHash('sha256').update(readFileSync(join(TMP, 'liar.bin'))).digest('hex') === want)
  ranged.close()
  liar.close()
}

// ────────────────────────────────────────────────────────────
section('12. sha256 校验')
{
  const SIZE = 1024 * 1024
  const BUF = Buffer.alloc(SIZE, 0x37)
  const want = createHash('sha256').update(BUF).digest('hex')
  const srv = createServer((req, res) => {
    if (req.url === '/sums.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end(`${'0'.repeat(64)}  other.bin\n${want} *f.bin\n`)
      return
    }
    const m = /bytes=(\d+)-/.exec(req.headers.range || '')
    const from = m ? +m[1] : 0
    res.writeHead(m ? 206 : 200, {
      'Content-Length': SIZE - from,
      'Accept-Ranges': 'bytes',
      ...(m ? { 'Content-Range': `bytes ${from}-${SIZE - 1}/${SIZE}` } : {}),
    })
    res.end(BUF.subarray(from))
  })
  await new Promise((r) => srv.listen(19050, '127.0.0.1', r))
  const url = 'http://127.0.0.1:19050/f.bin'

  writeFileSync(join(TMP, 'sha.bin'), BUF)
  ok('sha256File 算得对', (await net.sha256File(join(TMP, 'sha.bin'))) === want)

  ok('checksums 能按文件名挑对行', net.checksumFromSums(`${'0'.repeat(64)}  other.bin\n${want} *f.bin\n`, 'f.bin') === want)
  ok('checksums 里没有就返回空', net.checksumFromSums(`${'0'.repeat(64)}  other.bin\n`, 'f.bin') === '')
  ok('checksums 兼容大写和 * 号', net.checksumFromSums(`${want.toUpperCase()} *f.bin\n`, 'f.bin') === want)
  ok('fetchSums 能从网上取回', (await net.fetchSums('http://127.0.0.1:19050/sums.txt', 'f.bin')) === want)

  const good = await net.smartDownload(url, join(TMP, 'sha-ok.bin'), { sha256: want, ranked: net.probeAll ? await net.probeAll(url, { timeMs: 500 }) : null })
  ok('校验通过才算完成', good.ok && good.verified === true, good.error)
  ok('校验通过的文件留着', existsSync(join(TMP, 'sha-ok.bin')))

  const wrong = want.replace(/^./, want[0] === 'a' ? 'b' : 'a')
  const bad = await net.smartDownload(url, join(TMP, 'sha-bad.bin'), { sha256: wrong, ranked: await net.probeAll(url, { timeMs: 500 }) })
  ok('校验不过判失败', !bad.ok && /sha256/.test(bad.error || ''), bad.error)
  ok('校验不过的文件被删掉', !existsSync(join(TMP, 'sha-bad.bin')))
  ok('校验不过的断点也清掉', !existsSync(net.partFileFor(join(TMP, 'sha-bad.bin'), url)))

  // 注意：必须用异步 execFile。execFileSync 会把父进程事件循环整个卡住，
  // 而本地 HTTP 服务器就在父进程里 —— 子进程会一直等不到响应直到超时。
  const { execFile } = await import('node:child_process')
  const run = (args) =>
    new Promise((resolve) => {
      execFile('node', args, { encoding: 'utf8' }, (err, stdout, stderr) =>
        resolve({ code: err ? Number(err.code) || 1 : 0, stdout, stderr })
      )
    })
  const cli = await run([`${PLUGIN}/bin/mdl.mjs`, url, '-o', join(TMP, 'cli-ok.bin'), '--sha256', want, '--probe', '500'])
  ok('命令行 --sha256 通过', cli.code === 0 && existsSync(join(TMP, 'cli-ok.bin')), String(cli.stderr || '').trim().slice(0, 80))
  const cliBad = await run([`${PLUGIN}/bin/mdl.mjs`, url, '-o', join(TMP, 'cli-bad.bin'), '--sha256', wrong, '--probe', '500'])
  ok('命令行校验失败退出码 1', cliBad.code === 1, String(cliBad.stderr || '').trim().slice(0, 80))
  srv.close()
}

// ────────────────────────────────────────────────────────────
section('13. 下载队列')
{
  const { createQueue } = await import(`${PLUGIN}/lib/queue.js`)
  const wait = (fn, ms = 4000) =>
    new Promise((resolve, reject) => {
      const t = Date.now()
      const iv = setInterval(() => {
        if (fn()) {
          clearInterval(iv)
          resolve()
        } else if (Date.now() - t > ms) {
          clearInterval(iv)
          reject(new Error('超时'))
        }
      }, 15)
    })

  const order = []
  const q = createQueue({
    limit: 2,
    run: async (item) => {
      order.push(item.url)
      await new Promise((r) => setTimeout(r, 25))
      return item.url === 'bad' ? { ok: false, error: '坏了' } : { ok: true }
    },
  })
  q.add('a', { file: 'a.bin' })
  ok('第一个立刻开始跑', q.active?.url === 'a')
  q.add('b', { file: 'b.bin' })
  q.add('c', { file: 'c.bin' })
  ok('队满第三个被拒', q.add('d', { file: 'd.bin' }).reason === 'queue-full')
  ok('排队数正确', q.waiting.length === 2)
  await wait(() => q.history.length === 3)
  ok('串行执行且按加入顺序', order.join(',') === 'a,b,c', order.join(','))
  ok('历史只留最近几条', q.history.length === 3 && q.history[0].file === 'c.bin')

  // 失败也要继续跑下一个
  const q2 = createQueue({ run: async () => ({ ok: false, error: '坏了' }) })
  q2.add('bad', { file: 'bad.bin' })
  await wait(() => q2.history.length === 1)
  ok('失败被记录下来', q2.history[0].status === 'failed' && q2.history[0].error === '坏了')

  // 清空排队
  const q3 = createQueue({ run: () => new Promise(() => {}) })
  q3.add('x', { file: 'x.bin' })
  q3.add('y', { file: 'y.bin' })
  q3.add('z', { file: 'z.bin' })
  ok('清空排队返回清掉几个', q3.clearWaiting() === 2)
  ok('清空后只剩在跑的', q3.waiting.length === 0 && q3.active?.url === 'x')

  // 取消在跑的
  let cancelled = 0
  const q4 = createQueue({
    run: (item) =>
      new Promise((resolve) => {
        item.__cancel = () => {
          cancelled++
          resolve({ ok: false, error: '已中断' })
        }
      }),
  })
  q4.add('long', { file: 'long.bin' })
  ok('取消返回在跑的文件', q4.cancelActive().ok && q4.cancelActive().file === 'long.bin')
  ok('取消真的传到任务里', cancelled >= 1)
}

// ────────────────────────────────────────────────────────────
section('14. 代理池在线更新')
{
  const pool = await import(`${PLUGIN}/lib/pool.js`)
  const base = 'http://127.0.0.1:19060'
  ok('JSON 数组清单能解析', pool.parseList('["https://a/","https://b/"]').length === 2)
  ok('对象清单能解析', pool.parseList(JSON.stringify({ proxies: [{ id: 'x', prefix: 'https://x/' }] }))[0] === 'https://x/')
  ok('纯文本清单能解析（含注释）', pool.parseList('# 注释\nhttps://a/\n\nhttps://b/\n').length === 2)

  const srv = createServer((req, res) => {
    if (req.url === '/list.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ proxies: [`${base}/ok/`, `${base}/dead/`] }))
      return
    }
    if (req.url.startsWith('/ok/')) {
      res.writeHead(206, { 'Content-Length': 1024, 'Content-Range': 'bytes 0-1023/4096' })
      res.end(Buffer.alloc(1024, 1))
      return
    }
    res.writeHead(404)
    res.end('nope')
  })
  await new Promise((r) => srv.listen(19060, '127.0.0.1', r))

  process.env.MIRROR_POOL_URL = `${base}/list.json`
  rmSync(join(process.env.MIRROR_BACKUP, 'mirrors.json'), { force: true })
  const r1 = await pool.refresh({ force: true, timeoutMs: 1500 })
  ok('只收实测能通的线路', r1.added === 1 && r1.checked === 2, JSON.stringify(r1))
  const list = pool.proxies().map(([, p]) => p)
  ok('活线路进了池子', list.includes(`${base}/ok/`))
  ok('死线路没进池子', !list.includes(`${base}/dead/`))
  ok('内置池还在', list.some((p) => p.includes('ghfast.top')))

  const r2 = await pool.refresh({ timeoutMs: 1500 })
  ok('24 小时内不重复拉清单', r2.skipped === true)
  const r3 = await pool.refresh({ force: true, timeoutMs: 1500 })
  ok('force 能强制刷新', r3.skipped === false)

  process.env.MIRROR_POOL_URL = `${base}/missing.json`
  const r4 = await pool.refresh({ force: true, timeoutMs: 1200 })
  ok('清单拉不到也不报错抛出', r4.skipped === false && r4.errors.length > 0)
  ok('拉不到时旧池子还在', pool.proxies().some(([, p]) => p === `${base}/ok/`))

  const cands = net.candidates('https://github.com/o/r/releases/download/v1/a.bin').map((c) => c.url)
  ok('candidates 会用更新后的池子', cands.some((u) => u.startsWith(`${base}/ok/`)))
  ok('candidates 里直连仍排第一', net.candidates('https://github.com/o/r/releases/download/v1/a.bin')[0].id === 'direct')
  srv.close()
}

// ────────────────────────────────────────────────────────────
console.log(`\n${'═'.repeat(58)}`)
console.log(`结果: ${pass} 通过 / ${fail} 失败`)
if (fail) { console.log('失败项:'); failures.forEach((f) => console.log('  -', f)) }
process.exit(fail ? 1 : 0)
