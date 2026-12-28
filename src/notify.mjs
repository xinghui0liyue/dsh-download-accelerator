// 下载完成通知：DSH 进程内低频扫 pending/，把结果作为一条 user 消息投回发起会话；扫 running/ 补「runner 没了」的中断通知。
// 另导出 readRunningTasks / makeStateHandler 给界面（lib/client.js 的下载条）用。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pidAlive, fmtDur, fmtBytes, readLogTail } from './util.mjs'
import { ensureTaskDirs, tasksRoot, writeJsonAtomic } from './jobs.mjs'

export const ROUTE = '/download-accelerator/state'
export const LOG_PREFIX = '[download-accelerator]'
const DEAD_GRACE_MS = 5000
const STATUS_LABEL = { ok: '成功', failed: '失败', timeout: '超时', interrupted: '中断' }

/**
 * 把一批完成通知渲染成一条文本。
 * 全部成功：[下载完成] …（直接继续下一步即可）
 * 有未成功：[下载结束] … 其中 M 个未成功；未成功项附 URL / 原因 / 日志尾 / 日志 / 备注（启动时）。
 */
export function renderBatch(items) {
  const list = Array.isArray(items) ? items : []
  const okOf = (n) => String((n && n.status) || 'ok') === 'ok'
  const bad = list.filter((n) => !okOf(n)).length
  const lines = []
  if (bad === 0) {
    lines.push('[下载完成] ' + list.length + ' 个下载任务已结束（dsh-download-accelerator 自动投递，直接继续下一步即可）：')
  } else {
    lines.push('[下载结束] ' + list.length + ' 个下载任务已结束，其中 ' + bad + ' 个未成功（dsh-download-accelerator 自动投递，看下面的原因和日志尾）：')
  }
  list.forEach((n, i) => {
    const ok = okOf(n)
    const st = STATUS_LABEL[n.status] || String(n.status || '未知')
    let head = i + 1 + '. ' + (n.label || n.id || '未命名下载') + '（id=' + n.id + '）' + st
    if (n.exitCode !== undefined && n.exitCode !== null) head += '，退出码 ' + n.exitCode
    if (n.durationMs !== undefined && n.durationMs !== null) head += '，耗时 ' + fmtDur(n.durationMs)
    lines.push(head)
    if (ok) {
      if (n.out) lines.push('   文件：' + n.out)
      const bits = []
      if (Number.isFinite(n.bytes)) bits.push(fmtBytes(n.bytes))
      if (n.line) bits.push('线路 ' + n.line)
      if (Number.isFinite(n.avgKbps)) bits.push('平均 ' + n.avgKbps + ' KB/s')
      if (bits.length) lines.push('   ' + bits.join('，'))
      if (n.sha256) lines.push('   sha256：' + n.sha256)
    } else {
      if (n.url) lines.push('   URL：' + n.url)
      if (n.reason) lines.push('   原因：' + n.reason)
      if (n.logTail) {
        lines.push('   日志尾：')
        for (const ln of String(n.logTail).split('\n').slice(-12)) lines.push('      ' + ln)
      }
    }
    if (n.log) lines.push('   日志：' + n.log)
    if (n.note) lines.push((ok ? '   备注：' : '   备注（启动时）：') + n.note)
  })
  return lines.join('\n')
}

export function idOf(agent) {
  const s = agent && agent.session
  return String((s && s.id) || (agent && agent.id) || '')
}

export function titleOf(ctx, agent) {
  const s = agent && agent.session
  try {
    const t = ctx && ctx.sessionTitle && typeof ctx.sessionTitle.get === 'function' ? ctx.sessionTitle.get(s) : undefined
    if (typeof t === 'string' && t !== '') return t
  } catch {
    /* 标题服务可能没装 */
  }
  const header = s && s.header
  const h = header && (header.title || header.name)
  return typeof h === 'string' ? h : ''
}

/** 找活着的会话：直接按 id 取 → id 全等 → id 包含 → 标题包含。 */
export function findAgent(ctx, want) {
  const key = String(want || '').trim()
  if (key === '' || !ctx || !ctx.agents) return undefined
  try {
    const direct = typeof ctx.agents.get === 'function' ? ctx.agents.get(key) : undefined
    if (direct) return direct
  } catch {
    /* 取不到就往下走 */
  }
  const list = (typeof ctx.agents.list === 'function' ? ctx.agents.list() : []) || []
  const norm = (v) => String(v || '').replace(/^session-/, '')
  for (const a of list) {
    if (norm(idOf(a)) === norm(key)) return a
  }
  for (const a of list) {
    if (norm(idOf(a)).includes(norm(key))) return a
    const title = titleOf(ctx, a)
    if (title && title.includes(key)) return a
  }
  return undefined
}

export function readRunningTasks(root, sessionId) {
  const dir = path.join(root, 'running')
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
      if (!r || !r.id) continue
      if (sessionId && String(r.session || '') !== String(sessionId)) continue
      if (!pidAlive(r.runnerPid)) continue
      out.push({
        id: r.id,
        session: r.session,
        label: r.label || r.id,
        note: r.note || '',
        url: r.url || '',
        out: r.out || '',
        log: r.log || '',
        startedAt: r.startedAt || '',
        doneBytes: Number(r.doneBytes) || 0,
        totalBytes: Number(r.totalBytes) || 0,
        speedKbps: Number(r.speedKbps) || 0,
        line: r.line || '',
      })
    } catch {
      /* 单个坏文件跳过 */
    }
  }
  out.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)))
  return out
}

export function makeStateHandler(getRoot) {
  return async (req, res) => {
    const send = (status, payload) => {
      const body = JSON.stringify(payload) + '\n'
      try {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(body)
      } catch {
        /* 响应已开始 */
      }
    }
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ok: false, error: 'method not allowed' })
      const u = new URL(req.url || ROUTE, 'http://localhost')
      const sessionId = u.searchParams.get('session') || ''
      const root = typeof getRoot === 'function' ? getRoot() : getRoot
      send(200, { ok: true, now: Date.now(), tasks: readRunningTasks(root, sessionId) })
    } catch (e) {
      send(500, { ok: false, error: (e && e.message) || String(e) })
    }
  }
}

export function createNotifier(ctx, getConfig) {
  let busy = false
  let timer = null
  let stopped = false
  const logged = new Set()

  function logOnce(key, msg) {
    if (logged.has(key)) return
    logged.add(key)
    ctx.logger?.warn?.(LOG_PREFIX + ' ' + msg)
  }

  function cfgNow() {
    try {
      return typeof getConfig === 'function' ? getConfig() : (getConfig || {})
    } catch {
      return {}
    }
  }

  function dirs() {
    return ensureTaskDirs(tasksRoot(cfgNow()))
  }

  async function sweepRunning(d) {
    let names = []
    try {
      names = await fsp.readdir(d.running)
    } catch {
      return
    }
    const now = Date.now()
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const file = path.join(d.running, name)
      let r = null
      try {
        r = JSON.parse(await fsp.readFile(file, 'utf8'))
      } catch {
        continue
      }
      if (!r || !r.id) continue
      if (pidAlive(r.runnerPid)) continue
      const started = Date.parse(r.startedAt || '') || 0
      if (now - started < DEAD_GRACE_MS) continue
      const pendFile = path.join(d.pending, r.id + '.json')
      if (fs.existsSync(pendFile)) {
        try { await fsp.rm(file, { force: true }) } catch { /* 忽略 */ }
        continue
      }
      const n = {
        id: r.id,
        session: r.session,
        label: r.label,
        note: r.note,
        status: 'interrupted',
        exitCode: null,
        signal: null,
        startedAt: r.startedAt,
        endedAt: new Date().toISOString(),
        durationMs: started ? now - started : null,
        log: r.log,
        command: 'download ' + (r.url || ''),
        url: r.url || '',
        out: r.out || '',
        reason: 'runner 进程已不存在（可能被强杀、崩溃，或随 DSH 重启一起结束），任务未见正常收尾。',
        logTail: r.log ? readLogTail(r.log, 2000) : null,
      }
      try {
        writeJsonAtomic(pendFile, n)
        await fsp.rm(file, { force: true })
        ctx.logger?.info?.(LOG_PREFIX + ' 补齐中断通知 ' + r.id)
      } catch (e) {
        logOnce('sw:' + r.id, '补齐中断通知失败 ' + r.id + '：' + ((e && e.message) || e))
      }
    }
  }

  async function scanPending(d) {
    let names = []
    try {
      names = await fsp.readdir(d.pending)
    } catch {
      return 0
    }
    const items = []
    for (const name of names) {
      if (!name.endsWith('.json') || name.endsWith('.tmp')) continue
      const file = path.join(d.pending, name)
      let n = null
      try {
        n = JSON.parse(await fsp.readFile(file, 'utf8'))
      } catch {
        logOnce('bad:' + name, '通知文件无法解析，跳过：' + name)
        continue
      }
      if (!n || !n.id) continue
      items.push({ file, n })
    }
    if (items.length === 0) return 0

    const groups = new Map()
    for (const it of items) {
      const key = String(it.n.session || '')
      if (!key) {
        logOnce('nosess:' + it.n.id, '通知缺少 session，跳过：' + it.n.id)
        continue
      }
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(it)
    }

    let delivered = 0
    for (const [key, arr] of groups) {
      const agent = findAgent(ctx, key)
      if (!agent) {
        logOnce('noagent:' + key, '找不到会话 ' + key + '，通知留着重试')
        continue
      }
      const isRunning = String((agent && agent.status) || '') === 'running'
      if (isRunning && typeof agent.steer !== 'function') continue
      arr.sort((a, b) => String(a.n.endedAt || '').localeCompare(String(b.n.endedAt || '')) || String(a.n.id).localeCompare(String(b.n.id)))
      const text = renderBatch(arr.map((x) => x.n))
      const message = Object.freeze({
        role: 'user',
        id: randomUUID(),
        content: [{ type: 'text', text }],
        source: { kind: 'plugin:dsh-download-accelerator' },
      })
      try {
        if (isRunning) await agent.steer(message)
        else await agent.followup(message)
      } catch (e) {
        logOnce('follow:' + key + ':' + arr[0].n.id, (isRunning ? '插话失败 ' : '投递失败 ') + key + '：' + ((e && e.message) || e))
        continue
      }
      try {
        if (ctx.sessions && typeof ctx.sessions.flush === 'function' && agent.session) await ctx.sessions.flush(agent.session)
      } catch {
        /* flush 失败不影响投递 */
      }
      for (const x of arr) {
        try {
          await fsp.rm(x.file, { force: true })
        } catch {
          /* 删文件失败下次会重投 */
        }
      }
      delivered += arr.length
      ctx.logger?.info?.(LOG_PREFIX + (isRunning ? ' 插话 ' : ' 投递 ') + arr.length + ' 条下载通知 → ' + (idOf(agent) || key))
    }
    return delivered
  }

  async function pollOnce() {
    if (busy || stopped) return 0
    busy = true
    try {
      const d = dirs()
      await sweepRunning(d)
      return await scanPending(d)
    } catch (e) {
      logOnce('poll', '轮询出错：' + ((e && e.message) || e))
      return 0
    } finally {
      busy = false
    }
  }

  async function start() {
    const d = dirs()
    const cfg = cfgNow()
    const pollMs = Math.max(500, Number(cfg.notify && cfg.notify.pollMs) || 3000)
    ctx.logger?.info?.(LOG_PREFIX + ' loaded dir=' + d.root + ' pollMs=' + pollMs)
    await pollOnce()
    if (stopped) return
    timer = setInterval(() => {
      pollOnce()
    }, pollMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  function stop() {
    stopped = true
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  return { pollOnce, start, stop }
}
