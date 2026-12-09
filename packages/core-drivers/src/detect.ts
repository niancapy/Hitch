import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { ACP_PRESET_PRIORITY, DetectedAcpPresetSchema, type DetectedAcpPreset } from '@hitch/shared'
import { ACP_PRESETS, PTY_FALLBACK_PRESETS, resolveAcpPreset, resolvePtyFallbackPreset } from './presets.js'

type DetectOptions = { platform?: NodeJS.Platform; cwd?: string }

function pathApi(platform: NodeJS.Platform) {
  return platform === 'win32' ? path.win32 : path
}

function fileExists(file: string, platform: NodeJS.Platform) {
  try {
    const stat = statSync(file)
    if (!stat.isFile()) return false
    if (platform !== 'win32') accessSync(file, constants.X_OK)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'EACCES'].includes(String(error.code))) return false
    throw error
  }
}

function windowsCaseMatch(file: string) {
  if (process.platform === 'win32') return fileExists(file, 'win32') ? file : null
  const directory = path.dirname(file)
  let entries: string[]
  try { entries = readdirSync(directory) }
  catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'EACCES'].includes(String(error.code))) return null
    throw error
  }
  const entry = entries.find(name => name.toLowerCase() === path.basename(file).toLowerCase())
  if (!entry) return null
  const matched = path.join(directory, entry)
  return fileExists(matched, 'win32') ? matched : null
}

export function resolveExecutable(command: string, env: NodeJS.ProcessEnv = process.env,
  options: DetectOptions = {}): string | null {
  const platform = options.platform ?? process.platform
  const paths = pathApi(platform)
  const cwd = options.cwd ?? process.cwd()
  const hasSeparator = command.includes('/') || command.includes('\\')
  const pathKey = platform === 'win32'
    ? Object.keys(env).find(key => key.toLowerCase() === 'path')
    : 'PATH'
  const searchPath = pathKey ? env[pathKey] : undefined
  const directories = paths.isAbsolute(command) || hasSeparator
    ? [paths.isAbsolute(command) ? '' : cwd]
    : (searchPath ?? '').split(platform === 'win32' ? ';' : ':')
  const extensions = platform === 'win32'
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  const candidates = paths.extname(command) || platform !== 'win32'
    ? [command]
    : [command, ...extensions.map(extension => command + extension)]
  for (const directory of directories) {
    for (const candidate of candidates) {
      const hostPath = platform === 'win32' && process.platform !== 'win32' && (directory.startsWith('/') || cwd.startsWith('/'))
        ? path.posix : paths
      const resolved = hostPath.isAbsolute(candidate) ? candidate : hostPath.resolve(directory || cwd, candidate)
      const found = platform === 'win32' ? windowsCaseMatch(resolved) : fileExists(resolved, platform) ? resolved : null
      if (found) return found
    }
  }
  return null
}

function envOverridden(env: NodeJS.ProcessEnv, namespace: 'ACP' | 'PTY', preset: string) {
  const prefix = `HITCH_${namespace}_${preset.toUpperCase().replaceAll('-', '_')}_`
  return env[prefix + 'CMD'] !== undefined || env[prefix + 'ARGS'] !== undefined
}

export function detectAcpPresets(env: NodeJS.ProcessEnv = process.env, options: DetectOptions = {}): DetectedAcpPreset[] {
  const platform = options.platform ?? process.platform
  return ACP_PRESET_PRIORITY.map(preset => {
    let acpError: string | undefined
    try {
      const resolved = resolveAcpPreset(preset, {}, env)
      const resolvedPath = resolveExecutable(resolved.command, env, options)
      if (resolvedPath) return DetectedAcpPresetSchema.parse({ preset, mode: 'acp', available: true,
        command: resolved.command, args: resolved.args ?? [], resolvedPath,
        source: envOverridden(env, 'ACP', preset) ? 'env_override' : 'default' })
    } catch (error) {
      acpError = error instanceof Error ? error.message : String(error)
    }
    if (Object.hasOwn(PTY_FALLBACK_PRESETS, preset)) {
      try {
        const resolved = resolvePtyFallbackPreset(preset as keyof typeof PTY_FALLBACK_PRESETS, {}, env)
        const resolvedPath = resolveExecutable(resolved.command, env, options)
        if (resolvedPath) return DetectedAcpPresetSchema.parse({ preset, mode: 'cli_fallback', available: true,
          command: resolved.command, args: resolved.args ?? [], resolvedPath,
          source: envOverridden(env, 'PTY', preset) ? 'env_override' : 'default',
          ...(acpError && { reason: `Native ACP preset invalid: ${acpError}` }) })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return DetectedAcpPresetSchema.parse({ preset, mode: 'unavailable', available: false,
          command: ACP_PRESETS[preset].command, args: ACP_PRESETS[preset].args ?? [], resolvedPath: null,
          source: envOverridden(env, 'ACP', preset) ? 'env_override' : 'default',
          reason: `CLI fallback preset invalid: ${reason}` })
      }
    }
    return DetectedAcpPresetSchema.parse({ preset, mode: 'unavailable', available: false,
      command: ACP_PRESETS[preset].command, args: ACP_PRESETS[preset].args ?? [], resolvedPath: null,
      source: envOverridden(env, 'ACP', preset) ? 'env_override' : 'default',
      ...(acpError && { reason: `Native ACP preset invalid: ${acpError}` }) })
  })
}

export function pickPreferredAcpPreset(detected: readonly DetectedAcpPreset[]): DetectedAcpPreset | null {
  return detected.find(preset => preset.mode === 'acp' && preset.available)
    ?? detected.find(preset => preset.mode === 'cli_fallback' && preset.available)
    ?? null
}
