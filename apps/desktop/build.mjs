import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'tsup'

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Use Windows x64 and x64 Node.js')

const output = mkdtempSync(join(tmpdir(), 'Hitch Windows-'))
const resources = join(output, 'resources')
const daemon = join(resources, 'packages/daemon/dist')
const options = { windowsHide: true, timeout: 60000 }
try {
  await bundle()
  await smokeTest()
  const release = 'dist/Hitch-win-x64'
  mkdirSync(release, { recursive: true })
  execFileSync('tar.exe', ['-a', '-cf', release + '.zip', '-C', output, 'Hitch.exe', 'resources/node.exe',
    'resources/package.json', 'resources/apps', 'resources/packages', 'resources/vault'], options)
  execFileSync('tar.exe', ['-xf', release + '.zip', '-C', release], options)
  console.log('Windows desktop ready:', join(release, 'Hitch.exe'))
} finally {
  rmSync(output, { recursive: true, force: true, maxRetries: 3 })
}

async function bundle() {
  mkdirSync(resources, { recursive: true })
  execFileSync('dotnet', ['publish', 'apps/desktop/Hitch.csproj', '-c', 'Release', '-o', output],
    { ...options, timeout: 300000, stdio: 'inherit' })

  // Keep the CLI's optional Ink developer tools behind their dynamic import.
  for (const [entry, outDir] of [['packages/daemon/dist/cli.js', daemon], ['apps/cli/dist/bin.js', join(resources, 'apps/cli/dist')]]) {
    await build({
      entry: [entry], outDir, clean: true, format: ['esm'], target: 'node22', removeNodeProtocol: false,
      splitting: entry.startsWith('apps/cli/'),
      noExternal: [/^(?!react-devtools-core)/], external: ['react-devtools-core'],
      banner: { js: "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url); const __dirname = import.meta.dirname;" },
    })
  }
  copyFileSync('packages/core-drivers/dist/windows-job.exe', join(daemon, 'windows-job.exe'))
  cpSync('packages/core-blackboard/dist/migrations', join(daemon, 'migrations'), { recursive: true })
  cpSync('packages/core-blackboard/node_modules/better-sqlite3/prebuilds/win32-x64.node',
    join(daemon, '../prebuilds/win32-x64.node'))
  copyFileSync(process.execPath, join(resources, 'node.exe'))
  writeFileSync(join(resources, 'package.json'), '{"type":"module"}\n')
  cpSync('apps/web/dist', join(resources, 'apps/web/dist'), { recursive: true })

  // Package only the committed starter assets. Local vaults and runtime data stay outside the archive.
  const samples = execFileSync('git', ['archive', 'HEAD', 'vault/mcps.yaml', 'vault/roles', 'vault/playbooks',
    'vault/prompts', 'vault/skills'], options)
  execFileSync('tar.exe', ['-xf', '-', '-C', resources], { ...options, input: samples })
}

async function smokeTest() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))

  const env = { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), HITCH_PORT: String(port), HITCH_MAIN_DRIVER: 'pi' }
  const service = action => execFileSync(join(resources, 'node.exe'), ['apps/cli/dist/bin.js', 'daemon', action, '--json'],
    { ...options, cwd: resources, env, encoding: 'utf8' })
  const started = service('start')
  try {
    const base = 'http://127.0.0.1:' + port
    const health = await fetch(base + '/health', { signal: AbortSignal.timeout(5000) })
    assert.equal((await health.json()).pid, JSON.parse(started).pid)
    const page = await fetch(base, { signal: AbortSignal.timeout(5000) })
    assert.match(await page.text(), /<title>Hitch 工作台<\/title>/)
    console.log('Packaged daemon and Web startup passed')
  } finally {
    service('stop')
  }
}
