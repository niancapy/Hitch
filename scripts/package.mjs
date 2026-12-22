import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'tsup'

const platform = process.argv[2]
if (process.arch !== 'x64' || !['linux', 'win32'].includes(platform) ||
    (platform === 'win32' && process.platform !== 'win32')) throw new Error('Build for win32 on Windows x64 or linux on x64')
const windows = platform === 'win32'
const releaseNode = '26.15.1'
if (windows) {
  if (Number(process.versions.node.split('.')[0]) < 26) {
    throw new Error(`Windows packaging requires Node.js >= 26, found ${process.version}`)
  }
  if (process.versions.node.localeCompare(releaseNode, 'en', { numeric: true }) < 0) {
    console.warn(`Bundling local Node.js ${process.version}. Use v${releaseNode} or newer for releases.`)
  }
}
const version = process.env.HITCH_VERSION ?? '0.0.0-dev'
const work = mkdtempSync(join(tmpdir(), 'Hitch package-'))
const root = join(work, 'Hitch')
const server = join(root, 'server')
const daemon = join(server, 'packages/daemon/dist')
const node = join(server, windows ? 'node.exe' : 'node')
const options = { windowsHide: true, timeout: 60000 }
const publish = { ...options, timeout: 300000, stdio: 'inherit' }

try {
  mkdirSync('dist', { recursive: true })
  await bundle({ service: 'apps/cli/src/service-bin.ts' }, server)
  await bundle({ cli: 'packages/daemon/dist/cli.js' }, daemon)
  await bundle({ bin: 'apps/cli/src/bin.ts' }, join(root, 'cli'))
  cpSync('packages/core-blackboard/dist/migrations', join(daemon, 'migrations'), { recursive: true })
  const native = platform + '-x64.node'
  cpSync(join('packages/core-blackboard/node_modules/better-sqlite3/prebuilds', native), join(daemon, '../prebuilds', native))
  cpSync('apps/web/dist', join(server, 'apps/web/dist'), { recursive: true })
  writeFileSync(join(server, 'version.json'), JSON.stringify({
    version,
    commit: process.env.HITCH_COMMIT ?? '',
  }) + '\n')
  copyFileSync(join(server, 'version.json'), join(root, 'cli/version.json'))
  if (windows) copyFileSync('packages/core-drivers/dist/windows-job.exe', join(daemon, 'windows-job.exe'))

  // Only committed starter assets belong in an installer.
  const samples = execFileSync('git', ['archive', 'HEAD', 'vault/mcps.yaml', 'vault/roles', 'vault/playbooks',
    'vault/prompts', 'vault/skills'], options)
  execFileSync('tar', ['-xf', '-', '-C', server], { ...options, input: samples })
  if (windows) copyFileSync(process.execPath, node)
  else linuxRuntime()
  if (platform === process.platform) await smokeTest()
  if (windows) await packageWindows()
  else packageLinux()
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 })
}

async function bundle(entry, outDir) {
  await build({
    entry, outDir, clean: true, format: ['esm'], target: 'node26', removeNodeProtocol: false,
    // The TUI imports Ink lazily, including optional React developer tools.
    splitting: 'bin' in entry, noExternal: [/^(?!react-devtools-core)/], external: ['react-devtools-core'],
    banner: { js: "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url); const __dirname = import.meta.dirname;" },
  })
  writeFileSync(join(outDir, 'package.json'), '{"type":"module"}\n')
}

async function packageWindows() {
  const desktop = join(root, 'desktop')
  const versionProperty = '-p:Version=' + version.replace(/^v/, '')
  await bundle({ 'ssh-bridge': 'apps/cli/src/ssh-bridge.ts', update: 'apps/cli/src/desktop-update.ts' }, desktop)
  copyFileSync(join(server, 'version.json'), join(desktop, 'version.json'))
  // Wait for both publishers on failure too, before removing their working directory.
  const errors = await Promise.all([
    ['publish', 'apps/desktop/Hitch.csproj', '-c', 'Release', '-o', desktop, versionProperty],
    ['publish', 'apps/installer/HitchSetup.csproj', '-c', 'Release', '-o', root, versionProperty, '-p:HitchUninstallerOnly=true'],
  ].map(args => new Promise(resolve => {
    const child = execFile('dotnet', args, publish, resolve)
    child.stdout.pipe(process.stdout)
    child.stderr.pipe(process.stderr)
  })))
  const failure = errors.find(Boolean)
  if (failure) throw failure
  mkdirSync('dist/Hitch', { recursive: true })
  copyFileSync(join(root, 'Uninstall.exe'), 'dist/Hitch/Uninstall.exe')
  for (const name of ['Server', 'CLI', 'Desktop']) {
    const component = name.toLowerCase()
    const payload = join(work, component + '.zip')
    const dirs = component === 'server' ? ['server'] : ['server', component]
    execFileSync('tar', ['-a', '-cf', payload, '--options', 'zip:compression-level=1', '-C', root, ...dirs, 'Uninstall.exe'], options)
    const out = join(work, component)
    execFileSync('dotnet', ['publish', 'apps/installer/HitchSetup.csproj', '-c', 'Release', '-o', out, versionProperty,
      '-p:PayloadPath=' + payload, '-p:HitchComponent=' + component], publish)
    const file = 'dist/Hitch-' + name + '-Setup-win-x64.exe'
    copyFileSync(join(out, 'HitchSetup.exe'), file)
    console.log(file)
    const dest = join('dist/Hitch', component)
    rmSync(dest, { recursive: true, force: true, maxRetries: 3 })
    cpSync(join(root, component), dest, { recursive: true })
  }
}

function linuxRuntime() {
  const name = `node-v${releaseNode}-linux-x64`
  const archive = join(work, name + '.tar.xz')
  execFileSync('curl', ['-fsSL', '--retry', '2', '-o', archive, `https://nodejs.org/dist/v${releaseNode}/${name}.tar.xz`], publish)
  assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'),
    '382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae', 'Unexpected Linux Node.js checksum')
  execFileSync('tar', ['-xJf', archive, '-C', work, name + '/bin/node', name + '/LICENSE'], options)
  copyFileSync(join(work, name, 'bin/node'), node)
  copyFileSync(join(work, name, 'LICENSE'), join(server, 'LICENSE'))
}

function packageLinux() {
  const launcher = `#!/bin/sh
set -eu
root=$(dirname "$(dirname "$(realpath "$0")")")
export HITCH_SERVER_DIR="$root/server"
exec "$HITCH_SERVER_DIR/node"`
  writeFileSync(join(server, 'hitch-server'), launcher.replace('export HITCH_SERVER_DIR', 'export HITCH_COMPONENT=server\nexport HITCH_INSTALL_ROOT="$root"\nexport HITCH_SERVER_DIR') + ' "$HITCH_SERVER_DIR/service.js" "$@"\n', { mode: 0o755 })
  writeFileSync(join(root, 'cli/hitch'), launcher.replace('export HITCH_SERVER_DIR', 'export HITCH_COMPONENT=cli\nexport HITCH_INSTALL_ROOT="$root"\nexport HITCH_SERVER_DIR') + ' "$root/cli/bin.js" "$@"\n', { mode: 0o755 })
  writeFileSync(join(root, 'install.sh'), readFileSync('scripts/install-linux.sh', 'utf8').replaceAll('\r\n', '\n'), { mode: 0o755 })
  for (const name of ['Server', 'CLI']) {
    const file = 'dist/Hitch-' + name + '-linux-x64.tar.gz'
    const dirs = name === 'Server' ? ['server'] : ['server', 'cli']
    execFileSync('tar', ['-czf', file, '-C', root, 'install.sh', ...dirs], options)
    console.log(file)
  }
}

async function smokeTest() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  const env = { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), HITCH_PORT: String(port), HITCH_MAIN_DRIVER: 'pi',
    HITCH_DATA_DIR: join(work, 'data'), HITCH_SERVER_DIR: server }
  const invoke = (...args) => execFileSync(node, args, { ...options, cwd: work, env, encoding: 'utf8' })
  const service = action => JSON.parse(invoke(join(server, 'service.js'), action, '--json'))
  const started = service('ensure')
  try {
    assert.equal(started.status, 'started')
    assert.equal(service('ensure').pid, started.pid)
    for (const command of ['tasks', 'board', 'bots'])
      assert.deepEqual(JSON.parse(invoke(join(root, 'cli/bin.js'), command, '--json')), [])
    const page = await fetch('http://127.0.0.1:' + port, { signal: AbortSignal.timeout(5000) })
    assert.match(await page.text(), /<title>Hitch 工作台<\/title>/)
    console.log('Packaged service, CLI and Web startup passed')
  } finally {
    service('stop')
  }
}
