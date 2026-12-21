import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'

const { values } = parseArgs({ options: { 'desktop-setup': { type: 'string' }, timeout: { type: 'boolean' } } })
const work = mkdtempSync(join(tmpdir(), 'Hitch setup-'))
const root = join(work, 'install here')
const data = join(work, 'data')
const server = join(root, 'server')
const calls = join(data, 'calls')
const options = { cwd: work, encoding: 'utf8', windowsHide: true, timeout: 90000 }
const run = promisify(execFile)
const env = { ...process.env, HITCH_DATA_DIR: data, HITCH_PORT: '17543' }
const install = (component, dir = root, flags = {}) => run(join(work, component, 'HitchSetup.exe'),
  ['--silent', '--dir', dir], { ...options, env: { ...env, ...flags } })
const command = (dir, ...args) => JSON.parse(execFileSync('cmd.exe', ['/d', '/c', ...args], {
  ...options, env: { ...env, PATH: join(dir, 'bin') + ';' + process.env.PATH },
}))

async function checkDesktop(setup) {
  assert.ok(statSync(setup).isFile(), 'Expected a Desktop installer file: ' + setup)
  const dir = join(work, 'real desktop')
  const desktopData = join(work, 'desktop data')
  const node = join(dir, 'server/node.exe')
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  const isolated = { ...options, env: {
    SystemRoot: process.env.SystemRoot, TEMP: work, TMP: work,
    HITCH_DATA_DIR: desktopData, HITCH_PORT: String(port), HITCH_MAIN_DRIVER: 'pi',
  } }
  const service = action => JSON.parse(execFileSync(node, [join(dir, 'server/service.js'), action, '--json'], isolated))
  try {
    await run(setup, ['--silent', '--dir', dir], isolated)
    const health = service('status')
    assert.equal(health.status, 'ok')
    assert.equal(health.port, port)
    assert.ok(health.pid > 0)
    assert.equal(health.localPid, health.pid)

    // Inspect the x64 single-file app without opening WinForms or WebView2.
    const exe = readFileSync(join(dir, 'desktop/Hitch.exe'))
    assert.equal(exe.toString('latin1', 0, 2), 'MZ')
    const pe = exe.readUInt32LE(0x3c)
    assert.equal(exe.toString('latin1', pe, pe + 4), 'PE\0\0')
    assert.equal(exe.readUInt16LE(pe + 4), 0x8664)
    assert.ok(exe.includes('Hitch.dll') && exe.includes('Microsoft.Web.WebView2.WinForms.dll'))
    await assert.rejects(run(node, [join(dir, 'desktop/ssh-bridge.js')], isolated), {
      code: 1, stderr: /Expected --ssh \[user@\]host/,
    })
    const version = readFileSync(join(dir, 'desktop/version.json'), 'utf8')
    assert.equal(version, readFileSync(join(dir, 'server/version.json'), 'utf8'))
    const check = `
      globalThis.fetch = async () => Response.json({
        tag_name: 'v999.0.0', html_url: 'https://test.invalid/release',
        assets: [{ name: 'Hitch-Desktop-Setup-win-x64.exe', browser_download_url: 'https://test.invalid/desktop' }]
      })
      await import('./update.js')
    `
    const info = JSON.parse(execFileSync(node, ['--input-type=module', '-e', check], {
      ...isolated, cwd: join(dir, 'desktop'), input: 'cancel\n',
    }))
    assert.equal(info.current, JSON.parse(version).version)
    assert.equal(info.component, 'desktop')
    assert.equal(info.available, true)
    assert.equal(service('status').pid, health.pid)
  } finally {
    if (existsSync(join(desktopData, 'runtime/daemon.pid'))) service('stop')
  }
  console.log('Hitch Desktop installer checks passed')
}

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

async function stopFixture() {
  if (!existsSync(calls + '.pid')) return
  const pid = Number(readFileSync(calls + '.pid', 'utf8'))
  const stop = join(data, 'stop')
  writeFileSync(stop, '')
  const deadline = Date.now() + 5000
  try {
    while (process.kill(pid, 0)) {
      if (Date.now() >= deadline) throw new Error('Fixture daemon did not exit')
      await delay(50)
    }
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
  rmSync(calls + '.pid')
  rmSync(stop)
}

try {
  if (values['desktop-setup'] !== undefined) await checkDesktop(resolve(values['desktop-setup']))
  mkdirSync(data)
  const source = join(work, 'source')
  for (const part of ['cli', 'desktop', 'server/packages/daemon/dist', 'server/apps/web/dist/assets', 'server/vault/roles'])
    mkdirSync(join(source, part), { recursive: true })
  copyFileSync(process.execPath, join(source, 'server/node.exe'))
  writeFileSync(join(source, 'server/packages/daemon/dist/cli.js'), [
    "const fs = require('node:fs'), stop = process.env.HITCH_DATA_DIR + '/stop'",
    "const timer = setInterval(() => { if (fs.existsSync(stop)) clearInterval(timer) }, 50)",
    "setTimeout(() => process.exit(1), 45000).unref()",
  ].join('\n'))
  writeFileSync(join(source, 'server/apps/web/dist/index.html'), 'fixture')
  writeFileSync(join(source, 'server/apps/web/dist/assets/app.js'), 'web bundle')
  writeFileSync(join(source, 'server/vault/mcps.yaml'), 'starter registry')
  writeFileSync(join(source, 'server/vault/roles/main.yaml'), 'starter role')
  writeFileSync(join(source, 'server/service.js'), [
    "const fs = require('node:fs'), log = process.env.HITCH_DATA_DIR + '/calls'",
    "const port = Number(process.env.HITCH_PORT || 7421)",
    "const localPid = fs.existsSync(log + '.pid') ? Number(fs.readFileSync(log + '.pid')) : null",
    "const pid = Number(process.env.EXTERNAL_PID) || localPid",
    "fs.appendFileSync(log, process.argv.slice(2).join(' ') + '\\n')",
    "const checking = process.argv[2] === 'check-upgrade'",
    "if (checking || process.argv[2] === 'status') {",
    "  if (checking && process.env.FAIL_CHECK) { console.error('模拟检查失败'); process.exit(1) }",
    "  if (checking && !pid) { console.log(JSON.stringify({ status: 'stopped' })); return }",
    "  if (!pid) { console.error('No Hitch service listening on port ' + port); process.exit(1) }",
    "  console.log(JSON.stringify({ status: 'ok', pid, port, localPid, pendingApprovals: 0 }))",
    "  return",
    "}",
    "if (process.argv[2] !== 'ensure' && !(process.argv[2] === 'start' && !pid)) throw Error('Unexpected service command')",
    "if (process.env.FAIL_ENSURE) process.exit(7)",
    "if (process.env.HANG_ENSURE) setInterval(() => {}, 1000)",
    "const status = pid ? 'reused' : 'started'",
    "if (status === 'started') {",
    "  const daemon = require('node:child_process').spawn(process.execPath, ['packages/daemon/dist/cli.js'],",
    "    { detached: true, windowsHide: true, stdio: 'ignore' })",
    "  fs.writeFileSync(log + '.pid', String(daemon.pid))",
    "  daemon.unref()",
    "}",
    "console.log(JSON.stringify({ status, port, pid: pid || Number(fs.readFileSync(log + '.pid')) }))",
  ].join('\n'))
  writeFileSync(join(source, 'desktop/Hitch.exe'), 'desktop')
  writeFileSync(join(source, 'cli/bin.js'), 'throw Error("Stale payload")')
  for (const component of ['server', 'desktop', 'cli']) publish(component)
  writeFileSync(join(source, 'cli/bin.js'), 'console.log(JSON.stringify([process.env.HITCH_SERVER_DIR, ...process.argv.slice(2)]))')
  publish('cli')

  const script = join(server, 'service.js')
  const index = join(server, 'apps/web/dist/index.html')
  const asset = join(server, 'apps/web/dist/assets/app.js')
  const daemon = join(server, 'packages/daemon/dist/cli.js')
  try {
    await install('server')
    // The execFile callback must arrive while the detached daemon still holds node.exe open.
    const pid = Number(readFileSync(calls + '.pid', 'utf8'))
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

    // The active daemon must keep its matching Web assets until the user explicitly stops it.
    writeFileSync(index, 'old web')
    await assert.rejects(install('server'), { code: 1, stderr: /17543.*该主机.*hitch-server stop/ })
    assert.equal(readFileSync(index, 'utf8'), 'old web')
    writeFileSync(daemon, 'old daemon')
    writeFileSync(script, 'throw Error("Do not run the old service helper")')
    await assert.rejects(install('server'), { code: 1, stderr: /17543.*hitch-server stop/ })
    await assert.rejects(install('server', root, { FAIL_CHECK: '1' }), { code: 1, stderr: /模拟检查失败/ })
    assert.equal(readFileSync(daemon, 'utf8'), 'old daemon')
    assert.equal(readFileSync(index, 'utf8'), 'old web')
    assert.equal(readFileSync(script, 'utf8'), 'throw Error("Do not run the old service helper")')
    assert.equal(process.kill(pid, 0), true)
    assert.equal(readFileSync(calls, 'utf8'), 'check-upgrade\nstart\n' + 'check-upgrade\nensure\n'.repeat(2) + 'check-upgrade\n'.repeat(3))

    await stopFixture()
    await install('server')
    assert.equal(readFileSync(daemon, 'utf8'), readFileSync(join(source, 'server/packages/daemon/dist/cli.js'), 'utf8'))
    assert.equal(readFileSync(index, 'utf8'), 'fixture')
    assert.equal(readFileSync(role, 'utf8'), 'my role')
    assert.equal(readFileSync(personal, 'utf8'), 'keep')
  } finally {
    await stopFixture()
  }
  // A ZIP installation or externally managed service is visible on the default port without a local PID file.
  env.EXTERNAL_PID = String(process.pid)
  const external = join(work, 'external')
  await assert.rejects(install('server', external, { HITCH_PORT: undefined }), {
    code: 1, stderr: /7421.*原服务/,
  })
  assert.deepEqual(readdirSync(external), [])
  assert.equal(existsSync(calls + '.pid'), false)
  const health = { status: 'ok', port: 17543, pid: process.pid, localPid: null, pendingApprovals: 0 }
  const existing = readFileSync(script, 'utf8') + '\n// installed version'
  writeFileSync(script, existing)
  writeFileSync(index, 'installed web')
  const beforeClients = readFileSync(calls, 'utf8')
  await Promise.all([install('desktop'), install('cli')])
  assert.equal(readFileSync(script, 'utf8'), existing)
  assert.equal(readFileSync(index, 'utf8'), 'installed web')
  assert.equal(readFileSync(join(root, 'desktop/Hitch.exe'), 'utf8'), 'desktop')
  assert.equal(readFileSync(calls, 'utf8'), beforeClients + 'ensure\nensure\n')
  assert.deepEqual(command(root, 'hitch', 'run', 'two words'), [server, 'run', 'two words'])
  assert.deepEqual(command(root, 'hitch-server', 'status', '--json'), health)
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
    assert.deepEqual(command(isolated, 'hitch-server', 'status'), health)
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
  if (values.timeout) {
    await assert.rejects(install('cli', root, { HANG_ENSURE: '1' }), { code: 1 })
    assert.equal(readFileSync(previous, 'utf8'), 'previous')
  }
  console.log('Hitch Windows installer checks passed')
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 })
}
