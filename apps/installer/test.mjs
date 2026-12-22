import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'

const { values } = parseArgs({ options: { 'desktop-setup': { type: 'string' }, timeout: { type: 'boolean' } } })
const work = mkdtempSync(join(realpathSync.native(tmpdir()), 'Hitch setup-'))
const root = join(work, 'install here')
const data = join(work, 'data')
const server = join(root, 'server')
const calls = join(data, 'calls')
const options = { cwd: work, encoding: 'utf8', windowsHide: true, timeout: 90000 }
const run = promisify(execFile)
const env = {
  SystemRoot: process.env.SystemRoot, TEMP: work, TMP: work, LOCALAPPDATA: work,
  HITCH_DATA_DIR: data, HITCH_PORT: '17543', HITCH_TEST_HOME: work,
}
const install = (component, dir = root, flags = {}) => run(join(work, component, 'HitchSetup.exe'),
  ['--silent', '--dir', dir], { ...options, env: { ...env, ...flags } })
const command = (dir, ...args) => JSON.parse(execFileSync(join(env.SystemRoot, 'System32/cmd.exe'), ['/d', '/c', ...args], {
  ...options, env: { ...env, PATH: join(dir, 'bin') },
}))

async function checkDesktop(setup, shortWork) {
  assert.ok(statSync(setup).isFile(), 'Expected a Desktop installer file: ' + setup)
  const dir = join(work, 'real desktop')
  const shortDir = join(shortWork, 'real desktop')
  const desktopData = join(work, 'desktop data')
  const node = join(dir, 'server/node.exe')
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  const isolated = { ...options, env: {
    SystemRoot: process.env.SystemRoot, TEMP: work, TMP: work, LOCALAPPDATA: work,
    HITCH_DATA_DIR: desktopData, HITCH_PORT: String(port), HITCH_MAIN_DRIVER: 'pi',
  } }
  const service = (action, target = dir) => JSON.parse(execFileSync(node, [join(dir, 'server/service.js'), action,
    '--target-server-dir', join(target, 'server'), '--json'], isolated))
  try {
    // Setup must pin the final root even if its caller inherited another maintenance target.
    await run(setup, ['--silent', '--dir', shortDir], {
      ...isolated, env: { ...isolated.env, HITCH_TARGET_SERVER_DIR: join(work, 'other server') },
    })
    const health = service('status')
    assert.equal(health.status, 'ok')
    assert.equal(health.port, port)
    assert.ok(health.pid > 0)
    assert.equal(health.localPid, health.pid)
    const probe = service('check-upgrade')
    assert.deepEqual({
      running: probe.running, external: probe.external, busy: probe.busy, localPid: probe.localPid,
      activeRuns: probe.activeRuns, queuedRuns: probe.queuedRuns, pendingApprovals: probe.pendingApprovals,
      pid: probe.pid, port: probe.port, mode: probe.mode, instanceId: probe.instanceId,
    }, {
      running: true, external: false, busy: false, localPid: health.pid, activeRuns: 0, queuedRuns: 0,
      pendingApprovals: 0, pid: health.pid, port, mode: 'dev', instanceId: health.instanceId,
    })
    assert.ok(health.instanceId)
    const foreign = { ...isolated, env: { ...isolated.env, HITCH_RUNTIME_DIR: join(work, 'other runtime') } }
    await assert.rejects(run(node, [join(dir, 'server/service.js'), 'stop', '--json'], foreign),
      { code: 1, stderr: /Refusing to stop external Hitch service/ })
    assert.equal(service('status').pid, health.pid)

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
    const checkDesktopVersion = () => JSON.parse(execFileSync(node, ['--input-type=module', '-e', check], {
      ...isolated, cwd: join(dir, 'desktop'), input: 'cancel\n',
    }))
    const info = checkDesktopVersion()
    assert.equal(info.current, JSON.parse(version).version)
    assert.equal(info.component, 'desktop')
    assert.equal(info.available, true)
    assert.equal(service('status').pid, health.pid)

    const dist = join(dir, 'server/apps/web/dist')
    const bundle = readdirSync(join(dist, 'assets')).find(name => name.endsWith('.js'))
    assert.ok(bundle)
    const old = join(dist, 'assets/index-D-Jj8Fhx.js')
    const notes = join(dist, 'notes.txt')
    const custom = join(dist, 'assets/index-personal.js')
    const oldCss = join(dist, 'assets/previous.css')
    rmSync(join(dir, '.hitch-installed.json'))
    rmSync(join(dir, 'Uninstall.exe'))
    writeFileSync(notes, 'personal notes')
    writeFileSync(custom, 'custom script')
    const sentinel = join(dir, 'server/vault/personal.txt')
    writeFileSync(sentinel, 'keep')
    const personal = join(dir, 'desktop/user.txt')
    writeFileSync(personal, 'custom file')
    writeFileSync(old, 'obsolete')
    writeFileSync(oldCss, 'obsolete CSS')
    writeFileSync(join(dist, 'index.html'), [
      '<script type="module" src="/assets/index-D-Jj8Fhx.js"></script>',
      "<link rel='stylesheet' href='./assets/previous.css'>",
      '<!-- <script src="assets/index-personal.js"></script> -->',
      '<script data-src="/assets/index-personal.js"></script>',
    ].join('\n'))
    writeFileSync(join(dist, 'assets', bundle), 'old js')
    // The dry-run package is itself a prerelease below 0.3.4.
    const previous = info.current === 'v0.0.0-ci' ? '0.0.0-0' : '0.3.4'
    writeFileSync(join(dir, 'server/version.json'), JSON.stringify({ version: previous }))
    writeFileSync(join(dir, 'desktop/version.json'), '{"version":"v999.0.0"}')
    assert.equal(checkDesktopVersion().available, true, 'current Desktop must repair an older Server')
    writeFileSync(join(dir, 'desktop/Hitch.exe'), 'old desktop')
    writeFileSync(join(dir, 'server/service.js'), 'throw Error("old helper")')
    writeFileSync(join(dir, 'server/packages/daemon/dist/cli.js'), 'old daemon')
    // The old updater waits for Setup while its own server/node.exe is mapped.
    await run(node, ['-e', "require('child_process').execFileSync(process.argv[1], ['--silent','--dir',process.argv[2]], {stdio:'inherit', timeout:80000})", setup, shortDir],
      { ...isolated, cwd: join(dir, 'desktop') })
    const updated = service('status')
    assert.notEqual(updated.pid, health.pid)
    assert.equal(updated.localPid, updated.pid)
    assert.equal(updated.port, port)
    assert.notEqual(updated.instanceId, health.instanceId)
    assert.equal(readFileSync(join(dir, 'server/version.json'), 'utf8'), version)
    assert.equal(readFileSync(join(dir, 'desktop/version.json'), 'utf8'), version)
    assert.ok(readFileSync(join(dir, 'desktop/Hitch.exe')).equals(exe))
    assert.equal(existsSync(old), false)
    assert.equal(readFileSync(notes, 'utf8'), 'personal notes')
    assert.equal(readFileSync(custom, 'utf8'), 'custom script')
    assert.equal(existsSync(oldCss), false)
    writeFileSync(old, 'unlisted script')
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep')
    for (const file of ['index.html', 'assets/' + bundle]) {
      const expected = readFileSync(resolve('dist/Hitch/server/apps/web/dist', file))
      assert.ok(readFileSync(join(dist, file)).equals(expected), file)
      const response = await fetch('http://127.0.0.1:' + port + '/' + (file === 'index.html' ? '' : file),
        { signal: AbortSignal.timeout(5000) })
      assert.equal(response.status, 200)
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(expected), 'HTTP ' + file)
    }
    assert.deepEqual(service('stop'), { status: 'stopped', alreadyStopped: false })
    assert.deepEqual(service('stop'), { status: 'stopped', alreadyStopped: true })
    assert.equal(service('check-upgrade').running, false)
    // Reproduce a daemon started with an 8.3 script path while Windows reports the long image path.
    const started = service('start', shortDir)
    assert.equal(started.status, 'started')
    for (const name of ['CLI', 'Server']) {
      const packageFile = resolve('dist', 'Hitch-' + name + '-Setup-win-x64.exe')
      await run(packageFile, ['--silent', '--dir', name === 'CLI' ? dir : shortDir], isolated)
      const current = service('check-upgrade')
      assert.equal(current.running, true)
      assert.equal(current.pid, started.pid)
      assert.equal(readFileSync(join(dir, 'server/version.json'), 'utf8'), version)
    }
    assert.equal(readFileSync(join(dir, 'cli/version.json'), 'utf8'), version)
    for (const component of ['cli', 'server'])
      await run(join(dir, 'Uninstall.exe'), ['--uninstall', component, '--silent'], isolated)
    await run(join(shortDir, 'Uninstall.exe'), ['--uninstall', 'desktop', '--silent'], {
      ...isolated, env: { ...isolated.env, PSExecutionPolicyPreference: 'Restricted' },
    })
    await waitForDeletion(join(dir, 'Uninstall.exe'))
    assert.equal(existsSync(node), false)
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep')
    assert.equal(readFileSync(personal, 'utf8'), 'custom file')
    assert.equal(readFileSync(notes, 'utf8'), 'personal notes')
    assert.equal(readFileSync(old, 'utf8'), 'unlisted script')
    assert.ok(existsSync(join(desktopData, 'runtime')))
  } finally {
    if (existsSync(join(desktopData, 'runtime/daemon.pid'))) service('stop')
  }
  console.log('Hitch Desktop, CLI and Server installer checks passed')
}

function publish(component) {
  const source = join(work, 'source')
  const zip = join(work, 'payload.zip')
  const output = join(work, component)
  const entries = ['server', 'Uninstall.exe']
  if (component !== 'server') entries.push(component)
  execFileSync('tar.exe', ['-a', '-cf', zip, '--options', 'zip:compression-level=0', '-C', source, ...entries], options)
  utimesSync(zip, 1, 1)
  execFileSync('dotnet', ['publish', join(import.meta.dirname, 'HitchSetup.csproj'), '-c', 'Release', '-o', output,
    '--artifacts-path', join(work, 'artifacts'), '-p:HitchInstallerTest=true', '-p:SelfContained=false',
    '-p:EnableCompressionInSingleFile=false', '-p:PayloadPath=' + zip, '-p:HitchComponent=' + component],
  { ...options, timeout: 240000, stdio: 'inherit' })
  assert.deepEqual(readdirSync(output), ['HitchSetup.exe'])
}

async function waitForDeletion(path) {
  const start = Date.now()
  while (existsSync(path)) {
    const log = readdirSync(work).find(file => /^Hitch-cleanup-.*\.log$/.test(file))
    if (log) assert.fail(readFileSync(join(work, log), 'utf8'))
    if (Date.now() - start >= 15000) assert.fail('Self-cleanup left ' + (statSync(path).isDirectory()
      ? JSON.stringify(readdirSync(path, { recursive: true })) : path))
    await delay(50)
  }
  console.log('Self-cleanup removed %s in %d ms', path.slice(work.length + 1), Date.now() - start)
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
  const hive = (...args) => JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive',
    '-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, 'test-hive.ps1'), ...args], options).replace(/^\uFEFF/, ''))
  const shortWork = hive('short')
  assert.equal(realpathSync.native(shortWork), work)
  console.log(shortWork.toLowerCase() === work.toLowerCase() ? 'Volume returned no 8.3 alias' : 'Testing real 8.3 alias')
  if (values['desktop-setup'] !== undefined) await checkDesktop(resolve(values['desktop-setup']), shortWork)
  mkdirSync(data)
  const initial = hive('seed')
  assert.equal(initial.path, '%SystemRoot%\\tools')
  const source = join(work, 'source')
  for (const part of ['cli', 'desktop', 'server/packages/daemon/dist', 'server/apps/web/dist/assets', 'server/vault/roles'])
    mkdirSync(join(source, part), { recursive: true })
  copyFileSync(process.execPath, join(source, 'server/node.exe'))
  execFileSync('dotnet', ['publish', join(import.meta.dirname, 'HitchSetup.csproj'), '-c', 'Release',
    '-o', source, '--artifacts-path', join(work, 'artifacts'), '-p:HitchInstallerTest=true', '-p:HitchUninstallerOnly=true'],
  { ...options, timeout: 240000, stdio: 'inherit' })
  const metadata = join(source, 'server/version.json')
  writeFileSync(metadata, '{"version":"v0.3.4"}')
  writeFileSync(join(source, 'server/packages/daemon/dist/cli.js'), [
    "const fs = require('node:fs'), stop = process.env.HITCH_DATA_DIR + '/stop'",
    "const timer = setInterval(() => { if (fs.existsSync(stop)) clearInterval(timer) }, 50)",
    "setTimeout(() => process.exit(1), 300000).unref()",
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
    "if (process.argv[2] === 'stop') {",
    "  if (!localPid) throw Error('not running')",
    "  if (process.env.STOP_RACE) { console.error('Refusing to stop external Hitch service'); process.exit(1) }",
    "  if (process.env.FALSE_STOP) { console.log(JSON.stringify({status:'stopped', alreadyStopped:true})); return }",
    "  process.kill(localPid); fs.unlinkSync(log + '.pid')",
    "  console.log(JSON.stringify({status:'stopped', alreadyStopped:false})); return",
    "}",
    "const checking = process.argv[2] === 'check-upgrade'",
    "if (checking || process.argv[2] === 'status') {",
    "  if (checking && process.env.FAIL_CHECK) { console.error('模拟检查失败'); process.exit(1) }",
    "  const activeRuns = +!!process.env.BUSY, queuedRuns = +!!process.env.QUEUED",
    "  if (checking) {",
    "    console.log(JSON.stringify({ status: pid ? 'ok' : 'stopped', running: !!pid, pid, port, localPid, mode: 'dev',",
    "      instanceId: pid ? 'fixture-' + pid : null, external: !!pid && (!localPid || !!process.env.FOREIGN),",
    "      busy: !!(activeRuns || queuedRuns), activeRuns, queuedRuns, pendingApprovals: 1 }))",
    "    return",
    "  }",
    "  if (!pid) { console.error('No Hitch service listening on port ' + port); process.exit(1) }",
    "  console.log(JSON.stringify({ status: 'ok', pid, port, localPid, scheduler: {active: +!!process.env.BUSY, queued: +!!process.env.QUEUED}, pendingApprovals: 0 }))",
    "  return",
    "}",
    "if (process.argv[2] !== 'ensure' && !(process.argv[2] === 'start' && !pid)) throw Error('Unexpected service command')",
    "if (process.env.APPEND_PATH) {",
    "  require('node:child_process').execFileSync(process.env.SystemRoot + '/System32/WindowsPowerShell/v1.0/powershell.exe',",
    "    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', process.env.APPEND_PATH, 'append'],",
    "    { cwd: process.env.HITCH_TEST_HOME, windowsHide: true })",
    "  process.exit(8)",
    "}",
    "if (process.env.FAIL_ENSURE || process.env.FAIL_UPGRADE && require('./version.json').version === 'v0.4.0') process.exit(7)",
    "if (process.env.HANG_ENSURE) setInterval(() => {}, 1000)",
    "const status = pid ? 'reused' : 'started'",
    "if (status === 'started') {",
    "  const daemon = require('node:child_process').spawn(process.execPath, [require('path').resolve('packages/daemon/dist/cli.js')],",
    "    { detached: true, windowsHide: true, stdio: 'ignore' })",
    "  fs.writeFileSync(log + '.pid', String(daemon.pid))",
    "  daemon.unref()",
    "}",
    "console.log(JSON.stringify({ status, port, pid: pid || Number(fs.readFileSync(log + '.pid')) }))",
  ].join('\n'))
  writeFileSync(join(source, 'desktop/Hitch.exe'), 'desktop')
  writeFileSync(join(source, 'cli/bin.js'), 'throw Error("Stale payload")')
  const obsolete = join(source, 'desktop/obsolete.dll')
  const oldBundle = join(source, 'server/apps/web/dist/assets/obsolete-123456.js')
  writeFileSync(oldBundle, 'old web bundle')
  writeFileSync(obsolete, 'old file')
  publish('desktop')
  rmSync(obsolete)
  rmSync(oldBundle)
  writeFileSync(metadata, '{"version":"v0.4.0"}')
  publish('server')
  publish('cli')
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
    assert.deepEqual(readdirSync(root).sort(), ['.hitch-installed.json', 'Uninstall.exe', 'bin', 'server'])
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

    writeFileSync(index, 'old web')
    assert.equal(readFileSync(index, 'utf8'), 'old web')
    writeFileSync(daemon, 'old daemon')
    writeFileSync(script, 'throw Error("Do not run the old service helper")')
    for (const flag of ['BUSY', 'QUEUED']) {
      await assert.rejects(install('server', root, { [flag]: '1' }), { code: 1, stderr: /任务/ })
    }
    await assert.rejects(install('server', root, { FAIL_CHECK: '1' }), { code: 1, stderr: /模拟检查失败/ })
    assert.equal(readFileSync(daemon, 'utf8'), 'old daemon')
    assert.equal(readFileSync(index, 'utf8'), 'old web')
    assert.equal(readFileSync(script, 'utf8'), 'throw Error("Do not run the old service helper")')
    assert.equal(process.kill(pid, 0), true)
    assert.equal(readFileSync(calls, 'utf8').split('\n')[0], 'check-upgrade --target-server-dir ' + server + ' --json')
    await assert.rejects(install('server', root, { FOREIGN: '1' }), { code: 1, stderr: /其他/ })
    await assert.rejects(install('server', root, { STOP_RACE: '1' }), { code: 1, stderr: /Refusing to stop external Hitch service/ })
    await assert.rejects(install('server', root, { FALSE_STOP: '1' }), { code: 1, stderr: /停止结果与进程状态不一致/ })
    assert.equal(process.kill(pid, 0), true)
    assert.equal(readFileSync(index, 'utf8'), 'old web')
    await install('server')
    assert.ok(readFileSync(calls, 'utf8').includes('stop --target-server-dir ' + server +
      ' --expected-pid ' + pid + ' --expected-instance fixture-' + pid + ' --require-idle --json\n'))
    assert.equal(readFileSync(daemon, 'utf8'), readFileSync(join(source, 'server/packages/daemon/dist/cli.js'), 'utf8'))
    assert.equal(readFileSync(index, 'utf8'), 'fixture')
    assert.equal(readFileSync(role, 'utf8'), 'my role')
    assert.equal(readFileSync(personal, 'utf8'), 'keep')
    assert.notEqual(Number(readFileSync(calls + '.pid')), pid)
    const external = join(work, 'external')
    await assert.rejects(install('cli', external), { code: 1, stderr: /其他/ })
    await stopFixture()
    await assert.rejects(install('server', external, { HITCH_PORT: undefined, EXTERNAL_PID: String(process.pid) }),
      { code: 1, stderr: /7421.*原服务/ })
    assert.deepEqual(readdirSync(external), [])
    assert.equal(existsSync(calls + '.pid'), false)
    await assert.rejects(install('desktop'), { code: 1, stderr: /降级/ })
    // A matching image and PID are insufficient when the process is an updater.
    const updater = `
      const fs = require('fs')
      fs.writeFileSync(process.argv[2], String(process.pid))
      try {
        const result = require('child_process').spawnSync(process.argv[1], ['--silent', '--dir', process.cwd()],
          { encoding: 'utf8', timeout: 70000 })
        require('assert').equal(result.status, 1)
        require('assert').match(result.stderr, /其他/)
      } finally { fs.unlinkSync(process.argv[2]) }
    `
    await run(node, ['-e', updater, join(work, 'server/HitchSetup.exe'), calls + '.pid'], { ...options, env, cwd: root })
    writeFileSync(join(server, 'version.json'), '{"version":"0.3.4"}')
    writeFileSync(index, 'installed web')
    appendFileSync(node, 'older runtime')
    await run(node, ['-e', "require('child_process').execFileSync(process.argv[1], ['--silent','--dir',process.cwd()], {stdio:'inherit', timeout:80000})",
      join(work, 'desktop/HitchSetup.exe')], { ...options, env, cwd: root })
    assert.equal(statSync(node).size, original.size)
    for (const dir of readdirSync(root).filter(dir => dir.startsWith('.install-'))) await waitForDeletion(join(root, dir))
    assert.equal(readFileSync(index, 'utf8'), 'fixture')
    assert.equal(readFileSync(join(root, 'desktop/Hitch.exe'), 'utf8'), 'desktop')
    rmSync(index)
    rmSync(asset)
    await Promise.all([install('server'), install('cli')])
    assert.equal(readFileSync(index, 'utf8'), 'fixture')
    assert.equal(readFileSync(asset, 'utf8'), 'web bundle')
    assert.equal(readFileSync(role, 'utf8'), 'my role')
    assert.deepEqual(command(root, 'hitch', 'run', 'two words'), [server, 'run', 'two words'])
    const current = Number(readFileSync(calls + '.pid'))
    assert.deepEqual(command(root, 'hitch-server', 'status', '--json'), {
      status: 'ok', port: 17543, pid: current, localPid: current, scheduler: { active: 0, queued: 0 }, pendingApprovals: 0,
    })
    assert.match(readFileSync(calls, 'utf8'), /status --json\n$/)
    await stopFixture()
    for (const component of ['desktop', 'cli']) {
      const isolated = join(work, 'fresh ' + component)
      await install(component, isolated)
      assert.equal(command(isolated, 'hitch-server', 'status').localPid, Number(readFileSync(calls + '.pid')))
      assert.equal(existsSync(join(isolated, 'bin/hitch.cmd')), component === 'cli')
      assert.equal(existsSync(join(isolated, 'desktop/Hitch.exe')), component === 'desktop')
      await stopFixture()
    }
    assert.deepEqual(hive(), initial)
    const unrelated = join(work, 'unrelated')
    const foreignExe = join(unrelated, 'Uninstall.exe')
    mkdirSync(join(unrelated, 'desktop'), { recursive: true })
    const foreignPackage = join(unrelated, 'desktop/package.json')
    writeFileSync(foreignPackage, 'unrelated package')
    copyFileSync(process.execPath, foreignExe)
    await assert.rejects(install('server', unrelated), { code: 1, stderr: /Uninstall.exe.*冲突/ })
    assert.ok(readFileSync(foreignExe).equals(readFileSync(process.execPath)))
    assert.deepEqual(readdirSync(unrelated).sort(), ['Uninstall.exe', 'desktop'])
    rmSync(foreignExe)
    mkdirSync(join(unrelated, 'cli'))
    const foreignCli = join(unrelated, 'cli/bin.js')
    writeFileSync(foreignCli, 'another command')
    await assert.rejects(install('cli', unrelated), { code: 1, stderr: /无法确认.*bin.js/ })
    assert.equal(readFileSync(foreignCli, 'utf8'), 'another command')
    const inventory = join(unrelated, '.hitch-installed.json')
    writeFileSync(inventory, '{}')
    await assert.rejects(install('server', unrelated), { code: 1, stderr: /安装清单无效/ })
    assert.equal(readFileSync(inventory, 'utf8'), '{}')
    rmSync(inventory)
    await install('server', unrelated)
    const originalExe = readFileSync(foreignExe)
    assert.equal(JSON.parse(readFileSync(inventory, 'utf8')).uninstallerSha256,
      createHash('sha256').update(originalExe).digest('hex').toUpperCase())
    appendFileSync(foreignExe, 'changed')
    await assert.rejects(install('server', unrelated), { code: 1, stderr: /Uninstall.exe.*冲突/ })
    assert.equal(readFileSync(foreignExe).subarray(-7).toString(), 'changed')
    writeFileSync(foreignExe, originalExe)
    const missingHelper = join(unrelated, 'server/service.js')
    rmSync(inventory)
    rmSync(missingHelper)
    assert.equal(JSON.parse(readFileSync(join(unrelated, 'server/version.json'), 'utf8')).version, 'v0.4.0')
    await install('server', unrelated)
    assert.deepEqual(readFileSync(missingHelper), readFileSync(join(source, 'server/service.js')))
    assert.deepEqual(JSON.parse(readFileSync(inventory, 'utf8')).Components, ['server'])
    await assert.rejects(install('cli', unrelated), { code: 1, stderr: /无法确认.*bin.js/ })
    await run(foreignExe, ['--uninstall', 'server', '--silent'], { ...options, env })
    await waitForDeletion(foreignExe)
    assert.equal(readFileSync(foreignPackage, 'utf8'), 'unrelated package')
    assert.equal(readFileSync(foreignCli, 'utf8'), 'another command')
    const failed = join(work, 'failed')
    await assert.rejects(install('desktop', failed, { FAIL_ENSURE: '1' }), { code: 1 })
    assert.deepEqual(readdirSync(failed), [])
    const previous = join(root, 'cli/bin.js')
    writeFileSync(previous, 'previous')
    rmSync(index)
    writeFileSync(asset, 'previous bundle')
    await assert.rejects(install('cli', root, { FAIL_ENSURE: '1', HITCH_TEST_RETRY: '1' }),
      { code: 1, stderr: /start.*7.*\r?\n.*start.*7/ })
    assert.equal(existsSync(index), false)
    assert.equal(readFileSync(asset, 'utf8'), 'previous bundle')
    assert.equal(readFileSync(previous, 'utf8'), 'previous')
    assert.equal(readFileSync(script, 'utf8'), readFileSync(join(source, 'server/service.js'), 'utf8'))
    assert.deepEqual(readdirSync(root).sort(), ['.hitch-installed.json', 'Uninstall.exe', 'bin', 'cli', 'desktop', 'server'])
    if (values.timeout) {
      await assert.rejects(install('cli', root, { HANG_ENSURE: '1' }), { code: 1, stderr: /超时/ })
      assert.equal(existsSync(calls + '.pid'), false)
      assert.equal(readFileSync(previous, 'utf8'), 'previous')
    }

    const home = join(work, 'Programs/Hitch')
    const shortHome = join(shortWork, 'Programs/Hitch')
    const uninstaller = join(home, 'Uninstall.exe')
    const shortcut = join(work, 'Start/Hitch.lnk')
    function checkEntry(name, version) {
      const state = hive()
      assert.equal(state.path, initial.path + ';' + join(home, 'bin'))
      assert.equal(state.kind, 'ExpandString')
      const entry = state.entries['Hitch.' + name]
      const uninstall = '"' + uninstaller + '" --uninstall ' + name.toLowerCase()
      assert.match(entry.InstallDate, /^\d{8}$/)
      assert.ok(entry.EstimatedSize > 0)
      assert.deepEqual(entry, {
        DisplayName: 'Hitch ' + name, DisplayVersion: version, Publisher: 'niancapy', InstallLocation: home,
        DisplayIcon: '"' + (name === 'Desktop' ? join(home, 'desktop/Hitch.exe') : uninstaller) + '",0',
        UninstallString: uninstall, QuietUninstallString: uninstall + ' --silent', NoModify: 1, NoRepair: 1,
        InstallDate: entry.InstallDate, EstimatedSize: entry.EstimatedSize, URLInfoAbout: 'https://github.com/niancapy/Hitch',
      })
      return entry
    }
    async function remove(name) {
      const quiet = checkEntry(name, '0.4.0').QuietUninstallString
      const [, file, args] = /^"([^"]+)" (.+)$/.exec(quiet)
      if (name === 'Desktop') hive('alias', shortHome)
      await run(file, args.split(' '), { ...options, env })
      assert.equal(hive().entries['Hitch.' + name], undefined)
    }
    const invalidHome = join(work, 'semi;colon')
    await assert.rejects(install('server', join(invalidHome, 'Programs/Hitch'), { HITCH_TEST_HOME: invalidHome }),
      { code: 1, stderr: /PATH.*分号/ })
    assert.deepEqual(readdirSync(join(invalidHome, 'Programs/Hitch')), [])
    await assert.rejects(install('desktop', home, { APPEND_PATH: join(import.meta.dirname, 'test-hive.ps1') }),
      { code: 1, stderr: /start.*8/ })
    assert.deepEqual(hive(), { ...initial, path: initial.path + ';%SystemRoot%\\other' })
    assert.deepEqual(hive('seed'), initial)
    await run(join(work, 'desktop/HitchSetup.exe'), ['--silent'], { ...options, env })
    checkEntry('Desktop', '0.3.4')
    assert.ok(existsSync(shortcut))
    publish('desktop')
    await assert.rejects(install('desktop', home, { FAIL_UPGRADE: '1' }), { code: 1, stderr: /start.*7/ })
    assert.equal(command(home, 'hitch-server', 'status').localPid, Number(readFileSync(calls + '.pid')))
    checkEntry('Desktop', '0.3.4')
    assert.ok(existsSync(join(home, 'desktop/obsolete.dll')))
    const oldChunk = join(home, 'server/apps/web/dist/assets/obsolete-123456.js')
    assert.equal(readFileSync(oldChunk, 'utf8'), 'old web bundle')
    await install('cli', shortHome)
    assert.equal(existsSync(oldChunk), false)
    checkEntry('Desktop', '0.4.0')
    await install('desktop', home)
    assert.equal(existsSync(join(home, 'desktop/obsolete.dll')), false)
    checkEntry('Desktop', '0.4.0')
    assert.deepEqual(Object.keys(hive().entries).sort(), ['Hitch.CLI', 'Hitch.Desktop'])
    await install('server', home)
    await remove('Server')
    await assert.rejects(run(uninstaller, ['--uninstall', 'server', '--silent'], { ...options, env }),
      { code: 1, stderr: /未安装 Server/ })
    await remove('CLI')
    assert.equal(existsSync(join(home, 'cli')), false)
    assert.equal(existsSync(join(home, 'bin/hitch.cmd')), false)
    assert.ok(existsSync(shortcut) && existsSync(uninstaller) && existsSync(join(home, 'desktop/Hitch.exe')))
    assert.equal(command(home, 'hitch-server', 'status').localPid, Number(readFileSync(calls + '.pid')))
    // Windows refuses to delete a directory while another process has it as its cwd.
    const cwd = process.cwd()
    try {
      process.chdir(home)
      await remove('Desktop')
      await waitForDeletion(uninstaller)
      await delay(300)
    } finally {
      process.chdir(cwd)
    }
    await waitForDeletion(home)
    assert.equal(existsSync(shortcut), false)
    assert.equal(existsSync(calls + '.pid'), false)
    assert.deepEqual(hive(), initial)
    assert.equal(readFileSync(personal, 'utf8'), 'keep')
    console.log('Hitch Windows upgrade, rollback, private hive and shared uninstall checks passed')
  } finally {
    await stopFixture()
  }
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 })
}
