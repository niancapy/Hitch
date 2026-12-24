import { useEffect, useMemo, useRef, useState } from "react";
import { isTauriDesktop, notifyInbox } from "@hitch/desktop";
import { isRollback, projectVisibleEvents, type Device, type SshBootstrapByTarget } from "@hitch/ui-core";
import {
  HitchRpcClient, type BuiltinPiProvidersSnapshot, type HostsListResult, type ClientOptions, type ConnectionState,
  type NodeSettingsSnapshot, type PermissionRequest, type ThreadEvent, type ThreadSummary,
  type PtySessionSummary, type UiSurfacePreferences, type AdapterKind, type WorkerProfile, type NodeQuotaSummary,
  type ArenaSession, type ArenaAdoptResult, type ArenaDiscardResult, type ArenaCreateParams, type ArenaAdoptParams,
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

  const [client] = useState(() => new HitchRpcClient(socketUrl(), {
    socketFactory,
    onStateChange: setState,
    onError: report,
    onQuotaUpdated(quota) {
      try { updateQuota(quota); } catch (error) { report(error as Error); }
    },
    onArenaUpdated: updateArena,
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
    // Rebuild the list on reconnect, preserving any pushes that race the snapshot.
    const before = new Set(arenas);
    void client.arenaList().then(list => {
      if (controller.signal.aborted) return;
      setArenas(current => {
        const newer = current.filter(a => !before.has(a) &&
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
    threads, setThreads, events, requests, refreshInbox,
    prefs, setPrefs, terminals, setTerminals,
    snapshot, loadNode, nodes, online, local, hosts, refreshHosts,
    bootstrap, connect,
    settings, settingsId, providers, setProviders, selectSettings, updateSettings,
  };
}
