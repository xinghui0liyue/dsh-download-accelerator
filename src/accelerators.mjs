// 本机加速器检测（只读状态）+ 可选的启动（allowAcceleratorStart=true 时才会被调用）。
// 三种类型：
//   proxy  — 有本地代理端口（如 clash / mihomo），可当一条线路走
//   hosts  — 改写 hosts + 本地反代，只对名单内域名生效（如 Watt Toolkit）；对它来说"直连"就是走它
//   driver — 驱动层加速，只对特定程序生效（如 UU 对 Steam），只能看状态、借不到
import fs from 'node:fs'
import net from 'node:net'
import { execFile, spawn, spawnSync } from 'node:child_process'

function listProcesses() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve([])
    try {
      execFile('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve([])
        const names = []
        for (const line of String(stdout || '').split(/\r?\n/)) {
          const m = /^"([^"]+)"/.exec(line.trim())
          if (m) names.push(m[1])
        }
        resolve(names)
      })
    } catch {
      resolve([])
    }
  })
}

export function checkPort(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const n = Number(port)
    if (!Number.isInteger(n) || n <= 0) return resolve(false)
    const s = net.connect({ host, port: n })
    let done = false
    const end = (v) => {
      if (done) return
      done = true
      try { s.destroy() } catch { /* 忽略 */ }
      resolve(v)
    }
    s.setTimeout(timeoutMs, () => end(false))
    s.on('connect', () => end(true))
    s.on('error', () => end(false))
  })
}

export function hostsFileCandidates() {
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows'
    return [sysRoot + '\\System32\\drivers\\etc\\hosts']
  }
  return ['/etc/hosts']
}

export function hostsContains(markers) {
  if (!markers || markers.length === 0) return false
  for (const p of hostsFileCandidates()) {
    try {
      const txt = fs.readFileSync(p, 'utf8')
      const hit = markers.some((m) => txt.split(/\r?\n/).some((ln) => !ln.trim().startsWith('#') && ln.includes(String(m))))
      if (hit) return true
    } catch {
      /* 读不到 next */
    }
  }
  return false
}

function procMatches(procs, names) {
  const want = (names || []).map((s) => String(s).toLowerCase().replace(/\.exe$/, ''))
  if (want.length === 0 || !procs) return false
  return procs.some((p) => {
    const n = String(p).toLowerCase().replace(/\.exe$/, '')
    return want.includes(n)
  })
}

function hasProcs(a) {
  return Array.isArray(a && a.procs) && a.procs.length > 0
}

// 需要读进程列表的条目：非 proxy 型，或带 procs 的 proxy 型（多个客户端共用同一端口时靠进程名分辨）。
function needsProcs(a) {
  return (a.type || 'proxy') !== 'proxy' || hasProcs(a)
}

export async function acceleratorState(a, procs) {
  const type = a.type || 'proxy'
  let running = false
  let active = null
  if (type === 'proxy') {
    const portUp = a.port ? await checkPort('127.0.0.1', a.port) : false
    running = portUp && (!hasProcs(a) || procMatches(procs, a.procs))
  } else {
    running = procMatches(procs, a.procs || [])
    if (type === 'hosts') {
      const markers = a.hostsMarkers && a.hostsMarkers.length ? a.hostsMarkers : a.appliesTo
      active = hostsContains(markers)
    }
  }
  return {
    id: a.id || a.name || 'accel',
    name: a.name || a.id || '加速器',
    type,
    running,
    active,
    port: a.port || null,
    appliesTo: a.appliesTo && a.appliesTo.length ? a.appliesTo : ['*'],
    note: a.note || '',
    accel: a,
  }
}

export async function acceleratorStates(cfg) {
  const list = Array.isArray(cfg && cfg.accelerators) ? cfg.accelerators : []
  if (list.length === 0) return []
  const needProcs = list.some(needsProcs)
  const procs = needProcs ? await listProcesses() : []
  const out = []
  for (const a of list) out.push(await acceleratorState(a, procs))
  return out
}

export function spawnAccelerator(a) {
  const cmd = String((a && a.command) || '').trim()
  if (!cmd) return null
  try {
    const child = spawn(cmd, {
      shell: true,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: a.cwd || undefined,
    })
    child.unref()
    return { pid: child.pid || null }
  } catch (e) {
    return { pid: null, error: (e && e.message) || String(e) }
  }
}

export function killTree(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(n), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      process.kill(n, 'SIGKILL')
    }
  } catch {
    /* 忽略 */
  }
}

/**
 * 尝试启动一个未运行的加速器，并等它真的就绪。
 * 返回 { attempted, pid, running, error }。
 * 注意：GUI 型（Watt Toolkit / UU）启动时可能会把主窗口显示出来（windowsHide 拦不住 GUI）；
 *       要求管理员权限的（UAC）也会弹 UAC——这两种躲不掉。
 */
export async function startAccelerator(a, cfg = {}) {
  const before = await acceleratorState(a, needsProcs(a) ? await listProcesses() : [])
  if (before.running) return { attempted: false, pid: null, running: true, error: null }
  if (!a.command) return { attempted: false, pid: null, running: false, error: '没有配置启动命令（command）' }
  const spawned = spawnAccelerator(a)
  if (!spawned || !spawned.pid) return { attempted: true, pid: (spawned && spawned.pid) || null, running: false, error: (spawned && spawned.error) || '启动失败' }
  const waitSec = Number(a.startWaitSec) > 0 ? Number(a.startWaitSec) : 20
  const deadline = Date.now() + waitSec * 1000
  let st = before
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500))
    st = await acceleratorState(a, needsProcs(a) ? await listProcesses() : [])
    if (st.running) return { attempted: true, pid: spawned.pid, running: true, error: null }
  }
  return { attempted: true, pid: spawned.pid, running: false, error: '启动后 ' + waitSec + ' 秒内没就绪' }
}
