import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadPlaybooks, parsePlaybook, validatePlaybook } from '../src/index.js'
import { book, vaultFixture } from './fixtures.js'

let root: string
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })
it('loads a YAML book and enforces filename identity and path boundaries', () => {
  root = mkdtempSync(join(tmpdir(), 'hitch-book-'))
  writeFileSync(join(root, 'dev.yaml'), JSON.stringify(book))
  expect(loadPlaybooks(root).get('dev')).toEqual(book)
  expect(() => loadPlaybooks(root + '/../' + root.split('/').at(-1))).toThrow('Unsafe')
  symlinkSync(join(root, 'dev.yaml'), join(root, 'link.yaml'))
  expect(() => loadPlaybooks(root)).toThrow()
  rmSync(join(root, 'link.yaml'))
  writeFileSync(join(root, 'other.yaml'), JSON.stringify(book))
  expect(() => loadPlaybooks(root)).toThrow('id mismatch')
})
it('checks graph references, stage uniqueness and specialist roles', () => {
  expect(() => parsePlaybook({ ...book, stages: book.stages.slice(0, 1) })).toThrow('Unknown target')
  expect(() => parsePlaybook({ ...book, stages: [...book.stages, book.stages[0]] })).toThrow('Duplicate')
  const vault = vaultFixture()
  expect(validatePlaybook(book, vault)).toEqual(book)
  vault.roles.get('coder')!.kind = 'main'
  expect(() => validatePlaybook(book, vault)).toThrow('specialist')
  vault.roles.delete('coder')
  expect(() => validatePlaybook(book, vault)).toThrow('specialist')
})
