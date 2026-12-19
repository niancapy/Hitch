import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { BuiltinCliPresetSchema, type CliPreset } from '@hitch/shared'
import type { Client } from './client.js'
import { inspectInstalledService, installedVaultDir } from './service.js'

type Check = { name: string; status: 'pass' | 'warn' | 'fail'; detail: string }
const acp: Record<CliPreset, string> = { antigravity: 'agy', codex: 'codex-acp', 'claude-code': 'claude-agent-acp', 'gemini-cli': 'gemini', dsh: 'dsh' }
const required = ['roles/main.yaml', 'roles/coder.yaml', 'roles/reviewer.yaml', 'mcps.yaml',
  'playbooks/feature-delivery.yaml', 'playbooks/quick-review.yaml']

function executable(command: string) {
  if (!command.trim()) return false
  const isWin = process.platform === 'win32'
  const hasPath = command.includes('/') || (isWin && (command.includes('\\') || /^[a-zA-Z]:/.test(command)))
  const basePaths = hasPath
    ? [command]
    : (process.env.PATH ?? process.env.Path ?? '')
      .split(delimiter)
      .map(dir => isWin ? dir.trim().replace(/^"(.*)"$/, '$1') : dir)
      .filter(Boolean)
      .map(dir => join(dir, command))
  const exts = isWin
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map(ext => ext.trim()).filter(Boolean)
    : []
  const hasKnownExt = isWin && exts.some(ext => command.toLowerCase().endsWith(ext.toLowerCase()))
  const candidates = isWin && !hasKnownExt
    ? basePaths.flatMap(base => exts.map(ext => base + ext))
    : basePaths
  return candidates.some(path => {
    try {
      if (!isWin) accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
      throw error
    }
  })
}
export async function doctor(root: string, client: Client, installed?: { mode: string; port: number; explicitMode: boolean }) {
  const checks: Check[] = []
  const env = process.env
  checks.push({ name: 'Node.js', status: Number(process.versions.node.split('.')[0]) >= 22 ? 'pass' : 'fail', detail: process.versions.node + ' (requires >= 22)' })
  const vault = env.HITCH_SERVER_DIR ? installedVaultDir() : resolve(root, env.HITCH_VAULT_DIR ?? 'vault')
  const web = resolve(root, env.HITCH_WEB_DIST_DIR ?? 'apps/web/dist')
  for (const file of [...required, 'index.html']) {
    const isWeb = file === 'index.html'
    const name = (isWeb ? 'web/' : 'vault/') + file
    try {
      const path = join(isWeb ? web : vault, file)
      if (!statSync(path).isFile()) throw new Error('Expected a regular file')
      const content = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path))
      if (!content.trim() || content.includes('\0')) throw new Error('Expected non-empty text')
      checks.push({ name, status: 'pass', detail: 'readable' })
    } catch (error) {
      checks.push({ name, status: isWeb ? 'warn' : 'fail', detail: String(error) + (isWeb ? '. Run pnpm build.' : '') })
    }
  }
  for (const preset of BuiltinCliPresetSchema.options) {
    const defaults = { ACP: acp[preset], PTY: preset === 'antigravity' ? 'agy' : preset === 'codex' ? 'codex' : undefined }
    for (const [driver, fallback] of Object.entries(defaults)) {
      if (!fallback) continue
      const command = env[`HITCH_${driver}_${preset.toUpperCase().replaceAll('-', '_')}_CMD`] ?? fallback
      checks.push({ name: `${driver} ${preset}`, status: executable(command) ? 'pass' : 'warn', detail: command })
    }
  }
  if (client.remote) {
    checks.push({ name: 'daemon', status: 'warn', detail: 'Local checks require a loopback daemon URL' })
    return checks
  }
  try {
    if (installed) {
      const health = await inspectInstalledService(installed.mode, installed.port, installed.explicitMode)
      client.base.port = String(health.port)
    } else {
      const health = await client.request<{ status: string }>('/health', undefined, AbortSignal.timeout(1200))
      if (health.status !== 'ok') throw new Error('Unexpected health response')
    }
    checks.push({ name: 'daemon', status: 'pass', detail: client.base.origin })
  } catch (error) {
    checks.push({ name: 'daemon', status: 'warn', detail: String(error) + '. Run hitch daemon start.' })
    return checks
  }
  try {
    const result = await client.request<{ ok: boolean; errors?: unknown }>('/api/vault/check', undefined, AbortSignal.timeout(1200))
    checks.push({ name: 'daemon vault', status: result.ok === true ? 'pass' : 'fail', detail: result.ok ? 'valid' : JSON.stringify(result.errors ?? result) })
  } catch (error) { checks.push({ name: 'daemon vault', status: 'warn', detail: String(error) }) }
  try {
    const runtime = await client.getMainAgentRuntime()
    for (const item of runtime.detectedPresets ?? []) checks.push({ name: `Daemon ACP ${item.preset}`,
      status: item.available ? 'pass' : 'warn', detail: `${item.mode}: ${item.resolvedPath ?? item.reason ?? item.command}` })
  } catch (error) { checks.push({ name: 'daemon ACP', status: 'warn', detail: String(error) }) }
  return checks
}
