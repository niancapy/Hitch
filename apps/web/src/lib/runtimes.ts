import { MainAgentRuntimeResponseSchema, type MainAgentRuntimeResponse } from '@hitch/shared'
import { Client, HttpError } from './client'

export interface Profile {
  id: string
  name: string
  url: string
}
export interface Runtimes {
  profiles: Profile[]
  active: string
}
export const local: Profile = { id: 'local', name: '本机 Daemon', url: '' }
export const runtimePath = '/api/main-agent/runtime'
export const modes = { acp: '原生 ACP', cli_fallback: 'CLI 回退', unavailable: '未安装' }

export function isSshWorkspace() {
  return '__HITCH_REMOTE__' in window && window.__HITCH_REMOTE__ === true
}

export function originOf(url: string) {
  if (url && !/^(?:https?:\/\/[^/]|\/(?!\/))/i.test(url)) return null
  if (/[\\?#\s]/.test(url) || !URL.canParse(url || '/', location.origin)) return null
  const base = new URL(url || '/', location.origin)
  return base.username || base.password ? null : base.origin
}
export function tokenFor(url: string) {
  return localStorage.getItem('hitch.token.' + originOf(url)) ?? ''
}
export function storeToken(origin: string, token: string) {
  if (token) localStorage.setItem('hitch.token.' + origin, token)
  else localStorage.removeItem('hitch.token.' + origin)
}
export function saveRuntimes(state: Runtimes) {
  localStorage.setItem('hitch.runtimes', JSON.stringify(state))
}
export function loadRuntimes(): Runtimes {
  const stored = localStorage.getItem('hitch.runtimes')
  if (stored) return JSON.parse(stored) as Runtimes
  const state = { profiles: [local], active: local.id }
  const legacy = localStorage.getItem('hitch.connection')
  if (legacy) {
    const { url, token } = JSON.parse(legacy) as { url: string; token?: string }
    // Resolve legacy relative URLs exactly as the previous client did.
    const base = new Client(url).base
    if (url) {
      state.active = 'migrated'
      state.profiles.push({
        id: state.active,
        name: base.host,
        url: originOf(url) ? url : base.origin + base.pathname,
      })
    }
    if (token !== undefined) storeToken(base.origin, token)
    saveRuntimes(state)
    localStorage.removeItem('hitch.connection')
  }
  return state
}
export function engineLabel(data: MainAgentRuntimeResponse) {
  const r = data.runtime
  if (!r || !data.available) return '未配置'
  return r.driver === 'acp'
    ? 'ACP · ' + r.cliPreset
    : 'Pi · ' + (r.provider?.model ?? r.modelProfile ?? 'default')
}
export function parseRuntime(value: unknown) {
  const result = MainAgentRuntimeResponseSchema.safeParse(value)
  if (!result.success) throw new Error('Daemon 引擎响应格式无效：' + result.error.issues[0]?.path.join('.'))
  return result.data
}
export function isNetworkError(error: unknown) {
  return (
    error instanceof TypeError ||
    ((error instanceof DOMException || error instanceof Error) && error.name === 'TimeoutError')
  )
}
export function connectionError(error: unknown, client: Client) {
  if (error instanceof HttpError) {
    const hints: Record<number, string> = {
      400: '参数非法，请检查配置',
      401: '鉴权失败，请在运行时设置中检查 Bearer Token',
      409: '无法切换：主 Agent 正在运行或等待审批',
      502: '驱动运行失败，请检查命令及驱动日志',
      503: '驱动不可用，请检查模型配置或安装所需命令',
    }
    return [hints[error.status], error.message].filter(Boolean).join(' · ')
  }
  if (isNetworkError(error)) {
    return (
      '连接失败，请检查网络与 Daemon 地址。' +
      (client.base.origin !== location.origin
        ? '请在目标 Daemon 的 HITCH_CORS_ORIGINS 中允许 ' + location.origin
        : '')
    )
  }
  return String(error)
}
