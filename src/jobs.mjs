// 下载任务的启动侧：目录管理、任务 id、job 文件、脱离进程启动 runner、写 running 状态。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { defaultTasksDir } from './config.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RUNNER = path.join(HERE, 'runner.mjs')

export function tasksRoot(cfg) {
  const d = cfg && cfg.notify && cfg.notify.dir
  return path.resolve(d && String(d).trim() ? String(d) : defaultTasksDir())
}

export function taskDirs(root) {
  const base = path.resolve(root)
  return {
    root: base,
    pending: path.join(base, 'pending'),
    running: path.join(base, 'running'),
    logs: path.join(base, 'logs'),
    jobs: path.join(base, 'jobs'),
  }
}

export function ensureTaskDirs(root) {
  const d = taskDirs(root)
  for (const p of [d.pending, d.running, d.logs, d.jobs]) fs.mkdirSync(p, { recursive: true })
  return d
}

export function writeJsonAtomic(file, obj) {
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

export function resolveRunnerNode(configured = '', env = process.env, execPath = process.execPath) {
  if (configured && fs.existsSync(configured)) return configured
  const base = path.basename(String(execPath || ''))
  if (/^node(\.exe)?$/i.test(base)) return execPath
  const home = env.DSH_HOME || path.join(env.USERPROFILE || os.homedir(), '.dsh')
  const cand = path.join(home, 'dsh-runtimes', 'dsh-next-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe')
  if (fs.existsSync(cand)) return cand
  const pathVar = env.PATH || env.Path || env.path || ''
  for (const dir of String(pathVar).split(path.delimiter)) {
    if (!dir) continue
    const p = path.join(dir, 'node.exe')
    if (fs.existsSync(p)) return p
  }
  return ''
}

export function newJobId(date = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  const d = date.getFullYear() + pad(date.getMonth() + 1) + pad(date.getDate())
  const t = pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds())
  return 'dl-' + d + '-' + t + '-' + randomBytes(3).toString('hex')
}

/**
 * 启动一个后台下载任务（脱离进程）：写完 job 文件就返回，不等下载。
 * opts: { session, url, out, sha256?, line?, label?, note?, concurrency?, timeoutSec?, configPath?, cwd? }
 * deps: { cfg, env?, execPath?, jobId?, nodePath? }
 * 返回 { id, label, logPath, runnerPid, session, out }
 */
export function startDownloadJob(opts = {}, deps = {}) {
  const session = String(opts.session || '').trim()
  if (session === '') throw new Error('缺少目标会话（session）')
  const url = String(opts.url || '').trim()
  if (!/^https?:\/\//i.test(url)) throw new Error('url 需要是 http(s) 地址')
  const out = path.resolve(String(opts.out || '').trim())
  if (!opts.out || !String(opts.out).trim()) throw new Error('缺少保存路径（out）')
  const cfg = deps.cfg || {}
  const env = deps.env || process.env
  const nodeExe = resolveRunnerNode(opts.nodeExe || deps.nodePath || (cfg && cfg.nodePath) || '', env, deps.execPath || process.execPath)
  if (!nodeExe) throw new Error('找不到执行 runner 的 node.exe：在配置里给 nodePath，或确认本机 node.exe 在 PATH / DSH 运行时目录里')
  if (!fs.existsSync(RUNNER)) throw new Error('找不到 runner：' + RUNNER)

  const dirs = ensureTaskDirs(tasksRoot(cfg))
  const id = deps.jobId || newJobId()
  const logPath = path.join(dirs.logs, id + '.log')
  const label = String(opts.label || '').trim() || path.basename(new URL(url).pathname) || '下载'
  const startedAt = new Date().toISOString()
  const timeoutMs = Number(opts.timeoutSec) > 0 ? Math.round(Number(opts.timeoutSec) * 1000) : 0
  const job = {
    id,
    session,
    label,
    note: String(opts.note || ''),
    url,
    out,
    sha256: String(opts.sha256 || '').trim(),
    line: String(opts.line || '').trim(),
    concurrency: Number(opts.concurrency) > 0 ? Number(opts.concurrency) : 0,
    timeoutMs,
    startedAt,
    logPath,
    configPath: String(opts.configPath || (cfg && cfg.__path) || ''),
    pendingDir: dirs.pending,
    runningDir: dirs.running,
    cwd: path.resolve(opts.cwd || process.cwd()),
  }
  const jobFile = path.join(dirs.jobs, id + '.json')
  writeJsonAtomic(jobFile, job)

  const child = spawn(nodeExe, [RUNNER, jobFile], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: job.cwd,
  })
  child.unref()

  writeJsonAtomic(path.join(dirs.running, id + '.json'), {
    id,
    session,
    label,
    note: job.note,
    url,
    out,
    log: logPath,
    runnerPid: child.pid,
    startedAt,
    timeoutMs,
    doneBytes: 0,
    totalBytes: 0,
    speedKbps: 0,
    line: null,
  })

  return { id, label, logPath, runnerPid: child.pid, session, out }
}
