import { useEffect, useMemo, useRef, useState } from "react";
import { isTauriDesktop, notifyInbox } from "@hitch/desktop";
import { isRollback, projectVisibleEvents, type Device, type SshBootstrapByTarget } from "@hitch/ui-core";
import {
  HitchRpcClient, type BuiltinPiProvidersSnapshot, type HostsListResult, type ClientOptions, type ConnectionState,
  type NodeSettingsSnapshot, type PermissionRequest, type ThreadEvent, type ThreadSummary,
  type PtySessionSummary, type UiSurfacePreferences,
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

  const [client] = useState(() => new HitchRpcClient(socketUrl(), {
    socketFactory,
    onStateChange: setState,
    onError: report,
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
    try {
      const { node, config } = await readNode(id);
      if (version === selection.current) updateSettings(node, config);
    } catch (error) {
      if (version === selection.current) report(error as Error);
    }
  }

  async function loadNode(id: string) {
    const { node, config } = await readNode(id);
    target.current = id;
    setSnapshot(node);
    if (!settingsId || settingsId === id) {
      setSettingsId(id);
      updateSettings(node, config);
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
    threads, setThreads, events, requests, refreshInbox,
    prefs, setPrefs, terminals, setTerminals,
    snapshot, loadNode, nodes, online, local, hosts, refreshHosts,
    bootstrap, connect,
    settings, settingsId, providers, setProviders, selectSettings, updateSettings,
  };
}
