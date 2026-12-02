import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Blackboard } from '@hitch/core-blackboard'
import { z } from 'zod'

export const seq = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative())
type Cursor = Parameters<Blackboard['events']['listAfterSeq']>[0]
export class EventStreamHub {
  private clients = new Map<ServerResponse, () => void>()
  private timer?: NodeJS.Timeout
  constructor(private events: Blackboard['events']) {}
  listAfterSeq(cursor: Cursor) { return this.events.listAfterSeq(cursor) }
  notify() { for (const send of this.clients.values()) send() }
  handleSse(req: IncomingMessage, res: ServerResponse, { afterSeq = 0, taskId }: Partial<Cursor>) {
    let cursor = Math.max(afterSeq, seq.optional().parse(req.headers['last-event-id']) ?? 0)
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    res.flushHeaders()
    const send = () => {
      if (res.destroyed || res.writableNeedDrain) return
      for (const event of this.listAfterSeq({ afterSeq: cursor, taskId })) {
        cursor = event.seq
        const type = event.event_type.replace(/[\r\n]/g, '')
        if (!res.write('id: ' + cursor + '\nevent: ' + type + '\ndata: ' + JSON.stringify(event) + '\n\n')) break
      }
    }
    this.clients.set(res, send)
    res.once('close', () => {
      this.clients.delete(res)
      if (!this.clients.size) { clearInterval(this.timer); this.timer = undefined }
    })
    this.timer ??= setInterval(() => this.notify(), 100)
    send()
  }
  close() {
    clearInterval(this.timer)
    for (const res of this.clients.keys()) res.end()
    this.clients.clear()
  }
}
