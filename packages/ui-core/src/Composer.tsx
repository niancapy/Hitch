import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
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
  IconBoard,
  IconChat,
  IconCheck,
  IconChevronDown,
  IconClose,
  IconFolder,
  IconFolderGit,
  IconListQueue,
  IconPencil,
  IconPlus,
  IconSend,
  IconServer,
  IconSettings,
  IconShield,
  IconShieldAlert,
  IconShieldCheck,
  IconSparkles,
  IconStop,
  IconTerminal,
} from "./icons";
import { adapterDisplayName, adapterKey, adapterSlotDisplayName } from "./adapter";
import { MessageQueueTray } from "./components/MessageQueueTray";
import {
  extractEngineModels,
  ModelPickerPopover,
  resolveEffectiveReasoningEffort,
} from "./components/ModelPickerPopover";
import { Badge, Button, Input, Textarea } from "./primitives";

export { adapterDisplayName, adapterKey, adapterSlotDisplayName } from "./adapter";
export { resolveEffectiveReasoningEffort } from "./components/ModelPickerPopover";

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
  icon: "chat" | "terminal" | "board";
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
    board: IconBoard,
  };
  return (
    <section className="welcome" aria-label="开始工作">
      <div className="welcome-mark">
        <HitchLogo size={28} />
      </div>
      <h1>Hitch</h1>
      <p className="welcome-subtitle">跨设备 AI 工程工作台 · 在本地与远端节点间自由切换对话与终端。</p>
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

const PERMISSION_MODES: { value: PermissionMode; label: string; desc: string }[] = [
  { value: "ask", label: "请求批准", desc: "写文件、编辑代码与执行命令均需你批准" },
  { value: "auto", label: "帮我批准", desc: "工作区内安全读写与常用命令自动放行，越界或高危仍需确认" },
  { value: "full_access", label: "完全访问", desc: "ACP YOLO 模式：跳过审批与沙箱限制，完全自动执行" },
];

function toPermissionMode(value?: string | null): PermissionMode {
  if (value === "ask" || value === "auto" || value === "full_access") return value;
  return "ask";
}

function normOpt(value?: string | null): string {
  return (value ?? "").trim();
}

function buildEditFrozenConfig(edit: EditingQueueState, resolvedEffort: string): QueuedMessageConfig {
  const trimmedModel = edit.draftModel.trim();
  const trimmedEffort = resolvedEffort.trim();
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

function resolveEffortCapabilitiesForTarget(
  targetSlotKey: string,
  targetModelId: string,
  snapshot: NodeSettingsSnapshot,
  capabilities?: readonly CachedAgentCapability[],
): { explicitEfforts: string[] | undefined; defaultEffort: string } {
  const slotCfg = snapshot.agent_configs.find(s => adapterKey(s.adapter) === targetSlotKey);
  const cap = capabilities?.find(c => c.adapter_slot === targetSlotKey);
  const { models: richModels, explicitSlotEfforts } = extractEngineModels(targetSlotKey, snapshot, cap);
  const trimmedModel = targetModelId.trim() || (cap?.default_model ?? "").trim();
  const modelMeta = trimmedModel ? richModels.find(m => m.id === trimmedModel) : undefined;
  const explicitEfforts =
    modelMeta?.reasoningEfforts !== undefined ? modelMeta.reasoningEfforts : explicitSlotEfforts;
  const rawDefault = (modelMeta?.defaultEffort ?? slotCfg?.default_effort ?? cap?.default_effort ?? "").trim();
  const defaultEffort =
    explicitEfforts !== undefined
      ? (rawDefault && explicitEfforts.includes(rawDefault) ? rawDefault : "")
      : rawDefault;
  return { explicitEfforts, defaultEffort };
}

function reconcileEffortForTarget(
  targetSlotKey: string,
  targetModelId: string,
  currentEffort: string,
  snapshot: NodeSettingsSnapshot,
  capabilities?: readonly CachedAgentCapability[],
): string {
  const { explicitEfforts, defaultEffort } = resolveEffortCapabilitiesForTarget(
    targetSlotKey,
    targetModelId,
    snapshot,
    capabilities,
  );
  return resolveEffectiveReasoningEffort(currentEffort, explicitEfforts, defaultEffort);
}

function pathBasename(path: string): string {
  const normalized = path.trim().replace(/[\\/]+$/, "");
  if (!normalized) return "";
  const parts = normalized.split(/[\\/]/);
  return parts.at(-1) || normalized;
}

function FloatingComposerMenu({
  open,
  anchorRef,
  ariaLabel,
  onClose,
  children,
}: {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  ariaLabel: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 16, top: 16 });

  useLayoutEffect(() => {
    if (!open || !anchorRef.current) return;
    const update = () => {
      if (!anchorRef.current) return;
      const aRect = anchorRef.current.getBoundingClientRect();
      const mRect = menuRef.current?.getBoundingClientRect();
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const pad = 10;
      const w = mRect?.width || 224;
      const h = mRect?.height || 140;
      let left = aRect.left;
      if (left + w > vw - pad) left = Math.max(pad, aRect.right - w);
      let top = aRect.top - h - 6;
      if (top < pad && vh - aRect.bottom - pad > aRect.top - pad) {
        top = aRect.bottom + 6;
      }
      top = Math.max(pad, Math.min(top, vh - h - pad));
      setPos({ left, top });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, anchorRef]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, onClose, anchorRef]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={ariaLabel}
      className="composer-popover-menu"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
    >
      {children}
    </div>,
    document.body,
  );
}

export type ComposerDirectoryOption = {
  cwd: string;
  label?: string;
};

type ComposerProps = {
  nodes: { id: string; name: string }[];
  snapshot: NodeSettingsSnapshot;
  capabilities?: readonly CachedAgentCapability[];
  refreshingCapabilities?: boolean;
  onRefreshCapabilities?: () => void | Promise<void>;
  threadId?: string;
  adapter?: AdapterKind;
  preferredAdapter?: string;
  modelEvent?: ThreadEvent;
  busy: boolean;
  threadRunning?: boolean;
  disabled?: boolean;
  submitDisabled?: boolean;
  visible?: boolean;
  permissionMode?: PermissionMode;
  persistedPermissionMode?: PermissionMode;
  onPermissionModeChange?: (mode: PermissionMode, editVersion: number) => void;
  workspaceLocked?: boolean;
  workspaceLabel?: string;
  workspacePath?: string;
  workspaceDirectories?: readonly ComposerDirectoryOption[];
  onWorkspacePathChange?: (cwd: string) => void;
  onOpenSettings?: () => void;
  onOpenNewDraftWithAdapter?: (adapterSlot: string) => void;
  onOpenHandoff?: () => void;
  text: string;
  onTextChange: (text: string) => void;
  onNodeChange: (id: string) => void;
  onSend: (message: Message) => Promise<boolean>;
  onCancel?: () => void;
  onOpenTerminal?: () => void;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  approvalBar?: ReactNode;
  queueItems?: QueuedMessage[];
  queuedMessageCount?: number;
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
  refreshingCapabilities,
  onRefreshCapabilities,
  threadId = "",
  adapter,
  preferredAdapter,
  modelEvent,
  busy,
  threadRunning,
  disabled,
  submitDisabled,
  visible = true,
  permissionMode: rawInitialPermissionMode = "ask",
  persistedPermissionMode,
  onPermissionModeChange,
  workspaceLocked = false,
  workspaceLabel,
  workspacePath,
  workspaceDirectories,
  onWorkspacePathChange,
  onOpenSettings,
  onOpenNewDraftWithAdapter,
  onOpenHandoff,
  text,
  onTextChange,
  onNodeChange,
  onSend,
  onCancel,
  onOpenTerminal,
  textareaRef,
  approvalBar,
  queueItems,
  queuedMessageCount,
  onEnqueue,
  onSaveQueueEdit,
  onRemoveQueueItem,
}: ComposerProps) {
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const resolvedTextareaRef = textareaRef ?? internalTextareaRef;
  const initialPermissionMode = toPermissionMode(rawInitialPermissionMode);
  const normalizedPersistedPermissionMode = persistedPermissionMode
    ? toPermissionMode(persistedPermissionMode)
    : undefined;
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const permBtnRef = useRef<HTMLButtonElement>(null);
  const nodeBtnRef = useRef<HTMLButtonElement>(null);

  const enabled = snapshot.agent_configs.filter(slot => slot.enabled === true);
  const [choice, setChoice] = useState<string | undefined>(() => {
    const adapterSlot = adapter ? adapterKey(adapter) : preferredAdapter;
    if (adapterSlot && enabled.some(s => adapterKey(s.adapter) === adapterSlot)) {
      return adapterSlot;
    }
    return enabled[0] ? adapterKey(enabled[0].adapter) : undefined;
  });
  const [editingQueue, setEditingQueue] = useState<EditingQueueState | null>(null);
  const [submittingQueue, setSubmittingQueue] = useState(false);
  const [dirPickerOpen, setDirPickerOpen] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [permMenuOpen, setPermMenuOpen] = useState(false);
  const [nodeMenuOpen, setNodeMenuOpen] = useState(false);

  useEffect(() => {
    if (!visible) {
      setPlusMenuOpen(false);
      setPermMenuOpen(false);
      setNodeMenuOpen(false);
      setDirPickerOpen(false);
    }
  }, [visible]);

  const slot = enabled.find(s => adapterKey(s.adapter) === choice) ?? enabled[0];
  const key = slot && adapterKey(slot.adapter);

  const activeSlotKey = editingQueue ? (editingQueue.draftSlot ?? key) : key;
  const activeSlot = enabled.find(s => adapterKey(s.adapter) === activeSlotKey) ?? slot;
  const hasUnlistedEditSlot = Boolean(
    editingQueue?.draftSlot && !enabled.some(s => adapterKey(s.adapter) === editingQueue.draftSlot),
  );

  const activeCapability = activeSlotKey
    ? capabilities?.find(c => c.adapter_slot === activeSlotKey)
    : undefined;
  const models = useMemo(() => {
    if (!activeSlotKey) return [];
    return extractEngineModels(activeSlotKey, snapshot, activeCapability).models.map(m => m.id);
  }, [activeSlotKey, snapshot, activeCapability]);

  const rawModelPayload = modelEvent?.payload;
  const rawSelected =
    rawModelPayload && typeof rawModelPayload === "object" && !Array.isArray(rawModelPayload)
      ? rawModelPayload
      : undefined;

  function resolveInitialForSlot(targetSlotKey?: string): { model: string; effort: string } {
    if (!targetSlotKey) return { model: "", effort: "" };
    const slotCfg = enabled.find(s => adapterKey(s.adapter) === targetSlotKey);
    const matchesThreadAdapter = Boolean(adapter && adapterKey(adapter) === targetSlotKey);
    const eventSelected = matchesThreadAdapter ? rawSelected : undefined;
    const model =
      typeof eventSelected?.model === "string" ? eventSelected.model : (slotCfg?.default_model ?? "");
    const rawEffort = eventSelected ? String(eventSelected.effort ?? "") : (slotCfg?.default_effort ?? "");
    const effort = reconcileEffortForTarget(targetSlotKey, model, rawEffort, snapshot, capabilities);
    return { model, effort };
  }

  const payload = adapter && adapterKey(adapter) === key && modelEvent?.payload;
  const selected = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : undefined;
  const initialModel = typeof selected?.model === "string" ? selected.model : slot?.default_model ?? "";

  const threadContextKey = [
    snapshot.node_id,
    threadId,
    adapter ? adapterKey(adapter) : (preferredAdapter ?? ""),
  ].join("\0");

  const modelEventSyncId = modelEvent
    ? [
        modelEvent.thread_id,
        String(modelEvent.seq),
        typeof rawSelected?.model === "string" ? rawSelected.model : "",
        rawSelected ? String(rawSelected.effort ?? "") : "",
      ].join("\0")
    : "";

  const activeSlotDefaultSig = slot
    ? `${adapterKey(slot.adapter)}=${slot.default_model ?? ""}:${slot.default_effort ?? ""}`
    : "";

  const [syncedThreadContext, setSyncedThreadContext] = useState(threadContextKey);
  const [syncedModelEventId, setSyncedModelEventId] = useState(modelEventSyncId);
  const [syncedSlotDefaultSig, setSyncedSlotDefaultSig] = useState(activeSlotDefaultSig);
  const [selectionEditVersion, setSelectionEditVersion] = useState(0);
  const [committedSelectionEditVersion, setCommittedSelectionEditVersion] = useState(0);
  const selectionEditVersionRef = useRef(0);
  const [modelValue, setModelValue] = useState(() => resolveInitialForSlot(key).model);
  const [effortValue, setEffortValue] = useState(() => resolveInitialForSlot(key).effort);
  const [syncedThreadId, setSyncedThreadId] = useState(threadId);
  const [syncedPermMode, setSyncedPermMode] = useState<PermissionMode>(initialPermissionMode);
  const [permMode, setPermMode] = useState<PermissionMode>(initialPermissionMode);
  const [permEditVersion, setPermEditVersion] = useState(0);
  const [committedPermEditVersion, setCommittedPermEditVersion] = useState(0);
  const permEditVersionRef = useRef(0);

  const hasExplicitSelection = selectionEditVersion > committedSelectionEditVersion;
  const hasAnyExplicitSelection = selectionEditVersion > 0;

  if (syncedThreadContext !== threadContextKey) {
    setSyncedThreadContext(threadContextKey);
    setSyncedModelEventId(modelEventSyncId);
    const requestedSlot = adapter ? adapterKey(adapter) : preferredAdapter;
    const nextSlotKey =
      requestedSlot && enabled.some(s => adapterKey(s.adapter) === requestedSlot)
        ? requestedSlot
        : (enabled[0] ? adapterKey(enabled[0].adapter) : undefined);
    const nextSlotCfg = nextSlotKey
      ? enabled.find(s => adapterKey(s.adapter) === nextSlotKey)
      : undefined;
    setSyncedSlotDefaultSig(
      nextSlotCfg
        ? `${adapterKey(nextSlotCfg.adapter)}=${nextSlotCfg.default_model ?? ""}:${nextSlotCfg.default_effort ?? ""}`
        : "",
    );
    setSelectionEditVersion(0);
    setCommittedSelectionEditVersion(0);
    selectionEditVersionRef.current = 0;
    if (choice !== nextSlotKey) {
      setChoice(nextSlotKey);
    }
    const nextInitial = resolveInitialForSlot(nextSlotKey);
    setModelValue(nextInitial.model);
    setEffortValue(nextInitial.effort);
  } else if (choice !== key) {
    setChoice(key);
    setSyncedSlotDefaultSig(activeSlotDefaultSig);
    setSelectionEditVersion(0);
    setCommittedSelectionEditVersion(0);
    selectionEditVersionRef.current = 0;
    const nextInitial = resolveInitialForSlot(key);
    setModelValue(nextInitial.model);
    setEffortValue(nextInitial.effort);
  } else {
    if (syncedModelEventId !== modelEventSyncId) {
      setSyncedModelEventId(modelEventSyncId);
      if (!hasExplicitSelection) {
        const nextInitial = resolveInitialForSlot(key);
        setModelValue(nextInitial.model);
        setEffortValue(nextInitial.effort);
      }
    }
    if (syncedSlotDefaultSig !== activeSlotDefaultSig) {
      setSyncedSlotDefaultSig(activeSlotDefaultSig);
      if (!hasAnyExplicitSelection && !selected) {
        const nextInitial = resolveInitialForSlot(key);
        setModelValue(nextInitial.model);
        setEffortValue(nextInitial.effort);
      }
    }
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

  const composerEffortCap = key
    ? resolveEffortCapabilitiesForTarget(key, modelValue, snapshot, capabilities)
    : { explicitEfforts: undefined, defaultEffort: "" };
  const effectiveEffortValue = resolveEffectiveReasoningEffort(
    effortValue,
    composerEffortCap.explicitEfforts,
    composerEffortCap.defaultEffort,
  );
  const initialEffortCap = key
    ? resolveEffortCapabilitiesForTarget(key, initialModel, snapshot, capabilities)
    : { explicitEfforts: undefined, defaultEffort: "" };
  const trimmedInitialEffort = selected
    ? String(selected.effort ?? "").trim()
    : resolveEffectiveReasoningEffort(
        slot?.default_effort ?? "",
        initialEffortCap.explicitEfforts,
        initialEffortCap.defaultEffort,
      );

  const trimmedModelValue = modelValue.trim();
  const trimmedInitialModel = initialModel.trim();
  const trimmedEffortValue = effectiveEffortValue;
  const modelChanged = trimmedModelValue !== trimmedInitialModel;
  const effortChanged = trimmedEffortValue !== trimmedInitialEffort;
  const modelOrEffortChanged = modelChanged || effortChanged;
  const fallbackDefaultModel = (slot?.default_model || activeCapability?.default_model || models[0] || "").trim();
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
  const hasAdapterMismatch = Boolean(
    !editingQueue && slot && adapter && key && adapterKey(adapter) !== key,
  );
  const canRevertToThreadAdapter = Boolean(
    adapter && enabled.some(s => adapterKey(s.adapter) === adapterKey(adapter)),
  );
  const submitBlocked = Boolean(inputDisabled || submitDisabled || hasAdapterMismatch);

  function cancelQueueEdit() {
    if (!editingQueue) return;
    setEditingQueue(null);
  }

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

  function markExplicitSelection() {
    const nextVersion = selectionEditVersionRef.current + 1;
    selectionEditVersionRef.current = nextVersion;
    setSelectionEditVersion(nextVersion);
  }

  function buildFrozenConfig(profileId?: string): QueuedMessageConfig {
    const trimmedModel = modelValue.trim();
    const trimmedEffort = effectiveEffortValue;
    const effectiveModel = trimmedModel || (modelOrEffortChanged ? fallbackDefaultModel : "");
    return {
      ...(key ? { agent_slot: key } : {}),
      ...(profileId ? { profile_id: profileId } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(trimmedEffort ? { effort: trimmedEffort } : {}),
      permission_mode: permMode,
    };
  }

  const editSlotKey = editingQueue ? (editingQueue.draftSlot ?? key ?? "") : "";
  const editEffortCap =
    editingQueue && editSlotKey
      ? resolveEffortCapabilitiesForTarget(editSlotKey, editingQueue.draftModel, snapshot, capabilities)
      : { explicitEfforts: undefined, defaultEffort: "" };
  const effectiveEditEffort = editingQueue
    ? resolveEffectiveReasoningEffort(
        editingQueue.draftEffort,
        editEffortCap.explicitEfforts,
        editEffortCap.defaultEffort,
      )
    : "";

  const safeText = typeof text === "string" ? text : "";
  const trayCurrentConfig: QueuedMessageConfig = buildFrozenConfig();
  const activeText = editingQueue ? (typeof editingQueue.draftText === "string" ? editingQueue.draftText : "") : safeText;
  const activeModel = editingQueue ? editingQueue.draftModel : modelValue;
  const activeEffort = editingQueue ? effectiveEditEffort : effectiveEffortValue;
  const activePermMode = editingQueue ? editingQueue.draftPermissionMode : permMode;
  const activePermInfo = PERMISSION_MODES.find(m => m.value === activePermMode) ?? PERMISSION_MODES[0]!;
  const hasPendingPermissionSwitch = Boolean(
    !editingQueue &&
      threadRunning &&
      normalizedPersistedPermissionMode &&
      permMode !== normalizedPersistedPermissionMode,
  );

  const editingPosition = editingQueue
    ? Math.max(
        1,
        queuedItems.findIndex(item => item.queue_id === editingQueue.queueId) + 1 || editingQueue.fallbackPosition,
      )
    : 0;

  const controlsDisabled = inputDisabled || (!editingQueue && isRunning && !onEnqueue);
  const currentNodeName =
    nodes.find(n => n.id === snapshot.node_id)?.name ?? snapshot.display_name ?? snapshot.node_id;
  const nodeSwitchDisabled = workspaceLocked || controlsDisabled || Boolean(editingQueue) || isRunning || nodes.length === 0;
  const allowDirPicker = Boolean(!workspaceLocked && onWorkspacePathChange);
  const hasPlusActions = Boolean(!editingQueue && (allowDirPicker || onOpenTerminal));

  function handleSelectPermMode(nextMode: PermissionMode) {
    if (editingQueue) {
      setEditingQueue(current => (current ? { ...current, draftPermissionMode: nextMode } : current));
    } else {
      const nextVersion = permEditVersionRef.current + 1;
      permEditVersionRef.current = nextVersion;
      setPermEditVersion(nextVersion);
      setPermMode(nextMode);
      onPermissionModeChange?.(nextMode, nextVersion);
    }
    setPermMenuOpen(false);
  }

  function handleSelectEngine(nextSlot: string) {
    if (editingQueue) {
      setEditingQueue(current => {
        if (!current) return current;
        const nextSlotVal = nextSlot || undefined;
        if (nextSlotVal === (current.draftSlot ?? key)) return current;
        const nextSlotCfg = nextSlotVal
          ? enabled.find(s => adapterKey(s.adapter) === nextSlotVal)
          : undefined;
        const nextModel = nextSlotCfg?.default_model ?? "";
        const nextEffort = nextSlotVal
          ? reconcileEffortForTarget(
              nextSlotVal,
              nextModel,
              nextSlotCfg?.default_effort ?? "",
              snapshot,
              capabilities,
            )
          : "";
        return {
          ...current,
          draftSlot: nextSlotVal,
          draftModel: nextModel,
          draftEffort: nextEffort,
        };
      });
      return;
    }
    if (nextSlot === key) return;
    markExplicitSelection();
    const nextInitial = resolveInitialForSlot(nextSlot);
    setChoice(nextSlot);
    setModelValue(nextInitial.model);
    setEffortValue(nextInitial.effort);
  }

  function handleSelectModel(nextSlot: string, nextModel: string) {
    if (editingQueue) {
      setEditingQueue(current => {
        if (!current) return current;
        const prevSlot = current.draftSlot ?? key ?? "";
        const effectiveSlot = nextSlot || prevSlot;
        const slotChanged = Boolean(nextSlot && nextSlot !== prevSlot);
        const nextSlotCfg = effectiveSlot
          ? enabled.find(s => adapterKey(s.adapter) === effectiveSlot)
          : undefined;
        const seedEffort = slotChanged ? (nextSlotCfg?.default_effort ?? "") : current.draftEffort;
        const nextEffort = effectiveSlot
          ? reconcileEffortForTarget(effectiveSlot, nextModel, seedEffort, snapshot, capabilities)
          : "";
        return {
          ...current,
          draftSlot: effectiveSlot || undefined,
          draftModel: nextModel,
          draftEffort: nextEffort,
        };
      });
      return;
    }
    markExplicitSelection();
    const effectiveSlot = nextSlot || key || "";
    const slotChanged = Boolean(nextSlot && nextSlot !== key);
    const nextSlotCfg = effectiveSlot
      ? enabled.find(s => adapterKey(s.adapter) === effectiveSlot)
      : undefined;
    const seedEffort = slotChanged ? (nextSlotCfg?.default_effort ?? "") : effectiveEffortValue;
    const nextEffort = effectiveSlot
      ? reconcileEffortForTarget(effectiveSlot, nextModel, seedEffort, snapshot, capabilities)
      : "";
    if (slotChanged) {
      setChoice(nextSlot);
    }
    setModelValue(nextModel);
    setEffortValue(nextEffort);
  }

  function handleEffortChange(nextEffort: string) {
    if (editingQueue) {
      setEditingQueue(current => (current ? { ...current, draftEffort: nextEffort } : current));
    } else {
      markExplicitSelection();
      setEffortValue(nextEffort);
    }
  }

  const PermIcon =
    activePermMode === "full_access"
      ? IconShieldAlert
      : activePermMode === "auto"
        ? IconShieldCheck
        : IconShield;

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
            const frozenConfig = buildEditFrozenConfig(editingQueue, effectiveEditEffort);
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

          if (hasAdapterMismatch) {
            return;
          }

          if (effortNeedsModel) {
            return;
          }

          if (isRunning && onEnqueue) {
            setSubmittingQueue(true);
            try {
              await onEnqueue(trimmed, buildFrozenConfig(), safeText);
            } finally {
              setSubmittingQueue(false);
            }
            return;
          }

          const rawText = safeText;
          const model = modelValue.trim();
          const effort = effectiveEffortValue;
          const changed = modelOrEffortChanged;
          const effectiveModel = model || (changed ? fallbackDefaultModel : "");
          const trimmedWorkspace = workspacePath?.trim();
          const submitPermEditVersion = permEditVersionRef.current;
          const submitSelectionEditVersion = selectionEditVersionRef.current;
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
          if (sent) {
            if (permEditVersionRef.current === submitPermEditVersion) {
              setCommittedPermEditVersion(v => Math.max(v, submitPermEditVersion));
            }
            if (selectionEditVersionRef.current === submitSelectionEditVersion) {
              setCommittedSelectionEditVersion(v => Math.max(v, submitSelectionEditVersion));
            }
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

        {dirPickerOpen && !editingQueue && allowDirPicker && onWorkspacePathChange && (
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

        {/* Single-row minimalist Orca toolbar */}
        <div className="composer-toolbar">
          <div className="composer-toolbar-left">
            {hasPlusActions && (
              <Button
                ref={plusBtnRef}
                className={`composer-icon-btn${plusMenuOpen ? " is-active" : ""}`}
                aria-label="更多操作"
                title="工作目录与终端模式"
                aria-haspopup="menu"
                aria-expanded={plusMenuOpen}
                disabled={controlsDisabled}
                onClick={() => {
                  setPermMenuOpen(false);
                  setNodeMenuOpen(false);
                  setPlusMenuOpen(open => !open);
                }}
              >
                <IconPlus size={16} />
              </Button>
            )}

            {(activeSlot || editingQueue) && (
              <Button
                ref={permBtnRef}
                className={`composer-perm-btn${permMenuOpen ? " is-active" : ""}${
                  activePermMode === "full_access"
                    ? " is-danger"
                    : activePermMode === "auto"
                      ? " is-auto"
                      : ""
                }`}
                aria-label={`权限模式：${activePermInfo.label}`}
                title={`权限模式：${activePermInfo.label} — ${activePermInfo.desc}`}
                aria-haspopup="menu"
                aria-expanded={permMenuOpen}
                data-permission-mode={activePermMode}
                disabled={controlsDisabled}
                onClick={() => {
                  setPlusMenuOpen(false);
                  setNodeMenuOpen(false);
                  setPermMenuOpen(open => !open);
                }}
              >
                <PermIcon size={14.5} />
                <span className="composer-perm-label">{activePermInfo.label}</span>
              </Button>
            )}

            {!slot &&
              (onOpenSettings ? (
                <Button
                  className="subtle-outline composer-enable-cta"
                  disabled={busy}
                  onClick={onOpenSettings}
                >
                  <IconSettings size={13} />
                  <span>前往启用引擎</span>
                </Button>
              ) : (
                <span role="status" className="meta">
                  请在设备设置启用引擎
                </span>
              ))}
          </div>

          <div className="composer-toolbar-right">
            {(activeSlot || editingQueue) && (
              <ModelPickerPopover
                snapshot={snapshot}
                capabilities={capabilities}
                activeSlotKey={activeSlotKey}
                unlistedSlotKey={hasUnlistedEditSlot ? editingQueue?.draftSlot : undefined}
                modelValue={activeModel}
                effortValue={activeEffort}
                disabled={controlsDisabled || (!activeSlot && !hasUnlistedEditSlot)}
                visible={visible}
                refreshing={refreshingCapabilities}
                onRefreshCapabilities={onRefreshCapabilities}
                onSelectEngine={handleSelectEngine}
                onSelectModel={handleSelectModel}
                onEffortChange={handleEffortChange}
              />
            )}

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
                      disabled={submitBlocked || !slot || !safeText.trim()}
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
                      disabled={submitBlocked || !slot || !safeText.trim()}
                    >
                      <IconSend size={16} />
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {(effortNeedsModel ||
          hasPendingPermissionSwitch ||
          hasAdapterMismatch) && (
          <div className="composer-status-hints">
            {effortNeedsModel && (
              <span role="alert" className="composer-effort-hint">
                当前引擎未配置默认模型，调整或清空模型/推理档位需填写模型名称
              </span>
            )}
            {hasPendingPermissionSwitch && (
              <span role="status" className="composer-perm-pending-hint">
                {queuedMessageCount === 0
                  ? `权限已切换为「${activePermInfo.label}」，将在下一轮生效`
                  : queuedMessageCount !== undefined && queuedMessageCount > 0
                    ? `权限已切换为「${activePermInfo.label}」，仅对之后新发送的消息生效；队列中已排队的 ${queuedMessageCount} 条消息保留各自冻结权限`
                    : `权限已切换为「${activePermInfo.label}」，仅对之后新发送的消息生效（已排队消息保留各自冻结权限）`}
              </span>
            )}
            {hasAdapterMismatch && adapter && key && (
              <div role="status" className="composer-adapter-mismatch-hint">
                <span>
                  {`当前对话绑定「${adapterSlotDisplayName(adapterKey(adapter))}」，无法直接向该会话发送「${adapterSlotDisplayName(key)}」消息`}
                </span>
                <div className="composer-adapter-mismatch-actions">
                  {onOpenNewDraftWithAdapter && (
                    <Button
                      className="subtle-outline"
                      disabled={inputDisabled}
                      onClick={() => onOpenNewDraftWithAdapter(key)}
                    >
                      {`用 ${adapterSlotDisplayName(key)} 新建对话标签页`}
                    </Button>
                  )}
                  {canRevertToThreadAdapter && (
                    <Button
                      className="subtle-outline"
                      disabled={inputDisabled}
                      onClick={() => handleSelectEngine(adapterKey(adapter))}
                    >
                      {`切回 ${adapterSlotDisplayName(adapterKey(adapter))}`}
                    </Button>
                  )}
                  {onOpenHandoff && (
                    <Button
                      className="subtle-outline"
                      disabled={inputDisabled}
                      onClick={onOpenHandoff}
                    >
                      发起接力
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </form>

      {/* Lightweight Context Bar below Composer card (Alma + Orca Reference) */}
      {!editingQueue && (
        <div className="composer-context-bar" aria-label="运行上下文">
          <div className="composer-context-left">
            {workspaceLocked ? (
              <div
                className="composer-context-readonly"
                title={workspacePath ? `${currentNodeName} · ${workspacePath}` : currentNodeName}
              >
                <IconServer size={13} />
                <span className="truncate">{currentNodeName}</span>
                {(workspaceLabel || workspacePath?.trim()) && (
                  <>
                    <span className="composer-context-sep" aria-hidden="true">·</span>
                    <IconFolder size={13} />
                    <span className="truncate">
                      {workspaceLabel || workspacePath?.trim()}
                    </span>
                  </>
                )}
              </div>
            ) : (
              <>
                <button
                  ref={nodeBtnRef}
                  type="button"
                  className="composer-context-btn"
                  aria-label={`目标设备：${currentNodeName}`}
                  title={`当前运行设备：${currentNodeName}`}
                  data-node-id={snapshot.node_id}
                  aria-haspopup="menu"
                  aria-expanded={nodeMenuOpen}
                  disabled={nodeSwitchDisabled}
                  onClick={() => {
                    setPlusMenuOpen(false);
                    setPermMenuOpen(false);
                    setNodeMenuOpen(open => !open);
                  }}
                >
                  <IconServer size={13.5} />
                  <span className="truncate">{currentNodeName}</span>
                  {nodes.length > 1 && !nodeSwitchDisabled && <IconChevronDown size={11.5} />}
                </button>

                {onWorkspacePathChange && (
                  <button
                    type="button"
                    className={`composer-context-btn${workspacePath?.trim() ? " is-bound" : ""}`}
                    aria-label={workspacePath?.trim() ? `工作目录：${workspacePath.trim()}` : "选择工作目录"}
                    aria-expanded={dirPickerOpen}
                    title={workspacePath?.trim() || "选择或填写本地工作目录（支持 Git 快照与一键回滚）"}
                    disabled={controlsDisabled}
                    onClick={() => setDirPickerOpen(open => !open)}
                  >
                    <IconFolder size={13.5} />
                    <span className="truncate">{workspacePath?.trim() ? pathBasename(workspacePath) : "选择目录"}</span>
                  </button>
                )}
              </>
            )}
          </div>

          {onOpenTerminal && (
            <div className="composer-context-right">
              <button
                type="button"
                className="composer-context-btn"
                aria-label="打开终端模式"
                title="打开交互终端"
                disabled={inputDisabled}
                onClick={onOpenTerminal}
              >
                <IconTerminal size={13.5} />
                <span>终端模式</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Custom Floating Popover Menus */}
      <FloatingComposerMenu
        open={visible && plusMenuOpen}
        anchorRef={plusBtnRef}
        ariaLabel="更多操作"
        onClose={() => setPlusMenuOpen(false)}
      >
        {allowDirPicker && onWorkspacePathChange && (
          <button
            type="button"
            role="menuitem"
            className="composer-popover-item"
            onClick={() => {
              setPlusMenuOpen(false);
              setDirPickerOpen(open => !open);
            }}
          >
            <IconFolderGit size={14.5} />
            <span className="composer-popover-item-copy">
              <span className="composer-popover-item-title">选择/绑定工作目录</span>
              <span className="composer-popover-item-desc">
                {workspacePath?.trim() ? pathBasename(workspacePath) : "绑定本地仓库目录"}
              </span>
            </span>
          </button>
        )}
        {onOpenTerminal && (
          <button
            type="button"
            role="menuitem"
            className="composer-popover-item"
            onClick={() => {
              setPlusMenuOpen(false);
              onOpenTerminal();
            }}
          >
            <IconTerminal size={14.5} />
            <span className="composer-popover-item-copy">
              <span className="composer-popover-item-title">切换到终端模式</span>
              <span className="composer-popover-item-desc">打开交互式 Shell 终端</span>
            </span>
          </button>
        )}
      </FloatingComposerMenu>

      <FloatingComposerMenu
        open={visible && permMenuOpen}
        anchorRef={permBtnRef}
        ariaLabel="权限模式"
        onClose={() => setPermMenuOpen(false)}
      >
        {PERMISSION_MODES.map(mode => {
          const selectedMode = activePermMode === mode.value;
          const isDangerMode = mode.value === "full_access";
          const ModeIcon =
            mode.value === "full_access"
              ? IconShieldAlert
              : mode.value === "auto"
                ? IconShieldCheck
                : IconShield;
          return (
            <button
              key={mode.value}
              type="button"
              role="menuitemradio"
              aria-checked={selectedMode}
              data-permission-mode={mode.value}
              className={`composer-popover-item${selectedMode ? " is-selected" : ""}${isDangerMode ? " is-danger" : ""}`}
              onClick={() => handleSelectPermMode(mode.value)}
            >
              <ModeIcon size={14.5} />
              <span className="composer-popover-item-copy">
                <span className="composer-popover-item-title">{mode.label}</span>
                <span className="composer-popover-item-desc">{mode.desc}</span>
              </span>
              {selectedMode && <IconCheck size={13.5} />}
            </button>
          );
        })}
      </FloatingComposerMenu>

      <FloatingComposerMenu
        open={visible && nodeMenuOpen}
        anchorRef={nodeBtnRef}
        ariaLabel="选择运行设备"
        onClose={() => setNodeMenuOpen(false)}
      >
        {nodes.map(node => {
          const isSelected = node.id === snapshot.node_id;
          return (
            <button
              key={node.id}
              type="button"
              role="menuitemradio"
              aria-checked={isSelected}
              className={`composer-popover-item${isSelected ? " is-selected" : ""}`}
              onClick={() => {
                setNodeMenuOpen(false);
                if (!isSelected) onNodeChange(node.id);
              }}
            >
              <IconServer size={14} />
              <span className="composer-popover-item-copy">
                <span className="composer-popover-item-title truncate">{node.name}</span>
              </span>
              {isSelected && <IconCheck size={13.5} />}
            </button>
          );
        })}
      </FloatingComposerMenu>
    </div>
  );
}
