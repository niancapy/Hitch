import { z } from 'zod'
import type { AcpRegistry, CliPreset } from '@hitch/shared'

export type CliPresetName = CliPreset
const processString = z.string().refine(value => !value.includes('\0'), 'NUL is invalid in a process argument')
export const AcpPresetSchema = z.strictObject({
  command: processString.refine(value => value.trim().length > 0),
  args: z.array(processString).readonly().optional(),
  env: z.record(z.string(), z.string()).readonly().optional(),
}).readonly()
export type AcpPreset = z.infer<typeof AcpPresetSchema>
export const ACP_PRESETS = Object.freeze({
  'claude-code': AcpPresetSchema.parse({ command: 'claude-agent-acp' }),
  antigravity: AcpPresetSchema.parse({ command: 'agy', args: ['acp'] }),
  codex: AcpPresetSchema.parse({ command: 'codex-acp' }),
  'gemini-cli': AcpPresetSchema.parse({ command: 'gemini', args: ['--experimental-acp'] }),
  dsh: AcpPresetSchema.parse({ command: 'dsh', args: ['--profile', 'acp'] }),
} satisfies Record<CliPresetName, AcpPreset>)

export const PTY_FALLBACK_PRESETS = Object.freeze({
  codex: AcpPresetSchema.parse({ command: 'codex', args: ['exec'] }),
  antigravity: AcpPresetSchema.parse({ command: 'agy', args: ['-p'] }),
})

const environmentArgs = z.array(processString.refine(arg => arg.trim().length > 0))
function readArgs(env: NodeJS.ProcessEnv, key: string) {
  const raw = env[key]
  if (raw === undefined) return undefined
  const value = raw.trim()
  let parsed: unknown
  if (value.startsWith('[')) {
    try { parsed = JSON.parse(value) }
    catch { throw new Error(`${key} must be a JSON string array`) }
  } else {
    parsed = value.split(/\s+/)
  }
  const result = environmentArgs.safeParse(parsed)
  if (!result.success) throw new Error(`${key} must contain nonblank string arguments`)
  return result.data
}

function resolvePreset(presets: Readonly<Record<string, AcpPreset>>, source: string | AcpPreset,
  namespace: string, overrides: Partial<AcpPreset>, env: NodeJS.ProcessEnv) {
  if (typeof source === 'string' && !Object.hasOwn(presets, source)) throw new Error('Unknown CLI preset')
  const named = typeof source === 'string'
  const preset = named ? presets[source]! : AcpPresetSchema.parse(source)
  const prefix = named ? `HITCH_${namespace}_${source.toUpperCase().replaceAll('-', '_')}` : undefined
  const command = overrides.command ?? (prefix && env[prefix + '_CMD']) ?? preset.command
  const args = overrides.args ?? (prefix ? readArgs(env, prefix + '_ARGS') : undefined) ?? preset.args
  return AcpPresetSchema.parse({ ...preset, ...overrides, command, args,
    ...(overrides.env && { env: { ...preset.env, ...overrides.env } }) })
}

export function resolveAcpPreset(source: CliPresetName | AcpPreset, overrides: Partial<AcpPreset> = {}, env = process.env,
  customProviders: AcpRegistry['providers'] = {}) {
  if (typeof source === 'string' && !Object.hasOwn(ACP_PRESETS, source) && Object.hasOwn(customProviders, source)) {
    const { command, args, env: fields } = customProviders[source]!
    return resolvePreset(ACP_PRESETS, { command, args, env: fields }, 'ACP', overrides, env)
  }
  return resolvePreset(ACP_PRESETS, source, 'ACP', overrides, env)
}

export function resolvePtyFallbackPreset(source: keyof typeof PTY_FALLBACK_PRESETS | AcpPreset,
  overrides: Partial<AcpPreset> = {}, env = process.env) {
  return resolvePreset(PTY_FALLBACK_PRESETS, source, 'PTY', overrides, env)
}
