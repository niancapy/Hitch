import { expect, it } from 'vitest'
import { createEnvSecretProvider, createMapSecretProvider, findSecretRefs, resolveSecretString } from '../src/index.js'

it('resolves whole and embedded references only from the selected namespace', () => {
  const provider = createEnvSecretProvider({ KEY: 'ignored', HITCH_SECRET_KEY: 'fixture' })
  expect(resolveSecretString('secret://key', provider).resolved).toBe('fixture')
  const input = 'Bearer secret://key / secret://other-2'
  expect(findSecretRefs(input)).toEqual(['key', 'other-2'])
  expect(resolveSecretString(input, provider)).toEqual({ resolved: 'Bearer fixture / secret://other-2', missing: ['other-2'] })
  expect(createEnvSecretProvider({ KEY: 'ignored' }).get('key')).toBeUndefined()
  expect(createMapSecretProvider({}).get('constructor')).toBeUndefined()
})
