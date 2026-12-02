import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { computeConfigHash, extractSecretName, generateId, isSecretRef } from '../src/index.js'

afterEach(() => vi.useRealTimers())

it('orders unique ULIDs within one millisecond', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  const ids = Array.from({ length: 1000 }, generateId)
  expect(ids.every(id => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(id))).toBe(true)
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids).toEqual([...ids].sort())
})

it('hashes canonical JSON recursively, preserving array order and values', () => {
  const hash = computeConfigHash({ z: true, a: [{ b: 2, a: 1 }, null] })
  expect(hash).toBe(createHash('sha256').update('{"a":[{"a":1,"b":2},null],"z":true}').digest('hex'))
  expect(computeConfigHash({ a: [{ a: 1, b: 2 }, null], z: true })).toBe(hash)
  expect(computeConfigHash({ a: [null, { a: 1, b: 2 }], z: true })).not.toBe(hash)
  expect(computeConfigHash({ a: [{ a: 1, b: 2 }, null], z: false })).not.toBe(hash)
})

it('rejects non-JSON values and cycles', () => {
  for (const value of [undefined, NaN, new Date(), { a: undefined }, [Infinity]]) {
    expect(() => computeConfigHash(value)).toThrow(TypeError)
  }
  const cycle: unknown[] = []
  cycle.push(cycle)
  expect(() => computeConfigHash(cycle)).toThrow(/circular/i)
})

it('recognizes only an entire secret reference with a nonempty name', () => {
  expect(isSecretRef('secret://github_pat-2')).toBe(true)
  expect(extractSecretName('secret://github_pat-2')).toBe('github_pat-2')
  for (const value of ['', 'secret://', 'secret://<name>', 'secret://a/b', 'secret://a b',
    'Bearer secret://name', 'secret://name\n', 'secret://a?b', 'SECRET://name']) {
    expect(isSecretRef(value)).toBe(false)
    expect(extractSecretName(value)).toBeNull()
  }
})
