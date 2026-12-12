import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { ACP_PRESET_PRIORITY, DetectedAcpPresetSchema, type AcpRegistry, type DetectedAcpPreset } from '@hitch/shared'
import { ACP_PRESETS, PTY_FALLBACK_PRESETS, resolveAcpPreset, resolvePtyFallbackPreset } from './presets.js'

type DetectOptions = { platform?: NodeJS.Platform; cwd?: string }

function pathApi(platform: NodeJS.Platform) {
  return platform === 'win32' ? path.win32 : path
}

export function environmentValue(env: NodeJS.ProcessEnv, name: string) {
  const key = Object.keys(env).findLast(candidate => candidate.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : env[key]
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
  // Native Windows can rule out misses before listing the directory for the stored spelling.
  if (process.platform === 'win32' && !fileExists(file, 'win32')) return null
  const directory = path.dirname(file)
  let entries: string[]
  try { entries = readdirSync(directory) }
  catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'EACCES'].includes(String(error.code))) return null
    throw error
  }
  const basename = path.basename(file)
  const lower = basename.toLowerCase()
  const entry = entries.includes(basename) ? basename : entries.find(name => name.toLowerCase() === lower)
  if (!entry) return null
  const matched = path.join(directory, entry)
  return process.platform === 'win32' || fileExists(matched, 'win32') ? matched : null
}

export function resolveExecutable(command: string, env: NodeJS.ProcessEnv = process.env,
  options: DetectOptions = {}): string | null {
  if (!command.trim() || command.includes('\0')) return null
  const platform = options.platform ?? process.platform
  const paths = pathApi(platform)
  const cwd = options.cwd ?? process.cwd()
  const hasSeparator = command.includes('/') || command.includes('\\')
  const searchPath = platform === 'win32' ? environmentValue(env, 'PATH') : env.PATH
  const directories = paths.isAbsolute(command) || hasSeparator
    ? [paths.isAbsolute(command) ? '' : cwd]
    : (searchPath ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean)
  const extensions = platform === 'win32'
    ? (environmentValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  const hasExtension = Boolean(paths.extname(command))
  const candidates = platform !== 'win32'
    ? [command]
    : [...(hasExtension ? [command] : []), ...extensions.map(extension => command + extension)]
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

export function detectAcpPresets(env: NodeJS.ProcessEnv = process.env, options: DetectOptions & { customProviders?: AcpRegistry['providers'] } = {}): DetectedAcpPreset[] {
  const detected = ACP_PRESET_PRIORITY.map(preset => {
    let acpError: string | undefined
    let nativePreset = ACP_PRESETS[preset]
    try {
      nativePreset = resolveAcpPreset(preset, {}, env)
      const resolvedPath = resolveExecutable(nativePreset.command, env, options)
      if (resolvedPath) return DetectedAcpPresetSchema.parse({ preset, mode: 'acp', available: true,
        command: nativePreset.command, args: nativePreset.args ?? [], resolvedPath,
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
          command: nativePreset.command, args: nativePreset.args ?? [], resolvedPath: null,
          source: envOverridden(env, 'ACP', preset) ? 'env_override' : 'default',
          reason: acpError ? `Native ACP preset invalid: ${acpError}; CLI fallback preset invalid: ${reason}` : `CLI fallback preset invalid: ${reason}` })
      }
    }
    return DetectedAcpPresetSchema.parse({ preset, mode: 'unavailable', available: false,
      command: nativePreset.command, args: nativePreset.args ?? [], resolvedPath: null,
      source: envOverridden(env, 'ACP', preset) ? 'env_override' : 'default',
      ...(acpError && { reason: `Native ACP preset invalid: ${acpError}` }) })
  })
  for (const preset of Object.keys(options.customProviders ?? {}).sort()) {
    if (Object.hasOwn(ACP_PRESETS, preset)) throw new Error('Cannot override builtin preset ' + preset)
    const provider = options.customProviders![preset]!
    const native = resolveExecutable(provider.command, env, options)
    const target = !native && provider.fallback ? provider.fallback : provider
    const resolvedPath = native ?? (provider.fallback && resolveExecutable(target.command, env, options)) ?? null
    detected.push(DetectedAcpPresetSchema.parse({ preset, label: provider.label, source: 'vault', available: !!resolvedPath,
      mode: native ? 'acp' : resolvedPath ? 'cli_fallback' : 'unavailable', command: target.command, args: target.args,
      resolvedPath, ...(!resolvedPath && { reason: 'No executable found for ' + preset }) }))
  }
  return detected
}

export function detectHerdrCli(env: NodeJS.ProcessEnv = process.env, options: DetectOptions = {}) {
  const command = env.HITCH_HERDR_COMMAND ?? 'hc'
  if ((options.platform ?? process.platform) === 'win32' && env.HITCH_ENABLE_WINDOWS_HERDR !== '1') {
    return { available: false, command, resolvedPath: null, reason: 'Windows ConPTY disabled; set HITCH_ENABLE_WINDOWS_HERDR=1 to enable' }
  }
  const resolvedPath = resolveExecutable(command, env, options)
  return { available: !!resolvedPath, command, resolvedPath, reason: resolvedPath ? undefined : 'hc executable not found' }
}

export function pickPreferredAcpPreset(detected: readonly DetectedAcpPreset[]): DetectedAcpPreset | null {
  return detected.find(preset => preset.mode === 'acp' && preset.available)
    ?? detected.find(preset => preset.mode === 'cli_fallback' && preset.available)
    ?? null
}
