import { expect, it } from 'vitest'
import { TaskScheduler } from '../src/index.js'

it('runs FIFO within capacity and waits for active cancellations to settle', async () => {
  const scheduler = new TaskScheduler(1)
  const order: string[] = []
  function submit(id: string) {
    return scheduler.enqueue(id, async signal => {
      order.push(id)
      await new Promise<void>(resolve => signal.addEventListener('abort', () => setImmediate(resolve), { once: true }))
      return id
    }).promise
  }
  const first = submit('a'), second = submit('b'), third = submit('c')
  expect(() => submit('b')).toThrow('Duplicate')
  expect(scheduler.getStats()).toEqual({ active: 1, queued: 2, maxConcurrent: 1 })
  scheduler.cancel('a')
  expect(await first).toBe('a')
  expect(order).toEqual(['a', 'b'])
  const rejected = expect(third).rejects.toThrow()
  scheduler.cancel('c')
  await rejected
  await scheduler.shutdown()
  expect(await second).toBe('b')
  expect(order).toEqual(['a', 'b'])
  expect(scheduler.getStats().active).toBe(0)
  expect(() => submit('d')).toThrow('closed')
})
