import { expect, it } from 'vitest'
import { BoardCardInputSchema, BoardDataSchema, BotInputSchema } from '../src/index.js'

const bot = { name: '施工队', role_id: 'coder', projects: ['/work/web', '/work/api'],
  enabled: true, instructions: '', auto_review: false }
const card = { title: '修复搜索', goal_md: '支持中文', repo_path: '/work/web', bot_id: null, status: 'todo' }

it('allows cross-platform project bindings and only accepts planned states when creating cards', () => {
  expect(BotInputSchema.parse({ ...bot, projects: ['D:\\work', '/work/web'] }).projects).toHaveLength(2)
  for (const projects of [[], [''], ['../work'], ['/work/api', '/work/api']]) {
    expect(BotInputSchema.safeParse({ ...bot, projects }).success).toBe(false)
  }
  expect(BoardCardInputSchema.parse(card)).toEqual(card)
  for (const override of [{ title: ' ' }, { status: 'done' }, { task_id: 'existing' }]) {
    expect(BoardCardInputSchema.safeParse({ ...card, ...override }).success).toBe(false)
  }
})

it('represents a review separately from its completed execution', () => {
  const data = { bots: [{ ...bot, id: 'bot', version: 1 }], roles: [{ id: 'coder', name: '开发' }],
    review_available: true, cards: [{ ...card, bot_id: 'bot', status: 'in_review', id: 'card', version: 3,
      task_id: 'task', note: '已提交测试记录', created_at: 1, updated_at: 3 }] }
  expect(BoardDataSchema.parse(data)).toEqual(data)
  expect(BoardDataSchema.safeParse({ ...data, cards: [{ ...data.cards[0], version: 0 }] }).success).toBe(false)
})
