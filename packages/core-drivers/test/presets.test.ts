import { expect, it } from 'vitest'
import { resolveAcpPreset } from '../src/presets.js'

it.each([
  ['claude-code', 'claude-agent-acp', undefined], ['codex', 'codex-acp', undefined],
  ['gemini-cli', 'gemini', ['--experimental-acp']], ['dsh', 'dsh', ['--profile', 'acp']],
] as const)('resolves %s', (name, command, args) => {
  const preset = resolveAcpPreset(name)
  expect(preset.command).toBe(command)
  expect(preset.args).toEqual(args)
})

it('validates and freezes independent overrides', () => {
  const args = ['one']
  const preset = resolveAcpPreset({ command: 'mock', env: { A: 'a' } }, { args, env: { B: 'b' } })
  args.push('two')
  expect(preset).toEqual({ command: 'mock', args: ['one'], env: { A: 'a', B: 'b' } })
  expect(Object.isFrozen(preset.args)).toBe(true)
  expect(() => resolveAcpPreset('codex', { command: ' ' })).toThrow()
})
