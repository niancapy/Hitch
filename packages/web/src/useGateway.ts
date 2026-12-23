import { useEffect, useRef, useState } from "react";
import { isTauriDesktop, notifyInbox } from "@hitch/desktop";
import { isRollback, projectVisibleEvents } from "@hitch/ui-core";
import {
  HitchRpcClient, type BuiltinPiProvidersSnapshot, type ClientOptions, type ConnectionState,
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
  const [providers, setProviders] = useState<BuiltinPiProvidersSnapshot>();
  const [local, setLocal] = useState<{ node_id: string; display_name: string }>();
  const inboxVersion = useRef(0);
  const pendingIds = useRef(new Set<string>());
  const notify = useRef(onBackgroundPermission);
  useEffect(() => { notify.current = onBackgroundPermission; }, [onBackgroundPermission]);
  const target = useRef("");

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

  async function run(action: () => Promise<void>) {
    setError("");
    setBusy(true);
    try {
      await action();
      return true;
    } catch (error) {
      report(error as Error);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function loadNode(id: string) {
    const params = { target_node_id: id };
    const [settings, config, sessions] = await Promise.all([
      client.nodeSettingsGet(params), client.builtinPiProvidersGet(params), client.ptyList(params).catch(report),
    ]);
    target.current = id;
    setSnapshot({ ...settings, builtin_pi_providers: config.providers });
    setProviders(config);
    if (sessions) setTerminals(current => [...current.filter(t => t.origin_node_id !== id), ...sessions]);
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
    return client.onPtyExited(({ pty_id, exit_code }) => {
      setTerminals(current => current.map(t => t.pty_id === pty_id ? { ...t, running: false, exit_code } : t));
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
        client.threadList().then(setThreads),
        client.prefsUiSurfaceGet().then(setPrefs),
        refreshInbox(),
      ]);
    });
    return () => controller.abort();
  }, [state, client]);

  const devices = new Map<string, string>();
  if (local) devices.set(local.node_id, local.display_name);
  for (const thread of threads) {
    if (!devices.has(thread.origin_node_id)) devices.set(thread.origin_node_id, thread.origin_node_id);
  }
  if (snapshot) devices.set(snapshot.node_id, snapshot.display_name);

  return {
    client, state, error, setError, busy: busy || state !== "connected", run,
    threads, setThreads, events, requests, refreshInbox,
    prefs, setPrefs, terminals, setTerminals,
    snapshot, setSnapshot, providers, setProviders, loadNode,
    nodes: Array.from(devices, ([id, name]) => ({ id, name })),
  };
}
