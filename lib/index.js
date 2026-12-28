// dsh-download-accelerator 插件入口：注册两个工具（net_lines / net_download）、完成通知轮询、界面下载条的状态路由。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { loadConfig, defaultConfigPath } from '../src/config.mjs'
import { createToolDefs } from '../src/tools.mjs'
import { createNotifier, makeStateHandler, ROUTE, idOf, LOG_PREFIX } from '../src/notify.mjs'
import { tasksRoot } from '../src/jobs.mjs'

export const name = 'dsh-download-accelerator'
export const inject = ['agents', 'tools']

export function apply(ctx, config = {}) {
  const configPath = (config && config.configPath) || process.env.DSH_DOWNLOAD_ACCELERATOR_CONFIG || ''
  const currentConfig = () => {
    try {
      return loadConfig(configPath || undefined)
    } catch {
      return loadConfig(undefined)
    }
  }
  const disposers = []

  // 按 agent 挂工具（同 dsh-talk / dsh-subagent-slim 的做法：闭包当前会话 id，下载完成通知投回该会话）
  const MOUNT_KEY = Symbol.for('dsh-download-accelerator.mountedTools')
  const mountedAgents = new Set()
  const mountAgentTools = (agent) => {
    try {
      const agentSid = idOf(agent)
      if (!agentSid || mountedAgents.has(agent)) return
      const cfg = currentConfig()
      if (cfg.enabled === false || (cfg.tools && cfg.tools.enabled === false)) return
      mountedAgents.add(agent)
      const prev = agent[MOUNT_KEY]
      if (Array.isArray(prev)) {
        for (const d of prev) {
          try {
            if (typeof d === 'function') d()
          } catch {
            /* 忽略 */
          }
        }
      }
      const mine = []
      if (agent.ctx && agent.ctx.tools && typeof agent.ctx.tools.register === 'function') {
        const defs = createToolDefs({ sid: agentSid, getConfig: currentConfig, configPath: configPath || defaultConfigPath() })
        for (const def of defs) {
          try {
            const d = agent.ctx.tools.register(defineTool(def))
            if (typeof d === 'function') mine.push(d)
          } catch (e) {
            ctx.logger?.warn?.(LOG_PREFIX + ' 注册工具 ' + def.name + ' 失败：' + ((e && e.message) || e))
          }
        }
      }
      agent[MOUNT_KEY] = mine
      disposers.push(() => {
        for (const d of mine) {
          try {
            if (typeof d === 'function') d()
          } catch {
            /* 忽略 */
          }
        }
        if (agent[MOUNT_KEY] === mine) delete agent[MOUNT_KEY]
      })
    } catch (e) {
      ctx.logger?.warn?.(LOG_PREFIX + ' 挂 agent 工具失败：' + ((e && e.message) || e))
    }
  }
  try {
    for (const a of (ctx.agents && typeof ctx.agents.list === 'function' ? ctx.agents.list() : []) || []) mountAgentTools(a)
  } catch (e) {
    ctx.logger?.warn?.(LOG_PREFIX + ' 列 agent 失败：' + ((e && e.message) || e))
  }
  try {
    ctx.on('agent/created', (payload) => {
      if (payload && payload.agent) mountAgentTools(payload.agent)
    })
  } catch (e) {
    ctx.logger?.warn?.(LOG_PREFIX + ' 监听 agent/created 失败：' + ((e && e.message) || e))
  }
  disposers.push(() => {
    mountedAgents.clear()
  })

  // 完成通知：轮询 pending/ 把结果投回发起会话；扫 running/ 补中断通知
  const notifier = createNotifier(ctx, currentConfig)
  notifier.start().catch((e) => ctx.logger?.warn?.(LOG_PREFIX + ' 启动通知轮询失败：' + ((e && e.message) || e)))
  disposers.push(() => notifier.stop())

  // 界面下载条的状态路由（lib/client.js 轮询）
  try {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(
        () => webCtx.webServer.register({ kind: 'exact', path: ROUTE, handler: makeStateHandler(() => tasksRoot(currentConfig())) }),
        'dsh-download-accelerator: state route',
      )
      ctx.logger?.info?.(LOG_PREFIX + ' route ready ' + ROUTE)
    })
  } catch (e) {
    ctx.logger?.warn?.(LOG_PREFIX + ' 注册状态路由失败：' + ((e && e.message) || e))
  }

  ctx.effect(() => () => {
    for (const d of disposers) {
      try {
        if (typeof d === 'function') d()
      } catch {
        /* 忽略 */
      }
    }
  })
  ctx.logger?.info?.(LOG_PREFIX + ' loaded config=' + (configPath || '(default)'))
}
