import { resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { readOptions } from '../src/config.js'

it('uses CLI overrides, resolves workspace paths and validates environment values', () => {
  const env = { HITCH_NODE_ID: 'workstation', HITCH_DAEMON_URL: 'http://hub:7420', HITCH_NODE_TAGS: 'linux, gpu' }
  const project = resolve(tmpdir(), 'project')
  expect(readOptions(['--id', 'laptop', '--repo-root', project], env)).toMatchObject({
    nodeId: 'laptop', tags: ['linux', 'gpu'], runtimeDir: resolve(project, '.runtime'), maxConcurrency: 1,
  })
  expect(() => readOptions(['--url', 'file:///tmp/config'], env)).toThrow()
  expect(() => readOptions([], { ...env, HITCH_NODE_MAX_CONCURRENCY: '0' })).toThrow()
  expect(readOptions(['--help'], {})).toBeUndefined()
})
