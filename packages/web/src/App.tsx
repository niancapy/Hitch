import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type {
  BotGroupRecord, BotRecord, ClientOptions, DiffFile, HitchRpcClient, InboxResolvePermissionParams, PermissionMode, PermissionRequest, PtySessionKind, PtySessionSummary,
  NodeSettingsSnapshot, QueuedMessageConfig, ReviewBatchSubmission, ThreadEvent, ThreadSummary, ThreadTurnParams, ThreadHandoffResult,
} from "@hitch/protocol";
import {
  adapterDisplayName, adapterKey, adapterSlotDisplayName, APPROVAL_AUTO_SWITCH_GUARD_MS, type ApprovalSwitchGuard, AnnotateDiffView, Badge, BoardWorkbench, BotStudioPanel, Button, canMoveBotFolderToParent, CommandPalette, type CommandItem,
  Composer, type ComposerDirectoryOption, ContextMenu, type ContextMenuEntry, type ContextMenuState, deleteBotFolderReparenting, eventText, formatMenuShortcut, formatShortcut, HitchLogo, IconAlertTriangle, IconArrowDown, IconBell, IconBellOff, IconBoard, IconBots, IconChat, IconChevronDown, IconChevronRight, IconClipboard, IconClose, IconCopy, IconDiff, IconEraser, IconEyeOff, IconFolder, IconFolderGit, IconFolderPlus,
  IconHandoff, IconInbox, IconLayoutSingle, IconMessagePlus, IconMessages, IconMoon, IconObservability, IconPencil, IconPin, IconPlus, IconSearch, IconServer, IconSettings,
  IconSidebarToggle, IconStop, IconSun, IconTerminal, IconTrash, Inbox, Input, ProposalCard, isTerminalTurnEvent, type Message, OrcaSidebar, type OrcaSidebarPreferences, type ReviewDraft,
  GroupChatPanel, HandoffDialog, HandoffSummary, QuotaPanel, ResourceDashboardPanel, sanitizeOrcaSidebarPreferences, shouldIgnoreContextMenuEvent,
  type SettingsSection, type SidebarBotFolder, type SidebarProjectGroup, type SidebarThreadItem, TAB_COLOR_SWATCHES, ThreadApprovalBar, TraceWaterfallPanel, type TurnWaitState, useDesktopWindowState, WelcomeEmptyState, type WelcomeOnboarding, WorkerProfilesPanel,
  Dialog, type Layout, NodeSwitcherBar, RemoteHosts, SessionTabs, Settings, Tabs, Timeline, Workbench, WorkerLauncher,
  type WorkerDirectory, type WorkerLaunch,
} from "@hitch/ui-core";
import type { TerminalCanvasContextMenuEvent } from "@hitch/ui-terminal";
import { useGateway } from "./useGateway";
import { useTheme } from "./theme";
import { giveBackUnsentDraft } from "./unsentDraft";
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

const RECONNECT_REPLAY_QUIET_MS = 1500;
const RECONNECT_ACTIVE_REPLAY_QUIET_MS = 5000;
const TAIL_REPLAY_FALLBACK_MS = 1200;

const TerminalSession = lazy(() => import("./TerminalSession"));
const shell: PtySessionKind = { kind: "plain_shell", shell_override: null };

function terminalKey(session: Pick<PtySessionSummary, "pty_id">) { return "pty/" + session.pty_id; }

function agentConfigsCapabilitySig(node: Pick<NodeSettingsSnapshot, "agent_configs">): string {
  return node.agent_configs
    .map(slot =>
      [
        adapterKey(slot.adapter),
        slot.enabled ? "1" : "0",
        slot.binary_path ?? "",
        slot.default_model ?? "",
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
  return value === "read_only" || value === "ask" || value === "auto" ? value : undefined;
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
  ["studio", "工作区", IconMessages], ["board", "看板", IconBoard], ["bots", "Bots", IconBots],
  ["observability", "资源与追踪", IconObservability],
  ["inbox", "审批", IconInbox], ["diff", "变更", IconDiff],
  ["hosts", "网格主机", IconServer], ["settings", "设备设置", IconSettings],
] as const;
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

export function App({ socketFactory, onBackgroundPermission }: {
  socketFactory?: ClientOptions["socketFactory"];
  onBackgroundPermission?: (request: PermissionRequest) => void;
}) {
  const [sidebarPrefs, setSidebarPrefs] = useState<OrcaSidebarPreferences>(() => readSidebarPrefs());
  const sidebarPrefsRef = useRef<OrcaSidebarPreferences>(sidebarPrefs);
  sidebarPrefsRef.current = sidebarPrefs;
  const threadsLookupRef = useRef<ThreadSummary[]>([]);
  const botsLookupRef = useRef<BotRecord[]>([]);
  const isNotificationMuted = useCallback((request: PermissionRequest) => {
    const mutedIds = sidebarPrefsRef.current.mutedBotIds;
    if (!mutedIds || mutedIds.length === 0) return false;
    const mutedSet = new Set(mutedIds);
    const matchedThread = threadsLookupRef.current.find(t => t.thread_id === request.thread_id);
    if (matchedThread?.bot_id && mutedSet.has(matchedThread.bot_id)) return true;
    return botsLookupRef.current.some(bot => mutedSet.has(bot.bot_id) && bot.home_thread_id === request.thread_id);
  }, []);
  const gateway = useGateway(socketFactory, onBackgroundPermission, isNotificationMuted);
  const { client, run, snapshot, settings, settingsId, providers, requests, threads, busy, state,
    nodes, online, local, hosts, prefs, terminals, setError } = gateway;
  threadsLookupRef.current = threads;
  botsLookupRef.current = gateway.bots;
  const stateRef = useRef(state);
  stateRef.current = state;
  const reconnectEpochRef = useRef(gateway.reconnectEpoch);
  reconnectEpochRef.current = gateway.reconnectEpoch;
  const { dark, toggleTheme } = useTheme();
  const desktop = useDesktopWindowState();
  const [page, setPage] = useState("studio");
  const pageRef = useRef(page);
  pageRef.current = page;
  const lastWorkspacePageRef = useRef<"studio" | "groups">("studio");
  const [sidebarSearchQuery, setSidebarSearchQuery] = useState("");
  const chatNavEpochRef = useRef(0);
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
    tailSync?: TailSyncState;
  };
  type PendingSwitchState = {
    token: number;
    epoch: number;
    targetId: string;
    lockComposer?: boolean;
  };
  const nextSubTokenRef = useRef(0);
  const nextColdSwitchTokenRef = useRef(0);
  const activeSubRef = useRef<ActiveSubHandle | null>(null);
  const [activeSubState, setActiveSubState] = useState<{
    threadId: string;
    status: "syncing" | "ready" | "error";
    baselineReplayUncertain?: boolean;
  } | null>(null);
  function syncActiveSubState(handle: ActiveSubHandle | null) {
    setActiveSubState(
      handle
        ? {
            threadId: handle.threadId,
            status: handle.status,
            baselineReplayUncertain: Boolean(handle.baselineReplayUncertain),
          }
        : null,
    );
  }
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
  function bumpChatNavEpoch() {
    chatNavEpochRef.current += 1;
    setChatNavEpoch(chatNavEpochRef.current);
    setPendingSwitchState(null);
    gateway.clearDeferredQueueError();
    coldSwitchControllerRef.current?.abort();
    coldSwitchControllerRef.current = null;
  }
  function navigatePage(nextPage: string) {
    setContextMenu(null);
    bumpChatNavEpoch();
    if (nextPage === "studio" || nextPage === "groups") {
      lastWorkspacePageRef.current = nextPage;
    }
    pageRef.current = nextPage;
    setPage(nextPage);
  }
  function navigateToWorkspace() {
    if (pageRef.current === "studio" || pageRef.current === "groups") {
      setContextMenu(null);
      setTab("thread");
      return;
    }
    navigatePage(lastWorkspacePageRef.current);
    setTab("thread");
  }
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("all");
  const [probingNodes, setProbingNodes] = useState<Record<string, boolean>>({});
  const inFlightProbesRef = useRef<Map<string, Promise<void>>>(new Map());
  const completedAutoProbeKeysRef = useRef<Set<string>>(new Set());
  const failedAutoProbeKeysRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  type WorkspaceDraftEntry = { path: string; projectId?: string | null; mountId?: string | null; version: number };
  const [draftWorkspaceByNode, setDraftWorkspaceByNode] = useState<Record<string, WorkspaceDraftEntry>>({});
  const draftWorkspaceByNodeRef = useRef<Record<string, WorkspaceDraftEntry>>({});
  type PermissionDraftEntry = { mode: PermissionMode; editVersion: number };
  const [permissionDraftByThread, setPermissionDraftByThread] = useState<Record<string, PermissionDraftEntry>>({});
  const permissionDraftByThreadRef = useRef<Record<string, PermissionDraftEntry>>({});
  const nextPermDraftVersionRef = useRef(0);
  const promptPermCommitSeqRef = useRef<Map<string, number>>(new Map());
  function setDraftWorkspaceForNode(
    targetNodeId: string,
    path: string,
    meta?: { projectId?: string | null; mountId?: string | null },
  ) {
    setDraftWorkspaceByNode(cur => {
      const prev = cur[targetNodeId];
      const next = {
        ...cur,
        [targetNodeId]: {
          path,
          projectId: meta ? (meta.projectId ?? null) : null,
          mountId: meta ? (meta.mountId ?? null) : null,
          version: (prev?.version ?? 0) + 1,
        },
      };
      draftWorkspaceByNodeRef.current = next;
      return next;
    });
  }
  function clearDraftWorkspaceIfVersionMatches(targetNodeId: string, expectedVersion: number) {
    setDraftWorkspaceByNode(cur => {
      const current = cur[targetNodeId];
      if (!current || current.version !== expectedVersion || (current.path === "" && !current.projectId && !current.mountId)) {
        return cur;
      }
      const next = {
        ...cur,
        [targetNodeId]: { path: "", projectId: null, mountId: null, version: current.version },
      };
      draftWorkspaceByNodeRef.current = next;
      return next;
    });
  }
  function setPermissionDraft(key: string, mode: PermissionMode) {
    const nextVersion = ++nextPermDraftVersionRef.current;
    setPermissionDraftByThread(cur => {
      const next = { ...cur, [key]: { mode, editVersion: nextVersion } };
      permissionDraftByThreadRef.current = next;
      return next;
    });
  }
  function clearPermissionDraftIfVersionMatches(key: string, expectedVersion: number) {
    setPermissionDraftByThread(cur => {
      const current = cur[key];
      if (!current || current.editVersion !== expectedVersion) return cur;
      const next = { ...cur };
      delete next[key];
      permissionDraftByThreadRef.current = next;
      return next;
    });
  }
  function migratePermissionDraftIfNewer(fromKey: string, toKey: string, capturedVersion: number) {
    if (fromKey === toKey) return;
    setPermissionDraftByThread(cur => {
      const pending = cur[fromKey];
      if (!pending || pending.editVersion <= capturedVersion) return cur;
      const next = { ...cur };
      delete next[fromKey];
      if (!next[toKey]) {
        next[toKey] = { mode: pending.mode, editVersion: ++nextPermDraftVersionRef.current };
      }
      permissionDraftByThreadRef.current = next;
      return next;
    });
  }
  const [obsTab, setObsTab] = useState<"dashboard" | "trace">("dashboard");
  const [traceSeed, setTraceSeed] = useState<{ trace_id?: string; issue_id?: string }>({});
  const [boardProjectId, setBoardProjectId] = useState("");
  const [boardIssueId, setBoardIssueId] = useState("");
  const [inspector, setInspector] = useState(() => !window.matchMedia("(max-width: 1000px)").matches);
  const [tab, setTab] = useState("thread");
  const [id, setId] = useState("");
  const draftKey = id;
  const [openIds, setOpenIds] = useState<string[]>([]);
  const [layout, setLayout] = useState<Layout>("single");
  const [launcher, setLauncher] = useState<NodeSettingsSnapshot>();
  type HandoffTargetState = {
    threadId: string;
    status: "loading" | "ready" | "error";
    error?: string;
    nodeSnapshot?: NodeSettingsSnapshot;
  };
  const [handoffTarget, setHandoffTarget] = useState<HandoffTargetState | null>(null);
  const handoffReqTokenRef = useRef(0);
  const [handoffs, setHandoffs] = useState<Record<string, ThreadHandoffResult>>({});
  const [pendingHandoff, setPendingHandoff] = useState<ThreadHandoffResult>();
  const [shellMenu, setShellMenu] = useState(false);
  const [savedProvider, setSavedProvider] = useState("");
  const [drawer, setDrawer] = useState("");
  const [collapsed, setCollapsed] = useState(false);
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
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const closeContextMenu = useCallback(() => setContextMenu(null), []);
  const [selectedBotStudioId, setSelectedBotStudioId] = useState("");
  const [renamingTerminal, setRenamingTerminal] = useState<{ ptyId: string; value: string } | null>(null);
  const [botFolderDialog, setBotFolderDialog] = useState<
    | { mode: "create"; name: string; parentFolderId: string | null; moveItemKey?: string; openCreateGroupAfter?: boolean }
    | { mode: "rename"; folderId: string; name: string }
    | null
  >(null);
  const [pendingGroupFolderId, setPendingGroupFolderId] = useState<string | null>(null);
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
  const drawerRef = useRef(drawer);
  drawerRef.current = drawer;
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
  const [draftStore, setDraftStore] = useState<DraftStore>({ messages: {}, returned: {} });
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
    setDraftStore(current => {
      const tracked = current.returned[key];
      const hasAutoTracked = tracked?.some(item => item.autoRestoredUnedited);
      return {
        messages: { ...current.messages, [key]: text },
        returned: hasAutoTracked
          ? {
              ...current.returned,
              [key]: tracked!.map(item =>
                item.autoRestoredUnedited ? { ...item, autoRestoredUnedited: false } : item,
              ),
            }
          : current.returned,
      };
    });
  }
  function clearDraftNow(key: string) {
    setDraftStore(current => {
      if (!current.messages[key] && !(key in current.returned)) return current;
      const nextReturned = { ...current.returned };
      delete nextReturned[key];
      return {
        messages: current.messages[key] ? { ...current.messages, [key]: "" } : current.messages,
        returned: nextReturned,
      };
    });
  }
  function restoreFailedDraft(key: string, rawText: string, submitSeq: number, autoMeta?: AutoRestoredDraftMeta) {
    if (!rawText.trim()) return;
    const chunk: ReturnedDraftChunk = {
      seq: submitSeq,
      text: rawText,
      ...(autoMeta ? { ...autoMeta, autoRestoredUnedited: true } : {}),
    };
    setDraftStore(current => {
      const existing = current.messages[key] ?? "";
      const tracked = current.returned[key] ?? [];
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
            messages: current.messages[key] === merged ? current.messages : { ...current.messages, [key]: merged },
            returned: { ...current.returned, [key]: nextTracked },
          };
        }
      }
      return {
        messages: giveBackUnsentDraft(current.messages, key, rawText),
        returned: { ...current.returned, [key]: [chunk] },
      };
    });
  }
  function retractConfirmedAutoRestoredDrafts(eventsByThread: Record<string, ThreadEvent[] | undefined>) {
    setDraftStore(current => {
      let nextMessages: Record<string, string> | null = null;
      let nextReturned: Record<string, ReturnedDraftChunk[]> | null = null;

      for (const [tid, tracked] of Object.entries(current.returned)) {
        if (!tracked || tracked.length === 0) continue;
        const threadEvents = eventsByThread[tid];
        if (!threadEvents || threadEvents.length === 0) continue;
        if (!tracked.some(item => item.autoRestoredUnedited)) continue;

        const existing = current.messages[tid] ?? "";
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

        if (!nextMessages) nextMessages = { ...current.messages };
        if (!nextReturned) nextReturned = { ...current.returned };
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
  const message = messages[draftKey] ?? "";
  function setMessage(text: string) { setDraftForKey(draftKey, text); }
  const promptInFlight = inFlightPrompts.has(draftKey);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [reviews, setReviews] = useState<Record<string, ReviewDraft>>({});
  const [sent, setSent] = useState("");
  const review = reviews[id] ?? { annotations: [], summary: "" };
  const thread = threads.find(t => t.thread_id === id);
  useEffect(() => {
    gateway.setActiveQueueThread(thread?.thread_id ?? "", chatNavEpochRef.current);
  }, [thread?.thread_id, chatNavEpoch]);
  const handoff = handoffs[id];
  const quota = gateway.quotaByNode.get(settingsId);
  const terminal = terminals.find(t => terminalKey(t) === id);
  const terminalIssue = terminal?.session_kind.kind === "agent_tui_worker" &&
    (!terminal.running ? "终端已退出" : state !== "connected" ? "连接已断开" : "");
  const workspace = terminal?.cwd ?? thread?.workspace_path;
  const project = terminal?.project_id ?? thread?.project_id ?? null;
  const nodeId = terminal?.origin_node_id ?? thread?.origin_node_id ?? snapshot?.node_id;
  const remoteId = nodeId !== local?.node_id ? nodeId : undefined;
  const activeDevice = nodes.find(node => node.id === nodeId);
  function deviceName(id: string) { return nodes.find(node => node.id === id)?.name ?? id; }
  const events = gateway.events[id] ?? [];
  const activeOptimistic = useMemo(
    () => selectOptimisticForView(optimisticMessages, id, chatNavEpoch, events),
    [optimisticMessages, id, chatNavEpoch, events],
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

    if (hasAuthoritativeRows && !isInitialReplayPotentiallyTruncated(replayEvents, latestEvents, knownLastSeq)) {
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
        if (targetNodeId) {
          const committed = await ensureNodeCommitted(
            targetNodeId,
            preparedNode,
            controller.signal,
            () => activeSubRef.current?.token === token,
          );
          if (controller.signal.aborted || activeSubRef.current?.token !== token) return;
          if (!committed) {
            handle.status = "error";
            setActiveSubState({ threadId, status: "error" });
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
          setActiveSubState({ threadId, status: "error" });
          gateway.setError((err as Error)?.message || String(err));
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

  function activate(key: string, subHandle?: ActiveSubHandle, activeController?: AbortController) {
    if (idRef.current) gateway.flushPendingThreadEvents(idRef.current);
    const previous = activeSubRef.current;
    if (previous && previous.token !== subHandle?.token) {
      clearHandleTailSync(previous);
      previous.unsubscribe().catch(error => gateway.setError(error.message));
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
    if (key) {
      if (key.startsWith("pty/")) {
        const pty = terminalsRef.current.find(t => terminalKey(t) === key);
        if (pty) gateway.setDesiredNode(pty.origin_node_id);
      } else {
        const activeThread = threadsRef.current.find(t => t.thread_id === key);
        if (activeThread) gateway.setDesiredNode(activeThread.origin_node_id);
      }
    }
    pinned.current = true;
    setAtBottom(true);
    if (key) {
      if (!openIdsRef.current.includes(key)) {
        openIdsRef.current = [...openIdsRef.current, key];
      }
      setOpenIds(ids => ids.includes(key) ? ids : [...ids, key]);
    }
    if (drawerRef.current === key) {
      drawerRef.current = "";
      setDrawer(cur => (cur === key ? "" : cur));
    }
    setFile(undefined);
    lastWorkspacePageRef.current = "studio";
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
        if (page === "studio") activate(terminalKey(previous));
        restored.current = true;
        return;
      }
    }
    restored.current = true;
    if (terminal && remoteId) sessionStorage.setItem(key, JSON.stringify([remoteId, terminal.pty_id]));
    else sessionStorage.removeItem(key);
  }, [id, terminal, terminals, local, remoteId]);

  function startNewDraft() {
    bumpChatNavEpoch();
    activate("");
  }

  async function selectThread(
    next: ThreadSummary,
    skipQueueLoad = false,
    shouldActivate?: () => boolean,
    forceColdSync = false,
    onNodeSnapshot?: (node: NodeSettingsSnapshot) => void,
  ): Promise<boolean> {
    if (idRef.current) gateway.flushPendingThreadEvents(idRef.current);
    const capturedNavEpoch = chatNavEpochRef.current;
    const capturedReconnectEpoch = reconnectEpochRef.current;
    const isStillCurrent = () =>
      chatNavEpochRef.current === capturedNavEpoch && (!shouldActivate || shouldActivate());

    const hasCachedHistory = !forceColdSync && !shouldActivate && gateway.getThreadEventsSnapshot(next.thread_id).length > 0;
    const needsNodeLoad =
      next.origin_node_id !== snapshotRef.current?.node_id ||
      (gateway.getCommittedNodeId() !== "" && gateway.getCommittedNodeId() !== next.origin_node_id);

    if (hasCachedHistory) {
      const controller = new AbortController();
      if (!skipQueueLoad) {
        void gateway.loadThreadQueue(next.thread_id, controller.signal, {
          silentIfInactive: true,
          navEpoch: capturedNavEpoch,
          isStillCurrent: () => chatNavEpochRef.current === capturedNavEpoch,
        });
      }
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
      activate(next.thread_id, handle, controller);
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
            if (activeSubRef.current?.token !== subToken || controller.signal.aborted) {
              void subscription.unsubscribe().catch(() => {});
              return;
            }
            if (!committed) {
              handle.status = "error";
              setActiveSubState({ threadId: next.thread_id, status: "error" });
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
            setActiveSubState({ threadId: next.thread_id, status: "error" });
            gateway.setError((retryErr as Error)?.message || String(retryErr));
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
          setActiveSubState({ threadId: next.thread_id, status: "error" });
          gateway.setError((error as Error)?.message || String(error));
        },
      );
      return true;
    }

    // Cold switch initiated by navigation: lock submit actions for this epoch until both subscribe and node load commit atomically.
    // Blank-page thread.create activation passes `shouldActivate` and is already guarded by `inFlightPromptsRef`.
    const trackColdSwitchLock = !shouldActivate;
    const coldController = new AbortController();
    const coldToken = ++nextColdSwitchTokenRef.current;
    if (trackColdSwitchLock) {
      coldSwitchControllerRef.current?.abort();
      coldSwitchControllerRef.current = coldController;
      setPendingSwitchState({ token: coldToken, epoch: capturedNavEpoch, targetId: next.thread_id });
    }
    if (!skipQueueLoad) {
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
      activate(next.thread_id, handle);
      finalizeActiveSubAfterReplay(handle, replayEvents, capturedReconnectEpoch);
      return true;
    } catch (error) {
      coldController.abort();
      gateway.clearDeferredQueueError({ threadId: next.thread_id, navEpoch: capturedNavEpoch });
      await releaseSubscription();
      if (!isStillCurrent()) return false;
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

  function openThreadFromUi(chat: ThreadSummary) {
    const capturedEpoch = chatNavEpochRef.current;
    setError("");
    void selectThread(chat).catch(error => {
      if (chatNavEpochRef.current === capturedEpoch) {
        gateway.setError((error as Error)?.message || String(error));
      }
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
    void selectThread(targetThread, false, undefined, true, node => {
      resolvedSnapshot = node;
    }).then(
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
    const rows = await client.threadList();
    const next = rows.find(t => t.thread_id === result.to_thread_id);
    if (!next) throw new Error("接力会话已创建，正在等待目标线程可用");
    await selectThread(next);
    gateway.setThreads(current => [next, ...current.filter(t => t.thread_id !== next.thread_id)]);
    setPendingHandoff(undefined);
    setHandoffTarget(null);
  }

  function select(key: string) {
    if (id === key) {
      lastWorkspacePageRef.current = "studio";
      pageRef.current = "studio";
      setPage("studio");
      if (pendingSwitchRef.current || coldSwitchControllerRef.current) {
        bumpChatNavEpoch();
      }
      const activeSub = activeSubRef.current;
      if (activeSub && activeSub.threadId === key && activeSub.status === "error") {
        const chat = threads.find(t => t.thread_id === key);
        if (chat) {
          bumpChatNavEpoch();
          openThreadFromUi(chat);
        }
      }
      return;
    }
    bumpChatNavEpoch();
    const chat = threads.find(t => t.thread_id === key);
    if (chat) openThreadFromUi(chat);
    else activate(key);
  }

  function close(key: string) {
    const remaining = openIds.filter(other => other !== key);
    setOpenIds(remaining);
    if (key === drawer) setDrawer("");
    if (key === id) {
      select(remaining.filter(other => other !== drawer).at(-1) ?? "");
    } else if (pendingSwitchRef.current?.targetId === key) {
      bumpChatNavEpoch();
    }
  }

  function removeTerminalsAndFallback(removedPtys: PtySessionSummary[], preferredKeepKey?: string) {
    if (removedPtys.length === 0) return;
    const removedIdSet = new Set(removedPtys.map(p => p.pty_id));
    const removedKeySet = new Set(removedPtys.map(terminalKey));
    const latestTerminals = terminalsRef.current;
    const latestOpenIds = openIdsRef.current;
    const latestDrawer = drawerRef.current;
    const latestId = idRef.current;
    const latestThreads = threadsRef.current;
    const removedIdx = removedPtys.length === 1 ? latestTerminals.findIndex(t => t.pty_id === removedPtys[0]!.pty_id) : -1;
    const remainingTerminals = latestTerminals.filter(t => !removedIdSet.has(t.pty_id));
    const remainingOpen = latestOpenIds.filter(other => !removedKeySet.has(other));
    const nextDrawer = removedKeySet.has(latestDrawer) ? "" : latestDrawer;

    terminalsRef.current = remainingTerminals;
    openIdsRef.current = remainingOpen;
    gateway.setTerminals(rows => rows.filter(t => !removedIdSet.has(t.pty_id)));
    setOpenIds(ids => ids.filter(other => !removedKeySet.has(other)));
    if (removedKeySet.has(latestDrawer)) {
      drawerRef.current = "";
      setDrawer("");
    }

    if (removedKeySet.has(latestId)) {
      if (preferredKeepKey && remainingTerminals.some(t => terminalKey(t) === preferredKeepKey)) {
        bumpChatNavEpoch();
        activate(preferredKeepKey);
        return;
      }
      const adjacentTerminal =
        removedIdx >= 0 && remainingTerminals.length > 0
          ? (remainingTerminals[Math.min(removedIdx, remainingTerminals.length - 1)] ?? remainingTerminals[0])
          : remainingTerminals[0];
      if (adjacentTerminal) {
        bumpChatNavEpoch();
        activate(terminalKey(adjacentTerminal));
        return;
      }
      const fallbackOpenKey = remainingOpen
        .filter(other => other !== nextDrawer)
        .findLast(other => latestThreads.some(t => t.thread_id === other));
      bumpChatNavEpoch();
      activate("");
      if (fallbackOpenKey) {
        const fallbackThread = latestThreads.find(t => t.thread_id === fallbackOpenKey);
        if (fallbackThread) openThreadFromUi(fallbackThread);
      }
    }
  }

  function closeTerminal(pty: PtySessionSummary) {
    if (!pty.running) {
      removeTerminalsAndFallback([pty]);
      return;
    }
    if (client.state !== "connected") {
      gateway.setError("连接已断开，无法关闭运行中的终端");
      return;
    }
    void run(async () => {
      await client.ptyKill({ target_node_id: pty.origin_node_id, pty_id: pty.pty_id });
      removeTerminalsAndFallback([pty]);
    });
  }

  function closeOtherTerminals(keepPtyId: string) {
    const others = terminals.filter(t => t.pty_id !== keepPtyId);
    if (!others.length) return;
    const exitedOthers = others.filter(t => !t.running);
    const runningOthers = others.filter(t => t.running);
    if (runningOthers.length === 0) {
      removeTerminalsAndFallback(exitedOthers, "pty/" + keepPtyId);
      return;
    }
    if (client.state !== "connected") {
      if (exitedOthers.length > 0) removeTerminalsAndFallback(exitedOthers, "pty/" + keepPtyId);
      gateway.setError("连接已断开，无法关闭其他运行中的终端");
      return;
    }
    void run(async () => {
      const results = await Promise.allSettled(
        runningOthers.map(other =>
          client.ptyKill({ target_node_id: other.origin_node_id, pty_id: other.pty_id }).then(() => other),
        ),
      );
      const succeeded: PtySessionSummary[] = [...exitedOthers];
      const errors: string[] = [];
      for (const res of results) {
        if (res.status === "fulfilled") succeeded.push(res.value);
        else errors.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
      }
      if (succeeded.length > 0) {
        removeTerminalsAndFallback(succeeded, "pty/" + keepPtyId);
      }
      if (errors.length > 0) {
        throw new Error("部分终端关闭失败 · " + errors.join("；"));
      }
    });
  }

  function closeOtherTabs(keepKey: string) {
    const others = openIds.filter(other => other !== keepKey);
    if (!others.length) return;
    setOpenIds(ids => ids.filter(other => other === keepKey));
    if (drawer && drawer !== keepKey) setDrawer("");
    if (id !== keepKey) select(keepKey);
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

  function showShell(key: string) {
    setOpenIds(ids => ids.includes(key) ? ids : [...ids, key]);
    setDrawer(key);
    setCollapsed(false);
    lastWorkspacePageRef.current = "studio";
    pageRef.current = "studio";
    setPage("studio");
  }

  async function spawn(target_node_id: string, session_kind: PtySessionKind, directory: WorkerDirectory,
    create_new_worktree = false, inDrawer = false, replace?: string) {
    const created = await client.ptySpawn({
      target_node_id, session_kind, title: null, issue_id: null, project_id: directory.project_id,
      mount_id: directory.mount_id, cwd: directory.cwd || null, create_new_worktree, initial_cols: 100, initial_rows: 30,
    });
    gateway.setTerminals(rows => [created, ...rows.filter(t => t.pty_id !== created.pty_id)]);
    if (replace) setOpenIds(ids => ids.filter(key => key !== replace));
    if (inDrawer) showShell(terminalKey(created));
    else activate(terminalKey(created));
  }

  function openShell(target = nodeId) {
    if (!target || busy) return;
    const directory = target === nodeId
      ? { cwd: workspace ?? "", project_id: project, mount_id: terminal?.mount_id ?? null }
      : { cwd: "", project_id: null, mount_id: null };
    void run(async () => {
      await spawn(target, shell, directory, false, true);
      setShellMenu(false);
    });
  }

  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      const inTerminal = Boolean((e.target as Element | null)?.closest?.(".xterm"));
      const key = e.key.toLowerCase();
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
        if (pageRef.current === "studio" || pageRef.current === "groups") {
          setSidebarCollapsed(value => !value);
        }
        return;
      }
      if (mod && !e.altKey && e.key === ",") {
        e.preventDefault();
        e.stopPropagation();
        navigatePage("settings");
        setTab("thread");
        return;
      }
      if (e.ctrlKey && (e.code === "Backquote" || e.key === "`")) {
        e.preventDefault();
        e.stopPropagation();
        setContextMenu(null);
        if (drawer) { navigatePage("studio"); setCollapsed(!collapsed); }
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
    const key = JSON.stringify([nodeId, workspace]);
    if (entered.current === key) return;
    entered.current = key;
    const existing = terminals.find(t => t.running && t.origin_node_id === nodeId && t.cwd === workspace
      && t.session_kind.kind === "plain_shell");
    if (!existing) openShell();
    else if (terminalKey(existing) !== id) showShell(terminalKey(existing));
  }, [busy, page, prefs?.auto_open_project_shell, workspace, nodeId]);

  function launch({ slot, mode, create_new_worktree, ...directory }: WorkerLaunch) {
    bumpChatNavEpoch();
    return run(async () => {
      const target_node_id = launcher!.node_id;
      if (mode === "chat") {
        const isBlankDraft = !id && pageRef.current === "studio";
        const capturedPermDraft = isBlankDraft ? permissionDraftByThreadRef.current[""] : undefined;
        const chosenPermissionMode = capturedPermDraft?.mode ?? "ask";
        const capturedPermVersion = capturedPermDraft?.editVersion ?? 0;
        const createdRaw = await client.threadCreate({
          target_node_id, adapter: slot.adapter, thread_kind: "direct", permission_mode: chosenPermissionMode,
          mount_id: null, project_id: directory.project_id, issue_id: null, bot_id: null,
          workspace_path: directory.cwd || undefined,
        });
        const created: ThreadSummary = {
          ...createdRaw,
          permission_mode: createdRaw.permission_mode ?? chosenPermissionMode,
        };
        if (isBlankDraft && capturedPermVersion > 0) {
          clearPermissionDraftIfVersionMatches("", capturedPermVersion);
        }
        gateway.setThreads(rows => [created, ...rows.filter(r => r.thread_id !== created.thread_id)]);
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
    if (threadId && !threadId.startsWith("pty/")) {
      const sub = activeSubRef.current;
      if (!sub || sub.threadId !== threadId || sub.status !== "ready") {
        return true;
      }
      if (isStaleRunningBlockedForThread(threadId)) {
        return true;
      }
      const targetThread = threadsRef.current.find(t => t.thread_id === threadId);
      if (targetThread && snapshotRef.current && targetThread.origin_node_id !== snapshotRef.current.node_id) {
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
    const sourceDraftKey = sourceThreadId;
    const targetClock = sourceThreadId ? gateway.getTurnClockSnapshot(sourceThreadId) : undefined;

    if (inFlightPromptsRef.current.has(sourceDraftKey) || targetClock?.pendingLocal) {
      if (thread && sourceThreadId && adapterKey(thread.adapter) === adapterKey(adapter)) {
        return enqueueFromDraft(sourceThreadId, rpcText, {
          agent_slot: adapterKey(adapter),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          permission_mode: permission_mode ?? thread.permission_mode ?? "read_only",
        }, rollbackText);
      }
      setError("当前对话正在发送中，请等待创建完成后再试，或新建对话。");
      return false;
    }

    const submitSeq = ++nextSubmitSeqRef.current;
    const capturedNavEpoch = chatNavEpochRef.current;
    const capturedPermVersion = permissionDraftByThreadRef.current[sourceDraftKey]?.editVersion ?? 0;
    const capturedWorkspaceNodeId = snapshot?.node_id ?? "";
    const capturedDraftWorkspace = capturedWorkspaceNodeId
      ? draftWorkspaceByNodeRef.current[capturedWorkspaceNodeId]
      : undefined;
    const capturedWorkspaceVersion = capturedDraftWorkspace?.version ?? 0;
    const lockedKeys = new Set<string>();
    let targetDraftKey = sourceDraftKey;
    let promptDispatched = false;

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
      let current = thread;
      let isNewThread = false;
      if (!current || adapterKey(current.adapter) !== adapterKey(adapter)) {
        isNewThread = true;
        const chosenPermissionMode = permission_mode ?? "ask";
        const trimmedWorkspace = workspace_path?.trim();
        const matchesCapturedDraft = Boolean(
          sourceDraftKey === "" &&
          capturedDraftWorkspace &&
          capturedDraftWorkspace.path.trim() === (trimmedWorkspace ?? ""),
        );
        const draftProjectId = matchesCapturedDraft ? (capturedDraftWorkspace?.projectId ?? null) : null;
        const draftMountId = matchesCapturedDraft ? (capturedDraftWorkspace?.mountId ?? null) : null;
        current = await client.threadCreate({
          target_node_id: snapshot!.node_id, adapter, thread_kind: "direct",
          permission_mode: chosenPermissionMode,
          mount_id: draftMountId, project_id: draftProjectId, issue_id: null, bot_id: null,
          ...(trimmedWorkspace ? { workspace_path: trimmedWorkspace } : {}),
        });
        const created: ThreadSummary = {
          ...current,
          permission_mode: current.permission_mode ?? chosenPermissionMode,
        };
        if (sourceDraftKey === "" && capturedWorkspaceNodeId) {
          clearDraftWorkspaceIfVersionMatches(capturedWorkspaceNodeId, capturedWorkspaceVersion);
        }
        if (sourceDraftKey === "" && capturedPermVersion > 0) {
          clearPermissionDraftIfVersionMatches(sourceDraftKey, capturedPermVersion);
        }
        current = created;
        targetDraftKey = created.thread_id;
        markPromptInFlight(created.thread_id);
        lockedKeys.add(created.thread_id);
        gateway.setThreads(rows => [created, ...rows.filter(r => r.thread_id !== created.thread_id)]);
        updateOptimisticMessages(items =>
          items.map(item =>
            item.id === optimisticId
              ? {
                  ...item,
                  bucketKey: created.thread_id,
                  baseSeqWatermark: 0,
                  pendingBlankEpoch: sourceDraftKey === "" ? capturedNavEpoch : undefined,
                }
              : item,
          ),
        );

        const canActivateCreated = () =>
          chatNavEpochRef.current === capturedNavEpoch && pageRef.current === "studio";

        if (canActivateCreated()) {
          const activated = await selectThread(created, true, canActivateCreated);
          updateOptimisticMessages(items =>
            items.map(item => (item.id === optimisticId ? { ...item, pendingBlankEpoch: undefined } : item)),
          );
          if (activated && sourceDraftKey !== targetDraftKey) {
            setDraftStore(current => {
              const typedDuringCreate = current.messages[sourceDraftKey] ?? "";
              if (typedDuringCreate.length === 0) return current;
              const nextExisting = current.messages[targetDraftKey] ?? "";
              const nextReturned = { ...current.returned };
              delete nextReturned[sourceDraftKey];
              return {
                messages: {
                  ...current.messages,
                  [sourceDraftKey]: "",
                  [targetDraftKey]: nextExisting.length > 0 ? `${typedDuringCreate}\n\n${nextExisting}` : typedDuringCreate,
                },
                returned: nextReturned,
              };
            });
            migratePermissionDraftIfNewer(sourceDraftKey, targetDraftKey, capturedPermVersion);
          }
        } else {
          updateOptimisticMessages(items =>
            items.map(item => (item.id === optimisticId ? { ...item, pendingBlankEpoch: undefined } : item)),
          );
        }
        if (sourceDraftKey !== created.thread_id) {
          clearPromptInFlight(sourceDraftKey);
          lockedKeys.delete(sourceDraftKey);
        }
      }
      const thread_id = current.thread_id;
      targetDraftKey = thread_id;
      const trimmedModel = model.trim();
      const needsModelChange = Boolean(modelChanged || effortChanged);
      const resolvedModel =
        trimmedModel ||
        (needsModelChange
          ? snapshot?.agent_configs.find(s => adapterKey(s.adapter) === adapterKey(adapter))?.default_model?.trim() ||
            (adapter.slot === "builtin_pi"
              ? snapshot?.builtin_pi_providers.flatMap(p => p.models.map(m => `${p.name}/${m}`))[0]?.trim()
              : "") ||
            gateway.capabilitiesByNode[snapshot?.node_id ?? ""]?.find(c => c.adapter_slot === adapterKey(adapter))?.default_model?.trim() ||
            gateway.capabilitiesByNode[snapshot?.node_id ?? ""]?.find(c => c.adapter_slot === adapterKey(adapter))?.models[0]?.trim() ||
            ""
          : "");
      if (resolvedModel) {
        await client.threadSetModel({ thread_id, adapter, model: resolvedModel, effort });
      } else if (needsModelChange) {
        throw new Error("当前引擎未配置默认模型，调整或清空模型/推理档位需同时填写模型名称");
      }
      promptDispatched = true;
      const effectivePermissionMode = permission_mode ?? current.permission_mode ?? "read_only";
      const permCommitSeq = (promptPermCommitSeqRef.current.get(thread_id) ?? 0) + 1;
      const promptResult = await gateway.sendPrompt({
        thread_id,
        text: rpcText,
        ...(!isNewThread ? { permission_mode: effectivePermissionMode } : {}),
      });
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

  async function resolvePermission(params: InboxResolvePermissionParams) {
    const matched = requests.find(r => r.request_id === params.request_id);
    if (matched) {
      recordThreadApprovalHandled(matched.thread_id, params.request_id);
    }
    const ok = await gateway.resolvePermission(params);
    if (ok) {
      if (matched) {
        recordThreadApprovalHandled(matched.thread_id, params.request_id);
      }
      setDrafts(previous => {
        if (!(params.request_id in previous)) return previous;
        const next = { ...previous };
        delete next[params.request_id];
        return next;
      });
    }
    return ok;
  }

  function cancel(params: ThreadTurnParams) {
    const clockSnapshot = gateway.getTurnClockSnapshot(params.thread_id);
    void run(async () => {
      await client.threadCancel(params);
      gateway.clearTurnStarted(params.thread_id, {
        turnId: params.turn_id,
        startedAtMs: clockSnapshot?.startedAtMs,
        promptToken: clockSnapshot?.promptToken,
      });
      await gateway.refreshInbox();
    });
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

  function showDiff() {
    navigatePage("diff");
    setInspector(false);
    setTab("thread");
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
      setReviews(current => {
        const draft = current[id];
        if (terminal && draft && draft !== review) {
          // AnnotateDiffView replaces an annotation on edit, so only unchanged objects were sent.
          const submitted = new Set(review.annotations);
          const annotations = draft.annotations.filter(note => !submitted.has(note));
          const active = draft.editing === undefined ? undefined : draft.annotations[draft.editing];
          const editing = active && !submitted.has(active) ? annotations.indexOf(active) : undefined;
          const summary = draft.summary === review.summary ? "" : draft.summary;
          return { ...current, [id]: { annotations, editing, summary } };
        }
        const next = { ...current };
        delete next[id];
        return next;
      });
      setSent(id);
    });
  }

  const goBindWorkspace = () => {
    startNewDraft();
    setTab("thread");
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
    <WorkspaceReview key={id + "/" + turn?.turn_id + "/" + file?.request} client={client}
      target_node_id={remoteId}
      thread_id={reviewThread?.thread_id ?? terminal!.pty_id} turn_id={turn?.turn_id ?? terminal!.pty_id}
      live={!!terminal?.running} initialPath={file?.path}
      submitLabel={terminal && "粘贴批注到 TUI"} busy={busy && !terminal} draft={review}
      readOnly={!!terminal && (busy || !terminal.running || terminal.session_kind.kind === "plain_shell")}
      onBindWorkspace={goBindWorkspace}
      onDraft={next => {
        setSent("");
        setReviews(current => ({ ...current, [id]: next }));
      }} onSubmitReviewBatch={submitReview} />
  );

  const feedback = terminalIssue && review.annotations.length > 0
    ? <div role="alert">{terminalIssue}，批注草稿已保留</div>
    : sent && sent === id && <div className="row review-sent" role="status">
    <span className="grow">{terminal ? "已粘贴到终端输入框" : "已打回原会话"}</span>
    <Button onClick={() => {
      pinned.current = true;
      setSent("");
      navigatePage("studio");
      setInspector(false);
      setTab("thread");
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

  const error = gateway.error && <div role="alert" className="row">
    <span className="grow">{gateway.error}</span>
    <Button aria-label="关闭错误" onClick={() => gateway.setError("")}><IconClose size={14} /></Button>
  </div>;
  const reviewingInInspector = inspector && tab === "diff" && page === "studio";

  function manage(id: string) {
    navigatePage("settings");
    setTab("thread");
    setSavedProvider("");
    void gateway.selectSettings(id);
  }

  const inboxUnreadCount = requests.length + gateway.inboxAlerts.length;

  function jumpToIssue(projectId: string, issueId: string) {
    setBoardProjectId(projectId);
    setBoardIssueId(issueId);
    navigatePage("board");
    setTab("thread");
  }

  function inspectIssueTrace(issueId: string) {
    setTraceSeed({ issue_id: issueId });
    setObsTab("trace");
    navigatePage("observability");
    setTab("thread");
    void gateway.loadTraceWaterfall({ issue_id: issueId, include_remote_nodes: true });
  }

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
  useEffect(() => {
    if (state !== "connected" || !snapshot?.node_id) return;
    const prevSig = gateway.getCapabilitiesConfigSig(snapshot.node_id);
    if (prevSig === snapshotCapSig) return;
    const isConfigChange = prevSig !== undefined;
    void gateway.loadNodeCapabilities(snapshot.node_id, isConfigChange, snapshotCapSig, snapshot.config_revision);
  }, [state, snapshot?.node_id, snapshot?.config_revision, snapshotCapSig]);

  useEffect(() => {
    if (page === "observability" && obsTab === "dashboard" && state === "connected") {
      void gateway.loadMeshDashboard();
    }
  }, [page, obsTab, state]);

  const isWorkspaceView = page === "studio" || page === "groups";
  const rail = <>
    <div className="rail-brand" title="Hitch">
      <HitchLogo size={22} />
    </div>
    {navigation.map(([key, label, Icon]) => <Button key={key} aria-label={label} title={label}
      aria-pressed={(key === "studio" ? isWorkspaceView : page === key) || (key === "diff" && inspector && tab === "diff")}
      onClick={() => {
        if (key === "diff") {
          showDiff();
        } else if (key === "studio") {
          navigateToWorkspace();
        } else {
          navigatePage(key);
          setTab("thread");
        }
      }}>
      <Icon size={18} />
      {key === "inbox" && inboxUnreadCount > 0 && <span className="count">{inboxUnreadCount}</span>}
    </Button>)}
    <Button aria-label={dark ? "切换浅色" : "切换深色"} title={dark ? "切换浅色主题" : "切换深色主题"} onClick={toggleTheme}>
      {dark ? <IconSun size={18} /> : <IconMoon size={18} />}
    </Button>
  </>;

  const pendingThreadIds = useMemo(() => new Set(requests.map(r => r.thread_id)), [requests]);
  const activeThreadRequests = useMemo(
    () => (thread ? requests.filter(r => r.thread_id === thread.thread_id) : []),
    [requests, thread],
  );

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
    ? (thread.permission_mode ?? "read_only")
    : undefined;
  const activeEffectivePermissionMode: PermissionMode | undefined = thread
    ? ((composerThreadRunning || activeThreadRequests.length > 0) && activeTurnFrozenPermissionMode
        ? activeTurnFrozenPermissionMode
        : persistedThreadPermissionMode)
    : undefined;

  const sidebarThreadItems: SidebarThreadItem[] = threads.map(t => {
    const lastEvent = gateway.events[t.thread_id]?.at(-1);
    const threadStatus: SidebarThreadItem["status"] = pendingThreadIds.has(t.thread_id)
      ? "awaiting_permission"
      : (turnActive(lastEvent) ?? t.status === "running")
        ? "running"
        : (lastEvent ? lastEvent.event_kind === "turn_failed" : t.status === "failed")
          ? "failed"
          : "idle";
    return { thread: t, title: title(t), status: threadStatus };
  });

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
      setTab("thread");
    },
    onToggleSidebar: () => {
      if (pageRef.current === "studio" || pageRef.current === "groups") {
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
      onSelect: () => {
        if (key === "diff") showDiff();
        else if (key === "studio") navigateToWorkspace();
        else { navigatePage(key); setTab("thread"); }
      },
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
      shortcut: "Ctrl `",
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

  function openMenuAt(event: MouseEvent, items: ContextMenuEntry[], ariaLabel: string) {
    if (shouldIgnoreContextMenuEvent(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    const hasCoords = event.clientX !== 0 || event.clientY !== 0;
    const rect = !hasCoords && event.currentTarget instanceof Element
      ? event.currentTarget.getBoundingClientRect()
      : null;
    setContextMenu({
      x: rect ? rect.left : event.clientX,
      y: rect ? rect.bottom + 4 : event.clientY,
      items,
      ariaLabel,
    });
  }

  function openBotMainChat(bot: BotRecord) {
    updateSidebarPrefs(cur => ({
      ...cur,
      unreadBotIds: (cur.unreadBotIds ?? []).filter(item => item !== bot.bot_id),
    }));
    const homeThread = bot.home_thread_id
      ? threads.find(t => t.thread_id === bot.home_thread_id)
      : undefined;
    const existingBotThread = homeThread ?? threads.find(t => t.bot_id === bot.bot_id);
    if (existingBotThread) {
      select(existingBotThread.thread_id);
      return;
    }
    setSelectedBotStudioId(bot.bot_id);
    navigatePage("bots");
    setTab("thread");
  }

  function openBotSettings(bot: BotRecord) {
    setSelectedBotStudioId(bot.bot_id);
    navigatePage("bots");
    setTab("thread");
  }

  function buildFlattenedBotFolders(): { folder: SidebarBotFolder; depth: number }[] {
    const folders = sidebarPrefs.botFolders ?? [];
    const byParent = new Map<string | null, SidebarBotFolder[]>();
    const validIds = new Set(folders.map(f => f.id));
    for (const f of folders) {
      const parent = f.parentFolderId && validIds.has(f.parentFolderId) ? f.parentFolderId : null;
      const list = byParent.get(parent) ?? [];
      list.push(f);
      byParent.set(parent, list);
    }
    const out: { folder: SidebarBotFolder; depth: number }[] = [];
    const visited = new Set<string>();
    const stack: { folder: SidebarBotFolder; depth: number }[] = [];
    const roots = byParent.get(null) ?? [];
    for (let i = roots.length - 1; i >= 0; i -= 1) {
      stack.push({ folder: roots[i]!, depth: 0 });
    }
    while (stack.length > 0) {
      const { folder, depth } = stack.pop()!;
      if (visited.has(folder.id)) continue;
      visited.add(folder.id);
      out.push({ folder, depth });
      const children = byParent.get(folder.id) ?? [];
      for (let i = children.length - 1; i >= 0; i -= 1) {
        if (!visited.has(children[i]!.id)) {
          stack.push({ folder: children[i]!, depth: depth + 1 });
        }
      }
    }
    return out;
  }

  function assignBotItemToFolder(itemKey: string, folderId: string | null) {
    updateSidebarPrefs(cur => {
      const nextMap = { ...(cur.botFolderMap ?? {}) };
      if (folderId) nextMap[itemKey] = folderId;
      else delete nextMap[itemKey];
      return { ...cur, botsExpanded: true, botFolderMap: nextMap };
    });
  }

  function moveBotFolderToParent(folderId: string, targetParentId: string | null) {
    updateSidebarPrefs(cur => {
      const folders = cur.botFolders ?? [];
      if (!canMoveBotFolderToParent(folders, folderId, targetParentId)) return cur;
      return {
        ...cur,
        botFolders: folders.map(f => (f.id === folderId ? { ...f, parentFolderId: targetParentId } : f)),
      };
    });
  }

  function buildMoveItemToFolderSubmenu(itemKey: string): ContextMenuEntry[] {
    const currentFolderId = sidebarPrefs.botFolderMap?.[itemKey] ?? null;
    const flatFolders = buildFlattenedBotFolders();
    const entries: ContextMenuEntry[] = flatFolders.map(({ folder, depth }) => ({
      type: "item",
      id: `move-item-${folder.id}`,
      label: depth > 0 ? `${"  ".repeat(depth)}↳ ${folder.name}` : folder.name,
      icon: <IconFolder size={14} />,
      checked: currentFolderId === folder.id,
      onSelect: () => assignBotItemToFolder(itemKey, folder.id),
    }));
    if (currentFolderId) {
      if (entries.length > 0) entries.push({ type: "separator", id: "sep-remove-folder" });
      entries.push({
        type: "item",
        id: "move-item-root",
        label: "移出文件夹",
        onSelect: () => assignBotItemToFolder(itemKey, null),
      });
    }
    if (entries.length > 0) entries.push({ type: "separator", id: "sep-new-folder" });
    entries.push({
      type: "item",
      id: "move-item-new-folder",
      label: "新建文件夹…",
      icon: <IconFolderPlus size={14} />,
      onSelect: () => setBotFolderDialog({ mode: "create", name: "", parentFolderId: null, moveItemKey: itemKey }),
    });
    return entries;
  }

  function buildMoveFolderSubmenu(folder: SidebarBotFolder): ContextMenuEntry[] {
    const folders = sidebarPrefs.botFolders ?? [];
    const currentParent = folder.parentFolderId ?? null;
    const flatFolders = buildFlattenedBotFolders().filter(({ folder: candidate }) =>
      canMoveBotFolderToParent(folders, folder.id, candidate.id),
    );
    const entries: ContextMenuEntry[] = flatFolders.map(({ folder: candidate, depth }) => ({
      type: "item",
      id: `move-folder-${candidate.id}`,
      label: depth > 0 ? `${"  ".repeat(depth)}↳ ${candidate.name}` : candidate.name,
      icon: <IconFolder size={14} />,
      checked: currentParent === candidate.id,
      onSelect: () => moveBotFolderToParent(folder.id, candidate.id),
    }));
    if (currentParent) {
      if (entries.length > 0) entries.push({ type: "separator", id: "sep-folder-root" });
      entries.push({
        type: "item",
        id: "move-folder-root",
        label: "移回顶层",
        onSelect: () => moveBotFolderToParent(folder.id, null),
      });
    }
    if (entries.length === 0) {
      entries.push({
        type: "item",
        id: "move-folder-none",
        label: "暂无可移入的目标文件夹",
        disabled: true,
      });
    }
    return entries;
  }

  function handleBotContextMenu(bot: BotRecord, event: MouseEvent) {
    const pinned = Boolean(sidebarPrefs.pinnedBotIds?.includes(bot.bot_id));
    const unread = Boolean(sidebarPrefs.unreadBotIds?.includes(bot.bot_id));
    const muted = Boolean(sidebarPrefs.mutedBotIds?.includes(bot.bot_id));
    const botTakeover = gateway.takeovers.find(t => t.active && t.bot_id === bot.bot_id);
    const botMount = botTakeover
      ? gateway.mounts.find(m => !m.deleted && m.project_id === botTakeover.project_id)
      : undefined;
    const workspacePath = botMount?.local_path || (bot.host_node_id === snapshot?.node_id ? snapshot?.worktree_root : "");

    openMenuAt(event, [
      {
        type: "item",
        id: "bot-chat",
        label: "进入主聊天",
        icon: <IconChat size={15} />,
        onSelect: () => openBotMainChat(bot),
      },
      {
        type: "item",
        id: "bot-pin",
        label: pinned ? "取消置顶" : "置顶",
        icon: <IconPin size={15} />,
        onSelect: () => updateSidebarPrefs(cur => ({ ...cur, pinnedBotIds: toggleStringId(cur.pinnedBotIds, bot.bot_id) })),
      },
      {
        type: "item",
        id: "bot-move-folder",
        label: "移至文件夹",
        icon: <IconFolder size={15} />,
        submenu: buildMoveItemToFolderSubmenu(`bot:${bot.bot_id}`),
      },
      {
        type: "item",
        id: "bot-settings",
        label: "Bot 设置与记忆",
        icon: <IconSettings size={15} />,
        onSelect: () => openBotSettings(bot),
      },
      { type: "separator" },
      {
        type: "item",
        id: "bot-copy-path",
        label: "复制工作区路径",
        icon: <IconCopy size={15} />,
        disabled: !workspacePath,
        onSelect: () => copyTextToClipboard(workspacePath, gateway.setError),
      },
      {
        type: "item",
        id: "bot-unread",
        label: unread ? "标记为已读" : "标记为未读",
        icon: <IconBell size={15} />,
        onSelect: () => updateSidebarPrefs(cur => ({ ...cur, unreadBotIds: toggleStringId(cur.unreadBotIds, bot.bot_id) })),
      },
      {
        type: "item",
        id: "bot-mute",
        label: muted ? "取消静音通知" : "静音通知",
        icon: <IconBellOff size={15} />,
        onSelect: () => updateSidebarPrefs(cur => ({ ...cur, mutedBotIds: toggleStringId(cur.mutedBotIds, bot.bot_id) })),
      },
    ], `Bot ${bot.name} 菜单`);
  }

  function handleGroupContextMenu(group: BotGroupRecord, event: MouseEvent) {
    const pinned = Boolean(sidebarPrefs.pinnedGroupIds?.includes(group.group_id));
    openMenuAt(event, [
      {
        type: "item",
        id: "group-open",
        label: "进入群聊",
        icon: <IconMessages size={15} />,
        onSelect: () => openGroup(group.group_id),
      },
      {
        type: "item",
        id: "group-pin",
        label: pinned ? "取消置顶" : "置顶",
        icon: <IconPin size={15} />,
        onSelect: () => updateSidebarPrefs(cur => ({
          ...cur,
          pinnedGroupIds: toggleStringId(cur.pinnedGroupIds, group.group_id),
        })),
      },
      {
        type: "item",
        id: "group-move-folder",
        label: "移至文件夹",
        icon: <IconFolder size={15} />,
        submenu: buildMoveItemToFolderSubmenu(`group:${group.group_id}`),
      },
    ], `群聊 ${group.name} 菜单`);
  }

  function handleBotFolderContextMenu(folder: SidebarBotFolder, event: MouseEvent) {
    openMenuAt(event, [
      {
        type: "item",
        id: "folder-new-bot",
        label: "新建 Bot",
        icon: <IconBots size={15} />,
        onSelect: () => { navigatePage("bots"); setTab("thread"); },
      },
      {
        type: "item",
        id: "folder-new-group",
        label: "新建群聊到此文件夹",
        icon: <IconMessages size={15} />,
        onSelect: () => {
          setPendingGroupFolderId(folder.id);
          openGroup("");
        },
      },
      {
        type: "item",
        id: "folder-new-subfolder",
        label: "新建子文件夹",
        icon: <IconFolderPlus size={15} />,
        onSelect: () => setBotFolderDialog({ mode: "create", name: "", parentFolderId: folder.id }),
      },
      { type: "separator" },
      {
        type: "item",
        id: "folder-rename",
        label: "重命名文件夹",
        icon: <IconPencil size={15} />,
        onSelect: () => setBotFolderDialog({ mode: "rename", folderId: folder.id, name: folder.name }),
      },
      {
        type: "item",
        id: "folder-move",
        label: "移至文件夹",
        icon: <IconFolder size={15} />,
        submenu: buildMoveFolderSubmenu(folder),
      },
      { type: "separator" },
      {
        type: "item",
        id: "folder-delete",
        label: "删除文件夹",
        icon: <IconTrash size={15} />,
        danger: true,
        onSelect: () => updateSidebarPrefs(cur => deleteBotFolderReparenting(cur, folder.id)),
      },
    ], `文件夹 ${folder.name} 菜单`);
  }

  function handleThreadContextMenu(item: SidebarThreadItem, event: MouseEvent) {
    const t = item.thread;
    const pinned = Boolean(sidebarPrefs.pinnedThreadIds?.includes(t.thread_id));
    const unread = Boolean(sidebarPrefs.unreadThreadIds?.includes(t.thread_id));
    const threadEvents = gateway.events[t.thread_id] ?? [];
    const lastTurnId = threadEvents.at(-1)?.turn_id;
    const canStop = item.status === "running" && Boolean(lastTurnId);

    openMenuAt(event, [
      {
        type: "item",
        id: "thread-open",
        label: "打开对话",
        icon: <IconChat size={15} />,
        onSelect: () => {
          updateSidebarPrefs(cur => ({
            ...cur,
            unreadThreadIds: (cur.unreadThreadIds ?? []).filter(x => x !== t.thread_id),
          }));
          select(t.thread_id);
        },
      },
      {
        type: "item",
        id: "thread-diff",
        label: "查看变更",
        icon: <IconDiff size={15} />,
        disabled: busy,
        onSelect: () => {
          bumpChatNavEpoch();
          void run(async () => {
            if (t.thread_id !== id) {
              const ok = await selectThread(t);
              if (!ok) return;
            }
            showDiff();
          });
        },
      },
      {
        type: "item",
        id: "thread-pin",
        label: pinned ? "取消置顶" : "置顶",
        icon: <IconPin size={15} />,
        onSelect: () => updateSidebarPrefs(cur => ({ ...cur, pinnedThreadIds: toggleStringId(cur.pinnedThreadIds, t.thread_id) })),
      },
      {
        type: "item",
        id: "thread-unread",
        label: unread ? "标记为已读" : "标记为未读",
        icon: <IconBell size={15} />,
        onSelect: () => updateSidebarPrefs(cur => ({ ...cur, unreadThreadIds: toggleStringId(cur.unreadThreadIds, t.thread_id) })),
      },
      { type: "separator" },
      {
        type: "item",
        id: "thread-handoff",
        label: "交给 Bot / 移交",
        icon: <IconHandoff size={15} />,
        disabled: busy || !snapshot,
        onSelect: () => openHandoffForThread(t),
      },
      {
        type: "item",
        id: "thread-stop",
        label: "停止运行",
        icon: <IconStop size={15} />,
        danger: true,
        disabled: !canStop,
        onSelect: () => {
          if (lastTurnId) cancel({ thread_id: t.thread_id, turn_id: lastTurnId });
        },
      },
      { type: "separator" },
      {
        type: "item",
        id: "thread-copy",
        label: "复制",
        icon: <IconCopy size={15} />,
        submenu: [
          {
            type: "item",
            id: "thread-copy-title",
            label: "复制标题",
            onSelect: () => copyTextToClipboard(item.title, gateway.setError),
          },
          {
            type: "item",
            id: "thread-copy-path",
            label: "复制工作区路径",
            disabled: !t.workspace_path,
            onSelect: () => copyTextToClipboard(t.workspace_path ?? "", gateway.setError),
          },
          {
            type: "item",
            id: "thread-copy-id",
            label: "复制会话 ID",
            onSelect: () => copyTextToClipboard(t.thread_id, gateway.setError),
          },
        ],
      },
    ], `会话 ${item.title} 菜单`);
  }

  function handleProjectContextMenu(group: SidebarProjectGroup, event: MouseEvent) {
    const collapsedGroup = Boolean(sidebarPrefs.collapsedProjectIds?.includes(group.id));
    const targetNode = group.primaryNodeId ?? nodeId ?? local?.node_id;
    openMenuAt(event, [
      {
        type: "item",
        id: "project-new-chat",
        label: "在此项目新建对话",
        icon: <IconMessagePlus size={15} />,
        disabled: busy,
        onSelect: () => startNewDraftInProject(group),
      },
      {
        type: "item",
        id: "project-open-term",
        label: "在此项目打开终端",
        icon: <IconTerminal size={15} />,
        disabled: busy || !targetNode,
        onSelect: () => {
          if (!targetNode) return;
          const projectMount = group.project
            ? gateway.mounts.find(m => !m.deleted && m.project_id === group.project!.project_id && m.node_id === targetNode)
            : undefined;
          void run(() =>
            spawn(
              targetNode,
              shell,
              {
                cwd: group.primaryPath ?? "",
                project_id: group.project?.project_id ?? null,
                mount_id: projectMount?.mount_id ?? null,
              },
              false,
              false,
            ),
          );
        },
      },
      {
        type: "item",
        id: "project-copy-path",
        label: "复制项目路径",
        icon: <IconCopy size={15} />,
        disabled: !group.primaryPath,
        onSelect: () => copyTextToClipboard(group.primaryPath ?? "", gateway.setError),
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
    ], `项目 ${group.name} 菜单`);
  }

  function handleTerminalContextMenu(pty: PtySessionSummary, event: MouseEvent, scope: "sidebar" | "tab" = "sidebar") {
    const pinned = Boolean(sidebarPrefs.pinnedTerminalIds?.includes(pty.pty_id));
    const currentTitle = sidebarPrefs.terminalCustomTitles?.[pty.pty_id]?.trim() || pty.title;
    const currentColor = sidebarPrefs.terminalColors?.[pty.pty_id] ?? "";
    const hasOthers = scope === "tab" ? openIds.length > 1 : terminals.length > 1;

    openMenuAt(event, [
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
        onSelect: () => (scope === "tab" ? closeOtherTabs(terminalKey(pty)) : closeOtherTerminals(pty.pty_id)),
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

  function handleTabContextMenu(tabKey: string, event: MouseEvent) {
    const pty = terminals.find(t => terminalKey(t) === tabKey);
    if (pty) {
      handleTerminalContextMenu(pty, event, "tab");
      return;
    }
    const item = sidebarThreadItems.find(entry => entry.thread.thread_id === tabKey);
    if (item) {
      handleThreadContextMenu(item, event);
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

    if (!targetNodeId || targetNodeId === currentNodeId) {
      if (targetNodeId) {
        setDraftWorkspaceForNode(targetNodeId, targetPath, {
          projectId: targetProjectId,
          mountId: matchedMount?.mount_id ?? null,
        });
      }
      startNewDraft();
      return;
    }

    setError("");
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
        }
        if (!committed && gateway.getCommittedNodeId() !== targetNodeId) {
          throw new Error("目标节点状态加载失败，无法在该远端项目新建对话");
        }
        gateway.setDesiredNode(targetNodeId);
        setDraftWorkspaceForNode(targetNodeId, targetPath, {
          projectId: targetProjectId,
          mountId: matchedMount?.mount_id ?? null,
        });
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

  function openGroup(groupId: string) {
    navigatePage("groups");
    gateway.selectGroup(groupId);
  }

  const sidebar = (
    <OrcaSidebar
      bots={gateway.bots}
      groups={gateway.groups}
      selectedGroupId={page === "groups" ? gateway.activeGroupId : undefined}
      onOpenGroup={openGroup}
      onCreateGroup={folderId => {
        setPendingGroupFolderId(folderId ?? null);
        openGroup("");
      }}
      onCreateBotFolder={parentFolderId =>
        setBotFolderDialog({ mode: "create", name: "", parentFolderId: parentFolderId ?? null })
      }
      onToggleBotFolderCollapsed={folderId =>
        updateSidebarPrefs(cur => ({
          ...cur,
          botFolders: (cur.botFolders ?? []).map(f =>
            f.id === folderId ? { ...f, collapsed: !f.collapsed } : f,
          ),
        }))
      }
      onBotFolderContextMenu={handleBotFolderContextMenu}
      onGroupContextMenu={handleGroupContextMenu}
      projects={gateway.projects}
      mounts={gateway.mounts}
      threads={sidebarThreadItems}
      terminals={terminals}
      onlineDevices={online}
      localNodeId={local?.node_id}
      selectedId={page === "groups" ? "" : id}
      busy={busy}
      shortcutLabel={cmdKShortcut}
      preferences={sidebarPrefs}
      searchQuery={sidebarSearchQuery}
      onSearchQueryChange={setSidebarSearchQuery}
      onBotsExpandedChange={expanded => updateSidebarPrefs(cur => ({ ...cur, botsExpanded: expanded }))}
      onToggleProjectCollapsed={projectId =>
        updateSidebarPrefs(cur => ({
          ...cur,
          collapsedProjectIds: toggleStringId(cur.collapsedProjectIds, projectId),
        }))
      }
      onRestoreHiddenProjects={() => updateSidebarPrefs(cur => ({ ...cur, hiddenProjectIds: [] }))}
      onOpenCommandPalette={() => setCmdkOpen(true)}
      onNewChat={startNewDraftInProject}
      onNewProject={() => { navigatePage("board"); setTab("thread"); }}
      onOpenBot={openBotMainChat}
      onCreateBot={() => { navigatePage("bots"); setTab("thread"); }}
      onSelectThread={t => {
        if (sidebarPrefs.unreadThreadIds?.includes(t.thread_id)) {
          updateSidebarPrefs(cur => ({
            ...cur,
            unreadThreadIds: (cur.unreadThreadIds ?? []).filter(x => x !== t.thread_id),
          }));
        }
        select(t.thread_id);
      }}
      onSelectTerminal={t => select(terminalKey(t))}
      onCloseTerminal={closeTerminal}
      onOpenDeviceTerminal={targetNodeId =>
        run(() => spawn(targetNodeId, shell, { cwd: "", project_id: null, mount_id: null }, false, true))
      }
      onBotContextMenu={handleBotContextMenu}
      onProjectContextMenu={handleProjectContextMenu}
      onThreadContextMenu={handleThreadContextMenu}
      onTerminalContextMenu={(pty, event) => handleTerminalContextMenu(pty, event, "sidebar")}
    />
  );

  const details = <Tabs.Root value={tab} onValueChange={setTab}>
    <Tabs.List className="row" aria-label="检查器">
      <Tabs.Trigger value="thread">对话信息</Tabs.Trigger>
      <Tabs.Trigger value="diff">Diff{review.annotations.length ? " · " + review.annotations.length : ""}</Tabs.Trigger>
    </Tabs.List>
    <Tabs.Content value="thread">
      {nodeId && <><h2>目标设备</h2><p>{deviceName(nodeId)}{activeDevice?.os && " · " + activeDevice.os}</p></>}
      {terminal && <><h2>终端</h2><p>{terminal.title}</p><h2>工作区</h2><p>{terminal.cwd}</p></>}
      {thread && <>
        <h2>线程</h2><p>{thread.thread_id}</p>
        <h2>引擎</h2><p>{adapterDisplayName(thread.adapter, { compact: true })}</p>
        <h2>工作区</h2><p>{thread.workspace_path ?? "未挂载"}</p>
      </>}
    </Tabs.Content>
    <Tabs.Content value="diff" className="review-inspector">
      {(thread || terminal) && <Button onClick={showDiff}><IconDiff size={14} />展开审阅</Button>}
      {reviewingInInspector && <>{diff}{error}{feedback}</>}
    </Tabs.Content>
  </Tabs.Root>;

  const sessions = openIds.map(key => {
    const chat = threads.find(t => t.thread_id === key);
    const pty = terminals.find(t => terminalKey(t) === key);
    if (pty) {
      const kindLabel = pty.session_kind.kind === "plain_shell" ? "Shell" : "Terminal Worker";
      const customTitle = sidebarPrefs.terminalCustomTitles?.[pty.pty_id]?.trim() || pty.title;
      const label = pty.origin_node_id === local?.node_id ? kindLabel + " · " + customTitle
        : deviceName(pty.origin_node_id) + " · " + customTitle;
      return {
        id: key,
        label,
        status: pty.running ? "运行中" : "已退出",
        kind: "terminal" as const,
        color: sidebarPrefs.terminalColors?.[pty.pty_id] ?? null,
        pinned: Boolean(sidebarPrefs.pinnedTerminalIds?.includes(pty.pty_id)),
        pty,
      };
    }
    const lastEvent = gateway.events[key]?.at(-1);
    const running = turnActive(lastEvent) ?? chat?.status === "running";
    const failed = lastEvent ? lastEvent.event_kind === "turn_failed" : chat?.status === "failed";
    return {
      id: key,
      label: "Chat Worker · " + (chat ? title(chat) : key),
      status: running ? "运行中" : failed ? "失败" : "空闲",
      kind: "chat" as const,
      pinned: Boolean(chat && sidebarPrefs.pinnedThreadIds?.includes(chat.thread_id)),
      chat,
    };
  })
    .filter(item => item.chat || item.pty)
    .toSorted((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
  const bottom = sessions.find(s => s.id === drawer)?.pty;

  function terminalPane(t: PtySessionSummary) {
    const key = terminalKey(t);
    return prefs && <Suspense fallback={<p role="status">正在载入终端…</p>}>
      <TerminalSession key={key} session={t} client={client} prefs={prefs} dark={dark} onError={gateway.setError}
        onClose={() => close(key)}
        onCanvasContextMenu={ctx => handleTerminalCanvasContextMenu(t, ctx)}
        onRestart={() => run(() => spawn(t.origin_node_id, t.session_kind, t, false, key === drawer, key))}
        onOpenFilePath={path => {
          if (id !== key) activate(key);
          const normalized = path.replaceAll("\\", "/");
          const root = t.cwd.replaceAll("\\", "/") + "/";
          const relativePath = normalized.startsWith(root) ? normalized.slice(root.length) : normalized.replace(/^\.\//, "");
          setFile(previous => ({ path: relativePath, request: (previous?.request ?? 0) + 1 }));
          setReviews(current => ({ ...current, [key]: { ...(current[key] ?? { annotations: [], summary: "" }), editing: undefined } }));
          setInspector(true);
          setTab("diff");
        }} />
    </Suspense>;
  }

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
  const submitSyncBlocked = nodeSyncPending || threadSyncPending || coldSwitchPending || staleRunningQueueBlocked;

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
      setTab("thread");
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
            onOpenDiff={filePath => {
              if (filePath) setFile(previous => ({ path: filePath, request: (previous?.request ?? 0) + 1 }));
              showDiff();
            }}
            onHandoff={() => openHandoffForThread(thread)}
            onInspectTrace={thread.trace_id ? () => {
              setTraceSeed({ trace_id: thread.trace_id });
              setObsTab("trace");
              navigatePage("observability");
              setTab("thread");
              void gateway.loadTraceWaterfall({ trace_id: thread.trace_id, include_remote_nodes: true });
            } : undefined}
          />
          {gateway.inboxAlerts.map(item => "proposal_id" in item && item.thread_id === thread.thread_id &&
            <ProposalCard key={item.proposal_id} item={item} busy={busy} onResolve={gateway.resolveProposal} />)}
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
      </div> : <WelcomeEmptyState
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
            description: "启动本机或远端交互式 Shell 终端抽屉",
            icon: "terminal",
            onClick: () => {
              if (!nodeId || !prefs) return;
              if (online.length > 1 || !activeDevice?.online) setShellMenu(true);
              else openShell();
            },
          },
          {
            id: "open-board",
            title: "打开项目看板",
            description: "管理多节点挂载工程、卡片流转与验证门禁",
            icon: "board",
            onClick: () => { navigatePage("board"); setTab("thread"); },
          },
        ]}
      />}
      {draftSwitchPending && <div className="row" role="status">正在切换目标设备…</div>}
      {snapshot && <Composer key={[snapshot.node_id, draftKey, thread && adapterKey(thread.adapter)].join("/")}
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
        permissionMode={permissionDraftByThread[draftKey]?.mode ?? (thread ? (thread.permission_mode ?? "read_only") : "ask")}
        persistedPermissionMode={activeEffectivePermissionMode}
        onPermissionModeChange={mode => setPermissionDraft(draftKey, mode)}
        workspacePath={!thread ? (draftWorkspaceByNode[snapshot.node_id]?.path ?? "") : undefined}
        workspaceDirectories={!thread ? composerDirectories : undefined}
        onWorkspacePathChange={!thread ? (cwd => setDraftWorkspaceForNode(snapshot.node_id, cwd)) : undefined}
        onOpenSettings={openModelsSettings}
        text={message} onTextChange={setMessage}
        busy={busy || draftSwitchPending}
        threadRunning={composerThreadRunning}
        disabled={busy || draftSwitchPending}
        submitDisabled={submitSyncBlocked}
        visible={page === "studio"}
        approvalBar={thread && activeThreadRequests.length > 0 ? (
          <ThreadApprovalBar
            requests={activeThreadRequests}
            adapter={thread.adapter}
            permissionMode={activeEffectivePermissionMode}
            drafts={drafts}
            onDraft={(key, value) => setDrafts(prev => ({ ...prev, [key]: value }))}
            onResolve={resolvePermission}
            busy={busy}
            pendingRequestIds={gateway.pendingApprovalIds}
            switchGuard={activeThreadApprovalGuard}
            onClearSwitchGuard={requestId => clearThreadApprovalGuard(thread.thread_id, requestId)}
            onActiveRequestChange={requestId => updateThreadApprovalActiveRequest(thread.thread_id, requestId)}
          />
        ) : undefined}
        queueItems={thread ? (gateway.queueByThread[thread.thread_id] ?? []) : undefined}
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
        onOpenTerminal={nodeId && prefs ? () => (online.length > 1 || !activeDevice?.online ? setShellMenu(true) : openShell()) : undefined}
        onNodeChange={node => run(async () => {
          const sourceDraftKey = draftKey;
          gateway.setDesiredNode(node);
          await gateway.loadNode(node);
          bumpChatNavEpoch();
          activate("");
          if (sourceDraftKey !== "") {
            setDraftStore(current => {
              const sourceText = current.messages[sourceDraftKey] ?? "";
              if (sourceText.length === 0) return current;
              const existingBlank = current.messages[""] ?? "";
              const mergedBlank = existingBlank.length > 0
                ? (existingBlank === sourceText ? existingBlank : `${existingBlank}\n\n${sourceText}`)
                : sourceText;
              const nextReturned = { ...current.returned };
              delete nextReturned[sourceDraftKey];
              return {
                messages: {
                  ...current.messages,
                  [sourceDraftKey]: "",
                  "": mergedBlank,
                },
                returned: nextReturned,
              };
            });
          }
        })} onSend={send} onCancel={active && last ? () => cancel({ thread_id: id, turn_id: last.turn_id }) : undefined} />}
  </>;

  const pageTitle = page === "groups"
    ? gateway.groups.find(group => group.group_id === gateway.activeGroupId)?.name ?? "新建群聊"
    : page === "studio" && terminal ? terminal.title
    : page === "studio" && thread ? title(thread) : navigation.find(([key]) => key === page)?.[1];

  return <Workbench rail={rail} sidebar={sidebar} inspector={details} inspectorOpen={inspector}
    onInspectorChange={setInspector}
    sidebarVisible={isWorkspaceView}
    sidebarCollapsed={sidebarCollapsed}
    onSidebarCollapsedChange={setSidebarCollapsed}
    desktopController={desktop.controller}
    title={pageTitle}
    onOpenCommandPalette={() => setCmdkOpen(true)}
    commandPaletteVisible={desktop.isDesktop && (!isWorkspaceView || sidebarCollapsed || desktop.platform === "macos")}
    topbar={<>
      {!desktop.isDesktop && (!isWorkspaceView || sidebarCollapsed) && <Button className="topbar-command-pill" aria-label="搜索或命令" title={`打开命令面板 (${cmdKShortcut})`}
        onClick={() => setCmdkOpen(true)}>
        <IconSearch size={13.5} /><span>搜索或命令</span><kbd>{cmdKShortcut}</kbd>
      </Button>}
      {page === "studio" && thread && <Button aria-label="换引擎接力" title="换引擎接力" disabled={busy || !snapshot}
        onClick={() => openHandoffForThread(thread)}><IconHandoff size={15} /><span>接力</span></Button>}
      <Button aria-label="新建 Worker" title="新建 Worker" disabled={busy || !prefs || !snapshot}
        onClick={() => setLauncher(snapshot)}><IconPlus size={15} /><span>新建 Worker</span></Button>
      <Button aria-label="打开终端" disabled={busy || !nodeId || !prefs}
        onClick={() => online.length > 1 || !activeDevice?.online ? setShellMenu(true) : openShell()} title="Ctrl + `"><IconTerminal size={15} /><span>打开终端</span></Button>
      <span className={"connection " + state}>{status[state]}</span>
    </>}>
    <CommandPalette open={cmdkOpen} onOpenChange={setCmdkOpen} items={commandItems} />
    <ContextMenu
      open={Boolean(contextMenu)}
      x={contextMenu?.x ?? 0}
      y={contextMenu?.y ?? 0}
      items={contextMenu?.items ?? []}
      ariaLabel={contextMenu?.ariaLabel}
      onClose={closeContextMenu}
    />
    <Dialog
      title={botFolderDialog?.mode === "rename" ? "重命名文件夹" : "新建文件夹"}
      open={Boolean(botFolderDialog)}
      onOpenChange={open => { if (!open) setBotFolderDialog(null); }}
    >
      {botFolderDialog && (
        <form
          className="stack"
          onSubmit={e => {
            e.preventDefault();
            const trimmed = botFolderDialog.name.trim();
            if (!trimmed) return;
            if (botFolderDialog.mode === "create") {
              const newFolderId = `bf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
              updateSidebarPrefs(cur => {
                const nextFolders: SidebarBotFolder[] = [
                  ...(cur.botFolders ?? []),
                  {
                    id: newFolderId,
                    name: trimmed,
                    collapsed: false,
                    parentFolderId: botFolderDialog.parentFolderId,
                  },
                ];
                const nextMap = { ...(cur.botFolderMap ?? {}) };
                if (botFolderDialog.moveItemKey) {
                  nextMap[botFolderDialog.moveItemKey] = newFolderId;
                }
                return {
                  ...cur,
                  botsExpanded: true,
                  botFolders: nextFolders,
                  botFolderMap: nextMap,
                };
              });
              if (botFolderDialog.openCreateGroupAfter) {
                setPendingGroupFolderId(newFolderId);
                openGroup("");
              }
            } else {
              updateSidebarPrefs(cur => ({
                ...cur,
                botFolders: (cur.botFolders ?? []).map(f =>
                  f.id === botFolderDialog.folderId ? { ...f, name: trimmed } : f,
                ),
              }));
            }
            setBotFolderDialog(null);
          }}
        >
          <label>
            文件夹名称
            <Input
              autoFocus
              aria-label="文件夹名称"
              placeholder="输入文件夹名称…"
              value={botFolderDialog.name}
              onChange={e => setBotFolderDialog(cur => (cur ? { ...cur, name: e.target.value } : null))}
            />
          </label>
          <div className="row justify-end">
            <Button onClick={() => setBotFolderDialog(null)}>取消</Button>
            <Button type="submit" className="primary" disabled={!botFolderDialog.name.trim()}>
              {botFolderDialog.mode === "rename" ? "保存名称" : "创建文件夹"}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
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
    {handoffTarget && (handoffTarget.nodeSnapshot ?? snapshot) && <HandoffDialog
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
    <Dialog title="打开终端" open={shellMenu} onOpenChange={setShellMenu}>
      {online.map(node => <Button key={node.id} disabled={busy} onClick={() => openShell(node.id)}>
        <IconTerminal size={14} /> <span className="truncate">{node.name}</span>
      </Button>)}
      {shellMenu && error}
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
    {!launcher && !shellMenu && !handoffTarget && !reviewingInInspector && (
      <>
        {degradedNotice}
        {error}
      </>
    )}
    {page === "groups" && <GroupChatPanel
      key={gateway.activeGroupId} embedded busy={busy}
      groups={gateway.groups} activeGroupId={gateway.activeGroupId}
      availableBots={gateway.bots} messages={gateway.groupMessages}
      nodeLabels={Object.fromEntries(nodes.map(node => [node.id, node.name]))}
      onCancelCreate={() => { setPendingGroupFolderId(null); navigatePage("studio"); }}
      onCreateGroup={async payload => {
        const epoch = chatNavEpochRef.current;
        const targetFolderId = pendingGroupFolderId;
        const groupId = await gateway.createGroup(payload);
        if (targetFolderId) {
          assignBotItemToFolder(`group:${groupId}`, targetFolderId);
          setPendingGroupFolderId(null);
        }
        if (pageRef.current === "groups" && epoch === chatNavEpochRef.current) gateway.selectGroup(groupId);
      }}
      onAddMember={gateway.addGroupMember} onRemoveMember={gateway.removeGroupMember}
      onSendMessage={gateway.postGroupMessage}
    />}
    {page === "board" && <BoardWorkbench
      projects={gateway.projects} mounts={gateway.mounts} issues={gateway.issues}
      nodes={nodes} profiles={gateway.profiles}
      commentsByIssue={gateway.commentsByIssue} artifactsByIssue={gateway.artifactsByIssue}
      selectedProjectId={boardProjectId} selectedIssueId={boardIssueId}
      onSelectProject={setBoardProjectId} onSelectIssue={setBoardIssueId}
      busy={busy}
      onProjectUpsert={gateway.upsertProject} onProjectDelete={gateway.deleteProject}
      onMountUpsert={gateway.upsertMount} onMountDelete={gateway.deleteMount}
      onIssueCreate={gateway.createIssue} onIssueUpdate={gateway.updateIssue}
      onIssueMove={gateway.moveIssue} onIssueDelete={gateway.deleteIssue}
      onLoadComments={gateway.loadIssueComments} onCommentAdd={gateway.addIssueComment}
      onVerifyRun={gateway.runIssueVerify} onLoadArtifacts={gateway.loadIssueArtifacts}
      onInspectTrace={inspectIssueTrace}
      authorId={local?.display_name ?? "human"}
    />}
    {page === "observability" && <div className="page observability">
      <Tabs.Root className="observability-tabs" value={obsTab}
        onValueChange={value => setObsTab(value as "dashboard" | "trace")}>
        <Tabs.List className="row" aria-label="观测工作台">
          <Tabs.Trigger value="dashboard">资源/配额仪表盘</Tabs.Trigger>
          <Tabs.Trigger value="trace">分布式 Trace 瀑布流</Tabs.Trigger>
        </Tabs.List>
        <Tabs.Content value="dashboard">
          <ResourceDashboardPanel
            dashboard={gateway.meshDashboard}
            loading={gateway.meshDashboardLoading}
            busy={busy}
            error={gateway.meshDashboardError}
            onLoad={gateway.loadMeshDashboard}
            onClearCooldown={(targetNodeId, adapter) => {
              void run(async () => {
                await gateway.readQuota(targetNodeId, adapter);
                await gateway.loadMeshDashboard(gateway.meshDashboard?.utc_date);
              });
            }}
            onManageNode={manage}
          />
        </Tabs.Content>
        <Tabs.Content value="trace">
          <TraceWaterfallPanel
            waterfall={gateway.traceWaterfall}
            nodes={nodes}
            issues={gateway.issues}
            initialTraceId={traceSeed.trace_id}
            initialIssueId={traceSeed.issue_id}
            loading={gateway.traceWaterfallLoading}
            busy={busy}
            error={gateway.traceWaterfallError}
            onQuery={gateway.loadTraceWaterfall}
            onJumpToIssue={issueId => {
              const targetIssue = gateway.issues.find(i => i.issue_id === issueId);
              if (targetIssue) jumpToIssue(targetIssue.project_id, targetIssue.issue_id);
            }}
          />
        </Tabs.Content>
      </Tabs.Root>
    </div>}
    {page === "bots" && <BotStudioPanel
      bots={gateway.bots} nodes={nodes} profiles={gateway.profiles}
      projects={gateway.projects} takeovers={gateway.takeovers}
      initialBotId={selectedBotStudioId || undefined}
      busy={busy}
      bindingRevisions={gateway.bindingRevisions} onBindingList={gateway.listBotBindings} onBindingDelete={gateway.deleteBotBinding}
      onBotUpsert={gateway.upsertBot} onBotDelete={gateway.deleteBot}
      onBotWake={gateway.wakeBot} onBotSleep={gateway.sleepBot}
      onMindGet={gateway.getBotMind} onMindPut={gateway.putBotMind}
      onMindHistory={gateway.getBotMindHistory} onMindRollback={gateway.rollbackBotMind}
      onTakeoverBind={gateway.bindTakeover} onTakeoverUnbind={gateway.unbindTakeover}
    />}
    {page === "diff" && <>{feedback}{diff}</>}
    {page === "inbox" && <Inbox requests={requests} threads={threads} busy={busy}
      pendingRequestIds={gateway.pendingApprovalIds}
      onResolveProposal={gateway.resolveProposal}
      alerts={gateway.inboxAlerts} projects={gateway.projects} nodes={nodes} onJumpToIssue={jumpToIssue}
      drafts={drafts} onDraft={(key, value) => setDrafts(prev => ({ ...prev, [key]: value }))}
      onCancel={cancel} onResolve={resolvePermission} />}
    {page === "hosts" && (hosts ? <RemoteHosts client={client} hosts={hosts} busy={busy} run={run}
      bootstrap={gateway.bootstrap} connect={gateway.connect}
      refresh={gateway.refreshHosts} onManage={manage}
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
              onSave={gateway.saveProfile} onDelete={gateway.deleteProfile} />
          )}
          {settingsSection !== "profiles" && (settings && providers && prefs && settings.node_id === settingsId && providers.node_id === settingsId ? <Settings key={settings.node_id}
            snapshot={settings} localNodeId={local.node_id} section={settingsSection}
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
              void runNodeAgentsProbe(settings.node_id, settings.config_revision, { manual: true });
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
              setSavedProvider(settings.display_name + " 的 Provider 配置已保存");
            }, true)} /> : <Button disabled={busy} onClick={() => manage(settingsId)}>刷新设备设置</Button>)}
          {savedProvider && <p role="status">{savedProvider}</p>}
        </div>
      </div>
    </div>}
    <div className="studio" hidden={page !== "studio"}>
      {!!sessions.length && <SessionTabs tabs={sessions} selected={id} layout={layout}
        onSelect={select} onClose={close} onLayout={setLayout} onTabContextMenu={handleTabContextMenu} />}
      <div className={"session-grid " + layout}>
        {!id && <div className="studio session-pane">{chatPane}</div>}
        {sessions.map(item => {
          const selected = item.id === id;
          const hidden = layout === "single" && !selected;
          if (item.id === drawer || (item.chat && hidden)) return null;
          return <section key={item.id} aria-label={item.label} className="studio session-pane" hidden={hidden}
            onFocusCapture={() => { if (item.pty && !selected) select(item.id); }}>
            {layout !== "single" && <Button className="pane-title" aria-pressed={selected}
              onClick={() => select(item.id)}>{item.label}</Button>}
            {item.pty ? terminalPane(item.pty) : selected ? chatPane :
              <BackgroundChat client={client} id={item.id} events={gateway.events[item.id] ?? []}
                turnStartedAtMs={gateway.turnStartedAtMsByThread[item.id]}
                turnWaitState={gateway.turnClockByThread[item.id]}
                onError={gateway.setError} onSelect={() => select(item.id)} />}
          </section>;
        })}
      </div>
      {bottom && <section className="terminal-drawer" aria-label="终端抽屉" data-collapsed={collapsed}>
        <Button aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
          <IconTerminal size={14} /> {bottom.title} · {collapsed ? "展开终端" : "收起终端"}
        </Button>
        <div hidden={collapsed}>{terminalPane(bottom)}</div>
      </section>}
    </div>
  </Workbench>;
}
