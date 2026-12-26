import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type {
  AdapterKind,
  CachedAgentCapability,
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
  IconFolderGit,
  IconListQueue,
  IconPencil,
  IconSend,
  IconSettings,
  IconSparkles,
  IconStop,
  IconTerminal,
} from "./icons";
import { MessageQueueTray } from "./components/MessageQueueTray";
import { Badge, Button, Input, Textarea } from "./primitives";

export function adapterKey(adapter: AdapterKind) {
  return adapter.slot === "custom_acp" ? "custom_acp:" + adapter.slot_id : adapter.slot;
}

export function adapterDisplayName(
  adapter: AdapterKind,
  options: { compact?: boolean; fallbackLabel?: string } = {},
): string {
  const { fallbackLabel } = options;
  switch (adapter.slot) {
    case "builtin_pi":
      return "Hitch Agent";
    case "system_pi":
      return "Pi";
    case "codex":
      return fallbackLabel?.trim() || "Codex";
    case "antigravity":
      return fallbackLabel?.trim() || "Antigravity";
    case "claude":
      return fallbackLabel?.trim() || "Claude";
    case "custom_acp":
      return fallbackLabel?.trim() || adapter.slot_id;
  }
}

export function adapterSlotDisplayName(slot: string, _compact = false): string {
  if (slot === "builtin_pi") return "Hitch Agent";
  if (slot === "system_pi") return "Pi";
  if (slot === "codex") return "Codex";
  if (slot === "antigravity") return "Antigravity";
  if (slot === "claude") return "Claude";
  if (slot.startsWith("custom_acp:")) return slot.slice("custom_acp:".length) || slot;
  return slot;
}

export type Message = {
  text: string;
  rawText?: string;
  adapter: AdapterKind;
  model: string;
  effort: string | null;
  modelChanged?: boolean;
  effortChanged?: boolean;
  permission_mode?: PermissionMode;
  workspace_path?: string;
};

export type WelcomeAction = {
  id: string;
  title: string;
  description: string;
  icon: "chat" | "terminal" | "arena" | "board";
  onClick: () => void;
};

export type WelcomeOnboarding = {
  probing?: boolean;
  detectedLabels: string[];
  onEnableDetected?: () => void;
  onRetryProbe?: () => void;
  onOpenSettings: () => void;
  busy?: boolean;
};

export function WelcomeEmptyState({
  deviceName,
  actions,
  onboarding,
}: {
  deviceName?: string;
  actions: WelcomeAction[];
  onboarding?: WelcomeOnboarding;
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
      {onboarding && (
        <div className="welcome-onboarding" role="region" aria-label="引擎就绪引导">
          <div className="welcome-onboarding-head">
            <span className="welcome-action-icon" aria-hidden="true">
              <IconSparkles size={15} />
            </span>
            <div className="welcome-onboarding-copy">
              <strong className="welcome-onboarding-title">
                {onboarding.detectedLabels.length > 0
                  ? "一步就绪 · 检测到本机可用引擎"
                  : onboarding.probing
                    ? "一步就绪 · 正在探测本机引擎"
                    : "一步就绪 · 启用首个引擎"}
              </strong>
              <p className="welcome-onboarding-desc">
                {onboarding.detectedLabels.length > 0
                  ? `已在本机检测到 ${onboarding.detectedLabels.join("、")}，一键启用即可开始对话。`
                  : onboarding.probing
                    ? "正在只读检查本机已安装的引擎与环境，请稍候…"
                    : "当前设备尚未启用引擎，前往设备设置可查看安装与登录指引并开启引擎。"}
              </p>
            </div>
          </div>
          <div className="welcome-onboarding-actions">
            {onboarding.detectedLabels.length > 0 && onboarding.onEnableDetected ? (
              <>
                <Button
                  className="primary"
                  disabled={onboarding.busy}
                  onClick={onboarding.onEnableDetected}
                >
                  <IconCheck size={14} />
                  <span>一键启用检测到的引擎</span>
                </Button>
                <Button
                  className="subtle-outline"
                  disabled={onboarding.busy}
                  onClick={onboarding.onOpenSettings}
                >
                  <IconSettings size={14} />
                  <span>前往设备设置</span>
                </Button>
              </>
            ) : (
              <>
                <Button
                  className="primary"
                  disabled={onboarding.busy}
                  onClick={onboarding.onOpenSettings}
                >
                  <IconSettings size={14} />
                  <span>前往设备设置查看安装指引</span>
                </Button>
                {onboarding.onRetryProbe && !onboarding.probing && (
                  <Button
                    className="subtle-outline"
                    disabled={onboarding.busy}
                    onClick={onboarding.onRetryProbe}
                  >
                    <span>重新探测</span>
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {actions.length > 0 && (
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
      )}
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

function pathBasename(path: string): string {
  const normalized = path.trim().replace(/[\\/]+$/, "");
  if (!normalized) return "";
  const parts = normalized.split(/[\\/]/);
  return parts.at(-1) || normalized;
}

export type ComposerDirectoryOption = {
  cwd: string;
  label?: string;
};

type ComposerProps = {
  nodes: { id: string; name: string }[];
  snapshot: NodeSettingsSnapshot;
  capabilities?: readonly CachedAgentCapability[];
  threadId?: string;
  adapter?: AdapterKind;
  modelEvent?: ThreadEvent;
  busy: boolean;
  threadRunning?: boolean;
  disabled?: boolean;
  submitDisabled?: boolean;
  permissionMode?: PermissionMode;
  onPermissionModeChange?: (mode: PermissionMode, editVersion: number) => void;
  workspacePath?: string;
  workspaceDirectories?: readonly ComposerDirectoryOption[];
  onWorkspacePathChange?: (cwd: string) => void;
  onOpenSettings?: () => void;
  text: string;
  onTextChange: (text: string) => void;
  onNodeChange: (id: string) => void;
  onSend: (message: Message) => Promise<boolean>;
  onCancel?: () => void;
  onOpenTerminal?: () => void;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  approvalBar?: ReactNode;
  queueItems?: QueuedMessage[];
  onEnqueue?: (text: string, frozenConfig: QueuedMessageConfig, rawText?: string) => Promise<boolean>;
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
  capabilities,
  threadId = "",
  adapter,
  modelEvent,
  busy,
  threadRunning,
  disabled,
  submitDisabled,
  permissionMode: initialPermissionMode = "ask",
  onPermissionModeChange,
  workspacePath,
  workspaceDirectories,
  onWorkspacePathChange,
  onOpenSettings,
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

  const [choice, setChoice] = useState(adapter && adapterKey(adapter));
  const [editingQueue, setEditingQueue] = useState<EditingQueueState | null>(null);
  const [submittingQueue, setSubmittingQueue] = useState(false);
  const [dirPickerOpen, setDirPickerOpen] = useState(false);

  const enabled = snapshot.agent_configs.filter(slot => slot.enabled === true);
  const slot = enabled.find(s => adapterKey(s.adapter) === choice) ?? enabled[0];
  const key = slot && adapterKey(slot.adapter);
  if (choice !== key) {
    setChoice(key);
  }

  const activeSlotKey = editingQueue ? (editingQueue.draftSlot ?? key) : key;
  const activeSlot = enabled.find(s => adapterKey(s.adapter) === activeSlotKey) ?? slot;
  const hasUnlistedEditSlot = Boolean(
    editingQueue?.draftSlot && !enabled.some(s => adapterKey(s.adapter) === editingQueue.draftSlot),
  );

  const capabilityModels = activeSlotKey
    ? (capabilities?.find(c => c.adapter_slot === activeSlotKey)?.models ?? [])
    : [];
  const models =
    activeSlot?.adapter.slot === "builtin_pi"
      ? [
          ...snapshot.builtin_pi_providers.flatMap(p => p.models.map(model => p.name + "/" + model)),
          ...capabilityModels,
        ]
      : capabilityModels;
  const payload = adapter && adapterKey(adapter) === key && modelEvent?.payload;
  const selected = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : undefined;
  const initialModel = typeof selected?.model === "string" ? selected.model : slot?.default_model ?? "";
  const initialEffort = selected ? String(selected.effort ?? "") : slot?.default_effort ?? "";

  const sourceKey = [key ?? "", initialModel, initialEffort].join("\0");
  const [syncedSource, setSyncedSource] = useState(sourceKey);
  const [modelValue, setModelValue] = useState(initialModel);
  const [effortValue, setEffortValue] = useState(initialEffort);
  const [syncedThreadId, setSyncedThreadId] = useState(threadId);
  const [syncedPermMode, setSyncedPermMode] = useState<PermissionMode>(initialPermissionMode);
  const [permMode, setPermMode] = useState<PermissionMode>(initialPermissionMode);
  const [permEditVersion, setPermEditVersion] = useState(0);
  const [committedPermEditVersion, setCommittedPermEditVersion] = useState(0);
  const permEditVersionRef = useRef(0);

  if (syncedSource !== sourceKey) {
    setSyncedSource(sourceKey);
    setModelValue(initialModel);
    setEffortValue(initialEffort);
  }

  if (syncedThreadId !== threadId) {
    setSyncedThreadId(threadId);
    setSyncedPermMode(initialPermissionMode);
    setPermMode(initialPermissionMode);
    setPermEditVersion(0);
    setCommittedPermEditVersion(0);
    permEditVersionRef.current = 0;
  } else if (syncedPermMode !== initialPermissionMode) {
    setSyncedPermMode(initialPermissionMode);
    if (permEditVersion === committedPermEditVersion) {
      setPermMode(initialPermissionMode);
    }
  }

  const trimmedModelValue = modelValue.trim();
  const trimmedInitialModel = initialModel.trim();
  const trimmedEffortValue = effortValue.trim();
  const trimmedInitialEffort = initialEffort.trim();
  const modelChanged = trimmedModelValue !== trimmedInitialModel;
  const effortChanged = trimmedEffortValue !== trimmedInitialEffort;
  const modelOrEffortChanged = modelChanged || effortChanged;
  const fallbackDefaultModel = (slot?.default_model || models[0] || "").trim();
  const effortNeedsModel = Boolean(
    !editingQueue && !trimmedModelValue && modelOrEffortChanged && !fallbackDefaultModel,
  );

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
  const submitBlocked = Boolean(inputDisabled || submitDisabled);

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
    const effectiveModel = trimmedModel || (modelOrEffortChanged ? fallbackDefaultModel : "");
    return {
      ...(key ? { agent_slot: key } : {}),
      ...(profileId ? { profile_id: profileId } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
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
          if (e.key === "Escape") {
            if (editingQueue) {
              e.preventDefault();
              cancelQueueEdit();
            } else if (dirPickerOpen) {
              e.preventDefault();
              setDirPickerOpen(false);
            }
          }
        }}
        onSubmit={async e => {
          e.preventDefault();
          const trimmed = activeText.trim();
          if (inputDisabled || (!editingQueue && submitDisabled) || !trimmed) return;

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

          if (effortNeedsModel) {
            return;
          }

          if (isRunning && onEnqueue) {
            setSubmittingQueue(true);
            try {
              await onEnqueue(trimmed, buildFrozenConfig(), text);
            } finally {
              setSubmittingQueue(false);
            }
            return;
          }

          const rawText = text;
          const model = modelValue.trim();
          const effort = effortValue.trim();
          const changed = modelOrEffortChanged;
          const effectiveModel = model || (changed ? fallbackDefaultModel : "");
          const trimmedWorkspace = workspacePath?.trim();
          const submitPermEditVersion = permEditVersionRef.current;
          const sent = await onSend({
            text: trimmed,
            rawText,
            adapter: slot.adapter,
            model: changed ? effectiveModel : "",
            effort: effort || null,
            modelChanged,
            effortChanged,
            permission_mode: permMode,
            ...(trimmedWorkspace ? { workspace_path: trimmedWorkspace } : {}),
          });
          if (sent && permEditVersionRef.current === submitPermEditVersion) {
            setCommittedPermEditVersion(v => Math.max(v, submitPermEditVersion));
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
        {dirPickerOpen && !editingQueue && onWorkspacePathChange && (
          <div className="composer-dir-panel" role="region" aria-label="绑定工作目录">
            <div className="composer-dir-input-row">
              <IconFolderGit size={14} />
              <Input
                aria-label="工作目录路径"
                placeholder="输入本地 Git 仓库或目录路径（留空使用默认目录）"
                value={workspacePath ?? ""}
                disabled={controlsDisabled}
                onChange={e => onWorkspacePathChange(e.target.value)}
                onKeyDown={e => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    e.stopPropagation();
                    setDirPickerOpen(false);
                  }
                }}
              />
              {workspacePath?.trim() && (
                <Button
                  className="subtle-outline composer-dir-action"
                  disabled={controlsDisabled}
                  onClick={() => onWorkspacePathChange("")}
                >
                  清除
                </Button>
              )}
              <Button
                className="subtle-outline composer-dir-action"
                onClick={() => setDirPickerOpen(false)}
              >
                完成
              </Button>
            </div>
            {workspaceDirectories && workspaceDirectories.length > 0 && (
              <div className="composer-dir-list" role="list" aria-label="已知项目与最近目录">
                {workspaceDirectories.map(dir => (
                  <Button
                    key={dir.cwd}
                    className="composer-dir-option"
                    aria-pressed={workspacePath?.trim() === dir.cwd}
                    disabled={controlsDisabled}
                    onClick={() => {
                      onWorkspacePathChange(dir.cwd);
                      setDirPickerOpen(false);
                    }}
                  >
                    <IconFolderGit size={13} />
                    {dir.label && <Badge>{dir.label}</Badge>}
                    <span className="composer-dir-path truncate">{dir.cwd}</span>
                  </Button>
                ))}
              </div>
            )}
          </div>
        )}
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
                }
              }}
            >
              {hasUnlistedEditSlot && editingQueue?.draftSlot && (
                <option value={editingQueue.draftSlot}>
                  {adapterSlotDisplayName(editingQueue.draftSlot, true)}
                </option>
              )}
              {enabled.map(s => (
                <option key={adapterKey(s.adapter)} value={adapterKey(s.adapter)}>
                  {adapterDisplayName(s.adapter, { compact: true, fallbackLabel: s.label })}
                </option>
              ))}
            </select>
            {(activeSlot || editingQueue) && (
              <div className="row flex-wrap">
                <Input
                  aria-label="模型"
                  name="model"
                  list="models"
                  value={activeModel}
                  onChange={e => {
                    const nextModel = e.target.value;
                    if (editingQueue) {
                      setEditingQueue(current => (current ? { ...current, draftModel: nextModel } : current));
                    } else {
                      setModelValue(nextModel);
                    }
                  }}
                  placeholder="默认模型"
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
                      const nextVersion = permEditVersionRef.current + 1;
                      permEditVersionRef.current = nextVersion;
                      setPermEditVersion(nextVersion);
                      setPermMode(nextMode);
                      onPermissionModeChange?.(nextMode, nextVersion);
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
            {!editingQueue && onWorkspacePathChange && (
              <Button
                className={"composer-surface-pill composer-dir-pill" + (workspacePath?.trim() ? " is-bound" : "")}
                aria-label={workspacePath?.trim() ? `工作目录：${workspacePath.trim()}` : "选择工作目录"}
                aria-expanded={dirPickerOpen}
                title={workspacePath?.trim() || "选择或填写本地工作目录（支持 Git 快照与一键回滚）"}
                disabled={controlsDisabled}
                onClick={() => setDirPickerOpen(open => !open)}
              >
                <IconFolderGit size={13} />
                <span className="truncate">{workspacePath?.trim() ? pathBasename(workspacePath) : "工作目录"}</span>
              </Button>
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
            {!slot && (
              onOpenSettings ? (
                <Button
                  className="subtle-outline composer-enable-cta"
                  disabled={busy}
                  onClick={onOpenSettings}
                >
                  <IconSettings size={13} />
                  <span>前往启用引擎</span>
                </Button>
              ) : (
                <span role="status">请在设备设置启用引擎</span>
              )
            )}
            {effortNeedsModel && (
              <span role="alert" className="composer-effort-hint">
                当前引擎未配置默认模型，调整或清空模型/推理档位需填写模型名称
              </span>
            )}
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
                    disabled={submitBlocked || !slot || !text.trim()}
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
                    disabled={submitBlocked || !slot || !text.trim()}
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
