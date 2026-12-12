import { isAbsolute, join } from 'node:path'
import { z } from 'zod'

export const DAEMON_PORTS = { prod: 7420, dev: 7421 } as const
const absolute = z.string().refine(isAbsolute, 'Expected absolute path')
const origin = z.string().refine(value => /^https?:\/\/[^/*%?#@\\\s]+$/i.test(value) && URL.canParse(value),
  'Expected an HTTP(S) origin without wildcard, credentials, path, query or fragment').transform(value => new URL(value).origin)
export const DaemonConfigSchema = z.strictObject({
  mode: z.enum(['dev', 'prod']).default('dev'), host: z.string().min(1).default('127.0.0.1'),
  port: z.int().min(0).max(65535).optional(), repoRoot: absolute, vaultDir: absolute,
  webDistDir: absolute.optional(), runtimeDir: absolute.optional(), playbooksDir: absolute.optional(), authToken: z.string().min(1).optional(),
  corsOrigins: z.array(origin).optional(),
  worktreeRetentionHours: z.number().nonnegative().default(72),
  nodeHeartbeatTimeoutMs: z.int().positive().default(60000), maxConcurrentPlaybooks: z.int().positive().default(2),
}).transform(c => ({ ...c, port: c.port ?? DAEMON_PORTS[c.mode], runtimeDir: c.runtimeDir ?? join(c.repoRoot, '.runtime'),
  webDistDir: c.webDistDir ?? join(c.repoRoot, 'apps/web/dist'), playbooksDir: c.playbooksDir ?? join(c.vaultDir, 'playbooks') }))
