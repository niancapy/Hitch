import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type {
  AdapterKind,
  NodeSettingsSnapshot,
  PermissionMode,
  QueuedMessage,
  QueuedMessageConfig,
  ThreadEvent,
} from "@hitch/protocol";
import {
  HitchLogo,
  IconArena,
  IconBoard,
  IconChat,
  IconCheck,
  IconClose,
  IconListQueue,
  IconPencil,
  IconSend,
  IconStop,
  IconTerminal,
} from "./icons";
import { MessageQueueTray } from "./components/MessageQueueTray";
import { Badge, Button, Input, Textarea } from "./primitives";

export function adapterKey(adapter: AdapterKind) {
  return adapter.slot === "custom_acp" ? "custom_acp:" + adapter.slot_id : adapter.slot;
}

export type Message = {
  text: string;
  adapter: AdapterKind;
  model: string;
  effort: string | null;
  permission_mode?: PermissionMode;
};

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

type ComposerDraftStash = {
  text: string;
  agentSlot?: string;
  model: string;
  effort: string;
  permissionMode: PermissionMode;
};

type EditingQueueState = {
  queueId: string;
  fallbackPosition: number;
  originalItem: QueuedMessage;
  stash: ComposerDraftStash;
};

const PERMISSION_MODES: { value: PermissionMode; label: string }[] = [
  { value: "ask", label: "询问审批" },
  { value: "auto", label: "自动放行" },
  { value: "read_only", label: "只读模式" },
];

function toPermissionMode(value?: string | null): PermissionMode {
  if (value === "read_only" || value === "auto" || value === "ask") return value;
  return "ask";
}

type ComposerProps = {
  nodes: { id: string; name: string }[];
  snapshot: NodeSettingsSnapshot;
  adapter?: AdapterKind;
  modelEvent?: ThreadEvent;
  busy: boolean;
  threadRunning?: boolean;
  disabled?: boolean;
  permissionMode?: PermissionMode;
  text: string;
  onTextChange: (text: string) => void;
  onNodeChange: (id: string) => void;
  onSend: (message: Message) => Promise<boolean>;
  onCancel?: () => void;
  onOpenTerminal?: () => void;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  queueItems?: QueuedMessage[];
  onEnqueue?: (text: string, frozenConfig: QueuedMessageConfig) => Promise<boolean>;
  onSaveQueueEdit?: (queueId: string, text: string, frozenConfig: QueuedMessageConfig) => Promise<boolean>;
  onRemoveQueueItem?: (queueId: string) => Promise<boolean> | void;
};

export function Composer({
  nodes,
  snapshot,
  adapter,
  modelEvent,
  busy,
  threadRunning,
  disabled,
  permissionMode: initialPermissionMode = "ask",
  text,
  onTextChange,
  onNodeChange,
  onSend,
  onCancel,
  onOpenTerminal,
  textareaRef,
  queueItems,
  onEnqueue,
  onSaveQueueEdit,
  onRemoveQueueItem,
}: ComposerProps) {
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const resolvedTextareaRef = textareaRef ?? internalTextareaRef;

  const [choice, setChoice] = useState(adapter && adapterKey(adapter));
  const [modelRequired, setModelRequired] = useState(false);
  const [editingQueue, setEditingQueue] = useState<EditingQueueState | null>(null);
  const [submittingQueue, setSubmittingQueue] = useState(false);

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

  const sourceKey = [key ?? "", initialModel, initialEffort].join("\0");
  const [syncedSource, setSyncedSource] = useState(sourceKey);
  const [modelValue, setModelValue] = useState(initialModel);
  const [effortValue, setEffortValue] = useState(initialEffort);
  const [permMode, setPermMode] = useState<PermissionMode>(initialPermissionMode);

  if (!editingQueue && syncedSource !== sourceKey) {
    setSyncedSource(sourceKey);
    setModelValue(initialModel);
    setEffortValue(initialEffort);
    setModelRequired(false);
  }

  const queuedItems = useMemo(
    () =>
      (queueItems ?? [])
        .filter(item => item.status === "queued")
        .toSorted((a, b) => a.position - b.position || a.created_at_ms - b.created_at_ms),
    [queueItems],
  );

  const hasRunningProp = threadRunning !== undefined;
  const isRunning = hasRunningProp ? Boolean(threadRunning) : Boolean(onCancel || (busy && onEnqueue));
  const inputDisabled = Boolean(disabled || submittingQueue || (hasRunningProp ? busy : busy && !onEnqueue));

  function sourceKeyFor(slotKey?: string) {
    const targetSlot = enabled.find(s => adapterKey(s.adapter) === slotKey) ?? enabled[0];
    const k = targetSlot ? adapterKey(targetSlot.adapter) : "";
    const p = adapter && adapterKey(adapter) === k && modelEvent?.payload;
    const sel = p && typeof p === "object" && !Array.isArray(p) ? p : undefined;
    const m = typeof sel?.model === "string" ? sel.model : targetSlot?.default_model ?? "";
    const ef = sel ? String(sel.effort ?? "") : targetSlot?.default_effort ?? "";
    return [k, m, ef].join("\0");
  }

  function restoreStash(stash: ComposerDraftStash) {
    onTextChange(stash.text);
    const restoredSlot =
      stash.agentSlot && enabled.some(s => adapterKey(s.adapter) === stash.agentSlot)
        ? stash.agentSlot
        : key;
    if (restoredSlot) {
      setChoice(restoredSlot);
    }
    setSyncedSource(sourceKeyFor(restoredSlot));
    setModelValue(stash.model);
    setEffortValue(stash.effort);
    setPermMode(stash.permissionMode);
    setModelRequired(false);
  }

  function cancelQueueEdit() {
    if (!editingQueue) return;
    const { stash } = editingQueue;
    setEditingQueue(null);
    restoreStash(stash);
  }

  // If the edited queued item disappears (dispatched/removed externally), restore stashed draft safely.
  useEffect(() => {
    if (!editingQueue) return;
    if (!queuedItems.some(item => item.queue_id === editingQueue.queueId)) {
      const { stash } = editingQueue;
      setEditingQueue(null);
      restoreStash(stash);
    }
  }, [queuedItems, editingQueue]);

  function startEditQueueItem(item: QueuedMessage, index: number) {
    if (inputDisabled) return;
    const stash: ComposerDraftStash = editingQueue
      ? editingQueue.stash
      : {
          text,
          agentSlot: key,
          model: modelValue,
          effort: effortValue,
          permissionMode: permMode,
        };
    setEditingQueue({
      queueId: item.queue_id,
      fallbackPosition: index + 1,
      originalItem: item,
      stash,
    });
    onTextChange(item.text);
    if (item.frozen_config.agent_slot && enabled.some(s => adapterKey(s.adapter) === item.frozen_config.agent_slot)) {
      setChoice(item.frozen_config.agent_slot);
    }
    setModelValue(item.frozen_config.model ?? "");
    setEffortValue(item.frozen_config.effort ?? "");
    setPermMode(toPermissionMode(item.frozen_config.permission_mode));
    setModelRequired(false);
    resolvedTextareaRef.current?.focus();
  }

  function buildFrozenConfig(profileId?: string): QueuedMessageConfig {
    const trimmedModel = modelValue.trim();
    const trimmedEffort = effortValue.trim();
    return {
      ...(key ? { agent_slot: key } : {}),
      ...(profileId ? { profile_id: profileId } : {}),
      ...(trimmedModel ? { model: trimmedModel } : {}),
      ...(trimmedEffort ? { effort: trimmedEffort } : {}),
      permission_mode: permMode,
    };
  }

  const trayCurrentConfig: QueuedMessageConfig = editingQueue
    ? {
        ...(editingQueue.stash.agentSlot ? { agent_slot: editingQueue.stash.agentSlot } : {}),
        ...(editingQueue.stash.model.trim() ? { model: editingQueue.stash.model.trim() } : {}),
        ...(editingQueue.stash.effort.trim() ? { effort: editingQueue.stash.effort.trim() } : {}),
        permission_mode: editingQueue.stash.permissionMode,
      }
    : buildFrozenConfig();

  const editingPosition = editingQueue
    ? Math.max(
        1,
        queuedItems.findIndex(item => item.queue_id === editingQueue.queueId) + 1 || editingQueue.fallbackPosition,
      )
    : 0;

  const controlsDisabled = inputDisabled || (!editingQueue && isRunning && !onEnqueue);

  return (
    <div className="composer-dock">
      {queueItems !== undefined && (
        <MessageQueueTray
          items={queueItems}
          currentConfig={trayCurrentConfig}
          editingQueueId={editingQueue?.queueId ?? null}
          busy={inputDisabled}
          onEdit={startEditQueueItem}
          onRemove={queueId => {
            if (editingQueue?.queueId === queueId) {
              cancelQueueEdit();
            }
            void onRemoveQueueItem?.(queueId);
          }}
        />
      )}

      <form
        className={"composer" + (editingQueue ? " is-editing-queue" : "")}
        onKeyDown={e => {
          if (e.key === "Escape" && editingQueue) {
            e.preventDefault();
            cancelQueueEdit();
          }
        }}
        onSubmit={async e => {
          e.preventDefault();
          const trimmed = text.trim();
          if (inputDisabled || !trimmed) return;

          if (editingQueue) {
            if (!onSaveQueueEdit) return;
            const frozenConfig = buildFrozenConfig(editingQueue.originalItem.frozen_config.profile_id);
            setSubmittingQueue(true);
            try {
              const saved = await onSaveQueueEdit(editingQueue.queueId, trimmed, frozenConfig);
              if (saved) {
                const { stash } = editingQueue;
                setEditingQueue(null);
                restoreStash(stash);
              }
            } finally {
              setSubmittingQueue(false);
            }
            return;
          }

          if (!slot) return;

          if (isRunning && onEnqueue) {
            setSubmittingQueue(true);
            try {
              const enqueued = await onEnqueue(trimmed, buildFrozenConfig());
              if (enqueued) onTextChange("");
            } finally {
              setSubmittingQueue(false);
            }
            return;
          }

          const model = modelValue.trim();
          const effort = effortValue.trim();
          const changed = model !== initialModel || effort !== initialEffort;
          if (
            await onSend({
              text: trimmed,
              adapter: slot.adapter,
              model: changed ? model : "",
              effort: effort || null,
              permission_mode: permMode,
            })
          ) {
            onTextChange("");
          }
        }}
      >
        {editingQueue && (
          <div className="composer-edit-banner" role="status" aria-live="polite">
            <IconPencil size={13.5} />
            <span className="composer-edit-banner-text tabular">
              {`正在编辑第 ${editingPosition} 条排队消息 · 原位保存，不改变发送顺序`}
            </span>
          </div>
        )}

        <Textarea
          ref={resolvedTextareaRef}
          rows={3}
          aria-label="消息"
          value={text}
          disabled={inputDisabled}
          onChange={e => onTextChange(e.target.value)}
          placeholder={
            editingQueue
              ? "编辑排队消息内容…（Enter 保存修改，Escape 取消）"
              : isRunning && onEnqueue
                ? "当前轮次运行中 · 输入消息加入待发送队列（Enter 加入队列，Shift+Enter 换行）"
                : onCancel
                  ? "补充本轮指令…（Enter 发送，Shift+Enter 换行）"
                  : "输入工程任务或问题…（Enter 发送，Shift+Enter 换行）"
          }
          onKeyDown={e => {
            if (e.key === "Escape" && editingQueue) {
              e.preventDefault();
              cancelQueueEdit();
              return;
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.currentTarget.form!.requestSubmit();
            }
          }}
        />
        <div className="composer-footer">
          <fieldset className="row flex-wrap grow" disabled={controlsDisabled}>
            <select
              aria-label="目标设备"
              value={snapshot.node_id}
              disabled={controlsDisabled || Boolean(editingQueue) || isRunning}
              onChange={e => onNodeChange(e.target.value)}
            >
              {nodes.map(node => (
                <option key={node.id} value={node.id}>
                  {node.name}
                </option>
              ))}
            </select>
            <select
              aria-label="引擎"
              value={key ?? ""}
              disabled={!slot || controlsDisabled}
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
              <div className="row flex-wrap">
                <Input
                  aria-label="模型"
                  name="model"
                  list="models"
                  required={!editingQueue && !isRunning && modelRequired}
                  value={modelValue}
                  onChange={e => setModelValue(e.target.value)}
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
                  value={effortValue}
                  placeholder="推理档位"
                  onChange={e => {
                    const next = e.target.value;
                    setEffortValue(next);
                    if (!editingQueue && !isRunning) {
                      setModelRequired(next.trim() !== initialEffort);
                    }
                  }}
                />
                <datalist id="efforts">
                  {["low", "medium", "high", "xhigh"].map(e => (
                    <option key={e} value={e} />
                  ))}
                </datalist>
                <select
                  aria-label="权限模式"
                  value={permMode}
                  onChange={e => setPermMode(toPermissionMode(e.target.value))}
                >
                  {PERMISSION_MODES.map(mode => (
                    <option key={mode.value} value={mode.value}>
                      {mode.label}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {onOpenTerminal && !editingQueue && (
              <Button
                className="composer-surface-pill"
                aria-label="打开终端模式"
                title="打开交互终端"
                disabled={inputDisabled}
                onClick={onOpenTerminal}
              >
                <IconTerminal size={13} />
                <span>终端模式</span>
              </Button>
            )}
            {!slot && <span role="status">请在设备设置启用引擎</span>}
            {!editingQueue && !isRunning && slot && adapter && adapterKey(adapter) !== key && (
              <span role="status">将用新引擎开启新对话</span>
            )}
          </fieldset>
          <div className="composer-submit-group">
            {editingQueue ? (
              <>
                <Button
                  className="subtle-outline composer-cancel-edit"
                  disabled={inputDisabled}
                  onClick={cancelQueueEdit}
                >
                  <IconClose size={13.5} />
                  <span>取消</span>
                </Button>
                <Button
                  type="submit"
                  aria-label="保存修改"
                  title="原位保存排队消息 (Enter)"
                  className="primary composer-save-edit"
                  disabled={inputDisabled || !text.trim()}
                >
                  <IconCheck size={14} />
                  <span>保存修改</span>
                </Button>
              </>
            ) : (
              <>
                {onCancel && (
                  <Button
                    className="composer-stop"
                    aria-label="中止本轮"
                    title="中止本轮"
                    disabled={inputDisabled}
                    onClick={onCancel}
                  >
                    <IconStop size={14} />
                  </Button>
                )}
                {isRunning && onEnqueue ? (
                  <Button
                    type="submit"
                    aria-label="加入队列"
                    title="加入待发送队列 (Enter)"
                    className="primary composer-enqueue-btn"
                    disabled={inputDisabled || !slot || !text.trim()}
                  >
                    <IconListQueue size={14} />
                    <span>加入队列</span>
                  </Button>
                ) : (
                  <Button
                    type="submit"
                    aria-label="发送"
                    title="发送 (Enter)"
                    className="primary"
                    disabled={inputDisabled || !slot || !text.trim()}
                  >
                    <IconSend size={16} />
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}
