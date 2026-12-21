import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { run } from '../src/commands.js'
import { assetName, checkForUpdate, runUpdate } from '../src/update.js'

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
  expect(assetName('cli', 'win32', 'x64')).toBe('Hitch-CLI-Setup-win-x64.exe')
  expect(assetName('cli', 'linux', 'x64')).toBe('Hitch-CLI-linux-x64.tar.gz')
  expect(() => assetName('cli', 'darwin', 'x64')).toThrow('不支持')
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

it('verifies the digest and runs the Windows setup package', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hitch-update-test-'))
  cleanup.push(root)
  const releaseAsset = asset('Hitch-CLI-Setup-win-x64.exe')
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(releaseResponse('v0.3.1', releaseAsset))
    .mockResolvedValueOnce(new Response('package'))
  const runProcess = vi.fn(async () => {})
  const restartProcess = vi.fn()
  await runUpdate({ serverDir: join(root, 'server'), component: 'cli', check: false, yes: true, restart: true, json: false,
    env: { HITCH_VERSION: '0.3.0', HITCH_SERVER_DIR: join(root, 'server') }, platform: 'win32', arch: 'x64', fetch,
    stopService: async () => {}, runProcess, restartProcess })
  expect(runProcess).toHaveBeenCalledWith(expect.stringContaining('Hitch-CLI-Setup-win-x64.exe'), ['--silent', '--dir', root], root)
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
  const runProcess = vi.fn(async (command: string, args: string[], cwd: string) => {
    calls.push([command, args, cwd])
    if (command === 'tar') writeFileSync(join(args[3]!, 'install.sh'), '#!/bin/sh')
  })
  await runUpdate({ serverDir: join(root, 'server'), component: 'cli', check: false, yes: true, restart: false, json: false,
    env: { HITCH_VERSION: '0.3.0', HITCH_SERVER_DIR: join(root, 'server') }, platform: 'linux', arch: 'x64', fetch,
    stopService: async () => {}, runProcess })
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
