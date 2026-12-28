// 小工具：进程存活、格式化、日志尾、域名匹配。
import fs from 'node:fs'

export function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (e) {
    return !!(e && e.code === 'EPERM')
  }
}

export function fmtDur(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '?'
  const s = Math.round(ms / 1000)
  if (s < 60) return s + ' 秒'
  const m = Math.floor(s / 60)
  const r = s % 60
  if (m < 60) return r ? m + ' 分 ' + r + ' 秒' : m + ' 分'
  const h = Math.floor(m / 60)
  const rm = m % 60
  return rm ? h + ' 小时 ' + rm + ' 分' : h + ' 小时'
}

export function fmtBytes(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v < 0) return '?'
  if (v < 1024) return v + ' B'
  const kb = v / 1024
  if (kb < 1024) return kb.toFixed(1) + ' KB'
  const mb = kb / 1024
  if (mb < 1024) return mb.toFixed(1) + ' MB'
  const gb = mb / 1024
  return gb.toFixed(2) + ' GB'
}

export function fmtKbps(kbps) {
  const v = Number(kbps)
  if (!Number.isFinite(v) || v < 0) return '?'
  if (v < 1024) return (Math.round(v * 10) / 10) + ' KB/s'
  return (v / 1024).toFixed(1) + ' MB/s'
}

/** 读文件尾部（最多 maxBytes，默认 2000）作日志尾。 */
export function readLogTail(file, maxBytes = 2000) {
  try {
    const st = fs.statSync(file)
    const size = st.size
    if (size <= 0) return null
    const start = Math.max(0, size - maxBytes)
    const len = size - start
    const buf = Buffer.alloc(len)
    const fd = fs.openSync(file, 'r')
    try {
      fs.readSync(fd, buf, 0, len, start)
    } finally {
      fs.closeSync(fd)
    }
    return buf.toString('utf8')
  } catch {
    return null
  }
}

/** 域名匹配：pattern 可以是 '*'、'example.com'（本身及子域）或 '*.example.com'。 */
export function hostMatches(host, pattern) {
  const h = String(host || '').toLowerCase()
  const p = String(pattern || '').toLowerCase().trim()
  if (!h || !p) return false
  if (p === '*') return true
  if (p.startsWith('*.')) {
    const base = p.slice(2)
    return h === base || h.endsWith('.' + base)
  }
  return h === p || h.endsWith('.' + p)
}
