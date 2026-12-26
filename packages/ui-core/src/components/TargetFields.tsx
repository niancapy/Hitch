import { useState } from "react";
import type { AdapterKind, ProfileFallbackStep } from "@hitch/protocol";
import { adapterSlotDisplayName } from "../Composer";
import type { Device } from "../Settings";
import { Input } from "../primitives";

const slots = ["codex", "antigravity", "claude", "builtin_pi", "system_pi", "custom_acp"] as const;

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

export function TargetFields({ nodes, prefix, initial, manual = false }: {
  nodes: Device[]; prefix: string; initial?: ProfileFallbackStep; manual?: boolean;
}) {
  const [slot, setSlot] = useState<string>(initial?.adapter.slot ?? "codex");
  const node = initial?.node_id;
  return <div className="fields">
    <label>{prefix === "primary" ? "主引擎" : "引擎"}
      <select name={prefix + "slot"} value={slot} onChange={event => setSlot(event.target.value)}>
        {slots.map(key => <option key={key} value={key}>{adapterSlotDisplayName(key, true)}</option>)}
      </select>
    </label>
    {slot === "custom_acp" && <label>槽位 ID<Input name={prefix + "id"} required pattern=".*\S.*"
      defaultValue={initial?.adapter.slot === "custom_acp" ? initial.adapter.slot_id : ""} /></label>}
    <label>{prefix === "primary" ? "默认设备" : "设备"}
      <select name={prefix + "node"} required={manual} defaultValue={node ?? (manual ? nodes[0]?.id : "")}>
        {!manual && <option value="">跟随当前设备</option>}
        {node && !nodes.some(n => n.id === node) && <option value={node}>{node}</option>}
        {nodes.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
      </select>
    </label>
    <label>模型<Input name={prefix + "model"} defaultValue={initial?.model ?? ""} /></label>
    <label>推理档位<Input name={prefix + "effort"} defaultValue={initial?.effort ?? ""} /></label>
  </div>;
}
