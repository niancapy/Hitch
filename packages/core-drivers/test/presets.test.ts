import { expect, it } from 'vitest'
import { resolveAcpPreset, resolvePtyFallbackPreset } from '../src/index.js'

it.each([
  ['claude-code', 'claude-agent-acp', undefined], ['codex', 'codex-acp', undefined],
  ['antigravity', 'agy', ['acp']],
  ['gemini-cli', 'gemini', ['--experimental-acp']], ['dsh', 'dsh', ['--profile', 'acp']],
] as const)('resolves %s', (name, command, args) => {
  const preset = resolveAcpPreset(name, {}, {})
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

it.each(['antigravity', 'codex'] as const)('resolves independent ACP and PTY overrides for %s', name => {
  const key = name.toUpperCase()
  const env = { [`HITCH_ACP_${key}_CMD`]: 'wrapper', [`HITCH_ACP_${key}_ARGS`]: '["a b","--flag"]',
    [`HITCH_PTY_${key}_CMD`]: 'pty-wrapper', [`HITCH_PTY_${key}_ARGS`]: '[]' }
  expect(resolveAcpPreset(name, {}, env)).toMatchObject({ command: 'wrapper', args: ['a b', '--flag'] })
  expect(resolvePtyFallbackPreset(name, {}, env)).toMatchObject({ command: 'pty-wrapper', args: [] })
  expect(resolveAcpPreset(name, { args: [] }, { ...env, [`HITCH_ACP_${key}_ARGS`]: '[' }))
    .toMatchObject({ command: 'wrapper', args: [] })
  expect(resolveAcpPreset(name, { command: 'explicit' }, env)).toMatchObject({ command: 'explicit', args: ['a b', '--flag'] })
  expect(resolvePtyFallbackPreset(name, {}, {})).toEqual(name === 'codex'
    ? { command: 'codex', args: ['exec'] } : { command: 'agy', args: ['-p'] })
})

it.each([['ACP', resolveAcpPreset, 'acp'], ['PTY', resolvePtyFallbackPreset, 'exec']] as const)(
  'parses both %s argv formats and rejects invalid inputs before launch', (namespace, resolve, first) => {
    const key = `HITCH_${namespace}_CODEX_ARGS`
    const args = (raw: string) => resolve('codex', {}, { [key]: raw }).args
    expect(args(`  ${first}\t--flag `)).toEqual([first, '--flag'])
    expect(args(' ["a b", "--flag"]')).toEqual(['a b', '--flag'])
    expect(args('[]')).toEqual([])
    for (const raw of ['', ' ', '[', '[1]', '[" "]', '[{}]', '["a\\u0000b"]', 'a\0b']) {
      expect(() => args(raw)).toThrow(key)
    }
    for (const invalid of [{ command: 'tool\0' }, { args: ['a\0b'] }]) {
      expect(() => resolve('codex', invalid, {})).toThrow(/NUL/)
    }
  })
it('rejects blank environment commands', () => {
  expect(() => resolveAcpPreset('antigravity', {}, { HITCH_ACP_ANTIGRAVITY_CMD: '  ' })).toThrow()
})
