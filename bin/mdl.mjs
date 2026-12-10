#!/usr/bin/env node
// 命令行版下载器：给终端和模型用。
//   mdl <url...> [-o 输出路径] [--probe 3000] [--min 400] [--threads 4] [--single]
//                [--sha256 校验和] [--sums checksums.txt 的地址] [--list]
// 多个 url 会按顺序排队下载。
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { candidates, probeAll, pickBest, smartDownload, fetchSums, fmtSpeed } from '../lib/net.js'

const argv = process.argv.slice(2)
const opt = { out: '', probe: 3000, min: 400 * 1024, threads: 4, list: false, sha256: '', sums: '' }
const urls = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '-o' || a === '--out') opt.out = argv[++i]
  else if (a === '--probe') opt.probe = Number(argv[++i]) || 3000
  else if (a === '--min') opt.min = (Number(argv[++i]) || 400) * 1024
  else if (a === '--threads' || a === '-x') opt.threads = Math.max(1, Math.min(8, Number(argv[++i]) || 4))
  else if (a === '--single') opt.threads = 0
  else if (a === '--sha256') opt.sha256 = String(argv[++i] || '').toLowerCase()
  else if (a === '--sums') opt.sums = argv[++i]
  else if (a === '--list') opt.list = true
  else if (a.startsWith('-')) console.error('未知参数', a)
  else urls.push(a)
}
if (!urls.length) {
  console.error('用法: mdl <url...> [-o 文件] [--probe 3000] [--min 400] [--threads 4] [--single] [--sha256 HEX] [--sums URL] [--list]')
  process.exit(2)
}
if (opt.out && urls.length > 1) {
  console.error('-o 只能配单个 url；多个 url 请让它按文件名自动保存')
  process.exit(2)
}
if (opt.sha256 && !/^[0-9a-f]{64}$/.test(opt.sha256)) {
  console.error('--sha256 要是 64 位十六进制')
  process.exit(2)
}

const DL_DIR = existsSync('/sdcard/Download/DSH-Go') ? '/sdcard/Download/DSH-Go' : '/tmp'
const nameOf = (u) => basename(new URL(u).pathname) || 'download.bin'

if (opt.list) {
  for (const c of candidates(urls[0])) console.log(c.id.padEnd(12), c.url)
  process.exit(0)
}

let failed = 0
for (const url of urls) {
  const out = opt.out || join(DL_DIR, nameOf(url))
  console.log(`\n目标: ${url}`)
  console.log(`保存: ${out}`)
  const ranked = await probeAll(url, { timeMs: opt.probe })
  for (const r of ranked) {
    console.log('  ', String(r.name).padEnd(12), r.ok ? fmtSpeed(r.speed) : 'FAIL ' + (r.error || ''))
  }
  const best = pickBest(ranked, { minSpeed: opt.min })
  if (!best) {
    console.error('所有线路都不可用')
    failed++
    continue
  }

  // 校验和：--sha256 直接给，或者从 --sums 的 checksums 文件里找同名文件
  let sha256 = opt.sha256
  if (!sha256 && opt.sums) {
    sha256 = await fetchSums(opt.sums, nameOf(url))
    console.log(sha256 ? `校验和: ${sha256.slice(0, 12)}…（来自 checksums）` : '校验和: 没在 checksums 里找到，跳过校验')
  }
  if (sha256) console.log(`校验和: ${sha256.slice(0, 12)}…`)

  console.log('选用:', best.name, fmtSpeed(best.speed))
  const res = await smartDownload(url, out, {
    minSpeed: opt.min,
    probeMs: opt.probe,
    connections: opt.threads,
    sha256,
    ranked, // 上面已经测过了，别再测一遍（白等 3 秒）
    onPick: (p) => console.log('线路:', p.mirror, fmtSpeed(p.speed)),
    onStats: (s) => {
      const mb = (n) => (n / 1048576).toFixed(1)
      process.stdout.write(
        `\r  ${mb(s.bytes)}/${s.total ? mb(s.total) : '?'} MB  ${fmtSpeed(s.speed)}  ${Math.round(s.pct || 0)}%${s.connections ? `  ${s.connections} 段` : ''}   `
      )
    },
  })
  console.log()
  if (res.ok) {
    console.log(
      '完成:',
      res.file,
      (res.bytes / 1048576).toFixed(1),
      'MB',
      res.parallel ? `(${res.parallel} 段并发)` : '',
      res.verified ? '· sha256 校验通过' : ''
    )
  } else {
    console.error('失败:', res.error, '已下', (res.bytes / 1048576).toFixed(1), 'MB')
    failed++
  }
}

process.exit(failed ? 1 : 0)
