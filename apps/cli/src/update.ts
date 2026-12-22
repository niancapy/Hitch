import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { Client } from './client.js'
import { service, serviceUrl } from './service.js'

const defaultRepository = 'niancapy/Hitch'

export type UpdateComponent = 'server' | 'cli' | 'desktop'

export interface UpdateInfo {
  current: string
  latest: string
  available: boolean
  component: UpdateComponent
  asset: string
  releaseUrl: string
}

interface ReleaseAsset {
  name: string
  browser_download_url: string
  digest?: string
}

interface LatestRelease {
  tag_name: string
  html_url: string
  assets: ReleaseAsset[]
  authenticatedRepo?: string
}

interface UpdateDependencies {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
  fetch?: typeof globalThis.fetch
  github?: (args: string[]) => Promise<string>
  runProcess?: (command: string, args: string[], cwd: string) => Promise<void>
  stopService?: (serverDir: string, env: NodeJS.ProcessEnv) => Promise<void>
  restartProcess?: () => void
  tempRoot?: string
}

async function github(args: string[]) {
  try {
    const { stdout } = await promisify(execFile)('gh', args, {
      timeout: args[0] === 'api' ? 15000 : 300000, windowsHide: true,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_HOST: 'github.com' },
    })
    return stdout
  } catch (error) {
    throw new Error('请安装 GitHub CLI，运行 gh auth login 并确认有权访问 Hitch 仓库。' +
      (error instanceof Error ? error.message : String(error)), { cause: error })
  }
}

function versionParts(value: string) {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/.exec(value.trim())
  if (!match) throw new Error('Invalid Hitch version: ' + value)
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] as const
}

export function compareVersions(left: string, right: string) {
  const a = versionParts(left), b = versionParts(right)
  for (let i = 0; i < a.length; i++) {
    const leftPart = a[i]!, rightPart = b[i]!
    if (leftPart !== rightPart) return leftPart > rightPart ? 1 : -1
  }
  return 0
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('GitHub 返回了无效的 Release 数据')
  return value as Record<string, unknown>
}

function requiredText(value: unknown, field: string) {
  if (typeof value !== 'string' || value.length === 0) throw new Error('GitHub Release 缺少 ' + field)
  return value
}

function checkedRelease(value: unknown): LatestRelease {
  const release = record(value)
  if (!Array.isArray(release.assets)) throw new Error('GitHub Release 缺少 assets')
  return {
    tag_name: requiredText(release.tag_name, 'tag_name'),
    html_url: requiredText(release.html_url, 'html_url'),
    assets: release.assets.map(value => {
      const asset = record(value)
      return {
        name: requiredText(asset.name, 'asset.name'),
        browser_download_url: requiredText(asset.browser_download_url, 'asset.browser_download_url'),
        ...(typeof asset.digest === 'string' && { digest: asset.digest }),
      }
    }),
  }
}

async function latestRelease(dependencies: UpdateDependencies = {}): Promise<LatestRelease> {
  const env = dependencies.env ?? process.env
  const fetchImpl = dependencies.fetch ?? globalThis.fetch
  const repo = env.HITCH_RELEASE_REPOSITORY ?? defaultRepository
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('HITCH_RELEASE_REPOSITORY 应为 owner/repo')
  const endpoint = 'repos/' + repo + '/releases/latest'
  const response = await fetchImpl('https://api.github.com/' + endpoint, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Hitch/' + repo },
    signal: AbortSignal.timeout(15000),
  })
  if (response.status === 403 || response.status === 404) {
    const metadata = await (dependencies.github ?? github)(['api', endpoint])
    return { ...checkedRelease(JSON.parse(metadata)), authenticatedRepo: repo }
  }
  if (!response.ok) throw new Error('无法读取 Hitch 最新版本（HTTP ' + response.status + '）')
  return checkedRelease(await response.json())
}

function currentVersion(serverDir: string, component: UpdateComponent, env: NodeJS.ProcessEnv) {
  if (env.HITCH_VERSION?.trim()) return env.HITCH_VERSION.trim()
  // Older clients only shipped the shared server version.
  const clientFile = join(dirname(serverDir), component, 'version.json')
  const file = component !== 'server' && existsSync(clientFile) ? clientFile : join(serverDir, 'version.json')
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }
    if (typeof value.version === 'string') return value.version
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return '0.0.0-dev'
}

export function assetName(component: UpdateComponent, platform: NodeJS.Platform, arch: string) {
  if (arch !== 'x64' || !['linux', 'win32'].includes(platform) || (component === 'desktop' && platform !== 'win32'))
    throw new Error('Hitch 自动升级暂不支持当前平台：' + platform + '/' + arch)
  const name = { server: 'Server', cli: 'CLI', desktop: 'Desktop' }[component]
  return platform === 'linux'
    ? `Hitch-${name}-linux-x64.tar.gz`
    : `Hitch-${name}-Setup-win-x64.exe`
}

function digest(value: string) {
  const match = /^sha256:([0-9a-f]{64})$/i.exec(value)
  if (!match) throw new Error('GitHub Release 资产摘要不是 SHA-256')
  return match[1]!.toLowerCase()
}

async function sha256(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function installRoot(serverDir: string, env: NodeJS.ProcessEnv) {
  if (env.HITCH_INSTALL_ROOT) return resolve(env.HITCH_INSTALL_ROOT)
  if (!env.HITCH_SERVER_DIR) throw new Error('当前是源码运行环境，无法自动升级。请使用已安装的 Hitch CLI。')
  return resolve(dirname(serverDir))
}

async function stopService(serverDir: string, env: NodeJS.ProcessEnv) {
  const mode = env.HITCH_MODE ?? 'dev'
  const value = env.HITCH_PORT ?? (mode === 'prod' ? '7420' : '7421')
  const port = Number(value)
  const client = new Client(serviceUrl(port, env.HITCH_HOST ?? '127.0.0.1'))
  const state = await service('check-upgrade', serverDir, mode, port, client, env.HITCH_AUTH_TOKEN) as { status?: string }
  if (state.status === 'ok') await service('stop', serverDir, mode, port, client, env.HITCH_AUTH_TOKEN)
  else if (state.status !== 'stopped') throw new Error('无法确认 Hitch 服务状态')
}

function runProcess(command: string, args: string[], cwd: string) {
  return new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit', windowsHide: false })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, 300000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => {
      clearTimeout(timer)
      if (timedOut) reject(new Error(`${command} 执行超时`))
      else if (code === 0) resolvePromise()
      else reject(new Error(`${command} 退出码 ${code ?? 'unknown'}`))
    })
  })
}

async function downloadAsset(asset: ReleaseAsset, archive: string, fetchImpl: typeof globalThis.fetch) {
  const response = await fetchImpl(asset.browser_download_url, {
    headers: { Accept: 'application/octet-stream', 'User-Agent': 'Hitch updater' },
    signal: AbortSignal.timeout(300000),
  })
  if (!response.ok) throw new Error('无法下载 Hitch 更新（HTTP ' + response.status + '）')
  if (!response.body) throw new Error('Hitch 更新没有响应内容')
  await pipeline(Readable.fromWeb(response.body as never), createWriteStream(archive))
}

async function installAsset(assetPath: string, root: string, work: string, platform: NodeJS.Platform,
  execute: (command: string, args: string[], cwd: string) => Promise<void>) {
  if (platform === 'win32') {
    await execute(assetPath, ['--silent', '--dir', root], root)
    return
  }
  const payload = join(work, 'payload')
  await mkdir(payload)
  await execute('tar', ['-xzf', assetPath, '-C', payload], work)
  await execute('sh', [join(payload, 'install.sh'), '--dir', root], payload)
}

export async function loadUpdate(serverDir: string, component: UpdateComponent, dependencies: UpdateDependencies = {}) {
  const env = dependencies.env ?? process.env
  const platform = dependencies.platform ?? process.platform
  const arch = dependencies.arch ?? process.arch
  const asset = assetName(component, platform, arch)
  const release = await latestRelease(dependencies)
  const current = currentVersion(serverDir, component, env)
  const comparison = compareVersions(release.tag_name, current)
  let available = comparison > 0 || current === '0.0.0-dev'
  if (component === 'desktop' && platform === 'win32' && comparison >= 0) {
    // Setup also replaces the shared server. Read its own manifest even with a client version override.
    const serverComparison = compareVersions(release.tag_name, currentVersion(serverDir, 'server', {}))
    available = serverComparison > 0 || (serverComparison === 0 && available)
  }
  const selected = release.assets.find(item => item.name === asset)
  if (available && !selected) throw new Error('最新 Release 缺少资产：' + asset)
  return {
    info: {
      current,
      latest: release.tag_name,
      available,
      component,
      asset,
      releaseUrl: release.html_url,
    },
    async download(work: string) {
      if (!selected?.digest) throw new Error('最新 Release 缺少更新包 digest，无法安全升级')
      const expected = digest(selected.digest)
      const archive = join(work, asset)
      if (release.authenticatedRepo) {
        await (dependencies.github ?? github)(['release', 'download', release.tag_name, '--repo', release.authenticatedRepo,
          '--pattern', asset, '--output', archive])
      } else {
        await downloadAsset(selected, archive, dependencies.fetch ?? globalThis.fetch)
      }
      if (await sha256(archive) !== expected) throw new Error('Hitch 更新包 SHA-256 校验失败')
      return archive
    },
  }
}

export async function checkForUpdate(serverDir: string, component: UpdateComponent, dependencies: UpdateDependencies = {}): Promise<UpdateInfo> {
  return (await loadUpdate(serverDir, component, dependencies)).info
}

async function confirmed(inputStream: NodeJS.ReadableStream, outputStream: NodeJS.WritableStream, info: UpdateInfo) {
  if (!('isTTY' in inputStream) || inputStream.isTTY !== true || !('isTTY' in outputStream) || outputStream.isTTY !== true)
    throw new Error('更新需要确认，请使用 --yes')
  const reader = createInterface({ input: inputStream as typeof input, output: outputStream as typeof output })
  try {
    const answer = await reader.question(`发现 Hitch ${info.latest}，当前为 ${info.current}。确认升级？ [y/N] `)
    return /^(y|yes)$/i.test(answer.trim())
  } finally { reader.close() }
}

export async function runUpdate(options: {
  serverDir: string
  component: 'server' | 'cli'
  check: boolean
  yes: boolean
  restart: boolean
  json: boolean
  input?: NodeJS.ReadableStream
  output?: NodeJS.WritableStream
} & UpdateDependencies) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const dependencies: UpdateDependencies = { ...options, env, platform, arch }
  const loaded = await loadUpdate(options.serverDir, options.component, dependencies)
  const info = loaded.info
  const out = options.output ?? output
  const show = (value: unknown) => out.write((options.json ? JSON.stringify(value) : typeof value === 'string' ? value : JSON.stringify(value, null, 2)) + '\n')
  if (options.check || !info.available) {
    show(info.available ? info : { ...info, message: '已是最新版本' })
    return info
  }
  const accepted = options.yes || await confirmed(options.input ?? input, out, info)
  if (!accepted) {
    show({ ...info, updated: false, message: '已取消更新' })
    return info
  }
  const root = installRoot(options.serverDir, env)
  const work = await mkdtemp(join(options.tempRoot ?? tmpdir(), 'hitch-update-'))
  try {
    const archive = await loaded.download(work)
    if (platform === 'linux') await (options.stopService ?? stopService)(options.serverDir, env)
    await installAsset(archive, root, work, platform, options.runProcess ?? runProcess)
  } finally { await rm(work, { recursive: true, force: true }) }
  const result = { ...info, updated: true, message: '更新完成' }
  show(result)
  if (options.restart) {
    if (options.restartProcess) options.restartProcess()
    else {
      const script = process.argv[1]
      if (!script) throw new Error('无法确定 Hitch CLI 启动文件')
      const args = process.argv.slice(2).filter(arg => !['update', '--check', '--yes', '--restart'].includes(arg))
      const child = spawn(process.execPath, [script, ...args], { stdio: 'inherit', env, windowsHide: false })
      child.unref()
    }
  }
  return result
}
