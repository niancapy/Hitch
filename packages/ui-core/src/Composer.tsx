import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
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

type EditingQueueState = {
  queueId: string;
  fallbackPosition: number;
  originalItem: QueuedMessage;
  draftText: string;
  draftSlot?: string;
  draftModel: string;
  draftEffort: string;
  draftPermissionMode: PermissionMode;
  draftAttachments: string[];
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

function normOpt(value?: string | null): string {
  return (value ?? "").trim();
}

function buildEditFrozenConfig(edit: EditingQueueState): QueuedMessageConfig {
  const trimmedModel = edit.draftModel.trim();
  const trimmedEffort = edit.draftEffort.trim();
  const slotVal = edit.draftSlot?.trim();
  const profileId = edit.originalItem.frozen_config.profile_id;
  return {
    ...(slotVal ? { agent_slot: slotVal } : {}),
    ...(profileId ? { profile_id: profileId } : {}),
    ...(trimmedModel ? { model: trimmedModel } : {}),
    ...(trimmedEffort ? { effort: trimmedEffort } : {}),
    permission_mode: edit.draftPermissionMode,
  };
}

function isQueueEditUnchanged(
  edit: EditingQueueState,
  trimmedText: string,
  nextConfig: QueuedMessageConfig,
): boolean {
  const orig = edit.originalItem;
  if (trimmedText !== orig.text.trim()) return false;
  if (normOpt(nextConfig.agent_slot) !== normOpt(orig.frozen_config.agent_slot)) return false;
  if (normOpt(nextConfig.profile_id) !== normOpt(orig.frozen_config.profile_id)) return false;
  if (normOpt(nextConfig.model) !== normOpt(orig.frozen_config.model)) return false;
  if (normOpt(nextConfig.effort) !== normOpt(orig.frozen_config.effort)) return false;
  if (toPermissionMode(nextConfig.permission_mode) !== toPermissionMode(orig.frozen_config.permission_mode)) {
    return false;
  }
  const origAttachments = orig.attachments ?? [];
  const nextAttachments = edit.draftAttachments;
  if (origAttachments.length !== nextAttachments.length) return false;
  return origAttachments.every((att, idx) => att === nextAttachments[idx]);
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
  approvalBar?: ReactNode;
  queueItems?: QueuedMessage[];
  onEnqueue?: (text: string, frozenConfig: QueuedMessageConfig) => Promise<boolean>;
  onSaveQueueEdit?: (
    queueId: string,
    text: string,
    frozenConfig: QueuedMessageConfig,
    attachments: string[],
  ) => Promise<boolean>;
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
  approvalBar,
  queueItems,
  onEnqueue,
  onSaveQueueEdit,
  onRemoveQueueItem,
}: ComposerProps) {
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const resolvedTextareaRef = textareaRef ?? internalTextareaRef;
  const latestTextRef = useRef(text);
  latestTextRef.current = text;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  const activeSlotKey = editingQueue ? (editingQueue.draftSlot ?? key) : key;
  const activeSlot = enabled.find(s => adapterKey(s.adapter) === activeSlotKey) ?? slot;
  const hasUnlistedEditSlot = Boolean(
    editingQueue?.draftSlot && !enabled.some(s => adapterKey(s.adapter) === editingQueue.draftSlot),
  );

  const models =
    activeSlot?.adapter.slot === "builtin_pi"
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

  if (syncedSource !== sourceKey) {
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

  function cancelQueueEdit() {
    if (!editingQueue) return;
    setEditingQueue(null);
  }

  // If the edited queued item disappears (dispatched/removed externally), exit edit mode safely.
  // Parent unsent draft and normal composer config were never overwritten.
  useEffect(() => {
    if (!editingQueue) return;
    if (!queuedItems.some(item => item.queue_id === editingQueue.queueId)) {
      setEditingQueue(null);
    }
  }, [queuedItems, editingQueue]);

  function startEditQueueItem(item: QueuedMessage, index: number) {
    if (inputDisabled) return;
    setEditingQueue({
      queueId: item.queue_id,
      fallbackPosition: index + 1,
      originalItem: item,
      draftText: item.text,
      draftSlot: item.frozen_config.agent_slot,
      draftModel: item.frozen_config.model ?? "",
      draftEffort: item.frozen_config.effort ?? "",
      draftPermissionMode: toPermissionMode(item.frozen_config.permission_mode),
      draftAttachments: [...(item.attachments ?? [])],
    });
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

  const trayCurrentConfig: QueuedMessageConfig = buildFrozenConfig();
  const activeText = editingQueue ? editingQueue.draftText : text;
  const activeModel = editingQueue ? editingQueue.draftModel : modelValue;
  const activeEffort = editingQueue ? editingQueue.draftEffort : effortValue;
  const activePermMode = editingQueue ? editingQueue.draftPermissionMode : permMode;

  const editingPosition = editingQueue
    ? Math.max(
        1,
        queuedItems.findIndex(item => item.queue_id === editingQueue.queueId) + 1 || editingQueue.fallbackPosition,
      )
    : 0;

  const controlsDisabled = inputDisabled || (!editingQueue && isRunning && !onEnqueue);

  return (
    <div className="composer-dock">
      {approvalBar}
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
          const trimmed = activeText.trim();
          if (inputDisabled || !trimmed) return;

          if (editingQueue) {
            const frozenConfig = buildEditFrozenConfig(editingQueue);
            if (isQueueEditUnchanged(editingQueue, trimmed, frozenConfig)) {
              setEditingQueue(null);
              return;
            }
            if (!onSaveQueueEdit) return;
            const attachments = [...editingQueue.draftAttachments];
            setSubmittingQueue(true);
            try {
              const saved = await onSaveQueueEdit(editingQueue.queueId, trimmed, frozenConfig, attachments);
              if (saved) {
                setEditingQueue(null);
              }
            } finally {
              setSubmittingQueue(false);
            }
            return;
          }

          if (!slot) return;

          if (isRunning && onEnqueue) {
            const submittedText = text;
            setSubmittingQueue(true);
            try {
              const enqueued = await onEnqueue(trimmed, buildFrozenConfig());
              if (enqueued && mountedRef.current && latestTextRef.current === submittedText) {
                onTextChange("");
              }
            } finally {
              setSubmittingQueue(false);
            }
            return;
          }

          const submittedText = text;
          const model = modelValue.trim();
          const effort = effortValue.trim();
          const changed = model !== initialModel || effort !== initialEffort;
          if (
            (await onSend({
              text: trimmed,
              adapter: slot.adapter,
              model: changed ? model : "",
              effort: effort || null,
              permission_mode: permMode,
            })) &&
            mountedRef.current &&
            latestTextRef.current === submittedText
          ) {
            onTextChange("");
          }
        }}
      >
        {editingQueue && (
          <div className="composer-edit-banner" role="status" aria-live="polite">
            <div className="composer-edit-banner-head">
              <IconPencil size={13.5} />
              <span className="composer-edit-banner-text tabular">
                {`正在编辑第 ${editingPosition} 条排队消息 · 原位保存，不改变发送顺序`}
              </span>
            </div>
            {editingQueue.draftAttachments.length > 0 && (
              <div className="composer-edit-attachments" aria-label="排队消息附件">
                {editingQueue.draftAttachments.map((att, idx) => (
                  <span key={`${att}-${idx}`} className="composer-attachment-chip" title={att}>
                    <span className="composer-attachment-name">{att}</span>
                    <Button
                      className="composer-attachment-remove"
                      disabled={inputDisabled}
                      aria-label={`移除附件 ${att}`}
                      title={`移除附件 ${att}`}
                      onClick={() =>
                        setEditingQueue(current =>
                          current
                            ? {
                                ...current,
                                draftAttachments: current.draftAttachments.filter((_, i) => i !== idx),
                              }
                            : current,
                        )
                      }
                    >
                      <IconClose size={11.5} />
                    </Button>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        <Textarea
          ref={resolvedTextareaRef}
          rows={3}
          aria-label="消息"
          value={activeText}
          disabled={inputDisabled}
          onChange={e => {
            const nextVal = e.target.value;
            if (editingQueue) {
              setEditingQueue(current => (current ? { ...current, draftText: nextVal } : current));
            } else {
              onTextChange(nextVal);
            }
          }}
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
              value={activeSlotKey ?? ""}
              disabled={(!activeSlot && !hasUnlistedEditSlot) || controlsDisabled}
              onChange={e => {
                const nextSlot = e.target.value;
                if (editingQueue) {
                  setEditingQueue(current => (current ? { ...current, draftSlot: nextSlot || undefined } : current));
                } else {
                  setChoice(nextSlot);
                  setModelRequired(false);
                }
              }}
            >
              {hasUnlistedEditSlot && editingQueue?.draftSlot && (
                <option value={editingQueue.draftSlot}>{editingQueue.draftSlot}</option>
              )}
              {enabled.map(s => (
                <option key={adapterKey(s.adapter)} value={adapterKey(s.adapter)}>
                  {s.label}
                </option>
              ))}
            </select>
            {(activeSlot || editingQueue) && (
              <div className="row flex-wrap">
                <Input
                  aria-label="模型"
                  name="model"
                  list="models"
                  required={!editingQueue && !isRunning && modelRequired}
                  value={activeModel}
                  onChange={e => {
                    const nextModel = e.target.value;
                    if (editingQueue) {
                      setEditingQueue(current => (current ? { ...current, draftModel: nextModel } : current));
                    } else {
                      setModelValue(nextModel);
                    }
                  }}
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
                  value={activeEffort}
                  placeholder="推理档位"
                  onChange={e => {
                    const next = e.target.value;
                    if (editingQueue) {
                      setEditingQueue(current => (current ? { ...current, draftEffort: next } : current));
                    } else {
                      setEffortValue(next);
                      if (!isRunning) {
                        setModelRequired(next.trim() !== initialEffort);
                      }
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
                  value={activePermMode}
                  onChange={e => {
                    const nextMode = toPermissionMode(e.target.value);
                    if (editingQueue) {
                      setEditingQueue(current => (current ? { ...current, draftPermissionMode: nextMode } : current));
                    } else {
                      setPermMode(nextMode);
                    }
                  }}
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
                  disabled={inputDisabled || !activeText.trim()}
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
