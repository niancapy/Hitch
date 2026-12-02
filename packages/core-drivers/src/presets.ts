import { z } from 'zod'
import type { Role } from '@hitch/shared'

export type CliPresetName = NonNullable<Role['runtime']['cli_preset']>
export const AcpPresetSchema = z.strictObject({
  command: z.string().refine(value => value.trim().length > 0),
  args: z.array(z.string()).readonly().optional(),
  env: z.record(z.string(), z.string()).readonly().optional(),
}).readonly()
export type AcpPreset = z.infer<typeof AcpPresetSchema>
export const ACP_PRESETS = Object.freeze({
  'claude-code': AcpPresetSchema.parse({ command: 'claude-agent-acp' }),
  codex: AcpPresetSchema.parse({ command: 'codex-acp' }),
  'gemini-cli': AcpPresetSchema.parse({ command: 'gemini', args: ['--experimental-acp'] }),
  dsh: AcpPresetSchema.parse({ command: 'dsh', args: ['--profile', 'acp'] }),
} satisfies Record<CliPresetName, AcpPreset>)

export function resolveAcpPreset(source: CliPresetName | AcpPreset, overrides?: Partial<AcpPreset>) {
  if (typeof source === 'string' && !Object.hasOwn(ACP_PRESETS, source)) throw new Error('Unknown CLI preset')
  const preset = typeof source === 'string' ? ACP_PRESETS[source] : AcpPresetSchema.parse(source)
  return AcpPresetSchema.parse({ ...preset, ...overrides,
    ...(overrides?.env && { env: { ...preset.env, ...overrides.env } }) })
}
