import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const work = mkdtempSync(join(tmpdir(), 'Hitch setup-'))
const root = join(work, 'install here')
const data = join(work, 'data')
const server = join(root, 'server')
const options = { cwd: work, encoding: 'utf8', windowsHide: true, timeout: 90000 }
const run = promisify(execFile)
const env = { ...process.env, HITCH_DATA_DIR: data, HITCH_PORT: '17543' }
const install = (component, dir = root, flags = {}) => run(join(work, component, 'HitchSetup.exe'),
  ['--silent', '--dir', dir], { ...options, env: { ...env, ...flags } })
const command = (dir, ...args) => JSON.parse(execFileSync('cmd.exe', ['/d', '/c', ...args], {
  ...options, env: { ...env, PATH: join(dir, 'bin') + ';' + process.env.PATH },
}))

function publish(component) {
  const source = join(work, 'source')
  const zip = join(work, 'payload.zip')
  const output = join(work, component)
  const entries = ['server']
  if (component !== 'server') entries.push(component)
  execFileSync('tar.exe', ['-a', '-cf', zip, '-C', source, ...entries], options)
  utimesSync(zip, 1, 1)
  execFileSync('dotnet', ['publish', join(import.meta.dirname, 'HitchSetup.csproj'), '-c', 'Release', '-o', output,
    '--artifacts-path', join(work, 'artifacts'), '-p:PayloadPath=' + zip, '-p:HitchComponent=' + component],
  { ...options, timeout: 240000, stdio: 'inherit' })
  assert.deepEqual(readdirSync(output), ['HitchSetup.exe'])
}

try {
  mkdirSync(data)
  const source = join(work, 'source')
  for (const part of ['cli', 'desktop', 'server/packages/daemon/dist', 'server/apps/web/dist/assets', 'server/vault/roles'])
    mkdirSync(join(source, part), { recursive: true })
  copyFileSync(process.execPath, join(source, 'server/node.exe'))
  writeFileSync(join(source, 'server/packages/daemon/dist/cli.js'), [
    "const fs = require('node:fs'), stop = process.env.HITCH_DATA_DIR + '/stop'",
    "const timer = setInterval(() => { if (fs.existsSync(stop)) clearInterval(timer) }, 50)",
    "setTimeout(() => process.exit(1), 15000).unref()",
  ].join('\n'))
  writeFileSync(join(source, 'server/apps/web/dist/index.html'), 'fixture')
  writeFileSync(join(source, 'server/apps/web/dist/assets/app.js'), 'web bundle')
  writeFileSync(join(source, 'server/vault/mcps.yaml'), 'starter registry')
  writeFileSync(join(source, 'server/vault/roles/main.yaml'), 'starter role')
  writeFileSync(join(source, 'server/service.js'), [
    "const fs = require('node:fs'), log = process.env.HITCH_DATA_DIR + '/calls'",
    "if (process.env.FAIL_ENSURE) process.exit(7)",
    "if (process.env.HANG_ENSURE) setInterval(() => {}, 1000)",
    "const status = fs.existsSync(log) ? 'reused' : 'started'",
    "if (status === 'started') {",
    "  const daemon = require('node:child_process').spawn(process.execPath, ['packages/daemon/dist/cli.js'],",
    "    { detached: true, windowsHide: true, stdio: 'ignore' })",
    "  fs.writeFileSync(log + '.pid', String(daemon.pid))",
    "  daemon.unref()",
    "}",
    "fs.appendFileSync(log, process.argv.slice(2).join(' ') + '\\n')",
    "console.log(JSON.stringify({ status, port: Number(process.env.HITCH_PORT) }))",
  ].join('\n'))
  writeFileSync(join(source, 'desktop/Hitch.exe'), 'desktop')
  writeFileSync(join(source, 'cli/bin.js'), 'throw Error("Stale payload")')
  for (const component of ['server', 'desktop', 'cli']) publish(component)
  writeFileSync(join(source, 'cli/bin.js'), 'console.log(JSON.stringify([process.env.HITCH_SERVER_DIR, ...process.argv.slice(2)]))')
  publish('cli')

  let pid
  try {
    await install('server')
    // The execFile callback must arrive while the detached daemon still holds node.exe open.
    pid = Number(readFileSync(join(data, 'calls.pid'), 'utf8'))
    assert.equal(process.kill(pid, 0), true)
    assert.deepEqual(readdirSync(root).sort(), ['bin', 'server'])
    assert.deepEqual(readdirSync(join(root, 'bin')), ['hitch-server.cmd'])
    const personal = join(data, 'user-data')
    writeFileSync(personal, 'keep')
    const registry = join(server, 'vault/mcps.yaml')
    const role = join(server, 'vault/roles/main.yaml')
    assert.equal(readFileSync(role, 'utf8'), 'starter role')
    writeFileSync(role, 'my role')
    rmSync(registry)
    const node = join(server, 'node.exe')
    const original = statSync(node)
    await install('server')
    assert.equal(readFileSync(role, 'utf8'), 'my role')
    assert.equal(readFileSync(registry, 'utf8'), 'starter registry')
    writeFileSync(registry, 'my registry')
    await install('server', root, { HITCH_VAULT_DIR: './vault' })
    assert.equal(readFileSync(registry, 'utf8'), 'my registry')
    assert.equal(readFileSync(role, 'utf8'), 'my role')
    assert.equal(process.kill(pid, 0), true)
    assert.equal(statSync(node).ino, original.ino)
    assert.equal(readFileSync(personal, 'utf8'), 'keep')
  } finally {
    writeFileSync(join(data, 'stop'), '')
    // Even an early assertion failure must let the fixture release node.exe before cleanup.
    const deadline = Date.now() + 5000
    try {
      while (pid && process.kill(pid, 0)) {
        if (Date.now() >= deadline) throw new Error('Fixture daemon did not exit')
        await delay(50)
      }
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  const script = join(server, 'service.js')
  const existing = readFileSync(script, 'utf8') + '\n// installed version'
  writeFileSync(script, existing)
  const index = join(server, 'apps/web/dist/index.html')
  const asset = join(server, 'apps/web/dist/assets/app.js')
  writeFileSync(index, 'installed web')
  await Promise.all([install('desktop'), install('cli')])
  assert.equal(readFileSync(script, 'utf8'), existing)
  assert.equal(readFileSync(index, 'utf8'), 'installed web')
  assert.equal(readFileSync(join(root, 'desktop/Hitch.exe'), 'utf8'), 'desktop')
  assert.equal(readFileSync(join(data, 'calls'), 'utf8'), 'ensure\n'.repeat(5))
  assert.deepEqual(command(root, 'hitch', 'run', 'two words'), [server, 'run', 'two words'])
  assert.deepEqual(command(root, 'hitch-server', 'status', '--json'), { status: 'reused', port: 17543 })
  assert.match(readFileSync(join(data, 'calls'), 'utf8'), /status --json\n$/)

  for (const component of ['desktop', 'cli']) {
    rmSync(index)
    rmSync(asset)
    await install(component)
    assert.equal(readFileSync(index, 'utf8'), 'fixture')
    assert.equal(readFileSync(asset, 'utf8'), 'web bundle')
    assert.equal(readFileSync(script, 'utf8'), existing)
    assert.equal(readFileSync(join(server, 'vault/roles/main.yaml'), 'utf8'), 'my role')

    const isolated = join(work, 'fresh ' + component)
    await install(component, isolated)
    assert.deepEqual(command(isolated, 'hitch-server', 'status'), { status: 'reused', port: 17543 })
    assert.equal(existsSync(join(isolated, 'bin/hitch.cmd')), component === 'cli')
    assert.equal(existsSync(join(isolated, 'desktop/Hitch.exe')), component === 'desktop')
  }
  const failed = join(work, 'failed')
  await assert.rejects(install('desktop', failed, { FAIL_ENSURE: '1' }), { code: 1 })
  assert.deepEqual(readdirSync(failed), [])
  const previous = join(root, 'cli/bin.js')
  writeFileSync(previous, 'previous')
  rmSync(index)
  writeFileSync(asset, 'previous bundle')
  await assert.rejects(install('cli', root, { FAIL_ENSURE: '1' }), { code: 1 })
  assert.equal(existsSync(index), false)
  assert.equal(readFileSync(asset, 'utf8'), 'previous bundle')
  assert.equal(readFileSync(previous, 'utf8'), 'previous')
  assert.equal(readFileSync(script, 'utf8'), existing)
  assert.deepEqual(readdirSync(root).sort(), ['bin', 'cli', 'desktop', 'server'])
  if (process.argv.includes('--timeout')) {
    await assert.rejects(install('cli', root, { HANG_ENSURE: '1' }), { code: 1 })
    assert.equal(readFileSync(previous, 'utf8'), 'previous')
  }
  console.log('Hitch Windows installer checks passed')
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 })
}
