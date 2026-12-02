import { symlinkSync } from 'node:fs'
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
it('rejects external and dangling links and preserves internal links', () => {
  memory.write('note', 'one')
  const dir = join(root, 'memory')
  symlinkSync(root, join(dir, 'external'))
  symlinkSync('missing', join(dir, 'dangling'))
  symlinkSync('note', join(dir, 'alias'))
  expect(memory.read('alias')).toBe('one')
  for (const path of ['external/board.sqlite', 'dangling']) {
    expect(() => memory.loadContext([path])).toThrow(/memory/i)
    expect(() => memory.write(path, 'changed')).toThrow(/memory/i)
    expect(() => memory.append(path, 'changed')).toThrow(/memory/i)
  }
  expect(memory.list()).toEqual(['alias', 'note'])
})
it('rejects a linked memory root even for a missing context file', () => {
  symlinkSync(root, join(root, 'memory'))
  expect(() => memory.loadContext()).toThrow('Linked memory root')
  expect(() => memory.append('note', 'x')).toThrow('Linked memory root')
})
