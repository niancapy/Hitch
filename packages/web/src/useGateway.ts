import { useEffect, useMemo, useRef, useState } from "react";
import { isTauriDesktop, notifyInbox } from "@hitch/desktop";
import { isRollback, projectVisibleEvents, type Device, type InboxAlertItem, type SshBootstrapByTarget } from "@hitch/ui-core";
import {
  HitchRpcClient, type BuiltinPiProvidersSnapshot, type HostsListResult, type ClientOptions, type ConnectionState,
  type NodeSettingsSnapshot, type PermissionRequest, type ThreadEvent, type ThreadSummary,
  type PtySessionSummary, type UiSurfacePreferences, type AdapterKind, type WorkerProfile, type NodeQuotaSummary,
  type ArenaSession, type ArenaAdoptResult, type ArenaDiscardResult, type ArenaCreateParams, type ArenaAdoptParams,
  type ProjectSummary, type ProjectMount, type BoardIssue, type BoardComment, type RunArtifact,
  type BotRecord, type ProjectTakeover, type InboxItem, type BoardUpdateEvent,
  type ProjectUpsertParams, type MountUpsertParams, type BoardIssueCreateParams, type BoardIssueUpdateParams,
  type BoardIssueMoveParams, type BoardIssueMoveResult, type BoardCommentAddParams, type VerifyGateReceipt,
  type BotUpsertParams, type BotMindDocuments, type BotMindUpdateParams, type TakeoverBindParams,
  type NodeSelfUpgradeParams, type NodeSelfUpgradeResult, type TraceWaterfall, type TraceWaterfallParams,
  type MeshResourceDashboard,
} from "@hitch/protocol";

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
  return `${item.kind}:${item.issue_id}`;
}

function mergeComments(existing: BoardComment[], incoming: BoardComment[]) {
  const byId = new Map(existing.map(c => [c.comment_id, c]));
  for (const comment of incoming) byId.set(comment.comment_id, comment);
  return Array.from(byId.values()).sort((a, b) => a.created_at_ms - b.created_at_ms);
}

export function useGateway(socketFactory?: ClientOptions["socketFactory"], onBackgroundPermission = notifyDesktop) {
  const [state, setState] = useState<ConnectionState>("disconnected");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [profiles, setProfiles] = useState<WorkerProfile[]>([]);
  const [quotaByNode, setQuotaByNode] = useState(new Map<string, NodeQuotaSummary>());
  const quotaVersion = useRef(new Map<string, number>());
  const [arenas, setArenas] = useState<ArenaSession[]>([]);
  const [arenaResults, setArenaResults] = useState<Record<string, ArenaAdoptResult | ArenaDiscardResult>>({});
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [mounts, setMounts] = useState<ProjectMount[]>([]);
  const [issues, setIssues] = useState<BoardIssue[]>([]);
  const [commentsByIssue, setCommentsByIssue] = useState<Record<string, BoardComment[]>>({});
  const [artifactsByIssue, setArtifactsByIssue] = useState<Record<string, RunArtifact[]>>({});
  const [bots, setBots] = useState<BotRecord[]>([]);
  const [takeovers, setTakeovers] = useState<ProjectTakeover[]>([]);
  const [inboxAlerts, setInboxAlerts] = useState<InboxAlertItem[]>([]);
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
  const [requests, setRequests] = useState<PermissionRequest[]>([]);
  const [snapshot, setSnapshot] = useState<NodeSettingsSnapshot>();
  const [settings, setSettings] = useState<NodeSettingsSnapshot>();
  const [providers, setProviders] = useState<BuiltinPiProvidersSnapshot>();
  const [settingsId, setSettingsId] = useState("");
  const [metadata, setMetadata] = useState(() => new Map<string, Pick<Device, "os" | "version">>());
  const selection = useRef(0);
  const [hosts, setHosts] = useState<HostsListResult>();
  const [bootstrap, setBootstrap] = useState<SshBootstrapByTarget>({});
  const [local, setLocal] = useState<{ node_id: string; display_name: string }>();
  const inboxVersion = useRef(0);
  const pendingIds = useRef(new Set<string>());
  const notify = useRef(onBackgroundPermission);
  useEffect(() => { notify.current = onBackgroundPermission; }, [onBackgroundPermission]);
  const target = useRef("");
  const hostVersion = useRef(0);
  const boardVersion = useRef(0);
  const botVersion = useRef(0);
  const takeoverVersion = useRef(0);

  function notifyNew(request: PermissionRequest) {
    if (pendingIds.current.has(request.request_id)) return;
    pendingIds.current.add(request.request_id);
    if (document.hidden || !document.hasFocus()) notify.current(request);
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

  function updateArena(arena: ArenaSession) {
    setArenas(rows => {
      const previous = rows.find(a => a.arena_id === arena.arena_id);
      if (!previous) return [...rows, arena];
      if (previous.updated_at_ms > arena.updated_at_ms) return rows;
      return rows.map(a => a === previous ? arena : a);
    });
  }

  function reconcileIssueAlerts(issue: BoardIssue) {
    setInboxAlerts(current => current.filter(item => {
      if (item.issue_id !== issue.issue_id) return true;
      if (issue.deleted) return false;
      if (item.kind === "loop_halted" && issue.column_state !== "blocked") return false;
      if (item.kind === "review_ready" && issue.column_state !== "in_review") return false;
      return true;
    }));
  }

  function upsertIssueState(issue: BoardIssue) {
    boardVersion.current++;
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
    botVersion.current++;
    setBots(rows => {
      if (bot.deleted) return rows.filter(b => b.bot_id !== bot.bot_id);
      const exists = rows.some(b => b.bot_id === bot.bot_id);
      return exists ? rows.map(b => b.bot_id === bot.bot_id ? bot : b) : [...rows, bot];
    });
  }

  function upsertTakeoverState(takeover: ProjectTakeover) {
    takeoverVersion.current++;
    setTakeovers(rows => {
      const exists = rows.some(t => t.takeover_id === takeover.takeover_id);
      return exists ? rows.map(t => t.takeover_id === takeover.takeover_id ? takeover : t) : [...rows, takeover];
    });
  }

  function applyInboxItem(item: InboxItem) {
    if (item.kind === "permission") {
      const { kind: _kind, ...request } = item;
      inboxVersion.current++;
      setRequests(rows => [...rows.filter(r => r.request_id !== request.request_id), request]);
      notifyNew(request);
      return;
    }
    const key = alertKey(item);
    setInboxAlerts(rows => [item, ...rows.filter(existing => alertKey(existing) !== key)]);
  }

  const [client] = useState(() => new HitchRpcClient(socketUrl(), {
    socketFactory,
    onStateChange: setState,
    onError: report,
    onQuotaUpdated(quota) {
      try { updateQuota(quota); } catch (error) { report(error as Error); }
    },
    onArenaUpdated: updateArena,
    onBoardUpdated: applyBoardUpdate,
    onBotUpdated: upsertBotState,
    onTakeoverUpdated: upsertTakeoverState,
    onInboxItem: applyInboxItem,
    onSshBootstrapProgress({ target_id, stage, detail }) {
      setBootstrap(current => current[target_id]?.inFlight
        ? { ...current, [target_id]: { inFlight: true, stage, detail } } : current);
    },
    onInboxUpdated(pending) {
      inboxVersion.current++;
      setRequests(pending);
      pending.forEach(notifyNew);
      pendingIds.current = new Set(pending.map(request => request.request_id));
    },
    onPermissionRequested(request) {
      inboxVersion.current++;
      setRequests(rows => [...rows.filter(r => r.request_id !== request.request_id), request]);
      notifyNew(request);
    },
    onThreadEvent(event) {
      const id = event.thread_id;
      setEvents(current => {
        const history = [...(current[id] ?? []), event];
        // The client already orders replay and live events by sequence.
        return { ...current, [id]: isRollback(event) ? projectVisibleEvents(history) : history };
      });
    },
  }));

  async function run(action: () => Promise<void>, revisioned = false) {
    setError("");
    setBusy(true);
    try {
      await action();
      return true;
    } catch (error) {
      if (revisioned && (error as { code?: number }).code === 409) setError("配置版本冲突，请刷新设备设置后重试。");
      else report(error as Error);
      return false;
    } finally {
      setBusy(false);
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
    setBusy(true);
    try {
      const result = await client.nodeSelfUpgrade(params);
      const resultNode = result.node_id || nodeKey;
      setUpgradeResults(current => ({ ...current, [nodeKey]: result, [resultNode]: result }));
      if (result.outcome === "promoted") {
        void readNode(resultNode).then(({ node, config }) => {
          if (settingsId === resultNode) updateSettings(node, config);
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
      setBusy(false);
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
      setProfiles(rows => [saved, ...rows.filter(p => p.profile_id !== saved.profile_id)]);
    });
  }

  function deleteProfile(profile_id: string) {
    return run(async () => {
      const result = await client.profileDelete({ profile_id });
      if (!result.deleted) throw new Error("工种删除失败，请刷新后重试");
      setProfiles(rows => rows.filter(p => p.profile_id !== profile_id));
    });
  }

  async function createArena(params: ArenaCreateParams) {
    let created: ArenaSession | undefined;
    await run(async () => {
      created = await client.arenaCreate(params);
      updateArena(created);
    });
    return created;
  }

  function adopt(params: ArenaAdoptParams) {
    return run(async () => {
      const result = await client.arenaAdopt(params);
      updateArena(result.arena);
      setArenaResults(current => ({ ...current, [params.arena_id]: result }));
    });
  }

  function discard(arena_id: string) {
    return run(async () => {
      const result = await client.arenaDiscard({ arena_id });
      if (!result.discarded) throw new Error("竞技场未能放弃，请检查清理状态");
      setArenaResults(current => ({ ...current, [arena_id]: result }));
    });
  }

  function upsertProject(params: ProjectUpsertParams) {
    return run(async () => {
      const saved = await client.projectUpsert(params);
      setProjects(rows => {
        const previous = rows.find(p => p.project_id === saved.project_id);
        const summary: ProjectSummary = {
          project_id: saved.project_id,
          name: saved.name,
          conventions_path: saved.conventions_path,
          max_auto_cycles: saved.max_auto_cycles,
          verify_commands: saved.verify_commands,
          mount_count: previous?.mount_count ?? 0,
          active_issue_count: previous?.active_issue_count ?? 0,
          last_hlc_key: saved.last_hlc_key,
        };
        return previous ? rows.map(p => p.project_id === saved.project_id ? summary : p) : [...rows, summary];
      });
    });
  }

  function deleteProject(project_id: string) {
    return run(async () => {
      const result = await client.projectDelete({ project_id });
      if (!result.deleted) throw new Error("工程删除失败，请刷新后重试");
      setProjects(rows => rows.filter(p => p.project_id !== project_id));
      setMounts(rows => rows.filter(m => m.project_id !== project_id));
      setIssues(rows => rows.filter(i => i.project_id !== project_id));
      setTakeovers(rows => rows.filter(t => t.project_id !== project_id));
      setInboxAlerts(rows => rows.filter(a => a.project_id !== project_id));
    });
  }

  function upsertMount(params: MountUpsertParams) {
    return run(async () => {
      const saved = await client.mountUpsert(params);
      setMounts(rows => {
        const exists = rows.some(m => m.mount_id === saved.mount_id);
        const next = exists ? rows.map(m => m.mount_id === saved.mount_id ? saved : m) : [...rows, saved];
        const count = next.filter(m => !m.deleted && m.project_id === saved.project_id).length;
        setProjects(ps => ps.map(p => p.project_id === saved.project_id ? { ...p, mount_count: count } : p));
        return next;
      });
    });
  }

  function deleteMount(mount_id: string) {
    return run(async () => {
      const result = await client.mountDelete({ mount_id });
      if (!result.deleted) throw new Error("挂载点删除失败，请刷新后重试");
      setMounts(rows => {
        const targetMount = rows.find(m => m.mount_id === mount_id);
        const next = rows.filter(m => m.mount_id !== mount_id);
        if (targetMount) {
          const count = next.filter(m => !m.deleted && m.project_id === targetMount.project_id).length;
          setProjects(ps => ps.map(p => p.project_id === targetMount.project_id ? { ...p, mount_count: count } : p));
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
      boardVersion.current++;
      setIssues(rows => rows.filter(i => i.issue_id !== issue_id));
      setInboxAlerts(rows => rows.filter(a => a.issue_id !== issue_id));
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
      botVersion.current++;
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

  async function getBotMind(bot_id: string): Promise<BotMindDocuments | undefined> {
    if (client.state !== "connected") return undefined;
    return client.botMindGet({ bot_id });
  }

  async function putBotMind(params: BotMindUpdateParams) {
    let updated: BotMindDocuments | undefined;
    await run(async () => {
      updated = await client.botMindPut(params);
      setBots(rows => rows.map(b => b.bot_id === params.bot_id
        ? { ...b, soul_sha256: updated!.soul_sha256, memory_sha256: updated!.memory_sha256 } : b));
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
      takeoverVersion.current++;
      setTakeovers(rows => rows.map(t => t.takeover_id === takeover_id ? { ...t, active: false } : t));
    });
  }

  function updateSettings(node: NodeSettingsSnapshot, config?: BuiltinPiProvidersSnapshot) {
    setSettings(node);
    if (config) setProviders(config);
    setSnapshot(current => current?.node_id === node.node_id ? node : current);
    setMetadata(current => new Map(current).set(node.node_id, { os: node.os_arch, version: node.daemon_version }));
  }

  async function selectSettings(id: string) {
    const version = ++selection.current;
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

  async function loadNode(id: string, signal?: AbortSignal) {
    const { node, config } = await readNode(id);
    if (signal?.aborted) return;
    target.current = id;
    setSnapshot(node);
    if (!settingsId || settingsId === id) {
      setSettingsId(id);
      updateSettings(node, config);
      void readQuota(id).catch(report);
    }
  }

  async function refreshHosts() {
    const version = ++hostVersion.current;
    const result = await client.hostsList();
    if (version === hostVersion.current) setHosts(result);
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
    return () => client.disconnect();
  }, [client]);

  useEffect(() => {
    return client.onPtyExited(({ origin_node_id, pty_id, exit_code }) => {
      setTerminals(current => current.map(t => t.origin_node_id === origin_node_id && t.pty_id === pty_id
        ? { ...t, running: false, exit_code } : t));
    });
  }, [client]);

  useEffect(() => {
    if (state !== "connected") return;
    const controller = new AbortController();
    // Rebuild lists on reconnect without ever overwriting the live chat thread event ledger.
    const beforeArenas = new Set(arenas);
    const boardSnapVersion = boardVersion.current;
    const botSnapVersion = botVersion.current;
    const takeoverSnapVersion = takeoverVersion.current;
    void client.arenaList().then(list => {
      if (controller.signal.aborted) return;
      setArenas(current => {
        const newer = current.filter(a => !beforeArenas.has(a) &&
          !list.some(b => a.arena_id === b.arena_id && b.updated_at_ms > a.updated_at_ms));
        return [...newer, ...list.filter(a => !newer.some(b => a.arena_id === b.arena_id))];
      });
    }, report);
    void run(async () => {
      const response = await fetch("/health", { signal: controller.signal });
      if (!response.ok) throw new Error("设备信息读取失败 · " + response.status);
      const health = await response.json();
      if (!health.node_id) throw new Error("设备缺少 node_id");
      setLocal(health);
      await Promise.all([
        loadNode(target.current || health.node_id),
        settingsId && settingsId !== target.current && selectSettings(settingsId),
        refreshHosts(),
        client.profileList().then(setProfiles),
        client.threadList().then(setThreads),
        client.prefsUiSurfaceGet().then(setPrefs),
        refreshInbox(),
        client.projectList().then(setProjects),
        client.mountList().then(list => setMounts(list.filter(m => !m.deleted))),
        client.boardIssueList().then(list => {
          if (controller.signal.aborted) return;
          const active = list.filter(i => !i.deleted);
          if (boardVersion.current === boardSnapVersion) {
            setIssues(active);
          } else {
            setIssues(current => {
              const map = new Map(active.map(i => [i.issue_id, i]));
              for (const live of current) {
                const snap = map.get(live.issue_id);
                if (!snap || live.last_hlc_key >= snap.last_hlc_key) map.set(live.issue_id, live);
              }
              return Array.from(map.values());
            });
          }
        }),
        client.botList().then(list => {
          if (controller.signal.aborted) return;
          const active = list.filter(b => !b.deleted);
          if (botVersion.current === botSnapVersion) {
            setBots(active);
          } else {
            setBots(current => {
              const map = new Map(active.map(b => [b.bot_id, b]));
              for (const live of current) {
                const snap = map.get(live.bot_id);
                if (!snap || live.last_hlc_key >= snap.last_hlc_key) map.set(live.bot_id, live);
              }
              return Array.from(map.values());
            });
          }
        }),
        client.takeoverList().then(list => {
          if (controller.signal.aborted) return;
          if (takeoverVersion.current === takeoverSnapVersion) {
            setTakeovers(list);
          } else {
            setTakeovers(current => {
              const map = new Map(list.map(t => [t.takeover_id, t]));
              for (const live of current) {
                const snap = map.get(live.takeover_id);
                if (!snap || live.last_hlc_key >= snap.last_hlc_key) map.set(live.takeover_id, live);
              }
              return Array.from(map.values());
            });
          }
        }),
      ]);
    });
    return () => controller.abort();
  }, [state, client]);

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

  return {
    client, state, error, setError, busy: busy || state !== "connected", run,
    profiles, saveProfile, deleteProfile, quotaByNode, readQuota,
    arenas, arenaResults, createArena, adopt, discard,
    projects, mounts, issues, commentsByIssue, artifactsByIssue,
    upsertProject, deleteProject, upsertMount, deleteMount,
    createIssue, updateIssue, moveIssue, deleteIssue,
    loadIssueComments, addIssueComment, runIssueVerify, loadIssueArtifacts,
    bots, takeovers, upsertBot, deleteBot, wakeBot, sleepBot, getBotMind, putBotMind, bindTakeover, unbindTakeover,
    threads, setThreads, events, requests, inboxAlerts, refreshInbox,
    prefs, setPrefs, terminals, setTerminals,
    snapshot, loadNode, nodes, online, local, hosts, refreshHosts,
    bootstrap, connect,
    settings, settingsId, providers, setProviders, selectSettings, updateSettings,
    selfUpgrade, upgradeResults, upgradeErrors, upgradingNodeId,
    meshDashboard, meshDashboardError, meshDashboardLoading, loadMeshDashboard,
    traceWaterfall, traceWaterfallError, traceWaterfallLoading, loadTraceWaterfall,
  };
}
