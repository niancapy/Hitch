import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isTauriDesktop, notifyInbox } from "@hitch/desktop";
import {
  adapterSlotDisplayName,
  isBotDirectMessage,
  isMeaningfulTurnOutputEvent,
  isTerminalTurnEvent,
  type Device,
  type ProposalItem,
  type SshBootstrapByTarget,
  type TurnWaitState,
} from "@hitch/ui-core";
import { hostOnline, useBots } from "./useBots";
import { threadStorageNodeId } from "./threadStorage";
import { appendThreadEventsBatch, isBatchableDeltaEvent } from "./threadEventBatch";
import {
  HitchRpcClient, type AgentCapabilitiesRefreshResult, type BuiltinPiProvidersSnapshot, type CachedAgentCapability, type HostsListResult, type ClientOptions, type ConnectionState,
  type InboxResolvePermissionParams, type NodeAgentProbeStatus, type NodeSettingsSnapshot, type PermissionRequest, type ThreadEvent, type ThreadPromptParams, type ThreadSummary,
  type PtySessionSummary, type PtyRemovedNotification, type ThreadDeletedNotification, type UiSurfacePreferences, type AdapterKind, type WorkerProfile, type NodeQuotaSummary,
  type ProjectSummary, type ProjectMount, type TicketRecord, type TicketListParams,
  type InboxItem, type InboxResolveProposalParams,
  type ProjectUpsertParams, type MountUpsertParams,
  type NodeSelfUpgradeParams, type NodeSelfUpgradeResult, type QueuedMessage, type QueueUpdatedNotification,
  type ThreadQueueEnqueueParams, type ThreadQueueEditParams, type ThreadQueueRemoveParams,
  type TurnContinuationRecord, type TurnContinuationUpdatedNotification,
  type SshHostTarget, type SshTransportSetParams, type RelayConfigureParams, type RelayPairParams, type RelayRevokeParams,
} from "@hitch/protocol";

const HOSTS_REFRESH_FAILED_NOTICE = "操作已生效，列表刷新失败（请重试刷新）";
const HOSTS_REFRESH_STALE_NOTICE = "主机列表刷新失败，当前列表可能已过期（请手动刷新）";

type ErrorSetter = (message: string) => void;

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

function isProposal(item: InboxItem): item is ProposalItem {
  return item.kind === "bot_draft_confirm" || item.kind === "takeover_confirm" || item.kind === "decision_gate";
}

export const ticketPage = 30;

export async function readTickets(client: HitchRpcClient, filter: TicketListParams, current = () => true, max = Infinity) {
  const rows = new Map<string, TicketRecord>();
  let offset = filter.offset ?? 0;
  while (current() && rows.size < max) {
    const page = await client.ticketList({ ...filter, offset, limit: Math.min(ticketPage, max - rows.size) });
    const before = rows.size;
    for (const row of page) {
      if (filter.group_id && row.group_id !== filter.group_id) throw new Error("工单归属不匹配");
      if ((rows.get(row.ticket_id)?.revision ?? -1) < row.revision) rows.set(row.ticket_id, row);
    }
    // A byte-limited page can be shorter than the requested number of rows.
    if (rows.size === before) break;
    offset += page.length;
  }
  return { rows: Array.from(rows.values()), next: rows.size >= max ? offset : undefined };
}

function mergeTickets(rows: TicketRecord[], changes: Iterable<TicketRecord>) {
  const next = new Map(rows.map(t => [t.ticket_id, t]));
  for (const t of changes) {
    const old = next.get(t.ticket_id);
    if (!old || (t.host_node_id === old.host_node_id && t.revision > old.revision)) next.set(t.ticket_id, t);
  }
  return Array.from(next.values()).filter(t => !t.deleted).sort((a, b) => b.updated_at_ms - a.updated_at_ms);
}

export function isWorkspaceThread(thread: ThreadSummary): boolean {
  return thread.thread_kind !== "bot_home" && thread.thread_kind !== "worker_run" && !thread.bot_id;
}

function modelChangeAdapter({ thread_id, payload }: ThreadEvent): AdapterKind | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
    "origin_node_id" in payload || payload.thread_id !== thread_id) return;
  const adapter = payload.adapter;
  if (!adapter || typeof adapter !== "object" || Array.isArray(adapter)) return;
  const { slot, slot_id } = adapter;
  if (slot === "custom_acp" && typeof slot_id === "string" && slot_id.trim()) return { slot, slot_id };
  if (slot === "codex" || slot === "claude" || slot === "omp" || slot === "antigravity" ||
    slot === "system_pi" || slot === "builtin_pi") return { slot };
}

function withoutThread<T>(rows: Record<string, T>, id: string) {
  if (!Object.hasOwn(rows, id)) return rows;
  const next = { ...rows };
  delete next[id];
  return next;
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

type ProjectOverlay =
  | { deleted: true }
  | { deleted: false; project: ProjectSummary };

type MountOverlay =
  | { deleted: true }
  | { deleted: false; mount: ProjectMount };

type ProfileOverlay =
  | { deleted: true }
  | { deleted: false; profile: WorkerProfile };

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
  const threadMutationSeqRef = useRef(0);
  // IDs are never reused. An overlapping list can outlive the first post-delete refresh.
  const deletedThreads = useRef(new Map<string, string>());
  function isThreadDeleted(id: string, originNodeId?: string) {
    const host = deletedThreads.current.get(id);
    return host !== undefined && host === threadStorageNodeId(id, localNodeIdRef.current, originNodeId ?? host);
  }
  const visibleThread = (t: ThreadSummary) => isWorkspaceThread(t) && !isThreadDeleted(t.thread_id, t.origin_node_id);
  const locallyCreatedThreadsRef = useRef(new Map<string, { thread: ThreadSummary; seq: number }>());
  function setThreads(updater: ThreadSummary[] | ((current: ThreadSummary[]) => ThreadSummary[])) {
    const raw = typeof updater === "function" ? updater(threadsRef.current) : updater;
    const next = raw.filter(visibleThread);
    threadsRef.current = next;
    setThreadsState(next);
  }
  function syncThreadModel({ thread_id, adapter, last_seq }: Pick<ThreadSummary, "thread_id" | "adapter" | "last_seq">) {
    const current = threadsRef.current.find(t => t.thread_id === thread_id);
    if (!current || current.last_seq > last_seq) return false;
    setThreads(rows => rows.map(row => row === current ? { ...row, adapter, last_seq } : row));
    return true;
  }
  function recordCreatedThread(created: ThreadSummary) {
    if (!visibleThread(created)) return;
    const seq = ++threadMutationSeqRef.current;
    locallyCreatedThreadsRef.current.set(created.thread_id, { thread: created, seq });
    setThreads(rows => [created, ...rows.filter(r => r.thread_id !== created.thread_id)]);
  }
  function mergeThreadListSnapshot(rows: ThreadSummary[], reqSeq: number): ThreadSummary[] {
    const workspaceRows = rows.filter(visibleThread);
    const seenIds = new Set(workspaceRows.map(r => r.thread_id));
    const preserved: ThreadSummary[] = [];
    for (const [threadId, entry] of Array.from(locallyCreatedThreadsRef.current.entries())) {
      if (entry.seq > reqSeq) {
        if (!seenIds.has(threadId)) {
          const currentLocal = threadsRef.current.find(r => r.thread_id === threadId);
          preserved.push(currentLocal ?? entry.thread);
          seenIds.add(threadId);
        }
      } else {
        locallyCreatedThreadsRef.current.delete(threadId);
      }
    }
    const merged = preserved.length > 0 ? [...preserved, ...workspaceRows] : workspaceRows;
    setThreads(merged);
    return merged;
  }
  function forgetThread({ thread_id: id, origin_node_id }: ThreadDeletedNotification) {
    if (isThreadDeleted(id)) return false;
    const current = threadsRef.current.find(t => t.thread_id === id);
    const host = threadStorageNodeId(id, localNodeIdRef.current, current?.origin_node_id ?? origin_node_id);
    if (host !== origin_node_id) return false;
    deletedThreads.current.set(id, origin_node_id);
    threadMutationSeqRef.current++;
    locallyCreatedThreadsRef.current.delete(id);
    setThreads(threadsRef.current);
    deltaBufferByThreadRef.current.delete(id);
    firstDeltaSeenRef.current.delete(id);
    eventsRef.current = withoutThread(eventsRef.current, id);
    setEvents(eventsRef.current);
    for (const check of turnWaiters.current) check();
    clearTurnStarted(id);
    loadedQueueThreads.current.delete(id);
    queueVersion.current.delete(id);
    clearDeferredQueueError({ threadId: id });
    if (activeQueueThread.current === id) setActiveQueueThread("");
    setQueueByThread(rows => withoutThread(rows, id));
    setQueueLoadedByThread(rows => withoutThread(rows, id));
    inFlightContinuationOverlay.current?.delete(id);
    setContinuationsByThread(rows => withoutThread(rows, id));
    setRequests(rows => rows.filter(r => r.thread_id !== id));
    return true;
  }

  const [profiles, setProfiles] = useState<WorkerProfile[]>([]);
  const [quotaByNode, setQuotaByNode] = useState(new Map<string, NodeQuotaSummary>());
  const quotaVersion = useRef(new Map<string, number>());
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const projectsRef = useRef<ProjectSummary[]>([]);
  projectsRef.current = projects;
  const [mounts, setMounts] = useState<ProjectMount[]>([]);
  const [inboxAlerts, setInboxAlerts] = useState<ProposalItem[]>([]);
  const botProposals = useMemo(() => inboxAlerts.filter(p => !p.proposal_id.startsWith("ticket:")), [inboxAlerts]);
  const ticketProposals = useMemo(() => inboxAlerts.filter(p => p.proposal_id.startsWith("ticket:")), [inboxAlerts]);
  const proposalOverlay = useRef<Map<string, ProposalItem | null> | null>(null);
  const acceptingProposals = useRef<"all" | "tickets" | false>(false);
  const [upgradeResults, setUpgradeResults] = useState<Record<string, NodeSelfUpgradeResult>>({});
  const [upgradeErrors, setUpgradeErrors] = useState<Record<string, string>>({});
  const [upgradingNodeId, setUpgradingNodeId] = useState("");
  const [prefs, setPrefs] = useState<UiSurfacePreferences>();
  const [terminals, setTerminalsState] = useState<PtySessionSummary[]>([]);
  const terminalsRef = useRef<PtySessionSummary[]>([]);
  const ptyMutationSeqByNodeRef = useRef(new Map<string, number>());
  const spawnedPtysByNodeRef = useRef(new Map<string, Map<string, { session: PtySessionSummary; seq: number }>>());
  const exitedPtysByNodeRef = useRef(new Map<string, Map<string, { exit_code: number | null; seq: number }>>());
  const removedPtysByNodeRef = useRef(new Map<string, Map<string, number | "permanent">>());
  const isPtyRemoved = ({ origin_node_id, pty_id }: PtyRemovedNotification) =>
    removedPtysByNodeRef.current.get(origin_node_id)?.get(pty_id) === "permanent";

  function recordPtyRemoval({ origin_node_id, pty_id }: PtyRemovedNotification, permanent: boolean) {
    const seq = (ptyMutationSeqByNodeRef.current.get(origin_node_id) ?? 0) + 1;
    ptyMutationSeqByNodeRef.current.set(origin_node_id, seq);
    spawnedPtysByNodeRef.current.get(origin_node_id)?.delete(pty_id);
    exitedPtysByNodeRef.current.get(origin_node_id)?.delete(pty_id);
    let removed = removedPtysByNodeRef.current.get(origin_node_id);
    if (!removed) {
      removed = new Map();
      removedPtysByNodeRef.current.set(origin_node_id, removed);
    }
    removed.set(pty_id, permanent ? "permanent" : seq);
  }

  function forgetPty(event: PtyRemovedNotification) {
    if (isPtyRemoved(event)) return false;
    const current = terminalsRef.current.find(t => t.pty_id === event.pty_id && t.origin_node_id === event.origin_node_id);
    recordPtyRemoval(event, true);
    // Linked banners also need to update when the removal precedes the first list response.
    const next = current ? terminalsRef.current.filter(t => t !== current) : terminalsRef.current.slice();
    terminalsRef.current = next;
    setTerminalsState(next);
    return true;
  }

  const ptyListReqTokenByNodeRef = useRef(new Map<string, number>());
  const setTerminals = useCallback(
    (updater: PtySessionSummary[] | ((current: PtySessionSummary[]) => PtySessionSummary[])) => {
      const prev = terminalsRef.current;
      const rawNext = typeof updater === "function" ? updater(prev) : updater;
      if (rawNext === prev) return;
      const prevByKey = new Map(prev.map(t => [`${t.origin_node_id}\0${t.pty_id}`, t]));
      const nextKeys = new Set(rawNext.map(t => `${t.origin_node_id}\0${t.pty_id}`));
      let committed: PtySessionSummary[] | null = null;
      for (let i = 0; i < rawNext.length; i += 1) {
        const t = rawNext[i]!;
        const key = `${t.origin_node_id}\0${t.pty_id}`;
        const prevTerm = prevByKey.get(key);
        const recordedExit = exitedPtysByNodeRef.current.get(t.origin_node_id)?.get(t.pty_id);
        const prevExited = Boolean(prevTerm && (!prevTerm.running || prevTerm.exit_code !== null));
        let effective = t;
        if (t.running && t.exit_code === null && (recordedExit || prevExited)) {
          const exitCode = recordedExit ? recordedExit.exit_code : (prevTerm!.exit_code ?? null);
          effective = { ...t, running: false, exit_code: exitCode };
          if (!committed) committed = rawNext.slice();
          committed[i] = effective;
        } else if (
          (!t.running || t.exit_code !== null) &&
          t.exit_code === null &&
          recordedExit &&
          recordedExit.exit_code !== null
        ) {
          effective = { ...t, running: false, exit_code: recordedExit.exit_code };
          if (!committed) committed = rawNext.slice();
          committed[i] = effective;
        }
        if (!prevTerm) {
          const seq = (ptyMutationSeqByNodeRef.current.get(effective.origin_node_id) ?? 0) + 1;
          ptyMutationSeqByNodeRef.current.set(effective.origin_node_id, seq);
          let nodeMap = spawnedPtysByNodeRef.current.get(effective.origin_node_id);
          if (!nodeMap) {
            nodeMap = new Map();
            spawnedPtysByNodeRef.current.set(effective.origin_node_id, nodeMap);
          }
          nodeMap.set(effective.pty_id, { session: effective, seq });
          removedPtysByNodeRef.current.get(effective.origin_node_id)?.delete(effective.pty_id);
          if (!effective.running || effective.exit_code !== null) {
            let exitedMap = exitedPtysByNodeRef.current.get(effective.origin_node_id);
            if (!exitedMap) {
              exitedMap = new Map();
              exitedPtysByNodeRef.current.set(effective.origin_node_id, exitedMap);
            }
            exitedMap.set(effective.pty_id, { exit_code: effective.exit_code ?? null, seq });
          }
        } else if (prevTerm.running && (!effective.running || effective.exit_code !== null)) {
          const seq = (ptyMutationSeqByNodeRef.current.get(effective.origin_node_id) ?? 0) + 1;
          ptyMutationSeqByNodeRef.current.set(effective.origin_node_id, seq);
          let exitedMap = exitedPtysByNodeRef.current.get(effective.origin_node_id);
          if (!exitedMap) {
            exitedMap = new Map();
            exitedPtysByNodeRef.current.set(effective.origin_node_id, exitedMap);
          }
          exitedMap.set(effective.pty_id, { exit_code: effective.exit_code ?? null, seq });
          const nodeSpawned = spawnedPtysByNodeRef.current.get(effective.origin_node_id);
          const tracked = nodeSpawned?.get(effective.pty_id);
          if (tracked) {
            nodeSpawned!.set(effective.pty_id, {
              seq,
              session: { ...tracked.session, running: false, exit_code: effective.exit_code ?? null },
            });
          }
        }
      }
      for (const t of prev) {
        const key = `${t.origin_node_id}\0${t.pty_id}`;
        if (!nextKeys.has(key)) recordPtyRemoval(t, false);
      }
      const next = committed ?? rawNext;
      terminalsRef.current = next;
      setTerminalsState(next);
    },
    [],
  );
  const [threadsHydrated, setThreadsHydrated] = useState(false);
  const [mountsHydrated, setMountsHydrated] = useState(false);
  const [terminalsHydrated, setTerminalsHydrated] = useState(false);
  const [confirmedPtyNodes, setConfirmedPtyNodes] = useState<ReadonlySet<string>>(() => new Set());
  const [events, setEvents] = useState<Record<string, ThreadEvent[]>>({});
  const eventsRef = useRef<Record<string, ThreadEvent[]>>({});
  const turnWaiters = useRef(new Set<() => void>());

  function waitForTurnEvent(id: string, matches: (event: ThreadEvent) => boolean) {
    return new Promise<ThreadEvent | undefined>((resolve, reject) => {
      const timer = setTimeout(() => {
        turnWaiters.current.delete(check);
        reject(new Error("等待会话状态超时，请打开会话确认当前轮次"));
      }, 5000);
      function check() {
        const last = eventsRef.current[id]?.at(-1);
        const interrupted = isThreadDeleted(id) || stateRef.current !== "connected";
        if (!interrupted && (!last || !matches(last))) return;
        clearTimeout(timer);
        turnWaiters.current.delete(check);
        resolve(interrupted ? undefined : last);
      }
      turnWaiters.current.add(check);
      check();
    });
  }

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
  const [queueLoadedByThread, setQueueLoadedByThread] = useState<Record<string, boolean>>({});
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
  const [loadingCapabilities, setLoadingCapabilities] = useState(new Map<string, number>());
  const [snapshotsByNode, setSnapshotsByNode] = useState<Record<string, NodeSettingsSnapshot>>({});
  const loadingProfileNodes = useRef(new Set<string>());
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
  const [hosts, setHostsState] = useState<HostsListResult>();
  const latestHostsRef = useRef<HostsListResult | undefined>(undefined);
  function setHosts(
    next: HostsListResult | undefined | ((current: HostsListResult | undefined) => HostsListResult | undefined),
  ) {
    const resolved = typeof next === "function" ? next(latestHostsRef.current) : next;
    latestHostsRef.current = resolved;
    setHostsState(resolved);
  }
  const [bootstrap, setBootstrap] = useState<SshBootstrapByTarget>({});
  const [local, setLocal] = useState<{ node_id: string; display_name: string; bots_enabled?: boolean }>();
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
  const inFlightProjectOverlay = useRef<Map<string, ProjectOverlay> | null>(null);
  const inFlightMountOverlay = useRef<Map<string, MountOverlay> | null>(null);
  const inFlightProfileOverlay = useRef<Map<string, ProfileOverlay> | null>(null);
  const inFlightDeletedProjects = useRef<Set<string> | null>(null);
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

  function report(error: Error, showError: ErrorSetter = setError) {
    showError(/revision conflict/i.test(error.message) ? "配置版本冲突，请刷新设备设置后重试。" : error.message);
  }

  function updateQuota(quota: NodeQuotaSummary) {
    const id = quota.node_id;
    if (quota.budget.node_id !== id || quota.cooldowns.some(c => c.node_id !== id)) {
      throw new Error("配额明细与目标设备不匹配");
    }
    quotaVersion.current.set(id, (quotaVersion.current.get(id) ?? 0) + 1);
    setQuotaByNode(current => new Map(current).set(id, quota));
  }

  function applyQueueUpdate(notification: QueueUpdatedNotification) {
    const id = notification.thread_id;
    if (isThreadDeleted(id)) return;
    loadedQueueThreads.current.add(id);
    queueVersion.current.set(id, (queueVersion.current.get(id) ?? 0) + 1);
    clearDeferredQueueError({ threadId: id });
    setQueueByThread(current => ({ ...current, [id]: normalizeQueueItems(notification.items) }));
    setQueueLoadedByThread(current => (current[id] ? current : { ...current, [id]: true }));
  }

  function markThreadQueueConfirmedEmpty(thread_id: string) {
    if (isThreadDeleted(thread_id)) return;
    loadedQueueThreads.current.add(thread_id);
    setQueueByThread(current => (thread_id in current ? current : { ...current, [thread_id]: [] }));
    setQueueLoadedByThread(current => (current[thread_id] ? current : { ...current, [thread_id]: true }));
  }

  function upsertContinuationState(record: TurnContinuationRecord) {
    if (isThreadDeleted(record.thread_id)) return;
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
        if (incoming.some(event => event.event_kind === "model_changed")) {
          const change = merged.findLast(event => event.event_kind === "model_changed");
          const adapter = change && modelChangeAdapter(change);
          if (change && adapter) syncThreadModel({ thread_id: tid, adapter, last_seq: change.seq });
        }
      }
    }
    if (next) {
      eventsRef.current = next;
      setEvents(next);
      for (const check of turnWaiters.current) check();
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
    if (isThreadDeleted(tid)) return;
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
      if (isThreadDeleted(item.thread_id)) return;
      flushPendingThreadEvents(item.thread_id);
      const { kind: _kind, ...request } = item;
      inboxVersion.current++;
      setRequests(rows => [...rows.filter(r => r.request_id !== request.request_id), request]);
      notifyNew(request);
      return;
    }
    applyProposal(item, true);
  }

  function applyProposal(item: InboxItem, pending: boolean) {
    if (!isProposal(item) || !acceptingProposals.current) return;
    const id = item.proposal_id;
    if (acceptingProposals.current === "tickets" && !id.startsWith("ticket:")) return;
    proposalOverlay.current?.set(id, pending ? item : null);
    setInboxAlerts(rows => {
      const rest = rows.filter(row => row.proposal_id !== id);
      return pending ? [...rest, item] : rest;
    });
  }

  const [tickets, setTickets] = useState<TicketRecord[]>([]);
  const [ticketError, setTicketError] = useState("");
  const [ticketSync, setTicketSync] = useState(0);
  const [ticketOffset, setTicketOffset] = useState<number>();
  const [loadingTickets, setLoadingTickets] = useState(false);
  const ticketVersion = useRef(0);
  const ticketOverlay = useRef<Map<string, TicketRecord> | null>(null);
  function refreshTickets() {
    ticketVersion.current++;
    setTicketSync(n => n + 1);
  }
  function applyTicket(row: TicketRecord) {
    const id = row.ticket_id;
    const pending = ticketOverlay.current;
    if (pending && (pending.get(id)?.revision ?? -1) < row.revision) pending.set(id, row);
    setTickets(rows => {
      const old = rows.find(t => t.ticket_id === id);
      if (old && (old.host_node_id !== row.host_node_id || old.revision >= row.revision)) return rows;
      const rest = rows.filter(t => t.ticket_id !== id);
      return row.deleted ? rest : [row, ...rest];
    });
  }

  const roomEvents = useRef<Pick<ClientOptions, "onGroupUpdated" | "onGroupResync" | "onGroupMessageReceived">>({});
  const planningEvents = useRef<Pick<ClientOptions, "onGroupGoalUpdated" | "onBotRoutineUpdated" | "onGroupResync">>({});
  const [client] = useState(() => new HitchRpcClient(socketUrl(), {
    onTicketUpdated: ({ snapshot, host_node_id, ticket_id, revision, host_seq }) => {
      if (snapshot.host_node_id === host_node_id && snapshot.ticket_id === ticket_id &&
        snapshot.revision === revision && snapshot.host_seq === host_seq) applyTicket(snapshot);
    },
    onTicketResync: refreshTickets,
    onGroupUpdated: room => roomEvents.current.onGroupUpdated?.(room),
    onGroupGoalUpdated: change => planningEvents.current.onGroupGoalUpdated?.(change),
    onBotRoutineUpdated: change => planningEvents.current.onBotRoutineUpdated?.(change),
    onGroupResync: () => {
      roomEvents.current.onGroupResync?.();
      planningEvents.current.onGroupResync?.();
    },
    onGroupMessageReceived: message => roomEvents.current.onGroupMessageReceived?.(message),
    socketFactory,
    onStateChange(nextState) {
      const prevState = stateRef.current;
      stateRef.current = nextState;
      if (nextState !== "connected") {
        ticketVersion.current++;
        planningEvents.current = {};
        flushPendingThreadEvents();
        for (const check of turnWaiters.current) check();
        deferredQueueErrorRef.current = null;
        localNodeIdRef.current = null;
        localNodeEpochRef.current = 0;
        pendingLocalCapabilitiesRef.current = null;
        inFlightForceCapabilitiesVersion.current.clear();
        setLoadingCapabilities(new Map());
        loadingProfileNodes.current.clear();
        setSnapshotsByNode({});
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
    onProposalUpdated: ({ item, status }) => applyProposal(item, status === "pending"),
    onSshBootstrapProgress({ target_id, stage, detail }) {
      setBootstrap(current => current[target_id]?.inFlight
        ? { ...current, [target_id]: { inFlight: true, stage, detail } } : current);
    },
    onInboxUpdated(pending) {
      pending = pending.filter(req => !isThreadDeleted(req.thread_id));
      for (const req of pending) flushPendingThreadEvents(req.thread_id);
      inboxVersion.current++;
      setRequests(pending);
      pending.forEach(notifyNew);
      pendingIds.current = new Set(pending.map(request => request.request_id));
    },
    onPermissionRequested(request) {
      if (isThreadDeleted(request.thread_id)) return;
      flushPendingThreadEvents(request.thread_id);
      inboxVersion.current++;
      setRequests(rows => [...rows.filter(r => r.request_id !== request.request_id), request]);
      notifyNew(request);
    },
    onThreadEvent: handleIncomingThreadEvent,
  }));

  async function run(action: () => Promise<unknown>, revisioned = false, showError: ErrorSetter = setError) {
    showError("");
    beginBusy();
    try {
      await action();
      return true;
    } catch (error) {
      if (revisioned && (error as { code?: number }).code === 409) showError("配置版本冲突，请刷新设备设置后重试。");
      else report(error as Error, showError);
      return false;
    } finally {
      endBusy();
    }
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

  function upsertProject(params: ProjectUpsertParams, showError?: ErrorSetter) {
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
    }, false, showError);
  }

  function deleteProject(project_id: string) {
    return run(async () => {
      const result = await client.projectDelete({ project_id });
      if (!result.deleted) throw new Error("工程删除失败，请刷新后重试");
      inFlightDeletedProjects.current?.add(project_id);
      inFlightProjectOverlay.current?.set(project_id, { deleted: true });
      setProjects(rows => rows.filter(p => p.project_id !== project_id));
      setMounts(rows => rows.filter(m => m.project_id !== project_id));
    });
  }

  function upsertMount(params: MountUpsertParams, showError?: ErrorSetter) {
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
    }, false, showError);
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
    if (client.state !== "connected" || isThreadDeleted(thread_id)) return;
    loadedQueueThreads.current.add(thread_id);
    const version = (queueVersion.current.get(thread_id) ?? 0) + 1;
    queueVersion.current.set(thread_id, version);
    setQueueLoadedByThread(current =>
      current[thread_id] ? { ...current, [thread_id]: false } : current,
    );
    clearDeferredQueueError({ threadId: thread_id });
    try {
      const result = await client.threadQueueList({ thread_id });
      if (signal?.aborted) return;
      if (queueVersion.current.get(thread_id) === version) {
        clearDeferredQueueError({ threadId: thread_id });
        setQueueByThread(current => ({ ...current, [thread_id]: normalizeQueueItems(result.items) }));
        setQueueLoadedByThread(current => (current[thread_id] ? current : { ...current, [thread_id]: true }));
      }
    } catch (err) {
      if (signal?.aborted) return;
      if (queueVersion.current.get(thread_id) !== version) return;
      setQueueLoadedByThread(current =>
        current[thread_id] ? { ...current, [thread_id]: false } : current,
      );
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
      if (isThreadDeleted(id)) return;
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
      if (isThreadDeleted(id)) return;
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
      if (isThreadDeleted(id)) return;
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

  async function nodeSkills(action: "status" | "install" | "uninstall") {
    if (!settings || settingsIdRef.current !== settings.node_id) throw new Error("请先选择设备");
    const target_node_id = settings.node_id;
    if (action === "status") return client.nodeSkillsStatus({ target_node_id });
    const params = { target_node_id, expected_revision: settings.config_revision, targets: settings.external_skill_sync.targets };
    return action === "install" ? client.nodeSkillsInstall(params) : client.nodeSkillsUninstall(params);
  }

  function updateSettings(node: NodeSettingsSnapshot, config?: BuiltinPiProvidersSnapshot) {
    setSnapshotsByNode(current => ({ ...current, [node.node_id]: node }));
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
          ...(prev.reasoning_efforts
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

    const existingEntries = Object.hasOwn(capabilitiesByNodeRef.current, nodeId) ? capabilitiesByNodeRef.current[nodeId]! : [];
    const existingDegraded = Object.hasOwn(degradedCapabilitiesByNodeRef.current, nodeId) ? degradedCapabilitiesByNodeRef.current[nodeId]! : [];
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
    if (
      existingDegraded.length !== nextDegraded.length ||
      existingDegraded.some((slot, idx) => slot !== nextDegraded[idx])
    ) {
      degradedCapabilitiesByNodeRef.current = {
        ...degradedCapabilitiesByNodeRef.current,
        [nodeId]: nextDegraded,
      };
      setDegradedCapabilitiesByNode(current => {
        const prev = Object.hasOwn(current, nodeId) ? current[nodeId]! : [];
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
    setLoadingCapabilities(current => new Map(current).set(nodeId, version));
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
      setLoadingCapabilities(current => {
        if (current.get(nodeId) !== version) return current;
        const next = new Map(current);
        next.delete(nodeId);
        return next;
      });
      if (force && inFlightForceCapabilitiesVersion.current.get(nodeId) === version) {
        inFlightForceCapabilitiesVersion.current.delete(nodeId);
      }
    }
  }

  async function loadProfileNode(nodeId: string) {
    if (client.state !== "connected") return;
    void loadNodeCapabilities(nodeId);
    if (Object.hasOwn(snapshotsByNode, nodeId) || loadingProfileNodes.current.has(nodeId)) return;
    const epoch = reconnectEpochRef.current;
    loadingProfileNodes.current.add(nodeId);
    try {
      const node = await client.nodeSettingsGet({ target_node_id: nodeId });
      if (epoch !== reconnectEpochRef.current || stateRef.current !== "connected") return;
      if (node.node_id !== nodeId) throw new Error("设备快照与请求目标不匹配");
      // A settings read or save may have already supplied a newer snapshot.
      setSnapshotsByNode(current => Object.hasOwn(current, nodeId) ? current : { ...current, [nodeId]: node });
    } catch (error) {
      if (epoch === reconnectEpochRef.current && stateRef.current === "connected") report(error as Error);
    } finally {
      if (epoch === reconnectEpochRef.current) loadingProfileNodes.current.delete(nodeId);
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
        } else {
          setSnapshotsByNode(current => ({ ...current, [node.node_id]: node }));
        }
        return true;
      },
    };
  }

  async function loadNode(id: string, signal?: AbortSignal) {
    const prepared = await prepareNodeLoad(id, signal);
    return prepared.commit();
  }

  async function runHostsRefresh(failureNotice?: string): Promise<HostsListResult | null> {
    const version = ++hostVersion.current;
    try {
      const result = await client.hostsList();
      if (version === hostVersion.current) {
        setHosts(result);
        setError(current => (isHostsRefreshNotice(current) ? "" : current));
        return result;
      }
      return null;
    } catch (cause) {
      if (version !== hostVersion.current) return null;
      if (failureNotice) {
        setError(failureNotice);
        return null;
      }
      throw cause;
    }
  }

  async function refreshHosts(): Promise<HostsListResult | null> {
    return runHostsRefresh();
  }

  async function refreshHostsAfterWrite(notice = HOSTS_REFRESH_FAILED_NOTICE): Promise<HostsListResult | null> {
    return runHostsRefresh(notice);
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
    const pending = (await client.inboxList()).filter(req => !isThreadDeleted(req.thread_id));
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
    return client.onPtyExited(({ origin_node_id, pty_id, exit_code, reason }) => {
      if (reason === "disconnected" || isPtyRemoved({ origin_node_id, pty_id })) return;
      const seq = (ptyMutationSeqByNodeRef.current.get(origin_node_id) ?? 0) + 1;
      ptyMutationSeqByNodeRef.current.set(origin_node_id, seq);
      let exitedMap = exitedPtysByNodeRef.current.get(origin_node_id);
      if (!exitedMap) {
        exitedMap = new Map();
        exitedPtysByNodeRef.current.set(origin_node_id, exitedMap);
      }
      exitedMap.set(pty_id, { exit_code, seq });
      const nodeSpawned = spawnedPtysByNodeRef.current.get(origin_node_id);
      const tracked = nodeSpawned?.get(pty_id);
      if (tracked) {
        nodeSpawned!.set(pty_id, { seq, session: { ...tracked.session, running: false, exit_code } });
      }
      const next = terminalsRef.current.map(t =>
        t.origin_node_id === origin_node_id && t.pty_id === pty_id
          ? { ...t, running: false, exit_code }
          : t,
      );
      terminalsRef.current = next;
      setTerminalsState(next);
    });
  }, [client]);

  useEffect(() => {
    if (state !== "connected") {
      setQueueLoadedByThread({});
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
    const projectOverlay = new Map<string, ProjectOverlay>();
    const mountOverlay = new Map<string, MountOverlay>();
    const profileOverlay = new Map<string, ProfileOverlay>();
    const deletedProjects = new Set<string>();
    const continuationOverlay = new Map<string, TurnContinuationRecord>();
    inFlightProjectOverlay.current = projectOverlay;
    inFlightMountOverlay.current = mountOverlay;
    inFlightProfileOverlay.current = profileOverlay;
    inFlightDeletedProjects.current = deletedProjects;
    inFlightContinuationOverlay.current = continuationOverlay;

    let reconnectingLists = true;
    function releaseListOverlays() {
      if (inFlightProjectOverlay.current === projectOverlay) inFlightProjectOverlay.current = null;
      if (inFlightMountOverlay.current === mountOverlay) inFlightMountOverlay.current = null;
      if (reconnectingLists && !controller.signal.aborted) return;
      if (inFlightDeletedProjects.current === deletedProjects) inFlightDeletedProjects.current = null;
    }

    function releaseOverlays() {
      reconnectingLists = false;
      releaseListOverlays();
      if (inFlightProfileOverlay.current === profileOverlay) inFlightProfileOverlay.current = null;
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
    function loadWorkspaceLists() {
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
          setMountsHydrated(true);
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
        const backgroundTasks: Promise<void>[] = [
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
          ...inactiveQueueThreadIds.map(tid =>
            safeBackground(loadThreadQueue(tid, controller.signal, { silentIfInactive: true })),
          ),
          safeBackground(client.turnContinuationList().then(({ continuations }) => {
            if (controller.signal.aborted) return;
            const map = new Map<string, TurnContinuationRecord>();
            for (const record of continuations) {
              if (isThreadDeleted(record.thread_id)) continue;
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
          ...loadWorkspaceLists(),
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
        const threadReqSeq = threadMutationSeqRef.current;
        const threadListTask = client.threadList().then(
          rows => {
            if (controller.signal.aborted) return;
            if (threadVersion !== listVersion) return;
            const workspaceRows = mergeThreadListSnapshot(rows, threadReqSeq);
            setThreadsHydrated(true);
            settleThreadList(workspaceRows);
            updateTurnClock(current => {
              let changed = false;
              const next = { ...current };
              for (const row of workspaceRows) {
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
  const botsEnabled = local?.bots_enabled === true;
  const ticketsReady = state === "connected" && localNodeEpochRef.current === reconnectEpoch && !!local;
  const botsReady = botsEnabled && ticketsReady;
  const ticketOnline = (id: string) => ticketsReady && !!id && online.some(n => n.id === id);

  async function requireTicketHost(id: string) {
    if (!ticketOnline(id) || client.state !== "connected") throw new Error("宿主离线 · 只读镜像");
    if (id !== local?.node_id) {
      const confirmed = await refreshHosts();
      if (!confirmed || !hostOnline(confirmed, id) || reconnectEpochRef.current !== reconnectEpoch)
        throw new Error("宿主离线或状态未确认，请刷新后重试。");
    }
  }

  useEffect(() => {
    if (!ticketsReady) {
      setLoadingTickets(false);
      return;
    }
    const version = ++ticketVersion.current;
    const overlay = new Map<string, TicketRecord>();
    ticketOverlay.current = overlay;
    const current = () => version === ticketVersion.current;
    setLoadingTickets(true);
    void readTickets(client, {}, current, ticketPage).then(async ({ rows, next }) => {
      // The badge and Inbox must include assignments and decisions beyond the visible page.
      if (next && current()) {
        const filters: TicketListParams[] = [{ assignee_id: local.node_id }, { status: "in_review" }, { status: "blocked" }];
        const pending = await Promise.all(filters.map(filter => readTickets(client, filter, current)));
        rows = mergeTickets(rows, pending.flatMap(p => p.rows));
      }
      if (!current()) return;
      const ids = new Set(rows.map(t => t.ticket_id));
      setTickets(previous => mergeTickets(rows, [...previous.filter(t => ids.has(t.ticket_id)), ...overlay.values()]));
      setTicketOffset(next);
      setTicketError("");
    }).catch(error => {
      if (current()) setTicketError(String(error));
    }).finally(() => {
      if (current()) setLoadingTickets(false);
      if (ticketOverlay.current === overlay) ticketOverlay.current = null;
    });
    return () => { ticketVersion.current++; ticketOverlay.current = null; };
  }, [client, reconnectEpoch, ticketsReady, ticketSync]);

  async function loadMoreTickets(all = false) {
    if (!ticketsReady || !ticketOffset || loadingTickets) return;
    const version = ticketVersion.current;
    const current = () => version === ticketVersion.current;
    setLoadingTickets(true);
    try {
      const page = await readTickets(client, { offset: ticketOffset }, current, all ? Infinity : ticketPage);
      if (!current()) return;
      setTickets(old => mergeTickets(old, page.rows));
      setTicketOffset(page.next);
      setTicketError("");
    } catch (cause) {
      if (current()) setTicketError(String(cause));
    } finally {
      if (current()) setLoadingTickets(false);
    }
  }

  const localGate = tickets.some(t => t.host_node_id === local?.node_id && !!t.active_proposal_id);
  const proposalsReady = botsReady || (ticketsReady && localGate);
  const catalog = useBots(client, botsEnabled, botsReady, refreshHosts, () => latestHostsRef.current);

  useEffect(() => {
    if (!proposalsReady) {
      setInboxAlerts([]);
      return;
    }
    const overlay = new Map<string, ProposalItem | null>();
    acceptingProposals.current = botsReady ? "all" : "tickets";
    proposalOverlay.current = overlay;
    void client.inboxListProposals().then(items => {
      if (proposalOverlay.current !== overlay) return;
      const pending = items.filter(isProposal).filter(item => botsReady || item.proposal_id.startsWith("ticket:"));
      setInboxAlerts([...pending.filter(item => !overlay.has(item.proposal_id)),
        ...Array.from(overlay.values()).filter(item => item !== null)]);
    }).catch(error => { if (proposalOverlay.current === overlay) report(error); })
      .finally(() => { if (proposalOverlay.current === overlay) proposalOverlay.current = null; });
    return () => {
      acceptingProposals.current = false;
      proposalOverlay.current = null;
    };
  }, [client, botsReady, proposalsReady, reconnectEpoch, ticketSync]);

  async function resolveProposal(params: InboxResolveProposalParams) {
    const item = inboxAlerts.find(row => row.proposal_id === params.proposal_id);
    if (!item || !proposalsReady || (!botsReady && !item.proposal_id.startsWith("ticket:"))) return;
    const reply = await client.inboxResolveProposal(params);
    if (reconnectEpoch !== reconnectEpochRef.current) return;
    if (reply.status !== "pending") applyProposal(item, false);
    if (item.proposal_id.startsWith("ticket:")) refreshTickets();
    else if (reply.status === "approved") void catalog.refreshBots();
  }
  useEffect(() => {
    if (state !== "connected") {
      setThreadsHydrated(false);
      setMountsHydrated(false);
      setTerminalsHydrated(false);
      setConfirmedPtyNodes(new Set());
      threadMutationSeqRef.current = 0;
      locallyCreatedThreadsRef.current.clear();
      ptyMutationSeqByNodeRef.current.clear();
      spawnedPtysByNodeRef.current.clear();
      exitedPtysByNodeRef.current.clear();
      for (const removals of removedPtysByNodeRef.current.values()) {
        for (const [id, seq] of removals) if (seq !== "permanent") removals.delete(id);
      }
      ptyListReqTokenByNodeRef.current.clear();
      return;
    }
    let active = true;
    const onlineIds = devices.filter(d => d.online).map(d => d.id);
    if (onlineIds.length === 0) return;
    let remaining = onlineIds.length;
    for (const id of onlineIds) {
      const reqSeq = ptyMutationSeqByNodeRef.current.get(id) ?? 0;
      const reqToken = (ptyListReqTokenByNodeRef.current.get(id) ?? 0) + 1;
      ptyListReqTokenByNodeRef.current.set(id, reqToken);
      client.ptyList({ target_node_id: id }).then(
        sessions => {
          if (!active) return;
          if (ptyListReqTokenByNodeRef.current.get(id) !== reqToken) return;
          const removedMap = removedPtysByNodeRef.current.get(id);
          const spawnedMap = spawnedPtysByNodeRef.current.get(id);
          const exitedMap = exitedPtysByNodeRef.current.get(id);
          const existingById = new Map(
            terminalsRef.current.filter(t => t.origin_node_id === id).map(t => [t.pty_id, t]),
          );
          const filteredSessions = (
            removedMap
              ? sessions.filter(s => {
                  const removedAt = removedMap.get(s.pty_id);
                  return removedAt === undefined || (removedAt !== "permanent" && removedAt <= reqSeq);
                })
              : sessions
          ).map(s => {
            const exitedEntry = exitedMap?.get(s.pty_id);
            const existing = existingById.get(s.pty_id);
            const locallyTerminal = Boolean(existing && (!existing.running || existing.exit_code !== null));
            if (exitedEntry && (exitedEntry.seq > reqSeq || s.running)) {
              return { ...s, running: false, exit_code: exitedEntry.exit_code };
            }
            if (locallyTerminal && s.running) {
              return { ...s, running: false, exit_code: existing!.exit_code ?? s.exit_code };
            }
            return s;
          });
          const seenIds = new Set(filteredSessions.map(s => s.pty_id));
          const newerSpawned: PtySessionSummary[] = [];
          if (spawnedMap) {
            for (const [ptyId, entry] of Array.from(spawnedMap.entries())) {
              if (entry.seq > reqSeq) {
                if (!seenIds.has(ptyId)) {
                  const exitedEntry = exitedMap?.get(ptyId);
                  newerSpawned.push(
                    exitedEntry
                      ? { ...entry.session, running: false, exit_code: exitedEntry.exit_code }
                      : entry.session,
                  );
                  seenIds.add(ptyId);
                }
              } else {
                spawnedMap.delete(ptyId);
              }
            }
          }
          if (removedMap) {
            for (const [ptyId, removedAt] of Array.from(removedMap.entries())) {
              if (removedAt !== "permanent" && removedAt <= reqSeq) removedMap.delete(ptyId);
            }
          }
          if (exitedMap) {
            const sessionById = new Map(sessions.map(s => [s.pty_id, s]));
            for (const [ptyId, entry] of Array.from(exitedMap.entries())) {
              const serverSession = sessionById.get(ptyId);
              if (entry.seq <= reqSeq && (!serverSession || !serverSession.running)) {
                exitedMap.delete(ptyId);
              }
            }
          }
          const mergedForNode = [...newerSpawned, ...filteredSessions];
          const nextTerminals = [
            ...terminalsRef.current.filter(t => t.origin_node_id !== id),
            ...mergedForNode,
          ];
          terminalsRef.current = nextTerminals;
          setTerminalsState(nextTerminals);
          setConfirmedPtyNodes(prev => {
            if (prev.has(id)) return prev;
            const next = new Set(prev);
            next.add(id);
            return next;
          });
          remaining -= 1;
          if (remaining === 0) setTerminalsHydrated(true);
        },
        error => {
          if (!active) return;
          report(error);
          remaining -= 1;
          if (remaining === 0) setTerminalsHydrated(true);
        },
      );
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
    projects, mounts,
    upsertProject, deleteProject, upsertMount, deleteMount,
    forgetThread, isThreadDeleted, forgetPty, isPtyRemoved, getLocalNodeId: () => localNodeIdRef.current,
    threads, setThreads, syncThreadModel, getThreadsSnapshot: () => threadsRef.current,
    getThreadMutationSeq: () => threadMutationSeqRef.current, recordCreatedThread, mergeThreadListSnapshot,
    getThreadListEpoch: () => threadListEpochRef.current, waitForThreadList,
    events, flushPendingThreadEvents, waitForTurnEvent,
    getThreadEventsSnapshot: (threadId: string) => eventsRef.current[threadId] ?? [],
    turnStartedAtMsByThread, turnClockByThread,
    getTurnClockSnapshot, sendPrompt, clearTurnStarted,
    queueByThread, queueLoadedByThread, loadThreadQueue, markThreadQueueConfirmedEmpty, setActiveQueueThread, clearDeferredQueueError, reconnectEpoch,
    enqueueThreadMessage, editThreadQueueItem, removeThreadQueueItem,
    continuationsByThread, cancelTurnContinuation,
    tickets, ticketOffset, loadingTickets, loadMoreTickets, ticketsReady, ticketOnline, requireTicketHost, ticketSync, refreshTickets, ticketError, applyTicket,
    ticketProposals,
    ...catalog, roomEvents, planningEvents, requests, inboxAlerts: botProposals, refreshInbox, resolvePermission, resolveProposal, pendingApprovalIds,
    prefs, setPrefs, terminals, setTerminals,
    threadsHydrated, mountsHydrated, terminalsHydrated, confirmedPtyNodes,
    snapshot, loadNode, prepareNodeLoad, setDesiredNode, getCommittedNodeId, nodes, online, local, hosts, getLatestHosts: () => latestHostsRef.current, refreshHosts,
    setSshTransport, configureRelay, inviteRelay, pairRelay, revokeRelay,
    bootstrap, connect,
    settings, settingsId, providers, setProviders, updateProviders, selectSettings, updateSettings, nodeSkills, applyAgentProbes,
    capabilitiesByNode, degradedCapabilitiesByNode, clearDegradedCapabilities, loadNodeCapabilities, getCapabilitiesConfigSig,
    loadingCapabilities, snapshotsByNode, loadProfileNode,
    selfUpgrade, upgradeResults, upgradeErrors, upgradingNodeId,
  };
}
