import { z } from 'zod'
import type { CliPreset } from '@hitch/shared'

export type CliPresetName = CliPreset
export const AcpPresetSchema = z.strictObject({
  command: z.string().refine(value => value.trim().length > 0),
  args: z.array(z.string()).readonly().optional(),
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

const environmentArgs = z.array(z.string().refine(arg => arg.trim().length > 0 && !arg.includes('\0')))
function readArgs(env: NodeJS.ProcessEnv, key: string) {
  const raw = env[key]
  if (raw === undefined) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) }
  catch { throw new Error(`${key} must be a JSON string array`) }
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

export function resolveAcpPreset(source: CliPresetName | AcpPreset, overrides: Partial<AcpPreset> = {}, env = process.env) {
  return resolvePreset(ACP_PRESETS, source, 'ACP', overrides, env)
}

export function resolvePtyFallbackPreset(source: keyof typeof PTY_FALLBACK_PRESETS | AcpPreset,
  overrides: Partial<AcpPreset> = {}, env = process.env) {
  return resolvePreset(PTY_FALLBACK_PRESETS, source, 'PTY', overrides, env)
}
