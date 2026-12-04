import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, posix, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { compileRole, loadVault, materializeWorkspaceFiles, validateVault } from '@hitch/core-assets'
import type { Blackboard } from '@hitch/core-blackboard'
import { PtyFallbackDriver, WorktreeManager } from '@hitch/core-drivers'
import { ApprovalSchema, RunSchema } from '@hitch/shared'
import { z } from 'zod'
import { loadPlaybooks, validatePlaybook } from './playbook.js'

const natural = z.int().nonnegative()

export const ReflectorScanOptionsSchema = z.strictObject({
  since: natural.optional(),
  lookbackMs: natural.default(7 * 86400000),
  costThresholdUsd: z.number().nonnegative().default(1),
  durationThresholdMs: natural.default(300000),
})
export type ReflectorScanOptions = z.input<typeof ReflectorScanOptionsSchema>

export const ReflectionProposalSchema = z.strictObject({
  targetPath: z.string().min(1),
  content: z.string(),
  rationale: z.string().min(1),
  summary: z.string().min(1),
})
export type ReflectionProposal = z.infer<typeof ReflectionProposalSchema>

export const ReflectionSignalsSchema = z.strictObject({
  runs: RunSchema.pick({
    id: true,
    role_id: true,
    status: true,
    compiled_config_hash: true,
    cost_usd: true,
    error_summary: true,
  }).extend({
    durationMs: natural.nullable(),
    reasons: z.enum(['failed', 'aborted', 'timeout', 'high_cost']).array(),
  }).array(),
  rejections: ApprovalSchema.pick({
    id: true,
    source: true,
    action_summary: true,
    decision_note: true,
    task_id: true,
    run_id: true,
  }).array(),
})
export type ReflectionSignals = z.infer<typeof ReflectionSignalsSchema>

const ReflectionStatsSchema = z.strictObject({
  failedRuns: natural,
  abortedRuns: natural,
  timeoutRuns: natural,
  highCostRuns: natural,
  rejectedApprovals: natural,
  proposalCount: natural,
})

const ReflectionChangesSchema = z.strictObject({
  branch: z.string(),
  commit: z.string(),
  diffSummary: z.string(),
  worktreePath: z.string().nullable(),
  hashes: z.strictObject({
    roleId: z.string(),
    beforeHash: z.string(),
    afterHash: z.string(),
    changed: z.boolean(),
  }).array(),
})

export const ReflectionReportSchema = z.strictObject({
  id: z.uuid(),
  since: natural,
  until: natural,
  stats: ReflectionStatsSchema,
  signals: ReflectionSignalsSchema,
  proposals: ReflectionProposalSchema.omit({ content: true }).array(),
  changes: ReflectionChangesSchema.nullable(),
  error: z.string().nullable(),
  reportMd: z.string(),
})
export type ReflectionReport = z.infer<typeof ReflectionReportSchema>

export interface ReflectionReportSummary {
  id: string
  since: number
  until: number
  branch: string | null
  commit: string | null
  proposalCount: number
  error: string | null
}

export type ReflectorAnalyzer = (
  history: ReflectionSignals,
  assets: Readonly<Record<string, string>>,
) => Promise<unknown>

export interface ReflectorOptions {
  board: Blackboard
  repoRoot: string
  reportsDir: string
  vaultDir?: string
  baseBranch?: string
  analyzer?: ReflectorAnalyzer
  worktreeManager?: Pick<WorktreeManager, 'createWorktree' | 'removeWorktree'>
  worktreesRoot?: string
  keepWorktree?: boolean
}

const execFileAsync = promisify(execFile)

export function validateProposalPath(input: string): string {
  if (!input || /[\\:\x00-\x1f\x7f]/u.test(input) || input.startsWith('/') || input.endsWith('/')) {
    throw new Error('Disallowed proposal path: ' + input)
  }
  const parts = input.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error('Disallowed proposal path: ' + input)
  }
  const normalized = posix.normalize(input)
  if (normalized !== input || !/^vault\/(skills|prompts)\/.+/.test(normalized)) {
    throw new Error('Disallowed proposal path: ' + input)
  }
  if (parts.some(part => /^(\.git|AGENTS\.md|CLAUDE\.md)$/i.test(part))) {
    throw new Error('Disallowed proposal path: ' + input)
  }
  return normalized
}

function validateProposalSet(raw: unknown): ReflectionProposal[] {
  const parsed = ReflectionProposalSchema.array().parse(raw)
  const seen = new Set<string>()
  const normalized = parsed.map(item => {
    const targetPath = validateProposalPath(item.targetPath)
    if (seen.has(targetPath)) throw new Error('Duplicate proposal path: ' + targetPath)
    seen.add(targetPath)
    return { ...item, targetPath }
  })
  const sorted = [...seen].sort()
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.startsWith(sorted[i - 1]! + '/')) {
      throw new Error('Conflicting proposal paths: ' + sorted[i - 1]! + ' and ' + sorted[i]!)
    }
  }
  return normalized
}

function linkKey(path: string): string {
  if (process.platform === 'darwin') return path.toLowerCase().normalize('NFC')
  return process.platform === 'linux' ? path : path.toLowerCase()
}

async function readTrackedLinks(worktreePath: string) {
  const paths = new Set<string>()
  const identities = new Set<string>()
  let pending = ''
  const result = await new PtyFallbackDriver().run({
    command: 'git', args: ['ls-files', '--stage', '-z', '--', 'vault'], cwd: worktreePath,
    timeoutMs: 30000, maxOutputChars: 4096,
    onOutput({ stream, chunk }) {
      if (stream !== 'stdout') return
      const entries = (pending + chunk).split('\0')
      pending = entries.pop()!
      for (const entry of entries) {
        if (!entry.startsWith('120000 ')) continue
        const path = entry.slice(entry.indexOf('\t') + 1)
        paths.add(linkKey(path))
        // A volume can resolve different spellings to the same link placeholder.
        const stat = lstatSync(join(worktreePath, path), { bigint: true, throwIfNoEntry: false })
        if (stat) identities.add(`${stat.dev}:${stat.ino}`)
      }
    },
  })
  if (result.timedOut) throw new Error('git ls-files timed out')
  if (!result.ok) throw new Error(`git ls-files failed (${result.exitCode}): ${result.stderr}`)
  return { paths, identities }
}

function assertSafeWorktreeTarget(worktreePath: string, normalizedTarget: string, trackedLinks: Awaited<ReturnType<typeof readTrackedLinks>>): void {
  const realRoot = realpathSync(worktreePath)
  const vaultRoot = join(realRoot, 'vault')
  const vaultStat = lstatSync(vaultRoot, { throwIfNoEntry: false })
  if (!vaultStat || vaultStat.isSymbolicLink() || !vaultStat.isDirectory()) {
    throw new Error('Expected non-symlink vault directory in worktree')
  }
  const realVaultRoot = realpathSync(vaultRoot)
  if (realVaultRoot !== vaultRoot) {
    throw new Error('Vault directory escapes worktree')
  }
  const parts = normalizedTarget.split('/')
  const allowedBase = join(realVaultRoot, parts[1]!)
  let current = realRoot
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]!)
    if (trackedLinks.paths.has(linkKey(parts.slice(0, i + 1).join('/')))) {
      throw new Error('Disallowed symlink in proposal path: ' + normalizedTarget)
    }
    const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false })
    if (!stat) continue
    if (stat.isSymbolicLink() || trackedLinks.identities.has(`${stat.dev}:${stat.ino}`)) {
      throw new Error('Disallowed symlink in proposal path: ' + normalizedTarget)
    }
    const isLast = i === parts.length - 1
    if (!isLast && !stat.isDirectory()) {
      throw new Error('Expected directory in proposal path: ' + normalizedTarget)
    }
    if (isLast && !stat.isFile()) {
      throw new Error('Expected file at proposal path: ' + normalizedTarget)
    }
    const realCurrent = realpathSync(current)
    const boundary = i === 0 ? realVaultRoot : allowedBase
    const rel = relative(boundary, realCurrent)
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new Error('Proposal path escapes allowed vault scope: ' + normalizedTarget)
    }
  }
}

function formatReportMarkdown(params: {
  id: string
  since: number
  until: number
  stats: z.infer<typeof ReflectionStatsSchema>
  signals: ReflectionSignals
  proposals: Omit<ReflectionProposal, 'content'>[]
  changes: z.infer<typeof ReflectionChangesSchema> | null
  error: string | null
}): string {
  const { id, since, until, stats, signals, proposals, changes, error } = params
  const lines: string[] = [
    `# Reflection ${id}`,
    '',
    `Window: ${since} – ${until}`,
    '',
    '## Summary',
    `- Failed runs: ${stats.failedRuns}`,
    `- Aborted runs: ${stats.abortedRuns}`,
    `- Timeout runs: ${stats.timeoutRuns}`,
    `- High-cost runs: ${stats.highCostRuns}`,
    `- Rejected approvals: ${stats.rejectedApprovals}`,
    `- Proposals: ${stats.proposalCount}`,
    '',
    `## Runs (${signals.runs.length})`,
    ...(signals.runs.length
      ? signals.runs.map(r =>
          `- [${r.role_id}] ${r.reasons.join(', ')} (status=${r.status}, cost=$${r.cost_usd ?? 0}, durationMs=${r.durationMs ?? 'n/a'}, hash=${r.compiled_config_hash}): ${r.error_summary ?? r.id}`)
      : ['- None']),
    '',
    `## Rejections (${signals.rejections.length})`,
    ...(signals.rejections.length
      ? signals.rejections.map(r =>
          `- [${r.source}] task=${r.task_id} ${r.action_summary}: ${r.decision_note ?? '(no note)'}`)
      : ['- None']),
    '',
    `## Proposals (${proposals.length})`,
    ...(proposals.length
      ? proposals.map(p => `- ${p.targetPath}: ${p.summary} — ${p.rationale}`)
      : ['- None']),
  ]
  if (changes) {
    lines.push(
      '',
      '## Changes',
      `- Branch: ${changes.branch}`,
      `- Commit: ${changes.commit}`,
      '',
      '```text',
      changes.diffSummary,
      '```',
      '',
      '### Compiled Config Hash Diff',
      ...changes.hashes.map(h =>
        `- ${h.roleId}: ${h.beforeHash} → ${h.afterHash} (${h.changed ? 'changed' : 'unchanged'})`),
    )
  }
  if (error) {
    lines.push('', '## Error', `- ${error}`)
  }
  return lines.join('\n')
}

export class Reflector {
  private readonly manager: Pick<WorktreeManager, 'createWorktree' | 'removeWorktree'>

  constructor(private readonly options: ReflectorOptions) {
    this.manager = options.worktreeManager ?? new WorktreeManager()
  }

  scanSignals(input: ReflectorScanOptions = {}) {
    const config = ReflectorScanOptionsSchema.parse(input)
    const until = Date.now()
    const since = config.since ?? Math.max(0, until - config.lookbackMs)
    const runs: ReflectionSignals['runs'] = []
    for (const row of this.options.board.runs.list({ since })) {
      if (row.started_at > until) continue
      const { id, role_id, status, compiled_config_hash, cost_usd, error_summary } = row
      const durationMs = row.ended_at === null ? null : Math.max(0, row.ended_at - row.started_at)
      const reasons: typeof runs[number]['reasons'] = []
      if (status === 'failed' || status === 'aborted') reasons.push(status)
      if (
        /time(?:d[ -]?)?out|超时/i.test(error_summary ?? '')
        || (durationMs !== null && durationMs >= config.durationThresholdMs)
      ) {
        reasons.push('timeout')
      }
      if (cost_usd !== null && cost_usd >= config.costThresholdUsd) reasons.push('high_cost')
      if (reasons.length) {
        runs.push({ id, role_id, status, compiled_config_hash, cost_usd, error_summary, durationMs, reasons })
      }
    }
    const rejections = this.options.board.approvals
      .list({ since, status: 'rejected' })
      .filter(row => (row.decided_at ?? row.created_at) <= until)
      .map(({ id, source, task_id, run_id, action_summary, decision_note }) => ({
        id,
        source,
        task_id,
        run_id,
        action_summary,
        decision_note,
      }))
    return { since, until, signals: { runs, rejections } }
  }

  private async apply(id: string, proposals: ReflectionProposal[]) {
    const { repoRoot, baseBranch, worktreesRoot, keepWorktree } = this.options
    const taskId = 'reflect-' + id
    const { worktreePath, branch } = await this.manager.createWorktree({
      taskId,
      repoRoot,
      baseBranch,
      worktreesRoot,
    })
    let keepBranch = false
    let retainWorktree = false
    try {
      // Git can check out mode 120000 as a regular file when core.symlinks is false.
      const trackedLinks = await readTrackedLinks(worktreePath)
      for (const item of proposals) {
        assertSafeWorktreeTarget(worktreePath, item.targetPath, trackedLinks)
      }
      const dir = join(realpathSync(worktreePath), 'vault')
      const before = loadVault(dir)
      materializeWorkspaceFiles(
        worktreePath,
        proposals.map(p => ({ relativePath: p.targetPath, content: p.content })),
      )
      const after = loadVault(dir)
      const validation = validateVault(after)
      if (!validation.ok) throw new Error('Vault validation failed: ' + JSON.stringify(validation.errors))
      const books = join(dir, 'playbooks')
      if (lstatSync(books, { throwIfNoEntry: false })) {
        for (const book of loadPlaybooks(books).values()) validatePlaybook(book, after)
      }
      const hashes = Array.from(before.roles.keys(), roleId => {
        const config = { roleId, resolveSecrets: false }
        const beforeHash = compileRole(before, config).compiledConfigHash
        const afterHash = compileRole(after, config).compiledConfigHash
        return { roleId, beforeHash, afterHash, changed: beforeHash !== afterHash }
      })
      const git = async (...args: string[]) =>
        (await execFileAsync('git', args, { cwd: worktreePath, timeout: 30000 })).stdout.trim()
      await git('--literal-pathspecs', 'add', '--', ...proposals.map(p => p.targetPath))
      const diffSummary = await git('diff', '--cached', '--stat')
      if (!diffSummary) return null
      await git(
        '-c',
        'user.name=Hitch Reflector',
        '-c',
        'user.email=reflector@hitch.invalid',
        'commit',
        '-m',
        'Reflect on run history ' + id,
      )
      const commit = await git('rev-parse', 'HEAD')
      keepBranch = true
      retainWorktree = Boolean(keepWorktree)
      return { branch, commit, diffSummary, worktreePath: retainWorktree ? worktreePath : null, hashes }
    } finally {
      if (!retainWorktree) {
        await this.manager.removeWorktree(repoRoot, taskId, {
          force: true,
          deleteBranch: !keepBranch,
          worktreesRoot,
        })
      }
    }
  }

  async reflect(input: ReflectorScanOptions = {}): Promise<ReflectionReport> {
    const window = this.scanSignals(input)
    const { runs, rejections } = window.signals
    const id = randomUUID()
    const { analyzer, repoRoot, reportsDir, board, worktreesRoot } = this.options
    let proposals: ReflectionProposal[] = []
    let result: ReflectionReport['changes'] = null
    let error: string | null = null
    if (analyzer && (runs.length || rejections.length)) {
      try {
        const realRepoRoot = realpathSync(repoRoot)
        const expectedVaultDir = join(realRepoRoot, 'vault')
        const configuredVaultDir = this.options.vaultDir ?? expectedVaultDir
        const vaultStat = lstatSync(configuredVaultDir, { throwIfNoEntry: false })
        if (!vaultStat || vaultStat.isSymbolicLink() || !vaultStat.isDirectory() || realpathSync(configuredVaultDir) !== expectedVaultDir) {
          throw new Error('Configured vault differs from repository vault')
        }
        const vault = loadVault(expectedVaultDir)
        const assets = Object.fromEntries([
          ...Array.from(vault.skills, ([skillId, skill]) => ['vault/skills/' + skillId + '/SKILL.md', skill.source]),
          ...Array.from(vault.prompts, ([promptPath, content]) => ['vault/' + promptPath, content]),
        ])
        proposals = validateProposalSet(await analyzer(structuredClone(window.signals), assets))
        if (proposals.length) result = await this.apply(id, proposals)
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause)
      }
    }
    const summaries = proposals.map(({ targetPath, rationale, summary }) => ({ targetPath, rationale, summary }))
    const stats = {
      failedRuns: runs.filter(r => r.reasons.includes('failed')).length,
      abortedRuns: runs.filter(r => r.reasons.includes('aborted')).length,
      timeoutRuns: runs.filter(r => r.reasons.includes('timeout')).length,
      highCostRuns: runs.filter(r => r.reasons.includes('high_cost')).length,
      rejectedApprovals: rejections.length,
      proposalCount: summaries.length,
    }
    const reportMd = formatReportMarkdown({
      id,
      since: window.since,
      until: window.until,
      stats,
      signals: window.signals,
      proposals: summaries,
      changes: result,
      error,
    })
    const report = ReflectionReportSchema.parse({
      id,
      ...window,
      stats,
      proposals: summaries,
      changes: result,
      error,
      reportMd,
    })
    const basePath = join(reportsDir, id)
    try {
      mkdirSync(reportsDir, { recursive: true })
      writeFileSync(basePath + '.md', reportMd)
      writeFileSync(basePath + '.tmp', JSON.stringify(report, null, 2))
      renameSync(basePath + '.tmp', basePath + '.json')
      board.events.append({
        event_type: 'reflection_completed',
        payload_json: JSON.stringify({
          id,
          branch: result?.branch ?? null,
          commit: result?.commit ?? null,
          proposalCount: summaries.length,
          error,
        }),
      })
    } catch (cause) {
      for (const ext of ['.md', '.tmp', '.json']) rmSync(basePath + ext, { force: true })
      if (result) {
        if (result.worktreePath) {
          await this.manager.removeWorktree(repoRoot, 'reflect-' + id, {
            force: true,
            deleteBranch: true,
            worktreesRoot,
          })
        } else {
          await execFileAsync('git', ['update-ref', '-d', 'refs/heads/' + result.branch, result.commit], {
            cwd: repoRoot,
            timeout: 30000,
          })
        }
      }
      throw cause
    }
    return report
  }

  listReports(): ReflectionReportSummary[] {
    const dir = this.options.reportsDir
    if (!lstatSync(dir, { throwIfNoEntry: false })) return []
    return readdirSync(dir)
      .filter(name => name.endsWith('.json'))
      .map(name => {
        const { id, since, until, proposals, changes, error } = ReflectionReportSchema.parse(
          JSON.parse(readFileSync(join(dir, name), 'utf8')),
        )
        return {
          id,
          since,
          until,
          branch: changes?.branch ?? null,
          commit: changes?.commit ?? null,
          proposalCount: proposals.length,
          error,
        }
      })
      .sort((a, b) => b.until - a.until || b.id.localeCompare(a.id))
  }
}
