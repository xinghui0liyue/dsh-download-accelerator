#!/usr/bin/env node
/**
 * 安装向导：问答式把本机已有的加速器列进配置（默认什么都不扫描，先问；用户同意才扫）。
 *
 * 用法：node tools/init.mjs [--config <path>]
 * 配置默认在 $DSH_HOME/download-accelerator/config.json。
 */
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { defaultConfigPath, stripJsonComments } from '../src/config.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const EXAMPLE = path.join(HERE, '..', 'config', 'config.example.json')

const argv = process.argv.slice(2)
const cfgIdx = argv.indexOf('--config')
const cfgPath = cfgIdx >= 0 && argv[cfgIdx + 1] ? argv[cfgIdx + 1] : defaultConfigPath()

function ensureConfig() {
  if (fs.existsSync(cfgPath)) return
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true })
  const obj = JSON.parse(stripJsonComments(fs.readFileSync(EXAMPLE, 'utf8')))
  fs.writeFileSync(cfgPath, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  console.log('已创建配置：' + cfgPath)
}

function ask(rl, q) {
  return new Promise((resolve) => rl.question(q, (a) => resolve(String(a || '').trim())))
}

/** 只读本机当前进程列表（powershell Win32_Process），不安装、不启动、不改任何东西。 */
export function scanProcesses() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve([])
    const ps =
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'clash|mihomo|v2ray|xray|sing-box|Steam\\+\\+|Watt|uu\\.exe|UU' -and $_.ExecutablePath } | " +
      'Select-Object Name,ExecutablePath | ConvertTo-Json -Compress'
    execFile('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 20000 }, (err, stdout) => {
      if (err) return resolve([])
      try {
        const j = JSON.parse(String(stdout || '[]').trim() || '[]')
        const arr = Array.isArray(j) ? j : [j]
        resolve(arr.filter((x) => x && x.Name && x.ExecutablePath).map((x) => ({ name: String(x.Name), path: String(x.ExecutablePath) })))
      } catch {
        resolve([])
      }
    })
  })
}

export function guessFromName(name) {
  const n = String(name || '').toLowerCase()
  if (/clash|mihomo/.test(n)) {
    return { type: 'proxy', port: 7890, appliesTo: ['*'], note: '本地 HTTP 代理（clash/mihomo），可带任意域名' }
  }
  if (/steam\+\+|watt/.test(n)) {
    return { type: 'hosts', appliesTo: ['steamcommunity.com', 'steampowered.com', 'twitch.tv', 'google.com'], note: 'Watt Toolkit：hosts + 本地反代，只对名单内域名生效' }
  }
  if (/^uu|uu\.exe|uuacc/.test(n)) {
    return { type: 'driver', appliesTo: ['steam'], note: '网易 UU 加速器：只加速 Steam 流量，其他程序借不到（只能看状态）' }
  }
  return { type: 'proxy', port: 7890, appliesTo: ['*'], note: '本机加速器' }
}

function toId(name) {
  return String(name || 'accel')
    .replace(/\.exe$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'accel'
}

async function main() {
  ensureConfig()
  const raw = JSON.parse(stripJsonComments(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '')))
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    const cur = Array.isArray(raw.accelerators) ? raw.accelerators : []
    console.log('配置：' + cfgPath)
    console.log('当前 accelerators：' + (cur.length ? cur.map((a) => (a.id || '?') + '/' + (a.name || '?')).join('、') : '（空）'))
    console.log('说明：默认只放直连 + 公共镜像线路；本机加速器需要你自己同意才列进去。')

    const yn = await ask(rl, '\n要不要把本机已有的加速器列进配置？[y/N] ')
    if (!/^y/i.test(yn)) {
      console.log('不改配置，退出。')
      return
    }

    const scanAns = await ask(rl, '允许我扫描本机当前运行的加速器进程（只读进程列表 powershell，不安装、不启动、不改任何东西）吗？[y/N] ')
    let picked = []
    if (/^y/i.test(scanAns)) {
      const found = await scanProcesses()
      if (found.length === 0) {
        console.log('没扫到常见加速器进程（clash / mihomo / v2ray / Steam++ / UU 等）。')
      } else {
        console.log('扫到这些：')
        found.forEach((f, i) => console.log('  ' + (i + 1) + '. ' + f.name + '  ' + f.path))
        const sel = await ask(rl, '要添加哪几个？（逗号分隔编号；全不要直接回车）: ')
        picked = sel.split(/[,\s]+/).filter(Boolean).map(Number).filter((n) => n >= 1 && n <= found.length).map((n) => found[n - 1])
      }
    } else {
      const p = await ask(rl, '加速器启动命令或 exe 路径（留空跳过）: ')
      if (p) picked.push({ name: path.basename(p.replace(/^"|"$/g, '')), path: p.replace(/^"|"$/g, '') })
    }

    for (const f of picked) {
      const guess = guessFromName(f.name)
      console.log('\n【' + f.name + '】' + f.path)
      const id = (await ask(rl, '  id（回车用 ' + toId(f.name) + '）: ')) || toId(f.name)
      const name = (await ask(rl, '  显示名（回车用 ' + f.name + '）: ')) || f.name
      const type = ((await ask(rl, '  类型 proxy / hosts / driver（回车用 ' + guess.type + '）: ')) || guess.type).toLowerCase()
      const entry = { id, name, type: ['proxy', 'hosts', 'driver'].includes(type) ? type : 'proxy' }
      if (entry.type === 'proxy' || type === 'proxy') {
        const portAns = await ask(rl, '  本地代理端口（回车用 ' + guess.port + '）: ')
        entry.port = Number(portAns) > 0 ? Number(portAns) : guess.port
        entry.command = f.path
        entry.appliesTo = ((await ask(rl, '  适用域名（逗号分隔，* = 全部；回车用 ' + guess.appliesTo.join(',') + '）: ')) || guess.appliesTo.join(','))
          .split(/[,\s]+/)
          .filter(Boolean)
      } else {
        entry.procs = [f.name]
        entry.appliesTo = ((await ask(rl, '  适用域名（逗号分隔；回车用 ' + guess.appliesTo.join(',') + '）: ')) || guess.appliesTo.join(','))
          .split(/[,\s]+/)
          .filter(Boolean)
      }
      entry.note = (await ask(rl, '  说明（回车用 ' + guess.note + '）: ')) || guess.note
      raw.accelerators = (Array.isArray(raw.accelerators) ? raw.accelerators : []).filter((a) => a.id !== id)
      raw.accelerators.push(entry)
      console.log('  已加入：' + JSON.stringify(entry))
    }

    if (picked.length > 0) {
      fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + '\n', 'utf8')
      console.log('\n已写入：' + cfgPath)
    } else {
      console.log('没有添加任何加速器，配置未变。')
    }
  } finally {
    rl.close()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error('失败：' + ((e && e.message) || e))
    process.exit(1)
  })
}
