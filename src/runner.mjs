#!/usr/bin/env node
// 下载任务的 runner：由 jobs.mjs 以脱离进程启动，执行：加速器状态/可选启动 → 测速选线 → 下载 → 校验 → 写完成通知。
// 不直接手工调用；参数是一个 jobs/<id>.json 路径。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.mjs'
import { buildCandidates } from './lines.mjs'
import { acceleratorStates, startAccelerator, killTree } from './accelerators.mjs'
import { probeAll } from './probe.mjs'
import { downloadFile } from './download.mjs'
import { fmtBytes, fmtDur, fmtKbps, readLogTail, hostMatches } from './util.mjs'
import { writeJsonAtomic } from './jobs.mjs'

export function appendLog(logPath, text) {
  try {
    fs.appendFileSync(logPath, '[' + new Date().toISOString() + '] ' + text + '\n', 'utf8')
  } catch {
    /* 日志写不进去不影响收尾 */
  }
}

export async function runJob(jobFile) {
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'))
  const log = (s) => appendLog(job.logPath, s)
  const startedMs = Date.now()
  const runningFile = path.join(job.runningDir, job.id + '.json')
  const pendingFile = path.join(job.pendingDir, job.id + '.json')
  const cfg = loadConfig(job.configPath || undefined)

  const baseRunning = {
    id: job.id,
    session: job.session,
    label: job.label,
    note: job.note,
    url: job.url,
    out: job.out,
    log: job.logPath,
    startedAt: job.startedAt,
    runnerPid: process.pid,
  }
  const updateRunning = (patch) => {
    try {
      writeJsonAtomic(runningFile, { ...baseRunning, ...patch })
    } catch {
      /* 进度写不进去不影响下载 */
    }
  }
  updateRunning({ doneBytes: 0, totalBytes: 0, speedKbps: 0, line: null })

  let status = 'ok'
  let reason = null
  let result = null
  let chosen = null
  let avgKbps = null
  const startedAccels = []

  try {
    log('任务 ' + job.id + ' 开始：' + job.label)
    log('URL：' + job.url)
    log('输出：' + job.out)
    if (job.sha256) log('sha256：' + job.sha256)

    const st0 = await acceleratorStates(cfg)
    const host = new URL(job.url).hostname

    // 只有配置 allowAcceleratorStart=true 才会尝试启动配置里未运行的代理型加速器
    if (cfg.allowAcceleratorStart === true) {
      for (const s of st0) {
        if (s.type !== 'proxy' || s.running) continue
        const applies = s.appliesTo && s.appliesTo.length ? s.appliesTo : ['*']
        if (!applies.some((p) => hostMatches(host, p))) continue
        log('尝试启动加速器 ' + s.name + '：' + (s.accel.command || '(没配 command)'))
        const r = await startAccelerator(s.accel, cfg)
        log('启动 ' + s.name + ' 结果：' + JSON.stringify(r))
        if (r.attempted) startedAccels.push({ id: s.id, name: s.name, pid: r.pid, running: r.running })
      }
    }
    const st1 = await acceleratorStates(cfg)

    let candidates = buildCandidates(job.url, cfg, st1)
    if (job.line) {
      const want = String(job.line).trim()
      const filtered = candidates.filter((c) => c.id === want || c.id === 'accel:' + want || c.id === 'mirror:' + want)
      if (filtered.length === 0) throw new Error('找不到指定线路 ' + want + '（可用：' + candidates.map((c) => c.id).join('、') + '）')
      candidates = filtered
    }
    log('候选线路：' + candidates.map((c) => c.id).join('、'))

    const probes = await probeAll(candidates, { probeBytes: cfg.lines.probeBytes, timeoutMs: cfg.lines.probeTimeoutMs })
    for (const p of probes) {
      log('探测 ' + p.id + '：' + (p.ok ? 'OK ' + fmtKbps(p.kbps) + (p.totalBytes ? '，总 ' + fmtBytes(p.totalBytes) : '') : '失败 ' + (p.error || ('HTTP ' + p.status))))
    }
    const okLines = probes.filter((p) => p.ok).sort((a, b) => b.kbps - a.kbps)
    if (okLines.length === 0) {
      throw new Error('所有线路都不通：' + probes.map((p) => p.id + '（' + (p.error || ('HTTP ' + p.status)) + '）').join('；'))
    }

    const maxAttempts = job.line ? 1 : Math.max(1, Number(cfg.lines.maxAttempts) || 2)
    const tryLines = okLines.slice(0, maxAttempts)

    let lastError = null
    for (const p of tryLines) {
      const cand = candidates.find((c) => c.id === p.id)
      log('开始下载，线路 ' + p.id + '（探测 ' + fmtKbps(p.kbps) + '）')
      let lastWrite = 0
      let lastBytes = 0
      let lastTs = Date.now()
      let speedKbps = 0
      try {
        result = await downloadFile(cand, {
          out: job.out,
          sha256: job.sha256,
          concurrency: job.concurrency || cfg.download.concurrency,
          chunkSizeBytes: Math.round((Number(cfg.download.chunkSizeMB) || 4) * 1024 * 1024),
          retries: cfg.download.retries,
          requestTimeoutMs: cfg.download.requestTimeoutMs,
          timeoutMs: job.timeoutMs || cfg.download.timeoutMs || 0,
          log,
          onProgress: ({ doneBytes, totalBytes }) => {
            const now = Date.now()
            if (now - lastWrite >= 500 || (totalBytes > 0 && doneBytes >= totalBytes)) {
              const dt = now - lastTs
              if (dt > 0) speedKbps = Math.round((doneBytes - lastBytes) / (dt / 1000) / 1024)
              lastWrite = now
              lastTs = now
              lastBytes = doneBytes
              updateRunning({ doneBytes, totalBytes, speedKbps, line: p.id })
            }
          },
        })
        chosen = p
        avgKbps = Math.round((result.bytes / Math.max(0.001, (Date.now() - startedMs) / 1000) / 1024) * 10) / 10
        if (result.resumedBytes > 0) log('其中续传字节：' + result.resumedBytes)
        log('下载完成：' + fmtBytes(result.bytes) + '，线路 ' + p.id + '，用时 ' + fmtDur(Date.now() - startedMs))
        lastError = null
        break
      } catch (e) {
        lastError = e
        log('线路 ' + p.id + ' 失败：' + ((e && e.message) || String(e)))
      }
    }
    if (!result) throw lastError || new Error('下载失败')
  } catch (e) {
    status = 'failed'
    reason = (e && e.message) || String(e)
    log('任务失败：' + reason)
  }

  // 失败时停掉本次启动的加速器（不是本次启动的不动）
  if (status !== 'ok') {
    for (const a of startedAccels) {
      if (a.pid) {
        log('停掉本次启动的加速器 ' + a.name + '（pid ' + a.pid + '）')
        killTree(a.pid)
      }
    }
  }

  const durationMs = Date.now() - startedMs
  const note = {
    id: job.id,
    session: job.session,
    label: job.label,
    note: job.note,
    status,
    exitCode: status === 'ok' ? 0 : 1,
    signal: null,
    startedAt: job.startedAt,
    endedAt: new Date().toISOString(),
    durationMs,
    log: job.logPath,
    command: 'download ' + job.url,
    url: job.url,
    out: job.out,
    bytes: result ? result.bytes : null,
    totalBytes: result ? result.totalBytes : null,
    sha256: result ? result.sha256 : null,
    line: chosen ? chosen.id : null,
    avgKbps,
    reason,
    logTail: status === 'ok' ? null : (readLogTail(job.logPath, 2000) || null),
  }
  try {
    writeJsonAtomic(pendingFile, note)
  } catch (e) {
    log('写完成通知失败：' + ((e && e.message) || e))
  }
  try {
    fs.rmSync(runningFile, { force: true })
  } catch {
    /* 忽略 */
  }
  log('结束 status=' + status + ' exit=' + note.exitCode + ' durationMs=' + durationMs)
  return note
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const jobFile = process.argv[2]
  if (!jobFile) {
    console.error('用法：node runner.mjs <jobs/xxx.json>')
    process.exit(2)
  }
  runJob(jobFile)
    .then((r) => process.exit(r && r.status === 'ok' ? 0 : 1))
    .catch((e) => {
      console.error(e)
      process.exit(1)
    })
}
