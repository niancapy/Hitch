import { useState } from "react";
import type { NodeSettingsSnapshot, ThreadHandoffParams, ThreadHandoffResult, WorkerProfile } from "@hitch/protocol";
import { adapterKey } from "../Composer";
import type { Device } from "../Settings";
import { Button, Dialog, Input, Textarea } from "../primitives";
import { field } from "./TargetFields";

type Target = Pick<NodeSettingsSnapshot, "node_id" | "agent_configs">;

export function HandoffDialog({ profiles, nodes, current, busy, error, onLoadNode, onClose, onSubmit, onResume }: {
  profiles: WorkerProfile[];
  nodes: Device[];
  current: Target;
  busy: boolean;
  error: string;
  onLoadNode: (id: string) => Promise<Target | undefined>;
  onClose: () => void;
  onSubmit: (params: Omit<ThreadHandoffParams, "thread_id">) => void;
  onResume?: () => void;
}) {
  const [manual, setManual] = useState(!profiles.length);
  const [target, setTarget] = useState(current);
  const enabled = target.agent_configs.filter(config => config.enabled);
  return <Dialog open title="换引擎接力" onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      if (busy) return;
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
      <fieldset disabled={busy || !!onResume} className="stack">
        <div className="surface-choice">
          <Button aria-pressed={!manual} disabled={!profiles.length} onClick={() => setManual(false)}>使用工种</Button>
          <Button aria-pressed={manual} onClick={() => setManual(true)}>手动指定</Button>
        </div>
        <div className="fields" hidden={manual}>
          <label>目标工种<select name="profile" required={!manual}>
            {profiles.map(p => <option key={p.profile_id} value={p.profile_id}>{p.name} · {adapterKey(p.primary_adapter)}</option>)}
          </select></label>
        </div>
        <div className="fields" hidden={!manual}>
          <label>目标设备<select value={target.node_id} onChange={async e => {
            const next = await onLoadNode(e.target.value);
            if (next) setTarget(next);
          }}>
            {nodes.map(node => <option key={node.id} value={node.id}>{node.name}</option>)}
          </select></label>
          <label>目标引擎<select name="engine" key={target.node_id} required={manual}>
            {enabled.map(({ adapter, label }) => <option key={adapterKey(adapter)} value={adapterKey(adapter)}>{label}</option>)}
          </select></label>
          {manual && !enabled.length && <p role="alert">此设备没有已启用的引擎</p>}
          <label>模型<Input name="model" /></label>
          <label>推理档位<Input name="effort" /></label>
        </div>
        <label>交接补充指令<Textarea name="instruction" rows={3} /></label>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <Button className="primary" type="submit" disabled={busy || (!onResume && !(manual ? enabled : profiles).length)}>
        {onResume ? "打开已创建的接力会话" : "开始接力"}
      </Button>
    </form>
  </Dialog>;
}

export function HandoffSummary({ result, deviceName }: {
  result: ThreadHandoffResult; deviceName: (id: string) => string;
}) {
  const { handoff_context: context, to_node_id, to_adapter } = result;
  return <details open className="handoff-summary">
    <summary>接力上下文 · {deviceName(context.from_node_id)} / {adapterKey(context.from_adapter)}
      {" → "}{deviceName(to_node_id)} / {adapterKey(to_adapter)}</summary>
    <p><strong>目标</strong>　{context.goal_summary}</p>
    <p><strong>已完成</strong>　{context.completed_steps.join(" · ") || "暂无"}</p>
    <p><strong>触达文件</strong>　{context.touched_files.join(" · ") || "暂无"}</p>
    {context.next_instruction && <p><strong>下一步</strong>　{context.next_instruction}</p>}
  </details>;
}
