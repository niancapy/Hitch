import { parseArgs } from 'node:util'
import { CliPresetSchema } from '@hitch/shared'

export function chatCommand(text: string) {
  const [command, ...args] = text.trim().split(/\s+/)
  if (command === '/sessions') return { kind: 'list' as const }
  if (command === '/new') {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { role: { type: 'string' }, preset: { type: 'string' } } })
    return { kind: 'new' as const, body: { roleId: values.role, cliPreset: CliPresetSchema.optional().parse(values.preset),
      cwd: positionals.length ? positionals.join(' ') : undefined } }
  }
  if (command === '/use') {
    if (args.length !== 1) throw new Error('/use <id>')
    return { kind: 'use' as const, id: args[0]! }
  }
  if (command === '/promote') return { kind: 'promote' as const, playbookId: args[0] }
  if (command === '/steer') {
    if (!args.length) throw new Error('/steer <text>')
    return { kind: 'steer' as const, text: text.slice(6).trim() }
  }
}
