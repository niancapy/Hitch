import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { compileRole, loadVault, validateVault } from '@hitch/core-assets'
import { createBlackboard, type Blackboard } from '@hitch/core-blackboard'
import { WorktreeManager } from '@hitch/core-drivers'
import {
  Reflector,
  ReflectionReportSchema,
  validateProposalPath,
  type ReflectorAnalyzer,
} from '../src/reflector.js'

const stockVaultDir = fileURLToPath(new URL('../../../vault/', import.meta.url))

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function listBranches(cwd: string): string[] {
  return git(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/')
    .split('\n')
    .filter(Boolean)
    .sort()
}

function initFixtureRepo(root: string): { repoRoot: string; vaultDir: string; reportsDir: string; mainCommit: string } {
  const repoRoot = join(root, 'repo')
  const vaultDir = join(repoRoot, 'vault')
  const reportsDir = join(root, 'reports')
  mkdirSync(repoRoot, { recursive: true })
  cpSync(stockVaultDir, vaultDir, { recursive: true, filter: p => !p.endsWith('/.git') })
  writeFileSync(join(repoRoot, 'AGENTS.md'), '# Protected Repo Rules\n')
  mkdirSync(join(repoRoot, 'scripts'), { recursive: true })
  writeFileSync(join(repoRoot, 'scripts', 'promote.sh'), '#!/bin/sh\necho promote\n')
  mkdirSync(join(repoRoot, 'packages', 'seed', 'src'), { recursive: true })
  writeFileSync(join(repoRoot, 'packages', 'seed', 'src', 'main.ts'), 'export const seed = true\n')

  git(repoRoot, 'init', '-b', 'main')
  git(repoRoot, 'add', '.')
  git(repoRoot, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@hitch.invalid', 'commit', '-m', 'init fixture')
  const mainCommit = git(repoRoot, 'rev-parse', 'HEAD')
  return { repoRoot, vaultDir, reportsDir, mainCommit }
}

function seedAbnormalSignals(board: Blackboard) {
  const task = board.tasks.create({ title: 'Implement feature', goal_md: 'Ship feature', created_by: 'owner' })
  const failedRun = board.runs.finish(
    board.runs.start({
      task_id: task.id,
      role_id: 'coder',
      node_id: 'local',
      driver_type: 'acp',
      compiled_config_hash: 'hash-coder-1',
    }).id,
    { status: 'failed', cost_usd: 0.4, error_summary: 'Typecheck failed on strict mode' },
  )
  const timeoutRun = board.runs.finish(
    board.runs.start({
      task_id: task.id,
      role_id: 'coder',
      node_id: 'local',
      driver_type: 'acp',
      compiled_config_hash: 'hash-coder-2',
    }).id,
    { status: 'aborted', cost_usd: 0.2, error_summary: 'Operation timed out after 300s' },
  )
  const expensiveRun = board.runs.finish(
    board.runs.start({
      task_id: task.id,
      role_id: 'reviewer',
      node_id: 'local',
      driver_type: 'acp',
      compiled_config_hash: 'hash-reviewer-1',
    }).id,
    { status: 'succeeded', cost_usd: 4.75 },
  )
  const normalRun = board.runs.finish(
    board.runs.start({
      task_id: task.id,
      role_id: 'reviewer',
      node_id: 'local',
      driver_type: 'acp',
      compiled_config_hash: 'hash-reviewer-2',
    }).id,
    { status: 'succeeded', cost_usd: 0.05 },
  )
  const pendingApproval = board.approvals.createPending({
    task_id: task.id,
    run_id: failedRun.id,
    source: 'playbook_gate',
    action_summary: 'Approve implementation plan',
    payload_json: '{"stage":"gate"}',
  })
  const rejection = board.approvals.decide(pendingApproval.id, {
    status: 'rejected',
    decision_note: 'Add negative boundary tests for symlink escapes',
    decided_via: 'cli',
  })
  return { task, failedRun, timeoutRun, expensiveRun, normalRun, rejection }
}

describe('Reflector (L2 asset optimization and security boundaries)', () => {
  let root: string
  let board: Blackboard
  let repoRoot: string
  let vaultDir: string
  let reportsDir: string
  let mainCommit: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hitch-reflector-'))
    board = createBlackboard(join(root, 'blackboard.sqlite'))
    const fixture = initFixtureRepo(root)
    repoRoot = fixture.repoRoot
    vaultDir = fixture.vaultDir
    reportsDir = fixture.reportsDir
    mainCommit = fixture.mainCommit
  })

  afterEach(() => {
    board.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('scans failed, aborted/timeout, high-cost runs and rejected approvals into JSON + Markdown reports and events', async () => {
    const { failedRun, timeoutRun, expensiveRun, normalRun, rejection } = seedAbnormalSignals(board)
    const reflector = new Reflector({ board, repoRoot, vaultDir, reportsDir })

    const report = await reflector.reflect({ costThresholdUsd: 1.5, durationThresholdMs: 60000 })
    expect(ReflectionReportSchema.parse(report)).toEqual(report)
    expect(report.error).toBeNull()
    expect(report.changes).toBeNull()
    expect(report.proposals).toEqual([])

    const runMap = new Map(report.signals.runs.map(r => [r.id, r]))
    expect(runMap.has(normalRun.id)).toBe(false)
    expect(runMap.get(failedRun.id)?.reasons).toEqual(['failed'])
    expect(runMap.get(timeoutRun.id)?.reasons).toEqual(['aborted', 'timeout'])
    expect(runMap.get(expensiveRun.id)?.reasons).toEqual(['high_cost'])
    expect(report.signals.rejections).toEqual([
      {
        id: rejection.id,
        source: 'playbook_gate',
        task_id: rejection.task_id,
        run_id: failedRun.id,
        action_summary: 'Approve implementation plan',
        decision_note: 'Add negative boundary tests for symlink escapes',
      },
    ])
    expect(report.stats).toEqual({
      failedRuns: 1,
      abortedRuns: 1,
      timeoutRuns: 1,
      highCostRuns: 1,
      rejectedApprovals: 1,
      proposalCount: 0,
    })

    // Also verifies durationThresholdMs === 0 catches completed runs by elapsed duration.
    const durationScan = reflector.scanSignals({ costThresholdUsd: 100, durationThresholdMs: 0 })
    expect(durationScan.signals.runs.find(r => r.id === normalRun.id)?.reasons).toContain('timeout')

    // Report files persisted as JSON + Markdown and recorded in board.events.
    expect(existsSync(join(reportsDir, report.id + '.json'))).toBe(true)
    expect(existsSync(join(reportsDir, report.id + '.md'))).toBe(true)
    expect(readFileSync(join(reportsDir, report.id + '.md'), 'utf8')).toContain('Add negative boundary tests for symlink escapes')
    expect(report.reportMd).toContain('Typecheck failed on strict mode')
    expect(reflector.listReports()).toEqual([
      { id: report.id, since: report.since, until: report.until, branch: null, commit: null, proposalCount: 0, error: null },
    ])
    const events = board.events.listAfterSeq({ afterSeq: 0 })
    expect(events).toHaveLength(1)
    expect(events[0]?.event_type).toBe('reflection_completed')
    expect(JSON.parse(events[0]!.payload_json)).toMatchObject({ id: report.id, error: null, branch: null })
    expect(listBranches(repoRoot)).toEqual(['main'])
  })

  it('applies valid skill and prompt proposals on isolated hitch-dev/reflect-<id> branch with vault check and hash diff while leaving main untouched', async () => {
    seedAbnormalSignals(board)
    writeFileSync(join(repoRoot, '.git/info/attributes'), 'vault/prompts/coder.md text\n')
    const baselineVault = loadVault(vaultDir)
    const beforeCoderHash = compileRole(baselineVault, { roleId: 'coder', resolveSecrets: false }).compiledConfigHash
    const beforeReviewerHash = compileRole(baselineVault, { roleId: 'reviewer', resolveSecrets: false }).compiledConfigHash

    const updatedPrompt = readFileSync(join(vaultDir, 'prompts/coder.md'), 'utf8') + '\r\n- 运行边界安全测试并核对回滚清理。\r\n'
    const updatedSkill = readFileSync(join(vaultDir, 'skills/tdd-self-dev/SKILL.md'), 'utf8') + '\n5. 严格验证路径白名单与符号链接隔离。\n'

    const analyzer: ReflectorAnalyzer = vi.fn(async (history, assets) => {
      expect(history.runs.length).toBeGreaterThan(0)
      expect(history.rejections.length).toBe(1)
      expect(assets['vault/prompts/coder.md']).toBeDefined()
      expect(assets['vault/skills/tdd-self-dev/SKILL.md']).toBeDefined()
      return [
        {
          targetPath: 'vault/prompts/coder.md',
          content: updatedPrompt,
          summary: 'Reinforce boundary test checklist in coder prompt',
          rationale: 'Rejection note requested symlink escape boundary tests',
        },
        {
          targetPath: 'vault/skills/tdd-self-dev/SKILL.md',
          content: updatedSkill,
          summary: 'Add path whitelist verification step to tdd-self-dev skill',
          rationale: 'Prevent regressions on L2 path validation',
        },
      ]
    })

    const reflector = new Reflector({ board, repoRoot, vaultDir, reportsDir, analyzer })
    const report = await reflector.reflect({ costThresholdUsd: 1.5 })

    expect(report.error).toBeNull()
    expect(report.changes).not.toBeNull()
    const expectedBranch = 'hitch-dev/reflect-' + report.id
    expect(report.changes?.branch).toBe(expectedBranch)
    expect(report.changes?.worktreePath).toBeNull()
    expect(report.changes?.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(report.changes?.diffSummary).toContain('vault/prompts/coder.md')
    expect(report.changes?.diffSummary).toContain('vault/skills/tdd-self-dev/SKILL.md')

    // Verify compiled_config_hash diff accurately reflects affected vs unaffected roles.
    const coderDiff = report.changes?.hashes.find(h => h.roleId === 'coder')
    const reviewerDiff = report.changes?.hashes.find(h => h.roleId === 'reviewer')
    expect(coderDiff?.beforeHash).toBe(beforeCoderHash)
    expect(coderDiff?.afterHash).not.toBe(beforeCoderHash)
    expect(coderDiff?.changed).toBe(true)
    expect(reviewerDiff).toEqual({
      roleId: 'reviewer',
      beforeHash: beforeReviewerHash,
      afterHash: beforeReviewerHash,
      changed: false,
    })

    // Verify main branch and main working tree are completely untouched.
    expect(git(repoRoot, 'rev-parse', 'refs/heads/main')).toBe(mainCommit)
    expect(git(repoRoot, 'status', '--porcelain')).toBe('')
    expect(listBranches(repoRoot)).toEqual([expectedBranch, 'main'].sort())

    // Verify committed files on the reflection branch pass vault validation and match proposals.
    for (const [path, proposal] of [['vault/prompts/coder.md', updatedPrompt], ['vault/skills/tdd-self-dev/SKILL.md', updatedSkill]] as const) {
      const expectedBlob = execFileSync('git', ['hash-object', '--path', path, '--stdin'], {
        cwd: repoRoot, input: proposal, timeout: 15000, encoding: 'utf8',
      }).trim()
      expect(git(repoRoot, 'rev-parse', `${expectedBranch}:${path}`)).toBe(expectedBlob)
    }
    expect(validateVault(loadVault(vaultDir)).ok).toBe(true)

    // Verify temporary worktree was cleaned up (only primary worktree remains).
    const worktrees = await new WorktreeManager().listWorktrees(repoRoot)
    expect(worktrees).toHaveLength(1)

    // Verify Markdown report includes branch, commit, and hash diff.
    expect(report.reportMd).toContain(expectedBranch)
    expect(report.reportMd).toContain(report.changes!.commit)
    expect(report.reportMd).toContain(coderDiff!.afterHash)
  })

  it.each([
    'AGENTS.md',
    'CLAUDE.md',
    'scripts/promote.sh',
    'packages/seed/src/main.ts',
    'vault/mcps.yaml',
    'vault/roles/coder.yaml',
    'vault/skills/../mcps.yaml',
    'vault/prompts/../../AGENTS.md',
    '/etc/passwd',
    '/vault/prompts/coder.md',
    'vault/prompts/bad\0name.md',
    'vault\\prompts\\coder.md',
    'vault/prompts/./coder.md',
    'vault/prompts/AGENTS.md',
    'vault/skills/.git/config',
  ])('blocks disallowed or traversal proposal path %s without writing or leaving branches/worktrees', async badPath => {
    expect(() => validateProposalPath(badPath)).toThrow('Disallowed proposal path')
    seedAbnormalSignals(board)
    const analyzer: ReflectorAnalyzer = async () => [
      { targetPath: badPath, content: 'pwned', summary: 'bad', rationale: 'test' },
    ]
    const reflector = new Reflector({ board, repoRoot, vaultDir, reportsDir, analyzer })
    const report = await reflector.reflect()

    expect(report.error).toContain('Disallowed proposal path')
    expect(report.changes).toBeNull()
    expect(report.proposals).toEqual([])
    expect(listBranches(repoRoot)).toEqual(['main'])
    expect(git(repoRoot, 'rev-parse', 'refs/heads/main')).toBe(mainCommit)
    expect(git(repoRoot, 'status', '--porcelain')).toBe('')
    expect(await new WorktreeManager().listWorktrees(repoRoot)).toHaveLength(1)
  })

  it('blocks symlink escapes (external file, internal non-whitelisted file, symlinked dir, and dangling symlink) with zero residual branches/worktrees', async () => {
    const outsideTarget = join(root, 'outside-secret.txt')
    writeFileSync(outsideTarget, 'outside-original')

    // Exercise the Windows checkout representation even on systems with native symlinks.
    git(repoRoot, 'config', 'core.symlinks', 'false')
    for (const [name, target] of [
      ['escape-agents.md', '../../AGENTS.md'], ['escape-mcps.md', '../mcps.yaml'],
      ['escape-dir', '../..'], ['escape-dangling.md', join(root, 'dangling-outside.txt')],
    ] as const) {
      const path = 'vault/prompts/' + name
      writeFileSync(join(repoRoot, path), target)
      const blob = git(repoRoot, 'hash-object', '-w', '--no-filters', path)
      git(repoRoot, 'update-index', '--add', '--cacheinfo', `120000,${blob},${path}`)
    }
    git(repoRoot, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@hitch.invalid', 'commit', '-m', 'add symlink traps')
    const trapCommit = git(repoRoot, 'rev-parse', 'HEAD')

    seedAbnormalSignals(board)
    const cases = [
      'vault/prompts/escape-agents.md',
      'vault/prompts/escape-mcps.md',
      'vault/prompts/escape-dir/scripts/promote.sh',
      'vault/prompts/escape-dangling.md',
    ]

    for (const target of cases) {
      const reflector = new Reflector({
        board,
        repoRoot,
        vaultDir,
        reportsDir,
        analyzer: async () => [{ targetPath: target, content: 'hijacked', summary: 'symlink', rationale: 'escape test' }],
      })
      const report = await reflector.reflect()
      expect(report.error).toMatch(/Disallowed symlink in proposal path/)
      expect(report.changes).toBeNull()
      expect(listBranches(repoRoot)).toEqual(['main'])
      expect(git(repoRoot, 'rev-parse', 'refs/heads/main')).toBe(trapCommit)
      expect(await new WorktreeManager().listWorktrees(repoRoot)).toHaveLength(1)
    }

    // Confirm protected targets and outside path were never modified or created.
    expect(readFileSync(join(repoRoot, 'AGENTS.md'), 'utf8')).toBe('# Protected Repo Rules\n')
    expect(readFileSync(join(repoRoot, 'scripts/promote.sh'), 'utf8')).toBe('#!/bin/sh\necho promote\n')
    expect(existsSync(join(root, 'dangling-outside.txt'))).toBe(false)
    expect(readFileSync(outsideTarget, 'utf8')).toBe('outside-original')
  })

  it('recognizes equivalent Unicode spellings of an indexed link placeholder', async () => {
    seedAbnormalSignals(board)
    git(repoRoot, 'config', 'core.symlinks', 'false')
    const path = 'vault/prompts/café.md'
    const alternate = path.normalize('NFD')
    const blob = git(repoRoot, 'rev-parse', 'HEAD:vault/prompts/coder.md')
    git(repoRoot, 'update-index', '--add', '--cacheinfo', `120000,${blob},${path}`)
    git(repoRoot, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@hitch.invalid', 'commit', '-m', 'indexed link')
    const manager = new WorktreeManager()
    const reflector = new Reflector({ board, repoRoot, vaultDir, reportsDir,
      worktreeManager: {
        async createWorktree(options) {
          const tree = await manager.createWorktree(options)
          const alias = join(tree.worktreePath, alternate)
          // Give both spellings the same file identity on normalization-sensitive volumes too.
          if (!existsSync(alias)) linkSync(join(tree.worktreePath, path), alias)
          return tree
        },
        removeWorktree: manager.removeWorktree.bind(manager),
      },
      analyzer: async () => [{ targetPath: alternate, content: 'note', summary: 'note', rationale: 'test' }],
    })
    const report = await reflector.reflect()
    expect(report.error).toBe('Disallowed symlink in proposal path: ' + alternate)
    expect(report.changes).toBeNull()
  })

  it('commits a single proposal with over one MiB of staged index records', async () => {
    seedAbnormalSignals(board)
    const blob = git(repoRoot, 'rev-parse', 'HEAD:vault/prompts/coder.md')
    const prefix = 'vault/data/' + '測'.repeat(67)
    const entries = Array.from({ length: 4096 }, (_, i) => `100644 ${blob}\t${prefix}${i}\0`).join('')
    expect(Buffer.byteLength(entries)).toBeGreaterThan(1024 * 1024)
    execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: repoRoot, input: entries, timeout: 15000 })
    git(repoRoot, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@hitch.invalid', 'commit', '--quiet', '-m', 'large vault')
    const target = 'vault/prompts/note.md'
    const reflector = new Reflector({ board, repoRoot, vaultDir, reportsDir,
      analyzer: async () => [{ targetPath: target, content: 'note', summary: 'note', rationale: 'test' }],
    })
    const report = await reflector.reflect()
    expect(report.error).toBeNull()
    expect(git(repoRoot, 'show', '--format=', '--name-only', report.changes!.commit)).toBe(target)
    expect(git(repoRoot, 'show', `${report.changes!.commit}:${target}`)).toBe('note')
  }, 60000)

  it('rejects a live directory junction in the proposal worktree', async () => {
    seedAbnormalSignals(board)
    const manager = new WorktreeManager()
    const target = 'vault/prompts/alias/note.md'
    const reflector = new Reflector({ board, repoRoot, vaultDir, reportsDir,
      worktreeManager: {
        async createWorktree(options) {
          const tree = await manager.createWorktree(options)
          symlinkSync(reportsDir, join(tree.worktreePath, 'vault/prompts/alias'), 'junction')
          return tree
        },
        removeWorktree: manager.removeWorktree.bind(manager),
      },
      analyzer: async () => [{ targetPath: target, content: 'note', summary: 'note', rationale: 'test' }],
    })
    mkdirSync(reportsDir, { recursive: true })
    const report = await reflector.reflect()
    expect(report.error).toBe('Disallowed symlink in proposal path: ' + target)
    expect(report.changes).toBeNull()
    expect(existsSync(join(reportsDir, 'note.md'))).toBe(false)
    expect(listBranches(repoRoot)).toEqual(['main'])
    expect(await manager.listWorktrees(repoRoot)).toHaveLength(1)
  })

  it('rolls back worktree and branch cleanly when a proposal breaks Skill frontmatter or Vault schema validation', async () => {
    seedAbnormalSignals(board)

    // Case 1: malformed Skill frontmatter fails loadVault
    const brokenFrontmatter = new Reflector({
      board,
      repoRoot,
      vaultDir,
      reportsDir,
      analyzer: async () => [
        {
          targetPath: 'vault/skills/tdd-self-dev/SKILL.md',
          content: 'no frontmatter at all\n',
          summary: 'Break frontmatter',
          rationale: 'Negative validation test',
        },
      ],
    })
    const report1 = await brokenFrontmatter.reflect()
    expect(report1.error).toContain('malformed frontmatter')
    expect(report1.changes).toBeNull()
    expect(listBranches(repoRoot)).toEqual(['main'])
    expect(await new WorktreeManager().listWorktrees(repoRoot)).toHaveLength(1)

    // Case 2: valid frontmatter requiring an unmounted/non-existent MCP fails validateVault
    const invalidMcpSkill = [
      '---',
      'id: "tdd-self-dev"',
      'version: "1.0.1"',
      'name: "Invalid Skill"',
      'description: "Requires nonexistent MCP"',
      'tags: ["test"]',
      'requires:',
      '  mcps: ["nonexistent_mcp"]',
      '  bins: []',
      '  env: []',
      'injection_mode: "workspace_file"',
      '---',
      '# Broken requirement',
    ].join('\n')
    const failedValidate = new Reflector({
      board,
      repoRoot,
      vaultDir,
      reportsDir,
      analyzer: async () => [
        {
          targetPath: 'vault/skills/tdd-self-dev/SKILL.md',
          content: invalidMcpSkill,
          summary: 'Require missing MCP',
          rationale: 'Negative validateVault test',
        },
      ],
    })
    const report2 = await failedValidate.reflect()
    expect(report2.error).toContain('Vault validation failed')
    expect(report2.error).toContain('nonexistent_mcp')
    expect(report2.changes).toBeNull()
    expect(listBranches(repoRoot)).toEqual(['main'])
    expect(git(repoRoot, 'rev-parse', 'refs/heads/main')).toBe(mainCommit)
    expect(git(repoRoot, 'status', '--porcelain')).toBe('')
    expect(await new WorktreeManager().listWorktrees(repoRoot)).toHaveLength(1)
  })

  it('produces reports without creating empty branches when there are no signals, empty proposals, or no-op diffs', async () => {
    const analyzerSpy = vi.fn(async () => [])
    const reflector = new Reflector({ board, repoRoot, vaultDir, reportsDir, analyzer: analyzerSpy })

    // 1. No abnormal signals -> analyzer is not invoked, no branch created.
    const emptySignalsReport = await reflector.reflect()
    expect(emptySignalsReport.error).toBeNull()
    expect(emptySignalsReport.changes).toBeNull()
    expect(analyzerSpy).not.toHaveBeenCalled()
    expect(listBranches(repoRoot)).toEqual(['main'])

    // 2. Abnormal signals present, analyzer returns [] -> no branch created.
    seedAbnormalSignals(board)
    const emptyProposalsReport = await reflector.reflect()
    expect(emptyProposalsReport.error).toBeNull()
    expect(emptyProposalsReport.changes).toBeNull()
    expect(analyzerSpy).toHaveBeenCalledTimes(1)
    expect(listBranches(repoRoot)).toEqual(['main'])

    // 3. Proposal content identical to existing file (no-op diff) -> temporary worktree & branch cleaned up.
    const existingPrompt = readFileSync(join(vaultDir, 'prompts/coder.md'), 'utf8')
    const noopReflector = new Reflector({
      board,
      repoRoot,
      vaultDir,
      reportsDir,
      analyzer: async () => [
        { targetPath: 'vault/prompts/coder.md', content: existingPrompt, summary: 'No-op', rationale: 'Identical content' },
      ],
    })
    const noopReport = await noopReflector.reflect()
    expect(noopReport.error).toBeNull()
    expect(noopReport.changes).toBeNull()
    expect(listBranches(repoRoot)).toEqual(['main'])
    expect(await new WorktreeManager().listWorktrees(repoRoot)).toHaveLength(1)
  })
})
