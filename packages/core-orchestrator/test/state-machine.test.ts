import { expect, it } from 'vitest'
import { nextStage } from '../src/index.js'
import { book } from './fixtures.js'
it('routes each stage and carries rejection feedback across a repeated plan', () => {
  const [plan, gate, code, review] = book.stages
  expect(nextStage(book, plan!, 'ready_for_next', 0).target).toBe('gate')
  expect(nextStage(book, gate!, 'rejected', 1, 'add tests')).toEqual({ kind: 'stage', target: 'plan', note: 'add tests' })
  expect(nextStage(book, gate!, 'approved', 3).target).toBe('code')
  expect(nextStage(book, code!, 'ready_for_next', 4).target).toBe('review')
  expect(nextStage(book, review!, 'ready_for_next', 5)).toMatchObject({ kind: 'terminal', target: 'completed' })
  expect(nextStage(book, gate!, 'rejected', 20)).toMatchObject({ target: 'failed', note: 'Exceeded max_stage_transitions' })
})
