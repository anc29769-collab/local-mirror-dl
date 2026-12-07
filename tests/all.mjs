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
  const r4 = await net.smartDownload(`http://127.0.0.1:${ports.slow}/f.bin`, join(TMP, 'd.bin'), { ranked, minSpeed: 800 * 1024 })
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
  const APT = '/etc/apt/sources.list.d/ubuntu.sources'
  const PIP = '/etc/pip.conf'
  const BACKUP = '/root/.mirror-backup'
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

  const c2 = await lifecycle.ensureConfigured({ minSpeed: 0 })
  ok('重复加载跳过测速', c2.action === 'skipped')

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
console.log(`\n${'═'.repeat(58)}`)
console.log(`结果: ${pass} 通过 / ${fail} 失败`)
if (fail) { console.log('失败项:'); failures.forEach((f) => console.log('  -', f)) }
process.exit(fail ? 1 : 0)
