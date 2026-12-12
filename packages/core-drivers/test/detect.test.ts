import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { detectAcpPresets, pickPreferredAcpPreset, resolveAcpPreset, resolveExecutable, resolveWindowsCommand } from '../src/index.js'
import { buildWindowsJobLaunch } from '../src/process-group.js'

const directories: string[] = []
function tempDirectory() {
  const directory = mkdtempSync(path.join(tmpdir(), 'hitch-detect-'))
  directories.push(directory)
  return directory
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it('appends sorted vault ACPs and uses their optional fallbacks', () => {
  const root = tempDirectory()
  writeFileSync(path.join(root, 'kimi.exe'), '')
  const kimi = { label: 'Kimi', command: 'kimi', args: ['acp'], env: {} }
  const customProviders = { zed: { ...kimi, command: 'missing', fallback: { command: 'kimi', args: [] } }, kimi }
  const env = { PATH: root }
  expect(resolveAcpPreset('kimi', {}, env, customProviders).command).toBe('kimi')
  expect(detectAcpPresets(env, { platform: 'win32', customProviders }).slice(5)).toMatchObject([
    { preset: 'kimi', mode: 'acp', label: 'Kimi' }, { preset: 'zed', mode: 'cli_fallback' }])
})

it('resolves POSIX absolute, relative, PATH executable files and excludes directories', () => {
  const root = tempDirectory()
  const directory = path.join(root, 'bin')
  mkdirSync(directory)
  const executable = path.join(directory, 'tool')
  writeFileSync(executable, '')
  chmodSync(executable, 0o755)
  mkdirSync(path.join(directory, 'folder'))
  expect(resolveExecutable(executable, {}, { platform: 'linux' })).toBe(executable)
  expect(resolveExecutable('./tool', {}, { platform: 'linux', cwd: directory })).toBe(executable)
  const previousCwd = process.cwd()
  try {
    process.chdir(root)
    const env = { PATH: 'missing:bin' }
    expect(resolveExecutable('tool', env, { platform: 'linux' })).toBe(executable)
    expect(resolveExecutable('folder', env, { platform: 'linux' })).toBeNull()
  } finally {
    process.chdir(previousCwd)
  }
})

it.skipIf(process.platform === 'win32')('rejects a POSIX file without execute permission', () => {
  const executable = path.join(tempDirectory(), 'tool')
  writeFileSync(executable, '', { mode: 0o755 })
  chmodSync(executable, 0o644)
  expect(resolveExecutable(executable, {}, { platform: 'linux' })).toBeNull()
})

it('uses Windows Path key and PATHEXT without spawning', () => {
  const directory = tempDirectory()
  const emptyDir = tempDirectory()
  const batch = path.join(directory, 'tool.CMD')
  const codexPosix = path.join(directory, 'codex')
  const codexBatch = path.join(directory, 'codex.cmd')
  const dottedBatch = path.join(directory, 'my.tool.cmd')
  writeFileSync(batch, '')
  writeFileSync(codexPosix, '#!/bin/sh\n')
  writeFileSync(codexBatch, '@echo off\n')
  writeFileSync(dottedBatch, '@echo off\n')
  expect(resolveExecutable('tool', { Path: directory, pathext: '.EXE;.CMD' },
    { platform: 'win32', cwd: emptyDir })).toBe(batch)
  expect(resolveExecutable('codex', { Path: directory, PATHEXT: '.EXE;.CMD' },
    { platform: 'win32', cwd: emptyDir })).toBe(codexBatch)
  expect(resolveExecutable('my.tool', { Path: directory, PATHEXT: '.EXE;.CMD' },
    { platform: 'win32', cwd: emptyDir })).toBe(dottedBatch)
  expect(resolveExecutable('codex', { Path: emptyDir, PATH: directory, PATHEXT: '.EXE;.CMD' },
    { platform: 'win32', cwd: emptyDir })).toBe(codexBatch)
  expect(resolveExecutable('codex', {}, { platform: 'win32', cwd: directory })).toBeNull()
  expect(resolveExecutable('codex', { Path: `${emptyDir};` }, { platform: 'win32', cwd: directory })).toBeNull()
  expect(resolveExecutable('codex', {}, { platform: 'linux', cwd: directory })).toBeNull()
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
  const detected = detectAcpPresets({ PATH: '', HITCH_ACP_CLAUDE_CODE_CMD: native,
    HITCH_PTY_CODEX_CMD: codex, HITCH_ACP_GEMINI_CLI_ARGS: '[' }, { platform: 'linux' })
  expect(detected.map(item => item.preset)).toEqual(['antigravity', 'codex', 'claude-code', 'gemini-cli', 'dsh'])
  expect(detected.find(item => item.preset === 'codex')).toMatchObject({ mode: 'cli_fallback', source: 'env_override' })
  expect(detected.find(item => item.preset === 'claude-code')).toMatchObject({ mode: 'acp', source: 'env_override' })
  expect(detected.find(item => item.preset === 'gemini-cli')?.reason).toContain('invalid')
  expect(pickPreferredAcpPreset(detected)?.preset).toBe('claude-code')
  expect(pickPreferredAcpPreset(detected.filter(item => item.mode === 'unavailable'))).toBeNull()

  const overriddenUnavailable = detectAcpPresets({
    PATH: '',
    HITCH_ACP_CODEX_CMD: '/nonexistent/codex-acp',
    HITCH_ACP_CODEX_ARGS: '["--custom"]',
    HITCH_PTY_CODEX_CMD: '/nonexistent/codex',
  }, { platform: 'linux' })
  expect(overriddenUnavailable.find(item => item.preset === 'codex')).toMatchObject({
    mode: 'unavailable',
    available: false,
    command: '/nonexistent/codex-acp',
    args: ['--custom'],
    resolvedPath: null,
    source: 'env_override',
  })
})

it('wraps batch files and rejects shell injection characters while leaving executables direct', () => {
  const directory = tempDirectory()
  const batch = path.join(directory, 'tool (1) with space.cmd')
  const executable = path.join(directory, 'native.exe')
  writeFileSync(batch, '')
  writeFileSync(executable, '')
  const env = { PATH: directory, PATHEXT: '.EXE;.CMD', ComSpec: 'cmd.exe' }
  expect(resolveWindowsCommand('native', ['--expr', 'a & b'], env)).toEqual({
    command: executable, args: ['--expr', 'a & b'],
  })
  expect(() => resolveWindowsCommand('missing-tool', [], env)).toThrow(/ENOENT/)

  const resolved = resolveWindowsCommand('tool (1) with space', ['exec', '--profile', 'value with space', '--flag=a,b;c', '(group)', ''], env)
  expect(resolved).toEqual({
    command: 'cmd.exe',
    args: ['/d', '/s', '/c', `""${batch}" exec --profile "value with space" "--flag=a,b;c" "(group)" """`],
    windowsVerbatimArguments: true,
    commandLine: `cmd.exe /d /s /c ""${batch}" exec --profile "value with space" "--flag=a,b;c" "(group)" """`,
  })
  if (!resolved.windowsVerbatimArguments) throw new Error('Expected verbatim batch command')
  expect(resolved.commandLine).not.toContain('\\"')

  const spacedComSpec = resolveWindowsCommand('tool (1) with space', ['exec'], {
    ...env,
    ComSpec: 'C:\\Program Files\\cmd.exe',
  })
  expect(spacedComSpec).toEqual({
    command: 'C:\\Program Files\\cmd.exe',
    args: ['/d', '/s', '/c', `""${batch}" exec"`],
    windowsVerbatimArguments: true,
    commandLine: `"C:\\Program Files\\cmd.exe" /d /s /c ""${batch}" exec"`,
  })
  if (!spacedComSpec.windowsVerbatimArguments) throw new Error('Expected verbatim batch command')

  const jobName = 'Local\\hitch-test-job'
  const helper = 'C:\\Users\\My Name\\hitch\\packages\\core-drivers\\dist\\windows-job.exe'
  const jobLaunch = buildWindowsJobLaunch(helper, jobName, spacedComSpec)
  expect(jobLaunch).toEqual({
    command: helper,
    argv0: `"${helper}"`,
    args: [jobName, '"C:\\Program Files\\cmd.exe"', '/d', '/s', '/c', `""${batch}" exec"`],
    windowsVerbatimArguments: true,
  })
  // Mirrors libuv verbatim join and Job.cs Environment.CommandLine slice after " " + name + " ".
  const rawCommandLine = [jobLaunch.argv0 ?? jobLaunch.command, ...jobLaunch.args].join(' ')
  const marker = rawCommandLine.indexOf(` ${jobName} `)
  expect(marker).toBeGreaterThan(0)
  const forwardedCommandLine = rawCommandLine.slice(marker + jobName.length + 2)
  expect(forwardedCommandLine).toBe(spacedComSpec.commandLine)
  expect(forwardedCommandLine).not.toContain('\\"')

  const directJobLaunch = buildWindowsJobLaunch(helper, jobName, resolveWindowsCommand('native', ['--expr', 'a & b'], env))
  expect(directJobLaunch).toEqual({
    command: helper,
    args: [jobName, executable, '--expr', 'a & b'],
  })

  for (const character of ['&', '|', '<', '>', '^', '%', '!', '"', '\r', '\n', '\0']) {
    expect(() => resolveWindowsCommand(batch, [`bad${character}arg`], env)).toThrow(/Unsafe character/)
    const unsafePath = path.join(directory, `bad${character}.cmd`)
    expect(() => resolveWindowsCommand(unsafePath, [], env)).toThrow(/Unsafe character/)
  }
  expect(() => resolveWindowsCommand(batch, [], { ...env, ComSpec: 'cmd"bad.exe' })).toThrow(/Unsafe character/)
})

it.each(['&', '^', '%', '!'])('rejects a batch file resolved through a PATH directory containing %s', character => {
  const directory = path.join(tempDirectory(), `bin${character}tools`)
  mkdirSync(directory)
  const batch = path.join(directory, 'tool.cmd')
  writeFileSync(batch, '@echo off\r\n')
  const env = { PATH: directory, PATHEXT: '.EXE;.CMD', ComSpec: 'cmd.exe' }
  expect(resolveExecutable('tool', env, { platform: 'win32' })).toBe(batch)
  expect(() => resolveWindowsCommand('tool', [], env)).toThrow(/Unsafe character/)
})
