// 线路测速：对候选 URL 取一小段（默认 1MB，Range），量通不通、速度多少、总大小多少。
import { openGet } from './http.mjs'

export function parseContentRangeTotal(header) {
  const m = /bytes\s+\d+-\d+\/(\d+|\*)/i.exec(String(header || ''))
  if (!m) return null
  return m[1] === '*' ? null : Number(m[1])
}

export function probeCandidate(c, opts = {}) {
  const probeBytes = Math.max(1, Number(opts.probeBytes) || 1048576)
  const timeoutMs = Math.max(500, Number(opts.timeoutMs) || 8000)
  return new Promise((resolve) => {
    let settled = false
    let bytes = 0
    let timer = null
    const started = Date.now()
    const finish = (ok, extra = {}) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      const ms = Math.max(1, Date.now() - started)
      const kbps = bytes / (ms / 1000) / 1024
      resolve({
        id: c.id,
        kind: c.kind,
        name: c.name,
        url: c.url,
        proxy: c.proxy || null,
        ok,
        bytes,
        ms,
        kbps: Math.round(kbps * 10) / 10,
        totalBytes: extra.totalBytes === undefined ? null : extra.totalBytes,
        status: extra.status === undefined ? null : extra.status,
        error: extra.error || null,
      })
    }
    timer = setTimeout(() => finish(false, { error: '探测超时 ' + timeoutMs + 'ms' }), timeoutMs + 500)
    if (timer && typeof timer.unref === 'function') timer.unref()

    openGet(c.url, {
      proxy: c.proxy,
      headers: { range: 'bytes=0-' + (probeBytes - 1) },
      timeoutMs,
    })
      .then((res) => {
        if (settled) {
          try { res.destroy() } catch { /* 忽略 */ }
          return
        }
        const sc = res.statusCode || 0
        if (sc !== 200 && sc !== 206) {
          try { res.resume() } catch { /* 忽略 */ }
          return finish(false, { status: sc, error: 'HTTP ' + sc })
        }
        let total = parseContentRangeTotal(res.headers['content-range'])
        if (total === null) {
          const cl = Number(res.headers['content-length'])
          if (Number.isFinite(cl) && cl >= 0) total = cl
        }
        res.on('data', (buf) => {
          if (settled) return
          bytes += buf.length
          if (bytes >= probeBytes || (total !== null && bytes >= total)) {
            try { res.destroy() } catch { /* 忽略 */ }
            finish(true, { status: sc, totalBytes: total })
          }
        })
        res.on('end', () => finish(bytes > 0 || sc === 200, { status: sc, totalBytes: total }))
        res.on('error', (e) => finish(false, { status: sc, totalBytes: total, error: (e && e.message) || String(e) }))
      })
      .catch((e) => finish(false, { error: (e && e.message) || String(e) }))
  })
}

export async function probeAll(candidates, opts = {}) {
  return Promise.all((candidates || []).map((c) => probeCandidate(c, opts)))
}
