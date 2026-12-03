import { isAbsolute, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'

const path = z.string().refine(isAbsolute, 'Expected absolute path')
const interval = z.int().positive().max(2147483647)
export const WorkerConfig = z.strictObject({
  nodeId: z.string().min(1), daemonUrl: z.url({ protocol: /^https?$/ }),
  authToken: z.string().min(1).optional(), tags: z.array(z.string().min(1)).default([]),
  maxConcurrency: z.int().positive().default(1), repoRoot: path, vaultDir: path, runtimeDir: path,
  heartbeatIntervalMs: interval.default(10000), pollIntervalMs: interval.default(1000),
  reconnectBaseDelayMs: interval.default(250), reconnectMaxDelayMs: interval.default(30000),
})
export type WorkerConfig = z.output<typeof WorkerConfig>

export function readOptions(args: string[], env: NodeJS.ProcessEnv) {
  const { values } = parseArgs({ args, options: {
    id: { type: 'string' }, url: { type: 'string' }, token: { type: 'string' }, tags: { type: 'string' },
    'max-concurrency': { type: 'string' }, 'repo-root': { type: 'string' }, 'vault-dir': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) return undefined
  const root = resolve(values['repo-root'] ?? env.HITCH_REPO_ROOT ?? '.')
  const numeric = (raw?: string) => raw === undefined ? undefined : Number(raw)
  return WorkerConfig.parse({
    nodeId: values.id ?? env.HITCH_NODE_ID, daemonUrl: values.url ?? env.HITCH_DAEMON_URL,
    authToken: values.token ?? env.HITCH_AUTH_TOKEN,
    tags: (values.tags ?? env.HITCH_NODE_TAGS)?.split(',').map(tag => tag.trim()),
    maxConcurrency: numeric(values['max-concurrency'] ?? env.HITCH_NODE_MAX_CONCURRENCY),
    repoRoot: root, vaultDir: resolve(root, values['vault-dir'] ?? env.HITCH_VAULT_DIR ?? 'vault'),
    runtimeDir: resolve(root, env.HITCH_RUNTIME_DIR ?? '.runtime'),
    heartbeatIntervalMs: numeric(env.HITCH_NODE_HEARTBEAT_INTERVAL_MS),
    pollIntervalMs: numeric(env.HITCH_NODE_POLL_INTERVAL_MS),
    reconnectBaseDelayMs: numeric(env.HITCH_NODE_RECONNECT_BASE_DELAY_MS),
    reconnectMaxDelayMs: numeric(env.HITCH_NODE_RECONNECT_MAX_DELAY_MS),
  })
}
