// dsh-download-accelerator — 浏览器半侧：输入框下方的「运行中下载」条。
// 协议：window.__ModuleLoader__.load 注册 factory，返回 { apply, inject }。
// 数据面：同源 fetch 到 Host 半侧注册的 /download-accelerator/state?session=<sid>。
window.__ModuleLoader__.load({
  id: 'dsh-download-accelerator',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const ROUTE = '/download-accelerator/state'
    const COLOR = {
      text: 'var(--dsw-alias-label-primary, #e6e6e6)',
      secondary: 'var(--dsw-alias-label-secondary, #b4b4b4)',
      caption: 'var(--dsw-alias-label-caption, #8b8b8b)',
      border: 'var(--dsw-alias-border-l2, #3a3a3a)',
      panel: 'var(--dsw-specific-input-major, #1e1e1e)',
      accent: 'var(--dsw-alias-state-business-primary, #4d6bfe)',
    }

    function fmtDur(ms) {
      if (!Number.isFinite(ms) || ms < 0) return '0 秒'
      const s = Math.floor(ms / 1000)
      if (s < 60) return s + ' 秒'
      const m = Math.floor(s / 60)
      const r = s % 60
      if (m < 60) return r ? m + ' 分 ' + r + ' 秒' : m + ' 分'
      const hh = Math.floor(m / 60)
      const rm = m % 60
      return rm ? hh + ' 小时 ' + rm + ' 分' : hh + ' 小时'
    }

    function fmtBytes(n) {
      const v = Number(n)
      if (!Number.isFinite(v) || v < 0) return ''
      if (v < 1024) return v + ' B'
      const kb = v / 1024
      if (kb < 1024) return kb.toFixed(1) + ' KB'
      const mb = kb / 1024
      if (mb < 1024) return mb.toFixed(1) + ' MB'
      return (mb / 1024).toFixed(2) + ' GB'
    }

    function fmtSpeed(kbps) {
      const v = Number(kbps)
      if (!Number.isFinite(v) || v <= 0) return ''
      if (v < 1024) return Math.round(v) + ' KB/s'
      return (v / 1024).toFixed(1) + ' MB/s'
    }

    function elapsed(t, now) {
      const start = Date.parse(t.startedAt || '')
      return Number.isFinite(start) ? now - start : 0
    }

    function DownloadDock(props) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : undefined
      const [tasks, setTasks] = React.useState([])
      const [open, setOpen] = React.useState(false)
      const [now, setNow] = React.useState(Date.now())

      React.useEffect(() => {
        if (!sessionId) return undefined
        let disposed = false
        const refresh = async () => {
          try {
            const res = await fetch(ROUTE + '?session=' + encodeURIComponent(sessionId), {
              headers: { accept: 'application/json' },
              credentials: 'same-origin',
            })
            if (!res.ok) throw new Error('HTTP ' + res.status)
            const data = await res.json()
            if (disposed) return
            setTasks(Array.isArray(data?.tasks) ? data.tasks : [])
          } catch {
            /* 路由没起来时静默，不打扰 */
          }
        }
        refresh()
        const t = setInterval(refresh, 2000)
        return () => {
          disposed = true
          clearInterval(t)
        }
      }, [sessionId])

      React.useEffect(() => {
        const t = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(t)
      }, [])

      if (tasks.length === 0) return null

      const first = tasks[0]
      const pct = first.totalBytes > 0 ? Math.min(100, Math.floor((first.doneBytes / first.totalBytes) * 100)) : null
      const label = tasks.map((t) => t.label || t.id).join('、')
      const summary =
        '🐟 下载 ' + tasks.length + ' 个运行中：' + label +
        (pct !== null ? ' · ' + pct + '%' : '') +
        (first.speedKbps ? ' · ' + fmtSpeed(first.speedKbps) : '') +
        ' · 已跑 ' + fmtDur(elapsed(first, now)) +
        (open ? ' ▴' : ' ▾')

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start', margin: '4px 0' } },
        h(
          'button',
          {
            type: 'button',
            onClick: () => setOpen((v) => !v),
            title: '点击展开/收起运行中的下载',
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              border: 'none',
              borderRadius: 999,
              padding: '2px 10px',
              background: 'color-mix(in srgb, ' + COLOR.accent + ' 14%, transparent)',
              color: COLOR.text,
              font: 'inherit',
              fontSize: 12,
              lineHeight: '20px',
              cursor: 'pointer',
            },
          },
          summary,
        ),
        open
          ? h(
              'div',
              {
                style: {
                  width: '100%',
                  maxWidth: 760,
                  border: '1px solid ' + COLOR.border,
                  borderRadius: 10,
                  background: COLOR.panel,
                  padding: '8px 12px',
                  color: COLOR.text,
                  fontSize: 12,
                  lineHeight: '18px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                },
              },
              tasks.map((t) => {
                const tp = t.totalBytes > 0 ? Math.min(100, Math.floor((t.doneBytes / t.totalBytes) * 100)) : null
                return h(
                  'div',
                  { key: t.id },
                  h(
                    'div',
                    { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'baseline' } },
                    h('span', { style: { fontWeight: 600 } }, t.label || t.id),
                    h(
                      'span',
                      { style: { color: COLOR.caption } },
                      (tp !== null ? tp + '% · ' + fmtBytes(t.doneBytes) + ' / ' + fmtBytes(t.totalBytes) + ' · ' : '') +
                        (t.speedKbps ? fmtSpeed(t.speedKbps) + ' · ' : '') +
                        (t.line ? t.line + ' · ' : '') +
                        '已跑 ' + fmtDur(elapsed(t, now)),
                    ),
                  ),
                  t.url ? h('div', { style: { color: COLOR.caption, wordBreak: 'break-all' } }, t.url) : null,
                  t.out ? h('div', { style: { color: COLOR.caption, wordBreak: 'break-all' } }, '→ ' + t.out) : null,
                )
              }),
            )
          : null,
      )
    }

    const inject = ['slots']

    function apply(ctx) {
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.composer.dock',
            id: 'dsh-download-accelerator-dock',
            order: 43,
            inject: (sessionId) => ({ sessionId }),
          },
          DownloadDock,
        ),
      )
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
