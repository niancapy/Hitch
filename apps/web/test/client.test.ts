import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Client } from '../src/lib/client'
import { diffLines, label } from '../src/lib/format'
afterEach(() => vi.unstubAllGlobals())
it('authenticates API requests and preserves structured HTTP errors', async () => {
  const client = new Client('http://daemon.test', 'fixture')
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ status: 'ok' }))
    .mockResolvedValueOnce(Response.json({ error: 'already decided' }, { status: 409 }))
  vi.stubGlobal('fetch', fetch)
  await client.request('/health')
  await expect(client.request('/api/approvals/id/decide', { status: 'approved' })).rejects.toMatchObject({
    status: 409,
    message: 'HTTP 409 already decided',
  })
  expect(fetch.mock.calls[0]![1].headers.has('Authorization')).toBe(false)
  expect(fetch.mock.calls[1]![1].headers.get('Authorization')).toBe('Bearer fixture')
})
it('reads split SSE frames and cancels an authenticated stream', async () => {
  const stop = new AbortController(),
    cancel = vi.fn()
  const body = new ReadableStream({
    start(c) {
      for (const s of [': comment\r', '\nid: 8\r\nevent: log\r\nda', 'ta: first\r\ndata: second\r\n\r\n'])
        c.enqueue(new TextEncoder().encode(s))
    },
    cancel,
  })
  const fetch = vi
    .fn()
    .mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
  vi.stubGlobal('fetch', fetch)
  const events = new Client('http://daemon.test', 'fixture').events('abc', 7, stop.signal, '7')
  expect((await events.next()).value).toEqual({ event: 'log', id: '8', data: 'first\nsecond' })
  const [url, init] = fetch.mock.calls[0]!
  expect(url.searchParams.get('afterSeq')).toBe('7')
  expect(url.searchParams.get('taskId')).toBe('abc')
  expect(init.headers.get('Last-Event-ID')).toBe('7')
  expect(init.headers.get('Authorization')).toBe('Bearer fixture')
  stop.abort()
  expect(init.signal.aborted).toBe(true)
  await events.return(undefined)
  expect(cancel).toHaveBeenCalledOnce()
})
it('maps diff colors and separate source/destination line numbers', () => {
  const lines = diffLines('--- a/file\n+++ b/file\n@@ -5,2 +9,2 @@\n-old\n+new\n keep')
  expect(lines.map((l) => l.kind)).toEqual(['file', 'file', 'hunk', 'del', 'add', 'context'])
  expect(lines.slice(3).map((l) => [l.before, l.after])).toEqual([
    [5, undefined],
    [undefined, 9],
    [6, 10],
  ])
  expect(label('awaiting_approval')).toBe('待审批')
})

let diffDir: string | undefined
afterEach(() => {
  if (diffDir) {
    rmSync(diffDir, { recursive: true, force: true })
    diffDir = undefined
  }
})
it('numbers header-like content in real Git output', () => {
  diffDir = mkdtempSync(join(tmpdir(), 'hitch-web-diff-'))
  writeFileSync(join(diffDir, 'old'), '-- old\nkeep\n')
  writeFileSync(join(diffDir, 'new'), '++ new\nkeep\n')
  const git = spawnSync('git', ['diff', '--no-index', '--no-color', '--no-ext-diff', 'old', 'new'], {
    cwd: diffDir,
    encoding: 'utf8',
    timeout: 5000,
  })
  expect(git.error).toBeUndefined()
  expect(git.status, git.stderr).toBe(1)
  const lines = diffLines(git.stdout)
  expect(lines.find((l) => l.text === '--- old')).toMatchObject({ kind: 'del', before: 1, after: undefined })
  expect(lines.find((l) => l.text === '+++ new')).toMatchObject({ kind: 'add', before: undefined, after: 1 })
  expect(lines.find((l) => l.text === ' keep')).toMatchObject({ kind: 'context', before: 2, after: 2 })
})
