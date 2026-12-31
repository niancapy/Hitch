import { useState } from "react";
import type { AdapterKind, ProfileFallbackStep } from "@hitch/protocol";
import { adapterKey, adapterSlotDisplayName } from "../adapter";
import type { Device } from "../Settings";
import { Input } from "../primitives";
import { ModelEffortFields, nodeEntry, type ModelSnapshot, type ModelSources } from "./ModelEffortFields";

const slots = ["codex", "antigravity", "claude", "omp", "builtin_pi", "system_pi", "custom_acp"] as const;

export function field(data: FormData, name: string) {
  return String(data.get(name) ?? "").trim();
}

export function readTarget(data: FormData, prefix: string): ProfileFallbackStep {
  const slot = field(data, prefix + "slot") as AdapterKind["slot"];
  return {
    adapter: slot === "custom_acp" ? { slot, slot_id: field(data, prefix + "id") } : { slot },
    node_id: field(data, prefix + "node") || null,
    model: field(data, prefix + "model") || null,
    effort: field(data, prefix + "effort") || null,
  };
}

export type TargetSources = ModelSources & {
  currentNodeId?: string;
  snapshotsByNode?: Record<string, ModelSnapshot>;
};

export function TargetFields({ nodes, prefix, initial, currentNodeId, snapshotsByNode, onNodeChange, ...models }: TargetSources & {
  nodes: Device[]; prefix: string; initial?: ProfileFallbackStep;
  onNodeChange?: (node: string) => void;
}) {
  const [slot, setSlot] = useState<string>(initial?.adapter.slot ?? "codex");
  const [customId, setCustomId] = useState(initial?.adapter.slot === "custom_acp" ? initial.adapter.slot_id : "");
  const [node, setNode] = useState(initial?.node_id ?? "");
  const nodeId = node || currentNodeId || nodes[0]?.id || "";
  const slotKey = slot === "custom_acp" ? "custom_acp:" + customId.trim() : slot;
  const original = initial && adapterKey(initial.adapter) === slotKey && (initial.node_id ?? "") === node;
  return <div className="fields">
    <label>{prefix === "primary" ? "主引擎" : "引擎"}
      <select name={prefix + "slot"} value={slot} onChange={event => setSlot(event.target.value)}>
        {slots.map(key => <option key={key} value={key}>{adapterSlotDisplayName(key, true)}</option>)}
      </select>
    </label>
    {slot === "custom_acp" && <label>槽位 ID<Input name={prefix + "id"} required pattern=".*\S.*"
      value={customId} onChange={event => setCustomId(event.target.value)} /></label>}
    <label>{prefix === "primary" ? "默认设备" : "设备"}
      <select name={prefix + "node"} value={node} onChange={event => {
        setNode(event.target.value);
        onNodeChange?.(event.target.value);
      }}>
        <option value="">跟随当前设备</option>
        {node && !nodes.some(n => n.id === node) && <option value={node}>{node}</option>}
        {nodes.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
      </select>
    </label>
    <ModelEffortFields {...models} key={JSON.stringify([node, nodeId, slotKey])} prefix={prefix} nodeId={nodeId}
      online={nodes.some(n => n.id === nodeId && n.online)} slotKey={slotKey} snapshot={nodeEntry(snapshotsByNode, nodeId)}
      initial={original ? initial : undefined} />
  </div>;
}
