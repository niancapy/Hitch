import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { run } from '../src/commands.js'
import { assetName, checkForUpdate, loadUpdate, runUpdate } from '../src/update.js'

const cleanup: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true })
})

function asset(name: string, bytes = 'package') {
  return {
    name,
    browser_download_url: 'https://github.invalid/' + name,
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
  }
}

function releaseResponse(version: string, releaseAsset: ReturnType<typeof asset>) {
  return Response.json({ tag_name: version, html_url: 'https://github.invalid/release', assets: [releaseAsset] })
}

it('selects the current platform asset', () => {
  expect(assetName('desktop', 'win32', 'x64')).toBe('Hitch-Desktop-Setup-win-x64.exe')
  expect(() => assetName('desktop', 'linux', 'x64')).toThrow('不支持')
  expect(assetName('cli', 'win32', 'x64')).toBe('Hitch-CLI-Setup-win-x64.exe')
  expect(assetName('cli', 'linux', 'x64')).toBe('Hitch-CLI-linux-x64.tar.gz')
  expect(() => assetName('cli', 'darwin', 'x64')).toThrow('不支持')
})

it.each([
  ['desktop', 'v0.3.2', 'v0.3.1', true],
  ['desktop', 'v0.3.2', undefined, true],
  ['desktop', 'v0.3.2', '0.3.2', false],
  ['desktop', 'v0.3.2', 'v0.3.3', false],
  ['desktop', 'v0.3.3', 'v0.3.1', false],
  ['desktop', 'v0.3.1', 'v0.3.3', false],
  ['cli', 'v0.3.2', 'v0.3.1', false],
] as const)('checks Windows %s %s with server %s', async (component, current, serverVersion, available) => {
  const root = mkdtempSync(join(tmpdir(), 'hitch-update-test-'))
  cleanup.push(root)
  mkdirSync(join(root, component))
  writeFileSync(join(root, component, 'version.json'), JSON.stringify({ version: current }))
  if (serverVersion) {
    mkdirSync(join(root, 'server'))
    writeFileSync(join(root, 'server/version.json'), JSON.stringify({ version: serverVersion }))
  }
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(releaseResponse('v0.3.2', asset(assetName(component, 'win32', 'x64'))))
  const info = await checkForUpdate(join(root, 'server'), component, { env: {}, platform: 'win32', arch: 'x64', fetch })
  expect(info).toMatchObject({ current, latest: 'v0.3.2', available })
})

it('only reports a missing Desktop installer when the release is newer', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    releaseResponse('v0.3.1', asset('Hitch-CLI-Setup-win-x64.exe')))
  const check = (version: string) => checkForUpdate('server', 'desktop', {
    env: { HITCH_VERSION: version }, platform: 'win32', arch: 'x64', fetch,
  })
  await expect(check('v0.3.2')).resolves.toMatchObject({ available: false })
  await expect(check('v0.3.0')).rejects.toThrow('Hitch-Desktop-Setup-win-x64.exe')
})

it.each([403, 404])('uses the signed-in GitHub CLI for a restricted release (HTTP %i) and pins the download', async status => {
  const root = mkdtempSync(join(tmpdir(), 'hitch-update-test-'))
  cleanup.push(root)
  const file = 'Hitch-Desktop-Setup-win-x64.exe'
  const release = await releaseResponse('v0.3.2', asset(file)).text()
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(null, { status }))
  const github = vi.fn(async (args: string[]) => {
    if (args[0] === 'api') return release
    writeFileSync(join(root, file), 'package')
    return ''
  })
  const update = await loadUpdate(join(root, 'server'), 'desktop', {
    env: { HITCH_VERSION: 'v0.3.1' }, platform: 'win32', arch: 'x64', fetch, github,
  })
  expect(update.info).toMatchObject({ available: true, latest: 'v0.3.2', asset: file })
  expect(github).toHaveBeenCalledExactlyOnceWith(['api', 'repos/niancapy/Hitch/releases/latest'])
  const archive = await update.download(root)
  expect(github).toHaveBeenLastCalledWith(['release', 'download', 'v0.3.2', '--repo', 'niancapy/Hitch',
    '--pattern', file, '--output', archive])
  expect(readFileSync(archive, 'utf8')).toBe('package')
  expect(fetch).toHaveBeenCalledOnce()
})

it('rejects a corrupt authenticated download before starting setup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hitch-update-test-'))
  cleanup.push(root)
  const file = 'Hitch-Desktop-Setup-win-x64.exe'
  const update = await loadUpdate(join(root, 'server'), 'desktop', {
    env: { HITCH_VERSION: 'v0.3.1' }, platform: 'win32', arch: 'x64',
    fetch: async () => new Response(null, { status: 404 }),
    github: async args => {
      if (args[0] === 'api') return releaseResponse('v0.3.2', asset(file)).text()
      writeFileSync(join(root, file), 'damaged')
      return ''
    },
  })
  await expect(update.download(root)).rejects.toThrow('SHA-256')
})

it('reads HITCH_VERSION before the bundled version file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hitch-update-test-'))
  cleanup.push(root)
  writeFileSync(join(root, 'version.json'), JSON.stringify({ version: '0.1.0' }))
  const releaseAsset = asset('Hitch-CLI-Setup-win-x64.exe')
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(releaseResponse('v0.3.1', releaseAsset))
  const info = await checkForUpdate(join(root, 'server'), 'cli', {
    env: { HITCH_VERSION: '0.3.0' }, platform: 'win32', arch: 'x64', fetch,
  })
  expect(info).toMatchObject({ current: '0.3.0', latest: 'v0.3.1', available: true })
})

it('checks without downloading or installing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hitch-update-test-'))
  cleanup.push(root)
  const releaseAsset = asset('Hitch-CLI-Setup-win-x64.exe')
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(releaseResponse('v0.3.1', releaseAsset))
  const output = new PassThrough()
  const write = vi.spyOn(output, 'write')
  const result = await runUpdate({ serverDir: join(root, 'server'), component: 'cli', check: true, yes: false, restart: false,
    json: true, env: { HITCH_VERSION: '0.3.0', HITCH_SERVER_DIR: join(root, 'server') }, platform: 'win32', arch: 'x64', fetch, output })
  expect(result.available).toBe(true)
  expect(fetch).toHaveBeenCalledOnce()
  expect(write).toHaveBeenCalledWith(expect.stringContaining('"available":true'))
})

it('routes hitch update --check without starting the daemon', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hitch-update-test-'))
  cleanup.push(root)
  vi.stubEnv('HITCH_VERSION', '0.3.0')
  const releaseAsset = asset(process.platform === 'linux' ? 'Hitch-CLI-linux-x64.tar.gz' : 'Hitch-CLI-Setup-win-x64.exe')
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(releaseResponse('v0.3.1', releaseAsset))
  const output = new PassThrough()
  const write = vi.spyOn(output, 'write')
  await run(['--json', 'update', '--check'], root, Readable.from([]), output as unknown as NodeJS.WriteStream)
  expect(fetch).toHaveBeenCalledOnce()
  expect(write).toHaveBeenCalledWith(expect.stringContaining('"available":true'))
})

it.each([
  ['cli', 'Hitch-CLI-Setup-win-x64.exe'],
  ['server', 'Hitch-Server-Setup-win-x64.exe'],
] as const)('delegates %s shutdown to Windows Setup after verifying the digest', async (component, name) => {
  const root = mkdtempSync(join(tmpdir(), 'hitch-update-test-'))
  cleanup.push(root)
  const releaseAsset = asset(name)
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(releaseResponse('v0.3.1', releaseAsset))
    .mockResolvedValueOnce(new Response('package'))
  const runProcess = vi.fn(async () => {})
  const restartProcess = vi.fn()
  const stopService = vi.fn(async () => {})
  const result = await runUpdate({ serverDir: join(root, 'server'), component, check: false, yes: true, restart: true, json: false,
    env: { HITCH_VERSION: '0.3.0', HITCH_SERVER_DIR: join(root, 'server') }, platform: 'win32', arch: 'x64', fetch,
    stopService, runProcess, restartProcess })
  expect(result).toMatchObject({ updated: true, component, asset: name })
  expect(stopService).not.toHaveBeenCalled()
  expect(runProcess).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(name), ['--silent', '--dir', root], root)
  expect(restartProcess).toHaveBeenCalledOnce()
})

it('extracts the Linux package and executes install.sh', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hitch-update-test-'))
  cleanup.push(root)
  const releaseAsset = asset('Hitch-CLI-linux-x64.tar.gz')
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(releaseResponse('v0.3.1', releaseAsset))
    .mockResolvedValueOnce(new Response('package'))
  const calls: [string, string[], string][] = []
  const stopService = vi.fn(async () => {})
  const runProcess = vi.fn(async (command: string, args: string[], cwd: string) => {
    calls.push([command, args, cwd])
    if (command === 'tar') writeFileSync(join(args[3]!, 'install.sh'), '#!/bin/sh')
  })
  await runUpdate({ serverDir: join(root, 'server'), component: 'cli', check: false, yes: true, restart: false, json: false,
    env: { HITCH_VERSION: '0.3.0', HITCH_SERVER_DIR: join(root, 'server') }, platform: 'linux', arch: 'x64', fetch,
    stopService, runProcess })
  expect(stopService).toHaveBeenCalledExactlyOnceWith(join(root, 'server'), expect.objectContaining({ HITCH_VERSION: '0.3.0' }))
  expect(stopService).toHaveBeenCalledBefore(runProcess)
  expect(calls[0]![0]).toBe('tar')
  expect(calls[1]![0]).toBe('sh')
  expect(calls[1]![1]).toEqual([expect.stringContaining('install.sh'), '--dir', root])
})

it('rejects a package whose digest does not match', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hitch-update-test-'))
  cleanup.push(root)
  const releaseAsset = { ...asset('Hitch-CLI-Setup-win-x64.exe'), digest: 'sha256:' + '0'.repeat(64) }
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(releaseResponse('v0.3.1', releaseAsset))
    .mockResolvedValueOnce(new Response('package'))
  const runProcess = vi.fn(async () => {})
  await expect(runUpdate({ serverDir: join(root, 'server'), component: 'cli', check: false, yes: true, restart: false, json: false,
    env: { HITCH_VERSION: '0.3.0', HITCH_SERVER_DIR: join(root, 'server') }, platform: 'win32', arch: 'x64', fetch,
    stopService: async () => {}, runProcess })).rejects.toThrow('SHA-256')
  expect(runProcess).not.toHaveBeenCalled()
})
