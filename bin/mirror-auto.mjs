#!/usr/bin/env node
// 命令行入口：测速并切换 apt / pip 源。
// 注意：真正的写配置与还原逻辑全部走 lib/lifecycle.js，
// 不在这里另写一套——否则 state.json 记不上，卸载插件时还原不了。
//
//   mirror-auto            测速并应用
//   mirror-auto --dry      只测速，不改配置
//   mirror-auto --status   看当前用的源
//   mirror-auto --restore  还原成装机时的原始源
import { ensureConfigured, measure, restoreIfOurs, snapshot, fmtSpeed } from '../lib/lifecycle.js'
import { npmRegistryExact } from '../lib/source.js'

const args = process.argv.slice(2)
const dry = args.includes('--dry') || args.includes('--dry-run')
const restoreMode = args.includes('--restore')
const statusMode = args.includes('--status')

function printSpeed(rows, label) {
  console.log(`${label}:`)
  for (const r of rows.slice(0, 5)) {
    console.log(`  ${r.ok ? fmtSpeed(r.speed).padStart(10) : '     FAIL'}  ${r.name}`)
  }
}

if (statusMode) {
  const s = snapshot()
  console.log('apt :', s.apt.join(' , ') || '(无)')
  console.log('pip :', s.pip)
  let npm = s.npm
  try { npm = npmRegistryExact() } catch {}
  console.log('npm :', npm)
  console.log('由  :', s.owner || '(未由本插件配置)')
  console.log('备份:', s.hasBackup ? '有' : '无')
  process.exit(0)
}

if (restoreMode) {
  const r = restoreIfOurs()
  if (r.action === 'restored') {
    console.log(r.detail)
    process.exit(0)
  }
  console.log('未还原：', r.detail)
  console.log('（如果确认要强制回到装机原始源，删掉 state.json 后再运行，或直接恢复备份文件）')
  process.exit(0)
}

if (dry) {
  const m = await measure()
  printSpeed(m.aptRows, 'APT')
  console.log()
  printSpeed(m.pipRows, 'PyPI')
  console.log('\n--dry：未修改任何配置')
  process.exit(0)
}

console.log('测速中…\n')
const r = await ensureConfigured()
if (r.action === 'failed') {
  console.error(r.detail)
  process.exit(1)
}
const s = snapshot()
console.log('apt :', s.apt.join(' , ') || '(未改)')
console.log('pip :', s.pip)
console.log('npm :', s.npm)
console.log('\n完成。还原：mirror-auto --restore')
