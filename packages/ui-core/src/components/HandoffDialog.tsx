import { useRef, useState } from "react";
import type { ThreadHandoffParams, ThreadHandoffResult, WorkerProfile } from "@hitch/protocol";
import { adapterDisplayName, adapterKey } from "../Composer";
import { IconHandoff } from "../icons";
import type { Device } from "../Settings";
import { Button, Dialog, Textarea } from "../primitives";
import { ModelEffortFields, type ModelSnapshot, type ModelSources } from "./ModelEffortFields";
import { field } from "./TargetFields";

export function HandoffDialog({ profiles, nodes, current, busy, error, submitDisabled = false, statusMessage,
  onLoadNode, onClose, onSubmit, onResume, ...models }: ModelSources & {
  profiles: WorkerProfile[];
  nodes: Device[];
  current: ModelSnapshot;
  busy: boolean;
  error: string;
  submitDisabled?: boolean;
  statusMessage?: string;
  onLoadNode: (id: string) => Promise<ModelSnapshot | undefined>;
  onClose: () => void;
  onSubmit: (params: Omit<ThreadHandoffParams, "thread_id">) => void;
  onResume?: () => void;
}) {
  const [manual, setManual] = useState(!profiles.length);
  const [target, setTarget] = useState(current);
  const request = useRef(0);
  const [selected, setSelected] = useState("");
  const enabled = target.agent_configs.filter(config => config.enabled);
  const engineKey = selected || (enabled[0] && adapterKey(enabled[0].adapter));
  const blocked = busy || submitDisabled;
  return <Dialog open title="换引擎接力" onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      if (blocked) return;
      if (onResume) return onResume();
      const data = new FormData(event.currentTarget);
      const extra_instruction = field(data, "instruction") || undefined;
      if (manual) {
        const engine = enabled.find(config => adapterKey(config.adapter) === field(data, "engine"));
        if (engine) onSubmit({ target_node_id: target.node_id, target_adapter: engine.adapter,
          model: field(data, "model") || undefined, effort: field(data, "effort") || undefined, extra_instruction });
      } else {
        onSubmit({ target_profile_id: field(data, "profile"), extra_instruction });
      }
    }}>
      <fieldset disabled={blocked || !!onResume} className="stack">
        <div className="surface-choice">
          <Button aria-pressed={!manual} disabled={!profiles.length} onClick={() => setManual(false)}>使用工种</Button>
          <Button aria-pressed={manual} onClick={() => setManual(true)}>手动指定</Button>
        </div>
        <div className="fields" hidden={manual}>
          <label>目标工种<select name="profile" required={!manual}>
            {profiles.map(p => <option key={p.profile_id} value={p.profile_id}>{p.name} · {adapterDisplayName(p.primary_adapter, { compact: true })}</option>)}
          </select></label>
        </div>
        <div className="fields" hidden={!manual}>
          <label>目标设备<select value={target.node_id} onChange={async e => {
            const id = e.target.value;
            const version = ++request.current;
            const next = await onLoadNode(id);
            if (version === request.current && next?.node_id === id) {
              setTarget(next);
              setSelected("");
            }
          }}>
            {nodes.map(node => <option key={node.id} value={node.id}>{node.name}</option>)}
          </select></label>
          <label>目标引擎<select name="engine" value={engineKey ?? ""} onChange={e => setSelected(e.target.value)} required={manual}>
            {enabled.map(({ adapter, label }) => <option key={adapterKey(adapter)} value={adapterKey(adapter)}>{adapterDisplayName(adapter, { compact: true, fallbackLabel: label })}</option>)}
          </select></label>
          {manual && !enabled.length && <p role="alert">此设备没有已启用的引擎</p>}
          {engineKey && <ModelEffortFields {...models} key={JSON.stringify([target.node_id, engineKey])}
            online={nodes.some(n => n.id === target.node_id && n.online)}
            nodeId={target.node_id} snapshot={target} slotKey={engineKey} />}
        </div>
        <label>交接补充指令<Textarea name="instruction" rows={3} /></label>
      </fieldset>
      {statusMessage && <p role="status">{statusMessage}</p>}
      {error && <p role="alert">{error}</p>}
      <Button className="primary" type="submit" disabled={blocked || (!onResume && !(manual ? enabled : profiles).length)}>
        <IconHandoff size={14} />{onResume ? "打开已创建的接力会话" : "开始接力"}
      </Button>
    </form>
  </Dialog>;
}

export function HandoffSummary({ result, deviceName }: {
  result: ThreadHandoffResult; deviceName: (id: string) => string;
}) {
  const { handoff_context: context, to_node_id, to_adapter } = result;
  return <details open className="handoff-summary">
    <summary className="row">
      <IconHandoff size={14} />
      <span>
        接力上下文 · {deviceName(context.from_node_id)} / {adapterDisplayName(context.from_adapter, { compact: true })}
        {" → "}{deviceName(to_node_id)} / {adapterDisplayName(to_adapter, { compact: true })}
      </span>
    </summary>
    <div className="handoff-rows">
      <p><strong>目标</strong><span>{context.goal_summary}</span></p>
      <p><strong>已完成</strong><span>{context.completed_steps.join(" · ") || "暂无"}</span></p>
      <p><strong>触达文件</strong><span>{context.touched_files.join(" · ") || "暂无"}</span></p>
      {context.next_instruction && <p><strong>下一步</strong><span>{context.next_instruction}</span></p>}
    </div>
  </details>;
}
