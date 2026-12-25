import { useState, type RefObject } from "react";
import type { AdapterKind, NodeSettingsSnapshot, ThreadEvent } from "@hitch/protocol";
import {
  HitchLogo,
  IconArena,
  IconBoard,
  IconChat,
  IconSend,
  IconStop,
  IconTerminal,
} from "./icons";
import { Badge, Button, Input, Textarea } from "./primitives";

export function adapterKey(adapter: AdapterKind) {
  return adapter.slot === "custom_acp" ? "custom_acp:" + adapter.slot_id : adapter.slot;
}

export type Message = { text: string; adapter: AdapterKind; model: string; effort: string | null };

export type WelcomeAction = {
  id: string;
  title: string;
  description: string;
  icon: "chat" | "terminal" | "arena" | "board";
  onClick: () => void;
};

export function WelcomeEmptyState({
  deviceName,
  actions,
}: {
  deviceName?: string;
  actions: WelcomeAction[];
}) {
  const iconMap = {
    chat: IconChat,
    terminal: IconTerminal,
    arena: IconArena,
    board: IconBoard,
  };
  return (
    <section className="welcome" aria-label="开始工作">
      <div className="welcome-mark">
        <HitchLogo size={28} />
      </div>
      <h1>Hitch</h1>
      <p className="welcome-subtitle">跨设备 AI 工程工作台 · 在本地与远端节点间自由切换对话、终端、多引擎比选与看板交付。</p>
      {deviceName && <Badge>{deviceName}</Badge>}
      <div className="welcome-actions">
        {actions.map(action => {
          const Icon = iconMap[action.icon];
          return (
            <Button key={action.id} className="welcome-action" onClick={action.onClick}>
              <span className="welcome-action-icon" aria-hidden="true">
                <Icon size={15} />
              </span>
              <span className="welcome-action-copy">
                <span className="welcome-action-title">{action.title}</span>
                <span className="welcome-action-desc">{action.description}</span>
              </span>
            </Button>
          );
        })}
      </div>
    </section>
  );
}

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
  onOpenTerminal?: () => void;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
};

export function Composer({
  nodes,
  snapshot,
  adapter,
  modelEvent,
  busy,
  text,
  onTextChange,
  onNodeChange,
  onSend,
  onCancel,
  onOpenTerminal,
  textareaRef,
}: ComposerProps) {
  const [choice, setChoice] = useState(adapter && adapterKey(adapter));
  const [modelRequired, setModelRequired] = useState(false);
  const enabled = snapshot.agent_configs.filter(slot => slot.enabled === true);
  const slot = enabled.find(s => adapterKey(s.adapter) === choice) ?? enabled[0];
  const key = slot && adapterKey(slot.adapter);
  if (choice !== key) {
    setChoice(key);
    setModelRequired(false);
  }
  const models =
    slot?.adapter.slot === "builtin_pi"
      ? snapshot.builtin_pi_providers.flatMap(p => p.models.map(model => p.name + "/" + model))
      : [];
  const payload = adapter && adapterKey(adapter) === key && modelEvent?.payload;
  const selected = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : undefined;
  const initialModel = typeof selected?.model === "string" ? selected.model : slot?.default_model ?? "";
  const initialEffort = selected ? String(selected.effort ?? "") : slot?.default_effort ?? "";

  return (
    <form
      className="composer"
      onSubmit={async e => {
        e.preventDefault();
        if (!slot || busy || !text.trim()) return;
        const data = new FormData(e.currentTarget);
        const model = String(data.get("model") ?? "").trim();
        const effort = String(data.get("effort") ?? "").trim();
        const changed = model !== initialModel || effort !== initialEffort;
        if (
          await onSend({
            text: text.trim(),
            adapter: slot.adapter,
            model: changed ? model : "",
            effort: effort || null,
          })
        ) {
          onTextChange("");
        }
      }}
    >
      <Textarea
        ref={textareaRef}
        rows={3}
        aria-label="消息"
        value={text}
        disabled={busy}
        onChange={e => onTextChange(e.target.value)}
        placeholder={onCancel ? "补充本轮指令…（Enter 发送，Shift+Enter 换行）" : "输入工程任务或问题…（Enter 发送，Shift+Enter 换行）"}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.currentTarget.form!.requestSubmit();
          }
        }}
      />
      <div className="composer-footer">
        <fieldset className="row flex-wrap grow" disabled={busy || !!onCancel}>
          <select aria-label="目标设备" value={snapshot.node_id} onChange={e => onNodeChange(e.target.value)}>
            {nodes.map(node => (
              <option key={node.id} value={node.id}>
                {node.name}
              </option>
            ))}
          </select>
          <select
            aria-label="引擎"
            value={key ?? ""}
            disabled={!slot}
            onChange={e => {
              setChoice(e.target.value);
              setModelRequired(false);
            }}
          >
            {enabled.map(s => (
              <option key={adapterKey(s.adapter)} value={adapterKey(s.adapter)}>
                {s.label}
              </option>
            ))}
          </select>
          {slot && (
            <div className="row flex-wrap" key={[key, initialModel, initialEffort].join("/")}>
              <Input
                aria-label="模型"
                name="model"
                list="models"
                required={modelRequired}
                defaultValue={initialModel}
                placeholder={modelRequired ? "请指定模型" : "默认模型"}
              />
              <datalist id="models">
                {[...new Set(models)].map(m => (
                  <option key={m} value={m} />
                ))}
              </datalist>
              <Input
                aria-label="推理档位"
                name="effort"
                list="efforts"
                defaultValue={initialEffort}
                placeholder="推理档位"
                onChange={e => setModelRequired(e.target.value.trim() !== initialEffort)}
              />
              <datalist id="efforts">
                {["low", "medium", "high", "xhigh"].map(e => (
                  <option key={e} value={e} />
                ))}
              </datalist>
            </div>
          )}
          {onOpenTerminal && (
            <Button
              className="composer-surface-pill"
              aria-label="打开终端模式"
              title="打开交互终端"
              disabled={busy}
              onClick={onOpenTerminal}
            >
              <IconTerminal size={13} />
              <span>终端模式</span>
            </Button>
          )}
          {!slot && <span role="status">请在设备设置启用引擎</span>}
          {slot && adapter && adapterKey(adapter) !== key && <span role="status">将用新引擎开启新对话</span>}
        </fieldset>
        <div className="composer-submit-group">
          {onCancel && (
            <Button className="composer-stop" aria-label="中止本轮" title="中止本轮" disabled={busy} onClick={onCancel}>
              <IconStop size={14} />
            </Button>
          )}
          <Button
            type="submit"
            aria-label="发送"
            title="发送 (Enter)"
            className="primary"
            disabled={busy || !slot || !text.trim()}
          >
            <IconSend size={16} />
          </Button>
        </div>
      </div>
    </form>
  );
}
