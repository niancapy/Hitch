import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import { useEffect, useRef, useState } from 'react'
import { Box, Text } from 'ink'
import type { Artifact, Run, Task } from '@hitch/shared'

export type Detail = { task: Task; artifacts: Artifact[]; runs: Run[] }

async function readLocalDiff(cwd: string, signal: AbortSignal) {
  try {
    await stat(cwd)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const { stdout } = await promisify(execFile)('git', ['diff', '--no-ext-diff', '--no-textconv', '--stat', 'main...HEAD', '--'], {
    cwd, timeout: 5000, killSignal: 'SIGKILL', signal,
  })
  return stdout.trim() || '暂无 Diff'
}

type PaneProps = { detail: Detail; height: number; remote: boolean }

export function TaskPane(props: PaneProps) {
  const { id, worktree_path } = props.detail.task
  return <TaskPreview key={JSON.stringify([id, worktree_path])} {...props}/>
}

function TaskPreview({ detail, height, remote }: PaneProps) {
  const { task, artifacts, runs } = detail
  const cwd = remote ? null : task.worktree_path
  const [local, setLocal] = useState<string | null>()
  const refresh = useRef<() => void>(undefined)
  useEffect(() => {
    if (!cwd) return
    const stop = new AbortController()
    let running = false
    let pending = false
    refresh.current = async () => {
      if (running) { pending = true; return }
      running = true
      do {
        pending = false
        try {
          const result = await readLocalDiff(cwd, stop.signal)
          if (!stop.signal.aborted) setLocal(result)
        } catch (error) {
          if (stop.signal.aborted) return
          const failure = error as Error & { stderr?: string; killed?: boolean }
          const cause = failure.stderr?.trim() || (failure.killed ? 'git diff timed out' : failure.message)
          setLocal('Git Diff 错误 · ' + cause)
        }
      } while (pending && !stop.signal.aborted)
      running = false
    }
    return () => { stop.abort(); refresh.current = undefined }
  }, [cwd])
  useEffect(() => { refresh.current?.() }, [detail])
  const summary = artifacts.filter(a => a.kind === 'diff_summary').sort((a, b) => b.version - a.version)[0]
  const fallback = summary?.content_md || '暂无 Diff'
  const preview = local === undefined ? '加载 Diff…' : local ?? fallback
  const diff = (cwd ? preview : fallback).split(/\r?\n/)
  const count = Math.min(5, Math.max(1, Math.floor((height - 6) / 3)))
  const diffLines = Math.max(1, Math.min(10, height - 4 - Math.min(count, runs.length) - Math.min(count, artifacts.length)))
  return <Box flexDirection="column">
    <Text bold color="cyan" wrap="truncate-end">{task.title} · {task.id}</Text>
    <Text wrap="truncate-end"><Text color={task.status === 'completed' ? 'green' : task.status === 'failed' ? 'red' : task.status === 'awaiting_approval' ? 'yellow' : 'blue'}>{task.status}</Text> · {task.current_stage} · {task.branch_name ?? '-'} · {new Date(task.updated_at).toLocaleString()}</Text>
    {runs.length > 0 && <Text bold dimColor>运行记录</Text>}
    {runs.slice(-count).map(r => <Text key={r.id} wrap="truncate-end"><Text color={r.status === 'succeeded' ? 'green' : r.status === 'failed' ? 'red' : 'blue'}>●</Text> {r.id.slice(0, 8)} {r.role_id}@{r.node_id} {r.status} {r.error_summary}</Text>)}
    {artifacts.length > 0 && <Text bold dimColor>产物</Text>}
    {artifacts.slice(-count).map(a => <Text key={a.id} wrap="truncate-end"><Text color="magenta">◆</Text> [{a.kind}] {a.title} (v{a.version})</Text>)}
    <Text bold>Diff{diff.length > diffLines && '（已截断）'}</Text>
    {diff.slice(0, diffLines).map((line, i) => <Text key={i} color={line.startsWith('+') ? 'green' : line.startsWith('-') ? 'red' : line.startsWith('@@') ? 'cyan' : undefined} wrap="truncate-end">{line}</Text>)}
  </Box>
}
