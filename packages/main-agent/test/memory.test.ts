import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import ts from 'typescript'
import { readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { memory, root } from './fixture.js'

it('writes UTF-8, appends, lists prefixes and ranks distinct words by line', () => {
  expect(memory.list()).toEqual([])
  expect(memory.write('notes/a.md', 'Alpha\n')).toEqual({ path: 'notes/a.md', bytes: 6 })
  expect(memory.append('notes/a.md', 'BETA alpha雪').bytes).toBe(13)
  memory.append('b.md', 'beta')
  expect(memory.read('notes/a.md')).toBe('Alpha\nBETA alpha雪')
  expect(memory.list()).toEqual(['b.md', 'notes/a.md'])
  expect(memory.list('no')).toEqual(['notes/a.md'])
  expect(memory.search('ALPHA beta', { limit: 2, maxSnippetChars: 4 })).toEqual([
    { path: 'notes/a.md', score: 2, line: 2, snippet: 'BETA' }, { path: 'b.md', score: 1, line: 1, snippet: 'beta' },
  ])
  expect(memory.loadContext()).toBe('')
  memory.write('profile.md', 'one')
  memory.write('profile.md', 'two')
  expect(memory.loadContext(['missing.md', 'profile.md'])).toBe('## profile.md\n\ntwo')
})
it('validates relative names before file operations', () => {
  for (const path of ['', '/absolute', '../note', 'a//b', 'a\\b', 'x\0', 'note\n', 'C:/note']) {
    expect(() => memory.write(path, 'test')).toThrow('Invalid memory path')
    expect(() => memory.read(path)).toThrow('Invalid memory path')
    expect(() => memory.list(path)).toThrow('Invalid memory path')
  }
})
it('enforces platform link rules for external, dangling and internal links', () => {
  memory.write('note', 'one')
  const dir = join(root, 'memory')
  symlinkSync(root, join(dir, 'external'), 'junction')
  symlinkSync(join(dir, 'missing'), join(dir, 'dangling'), 'junction')
  if (process.platform === 'linux') {
    symlinkSync('note', join(dir, 'alias'))
    expect(memory.read('alias')).toBe('one')
  } else {
    symlinkSync(dir, join(dir, 'alias'), 'junction')
    expect(() => memory.read('alias/note')).toThrow(/memory/i)
  }
  for (const path of ['external/board.sqlite', 'dangling']) {
    expect(() => memory.loadContext([path])).toThrow(/memory/i)
    expect(() => memory.write(path, 'changed')).toThrow(/memory/i)
    expect(() => memory.append(path, 'changed')).toThrow(/memory/i)
  }
  expect(memory.list()).toEqual(process.platform === 'linux' ? ['alias', 'note'] : ['note'])
})
it('rejects a linked memory root even for a missing context file', () => {
  symlinkSync(root, join(root, 'memory'), 'junction')
  expect(() => memory.loadContext()).toThrow('Linked memory root')
  expect(() => memory.append('note', 'x')).toThrow('Linked memory root')
})

// Child processes need the current source even on a clean checkout before build.
function appendWorker() {
  const source = readFileSync(new URL('../src/memory.ts', import.meta.url), 'utf8')
  const module = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext })
  const file = join(root, 'append.mjs')
  writeFileSync(file, module + `
    const store = new MemoryStore(process.argv[2])
    for (let i = 0; i < Number(process.argv[4]); i++) store.append('note', process.argv[3])
  `)
  return file
}
const run = promisify(execFile)
// RLIMIT_FSIZE and SIGXFSZ require a POSIX kernel.
it.skipIf(process.platform === 'win32')('preserves the original bytes on a short write and permits a clean retry', async () => {
  memory.write('note', 'base')
  const entry = 'x'.repeat(8192)
  await expect(run('bash', ['-c', 'ulimit -f 4 && trap "" XFSZ && exec "$@"', 'append',
    process.execPath, appendWorker(), root, entry, '1'], { timeout: 5000 })).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining('Incomplete memory append'),
  })
  expect(memory.read('note')).toBe('base')
  expect(readdirSync(join(root, 'memory'))).toEqual(['note'])
  memory.append('note', entry)
  expect(memory.read('note')).toBe('base' + entry)
})
it('preserves all entries from concurrent processes', async () => {
  const file = appendWorker()
  const entries = ['alpha', 'beta', 'gamma', 'delta']
  const writes = await Promise.allSettled(entries.map(entry =>
    run(process.execPath, [file, root, entry + '\n', '50'], { timeout: 10000 })))
  for (const write of writes) expect(write.status).toBe('fulfilled')
  expect(memory.read('note').trimEnd().split('\n').sort()).toEqual(entries.flatMap(entry => Array<string>(50).fill(entry)).sort())
  expect(readdirSync(join(root, 'memory'))).toEqual(['note'])
}, 15000)
it('recovers a crashed publisher and discards its unpublished append', async () => {
  memory.write('note', 'base')
  const worker = appendWorker()
  const hook = join(root, 'crash-before-publish.mjs')
  writeFileSync(hook, `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    fs.renameSync = () => process.exit(86)
    syncBuiltinESMExports()
  `)
  await expect(run(process.execPath, ['--import', pathToFileURL(hook).href, worker, root, 'lost', '1'], { timeout: 5000 }))
    .rejects.toMatchObject({ code: 86 })
  expect(memory.read('note')).toBe('base')
  await run(process.execPath, [worker, root, 'recovered', '1'], { timeout: 5000 })
  expect(memory.read('note')).toBe('baserecovered')
  expect(memory.list()).toEqual(['note'])
  if (process.platform !== 'linux') expect(readdirSync(join(root, '.hitch-memory'))).toEqual(['writer.sqlite'])
  expect(readdirSync(join(root, 'memory'))).toEqual(['note'])
})
