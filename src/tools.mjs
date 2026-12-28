// 两个工具的普通定义（不依赖 @deepseek-ai/dsh-tools；lib/index.js 会包成 defineTool 再注册）。
import path from 'node:path'
import { defaultDownloadDir } from './config.mjs'
import { acceleratorStates, startAccelerator, killTree } from './accelerators.mjs'
import { buildCandidates } from './lines.mjs'
import { probeAll } from './probe.mjs'
import { startDownloadJob } from './jobs.mjs'
import { fmtBytes, fmtKbps, hostMatches } from './util.mjs'

const TEXT_OUT = { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] }

export function safeUrlName(url) {
  try {
    const u = new URL(url)
    const base = path.basename(decodeURIComponent(u.pathname || ''))
    if (base && base !== '/' && !/[\\/:*?"<>|]/.test(base)) return base
    return (u.hostname || 'download') + '-' + Date.now() + '.bin'
  } catch {
    return 'download.bin'
  }
}

function typeLabel(type) {
  if (type === 'proxy') return 'proxy'
  if (type === 'hosts') return 'hosts'
  if (type === 'driver') return 'driver'
  return String(type || '?')
}

export function renderLinesReport(url, probes, states, opts = {}) {
  let host = ''
  try { host = new URL(url).hostname } catch { /* 忽略 */ }
  const list = (probes || []).slice().sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1
    return (b.kbps || 0) - (a.kbps || 0)
  })
  const out = []
  out.push('URL：' + url)
  out.push('主机：' + host)
  out.push('候选线路 ' + list.length + ' 条（测速各取 ' + fmtBytes(opts.probeBytes || 1048576) + '）：')
  for (const p of list) {
    if (p.ok) {
      out.push('  [OK]   ' + p.id + '（' + p.name + '）：' + fmtKbps(p.kbps) + (p.totalBytes ? '，总 ' + fmtBytes(p.totalBytes) : '') + (p.proxy ? '，代理 ' + p.proxy : ''))
    } else {
      out.push('  [FAIL] ' + p.id + '（' + p.name + '）：' + (p.error || ('HTTP ' + p.status)) + (p.proxy ? '，代理 ' + p.proxy : ''))
    }
  }
  const best = list.find((p) => p.ok)
  out.push(best ? '最快：' + best.id + '（' + fmtKbps(best.kbps) + '）' : '最快：无（所有线路都不通）')

  const st = states || []
  if (st.length === 0) {
    out.push('本机加速器：未配置（可在配置的 accelerators 里加，或用 node tools/init.mjs 问答式添加）')
  } else {
    out.push('本机加速器（' + st.length + ' 个）：')
    for (const s of st) {
      let line = '  - ' + s.name + '（' + typeLabel(s.type)
      if (s.port) line += '，端口 ' + s.port + '）'
      else line += '）'
      line += '：' + (s.running ? '运行中' : '未运行')
      if (s.type === 'hosts') line += '，hosts 生效：' + (s.active ? '是' : '否')
      line += '；适用：' + ((s.appliesTo && s.appliesTo.length) ? s.appliesTo.join('、') : '*')
      if (s.note) line += '；' + s.note
      out.push(line)
    }
  }
  for (const n of opts.startedNotes || []) out.push('启动记录：' + n)
  if (opts.allowStart) out.push('allowAcceleratorStart=true：需要时会按配置尝试启动未运行的代理型加速器（GUI 型可能弹窗，要 UAC 的仍会弹 UAC）')
  else out.push('allowAcceleratorStart=false（默认）：只测已运行的线路，不会启动任何加速器')
  return out.join('\n')
}

async function execLines(args, { getConfig }) {
  const cfg = getConfig()
  const url = String((args && args.url) || '').trim()
  if (!/^https?:\/\//i.test(url)) throw new Error('url 需要是 http(s) 地址')
  const probeBytes = Number(args.probeBytes) > 0 ? Number(args.probeBytes) : Number(cfg.lines.probeBytes) || 1048576
  const timeoutMs = Number(args.timeoutMs) > 0 ? Number(args.timeoutMs) : Number(cfg.lines.probeTimeoutMs) || 8000

  let states = await acceleratorStates(cfg)
  const startedNotes = []
  const startedList = []
  if (cfg.allowAcceleratorStart === true) {
    const host = new URL(url).hostname
    for (const s of states) {
      if (s.type !== 'proxy' || s.running) continue
      const applies = s.appliesTo && s.appliesTo.length ? s.appliesTo : ['*']
      if (!applies.some((p) => hostMatches(host, p))) continue
      const r = await startAccelerator(s.accel, cfg)
      startedNotes.push(s.name + '：' + (r.running ? '已启动（pid ' + r.pid + '）' : '启动失败（' + (r.error || '未知') + '）'))
      if (r.attempted && r.pid) startedList.push({ name: s.name, pid: r.pid })
    }
    states = await acceleratorStates(cfg)
  }

  const candidates = buildCandidates(url, cfg, states)
  const probes = await probeAll(candidates, { probeBytes, timeoutMs })

  const accelOk = probes.some((p) => p.ok && String(p.id).startsWith('accel:'))
  if (startedList.length > 0 && !accelOk) {
    for (const a of startedList) {
      if (a.pid) {
        killTree(a.pid)
        startedNotes.push(a.name + '：探测没通，已停掉（pid ' + a.pid + '）')
      }
    }
    states = await acceleratorStates(cfg)
  }
  return renderLinesReport(url, probes, states, { probeBytes, startedNotes, allowStart: cfg.allowAcceleratorStart === true })
}

function execDownload(args, { getConfig, sid, configPath }) {
  const cfg = getConfig()
  const url = String((args && args.url) || '').trim()
  if (!/^https?:\/\//i.test(url)) throw new Error('url 需要是 http(s) 地址')
  const defaultDir = (cfg.download && cfg.download.dir) ? String(cfg.download.dir) : defaultDownloadDir()
  const out = String((args && args.out) || '').trim() || path.join(defaultDir, safeUrlName(url))
  const r = startDownloadJob(
    {
      session: sid,
      url,
      out,
      sha256: args.sha256,
      line: args.line,
      label: args.label,
      note: args.note,
      concurrency: args.concurrency,
      timeoutSec: args.timeoutSec,
      configPath,
    },
    { cfg },
  )
  return [
    '已启动下载任务 ' + r.id + '（' + r.label + '）',
    'URL：' + url,
    '保存到：' + r.out,
    '日志：' + r.logPath,
    '在后台跑（测速选线 → 分段下载 → 校验），完成后 dsh-download-accelerator 会把结果作为通知投回本会话；运行进度看输入框下方的下载条。',
  ].join('\n')
}

export function createToolDefs({ sid, getConfig, configPath }) {
  const linesTool = {
    name: 'net_lines',
    description:
      '查询下载线路与加速器（dsh-download-accelerator）。给一个下载 URL：列出所有候选线路（直连 / 公共镜像 / 已运行且适用的本机代理加速器），' +
      '每条线路实际取一小段（默认 1MB）测速，返回通不通、速度、文件总大小，以及本机加速器的状态（运行中/未运行、只对哪些域名生效）。' +
      '用户问「本机有没有能加速 xxx 的东西」时也用它（给那个 URL 或域名对应的网址）。' +
      '默认只测已在运行的线路，不启动加速器（配置 allowAcceleratorStart=true 才会按配置尝试启动）。',
    parameters: {
      url: { type: 'string', required: true, description: '要测的下载 URL（http/https）' },
      probeBytes: { type: 'number', description: '可选：每条线路取多少字节测速（默认配置的 lines.probeBytes，通常 1MB）' },
      timeoutMs: { type: 'number', description: '可选：单条线路探测超时毫秒（默认配置的 lines.probeTimeoutMs）' },
    },
    output: TEXT_OUT,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      try {
        return await execLines(args || {}, { getConfig })
      } catch (e) {
        return '测线路失败：' + ((e && e.message) || e)
      }
    },
  }

  const downloadTool = {
    name: 'net_download',
    description:
      '用下载加速器下载文件（dsh-download-accelerator）：先探测各条线路速度、选最快的，再分段并发下载（Range 多连接）+ 断点续传 + sha256 校验，失败自动换下一条线路。' +
      '调用后立刻返回（不等待下载完成）：任务在后台跑，完成/失败会把结果作为通知投回本会话；运行中的进度显示在输入框下方的下载条里，日志在返回的路径。' +
      'url 必填；out 保存路径（不填就放默认下载目录、按 URL 最后一段取名）；sha256 可选（给了就校验）；line 可选（指定线路 id，不指定就自动测速选最快）；concurrency / timeoutSec / label / note 可选。',
    parameters: {
      url: { type: 'string', required: true, description: '要下载的 URL（http/https）' },
      out: { type: 'string', description: '可选：保存到哪个文件路径（默认放配置的下载目录，按 URL 文件段取名）' },
      sha256: { type: 'string', description: '可选：文件 sha256（十六进制）；给了就下完校验，不匹配算失败' },
      line: { type: 'string', description: '可选：指定线路 id（direct / ghproxy / hf-mirror / accel:<加速器id> …），不指定就测速选最快' },
      concurrency: { type: 'number', description: '可选：分段下载并发数（默认配置的 download.concurrency）' },
      timeoutSec: { type: 'number', description: '可选：整个任务超时秒数（默认配置的 download.timeoutMs）' },
      label: { type: 'string', description: '可选：任务标签（显示在通知和下载条里，默认取 URL 文件名）' },
      note: { type: 'string', description: '可选：完成通知里附的一句话备注（给下一轮提示）' },
    },
    output: TEXT_OUT,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      try {
        return execDownload(args || {}, { getConfig, sid, configPath })
      } catch (e) {
        return '启动下载失败：' + ((e && e.message) || e)
      }
    },
  }

  return [linesTool, downloadTool]
}
