import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { detectAcpPresets, pickPreferredAcpPreset, resolveExecutable, resolveWindowsCommand } from '../src/index.js'

const directories: string[] = []
function tempDirectory() {
  const directory = mkdtempSync(path.join(tmpdir(), 'hitch-detect-'))
  directories.push(directory)
  return directory
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it('resolves POSIX absolute, relative, PATH executable files and excludes directories', () => {
  const directory = tempDirectory()
  const executable = path.join(directory, 'tool')
  writeFileSync(executable, '')
  chmodSync(executable, 0o755)
  mkdirSync(path.join(directory, 'folder'))
  expect(resolveExecutable(executable, {}, { platform: 'linux' })).toBe(executable)
  expect(resolveExecutable('./tool', {}, { platform: 'linux', cwd: directory })).toBe(executable)
  expect(resolveExecutable('tool', { PATH: directory }, { platform: 'linux' })).toBe(executable)
  expect(resolveExecutable('folder', { PATH: directory }, { platform: 'linux' })).toBeNull()
  chmodSync(executable, 0o644)
  expect(resolveExecutable(executable, {}, { platform: 'linux' })).toBeNull()
})

it('uses Windows Path key and PATHEXT without spawning', () => {
  const directory = tempDirectory()
  const batch = path.join(directory, 'tool.CMD')
  writeFileSync(batch, '')
  expect(resolveExecutable(path.join(directory, 'tool'), { Path: directory, PATHEXT: '.EXE;.CMD' },
    { platform: 'win32' })).toBe(batch)
  expect(resolveExecutable(batch, {}, { platform: 'win32' })).toBe(batch)
})

it('detects modes per preset, annotates invalid overrides and picks native ACP first', () => {
  const directory = tempDirectory()
  const native = path.join(directory, 'native')
  const codex = path.join(directory, 'codex')
  writeFileSync(native, '')
  writeFileSync(codex, '')
  chmodSync(native, 0o755)
  chmodSync(codex, 0o755)
  const detected = detectAcpPresets({ PATH: directory, HITCH_ACP_CLAUDE_CODE_CMD: 'native',
    HITCH_PTY_CODEX_CMD: 'codex', HITCH_ACP_GEMINI_CLI_ARGS: '[' }, { platform: 'linux' })
  expect(detected.map(item => item.preset)).toEqual(['antigravity', 'codex', 'claude-code', 'gemini-cli', 'dsh'])
  expect(detected.find(item => item.preset === 'codex')).toMatchObject({ mode: 'cli_fallback', source: 'env_override' })
  expect(detected.find(item => item.preset === 'claude-code')).toMatchObject({ mode: 'acp', source: 'env_override' })
  expect(detected.find(item => item.preset === 'gemini-cli')?.reason).toContain('invalid')
  expect(pickPreferredAcpPreset(detected)?.preset).toBe('claude-code')
  expect(pickPreferredAcpPreset(detected.filter(item => item.mode === 'unavailable'))).toBeNull()
})

it('wraps batch files and rejects shell injection characters while leaving executables direct', () => {
  const directory = tempDirectory()
  const batch = path.join(directory, 'tool with space.cmd')
  const executable = path.join(directory, 'native.exe')
  writeFileSync(batch, '')
  writeFileSync(executable, '')
  const env = { PATH: directory, PATHEXT: '.EXE;.CMD', ComSpec: 'cmd.exe' }
  expect(resolveWindowsCommand('native', [], env)).toEqual({ command: executable, args: [] })
  expect(resolveWindowsCommand('tool with space', ['--profile', 'value with space'], env)).toEqual({
    command: 'cmd.exe', args: ['/d', '/s', '/c', `""${batch}" --profile "value with space""`],
  })
  for (const character of ['&', '|', '<', '>', '^', '%', '!', '"', '\r', '\n', '\0']) {
    expect(() => resolveWindowsCommand(batch, [`bad${character}arg`], env)).toThrow(/Unsafe character/)
    const unsafePath = path.join(directory, `bad${character}.cmd`)
    if (character !== '\0') writeFileSync(unsafePath, '')
    expect(() => resolveWindowsCommand(unsafePath, [], env)).toThrow(/Unsafe character/)
  }
})
