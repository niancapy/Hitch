import { createHash } from 'node:crypto'
import { monotonicFactory } from 'ulid'

const nextId = monotonicFactory()

export function generateId(): string {
  return nextId()
}

export function computeConfigHash(payload: unknown): string {
  const ancestors = new Set<object>()

  function serialize(value: unknown): string {
    if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)) {
      return JSON.stringify(value)
    }
    if (typeof value !== 'object' || value === null) {
      throw new TypeError('Expected a JSON value')
    }
    if (ancestors.has(value)) throw new TypeError('Circular JSON value')
    ancestors.add(value)
    let result: string
    if (Array.isArray(value)) {
      result = '[' + Array.from(value, serialize).join(',') + ']'
    } else {
      const prototype: unknown = Object.getPrototypeOf(value)
      if (prototype !== Object.prototype && prototype !== null) throw new TypeError('Expected a JSON object')
      const record = value as Record<string, unknown>
      const fields = Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + serialize(record[key]))
      result = '{' + fields.join(',') + '}'
    }
    ancestors.delete(value)
    return result
  }

  return createHash('sha256').update(serialize(payload)).digest('hex')
}

export function extractSecretName(value: string): string | null {
  return /^secret:\/\/([A-Za-z0-9_-]+)$/.exec(value)?.[1] ?? null
}

export function isSecretRef(value: string): boolean {
  return extractSecretName(value) !== null
}
