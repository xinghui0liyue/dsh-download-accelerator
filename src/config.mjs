// dsh-download-accelerator 配置层：读 $DSH_HOME/download-accelerator/config.json（热读，支持 // 与 /* */ 注释）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULTS = {
  enabled: true,
  allowAcceleratorStart: false,
  lines: {
    direct: true,
    mirrors: true,
    disabledMirrors: [],
    probeBytes: 1048576,
    probeTimeoutMs: 8000,
    maxAttempts: 2,
  },
  accelerators: [],
  download: {
    dir: '',
    concurrency: 8,
    chunkSizeMB: 4,
    retries: 2,
    requestTimeoutMs: 30000,
    timeoutMs: 1800000,
  },
  notify: {
    pollMs: 3000,
    dir: '',
  },
  tools: { enabled: true },
  ui: { enabled: true },
}

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function defaultConfigPath() {
  return path.join(dshHome(), 'download-accelerator', 'config.json')
}

export function defaultTasksDir() {
  return path.join(dshHome(), 'download-accelerator', 'tasks')
}

export function defaultDownloadDir() {
  return path.join(dshHome(), 'download-accelerator', 'downloads')
}

export function stripJsonComments(text) {
  let out = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const n = text[i + 1]
    if (inStr) {
      out += c
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') { inStr = true; out += c; continue }
    if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (c === '/' && n === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    out += c
  }
  return out
}

export function mergeConfig(base, over) {
  const out = { ...base, ...(over || {}) }
  out.lines = { ...(base.lines || {}), ...((over && over.lines) || {}) }
  out.download = { ...(base.download || {}), ...((over && over.download) || {}) }
  out.notify = { ...(base.notify || {}), ...((over && over.notify) || {}) }
  out.tools = { ...(base.tools || {}), ...((over && over.tools) || {}) }
  out.ui = { ...(base.ui || {}), ...((over && over.ui) || {}) }
  if (!Array.isArray(out.accelerators)) out.accelerators = []
  if (!Array.isArray(out.lines.disabledMirrors)) out.lines.disabledMirrors = []
  return out
}

export function loadConfig(configPath) {
  const p = configPath || defaultConfigPath()
  let over = {}
  let configError = ''
  try {
    const raw = fs.readFileSync(p, 'utf8')
    try {
      over = JSON.parse(stripJsonComments(raw.replace(/^\uFEFF/, '')))
      if (!over || typeof over !== 'object' || Array.isArray(over)) {
        over = {}
        configError = '配置文件解析失败（' + p + '）：顶层不是 JSON 对象；已回退默认值'
      }
    } catch (e) {
      over = {}
      configError = '配置文件解析失败（' + p + '）：' + ((e && e.message) || e) + '；已回退默认值'
    }
  } catch (e) {
    over = {}
    if (e && e.code !== 'ENOENT') {
      configError = '配置文件读取失败（' + p + '）：' + ((e && e.message) || e) + '；已回退默认值'
    }
  }
  const cfg = mergeConfig(DEFAULTS, over)
  cfg.__path = p
  if (configError) cfg.configError = configError
  return cfg
}
