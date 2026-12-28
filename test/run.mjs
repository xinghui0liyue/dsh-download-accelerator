#!/usr/bin/env node
// dsh-download-accelerator 自测：node test/run.mjs
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

import { loadConfig, DEFAULTS, stripJsonComments } from '../src/config.mjs'
import { DEFAULT_MIRRORS, buildCandidates } from '../src/lines.mjs'
import { hostMatches, fmtBytes, fmtDur, fmtKbps, pidAlive, readLogTail } from '../src/util.mjs'
import { probeCandidate, parseContentRangeTotal } from '../src/probe.mjs'
import { downloadFile } from '../src/download.mjs'
import { acceleratorState } from '../src/accelerators.mjs'
import { renderBatch, createNotifier, readRunningTasks, makeStateHandler, findAgent } from '../src/notify.mjs'
import { ensureTaskDirs, newJobId } from '../src/jobs.mjs'
import { createToolDefs, safeUrlName } from '../src/tools.mjs'

let pass = 0
let fail = 0
const failures = []
function ok(name) { pass++; console.log('  PASS ' + name) }
function bad(name, e) { fail++; failures.push(name + '：' + ((e && e.message) || e)); console.log('  FAIL ' + name + ' — ' + ((e && e.message) || e)) }
function eq(a, b, name) { if (JSON.stringify(a) === JSON.stringify(b)) ok(name); else bad(name, new Error('got ' + JSON.stringify(a) + ' want ' + JSON.stringify(b))) }
function truthy(v, name) { if (v) ok(name); else bad(name, new Error('expected truthy, got ' + v)) }
async function throwsAsync(fn, re, name) {
  try { await fn(); bad(name, new Error('应该抛错但没抛')) } catch (e) { if (!re || re.test(String((e && e.message) || e))) ok(name); else bad(name, new Error('错误不匹配：' + ((e && e.message) || e))) }
}
function section(s) { console.log('\n## ' + s) }

// ---------- 本地测试服务器（3MB 文件，支持 Range / 不支持 Range / 500） ----------
const DATA = Buffer.alloc(3 * 1024 * 1024)
for (let i = 0; i < DATA.length; i++) DATA[i] = (i * 31 + 7) & 0xff
const DATA_SHA = crypto.createHash('sha256').update(DATA).digest('hex')
const rangeLog = []

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const range = req.headers.range
  if (u.pathname === '/file.bin') {
    rangeLog.push(range || null)
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(String(range))
      if (m) {
        const start = Number(m[1])
        const end = m[2] === '' ? DATA.length - 1 : Math.min(Number(m[2]), DATA.length - 1)
        if (start > end || start >= DATA.length) {
          res.writeHead(416, { 'content-range': 'bytes */' + DATA.length })
          res.end()
          return
        }
        const chunk = DATA.subarray(start, end + 1)
        res.writeHead(206, {
          'content-range': 'bytes ' + start + '-' + end + '/' + DATA.length,
          'content-length': chunk.length,
          'accept-ranges': 'bytes',
        })
        res.end(chunk)
        return
      }
    }
    res.writeHead(200, { 'content-length': DATA.length })
    res.end(DATA)
    return
  }
  if (u.pathname === '/norange') {
    rangeLog.push(range || null)
    res.writeHead(200, { 'content-length': DATA.length })
    res.end(DATA)
    return
  }
  if (u.pathname === '/redir') {
    rangeLog.push(range || null)
    res.writeHead(302, { location: '/file.bin' })
    res.end()
    return
  }
  if (u.pathname.startsWith('/fail')) {
    res.writeHead(500)
    res.end('nope')
    return
  }
  res.writeHead(404)
  res.end('not found')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port
const BASE = 'http://127.0.0.1:' + PORT

// ---------- 本地 mock socks5 代理（无认证，只做 CONNECT 域名隧道） ----------
const socksLog = []
const socksConns = new Set()
const socksServer = net.createServer((c) => {
  socksConns.add(c)
  c.on('close', () => socksConns.delete(c))
  let stage = 'greet'
  let buf = Buffer.alloc(0)
  c.on('error', () => {})
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk])
    if (stage === 'greet') {
      if (buf.length < 2) return
      const n = buf[1]
      if (buf.length < 2 + n) return
      buf = buf.subarray(2 + n)
      c.write(Buffer.from([0x05, 0x00]))
      stage = 'req'
    }
    if (stage === 'req') {
      if (buf.length < 5) return
      const atyp = buf[3]
      let host, port, used
      if (atyp === 1) {
        if (buf.length < 10) return
        host = Array.from(buf.subarray(4, 8)).join('.')
        port = buf.readUInt16BE(8)
        used = 10
      } else if (atyp === 3) {
        const l = buf[4]
        if (buf.length < 5 + l + 2) return
        host = buf.subarray(5, 5 + l).toString('utf8')
        port = buf.readUInt16BE(5 + l)
        used = 5 + l + 2
      } else {
        c.destroy()
        return
      }
      buf = buf.subarray(used)
      socksLog.push(host + ':' + port)
      stage = 'tunnel'
      c.removeListener('data', onData)
      const up = net.connect(port, host, () => {
        c.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        if (buf.length) up.write(buf)
        c.pipe(up)
        up.pipe(c)
      })
      socksConns.add(up)
      up.on('close', () => socksConns.delete(up))
      up.on('error', () => c.destroy())
    }
  }
  c.on('data', onData)
})
await new Promise((r) => socksServer.listen(0, '127.0.0.1', r))
const SOCKS_PORT = socksServer.address().port
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dl-accel-test-'))

try {
  // ---------- 配置 ----------
  section('配置')
  const cfgFile = path.join(tmpRoot, 'config.json')
  fs.writeFileSync(
    cfgFile,
    '{\n // 行注释\n "allowAcceleratorStart": false,\n "lines": { "disabledMirrors": ["jsdelivr"] }, /* 块注释 */\n "accelerators": []\n}\n',
    'utf8',
  )
  const cfg0 = loadConfig(path.join(tmpRoot, 'no-such-config.json'))
  eq(cfg0.allowAcceleratorStart, false, '缺配置文件：allowAcceleratorStart 默认 false')
  eq(cfg0.lines.direct, true, '缺配置文件：lines.direct 默认 true')
  const cfg = loadConfig(cfgFile)
  eq(cfg.lines.disabledMirrors, ['jsdelivr'], '配置可带注释：disabledMirrors 读出')
  eq(cfg.lines.probeBytes, 1048576, '配置：未写的项回退默认值')
  eq(stripJsonComments('{"a":"// not comment"}').includes('// not comment'), true, 'stripJsonComments 不动字符串里的 //')

  // ---------- 镜像与候选线路 ----------
  section('镜像与候选线路')
  const byId = (id) => DEFAULT_MIRRORS.find((m) => m.id === id)
  eq(byId('ghproxy').rewrite(new URL('https://github.com/a/b/releases/download/v1/x.zip')), 'https://ghproxy.net/https://github.com/a/b/releases/download/v1/x.zip', 'ghproxy：前缀改写')
  eq(byId('jsdelivr').rewrite(new URL('https://raw.githubusercontent.com/a/b/main/c/d.js')), 'https://cdn.jsdelivr.net/gh/a/b@main/c/d.js', 'jsdelivr：raw 改写')
  eq(byId('jsdelivr').rewrite(new URL('https://example.com/x')), null, 'jsdelivr：不匹配的域名返回 null')
  eq(byId('hf-mirror').rewrite(new URL('https://huggingface.co/org/model/resolve/main/x.gguf')), 'https://hf-mirror.com/org/model/resolve/main/x.gguf', 'hf-mirror：换主机')
  eq(byId('tuna-pypi').rewrite(new URL('https://files.pythonhosted.org/packages/aa/bb/x.whl')), 'https://pypi.tuna.tsinghua.edu.cn/packages/aa/bb/x.whl', '清华 pypi：换主机')
  eq(byId('aliyun-pypi').rewrite(new URL('https://files.pythonhosted.org/packages/aa/bb/x.whl')), 'https://mirrors.aliyun.com/pypi/packages/aa/bb/x.whl', '阿里云 pypi：换主机 + /pypi 前缀')
  eq(byId('npmmirror').rewrite(new URL('https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz')), 'https://registry.npmmirror.com/pkg/-/pkg-1.0.0.tgz', 'npmmirror：换主机')
  eq(hostMatches('sub.github.com', 'github.com'), true, 'hostMatches：子域命中')
  eq(hostMatches('evilgithub.com', 'github.com'), false, 'hostMatches：不误伤后缀')
  eq(hostMatches('a.b.c', '*.b.c'), true, 'hostMatches：通配子域')

  eq(buildCandidates('https://github.com/a/b/releases/download/v1/x.zip', cfg0, []).map((c) => c.id), ['direct', 'ghproxy'], 'github URL：直连 + ghproxy')
  eq(buildCandidates('https://huggingface.co/org/m/resolve/main/x.gguf', cfg0, []).map((c) => c.id), ['direct', 'hf-mirror'], 'hf URL：直连 + hf-mirror')
  eq(buildCandidates('https://raw.githubusercontent.com/a/b/main/x.js', cfg, []).map((c) => c.id), ['direct', 'ghproxy'], 'disabledMirrors 生效：jsdelivr 被关')
  eq(buildCandidates('https://example.com/x.zip', { ...cfg0, lines: { ...cfg0.lines, direct: false } }, []).length, 0, 'direct=false 时，无镜像命中的 URL 没有候选')
  const accelStates = [{ id: 'clash', name: 'clash.meta', type: 'proxy', running: true, appliesTo: ['*'], accel: { id: 'clash', name: 'clash.meta', type: 'proxy', port: 7890, appliesTo: ['*'] } }]
  const withAcc = buildCandidates('https://example.com/x.zip', cfg0, accelStates).find((c) => c.id === 'accel:clash')
  truthy(withAcc && withAcc.proxy === 'http://127.0.0.1:7890', '已运行的代理加速器 → 候选中带 proxy')
  const notRun = buildCandidates('https://example.com/x.zip', cfg0, [{ ...accelStates[0], running: false }])
  eq(notRun.some((c) => c.id === 'accel:clash'), false, '未运行的加速器不进候选')
  const restrict = buildCandidates('https://github.com/a/b', cfg0, [{ id: 'x', type: 'proxy', running: true, appliesTo: ['steamcommunity.com'], accel: { id: 'x', name: 'x', type: 'proxy', port: 7890, appliesTo: ['steamcommunity.com'] } }])
  eq(restrict.some((c) => c.id === 'accel:x'), false, 'appliesTo 不匹配时不进候选')

  // ---------- 测速 ----------
  section('测速')
  eq(parseContentRangeTotal('bytes 0-99/12345'), 12345, 'parseContentRangeTotal')
  const p1 = await probeCandidate({ id: 'direct', kind: 'direct', name: '直连', url: BASE + '/file.bin' }, { probeBytes: 65536, timeoutMs: 5000 })
  truthy(p1.ok === true && p1.bytes === 65536 && p1.totalBytes === DATA.length && p1.kbps > 0, 'probe 正常线路：ok / 取 64KB / 知道总大小 / 测到速度')
  const p2 = await probeCandidate({ id: 'bad', kind: 'direct', name: '坏', url: BASE + '/fail' }, { probeBytes: 65536, timeoutMs: 5000 })
  truthy(p2.ok === false && p2.status === 500, 'probe 坏线路：ok=false、status=500')
  const p3 = await probeCandidate({ id: 'redir', kind: 'direct', name: '跳转', url: BASE + '/redir' }, { probeBytes: 65536, timeoutMs: 5000 })
  truthy(p3.ok === true && p3.bytes === 65536 && p3.totalBytes === DATA.length, 'probe 跟随 302 重定向')

  // 重定向后的下载也要对
  const outRedir = path.join(tmpRoot, 'out-redir.bin')
  const rRedir = await downloadFile({ id: 'direct', url: BASE + '/redir' }, { out: outRedir, sha256: DATA_SHA, concurrency: 2, chunkSizeBytes: 512 * 1024 })
  truthy(rRedir.sha256 === DATA_SHA && Buffer.compare(fs.readFileSync(outRedir), DATA) === 0, '下载跟随 302 重定向')

  // ---------- 下载 ----------
  section('下载')
  const out1 = path.join(tmpRoot, 'out1.bin')
  rangeLog.length = 0
  const r1 = await downloadFile({ id: 'direct', url: BASE + '/file.bin' }, { out: out1, sha256: DATA_SHA, concurrency: 2, chunkSizeBytes: 512 * 1024, retries: 0, requestTimeoutMs: 5000 })
  truthy(r1.bytes === DATA.length && r1.sha256 === DATA_SHA, '分段下载：大小与 sha 对')
  truthy(Buffer.compare(fs.readFileSync(out1), DATA) === 0, '分段下载：内容一致')
  truthy(rangeLog.filter((r) => r && !/^bytes=0-0$/.test(r)).length >= 3, '分段下载：发了多个 Range 请求')
  truthy(!fs.existsSync(out1 + '.parts'), '分段下载：parts 目录已清理')

  const out2 = path.join(tmpRoot, 'out2.bin')
  const parts2 = out2 + '.parts'
  await fsp.mkdir(parts2, { recursive: true })
  fs.writeFileSync(path.join(parts2, '00000.part'), DATA.subarray(0, 512 * 1024))
  rangeLog.length = 0
  const r2 = await downloadFile({ id: 'direct', url: BASE + '/file.bin' }, { out: out2, sha256: DATA_SHA, concurrency: 1, chunkSizeBytes: 512 * 1024 })
  truthy(r2.resumedBytes === 512 * 1024, '续传：识别已有 512KB')
  const ranges2 = rangeLog.filter((r) => r && !/^bytes=0-0$/.test(r))
  truthy(!ranges2.some((r) => /^bytes=0-/.test(r)), '续传：第 0 段没重下')
  truthy(Buffer.compare(fs.readFileSync(out2), DATA) === 0, '续传：最终内容对')

  const out3 = path.join(tmpRoot, 'out3.bin')
  await throwsAsync(() => downloadFile({ id: 'direct', url: BASE + '/file.bin' }, { out: out3, sha256: 'deadbeef', concurrency: 2, chunkSizeBytes: 512 * 1024 }), /sha256 不匹配/, 'sha256 不匹配 → 报错')
  truthy(!fs.existsSync(out3), 'sha256 不匹配 → out 不落盘')

  const out4 = path.join(tmpRoot, 'out4.bin')
  const r4 = await downloadFile({ id: 'direct', url: BASE + '/norange' }, { out: out4, sha256: DATA_SHA, concurrency: 2, chunkSizeBytes: 512 * 1024 })
  truthy(fs.existsSync(out4) && Buffer.compare(fs.readFileSync(out4), DATA) === 0 && r4.sha256 === DATA_SHA, '不支持 Range：单流下载正确')

  // ---------- 加速器状态 ----------
  section('加速器状态')
  const a1 = await acceleratorState({ id: 'ts', name: 'ts', type: 'proxy', port: PORT }, [])
  truthy(a1.running === true, 'acceleratorState：端口在听 = running')
  const a2 = await acceleratorState({ id: 'ts2', name: 'ts2', type: 'proxy', port: 1 }, [])
  truthy(a2.running === false, 'acceleratorState：端口没听 = not running')
  const a3 = await acceleratorState({ id: 'uu', name: 'UU', type: 'driver', procs: ['__no_such_process__.exe'] }, ['explorer.exe'])
  truthy(a3.running === false, 'acceleratorState：进程不在 = not running')
  const a4 = await acceleratorState({ id: 'p1', type: 'proxy', port: PORT, procs: ['__no_such_process__.exe'] }, ['explorer.exe'])
  truthy(a4.running === false, 'acceleratorState：端口在听但进程不匹配 → not running')
  const a5 = await acceleratorState({ id: 'p2', type: 'proxy', port: PORT, procs: ['explorer'] }, ['explorer.exe'])
  truthy(a5.running === true, 'acceleratorState：端口在听 + 进程匹配 → running')

  // ---------- socks5 代理 ----------
  section('socks5 代理')
  const socksState = [{ id: 'hy', name: 'hysteria', type: 'proxy', running: true, appliesTo: ['*'], accel: { id: 'hy', name: 'hysteria', type: 'proxy', port: 1080, socks: true, appliesTo: ['*'] } }]
  const scLine = buildCandidates('https://example.com/x.zip', cfg0, socksState).find((c) => c.id === 'accel:hy')
  truthy(scLine && scLine.proxy === 'socks5://127.0.0.1:1080', 'socks 加速器 → 候选 proxy 用 socks5://')
  const pSocks = await probeCandidate({ id: 'accel:hy', kind: 'accelerator', name: 'socks', url: BASE + '/file.bin', proxy: 'socks5://127.0.0.1:' + SOCKS_PORT }, { probeBytes: 65536, timeoutMs: 5000 })
  truthy(pSocks.ok === true && pSocks.bytes === 65536 && pSocks.totalBytes === DATA.length, 'probe 走 socks5 代理（隧道 + Range）')
  truthy(socksLog.includes('127.0.0.1:' + PORT), 'socks5 服务器收到 CONNECT（域名交给代理解析）')
  const outSocks = path.join(tmpRoot, 'out-socks.bin')
  const rSocks = await downloadFile({ id: 'accel:hy', url: BASE + '/file.bin', proxy: 'socks5://127.0.0.1:' + SOCKS_PORT }, { out: outSocks, sha256: DATA_SHA, concurrency: 2, chunkSizeBytes: 512 * 1024 })
  truthy(rSocks.sha256 === DATA_SHA && Buffer.compare(fs.readFileSync(outSocks), DATA) === 0, '分段下载走 socks5 代理')

  // ---------- 文案渲染 ----------
  section('通知文案')
  const txtOk = renderBatch([{ id: 'dl-1', label: 'x.zip', status: 'ok', exitCode: 0, durationMs: 5000, log: 'E:\\x\\dl-1.log', out: 'E:\\x\\x.zip', bytes: 1234567, line: 'ghproxy', avgKbps: 321, sha256: 'abc', note: '下载完解压' }])
  truthy(txtOk.includes('[下载完成]') && txtOk.includes('文件：E:\\x\\x.zip') && txtOk.includes('线路 ghproxy') && txtOk.includes('备注：下载完解压'), 'renderBatch 成功文案')
  const txtBad = renderBatch([{ id: 'dl-2', label: 'y.zip', status: 'failed', exitCode: 1, durationMs: 1500, log: 'E:\\x\\dl-2.log', url: 'https://x/y.zip', reason: '所有线路都不通', logTail: 'line1\nline2', note: 'n' }])
  truthy(txtBad.includes('[下载结束]') && txtBad.includes('其中 1 个未成功') && txtBad.includes('原因：所有线路都不通') && txtBad.includes('日志尾：'), 'renderBatch 失败文案')
  truthy(fmtBytes(1536) === '1.5 KB' && fmtDur(65000) === '1 分 5 秒' && fmtKbps(2048) === '2.0 MB/s', '格式化函数')

  // ---------- 通知投递 ----------
  section('通知投递')
  const nRoot = path.join(tmpRoot, 'tasks-n')
  const d = ensureTaskDirs(nRoot)
  const pend = path.join(d.pending, 'dl-t1.json')
  fs.writeFileSync(pend, JSON.stringify({ id: 'dl-t1', session: 'session-aaa', label: 't1', status: 'ok', exitCode: 0, durationMs: 1000, log: 'l.log', note: '' }))
  const got = []
  const fakeAgent = { status: 'idle', session: { id: 'session-aaa' }, followup: async (m) => { got.push(m) } }
  const fakeCtx = { agents: { get: () => fakeAgent, list: () => [fakeAgent] }, logger: { info() {}, warn() {} }, sessions: { flush: async () => {} } }
  const notifier = createNotifier(fakeCtx, () => ({ notify: { dir: nRoot, pollMs: 1000 } }))
  const delivered = await notifier.pollOnce()
  truthy(delivered === 1 && got.length === 1 && got[0].content[0].text.includes('dl-t1'), 'notifier：pending → 作为 user 消息投递（空闲用 followup）')
  truthy(!fs.existsSync(pend), 'notifier：投递后删 pending')

  const steered = []
  const followed = []
  const ag2 = { status: 'running', session: { id: 'session-bbb' }, steer: async (m) => steered.push(m), followup: async (m) => followed.push(m) }
  const ctx2 = { agents: { get: () => ag2, list: () => [ag2] }, logger: { info() {}, warn() {} } }
  fs.writeFileSync(path.join(d.pending, 'dl-t2.json'), JSON.stringify({ id: 'dl-t2', session: 'session-bbb', label: 't2', status: 'ok', exitCode: 0, durationMs: 1, log: 'l.log' }))
  await createNotifier(ctx2, () => ({ notify: { dir: nRoot } })).pollOnce()
  truthy(steered.length === 1 && followed.length === 0, 'notifier：会话忙时用 steer 插话')

  const ctx3 = { agents: { get: () => undefined, list: () => [] }, logger: { info() {}, warn() {} } }
  fs.writeFileSync(path.join(d.running, 'dl-dead.json'), JSON.stringify({ id: 'dl-dead', session: 'session-ccc', label: 'dead', runnerPid: 999999, startedAt: new Date(Date.now() - 60000).toISOString(), url: 'https://x/y', out: 'o', log: 'l.log' }))
  await createNotifier(ctx3, () => ({ notify: { dir: nRoot } })).pollOnce()
  const pendDead = path.join(d.pending, 'dl-dead.json')
  truthy(fs.existsSync(pendDead), 'notifier：runner 没了 → 补中断通知')
  let jd = {}
  try { jd = JSON.parse(fs.readFileSync(pendDead, 'utf8')) } catch { /* 忽略 */ }
  eq(jd.status, 'interrupted', '中断通知 status=interrupted')

  // 会话查找
  const faCtx = { agents: { get: () => undefined, list: () => [fakeAgent] }, sessionTitle: { get: () => '我的会话' } }
  truthy(findAgent(faCtx, 'session-aaa') === fakeAgent, 'findAgent：按 id 匹配')
  truthy(findAgent(faCtx, '我的会话') === fakeAgent, 'findAgent：按标题匹配')

  // 运行中任务 + 状态路由
  const rRoot = path.join(tmpRoot, 'tasks-r')
  const rd = ensureTaskDirs(rRoot)
  fs.writeFileSync(path.join(rd.running, 'dl-live.json'), JSON.stringify({ id: 'dl-live', session: 'session-ddd', label: 'live', runnerPid: process.pid, startedAt: new Date().toISOString(), doneBytes: 50, totalBytes: 100, speedKbps: 12, line: 'direct' }))
  const rt = readRunningTasks(rRoot, 'session-ddd')
  truthy(rt.length === 1 && rt[0].id === 'dl-live' && rt[0].doneBytes === 50, 'readRunningTasks：返回进度字段')
  const handler = makeStateHandler(() => rRoot)
  let outBody = ''
  let outStatus = 0
  await handler({ method: 'GET', url: '/download-accelerator/state?session=session-ddd' }, { writeHead(s) { outStatus = s }, end(b) { outBody = b } })
  const parsedBody = JSON.parse(outBody)
  truthy(outStatus === 200 && parsedBody.ok === true && parsedBody.tasks.length === 1 && parsedBody.tasks[0].id === 'dl-live', '状态路由：返回本会话运行中任务')

  // ---------- 工具 + e2e ----------
  section('工具与端到端')
  const tRoot = path.join(tmpRoot, 'tasks-e2e')
  const tcfg = { ...DEFAULTS, notify: { pollMs: 1000, dir: tRoot } }
  const defs = createToolDefs({ sid: 'session-e2e', getConfig: () => tcfg, configPath: cfgFile })
  eq(defs.map((x) => x.name), ['net_lines', 'net_download'], 'createToolDefs：net_lines / net_download')
  const linesText = await defs[0].execute({ url: BASE + '/file.bin', probeBytes: 65536, timeoutMs: 5000 })
  truthy(linesText.includes('候选线路') && linesText.includes('[OK]') && linesText.includes('最快：direct'), 'net_lines：返回各线路测速与最快')
  const badText = await defs[1].execute({ url: 'ftp://x', out: path.join(tmpRoot, 'x.bin') })
  truthy(badText.includes('启动下载失败'), 'net_download：非 http(s) URL 返回错误文本')

  const outE2E = path.join(tmpRoot, 'e2e.bin')
  const dlText = await defs[1].execute({ url: BASE + '/file.bin', out: outE2E, sha256: DATA_SHA, label: 'e2e' })
  truthy(dlText.includes('已启动下载任务'), 'net_download：调用后立刻返回（不等下载）')
  const pendingDir = path.join(tRoot, 'pending')
  let pendItem = null
  const t0 = Date.now()
  while (Date.now() - t0 < 20000) {
    const names = fs.existsSync(pendingDir) ? fs.readdirSync(pendingDir) : []
    if (names.length > 0) {
      try { pendItem = JSON.parse(fs.readFileSync(path.join(pendingDir, names[0]), 'utf8')) } catch { /* 半截文件 */ }
      if (pendItem) break
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  truthy(!!pendItem && pendItem.status === 'ok', 'e2e：runner 下载完成并写 pending 通知')
  truthy(fs.existsSync(outE2E) && Buffer.compare(fs.readFileSync(outE2E), DATA) === 0, 'e2e：下载文件内容正确')
  truthy(!fs.existsSync(path.join(tRoot, 'running', (pendItem && pendItem.id) + '.json')), 'e2e：完成后 running 已删')

  // 其它小项
  truthy(/^dl-\d{8}-\d{6}-[0-9a-f]{6}$/.test(newJobId()), 'newJobId 格式')
  eq(safeUrlName('https://x/a/b/report%20final.zip?t=1'), 'report final.zip', 'safeUrlName 取 URL 文件名')
  truthy(pidAlive(process.pid) === true && pidAlive(999999) === false, 'pidAlive')
} catch (e) {
  bad('顶层', e)
} finally {
  try { server.close() } catch { /* 忽略 */ }
  for (const s of socksConns) { try { s.destroy() } catch { /* 忽略 */ } }
  try { if (socksServer.closeAllConnections) socksServer.closeAllConnections() } catch { /* 忽略 */ }
  try { socksServer.close() } catch { /* 忽略 */ }
  try { await fsp.rm(tmpRoot, { recursive: true, force: true }) } catch { /* 忽略 */ }
}

console.log('\n' + pass + ' PASS / ' + fail + ' FAIL')
if (fail > 0) {
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
