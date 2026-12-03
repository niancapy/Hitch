import { expect, it } from 'vitest'
import { NodeRegistry } from '../src/index.js'

it('selects live nodes by tags, load and fallback', () => {
  const nodes = new NodeRegistry(10)
  const selector = { preferred_tags: ['mac', 'local'], fallback_any: false }
  nodes.register({ id: 'a', tags: ['mac', 'local'], maxConcurrency: 2 }, 0)
  nodes.register({ id: 'b', tags: ['mac'] }, 0)
  nodes.heartbeat('a', { activeRuns: 1 }, 5)
  expect(nodes.selectNode(selector, 10)?.id).toBe('a')
  nodes.register({ id: 'c', tags: selector.preferred_tags }, 5)
  expect(nodes.selectNode(selector, 10)?.id).toBe('c')
  nodes.unregister('c')
  nodes.heartbeat('a', { activeRuns: 2 }, 9)
  expect(nodes.selectNode(selector, 10)).toBeNull()
  expect(nodes.selectNode({ ...selector, fallback_any: true }, 10)?.id).toBe('b')
  expect(nodes.list(11).map(n => n.status)).toEqual(['online', 'offline'])
  expect(() => nodes.heartbeat('missing')).toThrow('Unknown node')
})

it('retains the last reported health summary across load-only heartbeats', () => {
  const nodes = new NodeRegistry()
  nodes.register({ id: 'worker', tags: [] })
  nodes.heartbeat('worker', { health: { uptimeMs: 125, memoryFreeMb: 32 } })
  expect(nodes.heartbeat('worker', { activeRuns: 1 })).toMatchObject({
    activeRuns: 1, health: { uptimeMs: 125, memoryFreeMb: 32 },
  })
})
