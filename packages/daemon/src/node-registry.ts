import type { Role } from '@hitch/shared'
import { z } from 'zod'

export const registration = z.strictObject({ id: z.string().min(1), tags: z.array(z.string().min(1)),
  maxConcurrency: z.int().positive().default(1), metadata: z.record(z.string(), z.json()).optional() })
export const heartbeat = z.strictObject({ activeRuns: z.int().nonnegative().optional(), activeJobIds: z.array(z.string().min(1)).optional(),
  health: z.strictObject({ uptimeMs: z.number().nonnegative().optional(), memoryFreeMb: z.number().nonnegative().optional(),
    loadAvg1m: z.number().nonnegative().optional() }).optional() })
type NodeRecord = z.output<typeof registration> & { lastHeartbeat: number; activeRuns: number; health?: z.output<typeof heartbeat>['health'] }

export class NodeRegistry {
  private nodes = new Map<string, NodeRecord>()
  constructor(private heartbeatTimeoutMs = 60000) {}
  register(input: z.input<typeof registration>, now = Date.now()) {
    const node = registration.parse(input)
    this.nodes.set(node.id, { ...node, lastHeartbeat: now, activeRuns: this.nodes.get(node.id)?.activeRuns ?? 0 })
    return this.heartbeat(node.id, {}, now)
  }
  heartbeat(id: string, input: z.input<typeof heartbeat> = {}, now = Date.now()) {
    const node = this.nodes.get(id)
    if (!node) throw new Error('Unknown node')
    Object.assign(node, heartbeat.parse(input), { lastHeartbeat: now })
    return { ...node, status: 'online' as const }
  }
  unregister(id: string) { return this.nodes.delete(id) }
  list(now = Date.now()) {
    return Array.from(this.nodes.values(), node => ({ ...node, status:
      now - node.lastHeartbeat > this.heartbeatTimeoutMs ? 'offline' as const : 'online' as const }))
  }
  selectNode(selector: Role['runtime']['node_selector'], now = Date.now()) {
    const available = this.list(now).filter(n => n.status === 'online' && n.activeRuns < n.maxConcurrency)
      .sort((a, b) => a.activeRuns - b.activeRuns)
    return available.find(n => selector.preferred_tags.every(tag => n.tags.includes(tag))) ??
      (selector.fallback_any ? available[0] : null) ?? null
  }
}
