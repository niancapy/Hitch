import { expect, it } from 'vitest'
import { chatCommand } from '../src/chat-command.js'

it('parses direct chat commands without treating the goal as flags', () => {
  expect(chatCommand('/sessions')).toEqual({ kind: 'list' })
  expect(chatCommand('/new --role coder --preset kimi /repo path')).toMatchObject({ body: { roleId: 'coder', cliPreset: 'kimi', cwd: '/repo path' } })
  expect(chatCommand('/use one')).toMatchObject({ id: 'one' })
  expect(chatCommand('/promote dev')).toMatchObject({ playbookId: 'dev' })
  expect(chatCommand('/steer keep --this')).toMatchObject({ text: 'keep --this' })
  expect(() => chatCommand('/steer')).toThrow()
})
