import { MainAgentRuntimeSwitchRequestSchema, type MainAgentRuntimeResponse } from '@hitch/shared'

export const agentFlags = {
  driver: { type: 'string' }, preset: { type: 'string' }, model: { type: 'string' }, api: { type: 'string' },
  'base-url': { type: 'string' }, 'api-key': { type: 'string' }, provider: { type: 'string' },
} as const
export function agentTarget(values: Partial<Record<keyof typeof agentFlags, string>>) {
  if (!Object.keys(agentFlags).some(key => Object.hasOwn(values, key))) return undefined
  const { driver, preset, model, api, provider } = values
  if (driver === 'acp' && (model !== undefined || api !== undefined || provider !== undefined || values['base-url'] !== undefined || values['api-key'] !== undefined)
    || driver === 'pi' && preset !== undefined)
    throw new Error('参数非法，请检查引擎选项')
  const parsed = MainAgentRuntimeSwitchRequestSchema.safeParse(driver === 'acp' ? { driver, cliPreset: preset } :
    { driver, provider: { api: api ?? 'openai-completions', baseUrl: values['base-url'], model, provider, apiKey: values['api-key'] } })
  if (!parsed.success) throw new Error('参数非法，请检查预设名、Base URL 或 API 类型')
  return parsed.data
}
export function engineLabel(state?: MainAgentRuntimeResponse) {
  if (!state) return '引擎: …'
  const r = state.runtime
  if (!state.available || !r) return 'Unconfigured'
  return r.driver === 'acp' ? 'ACP · ' + r.cliPreset : 'Pi · ' + (r.provider?.model ?? r.modelProfile ?? 'default')
}
export function engineSummary(state: MainAgentRuntimeResponse) {
  const provider = state.runtime?.driver === 'pi' && state.runtime.provider
  return [engineLabel(state), ...(provider ? [provider.provider, provider.api, provider.baseUrl, 'Key: ' + (provider.hasApiKey ? '已配置' : '未配置')] : [])].join(' · ')
}
