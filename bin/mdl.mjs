#!/usr/bin/env node
// 命令行版下载器：给终端和模型用。
//   mdl <url> [-o 输出路径] [--probe 3000] [--min 400] [--list]
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { candidates, probeAll, pickBest, smartDownload, fmtSpeed } from '../lib/net.js'

const argv = process.argv.slice(2)
const opt = { out: '', probe: 3000, min: 400 * 1024, list: false }
const urls = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '-o' || a === '--out') opt.out = argv[++i]
  else if (a === '--probe') opt.probe = Number(argv[++i]) || 3000
  else if (a === '--min') opt.min = (Number(argv[++i]) || 400) * 1024
  else if (a === '--list') opt.list = true
  else if (a.startsWith('-')) console.error('未知参数', a)
  else urls.push(a)
}
const url = urls[0]
if (!url) {
  console.error('用法: mdl <url> [-o 文件] [--probe 3000] [--min 400] [--list]')
  process.exit(2)
}

if (opt.list) {
  for (const c of candidates(url)) console.log(c.id.padEnd(12), c.url)
  process.exit(0)
}

const out =
  opt.out ||
  join(existsSync('/sdcard/Download/DSH-Go') ? '/sdcard/Download/DSH-Go' : '/tmp', basename(new URL(url).pathname) || 'download.bin')

console.log('目标:', url)
console.log('保存:', out)
const ranked = await probeAll(url, { timeMs: opt.probe })
for (const r of ranked) {
  console.log('  ', r.name.padEnd(12), r.ok ? fmtSpeed(r.speed) : 'FAIL ' + (r.error || ''))
}
const best = pickBest(ranked, { minSpeed: opt.min })
if (!best) {
  console.error('所有线路都不可用')
  process.exit(1)
}
console.log('选用:', best.name, fmtSpeed(best.speed))

const res = await smartDownload(url, out, {
  minSpeed: opt.min,
  probeMs: opt.probe,
  onPick: (p) => console.log('线路:', p.mirror, fmtSpeed(p.speed)),
  onStats: (s) => {
    const mb = (n) => (n / 1048576).toFixed(1)
    process.stdout.write(
      `\r  ${mb(s.bytes)}/${s.total ? mb(s.total) : '?'} MB  ${fmtSpeed(s.speed)}  ${Math.round(s.pct || 0)}%   `
    )
  },
})
console.log()
if (res.ok) {
  console.log('完成:', res.file, (res.bytes / 1048576).toFixed(1), 'MB')
  process.exit(0)
}
console.error('失败:', res.error, '已下', (res.bytes / 1048576).toFixed(1), 'MB')
process.exit(1)
