// 带可选 HTTP 代理的 GET 请求（node 标准库，无外部依赖）。
// 支持：http/https 直连；明文 http 走代理（绝对 URL 作 path）；https 走代理（CONNECT 隧道 + TLS）。
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

export function parseProxy(proxyUrl) {
  if (!proxyUrl) return null
  try {
    const u = new URL(String(proxyUrl))
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return { host: u.hostname, port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)) }
  } catch {
    return null
  }
}

/**
 * 发一个 GET 请求，返回 IncomingMessage（调用方负责读完/销毁）；自动跟随 301/302/303/307/308 重定向（默认最多 5 跳）。
 * opts: { proxy?: 'http://127.0.0.1:7890', headers?: {}, timeoutMs?: number, maxRedirects?: number }
 */
export async function openGet(url, opts = {}) {
  const max = Number(opts.maxRedirects) >= 0 ? Number(opts.maxRedirects) : 5
  let cur = String(url)
  for (let i = 0; i <= max; i++) {
    const res = await openGetOnce(cur, opts)
    const sc = res.statusCode || 0
    const loc = res.headers && res.headers.location
    if ((sc === 301 || sc === 302 || sc === 303 || sc === 307 || sc === 308) && loc) {
      try { res.resume() } catch { /* 忽略 */ }
      res.on('error', () => {})
      if (i === max) throw new Error('重定向次数过多：' + url)
      cur = new URL(String(loc), cur).toString()
      continue
    }
    return res
  }
  throw new Error('重定向次数过多：' + url)
}

function openGetOnce(url, opts = {}) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(url)
    } catch {
      return reject(new Error('不是合法的 URL：' + url))
    }
    if (!/^https?:$/.test(target.protocol)) return reject(new Error('只支持 http/https：' + url))

    const proxy = parseProxy(opts.proxy)
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0
    const headers = {
      'user-agent': 'dsh-download-accelerator/0.1',
      accept: '*/*',
      ...(opts.headers || {}),
    }
    if (!headers.host && !headers.Host) headers.host = target.host

    let done = false
    const fail = (e) => { if (!done) { done = true; reject(e) } }
    const ok = (res) => { if (!done) { done = true; resolve(res) } }

    const attach = (req) => {
      if (timeoutMs > 0) {
        req.setTimeout(timeoutMs, () => {
          try { req.destroy(new Error('请求超时 ' + timeoutMs + 'ms')) } catch { /* 忽略 */ }
        })
      }
      req.on('error', (e) => fail(e))
      req.on('response', ok)
      req.end()
    }

    if (!proxy) {
      const isHttps = target.protocol === 'https:'
      const mod = isHttps ? https : http
      try {
        attach(mod.request({
          hostname: target.hostname,
          port: target.port || (isHttps ? 443 : 80),
          path: target.pathname + target.search,
          method: 'GET',
          headers,
        }))
      } catch (e) {
        fail(e)
      }
      return
    }

    if (target.protocol === 'http:') {
      // 明文 HTTP 走代理：把绝对 URL 作为 path 发给代理
      try {
        attach(http.request({
          hostname: proxy.host,
          port: proxy.port,
          path: target.toString(),
          method: 'GET',
          headers: { ...headers, host: target.host },
        }))
      } catch (e) {
        fail(e)
      }
      return
    }

    // HTTPS 走代理：先 CONNECT 建隧道，再在隧道上做 TLS 握手，再发 https 请求
    const connectReq = http.request({
      hostname: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: target.hostname + ':' + (target.port || 443),
      headers: { host: target.hostname + ':' + (target.port || 443) },
    })
    connectReq.on('error', (e) => fail(new Error('代理连接失败：' + ((e && e.message) || e))))
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        try { socket.destroy() } catch { /* 忽略 */ }
        return fail(new Error('代理 CONNECT 失败：HTTP ' + res.statusCode))
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname })
      tlsSocket.on('error', (e) => fail(e))
      let req
      try {
        req = https.request({
          hostname: target.hostname,
          port: target.port || 443,
          path: target.pathname + target.search,
          method: 'GET',
          headers,
          agent: false,
          createConnection: () => tlsSocket,
        })
      } catch (e) {
        return fail(e)
      }
      attach(req)
    })
    if (timeoutMs > 0) {
      connectReq.setTimeout(timeoutMs, () => {
        try { connectReq.destroy(new Error('代理连接超时 ' + timeoutMs + 'ms')) } catch { /* 忽略 */ }
      })
    }
    connectReq.end()
  })
}
