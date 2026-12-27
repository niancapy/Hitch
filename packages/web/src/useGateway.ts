import { useEffect, useMemo, useRef, useState } from "react";
import { isTauriDesktop, notifyInbox } from "@hitch/desktop";
import {
  adapterSlotDisplayName,
  isBotDirectMessage,
  isMeaningfulTurnOutputEvent,
  isTerminalTurnEvent,
  type CreateGroupPayload, type GroupChatSendPayload,
  type Device,
  type InboxAlertItem,
  type SshBootstrapByTarget,
  type TurnWaitState,
} from "@hitch/ui-core";
import { appendThreadEventsBatch, isBatchableDeltaEvent } from "./threadEventBatch";
import {
  HitchRpcClient, type AgentCapabilitiesRefreshResult, type BuiltinPiProvidersSnapshot, type CachedAgentCapability, type HostsListResult, type ClientOptions, type ConnectionState,
  type InboxResolvePermissionParams, type NodeAgentProbeStatus, type NodeSettingsSnapshot, type PermissionRequest, type ThreadEvent, type ThreadPromptParams, type ThreadSummary,
  type PtySessionSummary, type UiSurfacePreferences, type AdapterKind, type WorkerProfile, type NodeQuotaSummary,
  type ProjectSummary, type ProjectMount, type BoardIssue, type BoardComment, type RunArtifact,
  type BotGroupRecord, type BotGroupMessage,
  type BotRecord, type ProjectTakeover, type InboxItem, type BoardUpdateEvent, type InboxResolveProposalParams,
  type ProjectUpsertParams, type MountUpsertParams, type BoardIssueCreateParams, type BoardIssueUpdateParams,
  type BoardIssueMoveParams, type BoardIssueMoveResult, type BoardCommentAddParams, type VerifyGateReceipt,
  type BotUpsertParams, type BotMindDocuments, type BotMindUpdateParams, type BotMindHistoryResult,
  type BotMindRollbackParams, type BotMindRollbackResult, type TakeoverBindParams,
  type NodeSelfUpgradeParams, type NodeSelfUpgradeResult, type TraceWaterfall, type TraceWaterfallParams,
  type MeshResourceDashboard, type QueuedMessage, type QueueUpdatedNotification,
  type ThreadQueueEnqueueParams, type ThreadQueueEditParams, type ThreadQueueRemoveParams,
  type TurnContinuationRecord, type TurnContinuationUpdatedNotification,
  type SshHostTarget, type SshTransportSetParams, type RelayConfigureParams, type RelayPairParams, type RelayRevokeParams,
} from "@hitch/protocol";

const HOSTS_REFRESH_FAILED_NOTICE = "操作已生效，列表刷新失败（请重试刷新）";
const HOSTS_REFRESH_STALE_NOTICE = "主机列表刷新失败，当前列表可能已过期（请手动刷新）";

function isHostsRefreshNotice(message: string) {
  return message === HOSTS_REFRESH_FAILED_NOTICE || message === HOSTS_REFRESH_STALE_NOTICE;
}

function socketUrl() {
  const url = new URL("/ws", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const token = new URLSearchParams(location.search).get("token");
  if (token) url.searchParams.set("token", token);
  return url.href;
}

function notifyDesktop({ request_id, thread_id, tool_name }: PermissionRequest) {
  const desktop = isTauriDesktop();
  if (desktop || "__TAURI_INTERNALS__" in window) {
    window.dispatchEvent(new CustomEvent("hitch:background-permission", {
      detail: { request_id, thread_id, tool_name },
    }));
  }
  if (desktop) {
    void notifyInbox("Hitch · 待审批", `${tool_name} 请求权限，请在 Inbox 中处理。`)
      .catch(error => console.error("Hitch 桌面通知失败", error));
  }
}

function alertKey(item: InboxAlertItem) {
  if ("proposal_id" in item) return item.proposal_id;
  return `${item.kind}:${item.issue_id}`;
}

function mergeComments(existing: BoardComment[], incoming: BoardComment[]) {
  const byId = new Map(existing.map(c => [c.comment_id, c]));
  for (const comment of incoming) byId.set(comment.comment_id, comment);
  return Array.from(byId.values()).sort((a, b) => a.created_at_ms - b.created_at_ms);
}

function normalizeBotGroupRecord(raw: unknown): BotGroupRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const group = raw as BotGroupRecord;
  if (typeof group.group_id !== "string" || !group.group_id) return null;
  const rawMembers = Array.isArray(group.members) ? group.members : [];
  const safeMembers = rawMembers.filter(
    (m): m is BotGroupRecord["members"][number] =>
      Boolean(m) &&
      typeof m === "object" &&
      !Array.isArray(m) &&
      typeof m.member_id === "string" &&
      typeof m.member_kind === "string",
  );
  return {
    ...group,
    name: typeof group.name === "string" ? group.name : "",
    description: typeof group.description === "string" ? group.description : "",
    members: safeMembers,
  };
}

function normalizeQueueItems(items: QueuedMessage[]) {
  return items
    .filter(item => item.status === "queued")
    .toSorted((a, b) => a.position - b.position || a.created_at_ms - b.created_at_ms);
}

export type TurnClockSource = "local" | "provisional" | "server";

export type TurnClockEntry = TurnWaitState & {
  source: TurnClockSource;
  promptToken?: number;
};

function extractPayloadStartedAtMs(payload: ThreadEvent["payload"]): number | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const candidate = payload.started_at_ms;
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0 ? candidate : null;
}

function resolveFallbackTurnStartMs(candidateMs?: number | null, explicitStartedAtMs?: number | null): number {
  const now = Date.now();
  if (typeof explicitStartedAtMs === "number" && Number.isFinite(explicitStartedAtMs) && explicitStartedAtMs > 0) {
    return Math.min(explicitStartedAtMs, now);
  }
  if (typeof candidateMs === "number" && Number.isFinite(candidateMs) && candidateMs > 0) {
    const age = now - candidateMs;
    if (age >= -5_000 && age < 86_400_000) {
      return Math.min(candidateMs, now);
    }
  }
  return now;
}

function inspectHistoryForRunningThread(
  history: readonly ThreadEvent[] | undefined,
):
  | { kind: "streaming" }
  | { kind: "live_waiting"; startedAtMs: number; turnId: string; startSeq: number }
  | { kind: "unknown" } {
  if (!history || history.length === 0) return { kind: "unknown" };
  const last = history.at(-1)!;
  if (isTerminalTurnEvent(last)) {
    return { kind: "unknown" };
  }
  const latestTurnId = last.turn_id;
  let earliestStartMs: number | null = null;
  let earliestSeq = last.seq;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const item = history[i]!;
    if (item.turn_id !== latestTurnId) break;
    if (isMeaningfulTurnOutputEvent(item) || isTerminalTurnEvent(item)) {
      return { kind: "streaming" };
    }
    if (item.event_kind === "turn_started" || (item.event_kind === "user_message" && !isBotDirectMessage(item))) {
      const startMs = resolveFallbackTurnStartMs(
        item.created_at_ms,
        extractPayloadStartedAtMs(item.payload),
      );
      earliestStartMs = earliestStartMs === null ? startMs : Math.min(earliestStartMs, startMs);
      earliestSeq = Math.min(earliestSeq, item.seq);
    }
  }
  if (earliestStartMs !== null) {
    return { kind: "live_waiting", startedAtMs: earliestStartMs, turnId: latestTurnId, startSeq: earliestSeq };
  }
  return { kind: "unknown" };
}

type IssueOverlay =
  | { deleted: true }
  | { deleted: false; issue: BoardIssue };

type ProjectOverlay =
  | { deleted: true }
  | { deleted: false; project: ProjectSummary };

type MountOverlay =
  | { deleted: true }
  | { deleted: false; mount: ProjectMount };

type ProfileOverlay =
  | { deleted: true }
  | { deleted: false; profile: WorkerProfile };

type BotOverlay =
  | { deleted: true }
  | { deleted: false; bot: BotRecord };

type TakeoverOverlay =
  | { kind: "upsert"; takeover: ProjectTakeover }
  | { kind: "unbound" };

export function useGateway(
  socketFactory?: ClientOptions["socketFactory"],
  onBackgroundPermission = notifyDesktop,
  isNotificationMuted?: (request: PermissionRequest) => boolean,
) {
  const [state, setState] = useState<ConnectionState>("disconnected");
  const stateRef = useRef<ConnectionState>("disconnected");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const busyCountRef = useRef(0);
  const [threads, setThreadsState] = useState<ThreadSummary[]>([]);
  const threadsRef = useRef<ThreadSummary[]>([]);
  function setThreads(updater: ThreadSummary[] | ((current: ThreadSummary[]) => ThreadSummary[])) {
    const next = typeof updater === "function" ? updater(threadsRef.current) : updater;
    threadsRef.current = next;
    setThreadsState(next);
  }
  const [profiles, setProfiles] = useState<WorkerProfile[]>([]);
  const [quotaByNode, setQuotaByNode] = useState(new Map<string, NodeQuotaSummary>());
  const quotaVersion = useRef(new Map<string, number>());
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const projectsRef = useRef<ProjectSummary[]>([]);
  projectsRef.current = projects;
  const [mounts, setMounts] = useState<ProjectMount[]>([]);
  const [issues, setIssues] = useState<BoardIssue[]>([]);
  const [commentsByIssue, setCommentsByIssue] = useState<Record<string, BoardComment[]>>({});
  const [artifactsByIssue, setArtifactsByIssue] = useState<Record<string, RunArtifact[]>>({});
  const [bots, setBots] = useState<BotRecord[]>([]);
  const [groups, setGroups] = useState<BotGroupRecord[]>([]);
  const groupOverlay = useRef<Map<string, BotGroupRecord> | null>(null);
  const [activeGroupId, setActiveGroupId] = useState("");
  const [groupMessages, setGroupMessages] = useState<BotGroupMessage[]>([]);
  const selectedGroup = useRef("");
  const [takeovers, setTakeovers] = useState<ProjectTakeover[]>([]);
  const [inboxAlerts, setInboxAlerts] = useState<InboxAlertItem[]>([]);
  const refreshProposalLists = useRef<(() => void) | null>(null);
  const [bindingRevisions, setBindingRevisions] = useState<Record<string, number>>({});
  const proposalOverlay = useRef<Set<string> | null>(null);
  const [upgradeResults, setUpgradeResults] = useState<Record<string, NodeSelfUpgradeResult>>({});
  const [upgradeErrors, setUpgradeErrors] = useState<Record<string, string>>({});
  const [upgradingNodeId, setUpgradingNodeId] = useState("");
  const [meshDashboard, setMeshDashboard] = useState<MeshResourceDashboard>();
  const [meshDashboardError, setMeshDashboardError] = useState("");
  const [meshDashboardLoading, setMeshDashboardLoading] = useState(false);
  const dashboardVersion = useRef(0);
  const [traceWaterfall, setTraceWaterfall] = useState<TraceWaterfall>();
  const [traceWaterfallError, setTraceWaterfallError] = useState("");
  const [traceWaterfallLoading, setTraceWaterfallLoading] = useState(false);
  const traceVersion = useRef(0);
  const [prefs, setPrefs] = useState<UiSurfacePreferences>();
  const [terminals, setTerminals] = useState<PtySessionSummary[]>([]);
  const [events, setEvents] = useState<Record<string, ThreadEvent[]>>({});
  const eventsRef = useRef<Record<string, ThreadEvent[]>>({});
  const deltaBufferByThreadRef = useRef(new Map<string, ThreadEvent[]>());
  const firstDeltaSeenRef = useRef(new Map<string, Set<string>>());
  const flushRafRef = useRef<number | null>(null);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nodeLoadVersion = useRef(0);
  const pendingNodeLoads = useRef(new Map<number, { signal?: AbortSignal }>());
  const lastCommittedNodeVersion = useRef(0);
  const [turnClockByThread, setTurnClockByThread] = useState<Record<string, TurnClockEntry>>({});
  const turnClockRef = useRef<Record<string, TurnClockEntry>>({});
  const nextPromptTokenRef = useRef(0);
  const [pendingApprovalIds, setPendingApprovalIds] = useState<ReadonlySet<string>>(() => new Set());
  const pendingApprovalIdsRef = useRef<Set<string>>(new Set());
  const [queueByThread, setQueueByThread] = useState<Record<string, QueuedMessage[]>>({});
  const queueVersion = useRef(new Map<string, number>());
  const loadedQueueThreads = useRef(new Set<string>());
  const activeQueueThread = useRef("");
  const activeQueueEpoch = useRef(0);
  const deferredQueueErrorRef = useRef<{
    threadId: string;
    navEpoch: number;
    version: number;
    error: Error;
  } | null>(null);
  const [reconnectEpoch, setReconnectEpoch] = useState(0);
  const reconnectEpochRef = useRef(0);
  const threadListEpochRef = useRef(0);
  const threadListSettledEpochRef = useRef(0);
  const threadListWaitersRef = useRef<
    Array<{ epoch: number; resolve: (rows: ThreadSummary[] | undefined) => void }>
  >([]);
  const [continuationsByThread, setContinuationsByThread] = useState<Record<string, TurnContinuationRecord>>({});
  const [requests, setRequests] = useState<PermissionRequest[]>([]);
  const [snapshot, setSnapshot] = useState<NodeSettingsSnapshot>();
  const [settings, setSettings] = useState<NodeSettingsSnapshot>();
  const [providers, setProviders] = useState<BuiltinPiProvidersSnapshot>();
  const [capabilitiesByNode, setCapabilitiesByNode] = useState<Record<string, CachedAgentCapability[]>>({});
  const capabilitiesByNodeRef = useRef<Record<string, CachedAgentCapability[]>>({});
  const [degradedCapabilitiesByNode, setDegradedCapabilitiesByNode] = useState<Record<string, string[]>>({});
  const degradedCapabilitiesByNodeRef = useRef<Record<string, string[]>>({});
  const capabilitiesVersion = useRef(new Map<string, number>());
  const capabilitiesAppliedVersion = useRef(new Map<string, number>());
  const inFlightForceCapabilitiesVersion = useRef(new Map<string, number>());
  const capabilitiesAttemptedRef = useRef(new Set<string>());
  const capabilitiesConfigSigRef = useRef(new Map<string, string>());
  const capabilitiesForceRevisionRef = useRef(new Map<string, number>());
  const knownNodeRevisionRef = useRef(new Map<string, number>());
  const capabilitiesAppliedRevisionRef = useRef(new Map<string, number>());
  const pendingLocalCapabilitiesRef = useRef<{
    epoch: number;
    results: AgentCapabilitiesRefreshResult[];
  } | null>(null);
  const localNodeIdRef = useRef<string | null>(null);
  const localNodeEpochRef = useRef(0);
  const [settingsId, setSettingsId] = useState("");
  const settingsIdRef = useRef("");
  settingsIdRef.current = settingsId;
  const [metadata, setMetadata] = useState(() => new Map<string, Pick<Device, "os" | "version">>());
  const selection = useRef(0);
  const [hosts, setHosts] = useState<HostsListResult>();
  const [bootstrap, setBootstrap] = useState<SshBootstrapByTarget>({});
  const [local, setLocal] = useState<{ node_id: string; display_name: string }>();
  const inboxVersion = useRef(0);
  const pendingIds = useRef(new Set<string>());
  const notify = useRef(onBackgroundPermission);
  useEffect(() => { notify.current = onBackgroundPermission; }, [onBackgroundPermission]);
  const mutedCheckRef = useRef(isNotificationMuted);
  useEffect(() => { mutedCheckRef.current = isNotificationMuted; }, [isNotificationMuted]);
  const target = useRef("");
  const desiredNodeRef = useRef("");
  const committedNodeIdRef = useRef("");
  const hostVersion = useRef(0);
  const inFlightIssueOverlay = useRef<Map<string, IssueOverlay> | null>(null);
  const inFlightIssueReceipts = useRef<Map<string, VerifyGateReceipt> | null>(null);
  const inFlightProjectOverlay = useRef<Map<string, ProjectOverlay> | null>(null);
  const inFlightMountOverlay = useRef<Map<string, MountOverlay> | null>(null);
  const inFlightProfileOverlay = useRef<Map<string, ProfileOverlay> | null>(null);
  const inFlightBotOverlay = useRef<Map<string, BotOverlay> | null>(null);
  const inFlightBotMind = useRef<Map<string, { soul_sha256: string; memory_sha256: string }> | null>(null);
  const inFlightTakeoverOverlay = useRef<Map<string, TakeoverOverlay> | null>(null);
  const inFlightDeletedProjects = useRef<Set<string> | null>(null);
  const inFlightDeletedBots = useRef<Set<string> | null>(null);
  const inFlightContinuationOverlay = useRef<Map<string, TurnContinuationRecord> | null>(null);

  function notifyNew(request: PermissionRequest) {
    if (pendingIds.current.has(request.request_id)) return;
    pendingIds.current.add(request.request_id);
    if (mutedCheckRef.current?.(request)) return;
    if (document.hidden || !document.hasFocus()) notify.current(request);
  }

  function updateTurnClock(updater: (current: Record<string, TurnClockEntry>) => Record<string, TurnClockEntry>) {
    setTurnClockByThread(current => {
      const next = updater(current);
      turnClockRef.current = next;
      return next;
    });
  }

  function beginBusy() {
    busyCountRef.current += 1;
    setBusy(true);
  }

  function endBusy() {
    busyCountRef.current = Math.max(0, busyCountRef.current - 1);
    if (busyCountRef.current === 0) setBusy(false);
  }

  function report(error: Error) {
    setError(/revision conflict/i.test(error.message) ? "配置版本冲突，请刷新设备设置后重试。" : error.message);
  }

  function updateQuota(quota: NodeQuotaSummary) {
    const id = quota.node_id;
    if (quota.budget.node_id !== id || quota.cooldowns.some(c => c.node_id !== id)) {
      throw new Error("配额明细与目标设备不匹配");
    }
    quotaVersion.current.set(id, (quotaVersion.current.get(id) ?? 0) + 1);
    setQuotaByNode(current => new Map(current).set(id, quota));
  }

  function reconcileIssueAlerts(issue: BoardIssue) {
    setInboxAlerts(current => current.filter(item => {
      if (!("issue_id" in item) || item.issue_id !== issue.issue_id) return true;
      if (issue.deleted) return false;
      if (item.kind === "loop_halted" && issue.column_state !== "blocked") return false;
      if (item.kind === "review_ready" && issue.column_state !== "in_review") return false;
      return true;
    }));
  }

  function reconcileAlertsWithIssues(activeIssues: BoardIssue[]) {
    const byId = new Map(activeIssues.map(i => [i.issue_id, i]));
    setInboxAlerts(current => current.filter(item => {
      if (!("issue_id" in item)) return true;
      const issue = byId.get(item.issue_id);
      if (!issue || issue.deleted) return false;
      if (item.kind === "loop_halted" && issue.column_state !== "blocked") return false;
      if (item.kind === "review_ready" && issue.column_state !== "in_review") return false;
      return true;
    }));
  }

  function upsertIssueState(issue: BoardIssue) {
    const overlay = inFlightIssueOverlay.current;
    if (overlay) {
      if (issue.deleted) {
        overlay.set(issue.issue_id, { deleted: true });
        inFlightIssueReceipts.current?.delete(issue.issue_id);
      } else {
        const prev = overlay.get(issue.issue_id);
        if (!prev || (!prev.deleted && issue.last_hlc_key >= prev.issue.last_hlc_key)) {
          overlay.set(issue.issue_id, { deleted: false, issue });
        }
      }
    }
    setIssues(rows => {
      if (issue.deleted) return rows.filter(i => i.issue_id !== issue.issue_id);
      const exists = rows.some(i => i.issue_id === issue.issue_id);
      return exists ? rows.map(i => i.issue_id === issue.issue_id ? issue : i) : [...rows, issue];
    });
    reconcileIssueAlerts(issue);
  }

  function applyBoardUpdate(event: BoardUpdateEvent) {
    upsertIssueState(event.issue);
    if (event.latest_comment) {
      const comment = event.latest_comment;
      setCommentsByIssue(current => ({
        ...current,
        [comment.issue_id]: mergeComments(current[comment.issue_id] ?? [], [comment]),
      }));
    }
  }

  function upsertBotState(bot: BotRecord) {
    if (bot.deleted) {
      inFlightDeletedBots.current?.add(bot.bot_id);
      inFlightBotMind.current?.delete(bot.bot_id);
    }
    const overlay = inFlightBotOverlay.current;
    if (overlay) {
      if (bot.deleted) {
        overlay.set(bot.bot_id, { deleted: true });
      } else {
        const prev = overlay.get(bot.bot_id);
        if (!prev || (!prev.deleted && bot.last_hlc_key >= prev.bot.last_hlc_key)) {
          overlay.set(bot.bot_id, { deleted: false, bot });
        }
      }
    }
    setBots(rows => {
      if (bot.deleted) return rows.filter(b => b.bot_id !== bot.bot_id);
      const exists = rows.some(b => b.bot_id === bot.bot_id);
      return exists ? rows.map(b => b.bot_id === bot.bot_id ? bot : b) : [...rows, bot];
    });
    if (bot.deleted) {
      setTakeovers(rows => rows.filter(t => t.bot_id !== bot.bot_id));
    }
  }

  function upsertTakeoverState(takeover: ProjectTakeover) {
    if (inFlightDeletedBots.current?.has(takeover.bot_id)) return;
    const overlay = inFlightTakeoverOverlay.current;
    if (overlay) {
      const prev = overlay.get(takeover.takeover_id);
      if (!prev || (prev.kind === "upsert" && takeover.last_hlc_key >= prev.takeover.last_hlc_key)) {
        overlay.set(takeover.takeover_id, { kind: "upsert", takeover });
      }
    }
    setTakeovers(rows => {
      const exists = rows.some(t => t.takeover_id === takeover.takeover_id);
      return exists ? rows.map(t => t.takeover_id === takeover.takeover_id ? takeover : t) : [...rows, takeover];
    });
  }

  function applyQueueUpdate(notification: QueueUpdatedNotification) {
    const id = notification.thread_id;
    loadedQueueThreads.current.add(id);
    queueVersion.current.set(id, (queueVersion.current.get(id) ?? 0) + 1);
    clearDeferredQueueError({ threadId: id });
    setQueueByThread(current => ({ ...current, [id]: normalizeQueueItems(notification.items) }));
  }

  function upsertContinuationState(record: TurnContinuationRecord) {
    const overlay = inFlightContinuationOverlay.current;
    if (overlay) {
      const prev = overlay.get(record.thread_id);
      if (!prev || record.updated_at_ms >= prev.updated_at_ms) {
        overlay.set(record.thread_id, record);
      }
    }
    setContinuationsByThread(current => {
      const prev = current[record.thread_id];
      if (prev && record.updated_at_ms < prev.updated_at_ms) return current;
      return { ...current, [record.thread_id]: record };
    });
  }

  function applyTurnContinuationUpdate(notification: TurnContinuationUpdatedNotification) {
    upsertContinuationState(notification.record);
  }

  function applyTurnClockEvent(
    current: Record<string, TurnClockEntry>,
    event: ThreadEvent,
  ): Record<string, TurnClockEntry> {
    const id = event.thread_id;
    if (isMeaningfulTurnOutputEvent(event) || isTerminalTurnEvent(event)) {
      const existing = current[id];
      if (!existing) return current;
      if (
        existing.pendingLocal &&
        typeof existing.turnSeqWatermark === "number" &&
        event.seq <= existing.turnSeqWatermark
      ) {
        return current;
      }
      if (existing.activeTurnStartSeq !== undefined && event.seq < existing.activeTurnStartSeq) {
        return current;
      }
      const next = { ...current };
      delete next[id];
      return next;
    }
    if (event.event_kind === "turn_started" || (event.event_kind === "user_message" && !isBotDirectMessage(event))) {
      const fallbackStart = resolveFallbackTurnStartMs(
        event.created_at_ms,
        extractPayloadStartedAtMs(event.payload),
      );
      const existing = current[id];
      if (existing?.source === "local") {
        if (existing.pendingLocal) {
          if (typeof existing.turnSeqWatermark === "number" && event.seq <= existing.turnSeqWatermark) {
            return current;
          }
          return {
            ...current,
            [id]: {
              startedAtMs: existing.startedAtMs,
              source: "local",
              provisional: false,
              pendingLocal: false,
              turnSeqWatermark: existing.turnSeqWatermark,
              activeTurnId: event.turn_id,
              activeTurnStartSeq: event.seq,
              promptToken: existing.promptToken,
            },
          };
        }
        if (existing.activeTurnId === event.turn_id) {
          const startSeq =
            existing.activeTurnStartSeq !== undefined
              ? Math.min(existing.activeTurnStartSeq, event.seq)
              : event.seq;
          if (startSeq === existing.activeTurnStartSeq) {
            return current;
          }
          return {
            ...current,
            [id]: {
              ...existing,
              activeTurnStartSeq: startSeq,
            },
          };
        }
      }
      if (existing?.source === "provisional" || existing?.provisional) {
        return {
          ...current,
          [id]: {
            startedAtMs: fallbackStart,
            source: "server",
            provisional: false,
            pendingLocal: false,
            activeTurnId: event.turn_id,
            activeTurnStartSeq: event.seq,
          },
        };
      }
      if (existing && existing.activeTurnId === event.turn_id) {
        const earliest = Math.min(existing.startedAtMs, fallbackStart);
        const startSeq =
          existing.activeTurnStartSeq !== undefined
            ? Math.min(existing.activeTurnStartSeq, event.seq)
            : event.seq;
        if (earliest === existing.startedAtMs && startSeq === existing.activeTurnStartSeq) {
          return current;
        }
        return {
          ...current,
          [id]: {
            ...existing,
            startedAtMs: earliest,
            activeTurnStartSeq: startSeq,
          },
        };
      }
      return {
        ...current,
        [id]: {
          startedAtMs: fallbackStart,
          source: "server",
          provisional: false,
          pendingLocal: false,
          activeTurnId: event.turn_id,
          activeTurnStartSeq: event.seq,
        },
      };
    }
    return current;
  }

  function cancelScheduledDeltaFlush() {
    if (flushRafRef.current !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(flushRafRef.current);
      flushRafRef.current = null;
    }
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }

  function commitThreadEventsBatch(batches: Map<string, ThreadEvent[]>) {
    if (batches.size === 0) return;
    const current = eventsRef.current;
    let next: Record<string, ThreadEvent[]> | null = null;
    for (const [tid, incoming] of batches) {
      if (incoming.length === 0) continue;
      const prevList = current[tid];
      const merged = appendThreadEventsBatch(prevList, incoming);
      if (merged !== prevList) {
        if (!next) next = { ...current };
        next[tid] = merged;
      }
    }
    if (next) {
      eventsRef.current = next;
      setEvents(next);
    }
    updateTurnClock(currentClock => {
      let nextClock = currentClock;
      for (const incoming of batches.values()) {
        for (const ev of incoming) {
          nextClock = applyTurnClockEvent(nextClock, ev);
        }
      }
      return nextClock;
    });
  }

  function flushPendingThreadEvents(threadId?: string) {
    const buffer = deltaBufferByThreadRef.current;
    if (threadId !== undefined) {
      const pending = buffer.get(threadId);
      if (!pending || pending.length === 0) return;
      buffer.delete(threadId);
      if (buffer.size === 0) cancelScheduledDeltaFlush();
      commitThreadEventsBatch(new Map([[threadId, pending]]));
      return;
    }
    cancelScheduledDeltaFlush();
    if (buffer.size === 0) return;
    const snapshot = new Map(buffer);
    buffer.clear();
    commitThreadEventsBatch(snapshot);
  }

  function scheduleDeltaFlush() {
    if (flushRafRef.current !== null || flushTimerRef.current !== null) return;
    const runFlush = () => {
      flushRafRef.current = null;
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      flushPendingThreadEvents();
    };
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function" &&
      (typeof document === "undefined" || !document.hidden)
    ) {
      flushRafRef.current = window.requestAnimationFrame(runFlush);
    }
    flushTimerRef.current = setTimeout(runFlush, 32);
  }

  function handleIncomingThreadEvent(event: ThreadEvent) {
    const tid = event.thread_id;
    const buffer = deltaBufferByThreadRef.current;

    if (isBatchableDeltaEvent(event)) {
      let seen = firstDeltaSeenRef.current.get(tid);
      if (!seen) {
        seen = new Set<string>();
        firstDeltaSeenRef.current.set(tid, seen);
      }
      const turnPrefix = `${event.turn_id}:`;
      for (const key of Array.from(seen)) {
        if (!key.startsWith(turnPrefix)) seen.delete(key);
      }
      const firstKey = `${turnPrefix}${event.event_kind}`;
      if (!seen.has(firstKey)) {
        // First assistant/thought delta in a turn flushes immediately (0ms).
        seen.add(firstKey);
        const queued = buffer.get(tid);
        buffer.delete(tid);
        if (buffer.size === 0) cancelScheduledDeltaFlush();
        const batch = queued ? queued.concat(event) : [event];
        commitThreadEventsBatch(new Map([[tid, batch]]));
        return;
      }

      let queued = buffer.get(tid);
      if (!queued) {
        queued = [];
        buffer.set(tid, queued);
      }
      queued.push(event);
      scheduleDeltaFlush();
      return;
    }

    // Boundary event: synchronously flush any buffered deltas for this thread first.
    if (isTerminalTurnEvent(event)) {
      firstDeltaSeenRef.current.delete(tid);
    }
    const queued = buffer.get(tid);
    buffer.delete(tid);
    if (buffer.size === 0) cancelScheduledDeltaFlush();
    const batch = queued ? queued.concat(event) : [event];
    commitThreadEventsBatch(new Map([[tid, batch]]));
  }

  function applyInboxItem(item: InboxItem) {
    if (item.kind === "permission") {
      flushPendingThreadEvents(item.thread_id);
      const { kind: _kind, ...request } = item;
      inboxVersion.current++;
      setRequests(rows => [...rows.filter(r => r.request_id !== request.request_id), request]);
      notifyNew(request);
      return;
    }
    const key = alertKey(item);
    setInboxAlerts(rows => [item, ...rows.filter(existing => alertKey(existing) !== key)]);
  }

  function updateGroup(group: BotGroupRecord) {
    const normalized = normalizeBotGroupRecord(group);
    if (!normalized) return;
    groupOverlay.current?.set(normalized.group_id, normalized);
    setGroups(rows => {
      const byId = new Map(rows.map(row => [row.group_id, row]));
      if (normalized.deleted) byId.delete(normalized.group_id);
      else byId.set(normalized.group_id, normalized);
      return Array.from(byId.values());
    });
  }

  function mergeGroupMessages(rows: BotGroupMessage[]) {
    if (!rows.length || rows[0]!.group_id !== selectedGroup.current) return;
    setGroupMessages(current => {
      const byId = new Map(current.map(row => [row.message_id, row]));
      for (const row of rows) byId.set(row.message_id, row);
      return Array.from(byId.values()).sort((a, b) =>
        a.created_at_ms - b.created_at_ms || a.message_id.localeCompare(b.message_id));
    });
  }

  const [client] = useState(() => new HitchRpcClient(socketUrl(), {
    socketFactory,
    onStateChange(nextState) {
      const prevState = stateRef.current;
      stateRef.current = nextState;
      if (nextState !== "connected") {
        flushPendingThreadEvents();
        deferredQueueErrorRef.current = null;
        localNodeIdRef.current = null;
        localNodeEpochRef.current = 0;
        pendingLocalCapabilitiesRef.current = null;
        inFlightForceCapabilitiesVersion.current.clear();
        capabilitiesAttemptedRef.current.clear();
        capabilitiesConfigSigRef.current.clear();
        capabilitiesForceRevisionRef.current.clear();
        knownNodeRevisionRef.current.clear();
        capabilitiesAppliedRevisionRef.current.clear();
      } else if (prevState !== "connected") {
        reconnectEpochRef.current += 1;
        localNodeIdRef.current = null;
        localNodeEpochRef.current = 0;
        pendingLocalCapabilitiesRef.current = null;
        setReconnectEpoch(reconnectEpochRef.current);
      }
      setState(nextState);
    },
    onError: report,
    onQuotaUpdated(quota) {
      try { updateQuota(quota); } catch (error) { report(error as Error); }
    },
    onBoardUpdated: applyBoardUpdate,
    onBotUpdated: upsertBotState,
    onGroupUpdated: updateGroup,
    onGroupMessageReceived: message => mergeGroupMessages([message]),
    onTakeoverUpdated: upsertTakeoverState,
    onQueueUpdated: applyQueueUpdate,
    onTurnContinuationUpdated: applyTurnContinuationUpdate,
    onCapabilitiesUpdated(result) {
      if (stateRef.current !== "connected") return;
      const currentEpoch = reconnectEpochRef.current;
      const localNodeId = localNodeIdRef.current;
      if (!localNodeId || localNodeEpochRef.current !== currentEpoch) {
        const pending = pendingLocalCapabilitiesRef.current;
        if (pending && pending.epoch === currentEpoch) {
          pending.results.push(result);
        } else {
          pendingLocalCapabilitiesRef.current = { epoch: currentEpoch, results: [result] };
        }
        return;
      }
      const version = (capabilitiesVersion.current.get(localNodeId) ?? 0) + 1;
      capabilitiesVersion.current.set(localNodeId, version);
      applyCapabilitiesResult(localNodeId, result, version, true);
    },
    onInboxItem: applyInboxItem,
    onProposalUpdated({ item, status }) {
      if (!("proposal_id" in item)) return;
      if (status === "pending") {
        proposalOverlay.current?.add(item.proposal_id);
        applyInboxItem(item);
      } else {
        removeProposal(item.proposal_id);
      }
    },
    onSshBootstrapProgress({ target_id, stage, detail }) {
      setBootstrap(current => current[target_id]?.inFlight
        ? { ...current, [target_id]: { inFlight: true, stage, detail } } : current);
    },
    onInboxUpdated(pending) {
      for (const req of pending) flushPendingThreadEvents(req.thread_id);
      inboxVersion.current++;
      setRequests(pending);
      pending.forEach(notifyNew);
      pendingIds.current = new Set(pending.map(request => request.request_id));
    },
    onPermissionRequested(request) {
      flushPendingThreadEvents(request.thread_id);
      inboxVersion.current++;
      setRequests(rows => [...rows.filter(r => r.request_id !== request.request_id), request]);
      notifyNew(request);
    },
    onThreadEvent: handleIncomingThreadEvent,
  }));

  async function run(action: () => Promise<unknown>, revisioned = false) {
    setError("");
    beginBusy();
    try {
      await action();
      return true;
    } catch (error) {
      if (revisioned && (error as { code?: number }).code === 409) setError("配置版本冲突，请刷新设备设置后重试。");
      else report(error as Error);
      return false;
    } finally {
      endBusy();
    }
  }

  function removeProposal(id: string) {
    proposalOverlay.current?.add(id);
    setInboxAlerts(rows => rows.filter(item => !("proposal_id" in item) || item.proposal_id !== id));
  }

  async function resolveProposal(params: InboxResolveProposalParams) {
    const reply = await client.inboxResolveProposal(params);
    removeProposal(reply.proposal_id);
    const result = reply.result;
    if (reply.status === "approved" && result && (result.home_thread_id || result.project_id
      || result.bot_id || "mount_id" in result || "mounts" in result)) {
      refreshProposalLists.current?.();
      const bot = result.bot_id;
      if (bot) setBindingRevisions(rows => ({ ...rows, [bot]: (rows[bot] ?? 0) + 1 }));
    }
    return reply;
  }

  async function resolvePermission(params: InboxResolvePermissionParams): Promise<boolean> {
    const { request_id } = params;
    if (pendingApprovalIdsRef.current.has(request_id)) return false;
    pendingApprovalIdsRef.current.add(request_id);
    setPendingApprovalIds(new Set(pendingApprovalIdsRef.current));
    setError("");
    try {
      await client.inboxResolvePermission(params);
      inboxVersion.current++;
      setRequests(rows => rows.filter(r => r.request_id !== request_id));
      pendingIds.current.delete(request_id);
      await refreshInbox();
      return true;
    } catch (err) {
      report(err as Error);
      return false;
    } finally {
      pendingApprovalIdsRef.current.delete(request_id);
      setPendingApprovalIds(new Set(pendingApprovalIdsRef.current));
    }
  }

  async function readNode(id: string) {
    const params = { target_node_id: id };
    const [settings, config] = await Promise.all([
      client.nodeSettingsGet(params), client.builtinPiProvidersGet(params),
    ]);
    if (settings.node_id !== id || config.node_id !== id) throw new Error("设备快照与请求目标不匹配");
    return { node: { ...settings, builtin_pi_providers: config.providers }, config };
  }

  async function selfUpgrade(params: NodeSelfUpgradeParams) {
    const nodeKey = params.target_node_id ?? local?.node_id ?? settingsId;
    setError("");
    setUpgradingNodeId(nodeKey);
    setUpgradeErrors(current => {
      const next = { ...current };
      delete next[nodeKey];
      return next;
    });
    beginBusy();
    try {
      const result = await client.nodeSelfUpgrade(params);
      const resultNode = result.node_id || nodeKey;
      setUpgradeResults(current => ({ ...current, [nodeKey]: result, [resultNode]: result }));
      if (result.outcome === "promoted") {
        void readNode(resultNode).then(({ node, config }) => {
          if (settingsIdRef.current === resultNode) updateSettings(node, config);
          else setMetadata(current => new Map(current).set(node.node_id, { os: node.os_arch, version: node.daemon_version }));
        }, err => report(err as Error));
        void refreshHosts().catch(report);
      }
      return result;
    } catch (err) {
      const message = (err as Error).message || "热升级调用失败";
      setUpgradeErrors(current => ({ ...current, [nodeKey]: message }));
      report(err as Error);
      return undefined;
    } finally {
      setUpgradingNodeId("");
      endBusy();
    }
  }

  async function loadMeshDashboard(utcDate?: string) {
    const version = ++dashboardVersion.current;
    setMeshDashboardError("");
    setMeshDashboardLoading(true);
    try {
      const result = await client.observabilityMeshDashboard(utcDate ? { utc_date: utcDate } : {});
      if (version === dashboardVersion.current) setMeshDashboard(result);
    } catch (err) {
      if (version === dashboardVersion.current) {
        setMeshDashboardError((err as Error).message || "全网资源仪表盘读取失败");
      }
    } finally {
      if (version === dashboardVersion.current) setMeshDashboardLoading(false);
    }
  }

  async function loadTraceWaterfall(params: TraceWaterfallParams) {
    const version = ++traceVersion.current;
    setTraceWaterfallError("");
    setTraceWaterfallLoading(true);
    try {
      const result = await client.observabilityTraceWaterfall(params);
      if (version === traceVersion.current) setTraceWaterfall(result);
    } catch (err) {
      if (version === traceVersion.current) {
        setTraceWaterfallError((err as Error).message || "Trace 瀑布流查询失败");
      }
    } finally {
      if (version === traceVersion.current) setTraceWaterfallLoading(false);
    }
  }

  async function readQuota(id: string, clear?: AdapterKind) {
    const version = (quotaVersion.current.get(id) ?? 0) + 1;
    quotaVersion.current.set(id, version);
    const params = { target_node_id: id };
    const quota = clear ? await client.quotaCooldownClear({ ...params, adapter: clear })
      : await client.quotaStatusGet(params);
    if (quota.node_id !== id) throw new Error("配额快照与请求目标不匹配");
    if (version === quotaVersion.current.get(id)) updateQuota(quota);
  }

  function saveProfile(profile: WorkerProfile) {
    return run(async () => {
      const saved = await client.profileUpsert(profile);
      inFlightProfileOverlay.current?.set(saved.profile_id, { deleted: false, profile: saved });
      setProfiles(rows => [saved, ...rows.filter(p => p.profile_id !== saved.profile_id)]);
    });
  }

  function deleteProfile(profile_id: string) {
    return run(async () => {
      const result = await client.profileDelete({ profile_id });
      if (!result.deleted) throw new Error("工种删除失败，请刷新后重试");
      inFlightProfileOverlay.current?.set(profile_id, { deleted: true });
      setProfiles(rows => rows.filter(p => p.profile_id !== profile_id));
    });
  }

  function upsertProject(params: ProjectUpsertParams) {
    return run(async () => {
      const saved = await client.projectUpsert(params);
      inFlightDeletedProjects.current?.delete(saved.project_id);
      const existing = projectsRef.current.find(p => p.project_id === saved.project_id);
      const summary: ProjectSummary = {
        project_id: saved.project_id,
        name: saved.name,
        conventions_path: saved.conventions_path,
        max_auto_cycles: saved.max_auto_cycles,
        verify_commands: saved.verify_commands,
        mount_count: existing?.mount_count ?? 0,
        active_issue_count: existing?.active_issue_count ?? 0,
        last_hlc_key: saved.last_hlc_key,
      };
      inFlightProjectOverlay.current?.set(saved.project_id, { deleted: false, project: summary });
      setProjects(rows => {
        const previous = rows.find(p => p.project_id === saved.project_id);
        const nextSummary: ProjectSummary = previous
          ? { ...summary, mount_count: previous.mount_count, active_issue_count: previous.active_issue_count }
          : summary;
        inFlightProjectOverlay.current?.set(saved.project_id, { deleted: false, project: nextSummary });
        return previous ? rows.map(p => p.project_id === saved.project_id ? nextSummary : p) : [...rows, nextSummary];
      });
    });
  }

  function deleteProject(project_id: string) {
    return run(async () => {
      const result = await client.projectDelete({ project_id });
      if (!result.deleted) throw new Error("工程删除失败，请刷新后重试");
      inFlightDeletedProjects.current?.add(project_id);
      inFlightProjectOverlay.current?.set(project_id, { deleted: true });
      setProjects(rows => rows.filter(p => p.project_id !== project_id));
      setMounts(rows => rows.filter(m => m.project_id !== project_id));
      setIssues(rows => rows.filter(i => i.project_id !== project_id));
      setTakeovers(rows => rows.filter(t => t.project_id !== project_id));
      setInboxAlerts(rows => rows.filter(a => !("issue_id" in a) || a.project_id !== project_id));
    });
  }

  function upsertMount(params: MountUpsertParams) {
    return run(async () => {
      const saved = await client.mountUpsert(params);
      inFlightMountOverlay.current?.set(saved.mount_id, { deleted: false, mount: saved });
      setMounts(rows => {
        const exists = rows.some(m => m.mount_id === saved.mount_id);
        const next = exists ? rows.map(m => m.mount_id === saved.mount_id ? saved : m) : [...rows, saved];
        const count = next.filter(m => !m.deleted && m.project_id === saved.project_id).length;
        setProjects(ps => ps.map(p => {
          if (p.project_id !== saved.project_id) return p;
          const updated = { ...p, mount_count: count };
          const projOverlay = inFlightProjectOverlay.current?.get(saved.project_id);
          if (projOverlay && !projOverlay.deleted) {
            inFlightProjectOverlay.current!.set(saved.project_id, { deleted: false, project: updated });
          }
          return updated;
        }));
        return next;
      });
    });
  }

  function deleteMount(mount_id: string) {
    return run(async () => {
      const result = await client.mountDelete({ mount_id });
      if (!result.deleted) throw new Error("挂载点删除失败，请刷新后重试");
      inFlightMountOverlay.current?.set(mount_id, { deleted: true });
      setMounts(rows => {
        const targetMount = rows.find(m => m.mount_id === mount_id);
        const next = rows.filter(m => m.mount_id !== mount_id);
        if (targetMount) {
          const count = next.filter(m => !m.deleted && m.project_id === targetMount.project_id).length;
          setProjects(ps => ps.map(p => {
            if (p.project_id !== targetMount.project_id) return p;
            const updated = { ...p, mount_count: count };
            const projOverlay = inFlightProjectOverlay.current?.get(targetMount.project_id);
            if (projOverlay && !projOverlay.deleted) {
              inFlightProjectOverlay.current!.set(targetMount.project_id, { deleted: false, project: updated });
            }
            return updated;
          }));
        }
        return next;
      });
    });
  }

  async function createIssue(params: BoardIssueCreateParams) {
    let created: BoardIssue | undefined;
    await run(async () => {
      created = await client.boardIssueCreate(params);
      upsertIssueState(created);
    });
    return created;
  }

  async function updateIssue(params: BoardIssueUpdateParams) {
    let updated: BoardIssue | undefined;
    await run(async () => {
      updated = await client.boardIssueUpdate(params);
      upsertIssueState(updated);
    });
    return updated;
  }

  async function moveIssue(params: BoardIssueMoveParams) {
    let moved: BoardIssueMoveResult | undefined;
    await run(async () => {
      moved = await client.boardIssueMove(params);
      upsertIssueState(moved.issue);
    });
    return moved;
  }

  function deleteIssue(issue_id: string) {
    return run(async () => {
      const result = await client.boardIssueDelete({ issue_id });
      if (!result.deleted) throw new Error("卡片删除失败，请刷新后重试");
      inFlightIssueOverlay.current?.set(issue_id, { deleted: true });
      inFlightIssueReceipts.current?.delete(issue_id);
      setIssues(rows => rows.filter(i => i.issue_id !== issue_id));
      setInboxAlerts(rows => rows.filter(a => !("issue_id" in a) || a.issue_id !== issue_id));
    });
  }

  async function loadIssueComments(issue_id: string) {
    if (client.state !== "connected") return;
    try {
      const list = await client.boardCommentList({ issue_id });
      setCommentsByIssue(current => ({
        ...current,
        [issue_id]: mergeComments(current[issue_id] ?? [], list),
      }));
    } catch (err) {
      report(err as Error);
    }
  }

  function addIssueComment(params: BoardCommentAddParams) {
    return run(async () => {
      const created = await client.boardCommentAdd(params);
      setCommentsByIssue(current => ({
        ...current,
        [params.issue_id]: mergeComments(current[params.issue_id] ?? [], [created]),
      }));
    });
  }

  async function runIssueVerify(issue_id: string) {
    let receipt: VerifyGateReceipt | undefined;
    await run(async () => {
      receipt = await client.boardVerifyRun({ issue_id });
      const overlay = inFlightIssueOverlay.current;
      const existing = overlay?.get(issue_id);
      if (existing && !existing.deleted) {
        overlay!.set(issue_id, { deleted: false, issue: { ...existing.issue, verify_receipt: receipt! } });
      } else {
        inFlightIssueReceipts.current?.set(issue_id, receipt!);
      }
      setIssues(rows => rows.map(i => i.issue_id === issue_id ? { ...i, verify_receipt: receipt! } : i));
    });
    return receipt;
  }

  async function loadIssueArtifacts(issue_id: string) {
    if (client.state !== "connected") return;
    try {
      const list = await client.meshListArtifacts({ issue_id });
      setArtifactsByIssue(current => ({ ...current, [issue_id]: list }));
    } catch (err) {
      report(err as Error);
    }
  }

  function selectGroup(id: string) {
    if (selectedGroup.current === id) return;
    selectedGroup.current = id;
    setGroupMessages([]);
    setActiveGroupId(id);
  }

  useEffect(() => {
    if (!activeGroupId || state !== "connected") return;
    let cancelled = false;
    async function loadHistory() {
      let after_message_id: string | undefined;
      while (!cancelled) {
        const page = await client.call("group.list_messages", {
          group_id: activeGroupId, after_message_id, limit: 100,
        });
        if (cancelled) return;
        mergeGroupMessages(page);
        if (page.length < 100) return;
        after_message_id = page[page.length - 1]!.message_id;
      }
    }
    void loadHistory().catch(error => { if (!cancelled) report(error); });
    return () => { cancelled = true; };
  }, [activeGroupId, client, state, reconnectEpoch]);

  async function addGroupMember(group_id: string, member_id: string) {
    updateGroup(await client.call("group.add_member", { group_id, member_id, member_kind: "bot" }));
  }

  async function removeGroupMember(group_id: string, member_id: string) {
    updateGroup(await client.call("group.remove_member", { group_id, member_id, member_kind: "bot" }));
  }

  async function createGroup({ name, description, bot_ids }: CreateGroupPayload) {
    const group = await client.call("group.create", { name, description });
    updateGroup(group);
    // The group already exists if a later member addition fails. Open it for retry.
    try {
      for (const id of bot_ids) await addGroupMember(group.group_id, id);
    } catch (error) {
      setError(`群聊已创建，添加成员失败 · ${error instanceof Error ? error.message : String(error)}`);
    }
    return group.group_id;
  }

  async function postGroupMessage(params: GroupChatSendPayload) {
    mergeGroupMessages([await client.call("group.post_message", params)]);
  }

  async function upsertBot(params: BotUpsertParams) {
    let saved: BotRecord | undefined;
    await run(async () => {
      saved = await client.botUpsert(params);
      upsertBotState(saved);
    });
    return saved;
  }

  function deleteBot(bot_id: string) {
    return run(async () => {
      const result = await client.botDelete({ bot_id });
      if (!result.deleted) throw new Error("Bot 删除失败，请刷新后重试");
      inFlightBotOverlay.current?.set(bot_id, { deleted: true });
      inFlightBotMind.current?.delete(bot_id);
      inFlightDeletedBots.current?.add(bot_id);
      setBots(rows => rows.filter(b => b.bot_id !== bot_id));
      setTakeovers(rows => rows.filter(t => t.bot_id !== bot_id));
    });
  }

  function wakeBot(bot_id: string) {
    return run(async () => {
      const updated = await client.botWake({ bot_id });
      upsertBotState(updated);
    });
  }

  function sleepBot(bot_id: string) {
    return run(async () => {
      const updated = await client.botSleep({ bot_id });
      upsertBotState(updated);
    });
  }

  function listBotBindings(bot_id: string) {
    return client.botBindingList({ bot_id });
  }

  async function deleteBotBinding(binding_id: string) {
    const { deleted } = await client.botBindingDelete({ binding_id });
    if (!deleted) throw new Error("设备绑定移除失败，请刷新后重试。");
  }

  async function getBotMind(bot_id: string): Promise<BotMindDocuments | undefined> {
    if (client.state !== "connected") return undefined;
    return client.botMindGet({ bot_id });
  }

  async function getBotMindHistory(bot_id: string, limit = 20): Promise<BotMindHistoryResult | undefined> {
    if (client.state !== "connected") return undefined;
    return client.botMindHistory({ bot_id, limit });
  }

  async function rollbackBotMind(params: BotMindRollbackParams): Promise<BotMindRollbackResult> {
    if (client.state !== "connected") throw new Error("WebSocket disconnected");
    const result = await client.botMindRollback(params);
    return result;
  }

  function clearDeferredQueueError(match?: { threadId?: string; navEpoch?: number }) {
    const current = deferredQueueErrorRef.current;
    if (!current) return;
    if (!match) {
      deferredQueueErrorRef.current = null;
      return;
    }
    if (
      (match.threadId === undefined || current.threadId === match.threadId) &&
      (match.navEpoch === undefined || current.navEpoch === match.navEpoch)
    ) {
      deferredQueueErrorRef.current = null;
    }
  }

  function resolveThreadListWaiters(epoch: number, rows: ThreadSummary[] | undefined) {
    const pending = threadListWaitersRef.current;
    if (pending.length === 0) return;
    const remaining: typeof pending = [];
    for (const waiter of pending) {
      if (waiter.epoch <= epoch) {
        waiter.resolve(rows);
      } else {
        remaining.push(waiter);
      }
    }
    threadListWaitersRef.current = remaining;
  }

  function waitForThreadList(epoch: number, signal?: AbortSignal): Promise<ThreadSummary[] | undefined> {
    if (epoch <= 0) return Promise.resolve(threadsRef.current);
    if (threadListEpochRef.current >= epoch) {
      return Promise.resolve(threadsRef.current);
    }
    if (threadListSettledEpochRef.current >= epoch || signal?.aborted) {
      return Promise.resolve(undefined);
    }
    return new Promise(resolve => {
      const entry = {
        epoch,
        resolve: (rows: ThreadSummary[] | undefined) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(rows);
        },
      };
      const onAbort = () => {
        threadListWaitersRef.current = threadListWaitersRef.current.filter(item => item !== entry);
        resolve(undefined);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      threadListWaitersRef.current.push(entry);
    });
  }

  function setActiveQueueThread(thread_id: string, navEpoch?: number) {
    if (activeQueueThread.current !== thread_id) {
      activeQueueThread.current = thread_id;
      activeQueueEpoch.current = navEpoch ?? activeQueueEpoch.current + 1;
    } else if (navEpoch !== undefined) {
      activeQueueEpoch.current = navEpoch;
    }
    const deferred = deferredQueueErrorRef.current;
    if (!deferred) return;
    if (navEpoch !== undefined && deferred.navEpoch !== navEpoch) {
      deferredQueueErrorRef.current = null;
      return;
    }
    if (deferred.threadId === thread_id && (navEpoch === undefined || deferred.navEpoch === navEpoch)) {
      deferredQueueErrorRef.current = null;
      if (queueVersion.current.get(thread_id) === deferred.version) {
        report(deferred.error);
      }
    }
  }

  function getTurnClockSnapshot(thread_id: string): TurnClockEntry | undefined {
    return turnClockRef.current[thread_id];
  }

  function clearTurnStarted(
    thread_id: string,
    expected?: { turnId?: string; startedAtMs?: number; promptToken?: number },
  ) {
    updateTurnClock(current => {
      const existing = current[thread_id];
      if (!existing) return current;
      if (expected) {
        if (expected.promptToken !== undefined && existing.promptToken !== expected.promptToken) {
          return current;
        }
        if (expected.turnId && existing.activeTurnId && existing.activeTurnId !== expected.turnId) {
          return current;
        }
        if (expected.startedAtMs !== undefined && existing.startedAtMs !== expected.startedAtMs) {
          return current;
        }
      }
      const next = { ...current };
      delete next[thread_id];
      return next;
    });
  }

  async function sendPrompt(params: ThreadPromptParams) {
    flushPendingThreadEvents(params.thread_id);
    const token = ++nextPromptTokenRef.current;
    const startedAt = Date.now();
    const history = eventsRef.current[params.thread_id] ?? [];
    const watermark = history.reduce((max, ev) => Math.max(max, ev.seq), 0);
    updateTurnClock(current => ({
      ...current,
      [params.thread_id]: {
        startedAtMs: startedAt,
        source: "local",
        provisional: false,
        pendingLocal: true,
        turnSeqWatermark: watermark,
        promptToken: token,
      },
    }));
    try {
      return await client.threadPrompt(params);
    } catch (err) {
      updateTurnClock(current => {
        if (current[params.thread_id]?.promptToken !== token) return current;
        const next = { ...current };
        delete next[params.thread_id];
        return next;
      });
      throw err;
    }
  }

  async function loadThreadQueue(
    thread_id: string,
    signal?: AbortSignal,
    options?: {
      silentIfInactive?: boolean;
      deferUntilActive?: boolean;
      navEpoch?: number;
      isStillCurrent?: () => boolean;
    },
  ) {
    if (client.state !== "connected") return;
    loadedQueueThreads.current.add(thread_id);
    const version = (queueVersion.current.get(thread_id) ?? 0) + 1;
    queueVersion.current.set(thread_id, version);
    clearDeferredQueueError({ threadId: thread_id });
    try {
      const result = await client.threadQueueList({ thread_id });
      if (signal?.aborted) return;
      if (queueVersion.current.get(thread_id) === version) {
        clearDeferredQueueError({ threadId: thread_id });
        setQueueByThread(current => ({ ...current, [thread_id]: normalizeQueueItems(result.items) }));
      }
    } catch (err) {
      if (signal?.aborted) return;
      if (queueVersion.current.get(thread_id) !== version) return;
      if (options?.isStillCurrent && !options.isStillCurrent()) return;
      if (
        options?.deferUntilActive &&
        options.navEpoch !== undefined &&
        activeQueueThread.current !== thread_id
      ) {
        deferredQueueErrorRef.current = {
          threadId: thread_id,
          navEpoch: options.navEpoch,
          version,
          error: err as Error,
        };
        return;
      }
      if (options?.navEpoch !== undefined && activeQueueEpoch.current !== options.navEpoch) return;
      if (options?.silentIfInactive && activeQueueThread.current !== thread_id) return;
      report(err as Error);
    }
  }

  function enqueueThreadMessage(params: ThreadQueueEnqueueParams) {
    return run(async () => {
      const result = await client.threadQueueEnqueue(params);
      const id = params.thread_id;
      loadedQueueThreads.current.add(id);
      queueVersion.current.set(id, (queueVersion.current.get(id) ?? 0) + 1);
      clearDeferredQueueError({ threadId: id });
      setQueueByThread(current => {
        const next = [...(current[id] ?? []).filter(i => i.queue_id !== result.item.queue_id), result.item];
        return { ...current, [id]: normalizeQueueItems(next) };
      });
    });
  }

  function editThreadQueueItem(params: ThreadQueueEditParams) {
    return run(async () => {
      const result = await client.threadQueueEdit(params);
      const id = params.thread_id;
      loadedQueueThreads.current.add(id);
      queueVersion.current.set(id, (queueVersion.current.get(id) ?? 0) + 1);
      clearDeferredQueueError({ threadId: id });
      setQueueByThread(current => {
        const rows = current[id] ?? [];
        const exists = rows.some(i => i.queue_id === result.item.queue_id);
        const next = exists
          ? rows.map(i => (i.queue_id === result.item.queue_id ? result.item : i))
          : [...rows, result.item];
        return { ...current, [id]: normalizeQueueItems(next) };
      });
    });
  }

  function removeThreadQueueItem(params: ThreadQueueRemoveParams) {
    return run(async () => {
      const result = await client.threadQueueRemove(params);
      if (!result.removed) return;
      const id = params.thread_id;
      loadedQueueThreads.current.add(id);
      queueVersion.current.set(id, (queueVersion.current.get(id) ?? 0) + 1);
      clearDeferredQueueError({ threadId: id });
      setQueueByThread(current => ({
        ...current,
        [id]: (current[id] ?? []).filter(i => i.queue_id !== params.queue_id),
      }));
    });
  }

  function cancelTurnContinuation(thread_id: string, reason?: string) {
    return run(async () => {
      const result = await client.turnContinuationCancel({ thread_id, reason });
      if (result.cancelled) {
        setContinuationsByThread(current => {
          const prev = current[thread_id];
          if (!prev) return current;
          const updated: TurnContinuationRecord = {
            ...prev,
            status: "cancelled",
            cancel_reason: reason ?? prev.cancel_reason ?? "user_cancelled",
          };
          inFlightContinuationOverlay.current?.set(thread_id, updated);
          return { ...current, [thread_id]: updated };
        });
      }
    });
  }

  async function putBotMind(params: BotMindUpdateParams) {
    let updated: BotMindDocuments | undefined;
    await run(async () => {
      updated = await client.botMindPut(params);
      const hashes = { soul_sha256: updated!.soul_sha256, memory_sha256: updated!.memory_sha256 };
      const overlay = inFlightBotOverlay.current;
      const existing = overlay?.get(params.bot_id);
      if (existing && !existing.deleted) {
        overlay!.set(params.bot_id, { deleted: false, bot: { ...existing.bot, ...hashes } });
      } else {
        inFlightBotMind.current?.set(params.bot_id, hashes);
      }
      setBots(rows => rows.map(b => b.bot_id === params.bot_id
        ? { ...b, ...hashes } : b));
    });
    return updated;
  }

  function bindTakeover(params: TakeoverBindParams) {
    return run(async () => {
      const saved = await client.takeoverBind(params);
      upsertTakeoverState(saved);
    });
  }

  function unbindTakeover(takeover_id: string) {
    return run(async () => {
      const result = await client.takeoverUnbind({ takeover_id });
      if (!result.unbound) throw new Error("解除工程接管失败，请刷新后重试");
      const overlay = inFlightTakeoverOverlay.current;
      if (overlay) {
        const prev = overlay.get(takeover_id);
        if (prev?.kind === "upsert") {
          overlay.set(takeover_id, { kind: "upsert", takeover: { ...prev.takeover, active: false } });
        } else {
          overlay.set(takeover_id, { kind: "unbound" });
        }
      }
      setTakeovers(rows => rows.map(t => t.takeover_id === takeover_id ? { ...t, active: false } : t));
    });
  }

  function recordNodeConfigRevision(nodeId: string, revision: number | undefined) {
    if (!nodeId || typeof revision !== "number" || !Number.isFinite(revision)) return;
    const prev = knownNodeRevisionRef.current.get(nodeId);
    if (prev === undefined || revision > prev) {
      knownNodeRevisionRef.current.set(nodeId, revision);
    }
  }

  function readCapabilitiesRevision(
    result: AgentCapabilitiesRefreshResult | null | undefined,
  ): number | undefined {
    if (!result || typeof result !== "object") return undefined;
    const payload = result as AgentCapabilitiesRefreshResult & {
      revision?: unknown;
      config_revision?: unknown;
    };
    if (typeof payload.revision === "number" && Number.isFinite(payload.revision)) {
      return payload.revision;
    }
    if (typeof payload.config_revision === "number" && Number.isFinite(payload.config_revision)) {
      return payload.config_revision;
    }
    return undefined;
  }

  function updateSettings(node: NodeSettingsSnapshot, config?: BuiltinPiProvidersSnapshot) {
    recordNodeConfigRevision(node.node_id, node.config_revision);
    if (settingsIdRef.current === node.node_id) {
      setSettings(node);
      if (config && config.node_id === node.node_id) setProviders(config);
    }
    setSnapshot(current => current?.node_id === node.node_id ? node : current);
    setMetadata(current => new Map(current).set(node.node_id, { os: node.os_arch, version: node.daemon_version }));
  }

  function updateProviders(config: BuiltinPiProvidersSnapshot) {
    if (settingsIdRef.current === config.node_id) {
      setProviders(config);
    }
  }

  function applyAgentProbes(nodeId: string, agent_probes: NodeAgentProbeStatus[]) {
    setSettings(current => current?.node_id === nodeId ? { ...current, agent_probes } : current);
    setSnapshot(current => current?.node_id === nodeId ? { ...current, agent_probes } : current);
  }

  function getCapabilitiesConfigSig(nodeId: string) {
    return capabilitiesConfigSigRef.current.get(nodeId);
  }

  function mergeCapabilitiesState(
    existing: CachedAgentCapability[],
    existingDegraded: string[],
    entries: CachedAgentCapability[],
    degradedSlots: string[],
    options: { enforceMonotonicProbedAt: boolean; isPush: boolean; isForce: boolean },
  ): { entries: CachedAgentCapability[]; degradedSlots: string[] } {
    const incomingDegradedSet = new Set(degradedSlots);
    const prevDegradedSet = new Set(existingDegraded);
    const prevBySlot = new Map(existing.map(item => [item.adapter_slot, item]));
    const nextDegradedSet = new Set<string>();
    const keptStaleSlots = new Set<string>();

    const merged = entries.map(entry => {
      const prev = prevBySlot.get(entry.adapter_slot);
      if (
        prev &&
        options.enforceMonotonicProbedAt &&
        typeof entry.probed_at_ms === "number" &&
        typeof prev.probed_at_ms === "number" &&
        entry.probed_at_ms < prev.probed_at_ms
      ) {
        keptStaleSlots.add(entry.adapter_slot);
        if (prevDegradedSet.has(entry.adapter_slot)) {
          nextDegradedSet.add(entry.adapter_slot);
        }
        return prev;
      }

      if (incomingDegradedSet.has(entry.adapter_slot)) {
        nextDegradedSet.add(entry.adapter_slot);
      }

      if (
        prev &&
        prev.models.length > 0 &&
        entry.models.length === 0 &&
        (incomingDegradedSet.has(entry.adapter_slot) || Boolean(entry.stale_reason))
      ) {
        return {
          ...entry,
          models: prev.models,
          ...(prev.model_info && prev.model_info.length > 0 ? { model_info: prev.model_info } : {}),
          ...(prev.reasoning_efforts && prev.reasoning_efforts.length > 0
            ? { reasoning_efforts: prev.reasoning_efforts }
            : {}),
          ...(prev.default_model ? { default_model: prev.default_model } : {}),
          ...(prev.default_effort ? { default_effort: prev.default_effort } : {}),
        };
      }
      return entry;
    });

    const mergedSlots = new Set(merged.map(item => item.adapter_slot));

    for (const prev of existing) {
      if (mergedSlots.has(prev.adapter_slot)) continue;
      if (
        (options.isPush && options.enforceMonotonicProbedAt) ||
        (!options.isForce && options.enforceMonotonicProbedAt && entries.length === 0)
      ) {
        merged.push(prev);
        mergedSlots.add(prev.adapter_slot);
        if (prevDegradedSet.has(prev.adapter_slot)) {
          nextDegradedSet.add(prev.adapter_slot);
        }
        continue;
      }
      if (prev.models.length > 0 && incomingDegradedSet.has(prev.adapter_slot)) {
        merged.push(prev);
        mergedSlots.add(prev.adapter_slot);
        nextDegradedSet.add(prev.adapter_slot);
      }
    }

    for (const slot of incomingDegradedSet) {
      if (!keptStaleSlots.has(slot) && !mergedSlots.has(slot)) {
        nextDegradedSet.add(slot);
      }
    }

    return {
      entries: merged,
      degradedSlots: Array.from(nextDegradedSet),
    };
  }

  function applyCapabilitiesResult(
    nodeId: string,
    result: AgentCapabilitiesRefreshResult | null | undefined,
    version: number,
    isPush = false,
    requestRevision?: number,
    isForce = false,
  ) {
    const entries = Array.isArray(result?.entries) ? result.entries : null;
    if (!entries) return;
    const degradedSlots = Array.isArray(result?.degraded_slots) ? result.degraded_slots : [];
    const incomingRevision = readCapabilitiesRevision(result);
    const knownRevision = knownNodeRevisionRef.current.get(nodeId);
    const appliedRevision = capabilitiesAppliedRevisionRef.current.get(nodeId);
    const currentRevision =
      knownRevision !== undefined && appliedRevision !== undefined
        ? Math.max(knownRevision, appliedRevision)
        : (knownRevision ?? appliedRevision);

    if (incomingRevision !== undefined && currentRevision !== undefined && incomingRevision < currentRevision) {
      return;
    }

    const lastApplied = capabilitiesAppliedVersion.current.get(nodeId) ?? 0;
    if (!isPush && version <= lastApplied) return;
    if (isPush) {
      const inFlightForceVer = inFlightForceCapabilitiesVersion.current.get(nodeId);
      if (inFlightForceVer !== undefined) {
        capabilitiesAppliedVersion.current.set(nodeId, Math.max(lastApplied, inFlightForceVer - 1));
      } else {
        capabilitiesAppliedVersion.current.set(nodeId, Math.max(lastApplied, version));
      }
    } else {
      capabilitiesAppliedVersion.current.set(nodeId, version);
    }

    const explicitRevision = incomingRevision ?? requestRevision;
    const isNewerRevision =
      explicitRevision !== undefined &&
      appliedRevision !== undefined &&
      explicitRevision > appliedRevision;
    if (explicitRevision !== undefined) {
      recordNodeConfigRevision(nodeId, explicitRevision);
      capabilitiesAppliedRevisionRef.current.set(
        nodeId,
        appliedRevision !== undefined ? Math.max(appliedRevision, explicitRevision) : explicitRevision,
      );
    }

    const existingEntries = capabilitiesByNodeRef.current[nodeId] ?? [];
    const existingDegraded = degradedCapabilitiesByNodeRef.current[nodeId] ?? [];
    const merged = mergeCapabilitiesState(existingEntries, existingDegraded, entries, degradedSlots, {
      enforceMonotonicProbedAt: !isNewerRevision,
      isPush,
      isForce,
    });

    capabilitiesByNodeRef.current = {
      ...capabilitiesByNodeRef.current,
      [nodeId]: merged.entries,
    };
    setCapabilitiesByNode(current => ({
      ...current,
      [nodeId]: merged.entries,
    }));

    const nextDegraded = merged.degradedSlots;
    const prevDegraded = degradedCapabilitiesByNodeRef.current[nodeId] ?? [];
    if (
      prevDegraded.length !== nextDegraded.length ||
      prevDegraded.some((slot, idx) => slot !== nextDegraded[idx])
    ) {
      degradedCapabilitiesByNodeRef.current = {
        ...degradedCapabilitiesByNodeRef.current,
        [nodeId]: nextDegraded,
      };
      setDegradedCapabilitiesByNode(current => {
        const prev = current[nodeId] ?? [];
        if (
          prev.length === nextDegraded.length &&
          prev.every((slot, idx) => slot === nextDegraded[idx])
        ) {
          return current;
        }
        return { ...current, [nodeId]: nextDegraded };
      });
    }
  }

  async function loadNodeCapabilities(
    nodeId: string,
    force = false,
    configSig?: string,
    settingsRevision?: number,
  ) {
    if (client.state !== "connected" || !nodeId) return;
    recordNodeConfigRevision(nodeId, settingsRevision);
    if (force) {
      if (settingsRevision !== undefined) {
        const lastForceRev = capabilitiesForceRevisionRef.current.get(nodeId);
        if (lastForceRev !== undefined && settingsRevision <= lastForceRev) return;
        capabilitiesForceRevisionRef.current.set(nodeId, settingsRevision);
      }
    } else {
      if (configSig !== undefined) {
        const prevSig = capabilitiesConfigSigRef.current.get(nodeId);
        if (prevSig === configSig) return;
        if (prevSig === undefined && capabilitiesAttemptedRef.current.has(nodeId)) {
          capabilitiesConfigSigRef.current.set(nodeId, configSig);
          if (settingsRevision !== undefined && !capabilitiesForceRevisionRef.current.has(nodeId)) {
            capabilitiesForceRevisionRef.current.set(nodeId, settingsRevision);
          }
          return;
        }
      } else if (capabilitiesAttemptedRef.current.has(nodeId)) {
        return;
      }
    }
    capabilitiesAttemptedRef.current.add(nodeId);
    if (configSig !== undefined) {
      capabilitiesConfigSigRef.current.set(nodeId, configSig);
    }
    const requestEpoch = reconnectEpochRef.current;
    const capturedRevision =
      settingsRevision ?? (force ? knownNodeRevisionRef.current.get(nodeId) : undefined);
    const version = (capabilitiesVersion.current.get(nodeId) ?? 0) + 1;
    capabilitiesVersion.current.set(nodeId, version);
    if (force) {
      inFlightForceCapabilitiesVersion.current.set(nodeId, version);
    }
    try {
      const result = await client.agentCapabilitiesRefresh({ node_id: nodeId, force });
      if (stateRef.current !== "connected" || requestEpoch !== reconnectEpochRef.current) return;
      applyCapabilitiesResult(nodeId, result, version, false, capturedRevision, force);
    } catch (err) {
      // Preserve previously succeeded model candidates for this node on refresh failure.
      // Surface real RPC failures while ignoring missing-method (-32601) and unmocked test stubs.
      const code = (err as { code?: unknown } | null)?.code;
      if (typeof code === "number" && code !== -32601) {
        setError("模型能力刷新失败，已保留原有模型候选 · " + ((err as Error)?.message || String(err)));
      }
    } finally {
      if (force && inFlightForceCapabilitiesVersion.current.get(nodeId) === version) {
        inFlightForceCapabilitiesVersion.current.delete(nodeId);
      }
    }
  }

  async function selectSettings(id: string) {
    const version = ++selection.current;
    settingsIdRef.current = id;
    setSettingsId(id);
    setSettings(undefined);
    setProviders(undefined);
    setError("");
    void readQuota(id).catch(error => { if (version === selection.current) report(error); });
    try {
      const { node, config } = await readNode(id);
      if (version === selection.current) updateSettings(node, config);
    } catch (error) {
      if (version === selection.current) report(error as Error);
    }
  }

  function setDesiredNode(nodeId: string) {
    desiredNodeRef.current = nodeId;
  }

  function getCommittedNodeId() {
    return committedNodeIdRef.current;
  }

  async function prepareNodeLoad(id: string, signal?: AbortSignal) {
    const version = ++nodeLoadVersion.current;
    pendingNodeLoads.current.set(version, { signal });
    let loaded: Awaited<ReturnType<typeof readNode>>;
    try {
      loaded = await readNode(id);
    } catch (err) {
      pendingNodeLoads.current.delete(version);
      throw err;
    }
    const { node, config } = loaded;
    return {
      node,
      config,
      commit() {
        for (const [v, entry] of pendingNodeLoads.current) {
          if (entry.signal?.aborted) {
            pendingNodeLoads.current.delete(v);
          }
        }
        pendingNodeLoads.current.delete(version);
        if (signal?.aborted) return false;
        if (version < lastCommittedNodeVersion.current) return false;
        for (const [otherVersion, entry] of pendingNodeLoads.current) {
          if (otherVersion > version && !entry.signal?.aborted) {
            return false;
          }
        }
        lastCommittedNodeVersion.current = version;
        target.current = id;
        committedNodeIdRef.current = node.node_id;
        recordNodeConfigRevision(node.node_id, node.config_revision);
        setSnapshot(node);
        if (!settingsIdRef.current || settingsIdRef.current === id) {
          settingsIdRef.current = id;
          setSettingsId(id);
          updateSettings(node, config);
          void readQuota(id).catch(report);
        }
        return true;
      },
    };
  }

  async function loadNode(id: string, signal?: AbortSignal) {
    const prepared = await prepareNodeLoad(id, signal);
    return prepared.commit();
  }

  async function runHostsRefresh(failureNotice?: string) {
    const version = ++hostVersion.current;
    try {
      const result = await client.hostsList();
      if (version === hostVersion.current) {
        setHosts(result);
        setError(current => (isHostsRefreshNotice(current) ? "" : current));
      }
    } catch (cause) {
      if (version !== hostVersion.current) return;
      if (failureNotice) {
        setError(failureNotice);
        return;
      }
      throw cause;
    }
  }

  async function refreshHosts() {
    await runHostsRefresh();
  }

  async function refreshHostsAfterWrite(notice = HOSTS_REFRESH_FAILED_NOTICE) {
    await runHostsRefresh(notice);
  }

  async function setSshTransport(params: SshTransportSetParams) {
    let result: SshHostTarget;
    try {
      result = await client.hostsSshTransportSet(params);
    } catch (cause) {
      await refreshHostsAfterWrite(HOSTS_REFRESH_STALE_NOTICE);
      throw cause;
    }
    setHosts(current => current ? {
      ...current,
      ssh_targets: current.ssh_targets.map(target => target.target_id === result.target_id ? result : target),
    } : current);
    await refreshHostsAfterWrite();
    return result;
  }

  async function configureRelay(params: RelayConfigureParams) {
    const result = await client.hostsRelayConfigure(params);
    setHosts(current => current ? {
      ...current,
      relay_status: result.relay_status,
      servers: params.enabled
        ? current.servers
        : current.servers.map(server => server.active_path === "blind_relay"
          ? { ...server, active_path: undefined, online: false, latency_ms: null }
          : server),
    } : current);
    await refreshHostsAfterWrite();
    return result;
  }

  async function inviteRelay() {
    return client.hostsRelayInvite();
  }

  async function pairRelay(params: RelayPairParams) {
    const result = await client.hostsRelayPair(params);
    setHosts(current => {
      if (!current) return current;
      const exists = current.servers.some(server => server.node_id === result.node_id);
      return {
        ...current,
        servers: exists
          ? current.servers.map(server => server.node_id === result.node_id ? result : server)
          : [...current.servers, result],
      };
    });
    await refreshHostsAfterWrite();
    return result;
  }

  async function revokeRelay(params: RelayRevokeParams) {
    await client.hostsRelayRevoke(params);
    setHosts(current => {
      if (!current) return current;
      if (params.node_id) {
        const isSshBound = current.ssh_targets.some(target => target.bound_node_id === params.node_id);
        const wasBlindRelay = current.servers.some(
          server => server.node_id === params.node_id && server.active_path === "blind_relay",
        );
        return {
          ...current,
          servers: current.servers.flatMap(server => {
            if (server.node_id !== params.node_id) return [server];
            const hasDirectEndpoint = server.endpoint_url.trim() !== "" && !server.endpoint_url.startsWith("relay://");
            if (!isSshBound && !hasDirectEndpoint) return [];
            return [server.active_path === "blind_relay"
              ? { ...server, active_path: undefined, online: false, latency_ms: null }
              : server];
          }),
          ssh_targets: wasBlindRelay
            ? current.ssh_targets.map(target =>
              target.bound_node_id === params.node_id && target.connection_state.status === "connected"
                ? { ...target, connection_state: { status: "disconnected" } }
                : target)
            : current.ssh_targets,
        };
      }
      const blindNodeIds = new Set(
        current.servers
          .filter(server => server.active_path === "blind_relay")
          .map(server => server.node_id),
      );
      return {
        ...current,
        servers: current.servers.map(server => server.active_path === "blind_relay"
          ? { ...server, active_path: undefined, online: false, latency_ms: null }
          : server),
        ssh_targets: blindNodeIds.size > 0
          ? current.ssh_targets.map(target =>
            target.bound_node_id && blindNodeIds.has(target.bound_node_id) && target.connection_state.status === "connected"
              ? { ...target, connection_state: { status: "disconnected" } }
              : target)
          : current.ssh_targets,
      };
    });
    await refreshHostsAfterWrite();
  }

  async function connect(target_id: string) {
    setBootstrap(current => ({ ...current, [target_id]: { inFlight: true } }));
    try {
      await client.hostsSshConnectBootstrap({ target_id });
      await refreshHosts().catch(report);
      setBootstrap(current => {
        const next = { ...current };
        delete next[target_id];
        return next;
      });
    } catch (error) {
      setBootstrap(current => ({ ...current, [target_id]: { inFlight: false, error: (error as Error).message } }));
    }
  }

  async function refreshInbox() {
    const version = inboxVersion.current;
    const pending = await client.inboxList();
    if (version === inboxVersion.current) {
      pendingIds.current = new Set(pending.map(request => request.request_id));
      setRequests(pending);
    }
  }

  useEffect(() => {
    client.connect();
    return () => {
      cancelScheduledDeltaFlush();
      client.disconnect();
    };
  }, [client]);

  useEffect(() => {
    return client.onPtyExited(({ origin_node_id, pty_id, exit_code }) => {
      setTerminals(current => current.map(t => t.origin_node_id === origin_node_id && t.pty_id === pty_id
        ? { ...t, running: false, exit_code } : t));
    });
  }, [client]);

  useEffect(() => {
    if (state !== "connected") {
      localNodeIdRef.current = null;
      localNodeEpochRef.current = 0;
      pendingLocalCapabilitiesRef.current = null;
      capabilitiesAttemptedRef.current.clear();
      capabilitiesConfigSigRef.current.clear();
      capabilitiesForceRevisionRef.current.clear();
      knownNodeRevisionRef.current.clear();
      capabilitiesAppliedRevisionRef.current.clear();
      return;
    }
    flushPendingThreadEvents();
    const currentReconnectEpoch = reconnectEpochRef.current;
    const controller = new AbortController();
    const activeThreadId = activeQueueThread.current;
    const inactiveQueueThreadIds = Array.from(loadedQueueThreads.current).filter(tid => tid !== activeThreadId);
    // Rebuild lists on reconnect without ever overwriting the live chat thread event ledger.
    const issueOverlay = new Map<string, IssueOverlay>();
    const issueReceipts = new Map<string, VerifyGateReceipt>();
    const projectOverlay = new Map<string, ProjectOverlay>();
    const changedProposals = new Set<string>();
    proposalOverlay.current = changedProposals;
    const mountOverlay = new Map<string, MountOverlay>();
    const profileOverlay = new Map<string, ProfileOverlay>();
    const botOverlay = new Map<string, BotOverlay>();
    const botMind = new Map<string, { soul_sha256: string; memory_sha256: string }>();
    const takeoverOverlay = new Map<string, TakeoverOverlay>();
    const deletedProjects = new Set<string>();
    const deletedBots = new Set<string>();
    const continuationOverlay = new Map<string, TurnContinuationRecord>();
    inFlightIssueOverlay.current = issueOverlay;
    inFlightIssueReceipts.current = issueReceipts;
    inFlightProjectOverlay.current = projectOverlay;
    inFlightMountOverlay.current = mountOverlay;
    inFlightProfileOverlay.current = profileOverlay;
    inFlightBotOverlay.current = botOverlay;
    inFlightBotMind.current = botMind;
    inFlightTakeoverOverlay.current = takeoverOverlay;
    inFlightDeletedProjects.current = deletedProjects;
    inFlightDeletedBots.current = deletedBots;
    inFlightContinuationOverlay.current = continuationOverlay;

    let refreshingLists = false;
    let reconnectingLists = true;
    function releaseListOverlays() {
      if (inFlightProjectOverlay.current === projectOverlay) inFlightProjectOverlay.current = null;
      if (inFlightMountOverlay.current === mountOverlay) inFlightMountOverlay.current = null;
      if (inFlightBotOverlay.current === botOverlay) inFlightBotOverlay.current = null;
      if (inFlightBotMind.current === botMind) inFlightBotMind.current = null;
      if (reconnectingLists && !controller.signal.aborted) return;
      if (inFlightDeletedProjects.current === deletedProjects) inFlightDeletedProjects.current = null;
      if (inFlightDeletedBots.current === deletedBots) inFlightDeletedBots.current = null;
    }

    function releaseOverlays() {
      reconnectingLists = false;
      if (controller.signal.aborted || !refreshingLists) releaseListOverlays();
      if (proposalOverlay.current === changedProposals) proposalOverlay.current = null;
      if (inFlightIssueOverlay.current === issueOverlay) inFlightIssueOverlay.current = null;
      if (inFlightIssueReceipts.current === issueReceipts) inFlightIssueReceipts.current = null;
      if (inFlightProfileOverlay.current === profileOverlay) inFlightProfileOverlay.current = null;
      if (inFlightTakeoverOverlay.current === takeoverOverlay) inFlightTakeoverOverlay.current = null;
      if (inFlightContinuationOverlay.current === continuationOverlay) inFlightContinuationOverlay.current = null;
    }

    function safeBackground(promise: Promise<unknown>): Promise<void> {
      return promise.then(
        () => {},
        err => {
          if (!controller.signal.aborted) report(err as Error);
        },
      );
    }

    let listVersion = 0;
    function loadProposalLists() {
      const version = ++listVersion;
      return [
        safeBackground(client.projectList().then(list => {
          if (controller.signal.aborted || version !== listVersion) return;
          const map = new Map(
            list.filter(p => !deletedProjects.has(p.project_id)).map(p => [p.project_id, p]),
          );
          for (const [id, entry] of projectOverlay) {
            if (entry.deleted) {
              map.delete(id);
            } else if (!deletedProjects.has(id)) {
              const snap = map.get(id);
              if (!snap || entry.project.last_hlc_key >= snap.last_hlc_key) {
                map.set(
                  id,
                  snap
                    ? {
                        ...entry.project,
                        mount_count: Math.max(entry.project.mount_count, snap.mount_count),
                        active_issue_count: Math.max(entry.project.active_issue_count, snap.active_issue_count),
                      }
                    : entry.project,
                );
              }
            }
          }
          if (inFlightProjectOverlay.current === projectOverlay) inFlightProjectOverlay.current = null;
          setProjects(Array.from(map.values()));
        })),
        safeBackground(client.mountList().then(list => {
          if (controller.signal.aborted || version !== listVersion) return;
          const map = new Map(
            list.filter(m => !m.deleted && !deletedProjects.has(m.project_id)).map(m => [m.mount_id, m]),
          );
          for (const [id, entry] of mountOverlay) {
            if (entry.deleted) {
              map.delete(id);
            } else if (!deletedProjects.has(entry.mount.project_id)) {
              const snap = map.get(id);
              if (!snap || entry.mount.last_hlc_key >= snap.last_hlc_key) {
                map.set(id, entry.mount);
              }
            }
          }
          if (inFlightMountOverlay.current === mountOverlay) inFlightMountOverlay.current = null;
          const merged = Array.from(map.values());
          setMounts(merged);
          if (mountOverlay.size > 0) {
            const countsByProject = new Map<string, number>();
            for (const m of merged) {
              if (!m.deleted) {
                countsByProject.set(m.project_id, (countsByProject.get(m.project_id) ?? 0) + 1);
              }
            }
            setProjects(ps =>
              ps.map(p => ({ ...p, mount_count: countsByProject.get(p.project_id) ?? p.mount_count })),
            );
          }
        })),
        safeBackground(client.botList().then(list => {
          if (controller.signal.aborted || version !== listVersion) return;
          const map = new Map(
            list.filter(b => !b.deleted && !deletedBots.has(b.bot_id)).map(b => [b.bot_id, b]),
          );
          for (const [id, entry] of botOverlay) {
            if (entry.deleted) {
              map.delete(id);
            } else {
              const snap = map.get(id);
              if (!snap || entry.bot.last_hlc_key >= snap.last_hlc_key) {
                map.set(id, entry.bot);
              }
            }
          }
          for (const [id, hashes] of botMind) {
            const existing = map.get(id);
            if (existing) map.set(id, { ...existing, ...hashes });
          }
          if (inFlightBotOverlay.current === botOverlay) inFlightBotOverlay.current = null;
          if (inFlightBotMind.current === botMind) inFlightBotMind.current = null;
          setBots(Array.from(map.values()));
        })),
      ];
    }

    let backgroundStarted = false;
    let threadListStarted = false;
    let threadListSettled = false;
    const settleThreadList = (rows: ThreadSummary[] | undefined) => {
      if (threadListSettled) return;
      threadListSettled = true;
      if (rows !== undefined) {
        threadListEpochRef.current = Math.max(threadListEpochRef.current, currentReconnectEpoch);
      }
      threadListSettledEpochRef.current = Math.max(threadListSettledEpochRef.current, currentReconnectEpoch);
      resolveThreadListWaiters(currentReconnectEpoch, rows);
    };
    void run(async () => {
      try {
        const response = await fetch("/health", { signal: controller.signal });
        if (!response.ok) throw new Error("设备信息读取失败 · " + response.status);
        const health = await response.json();
        if (!health.node_id) throw new Error("设备缺少 node_id");
        if (controller.signal.aborted || currentReconnectEpoch !== reconnectEpochRef.current) return;
        localNodeIdRef.current = health.node_id;
        localNodeEpochRef.current = currentReconnectEpoch;
        setLocal(health);
        const pending = pendingLocalCapabilitiesRef.current;
        if (pending) {
          pendingLocalCapabilitiesRef.current = null;
          if (pending.epoch === currentReconnectEpoch) {
            for (const buffered of pending.results) {
              const pushVersion = (capabilitiesVersion.current.get(health.node_id) ?? 0) + 1;
              capabilitiesVersion.current.set(health.node_id, pushVersion);
              applyCapabilitiesResult(health.node_id, buffered, pushVersion, true);
            }
          }
        }

        // Kick off non-critical workbench lists concurrently without blocking global `busy` / chat input.
        backgroundStarted = true;
        const changedGroups = new Map<string, BotGroupRecord>();
        groupOverlay.current = changedGroups;
        const backgroundTasks: Promise<void>[] = [
          safeBackground(client.call("group.list", {}).then(list => {
            if (controller.signal.aborted) return;
            const byId = new Map<string, BotGroupRecord>();
            if (Array.isArray(list)) {
              for (const rawGroup of list) {
                const normalized = normalizeBotGroupRecord(rawGroup);
                if (normalized) byId.set(normalized.group_id, normalized);
              }
            }
            for (const [id, group] of changedGroups) {
              const normalized = normalizeBotGroupRecord(group);
              if (normalized) byId.set(id, normalized);
            }
            setGroups(Array.from(byId.values()).filter(group => !group.deleted));
          }).finally(() => {
            if (groupOverlay.current === changedGroups) groupOverlay.current = null;
          })),
          ...(settingsId && settingsId !== target.current ? [safeBackground(selectSettings(settingsId))] : []),
          loadNodeCapabilities(health.node_id, false),
          safeBackground(client.profileList().then(list => {
            if (controller.signal.aborted) return;
            const map = new Map(list.map(p => [p.profile_id, p]));
            for (const [id, entry] of profileOverlay) {
              if (entry.deleted) {
                map.delete(id);
              } else {
                const snap = map.get(id);
                if (!snap || entry.profile.updated_at_ms >= snap.updated_at_ms) {
                  map.set(id, entry.profile);
                }
              }
            }
            if (inFlightProfileOverlay.current === profileOverlay) inFlightProfileOverlay.current = null;
            setProfiles(Array.from(map.values()));
          })),
          safeBackground(client.prefsUiSurfaceGet().then(p => {
            if (!controller.signal.aborted) setPrefs(p);
          })),
          safeBackground(refreshInbox()),
          safeBackground(client.inboxListProposals().then(items => {
            if (controller.signal.aborted) return;
            const pending = items.filter((item): item is Extract<InboxItem, { proposal_id: string }> =>
              "proposal_id" in item && !changedProposals.has(item.proposal_id));
            setInboxAlerts(rows => [
              ...rows.filter(item => !("proposal_id" in item) || changedProposals.has(item.proposal_id)),
              ...pending,
            ]);
            if (proposalOverlay.current === changedProposals) proposalOverlay.current = null;
          })),
          ...inactiveQueueThreadIds.map(tid =>
            safeBackground(loadThreadQueue(tid, controller.signal, { silentIfInactive: true })),
          ),
          safeBackground(client.turnContinuationList().then(({ continuations }) => {
            if (controller.signal.aborted) return;
            const map = new Map<string, TurnContinuationRecord>();
            for (const record of continuations) {
              const prev = map.get(record.thread_id);
              if (!prev || record.updated_at_ms >= prev.updated_at_ms) {
                map.set(record.thread_id, record);
              }
            }
            for (const [threadId, record] of continuationOverlay) {
              const prev = map.get(threadId);
              if (!prev || record.updated_at_ms >= prev.updated_at_ms) {
                map.set(threadId, record);
              }
            }
            if (inFlightContinuationOverlay.current === continuationOverlay) {
              inFlightContinuationOverlay.current = null;
            }
            setContinuationsByThread(Object.fromEntries(map.entries()));
          })),
          ...loadProposalLists(),
          safeBackground(client.boardIssueList().then(list => {
            if (controller.signal.aborted) return;
            const map = new Map(
              list.filter(i => !i.deleted && !deletedProjects.has(i.project_id)).map(i => [i.issue_id, i]),
            );
            for (const [id, entry] of issueOverlay) {
              if (entry.deleted) {
                map.delete(id);
              } else if (!deletedProjects.has(entry.issue.project_id)) {
                const snap = map.get(id);
                if (!snap || entry.issue.last_hlc_key >= snap.last_hlc_key) {
                  map.set(id, entry.issue);
                }
              }
            }
            for (const [id, receipt] of issueReceipts) {
              const existing = map.get(id);
              if (existing) map.set(id, { ...existing, verify_receipt: receipt });
            }
            if (inFlightIssueOverlay.current === issueOverlay) inFlightIssueOverlay.current = null;
            if (inFlightIssueReceipts.current === issueReceipts) inFlightIssueReceipts.current = null;
            const merged = Array.from(map.values());
            setIssues(merged);
            reconcileAlertsWithIssues(merged);
          })),
          safeBackground(client.takeoverList().then(list => {
            if (controller.signal.aborted) return;
            const map = new Map(
              list.filter(t => !deletedProjects.has(t.project_id) && !deletedBots.has(t.bot_id))
                .map(t => [t.takeover_id, t]),
            );
            for (const [id, entry] of takeoverOverlay) {
              if (entry.kind === "unbound") {
                const snap = map.get(id);
                if (snap) map.set(id, { ...snap, active: false });
              } else if (!deletedProjects.has(entry.takeover.project_id) && !deletedBots.has(entry.takeover.bot_id)) {
                const snap = map.get(id);
                if (!snap || entry.takeover.last_hlc_key >= snap.last_hlc_key) {
                  map.set(id, entry.takeover);
                }
              }
            }
            if (inFlightTakeoverOverlay.current === takeoverOverlay) inFlightTakeoverOverlay.current = null;
            setTakeovers(Array.from(map.values()));
          })),
        ];
        void Promise.allSettled(backgroundTasks).finally(releaseOverlays);

        // Critical chat path only: release global `busy` as soon as core chat is ready.
        const loadReconnectNode = async () => {
          const requestedNodeId = desiredNodeRef.current || target.current || health.node_id;
          const prepared = await prepareNodeLoad(requestedNodeId, controller.signal);
          if (controller.signal.aborted) return;
          if (desiredNodeRef.current && desiredNodeRef.current !== requestedNodeId) return;
          prepared.commit();
        };
        const threadVersion = listVersion;
        const threadListTask = client.threadList().then(
          rows => {
            if (controller.signal.aborted) return;
            if (threadVersion !== listVersion) return;
            setThreads(rows);
            settleThreadList(rows);
            updateTurnClock(current => {
              let changed = false;
              const next = { ...current };
              for (const row of rows) {
                if (row.status === "running") {
                  if (next[row.thread_id] !== undefined) continue;
                  const inspected = inspectHistoryForRunningThread(eventsRef.current[row.thread_id]);
                  if (inspected.kind === "streaming") continue;
                  if (inspected.kind === "live_waiting") {
                    next[row.thread_id] = {
                      startedAtMs: inspected.startedAtMs,
                      source: "server",
                      provisional: false,
                      pendingLocal: false,
                      activeTurnId: inspected.turnId,
                      activeTurnStartSeq: inspected.startSeq,
                    };
                  } else {
                    next[row.thread_id] = {
                      startedAtMs: resolveFallbackTurnStartMs(row.updated_at_ms),
                      source: "provisional",
                      provisional: true,
                    };
                  }
                  changed = true;
                } else if (next[row.thread_id]?.source === "provisional" || next[row.thread_id]?.provisional) {
                  delete next[row.thread_id];
                  changed = true;
                }
              }
              return changed ? next : current;
            });
          },
          err => {
            if (!controller.signal.aborted) {
              settleThreadList(undefined);
            }
            throw err;
          },
        );
        threadListStarted = true;
        refreshProposalLists.current = () => {
          refreshingLists = true;
          if (!inFlightProjectOverlay.current) projectOverlay.clear();
          if (!inFlightMountOverlay.current) mountOverlay.clear();
          if (!inFlightBotOverlay.current) botOverlay.clear();
          if (!inFlightBotMind.current) botMind.clear();
          if (!inFlightDeletedProjects.current) deletedProjects.clear();
          if (!inFlightDeletedBots.current) deletedBots.clear();
          inFlightProjectOverlay.current = projectOverlay;
          inFlightMountOverlay.current = mountOverlay;
          inFlightBotOverlay.current = botOverlay;
          inFlightBotMind.current = botMind;
          inFlightDeletedProjects.current = deletedProjects;
          inFlightDeletedBots.current = deletedBots;
          const tasks = loadProposalLists();
          const version = listVersion;
          const before = new Map(threadsRef.current.map(row => [row.thread_id, row]));
          void safeBackground(client.threadList().then(rows => {
            if (controller.signal.aborted || version !== listVersion) return;
            // Preserve local thread creation, edits and deletion during the snapshot.
            const merged = new Map(rows.map(row => [row.thread_id, row]));
            for (const row of threadsRef.current) {
              if (before.get(row.thread_id) !== row) merged.set(row.thread_id, row);
              before.delete(row.thread_id);
            }
            for (const id of before.keys()) merged.delete(id);
            setThreads([...merged.values()]);
            settleThreadList(threadsRef.current);
          }, err => {
            if (version === listVersion) settleThreadList(undefined);
            throw err;
          }));
          void Promise.all(tasks).finally(() => {
            if (version !== listVersion) return;
            refreshingLists = false;
            releaseListOverlays();
          });
        };
        await Promise.all([
          loadReconnectNode(),
          refreshHosts(),
          threadListTask,
          activeThreadId ? loadThreadQueue(activeThreadId, controller.signal, { silentIfInactive: true }) : Promise.resolve(),
        ]);
      } finally {
        if (!backgroundStarted) releaseOverlays();
        if (!threadListStarted) {
          settleThreadList(undefined);
        }
      }
    });
    return () => {
      controller.abort();
      refreshProposalLists.current = null;
      releaseOverlays();
      settleThreadList(undefined);
    };
  }, [state, client, reconnectEpoch]);

  const devices = useMemo(() => {
    const items = new Map<string, Device>();
    if (local) items.set(local.node_id, { id: local.node_id, name: local.display_name, online: true });
    for (const server of hosts?.servers ?? []) {
      items.set(server.node_id, { id: server.node_id, name: server.alias, online: server.online,
        latency: server.latency_ms, version: server.daemon_version });
    }
    for (const { bound_node_id: id, label, connection_state: connection } of hosts?.ssh_targets ?? []) {
      if (!id || items.get(id)?.online) continue;
      items.set(id, { id, name: label, online: connection.status === "connected",
        version: connection.status === "connected" ? connection.daemon_version : undefined });
    }
    return Array.from(items.values());
  }, [local, hosts]);
  const nodes = devices.map(node => ({ ...node, ...metadata.get(node.id) }));
  const online = nodes.filter(node => node.online);
  useEffect(() => {
    if (state !== "connected") return;
    let active = true;
    for (const { id, online } of devices) {
      if (!online) continue;
      client.ptyList({ target_node_id: id }).then(sessions => {
        if (!active) return;
        setTerminals(current => [...current.filter(t => t.origin_node_id !== id ||
          !sessions.some(s => s.pty_id === t.pty_id)), ...sessions]);
      }, error => { if (active) report(error); });
    }
    return () => { active = false; };
  }, [client, state, devices]);

  const turnStartedAtMsByThread = useMemo(() => {
    const out: Record<string, number> = {};
    for (const [threadId, entry] of Object.entries(turnClockByThread)) {
      out[threadId] = entry.startedAtMs;
    }
    return out;
  }, [turnClockByThread]);

  function clearDegradedCapabilities(nodeId: string) {
    if (nodeId in degradedCapabilitiesByNodeRef.current && degradedCapabilitiesByNodeRef.current[nodeId]?.length) {
      degradedCapabilitiesByNodeRef.current = {
        ...degradedCapabilitiesByNodeRef.current,
        [nodeId]: [],
      };
    }
    setDegradedCapabilitiesByNode(current => {
      if (!(nodeId in current) || current[nodeId]?.length === 0) return current;
      return { ...current, [nodeId]: [] };
    });
  }

  return {
    client, state, error, setError, busy: busy || state !== "connected", run,
    profiles, saveProfile, deleteProfile, quotaByNode, readQuota,
    projects, mounts, issues, commentsByIssue, artifactsByIssue,
    upsertProject, deleteProject, upsertMount, deleteMount,
    createIssue, updateIssue, moveIssue, deleteIssue,
    loadIssueComments, addIssueComment, runIssueVerify, loadIssueArtifacts,
    groups, activeGroupId, groupMessages, selectGroup, createGroup, postGroupMessage, addGroupMember, removeGroupMember,
    bots, takeovers, upsertBot, deleteBot, wakeBot, sleepBot, getBotMind, putBotMind,
    listBotBindings, bindingRevisions, deleteBotBinding, getBotMindHistory, rollbackBotMind, bindTakeover, unbindTakeover,
    threads, setThreads, getThreadsSnapshot: () => threadsRef.current,
    getThreadListEpoch: () => threadListEpochRef.current, waitForThreadList,
    events, flushPendingThreadEvents,
    getThreadEventsSnapshot: (threadId: string) => eventsRef.current[threadId] ?? [],
    turnStartedAtMsByThread, turnClockByThread,
    getTurnClockSnapshot, sendPrompt, clearTurnStarted,
    queueByThread, loadThreadQueue, setActiveQueueThread, clearDeferredQueueError, reconnectEpoch,
    enqueueThreadMessage, editThreadQueueItem, removeThreadQueueItem,
    continuationsByThread, cancelTurnContinuation,
    requests, inboxAlerts, refreshInbox, resolvePermission, resolveProposal, pendingApprovalIds,
    prefs, setPrefs, terminals, setTerminals,
    snapshot, loadNode, prepareNodeLoad, setDesiredNode, getCommittedNodeId, nodes, online, local, hosts, refreshHosts,
    setSshTransport, configureRelay, inviteRelay, pairRelay, revokeRelay,
    bootstrap, connect,
    settings, settingsId, providers, setProviders, updateProviders, selectSettings, updateSettings, applyAgentProbes,
    capabilitiesByNode, degradedCapabilitiesByNode, clearDegradedCapabilities, loadNodeCapabilities, getCapabilitiesConfigSig,
    selfUpgrade, upgradeResults, upgradeErrors, upgradingNodeId,
    meshDashboard, meshDashboardError, meshDashboardLoading, loadMeshDashboard,
    traceWaterfall, traceWaterfallError, traceWaterfallLoading, loadTraceWaterfall,
  };
}
