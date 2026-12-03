import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import { useEffect, useState } from 'react'
import { Box, Text } from 'ink'
import type { Artifact, Run, Task } from '@hitch/shared'

export type Detail = { task: Task; artifacts: Artifact[]; runs: Run[] }

export function TaskPane({ detail, height }: { detail: Detail; height: number }) {
  const { task, artifacts, runs } = detail
  const [local, setLocal] = useState<{ detail: Detail; text: string }>()
  const summary = artifacts.filter(a => a.kind === 'diff_summary').sort((a, b) => b.version - a.version)[0]
  const fallback = summary?.content_md || '暂无 Diff'
  useEffect(() => {
    const cwd = task.worktree_path
    if (!cwd) return
    const stop = new AbortController()
    async function preview(cwd: string) {
      try {
        await stat(cwd)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
        throw error
      }
      const { stdout } = await promisify(execFile)('git', ['diff', '--no-ext-diff', '--no-textconv', '--stat', 'main...HEAD', '--'], {
        cwd, timeout: 5000, killSignal: 'SIGKILL', signal: stop.signal,
      })
      return stdout.trim() || '暂无 Diff'
    }
    void preview(cwd).then(text => {
      if (!stop.signal.aborted) setLocal({ detail, text })
    }, (error: Error & { stderr?: string; killed?: boolean }) => {
      const cause = error.stderr?.trim() || (error.killed ? 'git diff timed out' : error.message)
      if (!stop.signal.aborted) setLocal({ detail, text: 'Git Diff 错误 · ' + cause })
    })
    return () => stop.abort()
  }, [detail, task.worktree_path, fallback])
  const preview = local?.detail === detail ? local.text : '加载 Diff…'
  const diff = (task.worktree_path ? preview : fallback).split('\n')
  const count = Math.min(5, Math.max(1, Math.floor((height - 6) / 3)))
  const diffLines = Math.max(1, Math.min(10, height - 4 - Math.min(count, runs.length) - Math.min(count, artifacts.length)))
  return <Box flexDirection="column">
    <Text bold wrap="truncate-end">{task.title} · {task.id}</Text>
    <Text wrap="truncate-end">{task.status} · {task.current_stage} · {task.branch_name ?? '-'} · {new Date(task.updated_at).toLocaleString()}</Text>
    {runs.slice(-count).map(r => <Text key={r.id} wrap="truncate-end">Run {r.id.slice(0, 8)} {r.role_id}@{r.node_id} {r.status} {r.error_summary}</Text>)}
    {artifacts.slice(-count).map(a => <Text key={a.id} wrap="truncate-end">[{a.kind}] {a.title} (v{a.version})</Text>)}
    <Text bold>Diff{diff.length > diffLines && '（已截断）'}</Text>
    {diff.slice(0, diffLines).map((line, i) => <Text key={i} wrap="truncate-end">{line}</Text>)}
  </Box>
}
