import { ArrowUp, Square } from "lucide-react";
import { useState } from "react";
import type { AdapterKind, NodeSettingsSnapshot, ThreadEvent } from "@hitch/protocol";
import { Button, Input, Textarea } from "./primitives";

export function adapterKey(adapter: AdapterKind) {
  return adapter.slot === "custom_acp" ? "custom_acp:" + adapter.slot_id : adapter.slot;
}

export type Message = { text: string; adapter: AdapterKind; model: string; effort: string | null };

type ComposerProps = {
  nodes: { id: string; name: string }[];
  snapshot: NodeSettingsSnapshot;
  adapter?: AdapterKind;
  modelEvent?: ThreadEvent;
  busy: boolean;
  text: string;
  onTextChange: (text: string) => void;
  onNodeChange: (id: string) => void;
  onSend: (message: Message) => Promise<boolean>;
  onCancel?: () => void;
};

export function Composer({ nodes, snapshot, adapter, modelEvent, busy, text, onTextChange, onNodeChange, onSend, onCancel }: ComposerProps) {
  const [choice, setChoice] = useState(adapter && adapterKey(adapter));
  const [modelRequired, setModelRequired] = useState(false);
  const enabled = snapshot.agent_configs.filter(slot => slot.enabled === true);
  const slot = enabled.find(s => adapterKey(s.adapter) === choice) ?? enabled[0];
  const key = slot && adapterKey(slot.adapter);
  if (choice !== key) {
    setChoice(key);
    setModelRequired(false);
  }
  const models = slot?.adapter.slot === "builtin_pi"
    ? snapshot.builtin_pi_providers.flatMap(p => p.models.map(model => p.name + "/" + model))
    : [];
  const payload = adapter && adapterKey(adapter) === key && modelEvent?.payload;
  const selected = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : undefined;
  const initialModel = typeof selected?.model === "string" ? selected.model : slot?.default_model ?? "";
  const initialEffort = selected ? String(selected.effort ?? "") : slot?.default_effort ?? "";
  return <form className="composer" onSubmit={async e => {
    e.preventDefault();
    if (!slot || busy || !text.trim()) return;
    const data = new FormData(e.currentTarget);
    const model = String(data.get("model") ?? "").trim();
    const effort = String(data.get("effort") ?? "").trim();
    const changed = model !== initialModel || effort !== initialEffort;
    if (await onSend({ text: text.trim(), adapter: slot.adapter, model: changed ? model : "", effort: effort || null })) {
      onTextChange("");
    }
  }}>
    <Textarea rows={3} aria-label="消息" value={text} disabled={busy} onChange={e => onTextChange(e.target.value)}
      placeholder={onCancel ? "补充本轮指令…" : "发送消息…"}
      onKeyDown={e => {
        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.currentTarget.form!.requestSubmit();
        }
      }} />
    <div className="row flex-wrap">
      <fieldset className="row flex-wrap grow" disabled={busy || !!onCancel}>
        <select aria-label="目标设备" value={snapshot.node_id} onChange={e => onNodeChange(e.target.value)}>
          {nodes.map(node => <option key={node.id} value={node.id}>{node.name}</option>)}
        </select>
        <select aria-label="引擎" value={key ?? ""} disabled={!slot} onChange={e => {
          setChoice(e.target.value);
          setModelRequired(false);
        }}>
          {enabled.map(s => <option key={adapterKey(s.adapter)} value={adapterKey(s.adapter)}>{s.label}</option>)}
        </select>
        {slot && <div className="row flex-wrap" key={[key, initialModel, initialEffort].join("/")}>
          <Input aria-label="模型" name="model" list="models" required={modelRequired} defaultValue={initialModel}
            placeholder={modelRequired ? "请指定模型" : "默认模型"} />
          <datalist id="models">{[...new Set(models)].map(m => <option key={m} value={m} />)}</datalist>
          <Input aria-label="推理档位" name="effort" list="efforts" defaultValue={initialEffort} placeholder="推理档位"
            onChange={e => setModelRequired(e.target.value.trim() !== initialEffort)} />
          <datalist id="efforts">{["low", "medium", "high", "xhigh"].map(e => <option key={e} value={e} />)}</datalist>
        </div>}
        {!slot && <span role="status">请在设备设置启用引擎</span>}
        {slot && adapter && adapterKey(adapter) !== key && <span role="status">将用新引擎开启新对话</span>}
      </fieldset>
      {onCancel && <Button aria-label="中止本轮" disabled={busy} onClick={onCancel}><Square /></Button>}
      <Button type="submit" aria-label="发送" className="primary" disabled={busy || !slot || !text.trim()}><ArrowUp /></Button>
    </div>
  </form>;
}
