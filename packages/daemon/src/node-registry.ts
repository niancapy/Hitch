import { NodeRegistrationSchema as registration, NodeHeartbeatSchema as heartbeat, type Role } from '@hitch/shared'
import { z } from 'zod'

export { registration, heartbeat }
type NodeRecord = z.output<typeof registration> & { lastHeartbeat: number; activeRuns: number; health?: z.output<typeof heartbeat>['health'] }

export class NodeRegistry {
  private nodes = new Map<string, NodeRecord>()
  constructor(readonly heartbeatTimeoutMs = 60000) {}
  register(input: z.input<typeof registration>, now = Date.now()) {
    const node = registration.parse(input)
    this.nodes.set(node.id, { ...node, lastHeartbeat: now, activeRuns: node.workload?.activeRuns ?? this.nodes.get(node.id)?.activeRuns ?? 0 })
    return this.heartbeat(node.id, {}, now)
  }
  heartbeat(id: string, input: z.input<typeof heartbeat> = {}, now = Date.now()) {
    const node = this.nodes.get(id)
    if (!node) throw new Error('Unknown node')
    const data = heartbeat.parse(input)
    Object.assign(node, data, { lastHeartbeat: now, activeRuns: data.workload?.activeRuns ?? data.activeRuns ?? node.activeRuns })
    return { ...node, status: 'online' as const }
  }
  unregister(id: string) { return this.nodes.delete(id) }
  list(now = Date.now()) {
    return Array.from(this.nodes.values(), node => {
      const status = now - node.lastHeartbeat > this.heartbeatTimeoutMs ? 'offline' as const : 'online' as const
      const queuedRuns = node.workload?.queuedRuns ?? 0
      return { ...node, status, availability: status, queuedRuns,
        workload: node.activeRuns ? 'working' : queuedRuns ? 'queued' : 'idle',
        detectedPresets: node.detectedPresets?.filter(item => item.available) ?? [] }
    })
  }
  selectNode(selector: Role['runtime']['node_selector'], now = Date.now()) {
    const available = this.list(now).filter(n => n.status === 'online' && n.activeRuns < n.maxConcurrency)
      .sort((a, b) => a.activeRuns - b.activeRuns)
    return available.find(n => selector.preferred_tags.every(tag => n.tags.includes(tag))) ??
      (selector.fallback_any ? available[0] : null) ?? null
  }
}
