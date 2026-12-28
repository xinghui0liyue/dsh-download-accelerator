// 下载核心：多连接分段（Range）+ 断点续传 + 单段重试 + 合并 + sha256 校验 + 原子落盘。
// 线路对象 c 形如 { id, url, proxy? }（由 lines.mjs 的 buildCandidates 产出）。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { openGet } from './http.mjs'
import { parseContentRangeTotal } from './probe.mjs'

function padNum(n, w) {
  return String(n).padStart(w, '0')
}

async function statSize(file) {
  try {
    const st = await fsp.stat(file)
    return st.size
  } catch {
    return 0
  }
}

export async function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const rs = fs.createReadStream(file)
    rs.on('data', (c) => hash.update(c))
    rs.on('error', reject)
    rs.on('end', () => resolve(hash.digest('hex')))
  })
}

// 用 Range: bytes=0-0 探总大小 + 是否支持 Range
async function getSizeInfo(c, requestTimeoutMs) {
  const res = await openGet(c.url, { proxy: c.proxy, headers: { range: 'bytes=0-0' }, timeoutMs: requestTimeoutMs })
  const sc = res.statusCode || 0
  if (sc !== 200 && sc !== 206) {
    try { res.resume() } catch { /* 忽略 */ }
    throw new Error('HTTP ' + sc)
  }
  let total = null
  let rangeSupported = sc === 206
  if (rangeSupported) {
    total = parseContentRangeTotal(res.headers['content-range'])
  } else {
    const cl = Number(res.headers['content-length'])
    if (Number.isFinite(cl) && cl > 0) total = cl
  }
  try { res.resume() } catch { /* 忽略 */ }
  res.on('error', () => {})
  return { total: Number.isFinite(total) ? total : null, rangeSupported: rangeSupported && Number.isFinite(total) && total !== null }
}

async function downloadChunk(c, ch, o) {
  let attempt = 0
  for (;;) {
    o.checkDeadline?.()
    const have = Math.min(await statSize(ch.file), ch.need)
    if (have >= ch.need) return
    const startAt = ch.start + have
    try {
      const res = await openGet(c.url, {
        proxy: c.proxy,
        headers: { range: 'bytes=' + startAt + '-' + ch.end },
        timeoutMs: o.requestTimeoutMs,
      })
      const sc = res.statusCode || 0
      if (sc !== 206) {
        try { res.resume() } catch { /* 忽略 */ }
        throw new Error('分块请求返回 HTTP ' + sc + '（不是 206）')
      }
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(ch.file, { flags: 'a' })
        let settled = false
        const fail = (e) => {
          if (settled) return
          settled = true
          try { res.destroy() } catch { /* 忽略 */ }
          try { ws.destroy() } catch { /* 忽略 */ }
          reject(e)
        }
        res.on('data', (buf) => {
          o.onDelta?.(buf.length)
          if (o.checkDeadline) {
            try { o.checkDeadline() } catch (e) { fail(e) }
          }
        })
        res.on('error', fail)
        res.on('aborted', () => fail(new Error('连接中断')))
        ws.on('error', fail)
        res.pipe(ws)
        ws.on('finish', () => {
          if (!settled) {
            settled = true
            resolve()
          }
        })
      })
      const nowHave = await statSize(ch.file)
      if (nowHave < ch.need) throw new Error('分块 ' + ch.i + ' 未收全（' + nowHave + '/' + ch.need + '）')
      if (nowHave > ch.need) await fsp.truncate(ch.file, ch.need)
      return
    } catch (e) {
      attempt++
      const msg = (e && e.message) || String(e)
      o.log?.('分块 ' + ch.i + ' 第 ' + attempt + ' 次失败：' + msg)
      // 超时不再重试（重试也只会再等到超时）；其它错按 retries 重试
      if (/超时/.test(msg) || attempt > o.retries) throw e
      await new Promise((r) => setTimeout(r, 300 * attempt))
    }
  }
}

/**
 * 下载一个文件到 out。
 * opts: { out, sha256?, concurrency?, chunkSizeBytes?, retries?, requestTimeoutMs?, timeoutMs?,
 *         onProgress?({doneBytes,totalBytes}), log? }
 * 返回 { out, bytes, totalBytes, sha256, resumedBytes }
 */
export async function downloadFile(c, opts = {}) {
  if (!opts.out) throw new Error('缺少 out（保存路径）')
  const out = path.resolve(String(opts.out))
  const concurrency = Math.max(1, Math.min(16, Number(opts.concurrency) || 8))
  const chunkSize = Math.max(64 * 1024, Number(opts.chunkSizeBytes) || 4 * 1024 * 1024)
  const retries = Math.max(0, Number(opts.retries) || 0)
  const requestTimeoutMs = Math.max(1000, Number(opts.requestTimeoutMs) || 30000)
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {}
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const checkDeadline = () => {
    if (deadline && Date.now() > deadline) throw new Error('下载超时（' + Math.round(timeoutMs / 1000) + ' 秒）')
  }

  await fsp.mkdir(path.dirname(out), { recursive: true })
  const tmpOut = out + '.tmp-' + process.pid
  const partsDir = out + '.parts'
  const info = await getSizeInfo(c, requestTimeoutMs)
  const total = info.total
  let totalBytes = total || 0
  let doneBytes = 0
  let resumedBytes = 0

  try {
    if (info.rangeSupported && total !== null && total > chunkSize) {
      await fsp.mkdir(partsDir, { recursive: true })
      const chunkCount = Math.ceil(total / chunkSize)
      const chunks = []
      for (let i = 0; i < chunkCount; i++) {
        const start = i * chunkSize
        const end = Math.min(total - 1, start + chunkSize - 1)
        const file = path.join(partsDir, padNum(i, 5) + '.part')
        const need = end - start + 1
        const have = Math.min(await statSize(file), need)
        if (have > 0) resumedBytes += have
        doneBytes += have
        chunks.push({ i, start, end, need, file, have, done: have >= need })
      }
      if (resumedBytes > 0) log('续传：已有 ' + resumedBytes + ' 字节，已完成的分块跳过')
      onProgress({ doneBytes, totalBytes, resumedBytes })

      let next = 0
      const worker = async () => {
        for (;;) {
          const idx = next++
          if (idx >= chunks.length) return
          const ch = chunks[idx]
          if (ch.done) continue
          await downloadChunk(c, ch, {
            retries,
            requestTimeoutMs,
            checkDeadline,
            log,
            onDelta: (n) => {
              doneBytes += n
              onProgress({ doneBytes, totalBytes })
            },
          })
          ch.done = true
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, () => worker()))

      // 合并到临时文件
      const ws = fs.createWriteStream(tmpOut)
      const wsDone = new Promise((resolve, reject) => {
        ws.on('finish', resolve)
        ws.on('error', reject)
      })
      for (const ch of chunks) {
        await new Promise((resolve, reject) => {
          const rs = fs.createReadStream(ch.file)
          rs.on('error', reject)
          rs.on('end', resolve)
          rs.pipe(ws, { end: false })
        })
      }
      ws.end()
      await wsDone
      const gotSize = await statSize(tmpOut)
      if (gotSize !== total) throw new Error('合并后大小不对：' + gotSize + ' != ' + total)
      doneBytes = total
      onProgress({ doneBytes, totalBytes })
    } else {
      // 单流（服务器不支持 Range，或文件太小不分块）
      doneBytes = 0
      await new Promise((resolve, reject) => {
        let settled = false
        const fail = (e) => {
          if (settled) return
          settled = true
          try { ws.destroy() } catch { /* 忽略 */ }
          reject(e)
        }
        const ws = fs.createWriteStream(tmpOut)
        let bytes = 0
        openGet(c.url, { proxy: c.proxy, timeoutMs: requestTimeoutMs })
          .then((res) => {
            const sc = res.statusCode || 0
            if (sc !== 200 && sc !== 206) {
              try { res.resume() } catch { /* 忽略 */ }
              return fail(new Error('HTTP ' + sc))
            }
            const cl = parseContentRangeTotal(res.headers['content-range']) || Number(res.headers['content-length']) || 0
            if (cl > 0) {
              totalBytes = cl
              onProgress({ doneBytes: 0, totalBytes })
            }
            res.on('data', (buf) => {
              bytes += buf.length
              checkDeadline()
              onProgress({ doneBytes: bytes, totalBytes })
            })
            res.on('error', fail)
            res.pipe(ws)
            ws.on('error', fail)
            ws.on('finish', () => {
              if (!settled) {
                settled = true
                resolve()
              }
            })
          })
          .catch(fail)
      })
      doneBytes = await statSize(tmpOut)
    }

    // sha256 校验（给了才验）
    let hash = null
    if (opts.sha256) {
      checkDeadline()
      hash = await sha256File(tmpOut)
      const want = String(opts.sha256).trim().toLowerCase()
      if (hash.toLowerCase() !== want) {
        try { await fsp.rm(tmpOut, { force: true }) } catch { /* 忽略 */ }
        const e = new Error('sha256 不匹配：期望 ' + want + '，实际 ' + hash)
        e.code = 'SHA256_MISMATCH'
        throw e
      }
    }

    await fsp.rename(tmpOut, out)
    try { await fsp.rm(partsDir, { recursive: true, force: true }) } catch { /* 忽略 */ }
    return { out, bytes: doneBytes, totalBytes, sha256: hash, resumedBytes }
  } catch (e) {
    // 失败：临时文件删掉；parts 留着供下次续传（sha 不匹配时 parts 已经合完了，留着也无用，一并清）
    try { await fsp.rm(tmpOut, { force: true }) } catch { /* 忽略 */ }
    if (e && e.code === 'SHA256_MISMATCH') {
      try { await fsp.rm(partsDir, { recursive: true, force: true }) } catch { /* 忽略 */ }
    }
    throw e
  }
}
