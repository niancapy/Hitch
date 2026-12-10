import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isSecretRef, MainAgentRuntimeSchema, type MainAgentRuntime } from '@hitch/shared'

function canPersist(runtime: MainAgentRuntime) {
  if (runtime.driver === 'acp') return runtime.command === undefined && runtime.args === undefined
  const provider = runtime.provider
  return (!provider?.apiKey || isSecretRef(provider.apiKey)) &&
    !Object.keys(provider?.headers ?? {}).some(name => /auth|key|token|cookie|secret/i.test(name))
}

export function readRuntime(dir: string) {
  const path = join(dir, 'main-agent-runtime.json')
  let text: string
  try { text = readFileSync(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const parsed = MainAgentRuntimeSchema.safeParse(JSON.parse(text))
    if (parsed.success && canPersist(parsed.data)) return parsed.data
  } catch (error) { if (!(error instanceof SyntaxError)) throw error }
  console.error('Ignoring invalid or sensitive main-agent-runtime.json')
}

export function saveRuntime(dir: string, runtime: MainAgentRuntime) {
  const path = join(dir, 'main-agent-runtime.json')
  if (!canPersist(runtime)) { rmSync(path, { force: true }); return }
  mkdirSync(dir, { recursive: true })
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, JSON.stringify(runtime), { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}
