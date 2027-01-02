import { createPortal } from "react-dom";
import { Files, GitBranch, History, ListChecks } from "lucide-react";
import { WorkspaceFiles, WorkspaceHistory } from "./WorkspaceInspector";
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from "react";
import type {
  ClientOptions, DiffFile, HitchRpcClient, TicketRecord, HostsListResult, InboxResolvePermissionParams, PermissionMode, PermissionRequest, ProjectMount, ProjectSummary, PtyRemovedNotification, ThreadDeletedNotification, PtySessionKind, PtySessionSummary,
  NodeSettingsSnapshot, QueuedMessageConfig, ReviewBatchSubmission, ThreadEvent, ThreadSummary, ThreadTurnParams, ThreadHandoffResult,
} from "@hitch/protocol";
import {
  chatFontSizeForShortcut, readChatDisplayPreferences, writeChatDisplayPreferences, type ChatDisplayPreferences,
  adapterDisplayName, adapterKey, adapterSlotDisplayName, APPROVAL_AUTO_SWITCH_GUARD_MS, type ApprovalSwitchGuard, AnnotateDiffView, Badge, Button, CommandPalette, type CommandItem,
  Composer, type ComposerDirectoryOption, ContextMenu, type ContextMenuEntry, type ContextMenuState, CreateWorkspaceDialog, eventText, formatControlShortcut, formatMenuShortcut, formatShortcut, IconChevronLeft, IconAlertTriangle, IconArrowDown, IconBell, IconChat, IconChevronDown, IconChevronRight, IconClipboard, IconClose, IconCopy, IconDiff, IconEraser, IconEyeOff, IconFolderGit,
  IconAdapterMark, IconCpu, IconHandoff, IconInbox, IconTicket, IconLayoutSingle, IconMessages, IconMoon, IconPencil, IconPin, IconPlus, IconSearch, IconServer, IconSettings,
  IconSidebarToggle, IconStop, IconSun, IconTerminal, IconTrash, SidebarApprovalPanel, type ApprovalReceipt, ProjectWorkspaceManagerModal, Input, isTerminalTurnEvent, type Message, OrcaSidebar, type OrcaSidebarPreferences, type ReviewDraft,
  HandoffDialog, HandoffSummary, QuotaPanel, sanitizeOrcaSidebarPreferences, shouldIgnoreContextMenuEvent,
  type SettingsSection, type SidebarProjectGroup, type SidebarThreadItem, type SidebarWorkspaceItem, TAB_COLOR_SWATCHES, ThreadApprovalBar, type TurnWaitState, useDesktopWindowState, WelcomeEmptyState, type WelcomeOnboarding, WorkerProfilesPanel,
  supportsTui, workspaceCreateMenu, type WorkspaceDirectoryCandidate, WorkspaceEmptyState, type WorkspaceRecentThreadOption, WorkspaceTabBar, type WorkspaceTabItem,
  Dialog, type Layout, NodeSwitcherBar, RemoteHosts, Settings, ContextInspector, ProposalCard, Timeline, Workbench, WorkerLauncher,
  type WorkerDirectory, type WorkerLaunch,
} from "@hitch/ui-core";
import type { TerminalCanvasContextMenuEvent } from "@hitch/ui-terminal";
import { handoffLink, handoffSource, matches, useHandoffLinks, type Endpoint, type Session } from "./handoff";
import { threadStorageNodeId } from "./threadStorage";
import { useBotViews } from "./Bots";
import { useRoomViews } from "./Rooms";
import { Tickets, needsOwner, inTicketInbox } from "./Tickets";
import { TicketDrawer } from "./TicketDrawer";
import { SubtaskPanel } from "./SubtaskPanel";
import { isWorkspaceThread, useGateway } from "./useGateway";
import { useTheme } from "./theme";
import { giveBackUnsentDraft } from "./unsentDraft";
import {
  activateWorkspaceTab,
  closeOtherWorkspaceTabs,
  closeWorkspaceTab,
  formatWorkspaceShortPath,
  getWorkspaceDisplayName,
  getWorkspaceTabInstanceKey,
  getWorkspaceTabState,
  HOME_WORKSPACE_ID,
  isSafeKey,
  isSafeWorkspaceKey,
  normalizeFsPath,
  openChatTab,
  openDraftChatTab,
  openTerminalTab,
  promoteDraftTabToThread,
  readActiveWorkspaceId,
  readWorkspaceTabsStore,
  reconcileWorkspaceTabsStore,
  removeSessionFromAllWorkspaces,
  renameWorkspaceTab,
  resolveWorkspaceForTerminal,
  resolveWorkspaceForThread,
  writeActiveWorkspaceId,
  writeWorkspaceTabsStore,
  type WorkspaceTab,
  type WorkspaceTabsStore,
} from "./workspaceTabs";

import {
  hasExplicitIncompleteReplaySignal,
  inferPendingTurnIdForRetractedOptimistic,
  isInitialReplayPotentiallyTruncated,
  isReplayPotentiallyIncomplete,
  isUncertainDisconnectError,
  matchesAuthoritativeUserMessageForDraft,
  maxEventSeq,
  reconcileOptimisticWithEvents,
  selectOptimisticForView,
  shouldDisarmAutoRestoredDraft,
  type OptimisticUserMessage,
} from "./optimisticMessages";

function createNullDict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function isSafeDictKey(key: unknown): key is string {
  if (typeof key !== "string") return false;
  if (key === "") return true;
  return isSafeKey(key);
}

function ownGet<T>(dict: Record<string, T> | undefined | null, key: string): T | undefined {
  if (!dict || !isSafeDictKey(key)) return undefined;
  return Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : undefined;
}

function ownSet<T>(dict: Record<string, T>, key: string, value: T): Record<string, T> {
  if (!isSafeDictKey(key)) return dict;
  const next = Object.assign(createNullDict<T>(), dict);
  next[key] = value;
  return next;
}

function ownDelete<T>(dict: Record<string, T>, key: string): Record<string, T> {
  if (!isSafeDictKey(key) || !Object.prototype.hasOwnProperty.call(dict, key)) return dict;
  const next = Object.assign(createNullDict<T>(), dict);
  delete next[key];
  return next;
}

function doesTerminalBelongToWorkspace(
  t: PtySessionSummary,
  targetWsId: string,
  mount: ProjectMount | undefined,
  mounts: readonly ProjectMount[],
): boolean {
  if (targetWsId === HOME_WORKSPACE_ID) {
    return resolveWorkspaceForTerminal(t, mounts) === HOME_WORKSPACE_ID;
  }
  if (!mount) return false;
  if (t.origin_node_id !== mount.node_id) return false;
  if (t.mount_id && t.mount_id !== mount.mount_id) return false;
  if (t.project_id && t.project_id !== mount.project_id) return false;
  return resolveWorkspaceForTerminal(t, mounts) === targetWsId;
}

const RECONNECT_REPLAY_QUIET_MS = 1500;
const RECONNECT_ACTIVE_REPLAY_QUIET_MS = 5000;
const TAIL_REPLAY_FALLBACK_MS = 1200;

const TerminalSession = lazy(() => import("./TerminalSession"));
const shell: PtySessionKind = { kind: "plain_shell", shell_override: null };

function terminalKey(session: Pick<PtySessionSummary, "pty_id">) { return "pty/" + session.pty_id; }

// Previewing a different mount must never commit a chat node or advance its navigation epoch.
function useCreationNode(client: HitchRpcClient, target: string | undefined, snapshot?: NodeSettingsSnapshot, previewNeeded = true) {
  const [preview, setPreview] = useState<{ id: string; node?: NodeSettingsSnapshot; error?: string }>();
  const [retryKey, setRetryKey] = useState(0);
  const retry = useCallback(() => setRetryKey(key => key + 1), []);
  const missing = previewNeeded && snapshot?.node_id !== target ? target : undefined;
  useEffect(() => {
    setPreview(undefined);
    if (!missing) return;
    let current = true;
    void client.nodeSettingsGet({ target_node_id: missing }).then(node => {
      if (!current) return;
      if (node.node_id !== missing) throw new Error("设备快照与请求目标不匹配");
      setPreview({ id: missing, node });
    }).catch(() => {
      if (current) setPreview({ id: missing, error: "无法加载目标设备引擎" });
    });
    return () => { current = false; };
  }, [client, missing, retryKey]);
  if (!target) return { error: "目标设备离线或不可用" };
  if (snapshot?.node_id === target) return { node: snapshot };
  if (preview?.id !== target) return {};
  return preview.error ? { error: preview.error, retry } : { node: preview.node };
}

function normalizeCanonicalPath(raw: string): string {
  const slashed = raw.replaceAll("\\", "/");
  if (/^\/\/\?\/UNC\//i.test(slashed)) return "//" + slashed.slice(8);
  if (slashed.startsWith("//?/")) return slashed.slice(4);
  return slashed;
}

export function toWorkspaceRelativePath(filePath: string, workspaceRoot?: string | null): string {
  const normalized = normalizeCanonicalPath(filePath);
  const rootDir = normalizeCanonicalPath(workspaceRoot ?? "").replace(/\/+$/, "");
  if (rootDir) {
    const rootPrefix = rootDir + "/";
    const isWindowsPath = /^[a-zA-Z]:\//.test(rootPrefix) || rootPrefix.startsWith("//");
    const matches = isWindowsPath
      ? normalized.toLowerCase().startsWith(rootPrefix.toLowerCase())
      : normalized.startsWith(rootPrefix);
    if (matches) {
      return normalized.slice(rootDir.length + 1);
    }
  }
  return normalized.replace(/^\.\//, "");
}

function agentConfigsCapabilitySig(node: Pick<NodeSettingsSnapshot, "agent_configs">): string {
  return node.agent_configs
    .map(slot =>
      [
        adapterKey(slot.adapter),
        slot.enabled ? "1" : "0",
        slot.binary_path ?? "",
        slot.default_model ?? "",
        slot.default_effort ?? "",
        slot.default_provider ?? "",
      ].join("="),
    )
    .join("|");
}

function handoffTargetChanged({ event_kind, payload }: ThreadEvent) {
  return event_kind === "model_changed" && !!payload && typeof payload === "object" && "origin_node_id" in payload;
}

function turnActive(last?: ThreadEvent) {
  return last && (handoffTargetChanged(last) ||
    !["turn_cancelled", "turn_failed", "turn_completed", "rolled_back", "model_changed"].includes(last.event_kind));
}

function parsePermissionMode(value: unknown): PermissionMode | undefined {
  if (value === "ask" || value === "auto" || value === "full_access") return value;
  if (value === "read_only") return "ask";
  return undefined;
}

function normalizePermissionMode(value?: unknown): PermissionMode {
  return parsePermissionMode(value) ?? "ask";
}

function readTurnStartedPermissionMode(event?: ThreadEvent): PermissionMode | undefined {
  if (!event || event.event_kind !== "turn_started") return undefined;
  const payload = event.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const frozenConfig = (payload as { frozen_config?: unknown }).frozen_config;
  if (!frozenConfig || typeof frozenConfig !== "object" || Array.isArray(frozenConfig)) return undefined;
  return parsePermissionMode((frozenConfig as { permission_mode?: unknown }).permission_mode);
}

function BackgroundChat({ client, id, events, turnStartedAtMs, turnWaitState, onError, onSelect }: {
  client: HitchRpcClient; id: string; events: ThreadEvent[]; turnStartedAtMs?: number; turnWaitState?: TurnWaitState; onError: (message: string) => void; onSelect: () => void;
}) {
  useEffect(() => {
    const sub = client.threadSubscribe({ thread_id: id, after_seq: 0 });
    sub.catch(error => onError(error.message));
    return () => { sub.unsubscribe().catch(error => onError(error.message)); };
  }, [client, id, onError]);
  return <>
    <div className="history"><Timeline events={events} turnStartedAtMs={turnStartedAtMs} turnWaitState={turnWaitState} busy onRollback={onSelect} /></div>
    <Button onClick={onSelect}>切换到此对话</Button>
  </>;
}

const navigation = [
  ["studio", "工作区", IconMessages],
  ["inbox", "审批", IconInbox],
  ["tickets", "工单", IconTicket],
  ["hosts", "网格主机", IconServer],
  ["settings", "设备设置", IconSettings],
] as const;
type RemovedSession = ThreadDeletedNotification | PtyRemovedNotification;
function sessionKey(session: RemovedSession) {
  return "pty_id" in session ? terminalKey(session) : session.thread_id;
}

function endpointKey(peer: RemovedSession) {
  return JSON.stringify(["pty_id" in peer ? "terminal" : "chat", peer.origin_node_id, sessionKey(peer)]);
}

type SessionMenu = { wsId: string; item: WorkspaceTabItem; isTab: boolean };
type RemovalPrompt = {
  session: RemovedSession;
  title: string;
  checkingQueue?: boolean;
  conflict?: boolean;
  error?: string;
  pending?: boolean;
};

type Destination = (typeof navigation)[number][0];
type Page = Exclude<Destination, "inbox"> | "bot" | "room";
const status = { connected: "已连接", connecting: "连接中", reconnecting: "重新连接中", disconnected: "已断开" };

const SIDEBAR_PREFS_KEY = "hitch.sidebar.prefs";

function readSidebarPrefs(): OrcaSidebarPreferences {
  try {
    const raw = localStorage.getItem(SIDEBAR_PREFS_KEY);
    if (!raw) return {};
    return sanitizeOrcaSidebarPreferences(JSON.parse(raw));
  } catch {
    return {};
  }
}

function writeSidebarPrefs(prefs: OrcaSidebarPreferences) {
  try {
    localStorage.setItem(SIDEBAR_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function toggleStringId(list: readonly string[] | undefined, value: string): string[] {
  const current = Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
  return current.includes(value) ? current.filter(item => item !== value) : [...current, value];
}

function isUnboundGitDiffError(message: string): boolean {
  return /not a git repository|no repository|not a git repo|no workspace|unbound|未绑定.*git|非\s*git\s*仓库/i.test(
    message,
  );
}

function copyTextToClipboard(text: string, onError: (message: string) => void) {
  if (!text) return;
  if (!navigator.clipboard?.writeText) {
    onError("复制失败 · 当前环境不支持剪贴板写入");
    return;
  }
  void navigator.clipboard.writeText(text).catch(error => {
    const detail = error instanceof Error ? error.message : String(error);
    onError("复制失败 · " + detail);
  });
}

type ReviewProps = ThreadTurnParams & {
  client: HitchRpcClient;
  live: boolean;
  draft: ReviewDraft;
  busy: boolean;
  readOnly: boolean;
  initialPath?: string;
  submitLabel?: string;
  onDraft: (draft: ReviewDraft) => void;
  onSubmitReviewBatch: (batch: ReviewBatchSubmission) => void;
  onBindWorkspace?: () => void;
};

function DiffEmptyState({
  title,
  description,
  onBindWorkspace,
  onRefresh,
}: {
  title: string;
  description: string;
  onBindWorkspace?: () => void;
  onRefresh?: () => void;
}) {
  return (
    <div className="diff-empty-state" role="status">
      <span className="diff-empty-icon">
        <IconFolderGit size={22} />
      </span>
      <h2 className="diff-empty-title">{title}</h2>
      <p className="diff-empty-desc">{description}</p>
      {(onBindWorkspace || onRefresh) && (
        <div className="diff-empty-actions">
          {onBindWorkspace && (
            <Button className="primary" onClick={onBindWorkspace}>
              前往对话绑定工作区
            </Button>
          )}
          {onRefresh && (
            <Button className="subtle-outline" onClick={onRefresh}>
              刷新变更
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function WorkspaceReview({ client, thread_id, turn_id, target_node_id, live, onBindWorkspace, ...props }: ReviewProps) {
  const [files, setFiles] = useState<DiffFile[]>();
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const connected = client.state === "connected";
  useEffect(() => {
    if (!connected) return;
    let current = true;
    setError("");
    setFiles(undefined);
    let timer: ReturnType<typeof setTimeout>;
    function read() {
      client.workspaceDiff({ thread_id, turn_id, target_node_id }).then(result => {
        if (!current) return;
        setFiles(result);
        if (live) timer = setTimeout(read, 2000);
      }, cause => { if (current) setError(cause.message); });
    }
    read();
    return () => { current = false; clearTimeout(timer); };
  }, [client, connected, thread_id, turn_id, target_node_id, refresh, live]);
  const reload = () => setRefresh(value => value + 1);
  if (error) {
    if (isUnboundGitDiffError(error)) {
      return (
        <DiffEmptyState
          title="当前对话未绑定 Git 仓库，暂无代码变更"
          description="当前工作目录尚未绑定有效的 Git 仓库。可在对话输入框左下角选择或挂载 Git 仓库目录后，再回到此页查看与批注变更。"
          onBindWorkspace={onBindWorkspace}
          onRefresh={reload}
        />
      );
    }
    return <div role="alert">{error}<Button onClick={reload}>刷新变更</Button></div>;
  }
  if (!files) return <div className="page" role="status">正在读取变更…</div>;
  // workspace.diff compares with HEAD and exposes no checkpoint OID.
  return <AnnotateDiffView {...props} files={files} onRefresh={reload} target={{ thread_id, turn_id, git_tree_oid: "HEAD" }} />;
}

// Keep the same approval selection and reply drafts when the inspector moves or closes.
function usePanelHost() {
  const [root] = useState(() => document.createElement("div"));
  const attach = useCallback((el: HTMLDivElement | null) => {
    if (el) el.append(root);
    else root.remove();
  }, [root]);
  return [root, attach] as const;
}

export function App({ socketFactory, onBackgroundPermission }: {
  socketFactory?: ClientOptions["socketFactory"];
  onBackgroundPermission?: (request: PermissionRequest) => void;
}) {
  const [sidebarPrefs, setSidebarPrefs] = useState<OrcaSidebarPreferences>(() => readSidebarPrefs());
  const sidebarPrefsRef = useRef<OrcaSidebarPreferences>(sidebarPrefs);
  sidebarPrefsRef.current = sidebarPrefs;
  const gateway = useGateway(socketFactory, onBackgroundPermission);
  const { client, run, snapshot, settings, settingsId, providers, requests, threads, busy, state,
    nodes, online, local, hosts, prefs, terminals, setError } = gateway;
  const stateRef = useRef(state);
  stateRef.current = state;
  const reconnectEpochRef = useRef(gateway.reconnectEpoch);
  reconnectEpochRef.current = gateway.reconnectEpoch;
  const { dark, toggleTheme } = useTheme();
  const desktop = useDesktopWindowState();
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const approvalsOpenRef = useRef(approvalsOpen);
  approvalsOpenRef.current = approvalsOpen;
  const [zen, setZen] = useState(false);
  const [page, setPage] = useState<Page>("studio");
  const pageRef = useRef<Page>(page);
  pageRef.current = page;
  const [sidebarSearchQuery, setSidebarSearchQuery] = useState("");
  const chatNavEpochRef = useRef(0);
  const workspaceTabNavEpochRef = useRef(0);
  const [chatNavEpoch, setChatNavEpoch] = useState(0);
  const coldSwitchControllerRef = useRef<AbortController | null>(null);
  const activeSubControllerRef = useRef<AbortController | null>(null);
  type TailSyncState = {
    initialMaxSeq: number;
    expectedLastSeq?: number;
    fallbackTimer: ReturnType<typeof setTimeout> | null;
  };
  type ActiveSubHandle = {
    token: number;
    threadId: string;
    unsubscribe: () => Promise<void>;
    status: "syncing" | "ready" | "error";
    connectEpoch: number;
    disconnectedDuringSync?: boolean;
    baselineReplayUncertain?: boolean;
    authoritativeLastSeq?: number;
    authoritativeReconnectEpoch?: number;
    attemptedSummaryRefetch?: boolean;
    tailSync?: TailSyncState;
  };
  type PendingSwitchState = {
    token: number;
    epoch: number;
    targetId: string;
    targetInstanceKey?: string;
    workspaceId?: string;
    lockComposer?: boolean;
  };
  type ThreadSubscribeRecord = {
    status: "syncing" | "ready" | "error";
    error?: string;
    baselineReplayUncertain?: boolean;
  };
  const nextSubTokenRef = useRef(0);
  const nextColdSwitchTokenRef = useRef(0);
  const activeSubRef = useRef<ActiveSubHandle | null>(null);
  const [activeSubState, setActiveSubState] = useState<{
    threadId: string;
    status: "syncing" | "ready" | "error";
    baselineReplayUncertain?: boolean;
    error?: string;
  } | null>(null);
  const [subStateByThreadId, setSubStateByThreadId] = useState<Record<string, ThreadSubscribeRecord>>(
    () => createNullDict<ThreadSubscribeRecord>(),
  );
  const subStateByThreadIdRef = useRef<Record<string, ThreadSubscribeRecord>>(
    createNullDict<ThreadSubscribeRecord>(),
  );
  function setThreadSubRecord(threadId: string, record: ThreadSubscribeRecord | null) {
    if (!threadId || !isSafeDictKey(threadId)) return;
    const next = record
      ? ownSet(subStateByThreadIdRef.current, threadId, record)
      : ownDelete(subStateByThreadIdRef.current, threadId);
    subStateByThreadIdRef.current = next;
    setSubStateByThreadId(next);
  }
  function updateActiveSubState(
    next: {
      threadId: string;
      status: "syncing" | "ready" | "error";
      baselineReplayUncertain?: boolean;
      error?: string;
    } | null,
  ) {
    setActiveSubState(next);
    if (next?.threadId) {
      setThreadSubRecord(next.threadId, {
        status: next.status,
        ...(next.error ? { error: next.error } : {}),
        ...(next.baselineReplayUncertain ? { baselineReplayUncertain: true } : {}),
      });
    }
  }
  function clearThreadSubRecordIfNotOpenAnywhere(threadId: string, store: WorkspaceTabsStore) {
    if (!threadId) return;
    for (const wsState of Object.values(store)) {
      if (wsState?.tabs.some(t => t.kind === "chat" && t.threadId === threadId)) {
        return;
      }
    }
    setThreadSubRecord(threadId, null);
  }
  function hasOriginDraftTab(
    store: WorkspaceTabsStore,
    workspaceId: string,
    draftKey: string,
    instanceKey: string | null,
  ): boolean {
    const wsState = getWorkspaceTabState(store, workspaceId);
    return wsState.tabs.some(
      t =>
        t.kind === "chat" &&
        t.threadId === null &&
        (t.id === draftKey || t.draftKey === draftKey) &&
        (!instanceKey || getWorkspaceTabInstanceKey(t) === instanceKey),
    );
  }
  function syncActiveSubState(handle: ActiveSubHandle | null) {
    updateActiveSubState(
      handle
        ? {
            threadId: handle.threadId,
            status: handle.status,
            baselineReplayUncertain: Boolean(handle.baselineReplayUncertain),
          }
        : null,
    );
  }
  const [workspaceNodeSyncError, setWorkspaceNodeSyncError] = useState("");
  const workspaceNodeSyncAttemptKeyRef = useRef("");
  const mountsHydratedRef = useRef(gateway.mountsHydrated);
  mountsHydratedRef.current = gateway.mountsHydrated;
  const pendingSwitchRef = useRef<PendingSwitchState | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitchState | null>(null);
  function clearHandleTailSync(handle: ActiveSubHandle | null | undefined) {
    if (!handle?.tailSync) return;
    if (handle.tailSync.fallbackTimer !== null) {
      clearTimeout(handle.tailSync.fallbackTimer);
    }
    handle.tailSync = undefined;
  }
  function invalidateHandleForDisconnect(handle: ActiveSubHandle) {
    clearHandleTailSync(handle);
    handle.authoritativeLastSeq = undefined;
    handle.authoritativeReconnectEpoch = undefined;
    handle.attemptedSummaryRefetch = undefined;
    if (handle.status === "error") return;
    handle.disconnectedDuringSync = true;
    handle.status = "syncing";
    handle.baselineReplayUncertain = true;
    syncActiveSubState(handle);
  }
  function setPendingSwitchState(next: PendingSwitchState | null) {
    pendingSwitchRef.current = next;
    setPendingSwitch(next);
  }
  function bumpChatNavEpoch(opts?: { preserveTabEpoch?: boolean }) {
    chatNavEpochRef.current += 1;
    setChatNavEpoch(chatNavEpochRef.current);
    if (!opts?.preserveTabEpoch) {
      workspaceTabNavEpochRef.current += 1;
    }
    setPendingSwitchState(null);
    gateway.clearDeferredQueueError();
    coldSwitchControllerRef.current?.abort();
    coldSwitchControllerRef.current = null;
  }
  function navigatePage(nextPage: Page) {
    const prevPage = pageRef.current;
    setContextMenu(null);
    bumpChatNavEpoch({ preserveTabEpoch: true });
    pageRef.current = nextPage;
    setPage(nextPage);
    if (nextPage === "studio" && prevPage !== "studio" && hydratedInitialTabRef.current) {
      const curWsId = activeWorkspaceIdRef.current;
      const curWsState = getWorkspaceTabState(workspaceTabsByIdRef.current, curWsId);
      const curTab = curWsState.tabs.find(t => t.id === curWsState.activeTabId) ?? null;
      if (curTab?.kind === "terminal" && idRef.current !== curTab.id) {
        activateWorkspaceTabItem(curWsId, curTab);
      } else if (curTab?.kind === "chat" && curTab.threadId) {
        const activeThreadId = curTab.threadId;
        const sub = activeSubRef.current;
        const alreadyReady = Boolean(
          sub && sub.threadId === activeThreadId && sub.status === "ready" && idRef.current === activeThreadId,
        );
        const activelySyncing = Boolean(
          sub &&
            sub.threadId === activeThreadId &&
            sub.status === "syncing" &&
            activeSubControllerRef.current &&
            !activeSubControllerRef.current.signal.aborted,
        );
        if (!alreadyReady && !activelySyncing) {
          const persisted = ownGet(subStateByThreadIdRef.current, activeThreadId);
          if (persisted?.status === "error") {
            if (idRef.current !== activeThreadId) {
              idRef.current = activeThreadId;
              setId(activeThreadId);
            }
            setActiveSubState({
              threadId: activeThreadId,
              status: "error",
              error: persisted.error,
            });
          } else if (persisted?.status === "syncing") {
            const interruptedMsg = "当前会话订阅已中断，请点击重试加载";
            updateActiveSubState({
              threadId: activeThreadId,
              status: "error",
              error: interruptedMsg,
            });
          } else {
            const chat = threadsRef.current.find(t => t.thread_id === activeThreadId);
            if (chat) {
              activateChatTab(chat, {
                workspaceId: curWsId,
                mode: "commit",
                expectedTab: { workspaceId: curWsId, instanceKey: getWorkspaceTabInstanceKey(curTab) },
              });
            }
          }
        }
      }
    }
  }
  function navigate(destination: Destination) {
    setZen(false);
    if (destination === "studio" || destination === "inbox") {
      setApprovalsOpen(destination === "inbox");
      const compact = window.matchMedia("(max-width: 1000px)").matches;
      setSidebarCollapsed(compact && destination === "studio" && pageRef.current !== "studio");
      if (pageRef.current !== "studio") navigatePage("studio");
      if (compact) setInspector(false);
    } else {
      navigatePage(destination);
    }
  }
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("all");
  const [probingNodes, setProbingNodes] = useState<Record<string, boolean>>({});
  const inFlightProbesRef = useRef<Map<string, Promise<void>>>(new Map());
  const completedAutoProbeKeysRef = useRef<Set<string>>(new Set());
  const failedAutoProbeKeysRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  type WorkspaceDraftEntry = { path: string; projectId?: string | null; mountId?: string | null; version: number };
  const [draftWorkspaceByKey, setDraftWorkspaceByKey] = useState<Record<string, WorkspaceDraftEntry>>(() => Object.create(null));
  const draftWorkspaceByKeyRef = useRef<Record<string, WorkspaceDraftEntry>>(Object.create(null));
  type PermissionDraftEntry = { mode: PermissionMode; editVersion: number };
  const [permissionDraftByThread, setPermissionDraftByThread] = useState<Record<string, PermissionDraftEntry>>(
    () => createNullDict<PermissionDraftEntry>(),
  );
  const permissionDraftByThreadRef = useRef<Record<string, PermissionDraftEntry>>(
    createNullDict<PermissionDraftEntry>(),
  );
  const nextPermDraftVersionRef = useRef(0);
  const promptPermCommitSeqRef = useRef<Map<string, number>>(new Map());
  function setDraftWorkspaceForKey(
    key: string,
    path: string,
    meta?: { projectId?: string | null; mountId?: string | null },
  ) {
    if (!key || !isSafeDictKey(key)) return;
    setDraftWorkspaceByKey(cur => {
      const prev = ownGet(cur, key);
      const next = ownSet(cur, key, {
        path,
        projectId: meta ? (meta.projectId ?? null) : null,
        mountId: meta ? (meta.mountId ?? null) : null,
        version: (prev?.version ?? 0) + 1,
      });
      draftWorkspaceByKeyRef.current = next;
      return next;
    });
  }
  function clearDraftWorkspaceForKey(key: string) {
    if (!key || !isSafeDictKey(key)) return;
    setDraftWorkspaceByKey(cur => {
      const next = ownDelete(cur, key);
      if (next === cur) return cur;
      draftWorkspaceByKeyRef.current = next;
      return next;
    });
  }
  function clearDraftWorkspaceIfVersionMatches(key: string, expectedVersion: number) {
    if (!key || !isSafeDictKey(key)) return;
    setDraftWorkspaceByKey(cur => {
      const current = ownGet(cur, key);
      if (!current || current.version !== expectedVersion) return cur;
      const next = ownDelete(cur, key);
      draftWorkspaceByKeyRef.current = next;
      return next;
    });
  }
  function clearPermissionDraftForKey(key: string) {
    if (!key || !isSafeDictKey(key)) return;
    setPermissionDraftByThread(cur => {
      const next = ownDelete(cur, key);
      if (next === cur) return cur;
      permissionDraftByThreadRef.current = next;
      return next;
    });
  }
  function setPermissionDraft(key: string, mode: PermissionMode) {
    if (!isSafeDictKey(key)) return;
    const normalizedMode = normalizePermissionMode(mode);
    const nextVersion = ++nextPermDraftVersionRef.current;
    setPermissionDraftByThread(cur => {
      const next = ownSet(cur, key, { mode: normalizedMode, editVersion: nextVersion });
      permissionDraftByThreadRef.current = next;
      return next;
    });
  }
  function clearPermissionDraftIfVersionMatches(key: string, expectedVersion: number) {
    if (!isSafeDictKey(key)) return;
    setPermissionDraftByThread(cur => {
      const current = ownGet(cur, key);
      if (!current || current.editVersion !== expectedVersion) return cur;
      const next = ownDelete(cur, key);
      permissionDraftByThreadRef.current = next;
      return next;
    });
  }
  function migratePermissionDraftIfNewer(fromKey: string, toKey: string, capturedVersion: number) {
    if (fromKey === toKey || !isSafeDictKey(fromKey) || !isSafeDictKey(toKey)) return;
    setPermissionDraftByThread(cur => {
      const pending = ownGet(cur, fromKey);
      if (!pending || pending.editVersion <= capturedVersion) return cur;
      let next = ownDelete(cur, fromKey);
      if (!ownGet(next, toKey)) {
        next = ownSet(next, toKey, { mode: pending.mode, editVersion: ++nextPermDraftVersionRef.current });
      }
      permissionDraftByThreadRef.current = next;
      return next;
    });
  }
  const [inspector, setInspector] = useState(false);
  const [tab, setTab] = useState("files");
  const [chatDisplay, setChatDisplay] = useState(readChatDisplayPreferences);
  function changeChatDisplay(next: ChatDisplayPreferences) {
    setChatDisplay(next);
    writeChatDisplayPreferences(next);
  }
  const [id, setId] = useState("");
  const [activeWorkspaceId, setActiveWorkspaceIdState] = useState<string>(
    () => readActiveWorkspaceId() ?? HOME_WORKSPACE_ID,
  );
  const activeWorkspaceIdRef = useRef(activeWorkspaceId);
  activeWorkspaceIdRef.current = activeWorkspaceId;
  const setActiveWorkspaceId = useCallback((nextId: string) => {
    const safeId = isSafeWorkspaceKey(nextId) ? nextId : HOME_WORKSPACE_ID;
    activeWorkspaceIdRef.current = safeId;
    setActiveWorkspaceIdState(safeId);
    writeActiveWorkspaceId(safeId);
  }, []);

  const [workspaceTabsById, setWorkspaceTabsById] = useState<WorkspaceTabsStore>(() => readWorkspaceTabsStore());
  const workspaceTabsByIdRef = useRef(workspaceTabsById);
  workspaceTabsByIdRef.current = workspaceTabsById;
  const updateWorkspaceTabs = useCallback((updater: (current: WorkspaceTabsStore) => WorkspaceTabsStore) => {
    setWorkspaceTabsById(current => {
      const next = updater(current);
      if (next === current) return current;
      workspaceTabsByIdRef.current = next;
      writeWorkspaceTabsStore(next);
      return next;
    });
  }, []);
  const nextDraftTabSeqRef = useRef(0);
  function allocateDraftKey(wsId: string): string {
    const safeWs = isSafeWorkspaceKey(wsId) ? wsId : HOME_WORKSPACE_ID;
    return `draft:${safeWs}:${++nextDraftTabSeqRef.current}-${Date.now().toString(36)}`;
  }
  const hydratedInitialTabRef = useRef(false);

  const activeWsState = useMemo(
    () => getWorkspaceTabState(workspaceTabsById, activeWorkspaceId),
    [workspaceTabsById, activeWorkspaceId],
  );
  const activeWsTab = useMemo(
    () => activeWsState.tabs.find(t => t.id === activeWsState.activeTabId) ?? null,
    [activeWsState],
  );
  const activeDraftTab = activeWsTab?.kind === "chat" && activeWsTab.threadId === null ? activeWsTab : null;
  const activeExistingChatThreadId = activeWsTab?.kind === "chat" && activeWsTab.threadId ? activeWsTab.threadId : null;
  const rawDraftKey = activeDraftTab
    ? (activeDraftTab.draftKey ?? activeDraftTab.id)
    : (activeExistingChatThreadId ?? id);
  const draftKey = isSafeDictKey(rawDraftKey) ? rawDraftKey : "";
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;

  const activeMounts = useMemo(() => gateway.mounts.filter(m => !m.deleted), [gateway.mounts]);
  const activeMountsRef = useRef(activeMounts);
  activeMountsRef.current = activeMounts;
  const activeMount = useMemo(
    () => (activeWorkspaceId === HOME_WORKSPACE_ID ? undefined : activeMounts.find(m => m.mount_id === activeWorkspaceId)),
    [activeWorkspaceId, activeMounts],
  );
  const activeMountRef = useRef(activeMount);
  activeMountRef.current = activeMount;
  const activeWorkspaceName = activeMount ? getWorkspaceDisplayName(activeMount) : "Home";

  // A partial list can make an ambiguous legacy tab look unique.
  const ptyOwnersReady = !!hosts && online.every(node => gateway.confirmedPtyNodes.has(node.id));
  function terminalForTab(rows: PtySessionSummary[], { id, nodeId }: { id: string; nodeId?: string }) {
    if (nodeId) return rows.find(t => terminalKey(t) === id && t.origin_node_id === nodeId);
    if (!ptyOwnersReady) return;
    const matches = rows.filter(t => terminalKey(t) === id);
    return matches.length === 1 ? matches[0] : undefined;
  }

  useEffect(() => {
    if (state !== "connected" || !local) return;
    if (!gateway.threadsHydrated || !gateway.mountsHydrated) return;
    const validThreads = new Set(threads.map(t => t.thread_id));
    const validPtys = new Set<string>();
    const validWorkspaces = new Set(activeMounts.map(m => m.mount_id));
    const threadWorkspaceById = new Map<string, string>();
    const threadNodeIdById = new Map<string, string>();
    for (const t of threads) {
      threadWorkspaceById.set(t.thread_id, resolveWorkspaceForThread(t, activeMounts));
      threadNodeIdById.set(t.thread_id, t.origin_node_id);
    }
    const workspaceNodeIdByWorkspaceId = new Map(activeMounts.map(m => [m.mount_id, m.node_id]));
    const tabOwners = new Map<string, string>();
    for (const [wsId, ws] of Object.entries(workspaceTabsByIdRef.current)) {
      for (const tab of ws.tabs) {
        if (tab.kind !== "terminal") continue;
        const owner = tab.nodeId ?? workspaceNodeIdByWorkspaceId.get(wsId);
        if (owner) tabOwners.set(tab.ptyId, owner);
      }
    }
    const ptyWorkspaceById = new Map<string, string>();
    const ptyNodeIdById = new Map<string, string>();
    for (const p of terminals) {
      const owner = tabOwners.get(p.pty_id);
      if (owner ? owner !== p.origin_node_id : !ptyOwnersReady) continue;
      if (validPtys.has(p.pty_id)) {
        ptyNodeIdById.delete(p.pty_id);
        ptyWorkspaceById.delete(p.pty_id);
        continue;
      }
      validPtys.add(p.pty_id);
      ptyWorkspaceById.set(p.pty_id, resolveWorkspaceForTerminal(p, activeMounts));
      ptyNodeIdById.set(p.pty_id, p.origin_node_id);
    }
    const knownNodeIds = new Set<string>([local.node_id]);
    for (const server of gateway.hosts?.servers ?? []) {
      if (server.node_id) knownNodeIds.add(server.node_id);
    }
    for (const ssh of gateway.hosts?.ssh_targets ?? []) {
      if (ssh.bound_node_id) knownNodeIds.add(ssh.bound_node_id);
    }
    const allKnownPtyNodesConfirmed =
      Boolean(gateway.hosts) &&
      Array.from(knownNodeIds).every(nid => gateway.confirmedPtyNodes.has(nid));

    const prevWsId = activeWorkspaceIdRef.current;
    const prevWsState = getWorkspaceTabState(workspaceTabsByIdRef.current, prevWsId);
    const prevActiveTabId = prevWsState.activeTabId;

    const nextStore = reconcileWorkspaceTabsStore(
      workspaceTabsByIdRef.current,
      validThreads,
      validPtys,
      validWorkspaces,
      {
        threadWorkspaceById,
        threadNodeIdById,
        ptyWorkspaceById,
        ptyNodeIdById,
        confirmedPtyNodes: gateway.confirmedPtyNodes,
        allKnownPtyNodesConfirmed,
        workspaceNodeIdByWorkspaceId,
        localNodeId: local.node_id,
      },
    );
    if (nextStore !== workspaceTabsByIdRef.current) {
      workspaceTabsByIdRef.current = nextStore;
      setWorkspaceTabsById(nextStore);
      writeWorkspaceTabsStore(nextStore);
    }

    let nextWsId = prevWsId;
    if (prevWsId !== HOME_WORKSPACE_ID && !validWorkspaces.has(prevWsId)) {
      nextWsId = HOME_WORKSPACE_ID;
      setActiveWorkspaceId(HOME_WORKSPACE_ID);
    }

    const nextWsState = getWorkspaceTabState(nextStore, nextWsId);
    const nextActiveTab = nextWsState.tabs.find(t => t.id === nextWsState.activeTabId) ?? null;

    if (nextWsId !== prevWsId || nextWsState.activeTabId !== prevActiveTabId) {
      hydratedInitialTabRef.current = true;
      if (nextActiveTab?.kind === "chat" && nextActiveTab.threadId) {
        const chat = threads.find(t => t.thread_id === nextActiveTab.threadId);
        if (chat) {
          if (idRef.current !== chat.thread_id || activeSubRef.current?.threadId !== chat.thread_id) {
            activateChatTab(chat, { workspaceId: nextWsId, mode: "commit" });
          }
        } else {
          bumpChatNavEpoch();
          detachActiveSubForCommit(nextActiveTab.threadId);
          updateActiveSubState({
            threadId: nextActiveTab.threadId,
            status: "error",
            error: "该会话暂不可用，请重试加载",
          });
        }
      } else if (nextActiveTab?.kind === "terminal") {
        const pty = terminalForTab(terminals, nextActiveTab);
        if (pty && idRef.current !== terminalKey(pty)) {
          bumpChatNavEpoch();
          activate(pty);
        }
      } else if (idRef.current) {
        bumpChatNavEpoch();
        activate("");
      }
    }
  }, [
    state,
    local,
    gateway.hosts,
    gateway.threadsHydrated,
    gateway.mountsHydrated,
    gateway.confirmedPtyNodes,
    ptyOwnersReady,
    threads,
    terminals,
    activeMounts,
    setActiveWorkspaceId,
  ]);

  // Sync initial restored active chat or terminal tab to `id` (and subscribe for chat) once hydrated.
  useEffect(() => {
    if (state !== "connected" || !gateway.threadsHydrated || !gateway.mountsHydrated) return;
    if (hydratedInitialTabRef.current || idRef.current) return;
    const wsId = activeWorkspaceIdRef.current;
    const wsState = getWorkspaceTabState(workspaceTabsByIdRef.current, wsId);
    const activeTab = wsState.tabs.find(t => t.id === wsState.activeTabId);
    if (!activeTab) {
      hydratedInitialTabRef.current = true;
      return;
    }
    if (activeTab.kind === "chat") {
      if (activeTab.threadId === null) {
        hydratedInitialTabRef.current = true;
        return;
      }
      const chat = threads.find(t => t.thread_id === activeTab.threadId);
      hydratedInitialTabRef.current = true;
      if (chat) {
        activateChatTab(chat, { workspaceId: wsId, mode: "commit" });
      } else {
        bumpChatNavEpoch();
        detachActiveSubForCommit(activeTab.threadId);
        updateActiveSubState({
          threadId: activeTab.threadId,
          status: "error",
          error: "该会话暂不可用，请重试加载",
        });
      }
      return;
    }
    if (activeTab.kind === "terminal") {
      const pty = terminalForTab(terminals, activeTab);
      if (pty) {
        hydratedInitialTabRef.current = true;
        activate(pty);
      }
    }
  }, [state, gateway.threadsHydrated, gateway.mountsHydrated, gateway.terminalsHydrated, ptyOwnersReady, threads, terminals]);

  // P0-2: Ensure remote workspace draft / empty views automatically sync snapshot to mount.node_id once mount.list resolves.
  useEffect(() => {
    if (state !== "connected" || !gateway.mountsHydrated) return;
    if (!activeMount) {
      workspaceNodeSyncAttemptKeyRef.current = "";
      setWorkspaceNodeSyncError("");
      return;
    }
    // Existing chat/terminal tabs manage their own node binding via activateChatTab / terminal selection.
    if (activeWsTab && activeWsTab.kind === "chat" && activeWsTab.threadId !== null) return;
    if (activeWsTab && activeWsTab.kind === "terminal") return;
    if (snapshot?.node_id === activeMount.node_id) {
      workspaceNodeSyncAttemptKeyRef.current = "";
      setWorkspaceNodeSyncError("");
      return;
    }
    const attemptKey = `${activeWorkspaceId}:${activeMount.node_id}:${gateway.reconnectEpoch}`;
    if (workspaceNodeSyncAttemptKeyRef.current === attemptKey) return;
    workspaceNodeSyncAttemptKeyRef.current = attemptKey;
    ensureNodeLoadedForWorkspace(activeMount.node_id);
  }, [
    state,
    gateway.mountsHydrated,
    gateway.reconnectEpoch,
    activeWorkspaceId,
    activeMount?.mount_id,
    activeMount?.node_id,
    activeWsTab?.id,
    snapshot?.node_id,
  ]);

  const [openIds, setOpenIds] = useState<string[]>([]);
  const [layout, setLayout] = useState<Layout>("single");
  const [launcher, setLauncher] = useState<NodeSettingsSnapshot>();
  const [managedProjectId, setManagedProjectId] = useState("");
  const managedProject = gateway.projects.find(p => p.project_id === managedProjectId);
  const [createWsProject, setCreateWsProject] = useState<ProjectSummary | null>(null);
  const createWsProjectRef = useRef<ProjectSummary | null>(null);
  createWsProjectRef.current = createWsProject;
  const [createWsBusy, setCreateWsBusy] = useState(false);
  const createWsBusyRef = useRef(false);
  const [createWsError, setCreateWsError] = useState("");
  const createWsDraftMountIdRef = useRef<string | null>(null);
  const [renamingWorkspace, setRenamingWorkspace] = useState<{ mount: ProjectMount; value: string; error?: string } | null>(null);
  const [renamingProject, setRenamingProject] = useState<{ project: ProjectSummary; value: string; error?: string } | null>(null);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const newProjectOpenRef = useRef(newProjectOpen);
  newProjectOpenRef.current = newProjectOpen;
  const [newProjectBusy, setNewProjectBusy] = useState(false);
  const newProjectBusyRef = useRef(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectPath, setNewProjectPath] = useState("");
  const [newProjectNodeId, setNewProjectNodeId] = useState("");
  const newProjectDraftRef = useRef<{
    projectId: string | null;
    projectName: string;
    mountId: string | null;
    projectUpsertConfirmed: boolean;
  }>({ projectId: null, projectName: "", mountId: null, projectUpsertConfirmed: false });
  const onlineNodeIdsRef = useRef<Set<string>>(new Set());
  onlineNodeIdsRef.current = new Set(online.map(node => node.id));
  const effectiveNewProjectNodeId = useMemo(() => {
    if (online.length === 0) return "";
    if (newProjectNodeId && online.some(node => node.id === newProjectNodeId)) {
      return newProjectNodeId;
    }
    const localOnline = local?.node_id ? online.find(node => node.id === local.node_id) : undefined;
    return localOnline?.id ?? online[0]?.id ?? "";
  }, [online, newProjectNodeId, local?.node_id]);
  const effectiveNewProjectNodeIdRef = useRef(effectiveNewProjectNodeId);
  effectiveNewProjectNodeIdRef.current = effectiveNewProjectNodeId;
  type HandoffTargetState = {
    threadId: string;
    status: "loading" | "ready" | "error";
    error?: string;
    nodeSnapshot?: NodeSettingsSnapshot;
  };
  const [handoffTarget, setHandoffTarget] = useState<HandoffTargetState | null>(null);
  const handoffReqTokenRef = useRef(0);
  const [handoffs, setHandoffs] = useState<Record<string, ThreadHandoffResult>>({});
  const [transfer, setTransfer] = useState<{
    session: Session; title: string; targetId: string; controller: string; pending?: Endpoint;
  }>();
  const { links, remember } = useHandoffLinks(local?.node_id);
  const transferRef = useRef(transfer);
  transferRef.current = transfer;
  const [deniedPeers, setDeniedPeers] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    setDeniedPeers(new Set());
    setTransfer(cur => cur?.controller === local?.node_id ? cur : undefined);
  }, [local?.node_id, gateway.reconnectEpoch]);
  const transferNode = useCreationNode(client, state === "connected" && transfer && onlineNodeIdsRef.current.has(transfer.targetId)
    ? transfer.targetId : undefined);
  const [pendingHandoff, setPendingHandoff] = useState<ThreadHandoffResult>();
  const [shellMenu, setShellMenu] = useState<boolean | "drawer">(false);
  const [tuiTarget, setTuiTarget] = useState<{ wsId: string; nodeId: string; includeShell: boolean; error?: string }>();
  const setTuiError = (error: string) => setTuiTarget(cur => cur && { ...cur, error });
  const [savedProvider, setSavedProvider] = useState("");
  const [drawerByWorkspace, setDrawerByWorkspace] = useState<Record<string, string>>(() => Object.create(null));
  const drawerByWorkspaceRef = useRef<Record<string, string>>(Object.create(null));
  const [drawerCollapsedByWorkspace, setDrawerCollapsedByWorkspace] = useState<Record<string, boolean>>(
    () => Object.create(null),
  );
  const drawer = Object.prototype.hasOwnProperty.call(drawerByWorkspace, activeWorkspaceId)
    ? (drawerByWorkspace[activeWorkspaceId] ?? "")
    : "";
  const collapsed = Object.prototype.hasOwnProperty.call(drawerCollapsedByWorkspace, activeWorkspaceId)
    ? Boolean(drawerCollapsedByWorkspace[activeWorkspaceId])
    : false;
  function setDrawerForWorkspace(wsId: string, key: string) {
    const safeWs = isSafeWorkspaceKey(wsId) ? wsId : HOME_WORKSPACE_ID;
    setDrawerByWorkspace(cur => {
      const prev = Object.prototype.hasOwnProperty.call(cur, safeWs) ? cur[safeWs] : "";
      if (prev === key) return cur;
      const next: Record<string, string> = Object.assign(Object.create(null), cur);
      if (key) next[safeWs] = key;
      else delete next[safeWs];
      drawerByWorkspaceRef.current = next;
      return next;
    });
  }
  function clearDrawerKeysEverywhere(keys: ReadonlySet<string>) {
    if (keys.size === 0) return;
    setDrawerByWorkspace(cur => {
      let changed = false;
      const next: Record<string, string> = Object.create(null);
      for (const [wsId, val] of Object.entries(cur)) {
        if (keys.has(val)) {
          changed = true;
        } else {
          next[wsId] = val;
        }
      }
      if (!changed) return cur;
      drawerByWorkspaceRef.current = next;
      return next;
    });
  }
  function setCollapsedForWorkspace(wsId: string, nextCollapsed: boolean) {
    const safeWs = isSafeWorkspaceKey(wsId) ? wsId : HOME_WORKSPACE_ID;
    setDrawerCollapsedByWorkspace(cur => {
      const prev = Object.prototype.hasOwnProperty.call(cur, safeWs) ? Boolean(cur[safeWs]) : false;
      if (prev === nextCollapsed) return cur;
      const next: Record<string, boolean> = Object.assign(Object.create(null), cur);
      next[safeWs] = nextCollapsed;
      return next;
    });
  }
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => window.matchMedia("(max-width: 1000px)").matches,
  );
  const updateSidebarPrefs = useCallback(
    (updater: (current: OrcaSidebarPreferences) => OrcaSidebarPreferences) => {
      setSidebarPrefs(current => {
        const next = sanitizeOrcaSidebarPreferences(updater(current));
        sidebarPrefsRef.current = next;
        writeSidebarPrefs(next);
        return next;
      });
    },
    [],
  );
  const [contextMenu, setContextMenu] = useState<(ContextMenuState & { createIn?: string; session?: SessionMenu; botId?: string; roomId?: string; returnFocusTo?: HTMLElement }) | null>(null);
  const [tabMenuOpen, setTabMenuOpen] = useState(false);
  const closeContextMenu = useCallback(() => setContextMenu(null), []);
  const [removal, setRemoval] = useState<RemovalPrompt | null>(null);
  const [renamingTerminal, setRenamingTerminal] = useState<{ ptyId: string; value: string } | null>(null);
  const [refreshingCapabilities, setRefreshingCapabilities] = useState(false);
  const [dismissedDegradedKey, setDismissedDegradedKey] = useState("");
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [file, setFile] = useState<{ path: string; request: number }>();
  const idRef = useRef(id);
  idRef.current = id;
  const openIdsRef = useRef(openIds);
  openIdsRef.current = openIds;
  const terminalsRef = useRef(terminals);
  terminalsRef.current = terminals;
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const pendingReconnectQuietRef = useRef<Map<string, () => void>>(new Map());
  type AutoRestoredDraftMeta = {
    submissionId: string;
    trimmedText: string;
    baseSeqWatermark: number;
    turnId?: string;
    inferredTurnId?: string;
    baselineReplayUncertain?: boolean;
  };
  type ReturnedDraftChunk = {
    seq: number;
    text: string;
    submissionId?: string;
    trimmedText?: string;
    baseSeqWatermark?: number;
    turnId?: string;
    inferredTurnId?: string;
    baselineReplayUncertain?: boolean;
    autoRestoredUnedited?: boolean;
  };
  type DraftStore = {
    messages: Record<string, string>;
    returned: Record<string, ReturnedDraftChunk[]>;
  };
  const [draftStore, setDraftStore] = useState<DraftStore>(() => ({
    messages: createNullDict<string>(),
    returned: createNullDict<ReturnedDraftChunk[]>(),
  }));
  const messages = draftStore.messages;
  const nextSubmitSeqRef = useRef(0);
  const inFlightPromptsRef = useRef<Set<string>>(new Set());
  const [inFlightPrompts, setInFlightPrompts] = useState<ReadonlySet<string>>(() => new Set());
  const [optimisticMessages, setOptimisticMessages] = useState<OptimisticUserMessage[]>([]);
  const optimisticMessagesRef = useRef<OptimisticUserMessage[]>([]);
  function updateOptimisticMessages(updater: (current: OptimisticUserMessage[]) => OptimisticUserMessage[]) {
    const next = updater(optimisticMessagesRef.current);
    if (next === optimisticMessagesRef.current) return;
    optimisticMessagesRef.current = next;
    setOptimisticMessages(next);
  }
  type ThreadApprovalGuardEntry = {
    activeIds: Set<string>;
    lastRequestId: string;
    guardUntilMs: number;
    guardedRequestId: string | null;
  };
  const approvalGuardByThreadRef = useRef<Map<string, ThreadApprovalGuardEntry>>(new Map());
  function setDraftForKey(key: string, text: string) {
    if (!isSafeDictKey(key)) return;
    setDraftStore(current => {
      const tracked = ownGet(current.returned, key);
      const hasAutoTracked = tracked?.some(item => item.autoRestoredUnedited);
      return {
        messages: ownSet(current.messages, key, text),
        returned: hasAutoTracked
          ? ownSet(
              current.returned,
              key,
              tracked!.map(item =>
                item.autoRestoredUnedited ? { ...item, autoRestoredUnedited: false } : item,
              ),
            )
          : current.returned,
      };
    });
  }
  function clearDraftNow(key: string) {
    if (!isSafeDictKey(key)) return;
    setDraftStore(current => {
      const existingMsg = ownGet(current.messages, key);
      const hasReturned = Object.prototype.hasOwnProperty.call(current.returned, key);
      if (existingMsg === undefined && !hasReturned) return current;
      const nextReturned = hasReturned ? ownDelete(current.returned, key) : current.returned;
      return {
        messages: ownDelete(current.messages, key),
        returned: nextReturned,
      };
    });
  }
  function restoreFailedDraft(key: string, rawText: string, submitSeq: number, autoMeta?: AutoRestoredDraftMeta) {
    if (!rawText.trim() || !isSafeDictKey(key) || gateway.isThreadDeleted(key)) return;
    const chunk: ReturnedDraftChunk = {
      seq: submitSeq,
      text: rawText,
      ...(autoMeta ? { ...autoMeta, autoRestoredUnedited: true } : {}),
    };
    setDraftStore(current => {
      const rawExisting = ownGet(current.messages, key);
      const existing = typeof rawExisting === "string" ? rawExisting : "";
      const tracked = ownGet(current.returned, key) ?? [];
      if (tracked.length > 0) {
        const currentPrefix = tracked.map(item => item.text).join("\n\n");
        let tail: string | null = null;
        if (existing === currentPrefix) {
          tail = "";
        } else if (existing.startsWith(currentPrefix + "\n\n")) {
          tail = existing.slice(currentPrefix.length + 2);
        }
        if (tail !== null) {
          const nextTracked = [...tracked, chunk].sort((a, b) => a.seq - b.seq);
          const mergedPrefix = nextTracked.map(item => item.text).join("\n\n");
          const merged = tail.length > 0 ? `${mergedPrefix}\n\n${tail}` : mergedPrefix;
          return {
            messages: existing === merged ? current.messages : ownSet(current.messages, key, merged),
            returned: ownSet(current.returned, key, nextTracked),
          };
        }
      }
      return {
        messages: giveBackUnsentDraft(current.messages, key, rawText),
        returned: ownSet(current.returned, key, [chunk]),
      };
    });
  }
  function retractConfirmedAutoRestoredDrafts(eventsByThread: Record<string, ThreadEvent[] | undefined>) {
    setDraftStore(current => {
      let nextMessages: Record<string, string> | null = null;
      let nextReturned: Record<string, ReturnedDraftChunk[]> | null = null;

      for (const [tid, tracked] of Object.entries(current.returned)) {
        if (!tracked || tracked.length === 0) continue;
        const threadEvents = ownGet(eventsByThread, tid);
        if (!threadEvents || threadEvents.length === 0) continue;
        if (!tracked.some(item => item.autoRestoredUnedited)) continue;

        const rawExisting = ownGet(current.messages, tid);
        const existing = typeof rawExisting === "string" ? rawExisting : "";
        const currentPrefix = tracked.map(item => item.text).join("\n\n");
        let tail: string | null = null;
        if (existing === currentPrefix) {
          tail = "";
        } else if (existing.startsWith(currentPrefix + "\n\n")) {
          tail = existing.slice(currentPrefix.length + 2);
        }
        // User has edited the restored draft text directly -> never touch it.
        if (tail === null) continue;

        const kept: ReturnedDraftChunk[] = [];
        let removedAny = false;
        let disarmedAny = false;
        for (const chunk of tracked) {
          if (
            chunk.autoRestoredUnedited &&
            chunk.trimmedText !== undefined &&
            chunk.baseSeqWatermark !== undefined
          ) {
            const draftInfo = {
              trimmedText: chunk.trimmedText,
              baseSeqWatermark: chunk.baseSeqWatermark,
              turnId: chunk.turnId,
              inferredTurnId: chunk.inferredTurnId,
              baselineReplayUncertain: chunk.baselineReplayUncertain,
            };
            if (matchesAuthoritativeUserMessageForDraft(threadEvents, draftInfo)) {
              removedAny = true;
              continue;
            }
            if (shouldDisarmAutoRestoredDraft(threadEvents, draftInfo)) {
              disarmedAny = true;
              kept.push({ ...chunk, autoRestoredUnedited: false, inferredTurnId: undefined });
              continue;
            }
          }
          kept.push(chunk);
        }
        if (!removedAny && !disarmedAny) continue;

        if (!nextMessages) nextMessages = Object.assign(createNullDict<string>(), current.messages);
        if (!nextReturned) nextReturned = Object.assign(createNullDict<ReturnedDraftChunk[]>(), current.returned);
        if (removedAny) {
          const rebuiltPrefix = kept.map(item => item.text).join("\n\n");
          const rebuilt =
            rebuiltPrefix.length > 0 && tail.length > 0
              ? `${rebuiltPrefix}\n\n${tail}`
              : rebuiltPrefix.length > 0
                ? rebuiltPrefix
                : tail;
          nextMessages[tid] = rebuilt;
        }
        if (kept.length > 0) {
          nextReturned[tid] = kept;
        } else {
          delete nextReturned[tid];
        }
      }

      if (!nextMessages || !nextReturned) return current;
      return { messages: nextMessages, returned: nextReturned };
    });
  }
  function markPromptInFlight(key: string) {
    inFlightPromptsRef.current.add(key);
    setInFlightPrompts(new Set(inFlightPromptsRef.current));
  }
  function clearPromptInFlight(key: string) {
    inFlightPromptsRef.current.delete(key);
    setInFlightPrompts(new Set(inFlightPromptsRef.current));
  }
  function recordThreadApprovalHandled(threadId: string, requestId: string) {
    const now = Date.now();
    let entry = approvalGuardByThreadRef.current.get(threadId);
    if (!entry) {
      entry = { activeIds: new Set(), lastRequestId: requestId, guardUntilMs: 0, guardedRequestId: null };
      approvalGuardByThreadRef.current.set(threadId, entry);
    }
    entry.lastRequestId = requestId;
    entry.guardUntilMs = Math.max(entry.guardUntilMs, now + APPROVAL_AUTO_SWITCH_GUARD_MS);
    if (entry.guardedRequestId === requestId) {
      entry.guardedRequestId = null;
    }
  }
  function clearThreadApprovalGuard(threadId: string, requestId: string) {
    const entry = approvalGuardByThreadRef.current.get(threadId);
    if (!entry) return;
    if (entry.guardedRequestId === requestId) {
      entry.guardedRequestId = null;
      entry.guardUntilMs = 0;
    }
  }
  function updateThreadApprovalActiveRequest(threadId: string, requestId: string) {
    const entry = approvalGuardByThreadRef.current.get(threadId);
    if (!entry) return;
    entry.lastRequestId = requestId;
  }
  const rawMessage = ownGet(messages, draftKey);
  const message = typeof rawMessage === "string" ? rawMessage : "";
  function setMessage(text: string) { setDraftForKey(draftKey, text); }
  const promptInFlight = inFlightPrompts.has(draftKey);
  const [approvalFocus, setApprovalFocus] = useState<{ threadId: string; requestId: string; serial: number }>();
  const focusPending = useRef(false);
  const [receipts, setReceipts] = useState<ApprovalReceipt[]>([]);
  const previousRequests = useRef(requests);
  const vacatedUntil = useRef(0);
  const [shiftedRequests, setShiftedRequests] = useState<Set<string>>(() => new Set());
  useLayoutEffect(() => {
    const previous = previousRequests.current;
    previousRequests.current = requests;
    if (requests.length < previous.length) vacatedUntil.current = Date.now() + APPROVAL_AUTO_SWITCH_GUARD_MS;
    const shifted = requests.filter((r, i) =>
      previous[i] ? previous[i].request_id !== r.request_id : Date.now() < vacatedUntil.current);
    if (shifted.length) setShiftedRequests(ids => new Set([...ids, ...shifted.map(r => r.request_id)]));
  }, [requests]);
  useEffect(() => {
    if (!shiftedRequests.size) return;
    const timer = window.setTimeout(() => setShiftedRequests(new Set()), APPROVAL_AUTO_SWITCH_GUARD_MS);
    return () => window.clearTimeout(timer);
  }, [shiftedRequests]);
  const [drafts, setDrafts] = useState<Record<string, string>>(() => createNullDict<string>());
  const [reviews, setReviews] = useState<Record<string, ReviewDraft>>(() => createNullDict<ReviewDraft>());
  const [sent, setSent] = useState("");
  const thread = threads.find(t => t.thread_id === id);
  useEffect(() => {
    gateway.setActiveQueueThread(thread?.thread_id ?? "", chatNavEpochRef.current);
  }, [thread?.thread_id, chatNavEpoch]);
  const handoff = ownGet(handoffs, id);
  const quota = gateway.quotaByNode.get(settingsId);
  const terminal = id.startsWith("pty/") ? terminalForTab(terminals, {
    id, nodeId: activeWsTab?.kind === "terminal" ? activeWsTab.nodeId : undefined,
  }) : undefined;
  const reviewId = terminal ? endpointKey(terminal) : id;
  const review = ownGet(reviews, reviewId) ?? { annotations: [], summary: "" };
  const terminalIssue = terminal?.session_kind.kind === "agent_tui_worker" &&
    (!terminal.running ? "终端已退出" : state !== "connected" ? "连接已断开" : "");
  const workspace = terminal?.cwd ?? thread?.workspace_path;
  const project = terminal?.project_id ?? thread?.project_id ?? null;
  const nodeId = terminal?.origin_node_id ?? thread?.origin_node_id ?? snapshot?.node_id;
  const remoteId = nodeId !== local?.node_id ? nodeId : undefined;
  const activeDevice = nodes.find(node => node.id === nodeId);
  function deviceName(id: string) { return nodes.find(node => node.id === id)?.name ?? id; }
  const events = ownGet(gateway.events, id) ?? [];
  const activeOptimistic = useMemo(
    () => selectOptimisticForView(optimisticMessages, draftKey, chatNavEpoch, events),
    [optimisticMessages, draftKey, chatNavEpoch, events],
  );
  function checkActiveSubTailSync() {
    const handle = activeSubRef.current;
    if (!handle || handle.status === "error") return;
    if (stateRef.current !== "connected" || handle.disconnectedDuringSync) return;
    const currentEpoch = reconnectEpochRef.current;
    const currentEvents = gateway.getThreadEventsSnapshot(handle.threadId);
    const currentMaxSeq = maxEventSeq(currentEvents);

    if (
      handle.authoritativeLastSeq !== undefined &&
      handle.authoritativeReconnectEpoch === currentEpoch &&
      currentMaxSeq >= handle.authoritativeLastSeq
    ) {
      const changed = handle.status === "syncing" || Boolean(handle.baselineReplayUncertain);
      clearHandleTailSync(handle);
      handle.status = "ready";
      handle.disconnectedDuringSync = false;
      handle.baselineReplayUncertain = false;
      if (changed) {
        syncActiveSubState(handle);
      }
      return;
    }

    if (handle.status !== "syncing" || !handle.tailSync) return;

    if (handle.tailSync.expectedLastSeq !== undefined) {
      if (currentMaxSeq >= handle.tailSync.expectedLastSeq) {
        clearHandleTailSync(handle);
        handle.status = "ready";
        handle.disconnectedDuringSync = false;
        handle.baselineReplayUncertain =
          handle.authoritativeLastSeq === undefined ||
          handle.authoritativeReconnectEpoch !== currentEpoch ||
          currentMaxSeq < handle.authoritativeLastSeq;
        syncActiveSubState(handle);
      }
      return;
    }

    if (currentMaxSeq > handle.tailSync.initialMaxSeq) {
      const latest = currentEvents.at(-1);
      if (latest && isTerminalTurnEvent(latest)) {
        // Single-turn completion ends the old running turn, but does NOT prove
        // paginated replay has caught up to the server's authoritative last_seq.
        clearHandleTailSync(handle);
        handle.status = "ready";
        handle.disconnectedDuringSync = false;
        handle.baselineReplayUncertain = true;
        syncActiveSubState(handle);
        return;
      }
      // More non-terminal trailing events arrived -> reset fallback timer.
      if (handle.tailSync.fallbackTimer !== null) clearTimeout(handle.tailSync.fallbackTimer);
      handle.tailSync.fallbackTimer = setTimeout(() => {
        if (
          activeSubRef.current?.token !== handle.token ||
          handle.status !== "syncing" ||
          !handle.tailSync ||
          stateRef.current !== "connected" ||
          handle.disconnectedDuringSync ||
          reconnectEpochRef.current !== currentEpoch
        ) {
          return;
        }
        clearHandleTailSync(handle);
        handle.status = "ready";
        handle.disconnectedDuringSync = false;
        handle.baselineReplayUncertain = true;
        syncActiveSubState(handle);
      }, TAIL_REPLAY_FALLBACK_MS);
    }
  }

  function finalizeActiveSubAfterReplay(
    handle: ActiveSubHandle,
    replayEvents: readonly ThreadEvent[],
    expectedEpoch = reconnectEpochRef.current,
    freshRows?: readonly ThreadSummary[],
  ) {
    if (activeSubRef.current?.token !== handle.token) return;
    if (stateRef.current !== "connected" || reconnectEpochRef.current !== expectedEpoch) return;
    gateway.flushPendingThreadEvents(handle.threadId);
    const latestEvents = gateway.getThreadEventsSnapshot(handle.threadId);
    const authoritativeRows =
      freshRows ?? (gateway.getThreadListEpoch() >= expectedEpoch ? gateway.getThreadsSnapshot() : undefined);
    const hasAuthoritativeRows = authoritativeRows !== undefined;
    const summary = authoritativeRows?.find(t => t.thread_id === handle.threadId);
    const knownLastSeq = typeof summary?.last_seq === "number" ? summary.last_seq : undefined;

    // P0-1: Never mark an existing chat tab ready when thread.list has settled without its ThreadSummary.
    // Trigger one thread.list refresh; if still absent, lock Composer & approvals in error state with Retry.
    if (hasAuthoritativeRows && !summary) {
      clearHandleTailSync(handle);
      if (handle.attemptedSummaryRefetch) {
        handle.status = "error";
        handle.disconnectedDuringSync = false;
        handle.baselineReplayUncertain = false;
        updateActiveSubState({
          threadId: handle.threadId,
          status: "error",
          error: "会话摘要尚未同步（远端列表暂缺该会话），发送与审批已锁定，请重试加载",
        });
        return;
      }
      handle.attemptedSummaryRefetch = true;
      handle.status = "syncing";
      handle.disconnectedDuringSync = false;
      handle.baselineReplayUncertain = true;
      syncActiveSubState(handle);
      const refetchReqSeq = gateway.getThreadMutationSeq();
      void client
        .threadList()
        .then(rows => {
          if (
            activeSubRef.current?.token !== handle.token ||
            stateRef.current !== "connected" ||
            handle.disconnectedDuringSync ||
            reconnectEpochRef.current !== expectedEpoch
          ) {
            return;
          }
          const workspaceRows = rows.filter(isWorkspaceThread);
          const fresh = workspaceRows.find(t => t.thread_id === handle.threadId);
          if (fresh) {
            const mergedRows = gateway.mergeThreadListSnapshot(rows, refetchReqSeq);
            threadsRef.current = mergedRows;
            finalizeActiveSubAfterReplay(handle, replayEvents, expectedEpoch, mergedRows);
          } else {
            clearHandleTailSync(handle);
            handle.status = "error";
            handle.baselineReplayUncertain = false;
            updateActiveSubState({
              threadId: handle.threadId,
              status: "error",
              error: "会话摘要尚未同步（远端列表暂缺该会话），发送与审批已锁定，请重试加载",
            });
          }
        })
        .catch(() => {
          if (
            activeSubRef.current?.token !== handle.token ||
            reconnectEpochRef.current !== expectedEpoch
          ) {
            return;
          }
          clearHandleTailSync(handle);
          handle.status = "error";
          handle.baselineReplayUncertain = false;
          updateActiveSubState({
            threadId: handle.threadId,
            status: "error",
            error: "会话摘要同步失败，发送与审批已锁定，请重试加载",
          });
        });
      return;
    }

    if (hasAuthoritativeRows && summary && !isInitialReplayPotentiallyTruncated(replayEvents, latestEvents, knownLastSeq)) {
      clearHandleTailSync(handle);
      handle.status = "ready";
      handle.disconnectedDuringSync = false;
      handle.baselineReplayUncertain = false;
      handle.authoritativeLastSeq = knownLastSeq;
      handle.authoritativeReconnectEpoch = knownLastSeq !== undefined ? expectedEpoch : undefined;
      syncActiveSubState(handle);
      return;
    }

    clearHandleTailSync(handle);
    const localMaxSeq = maxEventSeq(latestEvents);
    const initialExpectedLastSeq =
      knownLastSeq !== undefined && knownLastSeq > localMaxSeq ? knownLastSeq : undefined;
    const tailSync: TailSyncState = {
      initialMaxSeq: localMaxSeq,
      expectedLastSeq: initialExpectedLastSeq,
      fallbackTimer: null,
    };
    handle.tailSync = tailSync;
    handle.authoritativeLastSeq =
      freshRows && initialExpectedLastSeq !== undefined ? initialExpectedLastSeq : undefined;
    handle.authoritativeReconnectEpoch =
      handle.authoritativeLastSeq !== undefined ? expectedEpoch : undefined;
    handle.baselineReplayUncertain = true;
    handle.status = "syncing";
    handle.disconnectedDuringSync = false;
    syncActiveSubState(handle);

    if (tailSync.expectedLastSeq === undefined) {
      tailSync.fallbackTimer = setTimeout(() => {
        if (
          activeSubRef.current?.token !== handle.token ||
          handle.status !== "syncing" ||
          !handle.tailSync ||
          stateRef.current !== "connected" ||
          handle.disconnectedDuringSync ||
          reconnectEpochRef.current !== expectedEpoch
        ) {
          return;
        }
        clearHandleTailSync(handle);
        handle.status = "ready";
        handle.disconnectedDuringSync = false;
        handle.baselineReplayUncertain = true;
        syncActiveSubState(handle);
      }, TAIL_REPLAY_FALLBACK_MS);
    }

    if (handle.authoritativeLastSeq === undefined) {
      void client
        .threadList()
        .then(rows => {
          if (
            activeSubRef.current?.token !== handle.token ||
            stateRef.current !== "connected" ||
            handle.disconnectedDuringSync ||
            reconnectEpochRef.current !== expectedEpoch
          ) {
            return;
          }
          const fresh = rows.find(t => t.thread_id === handle.threadId);
          if (fresh && typeof fresh.last_seq === "number") {
            handle.authoritativeLastSeq = fresh.last_seq;
            handle.authoritativeReconnectEpoch = expectedEpoch;
            if (handle.tailSync && fresh.last_seq >= handle.tailSync.initialMaxSeq) {
              handle.tailSync.expectedLastSeq = fresh.last_seq;
              if (handle.tailSync.fallbackTimer !== null) {
                clearTimeout(handle.tailSync.fallbackTimer);
                handle.tailSync.fallbackTimer = null;
              }
            }
            checkActiveSubTailSync();
          }
        })
        .catch(() => {});
    }
  }

  async function ensureNodeCommitted(
    targetNodeId: string,
    preparedNode: Awaited<ReturnType<typeof gateway.prepareNodeLoad>> | null,
    signal: AbortSignal,
    isStillOwner: () => boolean,
  ): Promise<NodeSettingsSnapshot | null> {
    if (preparedNode) {
      if (preparedNode.commit() && preparedNode.node.node_id === targetNodeId) {
        snapshotRef.current = preparedNode.node;
        return preparedNode.node;
      }
    }
    if (snapshotRef.current?.node_id === targetNodeId) {
      return snapshotRef.current;
    }
    if (gateway.getCommittedNodeId() === targetNodeId && preparedNode?.node.node_id === targetNodeId) {
      snapshotRef.current = preparedNode.node;
      return preparedNode.node;
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal.aborted || !isStillOwner()) return null;
      const retried = await gateway.prepareNodeLoad(targetNodeId, signal);
      if (signal.aborted || !isStillOwner()) return null;
      if (retried.commit() && retried.node.node_id === targetNodeId) {
        snapshotRef.current = retried.node;
        return retried.node;
      }
      if (snapshotRef.current?.node_id === targetNodeId) {
        return snapshotRef.current;
      }
      if (gateway.getCommittedNodeId() === targetNodeId && retried.node.node_id === targetNodeId) {
        snapshotRef.current = retried.node;
        return retried.node;
      }
    }
    if (snapshotRef.current?.node_id === targetNodeId) {
      return snapshotRef.current;
    }
    return null;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inFlightProbesRef.current.clear();
      clearHandleTailSync(activeSubRef.current);
      coldSwitchControllerRef.current?.abort();
      activeSubControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (optimisticMessagesRef.current.length > 0) {
      updateOptimisticMessages(current => reconcileOptimisticWithEvents(current, gateway.events));
    }
    retractConfirmedAutoRestoredDrafts(gateway.events);
    checkActiveSubTailSync();
    if (pendingReconnectQuietRef.current.size > 0) {
      for (const [tid, notifyActivity] of Array.from(pendingReconnectQuietRef.current.entries())) {
        if (tid in gateway.events) {
          notifyActivity();
        }
      }
    }
  }, [gateway.events]);

  // Track disconnect on active thread subscription so reconnect always awaits replay confirmation.
  useEffect(() => {
    if (state === "connected") return;
    const handle = activeSubRef.current;
    if (!handle) return;
    invalidateHandleForDisconnect(handle);
  }, [state]);

  // Recover active thread subscription after disconnect during slow replay or normal reconnect.
  useEffect(() => {
    if (state !== "connected" || gateway.reconnectEpoch === 0) return;
    const handle = activeSubRef.current;
    if (!handle || handle.status === "error") return;
    const needsRecovery =
      handle.disconnectedDuringSync ||
      handle.status === "syncing" ||
      handle.connectEpoch !== gateway.reconnectEpoch;
    if (!needsRecovery) return;

    const capturedEpoch = gateway.reconnectEpoch;
    handle.connectEpoch = capturedEpoch;
    invalidateHandleForDisconnect(handle);

    const controller = new AbortController();
    const { token, threadId } = handle;
    void (async () => {
      const localMaxSeq = maxEventSeq(gateway.getThreadEventsSnapshot(threadId));
      const attach = client.threadSubscribe({ thread_id: threadId, after_seq: localMaxSeq });
      const targetThread = threadsRef.current.find(t => t.thread_id === threadId);
      const targetNodeId = targetThread?.origin_node_id;
      if (targetNodeId) {
        gateway.setDesiredNode(targetNodeId);
      }
      const needsNodeLoad = Boolean(
        targetNodeId &&
        (gateway.getCommittedNodeId() !== targetNodeId || snapshotRef.current?.node_id !== targetNodeId),
      );
      const nodePromise = needsNodeLoad && targetNodeId
        ? gateway.prepareNodeLoad(targetNodeId, controller.signal)
        : Promise.resolve(null);
      try {
        const [replayEvents, preparedNode, freshRows] = await Promise.all([
          attach,
          nodePromise,
          gateway.waitForThreadList(capturedEpoch, controller.signal),
        ]);
        await attach.unsubscribe().catch(() => {});
        if (controller.signal.aborted || activeSubRef.current?.token !== token) return;
        const resolvedThread = targetThread ?? freshRows?.find(t => t.thread_id === threadId);
        const resolvedNodeId = resolvedThread?.origin_node_id;
        if (resolvedNodeId) {
          gateway.setDesiredNode(resolvedNodeId);
          const committed = await ensureNodeCommitted(
            resolvedNodeId,
            resolvedNodeId === targetNodeId ? preparedNode : null,
            controller.signal,
            () => activeSubRef.current?.token === token,
          );
          if (controller.signal.aborted || activeSubRef.current?.token !== token) return;
          if (!committed) {
            handle.status = "error";
            updateActiveSubState({ threadId, status: "error", error: "目标设备状态同步失败，请点击会话重试" });
            gateway.setError("目标设备状态同步失败，请点击会话重试");
            return;
          }
        }
        finalizeActiveSubAfterReplay(handle, replayEvents, capturedEpoch, freshRows);
      } catch (err) {
        await attach.unsubscribe().catch(() => {});
        if (controller.signal.aborted || activeSubRef.current?.token !== token) return;
        if (isUncertainDisconnectError(err, client.state)) {
          invalidateHandleForDisconnect(handle);
        } else {
          handle.status = "error";
          const msg = (err as Error)?.message || String(err);
          updateActiveSubState({ threadId, status: "error", error: msg });
          gateway.setError(msg);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [state, gateway.reconnectEpoch, client]);

  // Reconcile uncertain disconnect optimistic bubbles only after reconnect replay finishes.
  useEffect(() => {
    if (state !== "connected") return;
    const uncertain = optimisticMessagesRef.current.filter(
      item =>
        item.uncertainDisconnect &&
        item.bucketKey &&
        item.disconnectReconnectEpoch !== gateway.reconnectEpoch,
    );
    if (uncertain.length === 0) return;

    let cancelled = false;
    const activeCleanups: Array<() => void> = [];
    const threadIds = Array.from(new Set(uncertain.map(item => item.bucketKey)));

    function retractLostItems(tid: string, lostItems: OptimisticUserMessage[], latestEvents: ThreadEvent[]) {
      if (lostItems.length === 0) return;
      const lostIds = new Set(lostItems.map(item => item.id));
      updateOptimisticMessages(current => {
        const reconciled = reconcileOptimisticWithEvents(current, { [tid]: latestEvents });
        const next = reconciled.filter(item => !lostIds.has(item.id));
        return next.length === current.length && reconciled === current ? current : next;
      });
      for (const lost of lostItems) {
        const inferredTurnId = inferPendingTurnIdForRetractedOptimistic(lost, latestEvents);
        const autoMeta: AutoRestoredDraftMeta | undefined =
          lost.turnId || inferredTurnId
            ? {
                submissionId: lost.id,
                trimmedText: lost.text,
                baseSeqWatermark: lost.baseSeqWatermark,
                turnId: lost.turnId,
                inferredTurnId,
                baselineReplayUncertain: lost.baselineReplayUncertain,
              }
            : undefined;
        restoreFailedDraft(lost.bucketKey, lost.rawText, lost.submitSeq, autoMeta);
      }
    }

    void (async () => {
      for (const tid of threadIds) {
        if (cancelled) return;
        const localMaxSeq = maxEventSeq(gateway.getThreadEventsSnapshot(tid));
        const syncSub = client.threadSubscribe({ thread_id: tid, after_seq: localMaxSeq });
        let replayEvents: ThreadEvent[];
        try {
          replayEvents = await syncSub;
        } catch {
          await syncSub.unsubscribe().catch(() => {});
          continue;
        }
        if (cancelled) {
          await syncSub.unsubscribe().catch(() => {});
          continue;
        }
        gateway.flushPendingThreadEvents(tid);
        const latestEvents = gateway.getThreadEventsSnapshot(tid);

        const reconciledSnapshot = reconcileOptimisticWithEvents(optimisticMessagesRef.current, { [tid]: latestEvents });
        if (reconciledSnapshot !== optimisticMessagesRef.current) {
          updateOptimisticMessages(current => reconcileOptimisticWithEvents(current, { [tid]: latestEvents }));
        }

        const remainingUncertain = reconciledSnapshot.filter(
          item =>
            item.bucketKey === tid &&
            item.uncertainDisconnect &&
            item.disconnectReconnectEpoch !== gateway.reconnectEpoch,
        );
        if (remainingUncertain.length === 0) {
          await syncSub.unsubscribe().catch(() => {});
          continue;
        }

        const threadSummary = threadsRef.current.find(t => t.thread_id === tid);
        const knownLastSeq = typeof threadSummary?.last_seq === "number" ? threadSummary.last_seq : undefined;

        const waitItems: OptimisticUserMessage[] = [];
        const immediateLost: OptimisticUserMessage[] = [];
        for (const item of remainingUncertain) {
          if (isReplayPotentiallyIncomplete(item, replayEvents, latestEvents, knownLastSeq)) {
            waitItems.push(item);
          } else {
            immediateLost.push(item);
          }
        }

        if (immediateLost.length > 0) {
          retractLostItems(tid, immediateLost, latestEvents);
        }

        if (waitItems.length === 0) {
          await syncSub.unsubscribe().catch(() => {});
          continue;
        }

        const hasExplicitSignal = waitItems.some(item =>
          hasExplicitIncompleteReplaySignal(item, replayEvents, latestEvents, knownLastSeq),
        );
        const quietWindowMs = hasExplicitSignal ? RECONNECT_ACTIVE_REPLAY_QUIET_MS : RECONNECT_REPLAY_QUIET_MS;

        // Keep syncSub alive until trailing replay notifications arrive or a quiet boundary elapses.
        const trackedIds = new Set(waitItems.map(item => item.id));
        let lastSeenCount = latestEvents.length;
        let lastSeenSeq = latestEvents.at(-1)?.seq ?? -1;
        let settled = false;
        let quietTimer: ReturnType<typeof setTimeout> | null = null;

        const finishWait = (retractRemaining: boolean) => {
          if (settled) return;
          settled = true;
          if (quietTimer !== null) {
            clearTimeout(quietTimer);
            quietTimer = null;
          }
          pendingReconnectQuietRef.current.delete(tid);
          if (retractRemaining && !cancelled) {
            gateway.flushPendingThreadEvents(tid);
            const finalEvents = gateway.getThreadEventsSnapshot(tid);
            const finalReconciled = reconcileOptimisticWithEvents(optimisticMessagesRef.current, { [tid]: finalEvents });
            const stillLost = finalReconciled.filter(
              item =>
                trackedIds.has(item.id) &&
                item.bucketKey === tid &&
                item.uncertainDisconnect &&
                item.disconnectReconnectEpoch !== gateway.reconnectEpoch,
            );
            retractLostItems(tid, stillLost, finalEvents);
          }
          void syncSub.unsubscribe().catch(() => {});
        };

        const armQuietTimer = () => {
          if (quietTimer !== null) clearTimeout(quietTimer);
          quietTimer = setTimeout(() => finishWait(true), quietWindowMs);
        };

        const onThreadActivity = () => {
          if (settled || cancelled) return;
          const currentEvents = gateway.getThreadEventsSnapshot(tid);
          const nextCount = currentEvents.length;
          const nextSeq = currentEvents.at(-1)?.seq ?? -1;
          const stillPending = optimisticMessagesRef.current.some(item => trackedIds.has(item.id));
          if (!stillPending) {
            finishWait(false);
            return;
          }
          if (nextCount !== lastSeenCount || nextSeq !== lastSeenSeq) {
            lastSeenCount = nextCount;
            lastSeenSeq = nextSeq;
            armQuietTimer();
          }
        };

        pendingReconnectQuietRef.current.set(tid, onThreadActivity);
        activeCleanups.push(() => finishWait(false));
        armQuietTimer();
      }
    })();

    return () => {
      cancelled = true;
      for (const cleanup of activeCleanups) cleanup();
    };
  }, [state, gateway.reconnectEpoch, client]);
  const switched = events.findLast(handoffTargetChanged);
  useEffect(() => {
    if (!switched) return;
    const controller = new AbortController();
    const { signal } = controller;
    void client.threadList().then(async rows => {
      const target = rows.find(t => t.thread_id === id);
      if (signal.aborted || !target) return;
      gateway.setThreads(current => current.map(t => t.thread_id === id ? target : t));
      if (snapshot?.node_id !== target.origin_node_id) {
        gateway.setDesiredNode(target.origin_node_id);
        await gateway.loadNode(target.origin_node_id, signal);
      }
    }).catch(error => { if (!signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [id, switched]);
  const last = events.at(-1);
  const reviewThread = thread ?? (terminal && threads.find(t =>
    t.origin_node_id === terminal.origin_node_id && t.workspace_path === terminal.cwd));
  const turn = reviewThread && gateway.events[reviewThread.thread_id]?.findLast(event =>
    event.event_kind !== "model_changed" && event.event_kind !== "rolled_back");
  const active = turnActive(last);
  const scroll = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useEffect(() => {
    if (pinned.current && scroll.current) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
      setAtBottom(true);
    }
  }, [last, page, activeOptimistic.length, gateway.inboxAlerts]);

  function scrollToBottom() {
    pinned.current = true;
    setAtBottom(true);
    const view = scroll.current;
    if (view) {
      if (typeof view.scrollTo === "function") view.scrollTo({ top: view.scrollHeight, behavior: "smooth" });
      else view.scrollTop = view.scrollHeight;
    }
  }

  function title(t: ThreadSummary) {
    const prompt = gateway.events[t.thread_id]?.find(event => event.event_kind === "user_message");
    return prompt ? eventText(prompt) : adapterDisplayName(t.adapter, { compact: true }) + " · " + t.thread_id.slice(0, 8);
  }

  function activate(
    session: string | PtySessionSummary,
    subHandle?: ActiveSubHandle,
    activeController?: AbortController,
    threadSummary?: ThreadSummary,
  ) {
    const key = typeof session === "string" ? session : terminalKey(session);
    const pty = typeof session !== "string" ? session
      : key.startsWith("pty/") ? terminalForTab(terminalsRef.current, { id: key }) : undefined;
    if (idRef.current) gateway.flushPendingThreadEvents(idRef.current);
    const previous = activeSubRef.current;
    if (previous && previous.token !== subHandle?.token) {
      clearHandleTailSync(previous);
      previous.unsubscribe().catch(error => gateway.setError(error.message));
      if (previous.threadId !== subHandle?.threadId) {
        setThreadSubRecord(previous.threadId, null);
      }
      if (activeSubControllerRef.current && activeSubControllerRef.current !== activeController) {
        activeSubControllerRef.current.abort();
        activeSubControllerRef.current = null;
      }
    }
    if (activeController) {
      activeSubControllerRef.current = activeController;
    } else if (!subHandle) {
      activeSubControllerRef.current?.abort();
      activeSubControllerRef.current = null;
    }
    activeSubRef.current = subHandle ?? null;
    syncActiveSubState(subHandle ?? null);
    gateway.setActiveQueueThread(key && !key.startsWith("pty/") ? key : "", chatNavEpochRef.current);
    const resolvedActiveThread =
      key && !key.startsWith("pty/")
        ? (threadSummary ?? threadsRef.current.find(t => t.thread_id === key))
        : undefined;
    if (pty) gateway.setDesiredNode(pty.origin_node_id);
    else if (resolvedActiveThread) gateway.setDesiredNode(resolvedActiveThread.origin_node_id);
    pinned.current = true;
    setAtBottom(true);
    if (key) {
      if (!openIdsRef.current.includes(key)) {
        openIdsRef.current = [...openIdsRef.current, key];
      }
      setOpenIds(ids => ids.includes(key) ? ids : [...ids, key]);
      if (pty) {
        const wsId = resolveWorkspaceForTerminal(pty, activeMountsRef.current);
        setActiveWorkspaceId(wsId);
        updateWorkspaceTabs(cur =>
          openTerminalTab(cur, wsId, pty.pty_id, pty.title, undefined, { nodeId: pty.origin_node_id }),
        );
      } else if (resolvedActiveThread) {
        const wsId = resolveWorkspaceForThread(resolvedActiveThread, activeMountsRef.current);
        setActiveWorkspaceId(wsId);
        updateWorkspaceTabs(cur =>
          openChatTab(cur, wsId, resolvedActiveThread.thread_id, undefined, {
            activate: true,
            nodeId: resolvedActiveThread.origin_node_id,
          }),
        );
      }
    }
    if (key) {
      clearDrawerKeysEverywhere(new Set([key]));
    }
    setFile(undefined);
    pageRef.current = "studio";
    setPage("studio");
    idRef.current = key;
    setId(key);
    if (key.startsWith("pty/")) setTab("diff");
  }

  // Only a live terminal reported by its owning daemon can restore a fresh screen.
  const restored = useRef(false);
  useEffect(() => {
    if (!local) return;
    const key = "hitch.terminal." + local.node_id;
    if (!restored.current && !id) {
      const saved = sessionStorage.getItem(key);
      if (saved) {
        const previous = terminals.find(t => t.running && JSON.stringify([t.origin_node_id, t.pty_id]) === saved);
        if (!previous) return;
        if (page === "studio") activate(previous);
        restored.current = true;
        return;
      }
    }
    restored.current = true;
    if (terminal && remoteId) sessionStorage.setItem(key, JSON.stringify([remoteId, terminal.pty_id]));
    else sessionStorage.removeItem(key);
  }, [id, terminal, terminals, local, remoteId]);

  function cleanupDraftKeyState(key: string) {
    if (!key) return;
    clearDraftNow(key);
    clearDraftWorkspaceForKey(key);
    clearPermissionDraftForKey(key);
  }

  function openDraftTabInWorkspace(targetWorkspaceId: string, preferredAdapter?: string) {
    const mount =
      targetWorkspaceId === HOME_WORKSPACE_ID
        ? undefined
        : activeMountsRef.current.find(m => m.mount_id === targetWorkspaceId);
    if (targetWorkspaceId !== HOME_WORKSPACE_ID && !mount) return;
    const newDraftKey = allocateDraftKey(targetWorkspaceId);

    const currentNodeId = snapshotRef.current?.node_id ?? local?.node_id ?? "";
    const targetNodeId = mount?.node_id ?? homeCreationNodeId();

    if (!targetNodeId || targetNodeId === currentNodeId) {
      setActiveWorkspaceId(targetWorkspaceId);
      updateWorkspaceTabs(cur =>
        openDraftChatTab(cur, targetWorkspaceId, newDraftKey, {
          preferredAdapter,
        }),
      );
      bumpChatNavEpoch();
      activate("");
      return;
    }

    // Remote draft: commit workspace/tab/active state atomically ONLY after node load succeeds.
    setError("");
    bumpChatNavEpoch();
    const capturedEpoch = chatNavEpochRef.current;
    const controller = new AbortController();
    const switchToken = ++nextColdSwitchTokenRef.current;
    coldSwitchControllerRef.current = controller;
    setPendingSwitchState({
      token: switchToken,
      epoch: capturedEpoch,
      targetId: newDraftKey,
      lockComposer: true,
    });
    void (async () => {
      try {
        const prepared = await gateway.prepareNodeLoad(targetNodeId, controller.signal);
        if (chatNavEpochRef.current !== capturedEpoch || controller.signal.aborted) {
          controller.abort();
          return;
        }
        const committed = prepared.commit();
        if (committed && prepared.node.node_id === targetNodeId) {
          snapshotRef.current = prepared.node;
        }
        if (!committed && gateway.getCommittedNodeId() !== targetNodeId) {
          throw new Error("目标节点状态加载失败，无法在该工作区新建对话");
        }
        gateway.setDesiredNode(targetNodeId);
        setActiveWorkspaceId(targetWorkspaceId);
        updateWorkspaceTabs(cur =>
          openDraftChatTab(cur, targetWorkspaceId, newDraftKey, {
            preferredAdapter,
          }),
        );
        activate("");
      } catch (err) {
        if (chatNavEpochRef.current !== capturedEpoch || controller.signal.aborted) return;
        gateway.setError((err as Error)?.message || String(err));
      } finally {
        if (coldSwitchControllerRef.current === controller) {
          coldSwitchControllerRef.current = null;
        }
        if (pendingSwitchRef.current?.token === switchToken) {
          setPendingSwitchState(null);
        }
      }
    })();
  }

  function startNewDraft() {
    openDraftTabInWorkspace(activeWorkspaceIdRef.current);
  }

  async function selectThread(
    next: ThreadSummary,
    { initialPrompt, forceColdSync, onNodeSnapshot, expectedTab }: {
      initialPrompt?: { canActivate: () => boolean; prepareModel?: () => Promise<void> };
      forceColdSync?: boolean;
      onNodeSnapshot?: (node: NodeSettingsSnapshot) => void;
      expectedTab?: { workspaceId: string; instanceKey: string };
    } = {},
  ): Promise<boolean> {
    if (gateway.isThreadDeleted(next.thread_id)) return false;
    if (!isWorkspaceThread(next)) {
      startNewDraft();
      return false;
    }
    if (idRef.current) gateway.flushPendingThreadEvents(idRef.current);
    const capturedNavEpoch = chatNavEpochRef.current;
    const capturedReconnectEpoch = reconnectEpochRef.current;
    const isExpectedTabStillOpen = () => {
      if (!expectedTab) return true;
      const wsState = getWorkspaceTabState(workspaceTabsByIdRef.current, expectedTab.workspaceId);
      return wsState.tabs.some(t => getWorkspaceTabInstanceKey(t) === expectedTab.instanceKey);
    };
    const isStillCurrent = () =>
      (initialPrompt ? initialPrompt.canActivate() : chatNavEpochRef.current === capturedNavEpoch) &&
      !gateway.isThreadDeleted(next.thread_id) && isExpectedTabStillOpen();

    const hasCachedHistory = !forceColdSync && !initialPrompt && gateway.getThreadEventsSnapshot(next.thread_id).length > 0;
    const needsNodeLoad =
      next.origin_node_id !== snapshotRef.current?.node_id ||
      (gateway.getCommittedNodeId() !== "" && gateway.getCommittedNodeId() !== next.origin_node_id);

    if (hasCachedHistory) {
      if (!isExpectedTabStillOpen()) return false;
      const controller = new AbortController();
      void gateway.loadThreadQueue(next.thread_id, controller.signal, {
        silentIfInactive: true,
        navEpoch: capturedNavEpoch,
        isStillCurrent: () => chatNavEpochRef.current === capturedNavEpoch,
      });
      const localMaxSeq = maxEventSeq(gateway.getThreadEventsSnapshot(next.thread_id));
      const subscription = client.threadSubscribe({ thread_id: next.thread_id, after_seq: localMaxSeq });
      const nodePromise = needsNodeLoad
        ? gateway.prepareNodeLoad(next.origin_node_id, controller.signal)
        : Promise.resolve(null);

      setPendingSwitchState(null);
      gateway.setDesiredNode(next.origin_node_id);
      const subToken = ++nextSubTokenRef.current;
      const handle: ActiveSubHandle = {
        token: subToken,
        threadId: next.thread_id,
        unsubscribe: subscription.unsubscribe,
        status: "syncing",
        connectEpoch: capturedReconnectEpoch,
      };
      activate(next.thread_id, handle, controller, next);
      void Promise.all([subscription, nodePromise]).then(
        async ([replayEvents, preparedNode]) => {
          if (activeSubRef.current?.token !== subToken || controller.signal.aborted) {
            controller.abort();
            void subscription.unsubscribe().catch(() => {});
            return;
          }
          try {
            const committed = await ensureNodeCommitted(
              next.origin_node_id,
              preparedNode,
              controller.signal,
              () => activeSubRef.current?.token === subToken,
            );
            if (activeSubRef.current?.token !== subToken || controller.signal.aborted || !isExpectedTabStillOpen()) {
              void subscription.unsubscribe().catch(() => {});
              return;
            }
            if (!committed) {
              handle.status = "error";
              updateActiveSubState({ threadId: next.thread_id, status: "error", error: "目标设备状态同步失败，请点击会话重试" });
              gateway.setError("目标设备状态同步失败，请点击会话重试");
              return;
            }
            onNodeSnapshot?.(committed);
            if (activeSubControllerRef.current === controller) {
              activeSubControllerRef.current = null;
            }
            finalizeActiveSubAfterReplay(handle, replayEvents, capturedReconnectEpoch);
          } catch (retryErr) {
            if (activeSubRef.current?.token !== subToken || controller.signal.aborted) return;
            if (isUncertainDisconnectError(retryErr, client.state)) {
              invalidateHandleForDisconnect(handle);
              return;
            }
            handle.status = "error";
            const msg = (retryErr as Error)?.message || String(retryErr);
            updateActiveSubState({ threadId: next.thread_id, status: "error", error: msg });
            gateway.setError(msg);
          }
        },
        error => {
          controller.abort();
          if (activeSubControllerRef.current === controller) {
            activeSubControllerRef.current = null;
          }
          if (activeSubRef.current?.token !== subToken) {
            void subscription.unsubscribe().catch(() => {});
            return;
          }
          if (isUncertainDisconnectError(error, client.state)) {
            // Keep the subscription registered so HitchRpcClient auto-resubscribes on reconnect.
            invalidateHandleForDisconnect(handle);
            return;
          }
          void subscription.unsubscribe().catch(() => {});
          handle.status = "error";
          const msg = (error as Error)?.message || String(error);
          updateActiveSubState({ threadId: next.thread_id, status: "error", error: msg });
          gateway.setError(msg);
        },
      );
      return true;
    }

    // Cold switch initiated by navigation: lock submit actions for this epoch until both subscribe and node load commit atomically.
    const trackColdSwitchLock = !initialPrompt;
    const coldController = new AbortController();
    const coldToken = ++nextColdSwitchTokenRef.current;
    if (trackColdSwitchLock) {
      coldSwitchControllerRef.current?.abort();
      coldSwitchControllerRef.current = coldController;
      setPendingSwitchState({
        token: coldToken,
        epoch: capturedNavEpoch,
        targetId: next.thread_id,
        ...(expectedTab
          ? { targetInstanceKey: expectedTab.instanceKey, workspaceId: expectedTab.workspaceId }
          : {}),
      });
      void gateway.loadThreadQueue(next.thread_id, coldController.signal, {
        silentIfInactive: true,
        deferUntilActive: true,
        navEpoch: capturedNavEpoch,
        isStillCurrent,
      });
    }
    const subscription = client.threadSubscribe({ thread_id: next.thread_id, after_seq: 0 });
    let subscriptionReleased = false;
    const releaseSubscription = () => {
      if (subscriptionReleased) return Promise.resolve();
      subscriptionReleased = true;
      return subscription.unsubscribe().catch(() => {});
    };
    const onColdAbort = () => {
      void releaseSubscription();
    };
    const nodePromise = needsNodeLoad
      ? gateway.prepareNodeLoad(next.origin_node_id, coldController.signal)
      : Promise.resolve(null);

    try {
      const [replayEvents, preparedNode] = await Promise.all([subscription, nodePromise]);
      // Keep typing in the original draft until the last pre-prompt RPC settles.
      if (initialPrompt?.prepareModel && !gateway.isThreadDeleted(next.thread_id)) await initialPrompt.prepareModel();
      if (!isStillCurrent() || coldController.signal.aborted) {
        coldController.abort();
        gateway.clearDeferredQueueError({ threadId: next.thread_id, navEpoch: capturedNavEpoch });
        await releaseSubscription();
        return false;
      }
      // Subscription has settled; if cancelled during node-commit retries, release it immediately.
      coldController.signal.addEventListener("abort", onColdAbort, { once: true });
      const committed = await ensureNodeCommitted(
        next.origin_node_id,
        preparedNode,
        coldController.signal,
        isStillCurrent,
      );
      if (!isStillCurrent() || coldController.signal.aborted) {
        coldController.abort();
        gateway.clearDeferredQueueError({ threadId: next.thread_id, navEpoch: capturedNavEpoch });
        await releaseSubscription();
        return false;
      }
      if (!committed) {
        gateway.clearDeferredQueueError({ threadId: next.thread_id, navEpoch: capturedNavEpoch });
        await releaseSubscription();
        throw new Error("目标设备状态同步失败，请重试");
      }
      onNodeSnapshot?.(committed);
      coldController.signal.removeEventListener("abort", onColdAbort);
      gateway.setDesiredNode(next.origin_node_id);
      const handle: ActiveSubHandle = {
        token: ++nextSubTokenRef.current,
        threadId: next.thread_id,
        unsubscribe: subscription.unsubscribe,
        status: "syncing",
        connectEpoch: capturedReconnectEpoch,
      };
      activate(next.thread_id, handle, undefined, next);
      finalizeActiveSubAfterReplay(handle, replayEvents, capturedReconnectEpoch);
      return true;
    } catch (error) {
      coldController.abort();
      gateway.clearDeferredQueueError({ threadId: next.thread_id, navEpoch: capturedNavEpoch });
      await releaseSubscription();
      if (!initialPrompt && !isStillCurrent()) return false;
      throw error;
    } finally {
      coldController.signal.removeEventListener("abort", onColdAbort);
      if (coldSwitchControllerRef.current === coldController) {
        coldSwitchControllerRef.current = null;
      }
      if (trackColdSwitchLock && pendingSwitchRef.current?.token === coldToken) {
        setPendingSwitchState(null);
      }
    }
  }

  function detachActiveSubForCommit(targetThreadId: string) {
    if (idRef.current) gateway.flushPendingThreadEvents(idRef.current);
    const previous = activeSubRef.current;
    if (previous) {
      clearHandleTailSync(previous);
      previous.unsubscribe().catch(error => gateway.setError(error.message));
      if (previous.threadId !== targetThreadId) {
        setThreadSubRecord(previous.threadId, null);
      }
    }
    activeSubControllerRef.current?.abort();
    activeSubControllerRef.current = null;
    activeSubRef.current = null;
    updateActiveSubState(targetThreadId ? { threadId: targetThreadId, status: "syncing" } : null);
    gateway.setActiveQueueThread(targetThreadId, chatNavEpochRef.current);
    setFile(undefined);
    if (targetThreadId) {
      pageRef.current = "studio";
      setPage("studio");
    }
    idRef.current = targetThreadId;
    setId(targetThreadId);
  }

  function markTabSubscribeErrorIfStillUnready(threadId: string, reason: string) {
    const sub = activeSubRef.current;
    if (sub && sub.threadId === threadId && sub.status === "ready" && idRef.current === threadId) {
      return;
    }
    if (
      sub &&
      sub.threadId === threadId &&
      sub.status === "syncing" &&
      activeSubControllerRef.current &&
      !activeSubControllerRef.current.signal.aborted
    ) {
      return;
    }
    if (
      pendingSwitchRef.current &&
      pendingSwitchRef.current.targetId === threadId &&
      pendingSwitchRef.current.epoch === chatNavEpochRef.current
    ) {
      return;
    }
    const curWsId = activeWorkspaceIdRef.current;
    const curWsState = getWorkspaceTabState(workspaceTabsByIdRef.current, curWsId);
    const curTab = curWsState.tabs.find(t => t.id === curWsState.activeTabId) ?? null;
    if (!curTab || curTab.kind !== "chat" || curTab.threadId !== threadId) return;
    setThreadSubRecord(threadId, { status: "error", error: reason });
    if (pageRef.current === "studio" || idRef.current === threadId) {
      setActiveSubState({ threadId, status: "error", error: reason });
    }
  }

  function markUnreadyActiveTabErrorAfterFailedSwitch(reason?: string) {
    const curWsId = activeWorkspaceIdRef.current;
    const curWsState = getWorkspaceTabState(workspaceTabsByIdRef.current, curWsId);
    const curTab = curWsState.tabs.find(t => t.id === curWsState.activeTabId) ?? null;
    if (!curTab || curTab.kind !== "chat" || !curTab.threadId) return;
    const activeThreadId = curTab.threadId;
    const sub = activeSubRef.current;
    if (sub && sub.threadId === activeThreadId && sub.status === "ready" && idRef.current === activeThreadId) {
      return;
    }
    if (
      sub &&
      sub.threadId === activeThreadId &&
      sub.status === "syncing" &&
      activeSubControllerRef.current &&
      !activeSubControllerRef.current.signal.aborted
    ) {
      return;
    }
    updateActiveSubState({
      threadId: activeThreadId,
      status: "error",
      error: reason ? `切换失败且当前会话未完成订阅（${reason}），请重试加载` : "当前会话订阅已中断，请点击重试加载",
    });
  }

  function activateChatTab(
    chat: ThreadSummary,
    opts?: {
      workspaceId?: string;
      mode?: "switch" | "commit";
      expectedTab?: { workspaceId: string; instanceKey: string };
    },
  ) {
    const mode = opts?.mode ?? (idRef.current === chat.thread_id ? "commit" : "switch");
    const resolvedWsId = opts?.workspaceId && isSafeWorkspaceKey(opts.workspaceId)
      ? opts.workspaceId
      : resolveWorkspaceForThread(chat, activeMountsRef.current);
    const alreadyReady =
      idRef.current === chat.thread_id &&
      activeSubRef.current?.threadId === chat.thread_id &&
      activeSubRef.current.status === "ready";
    if (alreadyReady) {
      if (pendingSwitchRef.current || coldSwitchControllerRef.current) {
        bumpChatNavEpoch();
      }
      setActiveWorkspaceId(resolvedWsId);
      updateWorkspaceTabs(cur =>
        openChatTab(cur, resolvedWsId, chat.thread_id, undefined, {
          activate: true,
          nodeId: chat.origin_node_id,
        }),
      );
      pageRef.current = "studio";
      setPage("studio");
      return;
    }

    bumpChatNavEpoch();
    const capturedEpoch = chatNavEpochRef.current;
    setError("");

    if (mode === "commit") {
      // No valid rollback target: commit tab & id immediately, detach prior subscription, lock Composer/approvals until ready.
      setActiveWorkspaceId(resolvedWsId);
      updateWorkspaceTabs(cur =>
        openChatTab(cur, resolvedWsId, chat.thread_id, undefined, {
          activate: true,
          nodeId: chat.origin_node_id,
        }),
      );
      const committedWsState = getWorkspaceTabState(workspaceTabsByIdRef.current, resolvedWsId);
      const committedTab = committedWsState.tabs.find(t => t.kind === "chat" && t.threadId === chat.thread_id);
      const commitExpectedTab =
        opts?.expectedTab ??
        (committedTab ? { workspaceId: resolvedWsId, instanceKey: getWorkspaceTabInstanceKey(committedTab) } : undefined);
      detachActiveSubForCommit(chat.thread_id);
      void selectThread(chat, { expectedTab: commitExpectedTab }).then(
        activated => {
          if (activated) return;
          markTabSubscribeErrorIfStillUnready(chat.thread_id, "当前会话订阅已中断，请点击重试加载");
        },
        error => {
          const msg = (error as Error)?.message || String(error);
          if (chatNavEpochRef.current === capturedEpoch) {
            gateway.setError(msg);
          }
          markTabSubscribeErrorIfStillUnready(chat.thread_id, msg);
        },
      );
      return;
    }

    // Switch mode: do NOT mutate workspace/tab selection until subscribe + node load commit atomically.
    void selectThread(chat, { expectedTab: opts?.expectedTab }).catch(error => {
      if (chatNavEpochRef.current === capturedEpoch) {
        const msg = (error as Error)?.message || String(error);
        gateway.setError(msg);
        markUnreadyActiveTabErrorAfterFailedSwitch(msg);
      }
    });
  }

  function openThreadFromUi(chat: ThreadSummary) {
    activateChatTab(chat, { mode: "switch" });
  }

  function startTransfer(session: Session, title: string) {
    if (local) setTransfer({ session, title, targetId: session.origin_node_id, controller: local.node_id });
  }

  function conflictingTerminalTab(pty: PtySessionSummary) {
    // The binary PTY stream is keyed by ID alone, so two owners cannot attach at once.
    return Object.values(workspaceTabsByIdRef.current).some(ws =>
      ws.tabs.some(t => t.id === terminalKey(pty) && t.nodeId !== pty.origin_node_id));
  }

  async function openEndpoint(peer: Endpoint, epoch: number) {
    const { origin_node_id } = peer;
    const current = () => epoch === chatNavEpochRef.current && pageRef.current === page &&
      approvalsOpenRef.current === approvalsOpen && activeWorkspaceIdRef.current === activeWorkspaceId &&
      transferRef.current?.session === transfer?.session;
    const online = () => stateRef.current === "connected" && onlineNodeIdsRef.current.has(origin_node_id);
    if (!current()) return;
    if (!online()) throw new Error("设备离线，请重新连接后打开。");
    const next = peer.kind === "chat"
      ? (await client.threadList()).find(t => matches(t, peer))
      : (await client.ptyList({ target_node_id: origin_node_id })).find(t => matches(t, peer));
    if (!current()) return;
    if (!online()) throw new Error("设备离线，请重新连接后打开。");
    const name = peer.kind === "chat" ? "对话" : "终端";
    if (peer.kind === "chat" ? gateway.isThreadDeleted(peer.thread_id, origin_node_id) : gateway.isPtyRemoved(peer)) {
      throw new Error(name + "已删除。");
    }
    // A mesh timeout can omit a peer from a successful list response.
    if (!next || ("thread_id" in next && !isWorkspaceThread(next))) {
      throw new Error("暂时无法确认" + name + "，请检查设备连接和权限后重试。");
    }
    if ("thread_id" in next) {
      if (transfer || !threadsRef.current.some(t => matches(t, peer))) {
        gateway.recordCreatedThread(next);
        threadsRef.current = gateway.getThreadsSnapshot();
      }
      if (!await selectThread(next, { forceColdSync: true })) return;
    } else {
      if (conflictingTerminalTab(next)) throw new Error("已有同 ID 的其他设备终端，请先关闭其标签。");
      if (transfer || !terminalsRef.current.some(t => matches(t, peer))) {
        gateway.setTerminals(rows => {
          terminalsRef.current = [next, ...rows.filter(t => !matches(t, peer))];
          return terminalsRef.current;
        });
      }
      activate(next);
    }
    if (transfer) setTransfer(undefined);
  }

  function followHandoff(peer: Endpoint) {
    bumpChatNavEpoch();
    const epoch = chatNavEpochRef.current;
    setError("");
    void openEndpoint(peer, epoch).catch(cause => {
      if (epoch !== chatNavEpochRef.current) return;
      const { code, message } = cause as Error & { code?: number };
      if (code === 403 || code === 404) setDeniedPeers(prev => new Set(prev).add(endpointKey(peer)));
      else setError(message);
    });
  }

  function openHandoffForThread(targetThread: ThreadSummary) {
    const token = ++handoffReqTokenRef.current;
    setError("");
    setPendingHandoff(undefined);
    const currentSnapshot = snapshotRef.current;
    const isAlreadyReady =
      targetThread.thread_id === idRef.current &&
      Boolean(currentSnapshot && currentSnapshot.node_id === targetThread.origin_node_id) &&
      (!activeSubRef.current || (activeSubRef.current.threadId === targetThread.thread_id && activeSubRef.current.status !== "error"));

    if (isAlreadyReady && currentSnapshot) {
      setHandoffTarget({
        threadId: targetThread.thread_id,
        status: "ready",
        nodeSnapshot: currentSnapshot,
      });
      return;
    }

    setHandoffTarget({
      threadId: targetThread.thread_id,
      status: "loading",
    });
    bumpChatNavEpoch();
    let resolvedSnapshot: NodeSettingsSnapshot | undefined;
    void selectThread(targetThread, { forceColdSync: true, onNodeSnapshot: node => { resolvedSnapshot = node; } }).then(
      ok => {
        if (handoffReqTokenRef.current !== token) return;
        if (!ok) {
          const msg = "目标会话切换已取消，无法执行移交";
          setError(msg);
          setHandoffTarget({ threadId: targetThread.thread_id, status: "error", error: msg });
          return;
        }
        const latestSnapshot =
          (resolvedSnapshot?.node_id === targetThread.origin_node_id ? resolvedSnapshot : undefined) ??
          (snapshotRef.current?.node_id === targetThread.origin_node_id ? snapshotRef.current : undefined);
        if (!latestSnapshot) {
          const msg = "目标会话所属设备状态未就绪，无法执行移交";
          setError(msg);
          setHandoffTarget({ threadId: targetThread.thread_id, status: "error", error: msg });
          return;
        }
        setHandoffTarget({
          threadId: targetThread.thread_id,
          status: "ready",
          nodeSnapshot: latestSnapshot,
        });
      },
      cause => {
        if (handoffReqTokenRef.current !== token) return;
        const detail = cause instanceof Error ? cause.message : String(cause);
        const msg = "目标会话加载失败，无法移交 · " + detail;
        setError(msg);
        setHandoffTarget({ threadId: targetThread.thread_id, status: "error", error: msg });
      },
    );
  }

  async function openHandoff(result: ThreadHandoffResult) {
    bumpChatNavEpoch();
    const capturedEpoch = chatNavEpochRef.current;
    const rows = await client.threadList();
    if (chatNavEpochRef.current !== capturedEpoch) return;
    const next = rows.find(t => t.thread_id === result.to_thread_id);
    if (!next || gateway.isThreadDeleted(next.thread_id)) throw new Error("接力会话已创建，正在等待目标线程可用");
    // P0-2: Publish target thread into threads state/ref BEFORE activating so tabs, activeTabId, id, and draftKey update atomically.
    threadsRef.current = [next, ...threadsRef.current.filter(t => t.thread_id !== next.thread_id)];
    gateway.setThreads(current => [next, ...current.filter(t => t.thread_id !== next.thread_id)]);
    const activated = await selectThread(next);
    if (!activated) return;
    setPendingHandoff(undefined);
    setHandoffTarget(null);
  }

  function select(key: string) {
    if (id === key) {
      pageRef.current = "studio";
      setPage("studio");
      if (pendingSwitchRef.current || coldSwitchControllerRef.current) {
        bumpChatNavEpoch();
      }
      const activeSub = activeSubRef.current;
      if ((activeSub && activeSub.threadId === key && activeSub.status === "error") || (activeSubState?.threadId === key && activeSubState.status === "error")) {
        const chat = threads.find(t => t.thread_id === key);
        if (chat) {
          activateChatTab(chat, { mode: "commit" });
        }
      }
      return;
    }
    const chat = threads.find(t => t.thread_id === key);
    if (chat) {
      activateChatTab(chat, { mode: "switch" });
    } else {
      bumpChatNavEpoch();
      activate(key);
    }
  }

  function ensureNodeLoadedForWorkspace(targetNodeId: string) {
    const currentNodeId = snapshotRef.current?.node_id ?? local?.node_id ?? "";
    if (!targetNodeId || targetNodeId === currentNodeId) {
      setWorkspaceNodeSyncError("");
      return;
    }
    setError("");
    setWorkspaceNodeSyncError("");
    bumpChatNavEpoch();
    const capturedEpoch = chatNavEpochRef.current;
    const controller = new AbortController();
    const switchToken = ++nextColdSwitchTokenRef.current;
    coldSwitchControllerRef.current = controller;
    setPendingSwitchState({
      token: switchToken,
      epoch: capturedEpoch,
      targetId: "",
      lockComposer: true,
    });
    void (async () => {
      try {
        const prepared = await gateway.prepareNodeLoad(targetNodeId, controller.signal);
        if (chatNavEpochRef.current !== capturedEpoch || controller.signal.aborted) {
          controller.abort();
          return;
        }
        const committed = prepared.commit();
        if (committed && prepared.node.node_id === targetNodeId) {
          snapshotRef.current = prepared.node;
          setWorkspaceNodeSyncError("");
        } else if (gateway.getCommittedNodeId() !== targetNodeId) {
          throw new Error("目标远端设备状态同步失败，请重试");
        }
        gateway.setDesiredNode(targetNodeId);
      } catch (err) {
        if (chatNavEpochRef.current !== capturedEpoch || controller.signal.aborted) return;
        const msg = (err as Error)?.message || String(err);
        setWorkspaceNodeSyncError(msg);
        gateway.setError(msg);
      } finally {
        if (coldSwitchControllerRef.current === controller) {
          coldSwitchControllerRef.current = null;
        }
        if (pendingSwitchRef.current?.token === switchToken) {
          setPendingSwitchState(null);
        }
      }
    })();
  }

  function activateWorkspaceTabItem(
    workspaceId: string,
    nextTab: WorkspaceTab | null,
    opts?: { mode?: "switch" | "commit" },
  ) {
    const safeWsId = isSafeWorkspaceKey(workspaceId) ? workspaceId : HOME_WORKSPACE_ID;
    const mount =
      safeWsId === HOME_WORKSPACE_ID
        ? undefined
        : activeMountsRef.current.find(m => m.mount_id === safeWsId);

    if (!nextTab) {
      setActiveWorkspaceId(safeWsId);
      updateWorkspaceTabs(cur => activateWorkspaceTab(cur, safeWsId, null));
      bumpChatNavEpoch();
      activate("");
      if (mount) {
        ensureNodeLoadedForWorkspace(mount.node_id);
      }
      return;
    }

    if (nextTab.kind === "terminal") {
      setActiveWorkspaceId(safeWsId);
      updateWorkspaceTabs(cur => activateWorkspaceTab(cur, safeWsId, nextTab.id));
      const pty = terminalForTab(terminalsRef.current, nextTab);
      if (pty) {
        bumpChatNavEpoch();
        activate(pty);
      } else {
        bumpChatNavEpoch();
        activate("");
      }
      return;
    }

    if (nextTab.threadId) {
      const chat = threadsRef.current.find(t => t.thread_id === nextTab.threadId);
      if (chat) {
        activateChatTab(chat, {
          workspaceId: safeWsId,
          mode: opts?.mode ?? "switch",
          expectedTab: { workspaceId: safeWsId, instanceKey: getWorkspaceTabInstanceKey(nextTab) },
        });
        return;
      }
      // Preserved remote/unavailable chat tab not in current thread.list: commit selection and lock send/approval.
      bumpChatNavEpoch();
      setActiveWorkspaceId(safeWsId);
      updateWorkspaceTabs(cur => activateWorkspaceTab(cur, safeWsId, nextTab.id));
      detachActiveSubForCommit(nextTab.threadId);
      updateActiveSubState({
        threadId: nextTab.threadId,
        status: "error",
        error: "该会话暂不可用，请重试加载",
      });
      return;
    }

    // Draft chat tab: if remote node needs loading, commit workspace/tab/active state atomically only after node load succeeds.
    const currentNodeId = snapshotRef.current?.node_id ?? local?.node_id ?? "";
    if (mount && mount.node_id !== currentNodeId) {
      setError("");
      bumpChatNavEpoch();
      const capturedEpoch = chatNavEpochRef.current;
      const controller = new AbortController();
      const switchToken = ++nextColdSwitchTokenRef.current;
      coldSwitchControllerRef.current = controller;
      setPendingSwitchState({
        token: switchToken,
        epoch: capturedEpoch,
        targetId: nextTab.id,
        lockComposer: true,
      });
      void (async () => {
        try {
          const prepared = await gateway.prepareNodeLoad(mount.node_id, controller.signal);
          if (chatNavEpochRef.current !== capturedEpoch || controller.signal.aborted) {
            controller.abort();
            return;
          }
          const committed = prepared.commit();
          if (committed && prepared.node.node_id === mount.node_id) {
            snapshotRef.current = prepared.node;
          }
          if (!committed && gateway.getCommittedNodeId() !== mount.node_id) {
            throw new Error("目标节点状态加载失败，无法切换至该远端草稿");
          }
          gateway.setDesiredNode(mount.node_id);
          setActiveWorkspaceId(safeWsId);
          updateWorkspaceTabs(cur => activateWorkspaceTab(cur, safeWsId, nextTab.id));
          activate("");
        } catch (err) {
          if (chatNavEpochRef.current !== capturedEpoch || controller.signal.aborted) return;
          const msg = (err as Error)?.message || String(err);
          gateway.setError(msg);
          markUnreadyActiveTabErrorAfterFailedSwitch(msg);
        } finally {
          if (coldSwitchControllerRef.current === controller) {
            coldSwitchControllerRef.current = null;
          }
          if (pendingSwitchRef.current?.token === switchToken) {
            setPendingSwitchState(null);
          }
        }
      })();
      return;
    }

    setActiveWorkspaceId(safeWsId);
    updateWorkspaceTabs(cur => activateWorkspaceTab(cur, safeWsId, nextTab.id));
    bumpChatNavEpoch();
    activate("");
  }

  function selectWorkspace(nextWorkspaceId: string) {
    const wsState = getWorkspaceTabState(workspaceTabsByIdRef.current, nextWorkspaceId);
    const targetTab =
      wsState.tabs.find(t => t.id === wsState.activeTabId) ?? wsState.tabs.at(-1) ?? null;
    activateWorkspaceTabItem(nextWorkspaceId, targetTab);
  }

  function selectTabInActiveWorkspace(tabId: string) {
    const wsId = activeWorkspaceIdRef.current;
    const wsState = getWorkspaceTabState(workspaceTabsByIdRef.current, wsId);
    const targetTab = wsState.tabs.find(t => t.id === tabId) ?? null;
    if (!targetTab) return;
    activateWorkspaceTabItem(wsId, targetTab);
  }

  function closeTabInActiveWorkspace(tabId: string, wsId = activeWorkspaceIdRef.current, viewOnly = false) {
    const wsState = getWorkspaceTabState(workspaceTabsByIdRef.current, wsId);
    const targetTab = wsState.tabs.find(t => t.id === tabId);
    if (!targetTab) return;

    if (!viewOnly && targetTab.kind === "terminal") {
      const pty = terminalForTab(terminalsRef.current, targetTab);
      if (pty) {
        closeTerminal(pty);
        return;
      }
    }

    if (targetTab.kind === "chat" && targetTab.threadId === null) {
      cleanupDraftKeyState(targetTab.draftKey ?? targetTab.id);
    }

    const targetInstanceKey = getWorkspaceTabInstanceKey(targetTab);
    const wasActive = wsId === activeWorkspaceIdRef.current && wsState.activeTabId === tabId;
    const nextStore = closeWorkspaceTab(workspaceTabsByIdRef.current, wsId, tabId);
    workspaceTabsByIdRef.current = nextStore;
    setWorkspaceTabsById(nextStore);
    writeWorkspaceTabsStore(nextStore);

    if (targetTab.kind === "chat" && targetTab.threadId) {
      clearThreadSubRecordIfNotOpenAnywhere(targetTab.threadId, nextStore);
    }

    clearDrawerKeysEverywhere(new Set([tabId]));
    setOpenIds(ids => ids.filter(other => other !== tabId));

    if (wasActive) {
      const nextWsState = getWorkspaceTabState(nextStore, wsId);
      const nextTab =
        nextWsState.tabs.find(t => t.id === nextWsState.activeTabId) ?? nextWsState.tabs.at(-1) ?? null;
      activateWorkspaceTabItem(wsId, nextTab, { mode: "commit" });
    } else if (
      pendingSwitchRef.current &&
      (pendingSwitchRef.current.targetId === tabId ||
        (targetTab.kind === "chat" && targetTab.threadId && pendingSwitchRef.current.targetId === targetTab.threadId) ||
        pendingSwitchRef.current.targetInstanceKey === targetInstanceKey)
    ) {
      bumpChatNavEpoch();
    }
  }

  function close(key: string) {
    const wsId = activeWorkspaceIdRef.current;
    const wsState = getWorkspaceTabState(workspaceTabsByIdRef.current, wsId);
    if (wsState.tabs.some(t => t.id === key)) {
      closeTabInActiveWorkspace(key);
      return;
    }
    const remaining = openIds.filter(other => other !== key);
    setOpenIds(remaining);
    clearDrawerKeysEverywhere(new Set([key]));
    if (key === id) {
      select(remaining.filter(other => other !== drawer).at(-1) ?? "");
    } else if (pendingSwitchRef.current?.targetId === key) {
      bumpChatNavEpoch();
    }
  }

  function closeSessionViews(session: RemovedSession) {
    const key = sessionKey(session);
    const wsId = activeWorkspaceIdRef.current;
    const current = workspaceTabsByIdRef.current;
    const shared = "pty_id" in session && terminalsRef.current.some(t =>
      t.pty_id === session.pty_id && t.origin_node_id !== session.origin_node_id);
    const next = removeSessionFromAllWorkspaces(current, session, gateway.getLocalNodeId() ?? local?.node_id, shared);
    if (shared && next === current) return;
    const wasActive = (!shared && idRef.current === key) ||
      (current[wsId]?.activeTabId === key && next[wsId]?.activeTabId !== key);
    if (next !== current) {
      workspaceTabsByIdRef.current = next;
      setWorkspaceTabsById(next);
      writeWorkspaceTabsStore(next);
    }
    if (!shared) clearDrawerKeysEverywhere(new Set([key]));
    if (!shared || !Object.values(next).some(ws => ws.tabs.some(t => t.id === key))) {
      openIdsRef.current = openIdsRef.current.filter(id => id !== key);
      setOpenIds(ids => ids.filter(id => id !== key));
    }
    if (wasActive && pageRef.current !== "studio") {
      bumpChatNavEpoch();
      detachActiveSubForCommit("");
    } else if (wasActive) {
      const ws = getWorkspaceTabState(next, wsId);
      const fallback = ws.tabs.find(t => t.id === ws.activeTabId) ?? null;
      activateWorkspaceTabItem(wsId, fallback, { mode: "commit" });
    } else if (pendingSwitchRef.current?.targetId === key) {
      bumpChatNavEpoch();
    }
  }

  const pendingThreadDeletes = useRef<ThreadDeletedNotification[]>([]);
  function applyRemoval(session: RemovedSession) {
    let shared = false;
    if ("pty_id" in session) {
      if (!gateway.forgetPty(session)) return;
      const id = session.pty_id;
      terminalsRef.current = terminalsRef.current.filter(t => t.pty_id !== id || t.origin_node_id !== session.origin_node_id);
      shared = terminalsRef.current.some(t => t.pty_id === id);
      if (!shared) {
        setRenamingTerminal(current => current?.ptyId === id ? null : current);
        updateSidebarPrefs(cur => ({
          ...cur,
          pinnedTerminalIds: cur.pinnedTerminalIds?.filter(key => key !== id),
          terminalCustomTitles: cur.terminalCustomTitles && ownDelete(cur.terminalCustomTitles, id),
          terminalColors: cur.terminalColors && ownDelete(cur.terminalColors, id),
        }));
      }
      const savedKey = "hitch.terminal." + local?.node_id;
      if (local && sessionStorage.getItem(savedKey) === JSON.stringify([session.origin_node_id, id])) {
        sessionStorage.removeItem(savedKey);
      }
    } else {
      // A reconnect can deliver deletes before /health identifies this controller.
      if (!gateway.getLocalNodeId()) {
        pendingThreadDeletes.current.push(session);
        return;
      }
      if (!gateway.forgetThread(session)) return;
      const id = session.thread_id;
      threadsRef.current = gateway.getThreadsSnapshot();
      setThreadSubRecord(id, null);
      cleanupDraftKeyState(id);
      clearPromptInFlight(id);
      updateOptimisticMessages(items => items.filter(item => item.bucketKey !== id));
      promptPermCommitSeqRef.current.delete(id);
      approvalGuardByThreadRef.current.delete(id);
      setApprovalFocus(cur => cur?.threadId === id ? undefined : cur);
      setReceipts(rows => rows.filter(r => r.thread_id !== id));
      for (const req of requests) {
        if (req.thread_id === id) setDrafts(rows => ownDelete(rows, req.request_id));
      }
      if (handoffTarget?.threadId === id) {
        handoffReqTokenRef.current++;
        setHandoffTarget(null);
      }
      setPendingHandoff(cur => cur?.to_thread_id === id || cur?.from_thread_id === id ? undefined : cur);
      setHandoffs(rows => Object.fromEntries(Object.entries(rows)
        .filter(([key, result]) => key !== id && result.from_thread_id !== id)));
      updateSidebarPrefs(cur => ({
        ...cur,
        pinnedThreadIds: cur.pinnedThreadIds?.filter(key => key !== id),
        unreadThreadIds: cur.unreadThreadIds?.filter(key => key !== id),
      }));
    }
    const key = sessionKey(session);
    setTransfer(cur => cur && sessionKey(cur.session) === key &&
      (!("pty_id" in session) || cur.session.origin_node_id === session.origin_node_id) ? undefined : cur);
    const removedReviewId = "pty_id" in session ? endpointKey(session) : key;
    setReviews(rows => ownDelete(rows, removedReviewId));
    setSent(current => current === removedReviewId ? "" : current);
    if (!shared) setContextMenu(null);
    setRemoval(cur => cur && sessionKey(cur.session) === key && cur.session.origin_node_id === session.origin_node_id ? null : cur);
    closeSessionViews(session);
  }

  const onRemoved = useEffectEvent(applyRemoval);
  useLayoutEffect(() => {
    if (local) for (const session of pendingThreadDeletes.current.splice(0)) onRemoved(session);
  }, [local]);
  useEffect(() => {
    const offThread = client.onThreadDeleted(onRemoved);
    const offPty = client.onPtyRemoved(onRemoved);
    return () => { offThread(); offPty(); };
  }, [client]);

  function closeTerminal(pty: PtySessionSummary) {
    if (!pty.running) {
      closeSessionViews(pty);
      return;
    }
    if (client.state !== "connected") {
      gateway.setError("连接已断开，无法关闭运行中的终端");
      return;
    }
    void run(async () => {
      await stopTerminal(pty);
      closeSessionViews(pty);
    });
  }

  async function stopTerminal(pty: PtySessionSummary) {
    const { origin_node_id, pty_id } = pty;
    const result = await client.ptyKill({ target_node_id: origin_node_id, pty_id });
    if (result?.pty_id !== pty_id || (result.exit_code !== null && !Number.isSafeInteger(result.exit_code))) {
      throw new Error("设备未确认停止该终端，请刷新后重试");
    }
    gateway.setTerminals(rows => rows.map(t => t.pty_id === pty_id && t.origin_node_id === origin_node_id
      ? { ...t, running: false, exit_code: result.exit_code ?? t.exit_code } : t));
  }

  async function killRunningTerminalsBatch(runningPtys: PtySessionSummary[]) {
    const results = await Promise.allSettled(
      runningPtys.map(other =>
        client.ptyKill({ target_node_id: other.origin_node_id, pty_id: other.pty_id }).then(() => other),
      ),
    );
    const succeeded: PtySessionSummary[] = [];
    const failedTabIds = new Set<string>();
    const errors: string[] = [];
    results.forEach((res, idx) => {
      if (res.status === "fulfilled") {
        succeeded.push(res.value);
      } else {
        const failedPty = runningPtys[idx];
        if (failedPty) failedTabIds.add(terminalKey(failedPty));
        errors.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
      }
    });
    return { succeeded, failedTabIds, errors };
  }

  function closeOtherTabs(keepKey: string) {
    const wsId = activeWorkspaceIdRef.current;
    const wsState = getWorkspaceTabState(workspaceTabsByIdRef.current, wsId);
    const keepTab = wsState.tabs.find(t => t.id === keepKey);
    if (!keepTab) return;
    const keepInstanceKey = getWorkspaceTabInstanceKey(keepTab);
    const otherTabs = wsState.tabs.filter(t => getWorkspaceTabInstanceKey(t) !== keepInstanceKey);
    if (!otherTabs.length) return;

    // P0-5 / P1-1: Capture exact snapshot of target tab instance keys, keep instance key, and navigation epoch at click time.
    const capturedNavEpoch = chatNavEpochRef.current;
    const targetsToClose = new Set(otherTabs.map(t => t.id));
    const targetInstanceKeys = new Set(otherTabs.map(t => getWorkspaceTabInstanceKey(t)));
    const mountNodeId =
      wsId === HOME_WORKSPACE_ID
        ? undefined
        : activeMountsRef.current.find(m => m.mount_id === wsId)?.node_id;

    const closingPtys = new Map<string, PtySessionSummary>();
    const runningPtys: PtySessionSummary[] = [];
    const runningTabIds = new Set<string>();
    const unconfirmedTabIds = new Set<string>();
    const unconfirmedErrors: string[] = [];

    for (const tab of otherTabs) {
      if (tab.kind !== "terminal") continue;
      const pty = terminalForTab(terminalsRef.current, tab);
      if (pty) {
        closingPtys.set(tab.id, pty);
        if (pty.running) {
          runningPtys.push(pty);
          runningTabIds.add(tab.id);
        }
        continue;
      }
      // P1-6: Never silently drop unconfirmed or offline remote terminal tabs.
      const tabNodeId = tab.nodeId ?? mountNodeId;
      const confirmedDead = Boolean(tabNodeId && gateway.confirmedPtyNodes.has(tabNodeId));
      if (!confirmedDead) {
        unconfirmedTabIds.add(tab.id);
        unconfirmedErrors.push(`终端 ${tab.title || tab.ptyId} 所属节点未确认或离线，已保留`);
      }
    }

    const finalizeClose = (
      preserveTabIds?: ReadonlySet<string>,
      killedRunningPtys: PtySessionSummary[] = [],
    ) => {
      const mergedPreserve = new Set<string>(unconfirmedTabIds);
      if (preserveTabIds) {
        for (const tid of preserveTabIds) mergedPreserve.add(tid);
      }

      const currentStore = workspaceTabsByIdRef.current;
      const currentWsState = getWorkspaceTabState(currentStore, wsId);
      const matchesKept = (t: WorkspaceTab) =>
        t.id === keepKey && getWorkspaceTabInstanceKey(t) === keepInstanceKey;
      const keptStillExists = currentWsState.tabs.some(matchesKept);
      const willRemove = (t: WorkspaceTab) =>
        keptStillExists &&
        !matchesKept(t) &&
        !mergedPreserve.has(t.id) &&
        targetInstanceKeys.has(getWorkspaceTabInstanceKey(t));

      const currentActiveTab = currentWsState.tabs.find(t => t.id === currentWsState.activeTabId) ?? null;
      const currentActiveWasRemoved = Boolean(currentActiveTab && willRemove(currentActiveTab));
      const userChangedFocus =
        activeWorkspaceIdRef.current !== wsId ||
        chatNavEpochRef.current !== capturedNavEpoch ||
        Boolean(currentActiveTab && !matchesKept(currentActiveTab) && !willRemove(currentActiveTab));
      const shouldActivateKeep = keptStillExists && (currentActiveWasRemoved || !userChangedFocus);

      const nextStore = closeOtherWorkspaceTabs(currentStore, wsId, keepKey, mergedPreserve, {
        targetTabIds: targetsToClose,
        targetInstanceKeys,
        keepInstanceKey,
        activateKeepTab: shouldActivateKeep,
      });

      const nextWsState = getWorkspaceTabState(nextStore, wsId);
      const remainingInstanceKeys = new Set(nextWsState.tabs.map(t => getWorkspaceTabInstanceKey(t)));
      const actuallyRemovedTabs = currentWsState.tabs.filter(
        t => !remainingInstanceKeys.has(getWorkspaceTabInstanceKey(t)),
      );

      if (nextStore !== currentStore) {
        workspaceTabsByIdRef.current = nextStore;
        setWorkspaceTabsById(nextStore);
        writeWorkspaceTabsStore(nextStore);
      }

      // P0-3: Only clean up draft state for draft tabs that were ACTUALLY removed from the tab bar.
      for (const removedTab of actuallyRemovedTabs) {
        if (removedTab.kind === "chat" && removedTab.threadId === null) {
          cleanupDraftKeyState(removedTab.draftKey ?? removedTab.id);
        } else if (removedTab.kind === "chat" && removedTab.threadId) {
          clearThreadSubRecordIfNotOpenAnywhere(removedTab.threadId, nextStore);
        }
      }

      // P1-4: Cancel any in-flight cold switch targeting a tab instance that was actually removed by closeOtherTabs.
      const pendingBeforeClose = pendingSwitchRef.current;
      if (
        pendingBeforeClose &&
        actuallyRemovedTabs.some(
          removedTab =>
            removedTab.id === pendingBeforeClose.targetId ||
            (removedTab.kind === "chat" &&
              removedTab.threadId &&
              removedTab.threadId === pendingBeforeClose.targetId) ||
            (pendingBeforeClose.targetInstanceKey !== undefined &&
              getWorkspaceTabInstanceKey(removedTab) === pendingBeforeClose.targetInstanceKey),
        )
      ) {
        bumpChatNavEpoch();
      }

      const removedPtys = new Map(killedRunningPtys.map(p => [p.pty_id, p.origin_node_id]));
      for (const tab of actuallyRemovedTabs) {
        const pty = closingPtys.get(tab.id);
        if (pty) removedPtys.set(pty.pty_id, pty.origin_node_id);
      }
      if (removedPtys.size > 0) {
        gateway.setTerminals(rows => rows.filter(t => removedPtys.get(t.pty_id) !== t.origin_node_id));
      }

      const remainingTabIds = new Set(nextWsState.tabs.map(t => t.id));
      const actuallyRemovedTabIds = new Set(
        actuallyRemovedTabs.map(t => t.id).filter(tid => !remainingTabIds.has(tid)),
      );
      if (actuallyRemovedTabIds.size > 0) {
        setOpenIds(ids => ids.filter(other => !actuallyRemovedTabIds.has(other)));
        clearDrawerKeysEverywhere(actuallyRemovedTabIds);
      }

      if (activeWorkspaceIdRef.current === wsId && shouldActivateKeep) {
        const keptTab = nextWsState.tabs.find(matchesKept) ?? null;
        if (keptTab && (currentActiveWasRemoved || currentWsState.activeTabId !== keepKey)) {
          activateWorkspaceTabItem(wsId, keptTab, { mode: "commit" });
        }
      }
    };

    if (runningPtys.length === 0) {
      finalizeClose();
      if (unconfirmedErrors.length > 0) {
        gateway.setError("部分终端未关闭 · " + unconfirmedErrors.join("；"));
      }
      return;
    }

    if (client.state !== "connected") {
      finalizeClose(runningTabIds, []);
      gateway.setError("连接已断开，无法关闭其他运行中的终端");
      return;
    }

    void run(async () => {
      const { succeeded, failedTabIds, errors } = await killRunningTerminalsBatch(runningPtys);
      finalizeClose(failedTabIds, succeeded);
      const allErrors = [...errors, ...unconfirmedErrors];
      if (allErrors.length > 0) {
        throw new Error("部分终端关闭失败 · " + allErrors.join("；"));
      }
    });
  }

  const directories = new Map<string, WorkerDirectory>();
  if (workspace && nodeId === launcher?.node_id) {
    directories.set(workspace, { cwd: workspace, project_id: project, mount_id: terminal?.mount_id ?? null });
  }
  for (const t of threads) {
    if (t.origin_node_id === launcher?.node_id && t.workspace_path && !directories.has(t.workspace_path)) {
      directories.set(t.workspace_path, { cwd: t.workspace_path, project_id: t.project_id, mount_id: null });
    }
  }
  for (const t of terminals) {
    if (t.origin_node_id === launcher?.node_id) {
      directories.set(t.cwd, { cwd: t.cwd, project_id: t.project_id, mount_id: t.mount_id });
    }
  }

  function showShell(key: string, targetWsId = activeWorkspaceIdRef.current) {
    setOpenIds(ids => ids.includes(key) ? ids : [...ids, key]);
    setDrawerForWorkspace(targetWsId, key);
    setCollapsedForWorkspace(targetWsId, false);
    if (pageRef.current !== "studio") {
      pageRef.current = "studio";
      setPage("studio");
    }
  }

  async function spawn(
    target_node_id: string,
    session_kind: PtySessionKind,
    directory: WorkerDirectory,
    create_new_worktree = false,
    inDrawer = false,
    replace?: string,
    originWorkspaceId?: string,
  ) {
    const capturedNavEpoch = chatNavEpochRef.current;
    const capturedPage = pageRef.current;
    const capturedWorkspaceId = activeWorkspaceIdRef.current;
    const created = await client.ptySpawn({
      target_node_id, session_kind, title: null, issue_id: null, project_id: directory.project_id,
      mount_id: directory.mount_id, cwd: directory.cwd || null, create_new_worktree, initial_cols: 100, initial_rows: 30,
    });
    if (gateway.isPtyRemoved(created)) return;
    gateway.setTerminals(rows => [created, ...rows.filter(t => t.pty_id !== created.pty_id)]);
    if (replace) setOpenIds(ids => ids.filter(key => key !== replace));
    const targetWsId = originWorkspaceId ?? resolveWorkspaceForTerminal(created, activeMountsRef.current);
    const stillOnOrigin =
      chatNavEpochRef.current === capturedNavEpoch &&
      pageRef.current === capturedPage &&
      approvalsOpenRef.current === approvalsOpen &&
      activeWorkspaceIdRef.current === capturedWorkspaceId;

    if (inDrawer) {
      // Drawer shells are scoped to their workspace and NEVER steal active chat/TUI focus.
      setOpenIds(ids => ids.includes(terminalKey(created)) ? ids : [...ids, terminalKey(created)]);
      setDrawerForWorkspace(targetWsId, terminalKey(created));
      setCollapsedForWorkspace(targetWsId, false);
      return;
    }

    updateWorkspaceTabs(cur =>
      openTerminalTab(cur, targetWsId, created.pty_id, created.title, replace, {
        activate: stillOnOrigin,
        nodeId: created.origin_node_id,
      }),
    );
    if (stillOnOrigin) {
      setActiveWorkspaceId(targetWsId);
      activate(created);
    }
  }

  function homeCreationNodeId() {
    const selected = snapshotRef.current?.node_id;
    return selected && onlineNodeIdsRef.current.has(selected) ? selected : local?.node_id;
  }

  function creationNodeId(wsId: string) {
    const target = wsId === HOME_WORKSPACE_ID
      ? homeCreationNodeId()
      : activeMounts.find(m => m.mount_id === wsId)?.node_id;
    return state === "connected" && target && onlineNodeIdsRef.current.has(target) ? target : undefined;
  }

  function chooseTui(wsId: string, includeShell = false) {
    const target = creationNodeId(wsId);
    if (!target) {
      setError("目标设备离线或不可用");
      return;
    }
    retryCreationPreview(target);
    setTuiTarget({ wsId, nodeId: target, includeShell });
  }

  function openTerminalInWorkspace(targetWorkspaceId: string, overrideNodeId?: string, slot?: WorkerLaunch["slot"]) {
    if (busy) return;
    const mount =
      targetWorkspaceId === HOME_WORKSPACE_ID
        ? undefined
        : activeMountsRef.current.find(m => m.mount_id === targetWorkspaceId);
    if (targetWorkspaceId !== HOME_WORKSPACE_ID && !mount) return;
    if (mount && overrideNodeId && mount.node_id !== overrideNodeId) return;
    const targetNode = overrideNodeId ?? mount?.node_id ?? nodeId;
    if (!targetNode || !onlineNodeIdsRef.current.has(targetNode) || (slot && (!slot.enabled || !supportsTui(slot)))) return;
    const directory: WorkerDirectory = mount
      ? { cwd: mount.local_path, project_id: mount.project_id, mount_id: mount.mount_id }
      : { cwd: "", project_id: null, mount_id: null };
    void run(async () => {
      await spawn(targetNode, slot ? {
        kind: "agent_tui_worker", adapter: slot.adapter,
        model: slot.default_model, effort: slot.default_effort, extra_args: [],
      } : shell, directory, false, false, undefined, mount?.mount_id);
      setTuiTarget(undefined);
      setShellMenu(false);
    }, false, tuiTarget ? setTuiError : undefined);
  }

  function openShell(target = nodeId, inDrawer = false) {
    if (!target || busy) return;
    const originWsId = activeWorkspaceIdRef.current;
    const mount = activeMountRef.current;
    const directory: WorkerDirectory =
      mount && mount.node_id === target
        ? { cwd: mount.local_path, project_id: mount.project_id, mount_id: mount.mount_id }
        : target === nodeId
          ? { cwd: workspace ?? "", project_id: project, mount_id: terminal?.mount_id ?? null }
          : { cwd: "", project_id: null, mount_id: null };
    void run(async () => {
      await spawn(target, shell, directory, false, inDrawer, undefined, inDrawer ? originWsId : mount?.mount_id);
      setShellMenu(false);
    });
  }

  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (e.isComposing) return;
      const inTerminal = Boolean((e.target as Element | null)?.closest?.(".xterm"));
      const key = e.key.toLowerCase();
      const target = e.target instanceof Element ? e.target : null;
      if (key === "escape" && target?.closest(".context-inspector")) return;
      if (page === "studio" && activeWsTab?.kind === "chat" && !e.defaultPrevented &&
          (!target || target === document.body || target.closest(".session-pane[data-active=true]"))) {
        const size = chatFontSizeForShortcut(e, chatDisplay.fontSizePx);
        if (size !== undefined) {
          e.preventDefault();
          changeChatDisplay({ ...chatDisplay, fontSizePx: size });
          return;
        }
      }
      if (key === "escape" && (pageRef.current !== "studio" || zen) && !e.defaultPrevented &&
          !document.querySelector('[role="dialog"], [role="menu"]') &&
          (!document.activeElement?.closest("input,textarea,select,[contenteditable=true],.xterm") ||
            document.activeElement.closest("[hidden]")) &&
          !(e.target as Element | null)?.closest?.("input,textarea,select,[contenteditable=true],.xterm")) {
        e.preventDefault();
        if (zen) setZen(false);
        else {
          navigatePage("studio");
          setApprovalsOpen(false);
        }
        return;
      }
      if (inTerminal && e.ctrlKey && !e.metaKey && (key === "b" || key === "k" || e.key === ",")) {
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.altKey && key === "k") {
        e.preventDefault();
        e.stopPropagation();
        setContextMenu(null);
        setCmdkOpen(open => !open);
        return;
      }
      if (mod && !e.altKey && key === "b") {
        e.preventDefault();
        e.stopPropagation();
        setContextMenu(null);
        if (pageRef.current === "studio" || pageRef.current === "bot" || pageRef.current === "room") {
          setSidebarCollapsed(value => !value);
        }
        return;
      }
      if (mod && !e.altKey && e.key === ",") {
        e.preventDefault();
        e.stopPropagation();
        navigatePage("settings");
        setTab("files");
        return;
      }
      if (e.ctrlKey && (e.code === "Backquote" || e.key === "`")) {
        e.preventDefault();
        e.stopPropagation();
        setContextMenu(null);
        if (bottom) { navigatePage("studio"); setCollapsedForWorkspace(activeWorkspaceIdRef.current, !collapsed); }
        else openShell();
      }
    }
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  });

  const entered = useRef("");
  useEffect(() => {
    if (!workspace || !prefs?.auto_open_project_shell) {
      entered.current = "";
      return;
    }
    if (busy || page !== "studio" || !nodeId) return;
    const key = JSON.stringify([activeWorkspaceId, activeMount?.project_id ?? "", nodeId, workspace]);
    if (entered.current === key) return;
    entered.current = key;
    const normalizedWorkspace = normalizeFsPath(workspace);
    const existing = terminals.find(
      t =>
        t.running &&
        t.origin_node_id === nodeId &&
        normalizeFsPath(t.cwd) === normalizedWorkspace &&
        t.session_kind.kind === "plain_shell" &&
        doesTerminalBelongToWorkspace(t, activeWorkspaceId, activeMount, activeMounts),
    );
    if (!existing) openShell(nodeId, true);
    else if (terminalKey(existing) !== id && !activeWsState.tabs.some(t => t.id === terminalKey(existing))) {
      showShell(terminalKey(existing), activeWorkspaceId);
    }
  }, [
    busy,
    page,
    prefs?.auto_open_project_shell,
    workspace,
    nodeId,
    activeWorkspaceId,
    activeMount,
    activeMounts,
  ]);

  function launch({ slot, mode, create_new_worktree, ...directory }: WorkerLaunch) {
    bumpChatNavEpoch();
    return run(async () => {
      const target_node_id = launcher!.node_id;
      if (mode === "chat") {
        const activeDraftKey = draftKeyRef.current;
        const isBlankDraft = !id && pageRef.current === "studio";
        const capturedPermDraft = isBlankDraft
          ? (ownGet(permissionDraftByThreadRef.current, activeDraftKey) ?? ownGet(permissionDraftByThreadRef.current, ""))
          : undefined;
        const chosenPermissionMode = normalizePermissionMode(capturedPermDraft?.mode);
        const capturedPermVersion = capturedPermDraft?.editVersion ?? 0;
        const createdRaw = await client.threadCreate({
          target_node_id, adapter: slot.adapter, thread_kind: "direct", permission_mode: chosenPermissionMode,
          mount_id: directory.mount_id ?? null, project_id: directory.project_id, issue_id: null, bot_id: null,
          workspace_path: directory.cwd || undefined,
        });
        const created: ThreadSummary = {
          ...createdRaw,
          permission_mode: normalizePermissionMode(createdRaw.permission_mode ?? chosenPermissionMode),
        };
        if (gateway.isThreadDeleted(created.thread_id)) return;
        if (isBlankDraft && capturedPermVersion > 0) {
          clearPermissionDraftIfVersionMatches(activeDraftKey, capturedPermVersion);
        }
        threadsRef.current = [created, ...threadsRef.current.filter(r => r.thread_id !== created.thread_id)];
        gateway.recordCreatedThread(created);
        await selectThread(created);
      } else {
        await spawn(target_node_id, { kind: "agent_tui_worker", adapter: slot.adapter,
          model: slot.default_model, effort: slot.default_effort, extra_args: [] }, directory, create_new_worktree);
      }
      setLauncher(undefined);
    });
  }

  function isStaleRunningBlockedForThread(threadId: string): boolean {
    if (!threadId || threadId.startsWith("pty/")) return false;
    const sub = activeSubRef.current;
    if (!sub || sub.threadId !== threadId || !sub.baselineReplayUncertain) return false;
    const currentEvents = gateway.getThreadEventsSnapshot(threadId);
    return Boolean(turnActive(currentEvents.at(-1)));
  }

  function isSubmitBlockedForThread(threadId: string): boolean {
    if (pendingSwitchRef.current && pendingSwitchRef.current.epoch === chatNavEpochRef.current) {
      return true;
    }
    // P0-2: Non-Home workspaces MUST have resolved mount.list AND synced snapshot to mount.node_id before sending.
    const curWsId = activeWorkspaceIdRef.current;
    if (curWsId !== HOME_WORKSPACE_ID) {
      if (!mountsHydratedRef.current) return true;
      const curMount = activeMountRef.current;
      if (!curMount || curMount.mount_id !== curWsId) return true;
      if (!snapshotRef.current || snapshotRef.current.node_id !== curMount.node_id) return true;
    }
    // P0-1 / P1-1 / P1-2: Active existing chat tab MUST match `id`, have a ready subscription, AND have a live ThreadSummary.
    const curWsState = getWorkspaceTabState(workspaceTabsByIdRef.current, curWsId);
    const curWsTab = curWsState.tabs.find(t => t.id === curWsState.activeTabId) ?? null;
    if (curWsTab?.kind === "chat" && curWsTab.threadId) {
      if (idRef.current !== curWsTab.threadId) return true;
      const sub = activeSubRef.current;
      if (!sub || sub.threadId !== curWsTab.threadId || sub.status !== "ready") {
        return true;
      }
      const activeSummary = threadsRef.current.find(t => t.thread_id === curWsTab.threadId);
      if (!activeSummary || activeSummary.thread_id !== curWsTab.threadId) {
        return true;
      }
      if (snapshotRef.current && activeSummary.origin_node_id !== snapshotRef.current.node_id) {
        return true;
      }
    }
    if (threadId && !threadId.startsWith("pty/")) {
      const sub = activeSubRef.current;
      if (!sub || sub.threadId !== threadId || sub.status !== "ready") {
        return true;
      }
      if (isStaleRunningBlockedForThread(threadId)) {
        return true;
      }
      const targetThread = threadsRef.current.find(t => t.thread_id === threadId);
      if (!targetThread) {
        return true;
      }
      if (snapshotRef.current && targetThread.origin_node_id !== snapshotRef.current.node_id) {
        return true;
      }
    }
    return false;
  }

  async function enqueueFromDraft(
    threadId: string,
    queuedText: string,
    frozen_config: QueuedMessageConfig,
    rawText?: string,
  ): Promise<boolean> {
    if (isSubmitBlockedForThread(threadId)) return false;
    const submitSeq = ++nextSubmitSeqRef.current;
    const rollbackText = rawText ?? queuedText;
    clearDraftNow(threadId);
    const ok = await gateway.enqueueThreadMessage({
      thread_id: threadId,
      text: queuedText,
      frozen_config,
      attachments: [],
    });
    if (!ok) {
      restoreFailedDraft(threadId, rollbackText, submitSeq);
    }
    return ok;
  }

  async function send({ adapter, text, rawText, model, effort, modelChanged, effortChanged, permission_mode, workspace_path }: Message): Promise<boolean> {
    const rpcText = text.trim();
    const rollbackText = rawText ?? text;
    if (!rpcText) return false;

    if (isSubmitBlockedForThread(id)) {
      return false;
    }

    if (thread && snapshot && thread.origin_node_id !== snapshot.node_id) {
      return false;
    }

    const sourceThreadId = id;
    const sourceDraftKey = draftKeyRef.current;
    const capturedWorkspaceId = activeWorkspaceIdRef.current;
    const capturedMount = activeMountRef.current;
    const curWsStateAtSend = getWorkspaceTabState(workspaceTabsByIdRef.current, capturedWorkspaceId);
    const curWsTabAtSend = curWsStateAtSend.tabs.find(t => t.id === curWsStateAtSend.activeTabId) ?? null;
    const activeExistingTabThreadId =
      curWsTabAtSend?.kind === "chat" && curWsTabAtSend.threadId ? curWsTabAtSend.threadId : null;
    // P0-1 iron rule: an active existing chat tab MUST NEVER degrade into thread.create when its ThreadSummary is absent.
    if (activeExistingTabThreadId) {
      const liveSummary = threadsRef.current.find(t => t.thread_id === activeExistingTabThreadId);
      if (!liveSummary || liveSummary.thread_id !== activeExistingTabThreadId) {
        setError("当前会话摘要尚未同步，发送已锁定，请点击「重试加载」后再试");
        return false;
      }
    }
    const isDraftTab = !sourceThreadId && sourceDraftKey.startsWith("draft:");
    const originDraftInstanceKey =
      isDraftTab && curWsTabAtSend && curWsTabAtSend.kind === "chat" && curWsTabAtSend.threadId === null
        ? getWorkspaceTabInstanceKey(curWsTabAtSend)
        : null;
    const targetClock = sourceThreadId ? gateway.getTurnClockSnapshot(sourceThreadId) : undefined;

    if (inFlightPromptsRef.current.has(sourceDraftKey) || targetClock?.pendingLocal) {
      if (thread && sourceThreadId) {
        return enqueueFromDraft(sourceThreadId, rpcText, {
          agent_slot: adapterKey(adapter),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          permission_mode: normalizePermissionMode(permission_mode ?? thread.permission_mode),
        }, rollbackText);
      }
      setError("当前对话正在发送中，请等待创建完成后再试，或新建对话。");
      return false;
    }

    if (capturedWorkspaceId !== HOME_WORKSPACE_ID && (!capturedMount || snapshotRef.current?.node_id !== capturedMount.node_id)) {
      setError("当前工作区目标设备尚未就绪，请等待同步完成后再试");
      return false;
    }

    const submitSeq = ++nextSubmitSeqRef.current;
    const capturedNavEpoch = chatNavEpochRef.current;
    const capturedTabNavEpoch = workspaceTabNavEpochRef.current;
    const capturedPermVersion = ownGet(permissionDraftByThreadRef.current, sourceDraftKey)?.editVersion ?? 0;
    const capturedDraftWorkspace = !capturedMount && sourceDraftKey
      ? ownGet(draftWorkspaceByKeyRef.current, sourceDraftKey)
      : undefined;
    const capturedWorkspaceVersion = capturedDraftWorkspace?.version ?? 0;
    const lockedKeys = new Set<string>();
    let targetDraftKey = sourceDraftKey;
    let promptDispatched = false;
    const needsModelUpdate = (t: ThreadSummary) => modelChanged || effortChanged || adapterKey(t.adapter) !== adapterKey(adapter);
    async function updateModel(thread_id: string) {
      const updated = await client.threadSetModel({ thread_id, adapter, model, effort });
      if (updated.thread_id !== thread_id || adapterKey(updated.adapter) !== adapterKey(adapter)) {
        throw new Error("引擎切换未确认，消息未发送");
      }
      if (!gateway.syncThreadModel(updated)) {
        throw new Error("会话已变更，请确认模型后重新发送");
      }
      threadsRef.current = gateway.getThreadsSnapshot();
    }

    if (sourceThreadId) gateway.flushPendingThreadEvents(sourceThreadId);
    const baseSeqWatermark = sourceThreadId
      ? gateway.getThreadEventsSnapshot(sourceThreadId).reduce((max, ev) => Math.max(max, ev.seq), 0)
      : 0;
    const optimisticId = `optimistic:${submitSeq}`;
    const optimisticEntry: OptimisticUserMessage = {
      id: optimisticId,
      submitSeq,
      bucketKey: sourceDraftKey,
      text: rpcText,
      rawText: rollbackText,
      createdAtMs: Date.now(),
      baseSeqWatermark,
      inFlight: true,
      baselineReplayUncertain: Boolean(
        sourceThreadId &&
        activeSubRef.current?.threadId === sourceThreadId &&
        activeSubRef.current?.baselineReplayUncertain,
      ),
      navEpoch: capturedNavEpoch,
    };

    markPromptInFlight(sourceDraftKey);
    lockedKeys.add(sourceDraftKey);
    pinned.current = true;
    setError("");
    clearDraftNow(sourceDraftKey);
    updateOptimisticMessages(current => [...current, optimisticEntry]);
    try {
      if (active && sourceThreadId) {
        promptDispatched = true;
        await client.threadSteer({ thread_id: sourceThreadId, text: rpcText });
        updateOptimisticMessages(items => {
          const updated = items.map(item => (item.id === optimisticId ? { ...item, inFlight: false } : item));
          return reconcileOptimisticWithEvents(updated, {
            [sourceThreadId]: gateway.getThreadEventsSnapshot(sourceThreadId),
          });
        });
        return true;
      }
      let current = activeExistingTabThreadId
        ? threadsRef.current.find(t => t.thread_id === activeExistingTabThreadId)
        : thread;
      let isNewThread = false;
      if (activeExistingTabThreadId) {
        if (!current || current.thread_id !== activeExistingTabThreadId) {
          throw new Error("当前会话摘要尚未同步，禁止退化为新建线程");
        }
      } else if (!current) {
        isNewThread = true;
        const chosenPermissionMode = normalizePermissionMode(permission_mode);
        const trimmedWorkspace = capturedMount ? capturedMount.local_path.trim() : workspace_path?.trim();
        const matchesCapturedDraft = Boolean(
          !sourceThreadId &&
          capturedDraftWorkspace &&
          capturedDraftWorkspace.path.trim() === (trimmedWorkspace ?? ""),
        );
        const draftProjectId = capturedMount
          ? capturedMount.project_id
          : matchesCapturedDraft
            ? (capturedDraftWorkspace?.projectId ?? null)
            : null;
        const draftMountId = capturedMount
          ? capturedMount.mount_id
          : matchesCapturedDraft
            ? (capturedDraftWorkspace?.mountId ?? null)
            : null;
        current = await client.threadCreate({
          target_node_id: capturedMount ? capturedMount.node_id : snapshot!.node_id, adapter, thread_kind: "direct",
          permission_mode: chosenPermissionMode,
          mount_id: draftMountId, project_id: draftProjectId, issue_id: null, bot_id: null,
          ...(trimmedWorkspace ? { workspace_path: trimmedWorkspace } : {}),
        });
        const created: ThreadSummary = {
          ...current,
          permission_mode: normalizePermissionMode(current.permission_mode ?? chosenPermissionMode),
        };
        if (gateway.isThreadDeleted(created.thread_id)) throw new Error("会话已删除，消息未发送");
        current = created;
        targetDraftKey = created.thread_id;
        markPromptInFlight(created.thread_id);
        lockedKeys.add(created.thread_id);
        threadsRef.current = [created, ...threadsRef.current.filter(r => r.thread_id !== created.thread_id)];
        gateway.recordCreatedThread(created);
        gateway.markThreadQueueConfirmedEmpty(created.thread_id);
        const resolvedCreatedWsId = resolveWorkspaceForThread(created, activeMountsRef.current);
        updateOptimisticMessages(items =>
          items.map(item =>
            item.id === optimisticId
              ? {
                  ...item,
                  bucketKey: created.thread_id,
                  baseSeqWatermark: 0,
                  pendingBlankEpoch: !sourceThreadId ? capturedNavEpoch : undefined,
                }
              : item,
          ),
        );

        const migrateInFlightDraft = () => {
          if (sourceDraftKey === created.thread_id) return;
          setDraftStore(current => {
            const rawTyped = ownGet(current.messages, sourceDraftKey);
            const typedDuringCreate = typeof rawTyped === "string" ? rawTyped : "";
            const hasSourceMsg = Object.prototype.hasOwnProperty.call(current.messages, sourceDraftKey);
            const hasSourceRet = Object.prototype.hasOwnProperty.call(current.returned, sourceDraftKey);
            if (!typedDuringCreate && !hasSourceMsg && !hasSourceRet) return current;
            let nextMessages = ownDelete(current.messages, sourceDraftKey);
            if (typedDuringCreate.length > 0) {
              const rawExisting = ownGet(current.messages, created.thread_id);
              const existingTarget = typeof rawExisting === "string" ? rawExisting : "";
              nextMessages = ownSet(
                nextMessages,
                created.thread_id,
                existingTarget.length > 0 ? `${typedDuringCreate}\n\n${existingTarget}` : typedDuringCreate,
              );
            }
            const nextReturned = ownDelete(current.returned, sourceDraftKey);
            return { messages: nextMessages, returned: nextReturned };
          });
          if (capturedWorkspaceVersion) clearDraftWorkspaceIfVersionMatches(sourceDraftKey, capturedWorkspaceVersion);
          if (capturedPermVersion) clearPermissionDraftIfVersionMatches(sourceDraftKey, capturedPermVersion);
          migratePermissionDraftIfNewer(sourceDraftKey, created.thread_id, capturedPermVersion);
        };

        const promoteOriginDraftIfPresent = (
          activateTab: boolean,
          opts?: { syncActiveWorkspace?: boolean },
        ): boolean => {
          const existsNow = hasOriginDraftTab(
            workspaceTabsByIdRef.current,
            capturedWorkspaceId,
            sourceDraftKey,
            originDraftInstanceKey,
          );
          if (!existsNow) return false;
          const shouldActivateTarget = activateTab || Boolean(opts?.syncActiveWorkspace);
          const nextPreview = promoteDraftTabToThread(
            workspaceTabsByIdRef.current,
            capturedWorkspaceId,
            sourceDraftKey,
            created.thread_id,
            undefined,
            {
              activate: shouldActivateTarget,
              nodeId: created.origin_node_id,
              targetWorkspaceId: resolvedCreatedWsId,
            },
          );
          if (nextPreview !== workspaceTabsByIdRef.current) {
            workspaceTabsByIdRef.current = nextPreview;
          }
          updateWorkspaceTabs(cur => {
            if (!hasOriginDraftTab(cur, capturedWorkspaceId, sourceDraftKey, originDraftInstanceKey)) {
              return cur;
            }
            return promoteDraftTabToThread(cur, capturedWorkspaceId, sourceDraftKey, created.thread_id, undefined, {
              activate: shouldActivateTarget,
              nodeId: created.origin_node_id,
              targetWorkspaceId: resolvedCreatedWsId,
            });
          });
          if (opts?.syncActiveWorkspace && activeWorkspaceIdRef.current !== resolvedCreatedWsId) {
            setActiveWorkspaceId(resolvedCreatedWsId);
          }
          migrateInFlightDraft();
          return true;
        };

        const isOriginDraftActiveInWorkspace = () => {
          const curWsId = activeWorkspaceIdRef.current;
          const curWsState = getWorkspaceTabState(workspaceTabsByIdRef.current, curWsId);
          const curActiveTab = curWsState.tabs.find(t => t.id === curWsState.activeTabId) ?? null;
          return Boolean(
            isDraftTab &&
              curWsId === capturedWorkspaceId &&
              curActiveTab?.kind === "chat" &&
              curActiveTab.threadId === null &&
              (curActiveTab.id === sourceDraftKey || curActiveTab.draftKey === sourceDraftKey) &&
              (!originDraftInstanceKey || getWorkspaceTabInstanceKey(curActiveTab) === originDraftInstanceKey),
          );
        };

        const isOriginBlankView = () => {
          if (isDraftTab) return false;
          if (chatNavEpochRef.current !== capturedNavEpoch) return false;
          const curWsId = activeWorkspaceIdRef.current;
          const curWsState = getWorkspaceTabState(workspaceTabsByIdRef.current, curWsId);
          return curWsId === capturedWorkspaceId && curWsState.activeTabId === null && !idRef.current;
        };

        // P1-2: If user stayed on the origin draft/blank view (no workspace/tab switch — top-level
        // studio <-> inbox roundtrip preserves workspaceTabNavEpoch), subscribe & promote cleanly.
        const tabNavUnchanged = workspaceTabNavEpochRef.current === capturedTabNavEpoch;
        const shouldSubscribeNow =
          pageRef.current === "studio" &&
          tabNavUnchanged &&
          (isOriginDraftActiveInWorkspace() || isOriginBlankView());

        let modelError: Error | undefined;
        const prepareModel = needsModelUpdate(created)
          ? () => updateModel(created.thread_id).catch(err => {
              // A model error still leaves a subscribed session for retry.
              modelError = err instanceof Error ? err : new Error(String(err));
            })
          : undefined;
        if (shouldSubscribeNow) {
          const subNavEpoch = chatNavEpochRef.current;
          const canActivateCreated = () =>
            chatNavEpochRef.current === subNavEpoch && pageRef.current === "studio";
          let activated = false;
          try {
            activated = await selectThread(created, { initialPrompt: { canActivate: canActivateCreated, prepareModel } });
            if (gateway.isThreadDeleted(created.thread_id)) throw new Error("会话已删除");
          } catch (subErr) {
            if (gateway.isThreadDeleted(created.thread_id)) throw subErr;
            const subMsg = (subErr as Error)?.message || String(subErr);
            const stillHere = canActivateCreated();
            const originDraftStillActive = isOriginDraftActiveInWorkspace();
            const userBackOnOriginView =
              pageRef.current === "studio" &&
              (originDraftStillActive || isOriginBlankView());
            const shouldCommitErrorTab = stillHere || userBackOnOriginView;
            // P1-1: Persist failure state by threadId so leaving studio (e.g. inbox) and returning preserves Retry UI.
            setThreadSubRecord(created.thread_id, { status: "error", error: subMsg });
            if (isDraftTab) {
              const originDraftPreservedForReturn =
                originDraftStillActive &&
                (pageRef.current === "studio" || workspaceTabNavEpochRef.current === capturedTabNavEpoch);
              promoteOriginDraftIfPresent(shouldCommitErrorTab, {
                syncActiveWorkspace: shouldCommitErrorTab || originDraftPreservedForReturn,
              });
            } else {
              if (shouldCommitErrorTab) {
                setActiveWorkspaceId(resolvedCreatedWsId);
              }
              const shouldOpenActiveInBackground =
                pageRef.current !== "studio" && isOriginBlankView();
              updateWorkspaceTabs(cur =>
                openChatTab(cur, resolvedCreatedWsId, created.thread_id, undefined, {
                  activate: shouldCommitErrorTab || shouldOpenActiveInBackground,
                  nodeId: created.origin_node_id,
                }),
              );
              if (shouldCommitErrorTab || shouldOpenActiveInBackground) {
                migrateInFlightDraft();
              }
            }
            if (shouldCommitErrorTab) {
              detachActiveSubForCommit(created.thread_id);
              updateActiveSubState({ threadId: created.thread_id, status: "error", error: subMsg });
            }
            throw subErr;
          } finally {
            updateOptimisticMessages(items =>
              items.map(item => (item.id === optimisticId ? { ...item, pendingBlankEpoch: undefined } : item)),
            );
          }
          // Replace the origin draft tab in-place (migrating to resolvedCreatedWsId if needed) and migrate any second paragraph typed while creating.
          if (isDraftTab) {
            const originDraftStillActiveInWs = isOriginDraftActiveInWorkspace();
            if (!activated && originDraftStillActiveInWs) {
              // User navigated away (e.g. to inbox) and/or came back to the origin draft tab before subscribe settled:
              // promote to real created.thread_id, persist error, lock prompt until retried, never drop to invisible key.
              const interruptedMsg = "会话订阅已中断，发送已锁定，请点击重试加载";
              setThreadSubRecord(created.thread_id, { status: "error", error: interruptedMsg });
              const shouldSyncWs =
                pageRef.current === "studio" || workspaceTabNavEpochRef.current === capturedTabNavEpoch;
              promoteOriginDraftIfPresent(pageRef.current === "studio", {
                syncActiveWorkspace: shouldSyncWs,
              });
              if (pageRef.current === "studio") {
                detachActiveSubForCommit(created.thread_id);
                updateActiveSubState({ threadId: created.thread_id, status: "error", error: interruptedMsg });
              }
              throw new Error(interruptedMsg);
            }
            promoteOriginDraftIfPresent(activated, {
              syncActiveWorkspace: activated && originDraftStillActiveInWs && pageRef.current === "studio",
            });
          } else if (activated) {
            setActiveWorkspaceId(resolvedCreatedWsId);
            updateWorkspaceTabs(cur =>
              openChatTab(cur, resolvedCreatedWsId, created.thread_id, undefined, {
                activate: true,
                nodeId: created.origin_node_id,
              }),
            );
            migrateInFlightDraft();
          }
          // Final ready-subscription gate whenever created.thread_id is active before dispatching thread.prompt.
          const curWsStateAfterSub = getWorkspaceTabState(workspaceTabsByIdRef.current, activeWorkspaceIdRef.current);
          const curTabAfterSub = curWsStateAfterSub.tabs.find(t => t.id === curWsStateAfterSub.activeTabId) ?? null;
          const viewingCreatedAfterSub =
            idRef.current === created.thread_id ||
            (curTabAfterSub?.kind === "chat" && curTabAfterSub.threadId === created.thread_id);
          if (
            viewingCreatedAfterSub &&
            (!activeSubRef.current ||
              activeSubRef.current.threadId !== created.thread_id ||
              activeSubRef.current.status !== "ready")
          ) {
            const notReadyMsg = "会话订阅尚未就绪，发送已锁定，请重试加载";
            updateActiveSubState({ threadId: created.thread_id, status: "error", error: notReadyMsg });
            throw new Error(notReadyMsg);
          }
        } else {
          if (prepareModel) await prepareModel();
          if (gateway.isThreadDeleted(created.thread_id)) throw new Error("会话已删除");
          // User switched away (another tab/workspace or top-level page like inbox) while thread.create was in flight.
          // P1-2: Promote the origin draft tab (migrating to resolvedCreatedWsId when needed) whenever the user either
          // only switched top-level page (tabNavUnchanged, e.g. inbox) or is no longer sitting on that draft tab writing a fresh draft.
          const originDraftStillActive = isOriginDraftActiveInWorkspace();
          if (isDraftTab && (tabNavUnchanged || !originDraftStillActive)) {
            const shouldSyncForReturn = originDraftStillActive && tabNavUnchanged;
            promoteOriginDraftIfPresent(shouldSyncForReturn, {
              syncActiveWorkspace: shouldSyncForReturn,
            });
          }
          updateOptimisticMessages(items =>
            items.map(item => (item.id === optimisticId ? { ...item, pendingBlankEpoch: undefined } : item)),
          );
        }
        if (modelError) throw modelError;
        if (sourceDraftKey !== created.thread_id) {
          clearPromptInFlight(sourceDraftKey);
          lockedKeys.delete(sourceDraftKey);
        }
      }
      const thread_id = current.thread_id;
      targetDraftKey = thread_id;
      if (!isNewThread && needsModelUpdate(current)) await updateModel(thread_id);
      promptDispatched = true;
      const effectivePermissionMode = normalizePermissionMode(permission_mode ?? current.permission_mode);
      const permCommitSeq = (promptPermCommitSeqRef.current.get(thread_id) ?? 0) + 1;
      const promptResult = await gateway.sendPrompt({
        thread_id,
        text: rpcText,
        ...(!isNewThread ? { permission_mode: effectivePermissionMode } : {}),
      });
      if (gateway.isThreadDeleted(thread_id)) return false;
      if (!isNewThread) {
        const latestCommitSeq = promptPermCommitSeqRef.current.get(thread_id) ?? 0;
        if (permCommitSeq >= latestCommitSeq) {
          promptPermCommitSeqRef.current.set(thread_id, permCommitSeq);
          gateway.setThreads(rows =>
            rows.map(row => (row.thread_id === thread_id ? { ...row, permission_mode: effectivePermissionMode } : row)),
          );
        }
        if (capturedPermVersion > 0) {
          clearPermissionDraftIfVersionMatches(sourceDraftKey, capturedPermVersion);
        }
      }
      const returnedTurnId =
        typeof promptResult === "string"
          ? promptResult
          : promptResult && typeof promptResult === "object" && "turn_id" in promptResult && typeof (promptResult as { turn_id?: unknown }).turn_id === "string"
            ? (promptResult as { turn_id: string }).turn_id
            : undefined;
      updateOptimisticMessages(items => {
        const updated = items.map(item =>
          item.id === optimisticId
            ? { ...item, inFlight: false, ...(returnedTurnId ? { turnId: returnedTurnId } : {}) }
            : item,
        );
        return reconcileOptimisticWithEvents(updated, {
          [thread_id]: gateway.getThreadEventsSnapshot(thread_id),
        });
      });
      return true;
    } catch (err) {
      const reason = (err as Error)?.message || String(err);
      if (gateway.isThreadDeleted(targetDraftKey)) {
        if (!promptDispatched && isDraftTab &&
            hasOriginDraftTab(workspaceTabsByIdRef.current, capturedWorkspaceId, sourceDraftKey, originDraftInstanceKey)) {
          restoreFailedDraft(sourceDraftKey, rollbackText, submitSeq);
          setError("会话已删除，未发送的消息已退回原草稿");
        }
        return false;
      }
      if (promptDispatched && targetDraftKey && isUncertainDisconnectError(err, client.state)) {
        // Network disconnect left RPC outcome unknown: keep optimistic bubble until reconnect replay reconciles.
        updateOptimisticMessages(items =>
          items.map(item =>
            item.id === optimisticId
              ? {
                  ...item,
                  inFlight: false,
                  uncertainDisconnect: true,
                  disconnectReconnectEpoch: gateway.reconnectEpoch,
                  pendingBlankEpoch: undefined,
                }
              : item,
          ),
        );
        setError("网络连接已断开，正在等待重连同步消息状态 · " + reason);
        return false;
      }
      updateOptimisticMessages(items => items.filter(item => item.id !== optimisticId));
      restoreFailedDraft(targetDraftKey, rollbackText, submitSeq);
      setError("消息发送失败，已退回草稿 · " + reason);
      return false;
    } finally {
      for (const lockedKey of lockedKeys) {
        clearPromptInFlight(lockedKey);
      }
    }
  }

  function recordReceipt({ request_id, node_id, thread_id, tool_name }: PermissionRequest, decision: ApprovalReceipt["decision"]) {
    setReceipts(prev => [{ request_id, node_id, thread_id, tool_name, decision },
      ...prev.filter(r => r.request_id !== request_id)]);
    setDrafts(previous => ownDelete(previous, request_id));
  }

  async function resolvePermission(params: InboxResolvePermissionParams, fromSidebar = false) {
    const matched = requests.find(r => r.request_id === params.request_id && r.node_id === params.target_node_id);
    if (!matched || !matched.options.includes(params.decision)) return false;
    if (fromSidebar && shiftedRequests.has(params.request_id)) return false;
    if (!fromSidebar) {
      if (pendingSwitchRef.current && pendingSwitchRef.current.epoch === chatNavEpochRef.current) {
        return false;
      }
      const curWsState = getWorkspaceTabState(workspaceTabsByIdRef.current, activeWorkspaceIdRef.current);
      const curWsTab = curWsState.tabs.find(t => t.id === curWsState.activeTabId) ?? null;
      if (curWsTab?.kind === "chat" && curWsTab.threadId) {
        if (idRef.current !== curWsTab.threadId) return false;
        const sub = activeSubRef.current;
        if (!sub || sub.threadId !== curWsTab.threadId || sub.status !== "ready") return false;
        if (matched.thread_id !== curWsTab.threadId) return false;
      }
    }
    recordThreadApprovalHandled(matched.thread_id, params.request_id);
    const ok = await gateway.resolvePermission(params);
    if (ok && !gateway.isThreadDeleted(matched.thread_id)) {
      recordThreadApprovalHandled(matched.thread_id, params.request_id);
      recordReceipt(matched, params.decision);
    }
    return ok;
  }

  function cancel(params: ThreadTurnParams) {
    void run(() => cancelTurn(params));
  }

  async function cancelTurn(params: ThreadTurnParams) {
    const clockSnapshot = gateway.getTurnClockSnapshot(params.thread_id);
    await client.threadCancel(params);
    if (gateway.isThreadDeleted(params.thread_id)) return;
    for (const request of requests) {
      if (request.thread_id === params.thread_id && request.turn_id === params.turn_id &&
          (!params.target_node_id || request.node_id === params.target_node_id)) recordReceipt(request, "cancel_turn");
    }
    gateway.clearTurnStarted(params.thread_id, {
      turnId: params.turn_id,
      startedAtMs: clockSnapshot?.startedAtMs,
      promptToken: clockSnapshot?.promptToken,
    });
    await gateway.refreshInbox();
  }

  function rollback(turn_id: string) {
    const targetThreadId = id;
    const clockSnapshot = gateway.getTurnClockSnapshot(targetThreadId);
    void run(async () => {
      await client.threadRollback({ thread_id: targetThreadId, turn_id });
      gateway.clearTurnStarted(targetThreadId, {
        startedAtMs: clockSnapshot?.startedAtMs,
        promptToken: clockSnapshot?.promptToken,
      });
      await gateway.refreshInbox();
    });
  }

  function showDiff(filePath?: string) {
    if (pageRef.current !== "studio") {
      navigatePage("studio");
    }
    if (filePath) {
      const relativePath = toWorkspaceRelativePath(filePath, thread?.workspace_path ?? terminal?.cwd);
      setFile(previous => ({ path: relativePath, request: (previous?.request ?? 0) + 1 }));
      const activeId = terminal ? endpointKey(terminal) : idRef.current;
      if (activeId) {
        setReviews(current => {
          const existing = current[activeId];
          if (!existing || existing.editing === undefined) return current;
          return { ...current, [activeId]: { ...existing, editing: undefined } };
        });
      }
    }
    setInspector(true);
    setTab("diff");
  }

  useEffect(() => client.onPtyInputError((_, error) => {
    setError("终端输入失败 · " + error.message);
  }), [client, setError]);

  function submitReview(batch: ReviewBatchSubmission) {
    setSent("");
    void run(async () => {
      if (terminal) {
        if (terminal.session_kind.kind !== "agent_tui_worker") throw new Error("请选择运行中的 TUI");
        if (terminalIssue) throw new Error(terminalIssue + "，批注草稿已保留");
        // Keep pasted reviews in the input editor. Never submit a newline or terminal control sequence.
        const notes = batch.annotations.map(({ path, side, start_line, end_line, body_md }) =>
          `${path} (${side} ${start_line}-${end_line}) ${body_md}`);
        const formatted = "请处理以下审阅意见 " + notes.join(" · ").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
        try {
          await client.ptyWriteInputConfirmed(terminal.pty_id, formatted);
        } catch (error) {
          throw new Error("粘贴批注失败，草稿已保留 · " + (error as Error).message);
        }
      } else {
        await client.workspaceSubmitReviewBatch(batch);
      }
      if (terminal ? gateway.isPtyRemoved(terminal) : gateway.isThreadDeleted(id)) return;
      setReviews(current => {
        const draft = current[reviewId];
        if (terminal && draft && draft !== review) {
          // AnnotateDiffView replaces an annotation on edit, so only unchanged objects were sent.
          const submitted = new Set(review.annotations);
          const annotations = draft.annotations.filter(note => !submitted.has(note));
          const active = draft.editing === undefined ? undefined : draft.annotations[draft.editing];
          const editing = active && !submitted.has(active) ? annotations.indexOf(active) : undefined;
          const summary = draft.summary === review.summary ? "" : draft.summary;
          return { ...current, [reviewId]: { annotations, editing, summary } };
        }
        const next = { ...current };
        delete next[reviewId];
        return next;
      });
      setSent(reviewId);
    });
  }

  const goBindWorkspace = () => {
    startNewDraft();
    setTab("files");
    setInspector(false);
    setTimeout(() => composerRef.current?.focus(), 0);
  };

  // Standalone PTYs address their workspace by PTY id in both fields.
  const diff = !terminal && !thread ? (
    <DiffEmptyState
      title="当前对话未绑定 Git 仓库，暂无代码变更"
      description="选择一个已绑定代码仓库的对话或终端，或在对话输入框左下角选择本地 Git 仓库目录后查看变更。"
      onBindWorkspace={goBindWorkspace}
    />
  ) : !terminal && thread && !thread.workspace_path?.trim() ? (
    <DiffEmptyState
      title="当前对话未绑定 Git 仓库，暂无代码变更"
      description="该对话尚未绑定工作区目录。可新建绑定 Git 仓库的对话，或在输入框左下角选择本地代码仓目录。"
      onBindWorkspace={goBindWorkspace}
    />
  ) : !terminal && !turn ? (
    <DiffEmptyState
      title="此对话暂无可审阅的轮次"
      description="发送首轮编码任务并产生文件改动后，可在此逐行审阅与打回批注。"
      onBindWorkspace={goBindWorkspace}
    />
  ) : (
    <WorkspaceReview key={reviewId + "/" + turn?.turn_id + "/" + file?.request} client={client}
      target_node_id={remoteId}
      thread_id={reviewThread?.thread_id ?? terminal!.pty_id} turn_id={turn?.turn_id ?? terminal!.pty_id}
      live={!!terminal?.running} initialPath={file?.path}
      submitLabel={terminal && "粘贴批注到 TUI"} busy={busy && !terminal} draft={review}
      readOnly={!!terminal && (busy || !terminal.running || terminal.session_kind.kind === "plain_shell")}
      onBindWorkspace={goBindWorkspace}
      onDraft={next => {
        setSent("");
        setReviews(current => ({ ...current, [reviewId]: next }));
      }} onSubmitReviewBatch={submitReview} />
  );

  const feedback = terminalIssue && review.annotations.length > 0
    ? <div role="alert">{terminalIssue}，批注草稿已保留</div>
    : sent && sent === reviewId && <div className="row review-sent" role="status">
    <span className="grow">{terminal ? "已粘贴到终端输入框" : "已打回原会话"}</span>
    <Button onClick={() => {
      pinned.current = true;
      setSent("");
      navigatePage("studio");
      setInspector(false);
      setTab("files");
    }}>{terminal ? "查看终端" : "查看对话"}</Button>
  </div>;

  const enabledDegradedSlots = useMemo(() => {
    if (!snapshot) return [];
    const rawDegraded = gateway.degradedCapabilitiesByNode[snapshot.node_id] ?? [];
    if (rawDegraded.length === 0) return [];
    const enabledKeys = new Set(
      snapshot.agent_configs.filter(slot => slot.enabled === true).map(slot => adapterKey(slot.adapter)),
    );
    return rawDegraded.filter(slot => enabledKeys.has(slot));
  }, [snapshot, gateway.degradedCapabilitiesByNode]);

  const degradedNoticeKey = snapshot && enabledDegradedSlots.length > 0
    ? `${snapshot.node_id}:${enabledDegradedSlots.join(",")}`
    : "";

  const degradedNotice = degradedNoticeKey && dismissedDegradedKey !== degradedNoticeKey && (
    <div role="alert" className="row notice-banner-warn">
      <IconAlertTriangle size={14} className="notice-banner-icon" />
      <span className="grow">
        模型能力刷新部分降级（{enabledDegradedSlots.map(slot => adapterSlotDisplayName(slot)).join(", ")}），已保留原有模型候选
      </span>
      <Button
        aria-label="关闭提示"
        title="关闭提示"
        onClick={() => setDismissedDegradedKey(degradedNoticeKey)}
      >
        <IconClose size={13} />
      </Button>
    </div>
  );

  function errorAlert(message: string | undefined, clear: (message: string) => void) {
    return message && <div role="alert" className="row">
      <span className="grow">{message}</span>
      <Button aria-label="关闭错误" onClick={() => clear("")}><IconClose size={14} /></Button>
    </div>;
  }
  const error = errorAlert(gateway.error, setError);
  const canCancelRename = !busy || state !== "connected";
  const setWorkspaceRenameError = (error: string) => setRenamingWorkspace(cur => cur && { ...cur, error });
  const setProjectRenameError = (error: string) => setRenamingProject(cur => cur && { ...cur, error });
  const reviewingInInspector = !zen && inspector && tab === "diff" && page === "studio";
  const approvalSheetOpen = page === "studio" && approvalsOpen && !sidebarCollapsed && !zen &&
    window.matchMedia("(max-width: 1000px)").matches;

  function manage(id: string) {
    navigatePage("settings");
    setSavedProvider("");
    void gateway.selectSettings(id);
  }

  const [openTicket, setOpenTicket] = useState<TicketRecord>();
  const ticketInbox = gateway.tickets.filter(t => inTicketInbox(t, local?.node_id));
  const ticketCount = gateway.tickets.filter(t => needsOwner(t, local?.node_id)).length;
  const inboxUnreadCount = requests.length + gateway.inboxAlerts.length + ticketInbox.length;

  function syncProbingNodes() {
    if (!mountedRef.current) return;
    const active: Record<string, boolean> = {};
    for (const key of inFlightProbesRef.current.keys()) {
      const sep = key.lastIndexOf(":");
      const nodeIdKey = sep >= 0 ? key.slice(0, sep) : key;
      active[nodeIdKey] = true;
    }
    setProbingNodes(cur => {
      const curKeys = Object.keys(cur);
      const nextKeys = Object.keys(active);
      if (curKeys.length === nextKeys.length && nextKeys.every(k => cur[k] === active[k])) {
        return cur;
      }
      return active;
    });
  }

  function runNodeAgentsProbe(targetId: string, revision: number, options?: { manual?: boolean }): Promise<void> {
    const probeKey = `${targetId}:${revision}`;
    const existing = inFlightProbesRef.current.get(probeKey);
    if (existing) {
      return existing;
    }
    if (options?.manual) {
      failedAutoProbeKeysRef.current.delete(probeKey);
      setError("");
    }
    const promise = client
      .nodeAgentsProbe({ target_node_id: targetId })
      .then(
        probes => {
          if (!mountedRef.current) return;
          completedAutoProbeKeysRef.current.add(probeKey);
          failedAutoProbeKeysRef.current.delete(probeKey);
          gateway.applyAgentProbes(targetId, probes);
        },
        err => {
          if (!mountedRef.current) return;
          failedAutoProbeKeysRef.current.add(probeKey);
          const message = (err as Error)?.message || String(err);
          setError("引擎探测失败 · " + message);
        },
      )
      .finally(() => {
        if (inFlightProbesRef.current.get(probeKey) === promise) {
          inFlightProbesRef.current.delete(probeKey);
        }
        syncProbingNodes();
      });
    inFlightProbesRef.current.set(probeKey, promise);
    syncProbingNodes();
    return promise;
  }

  useEffect(() => {
    if (state !== "connected") {
      inFlightProbesRef.current.clear();
      completedAutoProbeKeysRef.current.clear();
      failedAutoProbeKeysRef.current.clear();
      setProbingNodes({});
      return;
    }
    const targetNode =
      page === "settings"
        ? settings && settings.node_id === settingsId
          ? settings
          : undefined
        : page === "studio" && snapshot && snapshot.agent_configs.every(slot => !slot.enabled)
          ? snapshot
          : undefined;
    if (!targetNode || targetNode.agent_probes.length > 0) return;
    const probeKey = `${targetNode.node_id}:${targetNode.config_revision}`;
    if (
      completedAutoProbeKeysRef.current.has(probeKey) ||
      failedAutoProbeKeysRef.current.has(probeKey) ||
      inFlightProbesRef.current.has(probeKey)
    ) {
      return;
    }
    void runNodeAgentsProbe(targetNode.node_id, targetNode.config_revision);
  }, [
    page,
    settingsId,
    settings?.node_id,
    settings?.config_revision,
    settings?.agent_probes.length,
    snapshot?.node_id,
    snapshot?.config_revision,
    snapshot?.agent_probes.length,
    snapshot?.agent_configs,
    state,
    client,
  ]);

  const snapshotCapSig = snapshot ? agentConfigsCapabilitySig(snapshot) : "";
  const settingsTarget = page === "settings" && settings?.node_id === settingsId && online.some(n => n.id === settingsId)
    ? settings : undefined;
  const settingsCapSig = settingsTarget ? agentConfigsCapabilitySig(settingsTarget) : "";
  useEffect(() => {
    if (state !== "connected") return;
    for (const [node, sig] of [[snapshot, snapshotCapSig], [settingsTarget, settingsCapSig]] as const) {
      if (!node) continue;
      const prevSig = gateway.getCapabilitiesConfigSig(node.node_id);
      if (prevSig !== sig) void gateway.loadNodeCapabilities(node.node_id, prevSig !== undefined, sig, node.config_revision);
    }
  }, [state, snapshot?.node_id, snapshot?.config_revision, snapshotCapSig,
    settingsTarget?.node_id, settingsTarget?.config_revision, settingsCapSig]);

  const modelSources = {
    connected: state === "connected",
    capabilitiesByNode: gateway.capabilitiesByNode,
    degradedCapabilitiesByNode: gateway.degradedCapabilitiesByNode,
    loadingCapabilities: gateway.loadingCapabilities,
    onRefreshCapabilities: (id: string) => gateway.loadNodeCapabilities(id, true),
  };

  const isWorkspaceView = page === "studio";
  const currentDestination = isWorkspaceView && approvalsOpen ? "inbox" : page;
  const rail = <>
    {navigation.map(([key, label, Icon]) => <Button key={key} aria-label={label} title={label}
      aria-pressed={currentDestination === key} className={"rail-" + key}
      onClick={() => navigate(key)}>
      <Icon size={18} />
      {key === "tickets" && ticketCount > 0 && <span className="count">{ticketCount}</span>}
      {key === "inbox" && inboxUnreadCount > 0 && <span className="count">{inboxUnreadCount}</span>}
    </Button>)}
    <Button className="rail-theme" aria-label={dark ? "切换浅色" : "切换深色"}
      title={dark ? "切换浅色主题" : "切换深色主题"} onClick={toggleTheme}>
      {dark ? <IconSun size={18} /> : <IconMoon size={18} />}
    </Button>
  </>;

  const pendingThreadIds = useMemo(() => new Set(requests.map(r => r.thread_id)), [requests]);
  const activeThreadRequests = useMemo(() => {
    const pending = requests.filter(r => r.thread_id === thread?.thread_id && r.node_id === thread?.origin_node_id);
    const index = pending.findIndex(r => r.request_id === approvalFocus?.requestId);
    if (index > 0) pending.unshift(...pending.splice(index, 1));
    return pending;
  }, [requests, thread, approvalFocus]);
  useEffect(() => {
    if (!focusPending.current || !approvalFocus || approvalFocus.threadId !== thread?.thread_id || !isWorkspaceView) return;
    if (activeThreadRequests[0]?.request_id !== approvalFocus.requestId) return;
    const input = document.querySelector<HTMLInputElement>(".approval-bar input");
    if (input && !input.disabled) {
      focusPending.current = false;
      input.focus();
    }
  }, [approvalFocus, activeThreadRequests, thread?.thread_id, isWorkspaceView, activeSubState?.status, busy, pendingSwitch]);

  const activeThreadApprovalGuard: ApprovalSwitchGuard | null = (() => {
    if (!thread) return null;
    const threadId = thread.thread_id;
    const now = Date.now();
    let entry = approvalGuardByThreadRef.current.get(threadId);
    if (!entry) {
      entry = { activeIds: new Set(), lastRequestId: "", guardUntilMs: 0, guardedRequestId: null };
      approvalGuardByThreadRef.current.set(threadId, entry);
    }
    const nextIds = new Set(activeThreadRequests.map(r => r.request_id));
    if (activeThreadRequests.length === 0) {
      if (entry.activeIds.size > 0 && entry.lastRequestId) {
        entry.guardUntilMs = Math.max(entry.guardUntilMs, now + APPROVAL_AUTO_SWITCH_GUARD_MS);
      }
      entry.activeIds = nextIds;
      entry.guardedRequestId = null;
      return null;
    }
    const primaryId =
      entry.lastRequestId && nextIds.has(entry.lastRequestId)
        ? entry.lastRequestId
        : activeThreadRequests[0]!.request_id;
    if (entry.lastRequestId && !nextIds.has(entry.lastRequestId) && primaryId !== entry.lastRequestId) {
      if (entry.activeIds.size > 0) {
        entry.guardUntilMs = Math.max(entry.guardUntilMs, now + APPROVAL_AUTO_SWITCH_GUARD_MS);
      }
      if (now < entry.guardUntilMs) {
        entry.guardedRequestId = primaryId;
      } else {
        entry.guardedRequestId = null;
        entry.guardUntilMs = 0;
      }
    } else if (entry.guardedRequestId && now >= entry.guardUntilMs) {
      entry.guardedRequestId = null;
      entry.guardUntilMs = 0;
    }
    entry.lastRequestId = primaryId;
    entry.activeIds = nextIds;
    if (entry.guardedRequestId && nextIds.has(entry.guardedRequestId) && now < entry.guardUntilMs) {
      return { requestId: entry.guardedRequestId, untilMs: entry.guardUntilMs };
    }
    return null;
  })();

  const hasPendingLocalTurn = Boolean(thread && gateway.turnClockByThread[thread.thread_id]?.pendingLocal);
  const composerThreadRunning = Boolean(active) || (Boolean(thread) && (promptInFlight || hasPendingLocalTurn));
  const activeTurnId = active && last ? last.turn_id : activeThreadRequests[0]?.turn_id;
  const activeTurnStartedEvent = activeTurnId
    ? events.findLast(ev => ev.event_kind === "turn_started" && ev.turn_id === activeTurnId)
    : undefined;
  const activeTurnFrozenPermissionMode = readTurnStartedPermissionMode(activeTurnStartedEvent);
  const persistedThreadPermissionMode: PermissionMode | undefined = thread
    ? normalizePermissionMode(thread.permission_mode)
    : undefined;
  const activeEffectivePermissionMode: PermissionMode | undefined = thread
    ? ((composerThreadRunning || activeThreadRequests.length > 0) && activeTurnFrozenPermissionMode
        ? activeTurnFrozenPermissionMode
        : persistedThreadPermissionMode)
    : undefined;

  const sidebarThreadItems = useMemo<SidebarThreadItem[]>(() => threads.map(t => {
    const lastEvent = gateway.events[t.thread_id]?.at(-1);
    const threadStatus: SidebarThreadItem["status"] = pendingThreadIds.has(t.thread_id)
      ? "awaiting_permission"
      : (lastEvent && lastEvent.seq >= t.last_seq ? turnActive(lastEvent) : t.status === "running" || t.status === "awaiting_permission")
        ? "running"
        : (lastEvent ? lastEvent.event_kind === "turn_failed" : t.status === "failed")
          ? "failed"
          : "idle";
    return { thread: t, title: title(t), status: threadStatus };
  }), [threads, gateway.events, pendingThreadIds]);

  const sourceThreadId = transfer && "thread_id" in transfer.session ? transfer.session.thread_id : undefined;
  const sourceStatus = sidebarThreadItems.find(item => item.thread.thread_id === sourceThreadId)?.status;

  const cmdKShortcut = formatShortcut("K", desktop.platform);
  const cmdBShortcut = formatShortcut("B", desktop.platform);
  const cmdCommaShortcut = formatShortcut(",", desktop.platform);

  const menuActionsRef = useRef({
    onNewChat: () => {},
    onSettings: () => {},
    onToggleSidebar: () => {},
    onCommandPalette: () => {},
  });
  menuActionsRef.current = {
    onNewChat: startNewDraft,
    onSettings: () => {
      navigatePage("settings");
      setTab("files");
    },
    onToggleSidebar: () => {
      if (pageRef.current === "studio") {
        setSidebarCollapsed(value => !value);
      }
    },
    onCommandPalette: () => setCmdkOpen(open => !open),
  };

  useEffect(() => {
    if (!desktop.isDesktop) return;
    return desktop.controller.subscribeMenuAction(action => {
      if (action === "new-chat") menuActionsRef.current.onNewChat();
      else if (action === "settings") menuActionsRef.current.onSettings();
      else if (action === "toggle-sidebar") menuActionsRef.current.onToggleSidebar();
      else if (action === "command-palette") menuActionsRef.current.onCommandPalette();
    });
  }, [desktop.controller, desktop.isDesktop]);

  const commandItems: CommandItem[] = [
    ...navigation.map(([key, label, Icon]) => ({
      id: "nav:" + key,
      label: `切换到 ${label}`,
      group: "工作台",
      keywords: [key, label],
      shortcut: key === "settings" ? cmdCommaShortcut : undefined,
      icon: <Icon size={15} />,
      onSelect: () => navigate(key),
    })),
    {
      id: "action:new-chat",
      label: "新建对话",
      group: "快捷操作",
      keywords: ["chat", "new", "对话"],
      icon: <IconPlus size={15} />,
      onSelect: startNewDraft,
    },
    {
      id: "action:open-terminal",
      label: "打开终端",
      group: "快捷操作",
      keywords: ["shell", "pty", "terminal", "终端"],
      shortcut: formatControlShortcut("`", desktop.platform),
      icon: <IconTerminal size={15} />,
      onSelect: () => {
        if (!nodeId || !prefs) return;
        if (online.length > 1 || !activeDevice?.online) setShellMenu(true);
        else openShell();
      },
    },
    ...(snapshot && prefs ? [{
      id: "action:new-worker",
      label: "新建 Worker",
      group: "快捷操作",
      keywords: ["worker", "launch", "tui"],
      icon: <IconPlus size={15} />,
      onSelect: () => setLauncher(snapshot),
    }] : []),
    ...(isWorkspaceView ? [{
      id: "action:toggle-sidebar",
      label: sidebarCollapsed ? "展开侧栏" : "折叠侧栏",
      group: "快捷操作",
      keywords: ["sidebar", "collapse", "侧栏"],
      shortcut: cmdBShortcut,
      icon: <IconSidebarToggle size={15} />,
      onSelect: () => setSidebarCollapsed(value => !value),
    }] : []),
    {
      id: "action:toggle-theme",
      label: dark ? "切换到浅色主题" : "切换到深色主题",
      group: "快捷操作",
      keywords: ["theme", "dark", "light", "主题", "浅色", "深色"],
      icon: dark ? <IconSun size={15} /> : <IconMoon size={15} />,
      onSelect: toggleTheme,
    },
    ...threads.map(t => ({
      id: "thread:" + t.thread_id,
      label: title(t),
      group: "最近对话",
      description: adapterDisplayName(t.adapter, { compact: true }),
      keywords: [t.thread_id, t.workspace_path ?? "", adapterKey(t.adapter), adapterDisplayName(t.adapter, { compact: true })],
      icon: <IconChat size={15} />,
      onSelect: () => select(t.thread_id),
    })),
    ...terminals.map(t => ({
      id: "terminal:" + t.pty_id,
      label: t.title,
      group: "终端会话",
      description: t.cwd,
      keywords: [t.pty_id, t.cwd, deviceName(t.origin_node_id)],
      icon: <IconTerminal size={15} />,
      onSelect: () => select(terminalKey(t)),
    })),
  ];

  const menuPlatform = desktop.platform;
  const closeShortcut = formatMenuShortcut("W", menuPlatform);
  const renameShortcut = formatMenuShortcut("R", menuPlatform);

  function openMenuAt(
    event: MouseEvent | React.KeyboardEvent, items: ContextMenuEntry[], ariaLabel: string,
    target?: string | SessionMenu | { botId: string } | { roomId: string },
  ) {
    const createIn = typeof target === "string" ? target : undefined;
    if (shouldIgnoreContextMenuEvent(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    const botId = typeof target === "object" && "botId" in target ? target.botId : undefined;
    const roomId = typeof target === "object" && "roomId" in target ? target.roomId : undefined;
    // Keep compact triggers mounted until selection so Escape can restore focus.
    if (!botId && !roomId && event.currentTarget instanceof Element && event.currentTarget.closest(".sheet.left")) setSidebarCollapsed(true);
    const x = "clientX" in event ? event.clientX : 0;
    const y = "clientY" in event ? event.clientY : 0;
    const hasCoords = x !== 0 || y !== 0;
    const rect = !hasCoords && event.currentTarget instanceof Element
      ? event.currentTarget.getBoundingClientRect()
      : null;
    if (createIn) retryCreationPreview(creationNodeId(createIn));
    setContextMenu({
      x: rect ? rect.left : x,
      y: rect ? rect.bottom + 4 : y,
      items,
      ariaLabel,
      createIn,
      session: typeof target === "object" && "wsId" in target ? target : undefined,
      botId, roomId,
      returnFocusTo: typeof target === "object" && event.target instanceof Element
        ? event.target.closest("button") ?? event.currentTarget.querySelector("button") ?? undefined : undefined,
    });
  }

  function selectSession(wsId: string, tabId: string, nodeId?: string) {
    closeContextMenu();
    const tab = getWorkspaceTabState(workspaceTabsByIdRef.current, wsId).tabs.find(t => t.id === tabId);
    if (sidebarPrefs.unreadThreadIds?.includes(tabId)) {
      updateSidebarPrefs(cur => ({ ...cur, unreadThreadIds: cur.unreadThreadIds?.filter(id => id !== tabId) }));
    }
    if (tab && (!nodeId || tab.nodeId === nodeId)) return activateWorkspaceTabItem(wsId, tab);
    if (nodeId && tabId.startsWith("pty/")) {
      const pty = terminalsRef.current.find(t => terminalKey(t) === tabId && t.origin_node_id === nodeId);
      if (!pty) return;
      if (conflictingTerminalTab(pty)) return setError("已有同 ID 的其他设备终端，请先关闭其标签。");
      bumpChatNavEpoch();
      activate(pty);
    } else select(tabId);
  }

  function viewThreadDiff(t: ThreadSummary, wsId: string) {
    const tab = getWorkspaceTabState(workspaceTabsByIdRef.current, wsId).tabs.find(tab => tab.id === t.thread_id);
    const expected = tab && { workspaceId: wsId, instanceKey: getWorkspaceTabInstanceKey(tab) };
    const active = activeSubRef.current;
    bumpChatNavEpoch();
    void run(async () => {
      if (active?.threadId !== t.thread_id || active.status !== "ready" || idRef.current !== t.thread_id) {
        if (!await selectThread(t, { expectedTab: expected })) return;
      }
      showDiff();
    });
  }

  function stopThread(t: ThreadSummary) {
    const { thread_id } = t;
    const target_node_id = threadStorageNodeId(thread_id, local?.node_id, t.origin_node_id);
    void run(async () => {
      // thread.list has no turn ID. Acquire the shared replay without switching tabs.
      const sub = client.threadSubscribe({ thread_id, after_seq: maxEventSeq(gateway.getThreadEventsSnapshot(thread_id)) });
      try {
        await sub;
        gateway.flushPendingThreadEvents(thread_id);
        const last = await gateway.waitForTurnEvent(thread_id, event => event.seq >= t.last_seq);
        if (!last || !turnActive(last)) return;
        const turn_id = last.turn_id;
        await cancelTurn({ thread_id, target_node_id, turn_id });
        // The cancel acknowledgement precedes turn_cancelled. Keep the subscription through that event.
        await gateway.waitForTurnEvent(thread_id, event => event.turn_id !== turn_id || isTerminalTurnEvent(event));
      } finally {
        await sub.unsubscribe();
      }
    });
  }

  function requestPtyRemoval(ptyId: string, nodeId?: string) {
    const rows = terminalsRef.current.filter(t => t.pty_id === ptyId && (!nodeId || t.origin_node_id === nodeId));
    if (rows.length > 1) return setError("多个设备有同 ID 的终端，请使用会话右键菜单。");
    const pty = rows[0];
    if (!pty) return;
    const session = { origin_node_id: pty.origin_node_id, pty_id: ptyId };
    if (pty.running) {
      setRemoval({ session, title: sidebarPrefs.terminalCustomTitles?.[ptyId] || pty.title });
    } else {
      void run(() => removeSession(session, false));
    }
  }

  async function removeSession(session: RemovedSession, force: boolean) {
    const target_node_id = session.origin_node_id;
    if (client.state !== "connected" || !onlineNodeIdsRef.current.has(target_node_id)) {
      throw new Error(deviceName(target_node_id) + " 离线，请重新连接后重试");
    }
    const params = { target_node_id, ...(force && { force: true }) };
    if ("thread_id" in session) {
      const result = await client.threadDelete({ ...params, thread_id: session.thread_id });
      if (result?.deleted !== true || result.thread_id !== session.thread_id) {
        throw new Error("设备未确认删除该会话，请刷新后重试");
      }
    } else {
      const result = await client.ptyRemove({ ...params, pty_id: session.pty_id });
      if (result?.removed !== true || result.pty_id !== session.pty_id) {
        throw new Error("设备未确认清除该终端，请刷新后重试");
      }
    }
    applyRemoval(session);
  }

  function renderRemovalDialog({ session, title, pending, conflict, error, checkingQueue }: RemovalPrompt) {
    const node = session.origin_node_id;
    const offline = state !== "connected" || !onlineNodeIdsRef.current.has(node);
    const threadId = "thread_id" in session ? session.thread_id : undefined;
    const sessionId = "thread_id" in session ? session.thread_id : session.pty_id;
    const item = threadId && sidebarThreadItems.find(row => row.thread.thread_id === threadId);
    const running = !!item && (item.status === "running" || item.status === "awaiting_permission");
    const count = threadId && gateway.queueLoadedByThread[threadId] ? gateway.queueByThread[threadId]?.length ?? 0 : null;
    const force = !threadId || !!conflict || running;
    async function confirm() {
      if (offline || pending || checkingQueue) return;
      setRemoval({ session, title, pending: true, conflict });
      try {
        await removeSession(session, force);
      } catch (err) {
        const hasConflict = Boolean(conflict || (err as { code?: number }).code === 409);
        setRemoval(cur => cur?.session === session
          ? { session, title, conflict: hasConflict, error: err instanceof Error ? err.message : String(err) }
          : cur);
      }
    }
    return <Dialog title={threadId ? "永久删除会话" : "停止并清除终端"} open
      onOpenChange={open => { if (!open && !pending) setRemoval(null); }}>
      <div className="session-removal">
        <strong>{title}</strong>
        <div className="meta">{threadId && "存储设备 "}{deviceName(node)} · ID {sessionId.length > 8 ? "…" : ""}{sessionId.slice(-8)}</div>
        <div className="meta">{threadId ? <>
          {running ? "正在运行" : conflict ? "状态冲突" : "当前未运行"} · {checkingQueue ? "正在确认排队消息…" : count === null
            ? "排队状态未确认" : count ? count + " 条排队消息" : "无排队消息"}
        </> : "正在运行"}</div>
        {threadId ? <>
          <p>{force && "将停止当前运行并撤回待审批请求。"}会话历史和排队消息将永久删除，无法恢复。</p>
          <p>仅删除 Hitch 会话记录，不会删除工作区目录、代码文件或 Git 历史。</p>
        </> : <p>将停止终端及其子进程，永久清除终端记录和输出。未保存的工作可能丢失。</p>}
        {offline ? <p role="alert">设备离线，请重新连接后重试。</p> : error && <p role="alert">{error}</p>}
      </div>
      <div className="row justify-end">
        <Button disabled={pending} onClick={() => setRemoval(null)}>取消</Button>
        <Button className="danger danger-outline" disabled={offline || pending || checkingQueue} onClick={confirm}>
          {pending ? "处理中…" : !threadId ? "停止并清除" : force ? "停止并删除" : "永久删除"}
        </Button>
      </div>
    </Dialog>;
  }

  function sessionMenu({ wsId, item, isTab }: SessionMenu): ContextMenuEntry[] {
    const entries: ContextMenuEntry[] = [];
    const { id, label } = item;
    if (!isTab || item.isDraft) entries.push({
      type: "item", id: "open", label: "打开", icon: item.kind === "chat" ? <IconChat /> : <IconTerminal />,
      onSelect: () => selectSession(wsId, id, item.nodeId),
    });
    const closeView = () => closeTabInActiveWorkspace(id, wsId, true);
    if (item.isDraft) {
      entries.push({ type: "separator" }, { type: "item", id: "discard", label: "关闭并丢弃草稿", icon: <IconTrash />, danger: true, onSelect: closeView });
      return entries;
    }
    let stop: (() => void) | undefined;
    let remove: (() => void) | undefined;
    const terminal = item.kind === "terminal";
    if (terminal) {
      const ptyId = id.slice("pty/".length);
      const pty = terminals.find(t => t.pty_id === ptyId && t.origin_node_id === item.nodeId);
      entries.push(
        { type: "item", id: "rename", label: "更改终端标题…", icon: <IconPencil />,
          onSelect: () => setRenamingTerminal({ ptyId, value: label }) },
        { type: "item", id: "handoff", label: "交接…", icon: <IconHandoff />, disabled: busy || !pty,
          onSelect: () => pty && startTransfer(pty, label) },
        { type: "item", id: "copy", label: "复制终端 ID", icon: <IconCopy />,
          onSelect: () => copyTextToClipboard(ptyId, setError) },
      );
      if (pty?.running) stop = () => void run(() => stopTerminal(pty));
      if (pty) remove = () => requestPtyRemoval(ptyId, pty.origin_node_id);
    } else {
      const entry = sidebarThreadItems.find(row => row.thread.thread_id === id && row.thread.origin_node_id === item.nodeId);
      const t = entry?.thread;
      const pinned = sidebarPrefs.pinnedThreadIds?.includes(id);
      const unread = sidebarPrefs.unreadThreadIds?.includes(id);
      entries.push(
        { type: "item", id: "diff", label: "查看变更", icon: <IconDiff />, disabled: busy || !t,
          onSelect: () => t && viewThreadDiff(t, wsId) },
        { type: "item", id: "handoff", label: "交接…", icon: <IconHandoff />, disabled: busy || !t,
          onSelect: () => t && startTransfer(t, label) },
        { type: "item", id: "pin", label: pinned ? "取消置顶" : "置顶", icon: <IconPin />,
          onSelect: () => updateSidebarPrefs(cur => ({ ...cur, pinnedThreadIds: toggleStringId(cur.pinnedThreadIds, id) })) },
        { type: "item", id: "unread", label: unread ? "标记为已读" : "标记为未读", icon: <IconBell />,
          onSelect: () => updateSidebarPrefs(cur => ({ ...cur, unreadThreadIds: toggleStringId(cur.unreadThreadIds, id) })) },
        { type: "item", id: "copy", label: "复制会话 ID", icon: <IconCopy />,
          onSelect: () => copyTextToClipboard(id, setError) },
      );
      if (t && (entry.status === "running" || entry.status === "awaiting_permission")) stop = () => stopThread(t);
      if (t?.thread_kind === "direct" && !t.bot_id) remove = () => {
        const host = threadStorageNodeId(id, local?.node_id, t.origin_node_id);
        const session = { thread_id: id, origin_node_id: host };
        const checkingQueue = onlineNodeIdsRef.current.has(host);
        setRemoval({ session, title: label, checkingQueue });
        if (checkingQueue) void gateway.loadThreadQueue(id).finally(() => {
          setRemoval(cur => cur?.session === session ? { ...cur, checkingQueue: false } : cur);
        });
      };
    }
    if (stop || isTab) entries.push({ type: "separator" });
    if (stop) entries.push({ type: "item", id: "stop", label: terminal ? "停止终端" : "停止运行",
      icon: <IconStop />, disabled: busy, onSelect: stop });
    if (isTab) entries.push({ type: "item", id: "close", label: "关闭标签", icon: <IconClose />,
      description: terminal ? "仅关闭视图，保留终端及其进程" : "仅关闭视图，保留会话记录", onSelect: closeView });
    if (remove) entries.push({ type: "separator" }, {
      type: "item", id: "remove", label: terminal ? "彻底清除" : "永久删除…",
      icon: <IconTrash />, danger: true, onSelect: remove,
    });
    return entries;
  }

  function handleProjectContextMenu(group: SidebarProjectGroup, event: MouseEvent) {
    const collapsedGroup = Boolean(sidebarPrefs.collapsedProjectIds?.includes(group.id));
    const project = group.project;
    openMenuAt(event, [
      {
        type: "item",
        id: "project-new-ws",
        label: "新建工作区",
        icon: <IconPlus size={15} />,
        disabled: busy || !project,
        onSelect: () => {
          if (project) openCreateWorkspaceDialog(project);
        },
      },
      {
        type: "item",
        id: "project-rename",
        label: "重命名项目",
        icon: <IconPencil size={15} />,
        disabled: busy || !project,
        onSelect: () => {
          if (project) setRenamingProject({ project, value: project.name });
        },
      },
      {
        type: "item",
        id: "project-toggle",
        label: collapsedGroup ? "展开分组" : "折叠分组",
        icon: collapsedGroup ? <IconChevronRight size={15} /> : <IconChevronDown size={15} />,
        onSelect: () => updateSidebarPrefs(cur => ({
          ...cur,
          collapsedProjectIds: toggleStringId(cur.collapsedProjectIds, group.id),
        })),
      },
      { type: "separator" },
      {
        type: "item",
        id: "project-hide",
        label: "在侧边栏中隐藏",
        icon: <IconEyeOff size={15} />,
        disabled: group.isHome,
        onSelect: () => updateSidebarPrefs(cur => ({
          ...cur,
          hiddenProjectIds: toggleStringId(cur.hiddenProjectIds, group.id),
        })),
      },
      {
        type: "item",
        id: "project-delete",
        label: "删除项目",
        icon: <IconTrash size={15} />,
        danger: true,
        disabled: busy || !project,
        onSelect: () => {
          if (!project) return;
          void run(async () => {
            await gateway.deleteProject(project.project_id);
          });
        },
      },
    ], `项目 ${group.name} 菜单`);
  }

  function toggleHiddenWorkspace(id: string) {
    updateSidebarPrefs(cur => ({ ...cur, hiddenWorkspaceIds: toggleStringId(cur.hiddenWorkspaceIds, id) }));
  }

  async function removeWorkspace(id: string) {
    if (!await gateway.deleteMount(id)) return;
    updateSidebarPrefs(cur => ({
      ...cur,
      hiddenWorkspaceIds: cur.hiddenWorkspaceIds?.filter(mountId => mountId !== id),
      collapsedWorkspaceIds: cur.collapsedWorkspaceIds?.filter(mountId => mountId !== id),
    }));
    if (activeWorkspaceIdRef.current === id) selectWorkspace(HOME_WORKSPACE_ID);
  }

  function handleWorkspaceContextMenu(ws: SidebarWorkspaceItem, event: MouseEvent) {
    openMenuAt(event, [
      { type: "separator" },
      {
        type: "item",
        id: "ws-rename",
        label: "重命名工作区",
        icon: <IconPencil size={15} />,
        disabled: busy,
        onSelect: () => setRenamingWorkspace({ mount: ws.mount, value: ws.mount.label ?? ws.name }),
      },
      {
        type: "item",
        id: "ws-copy-path",
        label: "复制路径",
        icon: <IconCopy size={15} />,
        onSelect: () => copyTextToClipboard(ws.mount.local_path, gateway.setError),
      },
      { type: "separator" },
      {
        type: "item",
        id: "ws-hide",
        label: "隐藏工作区",
        icon: <IconEyeOff size={15} />,
        onSelect: () => toggleHiddenWorkspace(ws.id),
      },
      {
        type: "item",
        id: "ws-remove",
        label: "移除工作区",
        icon: <IconTrash size={15} />,
        danger: true,
        disabled: busy,
        onSelect: () => void removeWorkspace(ws.id),
      },
    ], `工作区 ${ws.name} 菜单`, ws.id);
  }

  const verticalSplit: ContextMenuEntry = {
    type: "item", id: "split-down", label: layout === "down" ? "退出分屏" : "向下拆分",
    onSelect: () => setLayout(layout === "down" ? "single" : "down"),
  };

  function handleTerminalContextMenu(pty: PtySessionSummary, event: MouseEvent) {
    const pinned = Boolean(sidebarPrefs.pinnedTerminalIds?.includes(pty.pty_id));
    const currentTitle = sidebarPrefs.terminalCustomTitles?.[pty.pty_id]?.trim() || pty.title;
    const currentColor = sidebarPrefs.terminalColors?.[pty.pty_id] ?? "";
    const activeWsTabCount = getWorkspaceTabState(workspaceTabsByIdRef.current, activeWorkspaceIdRef.current).tabs.length;
    const hasOthers = activeWsTabCount > 1;

    openMenuAt(event, [
      ...(hasOthers ? [verticalSplit] : []),
      {
        type: "item",
        id: "term-pin",
        label: pinned ? "取消固定" : "固定标签",
        icon: <IconPin size={15} />,
        onSelect: () => updateSidebarPrefs(cur => ({
          ...cur,
          pinnedTerminalIds: toggleStringId(cur.pinnedTerminalIds, pty.pty_id),
        })),
      },
      {
        type: "item",
        id: "term-copy-id",
        label: "复制终端 ID",
        icon: <IconCopy size={15} />,
        onSelect: () => copyTextToClipboard(pty.pty_id, gateway.setError),
      },
      { type: "separator" },
      {
        type: "item",
        id: "term-close",
        label: "关闭",
        icon: <IconClose size={15} />,
        shortcut: closeShortcut,
        danger: true,
        onSelect: () => closeTerminal(pty),
      },
      {
        type: "item",
        id: "term-close-others",
        label: "关闭其他",
        icon: <IconClose size={15} />,
        disabled: !hasOthers,
        onSelect: () => closeOtherTabs(terminalKey(pty)),
      },
      { type: "separator" },
      {
        type: "item",
        id: "term-rename",
        label: "更改标题",
        icon: <IconPencil size={15} />,
        shortcut: renameShortcut,
        onSelect: () => setRenamingTerminal({ ptyId: pty.pty_id, value: currentTitle }),
      },
      {
        type: "swatches",
        id: "term-color",
        label: "标签颜色",
        selectedId: currentColor,
        options: TAB_COLOR_SWATCHES,
        onSelect: swatchId => updateSidebarPrefs(cur => ({
          ...cur,
          terminalColors: { ...(cur.terminalColors ?? {}), [pty.pty_id]: swatchId },
        })),
      },
    ], `终端 ${currentTitle} 菜单`);
  }

  function handleWorkspaceTabContextMenu(tabItem: WorkspaceTabItem, event: MouseEvent) {
    const pty = tabItem.kind === "terminal" && terminalForTab(terminals, tabItem);
    if (pty) {
      handleTerminalContextMenu(pty, event);
      return;
    }
    const wsState = getWorkspaceTabState(workspaceTabsByIdRef.current, activeWorkspaceIdRef.current);
    const hasOthers = wsState.tabs.length > 1;
    const item = sidebarThreadItems.find(entry => entry.thread.thread_id === tabItem.id);
    openMenuAt(event, [
      ...(hasOthers ? [verticalSplit] : []),
      {
        type: "item",
        id: "tab-rename",
        label: "重命名标签",
        icon: <IconPencil size={15} />,
        onSelect: () => {
          const next = window.prompt("输入标签名称", tabItem.label);
          if (next !== null) {
            updateWorkspaceTabs(cur => renameWorkspaceTab(cur, activeWorkspaceIdRef.current, tabItem.id, next));
          }
        },
      },
      ...(item
        ? [
            {
              type: "item" as const,
              id: "tab-diff",
              label: "查看变更",
              icon: <IconDiff size={15} />,
              disabled: busy,
              onSelect: () => viewThreadDiff(item.thread, activeWorkspaceId),
            },
            {
              type: "item" as const,
              id: "tab-handoff",
              label: "换引擎接力",
              icon: <IconHandoff size={15} />,
              disabled: busy,
              onSelect: () => openHandoffForThread(item.thread),
            },
            {
              type: "item" as const,
              id: "tab-copy-id",
              label: "复制会话 ID",
              icon: <IconCopy size={15} />,
              onSelect: () => copyTextToClipboard(item.thread.thread_id, gateway.setError),
            },
          ]
        : []),
      { type: "separator" },
      {
        type: "item",
        id: "tab-close",
        label: "关闭当前标签",
        icon: <IconClose size={15} />,
        shortcut: closeShortcut,
        onSelect: () => closeTabInActiveWorkspace(tabItem.id),
      },
      {
        type: "item",
        id: "tab-close-others",
        label: "关闭其他标签",
        icon: <IconClose size={15} />,
        disabled: !hasOthers,
        onSelect: () => closeOtherTabs(tabItem.id),
      },
    ], `标签 ${tabItem.label} 菜单`);
  }

  function openCreateWorkspaceDialog(targetProject: ProjectSummary) {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    createWsDraftMountIdRef.current = `mnt-${suffix}`;
    setCreateWsError("");
    setCreateWsProject(targetProject);
    void gateway.refreshHosts().catch(() => {
      if (createWsProjectRef.current) {
        setCreateWsError("刷新主机状态失败，未能确认目标节点在线状态，请稍后重试");
      }
    });
  }

  async function handleCreateWorkspace(input: { nodeId: string; localPath: string; label?: string }) {
    const targetProject = createWsProjectRef.current;
    if (!targetProject || busy || createWsBusyRef.current) return;
    const targetNodeId = input.nodeId;
    const trimmedPath = input.localPath.trim();
    const trimmedLabel = input.label?.trim() ?? "";
    if (!targetNodeId || !trimmedPath) return;
    if (activeMounts.some(m => m.project_id === targetProject.project_id && m.node_id === targetNodeId &&
        normalizeFsPath(m.local_path) === normalizeFsPath(trimmedPath))) {
      setCreateWsError("此设备目录已绑定到该工程");
      return;
    }

    if (!createWsDraftMountIdRef.current) {
      const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      createWsDraftMountIdRef.current = `mnt-${suffix}`;
    }
    const mountId = createWsDraftMountIdRef.current;

    setCreateWsError("");
    gateway.setError("");
    createWsBusyRef.current = true;
    setCreateWsBusy(true);
    try {
      const currentHosts = gateway.getLatestHosts();
      if (!isNodeOnlineInHostsSnapshot(currentHosts, local?.node_id, targetNodeId)) {
        setCreateWsError("目标节点已离线，请确认在线节点后重试");
        return;
      }
      let confirmedHosts: HostsListResult | null;
      try {
        confirmedHosts = await gateway.refreshHosts();
      } catch {
        setCreateWsError("刷新主机状态失败，未能确认目标节点在线状态，请重试");
        return;
      }
      if (confirmedHosts === null) {
        setCreateWsError("主机状态正在并发刷新，未能确认目标节点在线状态，请重试");
        return;
      }
      const refreshedHosts = gateway.getLatestHosts();
      if (
        !isNodeOnlineInHostsSnapshot(confirmedHosts, local?.node_id, targetNodeId) ||
        !isNodeOnlineInHostsSnapshot(refreshedHosts, local?.node_id, targetNodeId)
      ) {
        setCreateWsError("目标节点已离线，请确认在线节点后重试");
        return;
      }

      const okMount = await gateway.upsertMount({
        mount_id: mountId,
        ...(trimmedLabel ? { label: trimmedLabel } : {}),
        project_id: targetProject.project_id,
        node_id: targetNodeId,
        role: "primary-dev",
        local_path: trimmedPath,
        strategy_kind: "in_place_exclusive",
        worktree_include: [],
        setup_commands: [],
        verify_commands: [],
      });
      if (!okMount) {
        setCreateWsError(gateway.error || "创建工作区失败，请重试");
        return;
      }
      createWsDraftMountIdRef.current = null;
      setCreateWsProject(null);
      setManagedProjectId("");
      setSidebarSearchQuery("");
      updateSidebarPrefs(cur => ({
        ...cur, collapsedProjectIds: cur.collapsedProjectIds?.filter(id => id !== targetProject.project_id),
      }));
      selectWorkspace(mountId);
    } finally {
      createWsBusyRef.current = false;
      setCreateWsBusy(false);
    }
  }

  function handleTerminalCanvasContextMenu(pty: PtySessionSummary, ctx: TerminalCanvasContextMenuEvent) {
    const isExited = ctx.exited || !pty.running;
    setContextMenu({
      x: ctx.clientX,
      y: ctx.clientY,
      ariaLabel: "终端画布菜单",
      items: [
        {
          type: "item",
          id: "canvas-copy",
          label: "复制选中文本",
          icon: <IconCopy size={15} />,
          disabled: !ctx.hasSelection,
          onSelect: () => { void ctx.copySelection(); },
        },
        {
          type: "item",
          id: "canvas-paste",
          label: "粘贴",
          icon: <IconClipboard size={15} />,
          disabled: isExited,
          onSelect: () => { void ctx.pasteClipboard(); },
        },
        {
          type: "item",
          id: "canvas-clear",
          label: "清屏",
          icon: <IconEraser size={15} />,
          disabled: isExited,
          onSelect: () => ctx.clearScreen(),
        },
        {
          type: "item",
          id: "canvas-fit",
          label: "适配本机宽度",
          icon: <IconLayoutSingle size={15} />,
          disabled: isExited,
          onSelect: () => ctx.fitToViewport(),
        },
        { type: "separator" },
        {
          type: "item",
          id: "canvas-close",
          label: "关闭当前终端",
          icon: <IconClose size={15} />,
          shortcut: closeShortcut,
          danger: true,
          onSelect: () => closeTerminal(pty),
        },
      ],
    });
  }

  function startNewDraftInProject(group?: SidebarProjectGroup) {
    const currentNodeId = snapshotRef.current?.node_id ?? local?.node_id ?? "";
    const targetNodeId = group?.primaryNodeId || currentNodeId;
    const targetPath = group?.isHome ? "" : (group?.primaryPath ?? "");
    const targetProjectId = group && !group.isHome ? (group.project?.project_id ?? null) : null;
    const matchedMount = targetProjectId && targetNodeId
      ? gateway.mounts.find(
          m =>
            !m.deleted &&
            m.project_id === targetProjectId &&
            m.node_id === targetNodeId &&
            (!targetPath || m.local_path === targetPath),
        )
      : undefined;

    if (matchedMount) {
      openDraftTabInWorkspace(matchedMount.mount_id);
      return;
    }
    openDraftTabInWorkspace(HOME_WORKSPACE_ID);
  }

  function createNewProjectDraft() {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    return {
      projectId: `proj-${suffix}`,
      projectName: "",
      mountId: `mnt-${suffix}`,
      projectUpsertConfirmed: false,
    };
  }

  function isNodeOnlineInHostsSnapshot(
    latestHosts: HostsListResult | undefined,
    localNodeId: string | undefined,
    targetNodeId: string,
  ): boolean {
    if (!targetNodeId) return false;
    if (!latestHosts) {
      return onlineNodeIdsRef.current.has(targetNodeId);
    }
    const statusByNode = new Map<string, boolean>();
    const resolvedLocalId = localNodeId ?? latestHosts.local_node_id;
    if (resolvedLocalId) statusByNode.set(resolvedLocalId, true);
    for (const server of latestHosts.servers) {
      statusByNode.set(server.node_id, server.online);
    }
    for (const target of latestHosts.ssh_targets) {
      const boundId = target.bound_node_id;
      if (!boundId || statusByNode.get(boundId)) continue;
      statusByNode.set(boundId, target.connection_state.status === "connected");
    }
    return statusByNode.get(targetNodeId) === true;
  }

  function handleNewProjectOpenChange(open: boolean) {
    if (!open && newProjectBusyRef.current) return;
    newProjectOpenRef.current = open;
    setNewProjectOpen(open);
    if (!open) {
      newProjectDraftRef.current = {
        projectId: null,
        projectName: "",
        mountId: null,
        projectUpsertConfirmed: false,
      };
    }
  }

  function openNewProjectDialog() {
    const snapshotNodeId = snapshotRef.current?.node_id;
    const localOnline = local?.node_id ? online.find(node => node.id === local.node_id) : undefined;
    const defaultNodeId =
      (snapshotNodeId && online.some(node => node.id === snapshotNodeId) ? snapshotNodeId : undefined) ??
      localOnline?.id ??
      online[0]?.id ??
      "";
    newProjectDraftRef.current = createNewProjectDraft();
    setNewProjectName("");
    setNewProjectPath("");
    setNewProjectNodeId(defaultNodeId);
    newProjectOpenRef.current = true;
    setNewProjectOpen(true);
    void gateway.refreshHosts().catch(() => {
      if (newProjectOpenRef.current) {
        gateway.setError("刷新主机状态失败，未能确认目标节点在线状态，请稍后重试");
      }
    });
  }

  async function handleCreateProject(event: FormEvent) {
    event.preventDefault();
    const trimmedName = newProjectName.trim();
    const targetNodeId = effectiveNewProjectNodeId;
    if (!trimmedName || !targetNodeId || busy || newProjectBusyRef.current) return;
    const trimmedPath = newProjectPath.trim();
    const draft = newProjectDraftRef.current;
    if (!draft.projectId || !draft.mountId) {
      const fresh = createNewProjectDraft();
      draft.projectId = draft.projectId ?? fresh.projectId;
      draft.mountId = draft.mountId ?? fresh.mountId;
    }
    const project_id = draft.projectId;
    gateway.setError("");
    newProjectBusyRef.current = true;
    setNewProjectBusy(true);
    try {
      if (!draft.projectUpsertConfirmed || draft.projectName !== trimmedName) {
        const okProject = await gateway.upsertProject({
          project_id,
          name: trimmedName,
          conventions_path: null,
          max_auto_cycles: 3,
          verify_commands: [],
        });
        if (!okProject) return;
        draft.projectUpsertConfirmed = true;
        draft.projectName = trimmedName;
      }
      let createdMountId: string | null = null;
      if (trimmedPath) {
        const currentHosts = gateway.getLatestHosts();
        if (
          !isNodeOnlineInHostsSnapshot(currentHosts, local?.node_id, targetNodeId) ||
          effectiveNewProjectNodeIdRef.current !== targetNodeId
        ) {
          gateway.setError("目标节点已离线，已保留项目草稿，请确认当前在线节点后点击重试挂载");
          return;
        }
        let confirmedHosts: HostsListResult | null;
        try {
          confirmedHosts = await gateway.refreshHosts();
        } catch {
          gateway.setError("刷新主机状态失败，未能确认目标节点在线状态，已保留项目草稿，请重试");
          return;
        }
        if (confirmedHosts === null) {
          gateway.setError("主机状态正在并发刷新，未能确认目标节点在线状态，已保留项目草稿，请重试");
          return;
        }
        const refreshedHosts = gateway.getLatestHosts();
        if (
          !isNodeOnlineInHostsSnapshot(confirmedHosts, local?.node_id, targetNodeId) ||
          !isNodeOnlineInHostsSnapshot(refreshedHosts, local?.node_id, targetNodeId)
        ) {
          gateway.setError("目标节点已离线，已保留项目草稿，请确认当前在线节点后点击重试挂载");
          return;
        }
        createdMountId = draft.mountId;
        const okMount = await gateway.upsertMount({
          mount_id: createdMountId,
          project_id,
          node_id: targetNodeId,
          role: "primary-dev",
          local_path: trimmedPath,
          strategy_kind: "in_place_exclusive",
          worktree_include: [],
          setup_commands: [],
          verify_commands: [],
        });
        if (!okMount) return;
      }
      newProjectBusyRef.current = false;
      setNewProjectBusy(false);
      handleNewProjectOpenChange(false);
      if (trimmedPath && createdMountId) {
        selectWorkspace(createdMountId);
      }
    } finally {
      if (newProjectBusyRef.current) {
        newProjectBusyRef.current = false;
        setNewProjectBusy(false);
      }
    }
  }

  const workspaceEntries = useMemo(() => {
    const chatById = new Map(sidebarThreadItems.map(item => [item.thread.thread_id, item]));
    const defaultAdapter = snapshot?.agent_configs.find(s => s.enabled)?.adapter;
    function projectTab(tab: WorkspaceTab): { tab: WorkspaceTab; item: WorkspaceTabItem; pty?: PtySessionSummary; chat?: ThreadSummary } {
      if (tab.kind === "terminal") {
        const pty = terminalForTab(terminals, tab);
        return { tab, pty, item: {
          id: tab.id, kind: "terminal", nodeId: tab.nodeId ?? pty?.origin_node_id,
          label: sidebarPrefs.terminalCustomTitles?.[tab.ptyId]?.trim() || tab.title?.trim() || pty?.title || tab.ptyId,
          status: !pty ? undefined : pty.running ? "running" : "exited",
          color: sidebarPrefs.terminalColors?.[tab.ptyId] ?? null,
          pinned: Boolean(sidebarPrefs.pinnedTerminalIds?.includes(tab.ptyId)),
        } };
      }
      if (tab.threadId === null) {
        return { tab, item: {
          id: tab.id, kind: "chat", label: tab.title?.trim() || "新对话", isDraft: true, status: "idle",
          adapterSlot: tab.preferredAdapter ?? (defaultAdapter && adapterKey(defaultAdapter)),
        } };
      }
      // Remote tabs can outlive the last confirmed node snapshot.
      const entry = chatById.get(tab.threadId);
      return { tab, chat: entry?.thread, item: {
        id: tab.id, kind: "chat", nodeId: entry?.thread.origin_node_id ?? tab.nodeId,
        label: tab.title?.trim() || entry?.title || "对话 · " + tab.threadId.slice(0, 8),
        adapterSlot: entry && adapterKey(entry.thread.adapter),
        status: entry?.status ?? "idle",
        pinned: Boolean(sidebarPrefs.pinnedThreadIds?.includes(tab.threadId)),
      } };
    }
    return new Map(Object.entries(workspaceTabsById).map(([wsId, state]) => [wsId, state.tabs.map(projectTab)]));
  }, [workspaceTabsById, terminals, ptyOwnersReady, sidebarThreadItems, snapshot, sidebarPrefs]);
  const workspaceTabEntries = workspaceEntries.get(activeWorkspaceId) ?? [];
  const sessions = useMemo(() => new Map(Array.from(workspaceEntries, ([wsId, entries]) =>
    [wsId, entries.map(e => e.item)])), [workspaceEntries]);
  const workspaceTabItems = sessions.get(activeWorkspaceId) ?? [];
  const activeEntry = workspaceTabEntries.find(e => e.tab.id === activeWsState.activeTabId);
  const activeSession = activeEntry?.chat ?? activeEntry?.pty;

  function handoffBanners(session: Session) {
    const related = links.filter(({ from, to }) => matches(session, to) || matches(session, from));
    if (!related.length) return null;
    return <div className="handoff-links">{related.map(({ from, to, path, manual }) => {
      const incoming = matches(session, to);
      const peer = incoming ? from : to;
      const node = peer.origin_node_id;
      const row = peer.kind === "chat" ? threads.find(t => matches(t, peer)) : terminals.find(t => matches(t, peer));
      const deleted = peer.kind === "chat" ? gateway.isThreadDeleted(peer.thread_id, node) : gateway.isPtyRemoved(peer);
      const reason = state !== "connected" || !onlineNodeIdsRef.current.has(node) ? "设备离线"
        : deleted || deniedPeers.has(endpointKey(peer)) ? "已删除或无权访问" : undefined;
      const ws = row && ("thread_id" in row ? resolveWorkspaceForThread(row, activeMounts) : resolveWorkspaceForTerminal(row, activeMounts));
      const tab = ws && sessions.get(ws)?.find(item => item.id === sessionKey(peer) && item.nodeId === node);
      const label = tab ? tab.label : row && "thread_id" in row ? title(row)
        : row ? sidebarPrefs.terminalCustomTitles?.[row.pty_id]?.trim() || row.title : reason ? sessionKey(peer) : "重新核实";
      return <div className="handoff-banner" key={endpointKey(to)}>
        <HandoffSummary direction={incoming ? "from" : "to"} peer={peer} device={deviceName(node)}
          title={label} reason={reason} onOpen={() => followHandoff(peer)} />
        {incoming && to.kind === "terminal" && (manual || path) && <div className="handoff-brief">
          <span>{manual ? "请手动复制简报内容到 TUI" : "请在 TUI 中引用简报"}，路径相对目标设备的 Hitch 数据目录</span>
          {path && <><code>{path}</code>
            <Button onClick={() => copyTextToClipboard(path, setError)}>复制简报路径</Button></>}
        </div>}
      </div>;
    })}</div>;
  }

  function quickCreate(wsId: string, event: MouseEvent) {
    openMenuAt(event, [], "快速新建", wsId);
  }

  const botViews = useBotViews(gateway, { drafts, onDraft: (key, value) => setDrafts(prev => ownSet(prev, key, value)),
    onResolve: params => resolvePermission(params, true), pendingRequestIds: new Set([...gateway.pendingApprovalIds, ...shiftedRequests]) },
  page === "bot", open => {
    setApprovalsOpen(false);
    navigatePage(open ? "bot" : "studio");
  }, openMenuAt);
  const roomViews = useRoomViews(gateway, page === "room", open => {
    setApprovalsOpen(false);
    navigatePage(open ? "room" : "studio");
  }, openMenuAt, setOpenTicket);
  const standaloneChat = page === "bot" || page === "room";
  const menuAction = () => {
    if (contextMenu?.returnFocusTo?.closest(".sheet.left")) setSidebarCollapsed(true);
  };
  const sidebar = approvalsOpen ? (
    <SidebarApprovalPanel tickets={ticketInbox} onOpenTicket={setOpenTicket}
      proposals={gateway.inboxAlerts} onResolveProposal={gateway.resolveProposal}
      error={approvalSheetOpen && error} requests={requests} threads={threads} receipts={receipts} busy={busy}
      pendingRequestIds={new Set([...gateway.pendingApprovalIds, ...shiftedRequests])}
      drafts={drafts} onDraft={(key, value) => setDrafts(prev => ownSet(prev, key, value))}
      onResolve={params => resolvePermission(params, true)} onCancel={cancel}
      onJumpToThread={(chat, request) => {
        focusPending.current = Boolean(request);
        setApprovalFocus(last => request ? {
          threadId: chat.thread_id, requestId: request.request_id, serial: (last?.serial ?? 0) + 1,
        } : undefined);
        openThreadFromUi(chat);
      }} />
  ) : (
    <OrcaSidebar
      bots={gateway.botsEnabled && <>{botViews?.sidebar}{roomViews?.sidebar}</>}
      botsActions={<>{botViews?.actions}{roomViews?.actions}</>}
      botsCollapsedPreview={<div className="compact-avatars">{botViews?.preview}{roomViews?.preview}</div>}
      projects={gateway.projects}
      mounts={gateway.mounts}
      threads={sidebarThreadItems}
      terminals={terminals}
      onlineDevices={nodes}
      sessions={sessions}
      selectedTabId={activeWsState.activeTabId}
      onToggleWorkspace={id => updateSidebarPrefs(cur => ({
        ...cur, collapsedWorkspaceIds: toggleStringId(cur.collapsedWorkspaceIds, id),
      }))}
      onQuickCreate={quickCreate}
      onSelectSession={selectSession}
      onSessionContextMenu={(wsId, item, isTab, event) =>
        openMenuAt(event, [], "会话 " + item.label + " 菜单", { wsId, item, isTab })}
      onRemoveTerminal={requestPtyRemoval}
      onCloseSession={(wsId, tabId) => closeTabInActiveWorkspace(tabId, wsId)}
      onManageProject={project => setManagedProjectId(project.project_id)}
      onOpenHosts={() => navigate("hosts")}
      localNodeId={local?.node_id}
      activeWorkspaceId={activeWorkspaceId}
      busy={busy}
      shortcutLabel={cmdKShortcut}
      preferences={sidebarPrefs}
      searchQuery={sidebarSearchQuery}
      onSearchQueryChange={setSidebarSearchQuery}
      onToggleProjectCollapsed={projectId =>
        updateSidebarPrefs(cur => ({
          ...cur,
          collapsedProjectIds: toggleStringId(cur.collapsedProjectIds, projectId),
        }))
      }
      onRestoreHiddenProjects={() => updateSidebarPrefs(cur => ({ ...cur, hiddenProjectIds: [] }))}
      onOpenCommandPalette={() => setCmdkOpen(true)}
      onNewProject={openNewProjectDialog}
      onCreateWorkspace={openCreateWorkspaceDialog}
      onSelectWorkspace={selectWorkspace}
      onProjectContextMenu={handleProjectContextMenu}
      onWorkspaceContextMenu={handleWorkspaceContextMenu}
    />
  );

  const activeTarget = creationNodeId(activeWorkspaceId);
  const menuWorkspace = tuiTarget?.wsId ?? contextMenu?.createIn;
  const menuTarget = menuWorkspace && creationNodeId(menuWorkspace);
  function creationSnapshot(target?: string) {
    if (!target) return;
    return ownGet(gateway.snapshotsByNode, target) ?? (snapshot?.node_id === target ? snapshot : undefined);
  }
  const activeNode = useCreationNode(client, activeTarget, creationSnapshot(activeTarget),
    page === "studio" && (tabMenuOpen || menuTarget === activeTarget || activeWsTab?.kind === "terminal" ||
      (!activeWsTab && !pendingSwitch?.lockComposer)));
  const otherNode = useCreationNode(client, menuTarget === activeTarget ? undefined : menuTarget, creationSnapshot(menuTarget));
  const menuNode = menuTarget === activeTarget ? activeNode : otherNode;
  const tuiNode = tuiTarget?.nodeId === menuTarget ? menuNode.node : undefined;
  const tuiSlots = tuiNode?.agent_configs.filter(slot => slot.enabled && supportsTui(slot)) ?? [];

  function retryCreationPreview(target?: string) {
    if (target === activeTarget) activeNode.retry?.();
    else if (target === menuTarget) otherNode.retry?.();
  }

  function openRecentThread(threadId: string) {
    const target = threads.find(t => t.thread_id === threadId);
    if (target) activateChatTab(target, { workspaceId: activeWorkspaceId, mode: "switch" });
  }

  // A menu can stay open while streaming updates replace the navigation callbacks.
  const creationActions = useRef({ openDraftTabInWorkspace, openTerminalInWorkspace, chooseTui, openRecentThread });
  useLayoutEffect(() => {
    creationActions.current = { openDraftTabInWorkspace, openTerminalInWorkspace, chooseTui, openRecentThread };
  });

  function creationProps(wsId: string, target: string | undefined, preview: ReturnType<typeof useCreationNode>) {
    const enabled = preview.node?.agent_configs.filter(slot => slot.enabled) ?? [];
    return {
      busy: busy || !target,
      offline: !target,
      onRetryEngines: preview.retry,
      engineHint: preview.error ?? (!preview.node ? "正在加载引擎…" : undefined),
      engines: enabled.map(slot => ({
        slotKey: adapterKey(slot.adapter),
        label: adapterDisplayName(slot.adapter, { compact: true, fallbackLabel: slot.label }),
        launchTui: supportsTui(slot) ? () => creationActions.current.openTerminalInWorkspace(wsId, target, slot) : undefined,
      })),
      onNewChat: (adapterSlot?: string) => creationActions.current.openDraftTabInWorkspace(wsId, adapterSlot),
      onNewTerminal: () => creationActions.current.openTerminalInWorkspace(wsId, target),
      onNewTui: () => creationActions.current.chooseTui(wsId),
      onOpenRecentThread: (threadId: string) => creationActions.current.openRecentThread(threadId),
    };
  }
  const activeCreation = useMemo(() => creationProps(activeWorkspaceId, activeTarget, activeNode),
    [activeWorkspaceId, activeTarget, activeNode.node, activeNode.error, activeNode.retry, busy]);
  const contextItems = useMemo(() => contextMenu?.createIn
    ? [...workspaceCreateMenu(creationProps(contextMenu.createIn, menuTarget, menuNode)), ...contextMenu.items]
    : contextMenu?.items ?? [], [contextMenu, menuTarget, menuNode.node, menuNode.error, menuNode.retry, busy]);

  const workspaceRecentThreads: WorkspaceRecentThreadOption[] = useMemo(() => {
    const openThreadIds = new Set(
      activeWsState.tabs
        .filter((t): t is Extract<WorkspaceTab, { kind: "chat" }> => t.kind === "chat" && t.threadId !== null)
        .map(t => t.threadId!),
    );
    return threads
      .filter(t => !openThreadIds.has(t.thread_id) && resolveWorkspaceForThread(t, activeMounts) === activeWorkspaceId)
      .toSorted((a, b) => (b.updated_at_ms || b.created_at_ms || 0) - (a.updated_at_ms || a.created_at_ms || 0))
      .slice(0, 5)
      .map(t => ({
        threadId: t.thread_id,
        title: title(t),
        adapterSlot: adapterKey(t.adapter),
        updatedAtMs: t.updated_at_ms || t.created_at_ms || 0,
      }));
  }, [threads, activeWsState.tabs, activeMounts, activeWorkspaceId, gateway.events]);

  const workspaceDirectoryCandidates: WorkspaceDirectoryCandidate[] = useMemo(() => {
    const out: WorkspaceDirectoryCandidate[] = [];
    const projectNames = new Map(gateway.projects.map(p => [p.project_id, p.name]));
    for (const m of activeMounts) {
      out.push({ nodeId: m.node_id, path: m.local_path, label: m.label?.trim() || projectNames.get(m.project_id) });
    }
    for (const t of threads) {
      if (t.workspace_path?.trim()) {
        out.push({ nodeId: t.origin_node_id, path: t.workspace_path.trim() });
      }
    }
    for (const p of terminals) {
      if (p.cwd?.trim()) {
        out.push({ nodeId: p.origin_node_id, path: p.cwd.trim() });
      }
    }
    return out;
  }, [activeMounts, gateway.projects, threads, terminals]);

  const bottom = drawer && !activeWsState.tabs.some(t => t.id === drawer)
    ? terminals.find(t => terminalKey(t) === drawer && doesTerminalBelongToWorkspace(t, activeWorkspaceId, activeMount, activeMounts))
    : undefined;

  function terminalPane(t: PtySessionSummary) {
    const key = terminalKey(t);
    return prefs && <Suspense fallback={<p role="status">正在载入终端…</p>}>
      <TerminalSession key={key} session={t} client={client} prefs={prefs} dark={dark} onError={gateway.setError}
        onClose={() => close(key)}
        onCanvasContextMenu={ctx => handleTerminalCanvasContextMenu(t, ctx)}
        onRestart={() => run(() => spawn(t.origin_node_id, t.session_kind, t, false, key === drawer, key))}
        onOpenFilePath={path => {
          if (pageRef.current !== "studio") navigatePage("studio");
          if (idRef.current !== key) activate(t);
          const relativePath = toWorkspaceRelativePath(path, t.cwd);
          setFile(previous => ({ path: relativePath, request: (previous?.request ?? 0) + 1 }));
          const target = endpointKey(t);
          setReviews(current => ({ ...current, [target]: { ...(current[target] ?? { annotations: [], summary: "" }), editing: undefined } }));
          setInspector(true);
          setTab("diff");
        }} />
    </Suspense>;
  }

  const activeExistingThreadSummary = activeExistingChatThreadId
    ? threads.find(t => t.thread_id === activeExistingChatThreadId)
    : undefined;
  const subscribedThreadId = activeSubState?.status === "ready" ? activeSubState.threadId : null;
  const persistedActiveSubRecord = activeExistingChatThreadId
    ? ownGet(subStateByThreadId, activeExistingChatThreadId)
    : undefined;
  const effectiveActiveSubError =
    (activeSubState?.threadId === activeExistingChatThreadId && activeSubState.status === "error"
      ? activeSubState.error
      : undefined) ??
    (persistedActiveSubRecord?.status === "error" ? persistedActiveSubRecord.error : undefined);
  const isActiveSubError = Boolean(
    activeExistingChatThreadId &&
      ((activeSubState?.threadId === activeExistingChatThreadId && activeSubState.status === "error") ||
        persistedActiveSubRecord?.status === "error"),
  );
  const activeExistingSummaryMissing = Boolean(
    activeExistingChatThreadId &&
    gateway.threadsHydrated &&
    !activeExistingThreadSummary,
  );
  const threadSubscribeState: "idle" | "loading" | "ready" | "error" = activeExistingChatThreadId
    ? isActiveSubError
      ? "error"
      : subscribedThreadId === activeExistingChatThreadId &&
        id === activeExistingChatThreadId &&
        activeExistingThreadSummary?.thread_id === activeExistingChatThreadId
        ? "ready"
        : activeExistingSummaryMissing && subscribedThreadId === activeExistingChatThreadId
          ? "error"
          : "loading"
    : "idle";
  const workspaceError =
    page === "studio" && threadSubscribeState === "error" && gateway.error === effectiveActiveSubError
      ? null
      : error;
  const activeChatTabSubscribeBlocked = Boolean(
    activeExistingChatThreadId && threadSubscribeState !== "ready",
  );
  const workspaceMountPending = Boolean(
    activeWorkspaceId !== HOME_WORKSPACE_ID &&
    (!gateway.mountsHydrated || !activeMount),
  );
  const workspaceNodeMismatch = Boolean(
    activeMount &&
    (!snapshot || snapshot.node_id !== activeMount.node_id),
  );
  const nodeSyncPending = Boolean(thread && snapshot && thread.origin_node_id !== snapshot.node_id);
  const threadSyncPending = Boolean(
    thread && (activeSubState?.threadId !== thread.thread_id || activeSubState.status !== "ready"),
  );
  const staleRunningQueueBlocked = Boolean(
    thread &&
    activeSubState?.threadId === thread.thread_id &&
    activeSubState.baselineReplayUncertain &&
    active,
  );
  const coldSwitchPending = Boolean(pendingSwitch && pendingSwitch.epoch === chatNavEpoch);
  const draftSwitchPending = Boolean(coldSwitchPending && pendingSwitch?.lockComposer);
  const submitSyncBlocked =
    nodeSyncPending ||
    threadSyncPending ||
    activeChatTabSubscribeBlocked ||
    workspaceMountPending ||
    workspaceNodeMismatch ||
    coldSwitchPending ||
    staleRunningQueueBlocked;
  const approvalBlocked =
    busy || coldSwitchPending || nodeSyncPending || threadSyncPending || activeChatTabSubscribeBlocked;

  const enabledSnapshotSlots = useMemo(
    () => snapshot?.agent_configs.filter(slot => slot.enabled === true) ?? [],
    [snapshot],
  );
  const openModelsSettings = () => {
    setSettingsSection("models");
    if (snapshot?.node_id) {
      manage(snapshot.node_id);
    } else {
      navigatePage("settings");
      setTab("files");
    }
  };
  const welcomeOnboarding: WelcomeOnboarding | undefined = useMemo(() => {
    if (!snapshot || enabledSnapshotSlots.length > 0) return undefined;
    const detectedSlots = snapshot.agent_configs.filter(slot => {
      const probe = snapshot.agent_probes.find(p => adapterKey(p.adapter) === adapterKey(slot.adapter));
      return Boolean(probe && probe.binary_found && typeof probe.auth_state === "string");
    });
    return {
      probing: Boolean(probingNodes[snapshot.node_id]),
      detectedLabels: detectedSlots.map(slot => adapterDisplayName(slot.adapter, { compact: true, fallbackLabel: slot.label })),
      busy,
      onOpenSettings: openModelsSettings,
      onRetryProbe: () => {
        void runNodeAgentsProbe(snapshot.node_id, snapshot.config_revision, { manual: true });
      },
      onEnableDetected:
        detectedSlots.length > 0
          ? () => {
              void run(async () => {
                const updated = await client.nodeSettingsPatch({
                  target_node_id: snapshot.node_id,
                  expected_revision: snapshot.config_revision,
                  patch: {
                    agent_configs: detectedSlots.map(slot => ({ adapter: slot.adapter, enabled: true })),
                  },
                });
                gateway.updateSettings(updated);
                void gateway.loadNodeCapabilities(
                  updated.node_id,
                  true,
                  agentConfigsCapabilitySig(updated),
                  updated.config_revision,
                );
              }, true);
            }
          : undefined,
    };
  }, [snapshot, enabledSnapshotSlots.length, probingNodes, busy, client]);

  const composerDirectories: ComposerDirectoryOption[] = useMemo(() => {
    if (!snapshot) return [];
    const seen = new Map<string, ComposerDirectoryOption>();
    const projectNames = new Map(gateway.projects.map(p => [p.project_id, p.name]));
    for (const mount of gateway.mounts) {
      if (mount.deleted || mount.node_id !== snapshot.node_id || !mount.local_path.trim()) continue;
      if (!seen.has(mount.local_path)) {
        seen.set(mount.local_path, {
          cwd: mount.local_path,
          label: projectNames.get(mount.project_id),
        });
      }
    }
    for (const t of threads) {
      if (t.origin_node_id !== snapshot.node_id || !t.workspace_path?.trim()) continue;
      if (!seen.has(t.workspace_path)) {
        seen.set(t.workspace_path, {
          cwd: t.workspace_path,
          label: t.project_id ? projectNames.get(t.project_id) : undefined,
        });
      }
    }
    for (const t of terminals) {
      if (t.origin_node_id !== snapshot.node_id || !t.cwd.trim()) continue;
      if (!seen.has(t.cwd)) {
        seen.set(t.cwd, {
          cwd: t.cwd,
          label: t.project_id ? projectNames.get(t.project_id) : undefined,
        });
      }
    }
    return Array.from(seen.values());
  }, [snapshot, gateway.mounts, gateway.projects, threads, terminals]);

  const parentHost = thread && local && thread.thread_kind === "direct" && !thread.bot_id &&
    thread.thread_id === activeExistingChatThreadId && threadStorageNodeId(thread.thread_id, local.node_id, thread.origin_node_id);
  const showChecks = isWorkspaceView && inspector && !zen && tab === "checks";
  const [approvalRoot, attachApprovals] = usePanelHost();
  const [taskRoot, attachTasks] = usePanelHost();
  const approvalBar = thread && activeThreadRequests.length > 0 ? createPortal(
    <ThreadApprovalBar
      key={approvalFocus?.serial}
      requests={activeThreadRequests}
      adapter={thread.adapter}
      permissionMode={activeEffectivePermissionMode}
      drafts={drafts}
      onDraft={(key, value) => setDrafts(prev => ownSet(prev, key, value))}
      onResolve={resolvePermission}
      busy={approvalBlocked}
      pendingRequestIds={gateway.pendingApprovalIds}
      switchGuard={activeThreadApprovalGuard}
      onClearSwitchGuard={requestId => clearThreadApprovalGuard(thread.thread_id, requestId)}
      onActiveRequestChange={requestId => updateThreadApprovalActiveRequest(thread.thread_id, requestId)}
    />, approvalRoot,
  ) : undefined;
  const approvalSlot = approvalBar && <div ref={attachApprovals} />;
  const proposals = gateway.inboxAlerts.filter(item => thread && item.thread_id === thread.thread_id);
  const [waiting, setWaiting] = useState(0);
  const checks = activeThreadRequests.length + proposals.length + (parentHost ? waiting : 0);
  const details = <ContextInspector activeTab={tab} onSelectTab={setTab} onClose={() => setInspector(false)} tabs={[
    { id: "files", label: "文件", icon: <Files size={15} /> },
    { id: "history", label: "会话历史", icon: <History size={15} /> },
    { id: "diff", label: "Git 更改", icon: <GitBranch size={15} />, badge: review.annotations.length || undefined },
    { id: "checks", label: "检查项与子任务", icon: <ListChecks size={15} />, badge: checks || undefined },
  ]}>
    {tab === "files" && (!activeMount ? <p>Home 未挂载目录，请选择工作区。</p> :
      state !== "connected" || !nodes.some(n => n.id === activeMount.node_id && n.online) ? <p>设备离线，无法读取目录。</p> :
      <WorkspaceFiles key={JSON.stringify([activeMount.node_id, activeMount.mount_id, activeMount.local_path])} client={client} mount={activeMount} />)}
    {tab === "history" && <WorkspaceHistory key={activeWorkspaceId} mount={activeMount} mounts={activeMounts}
      items={sidebarThreadItems} open={chat => {
        openThreadFromUi(chat);
        if (window.matchMedia("(max-width: 1000px)").matches) setInspector(false);
      }} />}
    {reviewingInInspector && <div className="review-inspector">{diff}{workspaceError}{feedback}</div>}
    {tab === "checks" && <>
      {approvalSlot}
      {proposals.map(item => <ProposalCard key={item.proposal_id} item={item} onResolve={gateway.resolveProposal} busy={busy} />)}
      <div ref={attachTasks} className="inspector-tasks" />
      {!checks && <p>暂无待处理审批</p>}
      <details><summary>对话信息</summary>
        {nodeId && <p>{deviceName(nodeId)} · {activeDevice?.os}</p>}
        {terminal && <p>{terminal.title} · {terminal.cwd}</p>}
        {thread && <p>{thread.thread_id} · {adapterDisplayName(thread.adapter)} · {thread.workspace_path ?? "未挂载"}</p>}
      </details>
    </>}
  </ContextInspector>;
  const chatPane = <>
      {handoff && thread && <HandoffSummary result={{ ...handoff, to_node_id: thread.origin_node_id,
        to_adapter: thread.adapter }} deviceName={deviceName} />}
      {thread ? <div className="chat-viewport">
        <div className="history" ref={scroll} onScroll={e => {
          const view = e.currentTarget;
          const nearBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 56;
          pinned.current = nearBottom;
          setAtBottom(nearBottom);
        }}>
          <Timeline
            key={id}
            events={events}
            optimisticMessages={activeOptimistic}
            onRollback={rollback}
            busy={busy || !!active}
            turnStartedAtMs={gateway.turnStartedAtMsByThread[thread.thread_id]}
            turnWaitState={gateway.turnClockByThread[thread.thread_id]}
            continuation={gateway.continuationsByThread[thread.thread_id]}
            continuationBusy={busy}
            onCancelContinuation={() => { void gateway.cancelTurnContinuation(thread.thread_id); }}
            onOpenDiff={showDiff}
            onHandoff={() => openHandoffForThread(thread)}
          />
        </div>
        {!atBottom && <Button className="scroll-bottom-btn" onClick={scrollToBottom}>
          <IconArrowDown size={13.5} /> 回到底部
        </Button>}
      </div> : activeOptimistic.length > 0 ? <div className="chat-viewport">
        <div className="history" ref={scroll}>
          <Timeline
            key="__optimistic_draft__"
            events={[]}
            optimisticMessages={activeOptimistic}
            onRollback={() => {}}
            busy
          />
        </div>
      </div> : activeExistingChatThreadId ? (
        <div className="chat-viewport">
          <div className="history" ref={scroll}>
            {threadSubscribeState === "loading" && <p role="status">正在加载会话内容…</p>}
          </div>
        </div>
      ) : <WelcomeEmptyState
        deviceName={snapshot?.display_name}
        onboarding={welcomeOnboarding}
        actions={[
          ...(enabledSnapshotSlots.length > 0 ? [{
            id: "coding-chat",
            title: "发起编码对话",
            description: "直接向当前设备引擎下达代码分析或修改任务",
            icon: "chat" as const,
            onClick: () => composerRef.current?.focus(),
          }] : []),
          {
            id: "open-terminal",
            title: "打开工程终端",
            description: "在主区新标签页打开本机或远端交互式 Shell",
            icon: "terminal",
            onClick: () => {
              if (!nodeId || !prefs) return;
              if (online.length > 1 || !activeDevice?.online) setShellMenu(true);
              else openShell();
            },
          },
        ]}
      />}
      {workspaceMountPending && <div className="row" role="status">正在解析工作区挂载信息…</div>}
      {!workspaceMountPending && workspaceNodeMismatch && (
        <div className="row" role={workspaceNodeSyncError ? "alert" : "status"}>
          <span>{workspaceNodeSyncError ? `目标远端设备同步失败 · ${workspaceNodeSyncError}` : "正在同步目标远端设备引擎与模型…"}</span>
          {workspaceNodeSyncError && activeMount && (
            <Button
              disabled={busy}
              onClick={() => {
                workspaceNodeSyncAttemptKeyRef.current = "";
                ensureNodeLoadedForWorkspace(activeMount.node_id);
              }}
            >
              重试同步设备
            </Button>
          )}
        </div>
      )}
      {activeExistingChatThreadId && threadSubscribeState === "error" && (
        <div className="row" role="alert">
          <span>
            {effectiveActiveSubError ||
              (activeExistingSummaryMissing
                ? "会话摘要尚未同步，发送与审批已锁定"
                : "会话订阅失败，发送与审批已锁定")}
          </span>
          <Button
            disabled={busy}
            onClick={() => {
              const retryThreadId = activeExistingChatThreadId;
              const retryWsId = activeWorkspaceIdRef.current;
              const retryWsState = getWorkspaceTabState(workspaceTabsByIdRef.current, retryWsId);
              const retryTab = retryWsState.tabs.find(t => t.id === retryWsState.activeTabId) ?? null;
              const retryInstanceKey = retryTab ? getWorkspaceTabInstanceKey(retryTab) : null;
              const retryExpectedTab = retryInstanceKey
                ? { workspaceId: retryWsId, instanceKey: retryInstanceKey }
                : undefined;
              const retryNavEpoch = chatNavEpochRef.current;
              const target = threadsRef.current.find(t => t.thread_id === retryThreadId);
              if (target) {
                activateChatTab(target, {
                  workspaceId: retryWsId,
                  mode: "commit",
                  expectedTab: retryExpectedTab,
                });
              } else {
                void run(async () => {
                  const retryReqSeq = gateway.getThreadMutationSeq();
                  const rows = await client.threadList();
                  // Verify both nav epoch and that the initiating tab instance is still open & active BEFORE mutating global threads.
                  if (
                    chatNavEpochRef.current !== retryNavEpoch ||
                    pageRef.current !== "studio" ||
                    activeWorkspaceIdRef.current !== retryWsId
                  ) {
                    return;
                  }
                  const latestWsState = getWorkspaceTabState(workspaceTabsByIdRef.current, retryWsId);
                  const latestActiveTab = latestWsState.tabs.find(t => t.id === latestWsState.activeTabId) ?? null;
                  if (
                    !latestActiveTab ||
                    latestActiveTab.kind !== "chat" ||
                    latestActiveTab.threadId !== retryThreadId ||
                    (retryInstanceKey && getWorkspaceTabInstanceKey(latestActiveTab) !== retryInstanceKey)
                  ) {
                    return;
                  }
                  const mergedRows = gateway.mergeThreadListSnapshot(rows, retryReqSeq);
                  threadsRef.current = mergedRows;
                  const refreshed = mergedRows.find(t => t.thread_id === retryThreadId);
                  if (refreshed) {
                    activateChatTab(refreshed, {
                      workspaceId: retryWsId,
                      mode: "commit",
                      expectedTab: retryExpectedTab,
                    });
                  } else {
                    throw new Error("未找到该会话，目标设备可能仍离线");
                  }
                });
              }
            }}
          >
            重试加载
          </Button>
        </div>
      )}
      {draftSwitchPending && <div className="row" role="status">正在切换目标设备…</div>}
      {snapshot && <Composer key={[snapshot.node_id, draftKey, activeDraftTab?.preferredAdapter ?? ""].join("/")}
        snapshot={snapshot} nodes={online}
        capabilities={gateway.capabilitiesByNode[snapshot.node_id]}
        refreshingCapabilities={refreshingCapabilities}
        onRefreshCapabilities={async () => {
          setRefreshingCapabilities(true);
          try {
            await gateway.loadNodeCapabilities(snapshot.node_id, true);
          } finally {
            setRefreshingCapabilities(false);
          }
        }}
        threadId={draftKey}
        textareaRef={composerRef}
        modelEvent={events.findLast(event => event.event_kind === "model_changed")}
        adapter={thread?.adapter}
        preferredAdapter={!thread ? activeDraftTab?.preferredAdapter : undefined}
        permissionMode={ownGet(permissionDraftByThread, draftKey)?.mode ?? (thread ? normalizePermissionMode(thread.permission_mode) : "ask")}
        persistedPermissionMode={activeEffectivePermissionMode}
        onPermissionModeChange={mode => setPermissionDraft(draftKey, mode)}
        workspaceLocked={Boolean(activeMount)}
        workspaceLabel={activeMount ? formatWorkspaceShortPath(activeMount.local_path) : undefined}
        workspacePath={
          activeMount
            ? activeMount.local_path
            : !thread
              ? (ownGet(draftWorkspaceByKey, draftKey)?.path ?? "")
              : undefined
        }
        workspaceDirectories={!thread && !activeMount ? composerDirectories : undefined}
        onWorkspacePathChange={!thread && !activeMount ? (cwd => setDraftWorkspaceForKey(draftKey, cwd)) : undefined}
        onOpenSettings={openModelsSettings}
        onOpenNewDraftWithAdapter={thread ? (slotKey => openDraftTabInWorkspace(activeWorkspaceIdRef.current, slotKey)) : undefined}
        text={message} onTextChange={setMessage}
        busy={busy || draftSwitchPending}
        threadRunning={composerThreadRunning}
        disabled={busy || draftSwitchPending}
        submitDisabled={submitSyncBlocked}
        visible={page === "studio"}
        approvalBar={showChecks ? undefined : approvalSlot}
        queueItems={thread ? (gateway.queueByThread[thread.thread_id] ?? []) : undefined}
        queuedMessageCount={
          thread && gateway.queueLoadedByThread[thread.thread_id]
            ? (gateway.queueByThread[thread.thread_id]?.length ?? 0)
            : undefined
        }
        onEnqueue={thread ? (queuedText, frozen_config, rawText) =>
          enqueueFromDraft(thread.thread_id, queuedText, frozen_config, rawText) : undefined}
        onSaveQueueEdit={thread ? (queue_id, editedText, frozen_config, attachments) =>
          gateway.editThreadQueueItem({
            thread_id: thread.thread_id,
            queue_id,
            text: editedText,
            frozen_config,
            attachments,
          }) : undefined}
        onRemoveQueueItem={thread ? queue_id =>
          gateway.removeThreadQueueItem({ thread_id: thread.thread_id, queue_id }) : undefined}
        onOpenTerminal={nodeId && prefs ? () => chooseTui(activeWorkspaceId, true) : undefined}
        onNodeChange={node => run(async () => {
          const sourceDraftKey = draftKeyRef.current;
          gateway.setDesiredNode(node);
          await gateway.loadNode(node);
          bumpChatNavEpoch();
          if (idRef.current) {
            const wsId = activeWorkspaceIdRef.current;
            const wsState = getWorkspaceTabState(workspaceTabsByIdRef.current, wsId);
            const existingDraft = wsState.tabs.find(
              (t): t is Extract<WorkspaceTab, { kind: "chat" }> => t.kind === "chat" && t.threadId === null,
            );
            const targetBlankKey = existingDraft ? (existingDraft.draftKey ?? existingDraft.id) : allocateDraftKey(wsId);
            updateWorkspaceTabs(cur =>
              openDraftChatTab(cur, wsId, targetBlankKey),
            );
            activate("");
            if (sourceDraftKey && sourceDraftKey !== targetBlankKey) {
              setDraftStore(current => {
                const rawSource = ownGet(current.messages, sourceDraftKey);
                const sourceText = typeof rawSource === "string" ? rawSource : "";
                if (sourceText.length === 0) return current;
                const rawExisting = ownGet(current.messages, targetBlankKey);
                const existingBlank = typeof rawExisting === "string" ? rawExisting : "";
                const mergedBlank = existingBlank.length > 0
                  ? (existingBlank === sourceText ? existingBlank : `${existingBlank}\n\n${sourceText}`)
                  : sourceText;
                let nextMessages = ownSet(current.messages, sourceDraftKey, "");
                nextMessages = ownSet(nextMessages, targetBlankKey, mergedBlank);
                const nextReturned = ownDelete(current.returned, sourceDraftKey);
                return {
                  messages: nextMessages,
                  returned: nextReturned,
                };
              });
            }
          }
        })} onSend={send} onCancel={active && last ? () => cancel({ thread_id: id, turn_id: last.turn_id }) : undefined} />}
  </>;

  type Visit = { wsId: string; tabId: string | null };
  const [history, setHistory] = useState<{ visits: Visit[]; cursor: number }>({ visits: [], cursor: -1 });
  const requestedVisit = useRef<Visit | undefined>(undefined);
  useEffect(() => {
    const tabId = activeWsState.activeTabId;
    const requested = requestedVisit.current;
    requestedVisit.current = undefined;
    setHistory(({ visits, cursor }) => {
      const index = requested && requested.wsId === activeWorkspaceId && requested.tabId === tabId
        ? visits.indexOf(requested) : -1;
      if (index >= 0) return { visits, cursor: index };
      const next = [...visits.slice(0, cursor + 1), { wsId: activeWorkspaceId, tabId }].slice(-100);
      return { visits: next, cursor: next.length - 1 };
    });
  }, [activeWorkspaceId, activeWsState.activeTabId]);

  function historyButton(step: number) {
    const { visits, cursor } = history;
    const valid = (visit: Visit) => {
      if (visit.wsId === activeWorkspaceId && visit.tabId === activeWsState.activeTabId) return false;
      if (visit.wsId !== HOME_WORKSPACE_ID && !activeMounts.some(m => m.mount_id === visit.wsId)) return false;
      const ws = getWorkspaceTabState(workspaceTabsById, visit.wsId);
      return visit.tabId ? ws.tabs.some(t => t.id === visit.tabId) : !ws.tabs.length;
    };
    const visit = step < 0 ? visits.slice(0, cursor).findLast(valid) : visits.slice(cursor + 1).find(valid);
    const label = step < 0 ? "后退" : "前进";
    return <Button disabled={!visit} aria-label={label} title={label} data-tauri-drag-region={desktop.isDesktop ? "false" : undefined}
      onClick={() => {
        if (!visit) return;
        requestedVisit.current = visit;
        const ws = getWorkspaceTabState(workspaceTabsByIdRef.current, visit.wsId);
        activateWorkspaceTabItem(visit.wsId, ws.tabs.find(t => t.id === visit.tabId) ?? null);
      }}>{step < 0 ? <IconChevronLeft size={15} /> : <IconChevronRight size={15} />}</Button>;
  }

  const panel = page === "bot" ? botViews : page === "room" ? roomViews : undefined;
  return <Workbench rail={rail} sidebar={sidebar} inspector={panel ? panel.inspector ?? null : details}
    inspectorOpen={panel ? !!panel.visible : isWorkspaceView && !zen && inspector}
    onInspectorChange={panel?.setVisible ?? setInspector} zen={isWorkspaceView && zen}
    sidebarVisible={isWorkspaceView || standaloneChat}
    sidebarTitle={approvalsOpen ? "审批待办" : "工作区列表"}
    sidebarCollapsed={sidebarCollapsed}
    onSidebarCollapsedChange={setSidebarCollapsed}
    onReturnToWorkspace={() => navigate("studio")}
    desktopController={desktop.controller}
    title={!isWorkspaceView && navigation.find(([key]) => key === page)?.[1]}
    history={<div className="titlebar-history">{historyButton(-1)}{historyButton(1)}</div>}
    onOpenCommandPalette={() => setCmdkOpen(true)}
    commandPaletteVisible={!zen && (desktop.isDesktop || !isWorkspaceView || sidebarCollapsed)}
    tabs={isWorkspaceView && !zen && (
      <WorkspaceTabBar
        compactActions chatPreferences={chatDisplay} onChatPreferencesChange={changeChatDisplay}
        workspaceName={activeWorkspaceName}
        tabs={workspaceTabItems}
        activeTabId={activeWsState.activeTabId}
        {...activeCreation}
        recentThreads={workspaceRecentThreads}
        layout={layout}
        onLayout={setLayout}
        onHandoff={activeSession && activeEntry ? () => startTransfer(activeSession, activeEntry.item.label) : undefined}
        onSelectTab={selectTabInActiveWorkspace}
        onCloseTab={closeTabInActiveWorkspace}
        onTabContextMenu={handleWorkspaceTabContextMenu}
        onCreateMenuOpenChange={setTabMenuOpen}
      />
    )}
    drawer={isWorkspaceView && !zen && bottom && <section className="terminal-drawer" aria-label="终端抽屉" data-collapsed={collapsed}>
        <header className="row">
          <Button aria-expanded={!collapsed} onClick={() => setCollapsedForWorkspace(activeWorkspaceId, !collapsed)}>
            <IconTerminal size={14} /><span className="truncate">{bottom.title}</span> · {collapsed ? "展开终端" : "收起终端"}
          </Button>
          <Button aria-label="关闭抽屉视图，保留终端" title="仅关闭抽屉视图，保留终端"
            onClick={() => close(drawer)}><IconClose size={14} /></Button>
        </header>
        <div hidden={collapsed}>{terminalPane(bottom)}</div>
      </section>}
    topbar={<>
      {!zen && <>
        <Button className="titlebar-extra" aria-label="新建 Worker" title="新建 Worker" disabled={busy || !prefs || !snapshot}
          onClick={() => setLauncher(snapshot)}><IconPlus size={15} /></Button>
        {isWorkspaceView && <>
          <Button aria-label="查看 Diff" title="查看 Diff" aria-pressed={inspector && tab === "diff"}
            onClick={() => inspector && tab === "diff" ? setInspector(false) : showDiff()}><IconDiff size={16} /></Button>
          <Button aria-label="打开终端" aria-expanded={Boolean(bottom && !collapsed)} disabled={busy || !nodeId || !prefs}
            onClick={() => {
              if (bottom) setCollapsedForWorkspace(activeWorkspaceId, !collapsed);
              else if (activeMount) openShell(activeMount.node_id, true);
              else if (online.length > 1 || !activeDevice?.online) setShellMenu("drawer");
              else openShell(nodeId, true);
            }} title="终端抽屉"><IconTerminal size={16} /></Button>
        </>}
        <span className={"connection " + state} title={status[state]}>{status[state]}</span>
      </>}
      {isWorkspaceView && <Button aria-label={zen ? "退出禅模式" : "禅模式"} title={zen ? "退出禅模式" : "禅模式"}
        aria-pressed={zen} onClick={() => setZen(current => !current)}><IconLayoutSingle size={16} /></Button>}
    </>}>
    {approvalBar}
    {parentHost && createPortal(
      <SubtaskPanel key={JSON.stringify([local?.node_id, parentHost, thread.thread_id])}
          client={client} parentId={thread.thread_id} host={parentHost} remote={parentHost !== local?.node_id}
          nodes={nodes} onOpenDevice={manage}
          ready={state === "connected" && gateway.getLocalNodeId() === local?.node_id && threadSubscribeState === "ready"}
          epoch={gateway.reconnectEpoch} onWaiting={setWaiting} />, taskRoot)}
    <CommandPalette open={cmdkOpen} onOpenChange={setCmdkOpen} items={commandItems} />
    <ContextMenu
      open={Boolean(contextMenu)}
      x={contextMenu?.x ?? 0}
      y={contextMenu?.y ?? 0}
      items={contextMenu?.session ? sessionMenu(contextMenu.session)
        : contextMenu?.botId ? botViews?.menuItems?.(contextMenu.botId, menuAction) ?? []
        : contextMenu?.roomId ? roomViews?.menuItems?.(contextMenu.roomId, menuAction) ?? [] : contextItems}
      compact={Boolean(contextMenu?.session)}
      returnFocusTo={contextMenu?.returnFocusTo}
      ariaLabel={contextMenu?.ariaLabel}
      onClose={closeContextMenu}
    />
    {removal && renderRemovalDialog(removal)}
    <Dialog
      title="更改终端标题"
      open={Boolean(renamingTerminal)}
      onOpenChange={open => { if (!open) setRenamingTerminal(null); }}
    >
      {renamingTerminal && (
        <form
          className="stack"
          onSubmit={e => {
            e.preventDefault();
            const trimmed = renamingTerminal.value.trim();
            updateSidebarPrefs(cur => {
              const nextTitles = { ...(cur.terminalCustomTitles ?? {}) };
              if (trimmed) nextTitles[renamingTerminal.ptyId] = trimmed;
              else delete nextTitles[renamingTerminal.ptyId];
              return { ...cur, terminalCustomTitles: nextTitles };
            });
            setRenamingTerminal(null);
          }}
        >
          <label>
            显示名称
            <Input
              autoFocus
              aria-label="终端标题"
              value={renamingTerminal.value}
              onChange={e => setRenamingTerminal(cur => (cur ? { ...cur, value: e.target.value } : null))}
            />
          </label>
          <div className="row justify-end">
            <Button onClick={() => setRenamingTerminal(null)}>取消</Button>
            <Button type="submit" className="primary">保存标题</Button>
          </div>
        </form>
      )}
    </Dialog>
    {transfer && <HandoffDialog key={JSON.stringify([transfer.session.origin_node_id, sessionKey(transfer.session)])}
      {...modelSources} connected={state === "connected" && gateway.getLocalNodeId() === transfer.controller}
      onLoadCapabilities={gateway.loadNodeCapabilities}
      sourceActive={sourceStatus === "running" || sourceStatus === "awaiting_permission"}
      source={handoffSource(transfer.session)} origin={transfer.session.origin_node_id} title={transfer.title}
      nodes={nodes} targetId={transfer.targetId} preview={transferNode} sourceMount={transfer.session.mount_id}
      mounts={activeMounts.filter(m => !transfer.session.project_id || m.project_id === transfer.session.project_id)}
      onTarget={targetId => setTransfer({ ...transfer, targetId })}
      onClose={() => setTransfer(undefined)}
      onExcerpt={params => client.ptyExportExcerpt(params)}
      onResume={transfer.pending && (() => {
        bumpChatNavEpoch();
        return openEndpoint(transfer.pending!, chatNavEpochRef.current);
      })}
      onTransfer={async params => {
        const epoch = chatNavEpochRef.current;
        // Chat → Chat releases the observed source turn. Unopened rows may not have a live subscription.
        if (params.source.kind === "chat" && params.target_kind === "chat") {
          const { thread_id } = params.source;
          const latest = (await client.threadList()).find(t => t.thread_id === thread_id &&
            t.origin_node_id === transfer.session.origin_node_id);
          if (!latest || gateway.isThreadDeleted(thread_id) || transferRef.current !== transfer) {
            throw new Error("无法核对来源对话，请重新确认。");
          }
          const last = gateway.getThreadEventsSnapshot(thread_id).at(-1);
          if (latest.status === "running" || latest.status === "awaiting_permission" ||
            (last && last.seq >= latest.last_seq && turnActive(last))) {
            throw new Error("来源对话有活跃任务，请先停止任务再交接。");
          }
        }
        const result = await client.workspaceHandoff(params);
        const link = handoffLink(result, transfer.session, transfer.controller);
        if (result.to_node_id !== transfer.targetId || result.target_kind !== params.target_kind ||
          (result.handoff_id && result.handoff_id !== params.handoff_id)) {
          throw new Error("交接回执与请求不匹配，请用原参数重试。");
        }
        remember(link);
        setTransfer(current => current === transfer ? { ...transfer, pending: link.to } : current);
        if (epoch !== chatNavEpochRef.current || transferRef.current !== transfer ||
          gateway.getLocalNodeId() !== transfer.controller) return;
        bumpChatNavEpoch();
        await openEndpoint(link.to, chatNavEpochRef.current);
      }} />}
    {handoffTarget && (handoffTarget.nodeSnapshot ?? snapshot) && <HandoffDialog
      {...modelSources} onLoadCapabilities={gateway.loadNodeCapabilities}
      key={`${handoffTarget.threadId}:${(handoffTarget.nodeSnapshot ?? snapshot)!.node_id}`}
      nodes={online}
      current={(handoffTarget.nodeSnapshot ?? snapshot)!}
      profiles={gateway.profiles}
      busy={busy || handoffTarget.status === "loading"}
      submitDisabled={handoffTarget.status !== "ready"}
      statusMessage={handoffTarget.status === "loading" ? "正在确认目标会话状态…" : undefined}
      error={handoffTarget.error || gateway.error}
      onClose={() => {
        handoffReqTokenRef.current += 1;
        setHandoffTarget(null);
        setPendingHandoff(undefined);
        setError("");
      }}
      onLoadNode={async target_node_id => {
        let next: NodeSettingsSnapshot | undefined;
        await run(async () => {
          const node = await client.nodeSettingsGet({ target_node_id });
          if (node.node_id !== target_node_id) throw new Error("设备快照与请求目标不匹配");
          next = node;
        });
        return next;
      }}
      onResume={pendingHandoff && (() => run(() => openHandoff(pendingHandoff)))}
      onSubmit={params => {
        if (handoffTarget.status !== "ready") return;
        const lockedThreadId = handoffTarget.threadId;
        void run(async () => {
          const result = await client.threadHandoff({ thread_id: lockedThreadId, ...params });
          setPendingHandoff(result);
          setHandoffs(current => ({ ...current, [result.to_thread_id]: result }));
          await openHandoff(result);
        });
      }} />}
    <Dialog title={tuiTarget?.includeShell ? "选择终端或 TUI Agent" : "新建 TUI Worker"} open={!!tuiTarget} onOpenChange={() => setTuiTarget(undefined)}>
      {tuiTarget && <>
        <p className="meta">{deviceName(tuiTarget.nodeId)} · 选择终端引擎</p>
        <div className="tui-engines">
          {tuiTarget.includeShell && <Button disabled={busy || menuTarget !== tuiTarget.nodeId}
            onClick={() => openTerminalInWorkspace(tuiTarget.wsId, tuiTarget.nodeId)}>
            <IconTerminal size={18} />普通终端 (Shell)
          </Button>}
          {!tuiNode && <p role="status">{menuNode.error ?? (menuTarget === tuiTarget.nodeId ? "正在加载引擎…" : "工作区目标设备已变更")}</p>}
          {menuTarget === tuiTarget.nodeId && menuNode.retry &&
            <Button onClick={menuNode.retry}>重试加载引擎</Button>}
          {tuiNode && !tuiSlots.length && <p>请在设备设置启用支持 TUI 的引擎</p>}
          {tuiSlots.map(slot =>
            <Button key={adapterKey(slot.adapter)} disabled={busy}
              onClick={() => openTerminalInWorkspace(tuiTarget.wsId, tuiTarget.nodeId, slot)}>
              <IconAdapterMark slot={slot.adapter.slot} size={18} />
              <span className="truncate">{adapterDisplayName(slot.adapter, { compact: true, fallbackLabel: slot.label })}</span>
              <span className="meta truncate" aria-hidden="true">{slot.default_model}</span>
              <IconChevronRight size={14} />
            </Button>)}
        </div>
        {errorAlert(tuiTarget.error, setTuiError)}
      </>}
    </Dialog>
    <Dialog title="打开终端" open={!!shellMenu} onOpenChange={setShellMenu}>
      {online.map(node => <Button key={node.id} disabled={busy} onClick={() => openShell(node.id, shellMenu === "drawer")}>
        <IconTerminal size={14} /> <span className="truncate">{node.name}</span>
      </Button>)}
      {shellMenu && error}
    </Dialog>
    {managedProject && !renamingProject && !renamingWorkspace && !createWsProject &&
      <ProjectWorkspaceManagerModal project={managedProject} mounts={activeMounts} devices={nodes} hosts={hosts}
        hiddenIds={sidebarPrefs.hiddenWorkspaceIds} busy={busy} error={gateway.error}
        onClose={() => setManagedProjectId("")}
        onRename={() => setRenamingProject({ project: managedProject, value: managedProject.name })}
        onBind={() => openCreateWorkspaceDialog(managedProject)}
        onRenameMount={mount => setRenamingWorkspace({ mount, value: getWorkspaceDisplayName(mount) })}
        onToggleHidden={toggleHiddenWorkspace} onRemove={removeWorkspace}
        onEnter={id => { setManagedProjectId(""); selectWorkspace(id); }} />}
    <CreateWorkspaceDialog
      open={Boolean(createWsProject)}
      projectName={createWsProject?.name ?? ""}
      onlineDevices={online}
      localNodeId={local?.node_id}
      initialNodeId={snapshot?.node_id}
      candidates={workspaceDirectoryCandidates}
      busy={busy || createWsBusy}
      error={createWsError}
      onOpenChange={open => {
        if (!open && createWsBusyRef.current) return;
        if (!open) {
          setCreateWsProject(null);
          setCreateWsError("");
          createWsDraftMountIdRef.current = null;
        }
      }}
      onSubmit={handleCreateWorkspace}
    />
    <Dialog
      title="重命名工作区"
      open={Boolean(renamingWorkspace)}
      onOpenChange={open => { if (!open && canCancelRename) setRenamingWorkspace(null); }}
    >
      {renamingWorkspace && (
        <form className="stack" onSubmit={e => {
          e.preventDefault();
          const target = renamingWorkspace;
          const trimmed = target.value.trim();
          void gateway.upsertMount({
            mount_id: target.mount.mount_id,
            label: trimmed,
            project_id: target.mount.project_id,
            node_id: target.mount.node_id,
            role: target.mount.role,
            local_path: target.mount.local_path,
            strategy_kind: target.mount.strategy_kind,
            worktree_include: target.mount.worktree_include,
            setup_commands: target.mount.setup_commands,
            verify_commands: target.mount.verify_commands,
          }, setWorkspaceRenameError).then(ok => { if (ok) setRenamingWorkspace(null); });
        }}>
          <label className="stack">
            <span>工作区名称（留空则恢复默认目录名）</span>
            <Input
              aria-label="新工作区名称"
              autoFocus
              value={renamingWorkspace.value}
              onChange={e => setRenamingWorkspace(cur => cur ? { ...cur, value: e.target.value } : null)}
            />
          </label>
          <div className="row justify-end">
            <Button disabled={!canCancelRename} onClick={() => setRenamingWorkspace(null)}>取消</Button>
            <Button type="submit" disabled={busy} className="primary">保存名称</Button>
          </div>
          {errorAlert(renamingWorkspace.error, setWorkspaceRenameError)}
        </form>
      )}
    </Dialog>
    <Dialog
      title="重命名项目"
      open={Boolean(renamingProject)}
      onOpenChange={open => { if (!open && canCancelRename) setRenamingProject(null); }}
    >
      {renamingProject && (
        <form className="stack" onSubmit={e => {
          e.preventDefault();
          const target = renamingProject;
          const trimmed = target.value.trim();
          if (!trimmed) return;
          void gateway.upsertProject({
            project_id: target.project.project_id,
            name: trimmed,
            conventions_path: target.project.conventions_path,
            max_auto_cycles: target.project.max_auto_cycles,
            verify_commands: target.project.verify_commands,
          }, setProjectRenameError).then(ok => { if (ok) setRenamingProject(null); });
        }}>
          <label className="stack">
            <span>项目名称</span>
            <Input
              aria-label="新项目名称"
              autoFocus
              required
              value={renamingProject.value}
              onChange={e => setRenamingProject(cur => cur ? { ...cur, value: e.target.value } : null)}
            />
          </label>
          <div className="row justify-end">
            <Button disabled={!canCancelRename} onClick={() => setRenamingProject(null)}>取消</Button>
            <Button type="submit" disabled={busy} className="primary">保存名称</Button>
          </div>
          {errorAlert(renamingProject.error, setProjectRenameError)}
        </form>
      )}
    </Dialog>
    <Dialog title="新建项目" open={newProjectOpen} onOpenChange={handleNewProjectOpenChange}>
      <form className="stack" onSubmit={e => { void handleCreateProject(e); }}>
        <label className="stack">
          <span>项目名称</span>
          <Input
            aria-label="项目名称"
            required
            autoFocus
            value={newProjectName}
            disabled={busy || newProjectBusy}
            onChange={e => setNewProjectName(e.target.value)}
            placeholder="例如：Hitch"
          />
        </label>
        <label className="stack">
          <span>工作目录</span>
          <Input
            aria-label="工作目录"
            list="hitch-new-project-dirs"
            value={newProjectPath}
            disabled={busy || newProjectBusy}
            onChange={e => setNewProjectPath(e.target.value)}
            placeholder="例如：/workspace/my-project（可选）"
          />
          {directories.size > 0 && (
            <datalist id="hitch-new-project-dirs">
              {Array.from(directories.values()).map(dir => (
                <option key={dir.cwd} value={dir.cwd}>{dir.cwd}</option>
              ))}
            </datalist>
          )}
        </label>
        {online.length > 0 ? (
          <label className="stack">
            <span>目标设备</span>
            <select
              aria-label="目标设备"
              value={effectiveNewProjectNodeId}
              disabled={busy || newProjectBusy}
              onChange={e => setNewProjectNodeId(e.target.value)}
            >
              {online.map(node => (
                <option key={node.id} value={node.id}>{node.name}</option>
              ))}
            </select>
          </label>
        ) : (
          <div role="alert" className="muted">当前没有在线设备，暂时无法创建项目</div>
        )}
        <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
          <Button type="button" disabled={newProjectBusy} onClick={() => handleNewProjectOpenChange(false)}>取消</Button>
          <Button type="submit" className="primary" disabled={busy || newProjectBusy || !newProjectName.trim() || !effectiveNewProjectNodeId}>创建项目</Button>
        </div>
      </form>
      {newProjectOpen && error}
    </Dialog>
    <Dialog title="新建 Worker" open={!!launcher} onOpenChange={() => setLauncher(undefined)}>
      {launcher && prefs && <WorkerLauncher key={launcher.node_id} snapshot={launcher} prefs={prefs}
        initialCwd={launcher.node_id === nodeId ? workspace ?? undefined : undefined}
        directories={Array.from(directories.values())} nodes={online} busy={busy}
        onNodeChange={target_node_id => run(async () => {
          const next = await client.nodeSettingsGet({ target_node_id });
          setLauncher(current => current && next);
        })} onLaunch={launch} />}
      {launcher && error}
    </Dialog>
    {!launcher && !newProjectOpen && !shellMenu && !transfer && !handoffTarget && !tuiTarget && !renamingProject && !renamingWorkspace && !managedProject && !removal && !reviewingInInspector && (
      <>
        {degradedNotice}
        {!approvalSheetOpen && workspaceError}
      </>
    )}
    {page === "tickets" && <Tickets gateway={gateway} rooms={roomViews?.groups ?? []} onOpen={setOpenTicket} />}
    {openTicket && <TicketDrawer key={openTicket.ticket_id} gateway={gateway} rooms={roomViews?.groups ?? []}
      ticket={gateway.tickets.find(t => t.ticket_id === openTicket.ticket_id && t.revision >= openTicket.revision) ?? openTicket}
      onClose={() => setOpenTicket(undefined)} />}
    {page === "hosts" && (hosts ? <RemoteHosts client={client} hosts={hosts} busy={busy} run={run}
      bootstrap={gateway.bootstrap} connect={gateway.connect}
      refresh={async () => { await gateway.refreshHosts(); }} onManage={manage}
      onSetSshTransport={gateway.setSshTransport}
      onConfigureRelay={gateway.configureRelay}
      onInviteRelay={gateway.inviteRelay}
      onPairRelay={gateway.pairRelay}
      onRevokeRelay={gateway.revokeRelay}
      onTerminal={id => run(() => spawn(id, shell, { cwd: "", project_id: null, mount_id: null }))} />
      : <Button disabled={busy} onClick={() => run(gateway.refreshHosts)}>刷新主机列表</Button>)}
    {page === "settings" && local && <div className="page settings-page">
      <NodeSwitcherBar nodes={nodes} local={local.node_id} selected={settingsId} onChange={manage} busy={busy} />
      <div className="settings-shell">
        <nav className="settings-nav" aria-label="设置分组">
          {([
            ["all", "全部设置"],
            ["models", "模型与供应商"],
            ["profiles", "Worker Profiles"],
            ["quota", "配额与预算"],
            ["upgrade", "节点自升级"],
            ["appearance", "外观与快捷键"],
          ] as const).map(([key, label]) => (
            <Button
              key={key}
              className="settings-nav-item"
              aria-pressed={settingsSection === key}
              onClick={() => setSettingsSection(key)}
            >
              {label}
            </Button>
          ))}
        </nav>
        <div className="settings-content stack">
          {(settingsSection === "all" || settingsSection === "quota") && quota && (
            <QuotaPanel quota={quota} busy={busy} onClear={adapter => run(() => gateway.readQuota(settingsId, adapter))} />
          )}
          {(settingsSection === "all" || settingsSection === "profiles") && (
            <WorkerProfilesPanel nodes={nodes} profiles={gateway.profiles} busy={busy}
              {...modelSources} currentNodeId={settingsId} snapshotsByNode={gateway.snapshotsByNode}
              onLoadCapabilities={gateway.loadProfileNode}
              onSave={gateway.saveProfile} onDelete={gateway.deleteProfile} />
          )}
          {settingsSection !== "profiles" && (settings && providers && prefs && settings.node_id === settingsId && providers.node_id === settingsId ? <Settings key={settings.node_id} onSkills={gateway.nodeSkills}
            {...modelSources} connected={!!settingsTarget && state === "connected"}
            snapshot={settings} localNodeId={local.node_id} platform={desktop.platform} section={settingsSection}
            dark={dark} onToggleTheme={toggleTheme}
            providers={providers}
            prefs={prefs} onSavePrefs={prefs => run(async () => { gateway.setPrefs(await client.prefsUiSurfacePut({ prefs })); })}
            busy={busy} probing={Boolean(probingNodes[settings.node_id])} onRefresh={() => manage(settingsId)}
            onSelfUpgrade={gateway.selfUpgrade}
            upgradeResult={gateway.upgradeResults[settings.node_id]}
            upgradeError={gateway.upgradeErrors[settings.node_id]}
            upgrading={gateway.upgradingNodeId === settings.node_id}
            onPatch={params => run(async () => {
              const targetNodeId = params.target_node_id ?? settings.node_id;
              const updated = await client.nodeSettingsPatch(params);
              gateway.updateSettings(updated);
              gateway.updateProviders(await client.builtinPiProvidersGet({ target_node_id: targetNodeId }));
              if (params.patch.daily_api_cap_usd !== undefined) await gateway.readQuota(targetNodeId);
              if (params.patch.agent_configs?.length) {
                void gateway.loadNodeCapabilities(
                  updated.node_id,
                  true,
                  agentConfigsCapabilitySig(updated),
                  updated.config_revision,
                );
              }
            }, true)}
            onProbe={() => {
              void runNodeAgentsProbe(settings.node_id, settings.config_revision, { manual: true })
                .then(() => gateway.loadNodeCapabilities(settings.node_id, true));
            }}
            onClone={settingsId !== local.node_id && online.some(n => n.id === settingsId) ? async () => {
              let source;
              await run(async () => {
                const config = await client.builtinPiProvidersGet({ target_node_id: local.node_id });
                if (!config.providers.length) throw new Error("本机暂无 Provider 配置");
                source = config;
              });
              return source;
            } : undefined}
            onSave={params => run(async () => {
              const targetNodeId = params.target_node_id ?? settings.node_id;
              if (targetNodeId !== settings.node_id) {
                throw new Error("供应商保存目标与当前设备设置页不一致，请刷新后重试");
              }
              setSavedProvider("");
              const updated = await client.builtinPiProvidersPut(params);
              if (updated.node_id !== settings.node_id) {
                throw new Error("设备供应商回包与当前设置设备不匹配");
              }
              gateway.updateSettings({ ...settings, builtin_pi_providers: updated.providers }, updated);
              void gateway.loadNodeCapabilities(targetNodeId, true);
              setSavedProvider(settings.display_name + " 的 Provider 配置已保存");
            }, true)} /> : <Button disabled={busy} onClick={() => manage(settingsId)}>刷新设备设置</Button>)}
          {savedProvider && <p role="status">{savedProvider}</p>}
        </div>
      </div>
    </div>}
    {botViews?.modal}
    {botViews?.chat}
    {roomViews?.modal}
    {roomViews?.chat}
    <div className="studio" hidden={page !== "studio"}>
      {workspaceTabEntries.length === 0 ? (
        <>
          {draftSwitchPending && <div className="row" role="status">正在切换目标设备…</div>}
          <WorkspaceEmptyState
          workspaceName={activeWorkspaceName}
          isHome={!activeMount}
          deviceName={activeTarget ? deviceName(activeTarget) : activeMount && deviceName(activeMount.node_id)}
          workspacePath={activeMount?.local_path}
          recentThreads={workspaceRecentThreads}
          onboarding={welcomeOnboarding}
          {...activeCreation}
        />
        </>
      ) : (
        <div className={"session-grid " + layout}>
          {workspaceTabEntries.map(({ tab: wsTab, item, pty, chat }) => {
            const selected = wsTab.id === activeWsState.activeTabId;
            const hidden = layout === "single" && !selected;
            if (wsTab.kind === "chat" && hidden) return null;
            return (
              <section
                key={wsTab.id}
                aria-label={item.label}
                className="studio session-pane"
                data-active={selected}
                style={wsTab.kind === "chat" ? {
                  "--chat-prose-size": chatDisplay.fontSizePx + "px",
                  "--chat-reading-width": { comfortable: "736px", wide: "1000px", full: "100%" }[chatDisplay.readingWidth],
                } as React.CSSProperties : undefined}
                hidden={hidden}
                onFocusCapture={() => { if (pty && !selected) selectTabInActiveWorkspace(wsTab.id); }}
              >
                {layout !== "single" && (
                  <Button
                    className="pane-title"
                    aria-pressed={selected}
                    onClick={() => selectTabInActiveWorkspace(wsTab.id)}
                  >
                    {item.label}
                  </Button>
                )}
                {chat ? handoffBanners(chat) : pty && handoffBanners(pty)}
                {wsTab.kind === "terminal" ? (
                  pty ? (
                    terminalPane(pty)
                  ) : (
                    <div className="row" role="status">
                      正在等待终端「{item.label}」所属节点状态确认…
                    </div>
                  )
                ) : selected ? (
                  chatPane
                ) : chat ? (
                  <BackgroundChat
                    client={client}
                    id={chat.thread_id}
                    events={ownGet(gateway.events, chat.thread_id) ?? []}
                    turnStartedAtMs={gateway.turnStartedAtMsByThread[chat.thread_id]}
                    turnWaitState={gateway.turnClockByThread[chat.thread_id]}
                    onError={gateway.setError}
                    onSelect={() => selectTabInActiveWorkspace(wsTab.id)}
                  />
                ) : null}
              </section>
            );
          })}
        </div>
      )}
    </div>
  </Workbench>;
}
