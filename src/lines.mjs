// 线路表：默认公共镜像规则 + 候选线路装配。
import { hostMatches } from './util.mjs'

function hostReplace(newHost, prefix = '') {
  return (u) => {
    const v = new URL(u.toString())
    v.host = newHost
    if (prefix) v.pathname = prefix + v.pathname
    return v.toString()
  }
}

// raw.githubusercontent.com/<owner>/<repo>/<ref>/<path> -> cdn.jsdelivr.net/gh/<owner>/<repo>@<ref>/<path>
function rawToJsdelivr(u) {
  const m = /^\/([^/]+)\/([^/]+)\/([^/]+)\/(.*)$/.exec(u.pathname)
  if (!m) return null
  return 'https://cdn.jsdelivr.net/gh/' + m[1] + '/' + m[2] + '@' + m[3] + '/' + m[4]
}

export const DEFAULT_MIRRORS = [
  {
    id: 'ghproxy',
    name: 'ghproxy.net',
    hosts: ['github.com', 'codeload.github.com', 'objects.githubusercontent.com', 'raw.githubusercontent.com', 'gist.githubusercontent.com'],
    rewrite: (u) => 'https://ghproxy.net/' + u.toString(),
    note: 'GitHub 下载前缀代理',
  },
  {
    id: 'jsdelivr',
    name: 'jsDelivr',
    hosts: ['raw.githubusercontent.com'],
    rewrite: rawToJsdelivr,
    note: 'raw.githubusercontent 文件走 jsDelivr CDN',
  },
  {
    id: 'hf-mirror',
    name: 'hf-mirror.com',
    hosts: ['huggingface.co', 'cdn-lfs.huggingface.co', 'cdn-lfs-us-1.huggingface.co', 'hf.co'],
    rewrite: hostReplace('hf-mirror.com'),
    note: 'HuggingFace 镜像（路径一致）',
  },
  {
    id: 'tuna-pypi',
    name: '清华 PyPI',
    hosts: ['files.pythonhosted.org'],
    rewrite: hostReplace('pypi.tuna.tsinghua.edu.cn'),
    note: 'PyPI 包文件镜像（路径一致）',
  },
  {
    id: 'aliyun-pypi',
    name: '阿里云 PyPI',
    hosts: ['files.pythonhosted.org'],
    rewrite: hostReplace('mirrors.aliyun.com', '/pypi'),
    note: 'PyPI 包文件镜像',
  },
  {
    id: 'npmmirror',
    name: 'npmmirror',
    hosts: ['registry.npmjs.org'],
    rewrite: hostReplace('registry.npmmirror.com'),
    note: 'npm registry 镜像',
  },
]

/**
 * 按 URL 生成候选线路：直连 → 公共镜像 → 已运行且适用的本机代理加速器。
 * accelStates: acceleratorStates(cfg) 的返回（每项含 accel / running / type）。
 */
export function buildCandidates(url, cfg, accelStates = []) {
  let u
  try {
    u = new URL(String(url))
  } catch {
    throw new Error('不是合法的 URL：' + url)
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error('只支持 http/https：' + url)
  const host = u.hostname.toLowerCase()
  const lines = (cfg && cfg.lines) || {}
  const out = []

  if (lines.direct !== false) {
    out.push({ id: 'direct', kind: 'direct', name: '直连', url: u.toString(), note: '不走代理，也不改写' })
  }

  if (lines.mirrors !== false) {
    const disabled = new Set((lines.disabledMirrors || []).map(String))
    for (const m of DEFAULT_MIRRORS) {
      if (disabled.has(m.id)) continue
      if (!(m.hosts || []).some((p) => hostMatches(host, p))) continue
      let rewritten = null
      try {
        rewritten = m.rewrite(new URL(u.toString()))
      } catch {
        rewritten = null
      }
      if (!rewritten) continue
      out.push({ id: m.id, kind: 'mirror', name: m.name, url: rewritten, note: m.note || '' })
    }
  }

  for (const st of accelStates || []) {
    const a = st && st.accel
    if (!a || a.type !== 'proxy' || !st.running || !a.port) continue
    const applies = a.appliesTo && a.appliesTo.length ? a.appliesTo : ['*']
    if (!applies.some((p) => hostMatches(host, p))) continue
    out.push({
      id: 'accel:' + a.id,
      kind: 'accelerator',
      name: a.name || a.id,
      url: u.toString(),
      proxy: (a.socks ? 'socks5://127.0.0.1:' : 'http://127.0.0.1:') + a.port,
      note: a.note || '',
    })
  }
  return out
}
