import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  HostsListResult,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  RelayInvitation,
} from "@hitch/protocol";
import { App } from "../src/App";

const codex: NodeAgentSlotConfig = {
  adapter: { slot: "codex" },
  label: "Codex",
  enabled: true,
  binary_path: null,
  default_model: null,
  default_effort: null,
  default_provider: null,
  args: [],
  extra_env: {},
  opens_as: "follow_default",
  tui_command: null,
  tui_extra_args: [],
};

const settings: NodeSettingsSnapshot = {
  external_skill_sync: { enabled: false, targets: ["shared"] },
  node_id: "local",
  display_name: "Local",
  os_arch: "test",
  daemon_version: "0.7.0",
  config_revision: 1,
  worktree_root: "/test",
  enable_os_sandbox: false,
  auto_allow_command_prefixes: [],
  today_api_spent_usd: 0,
  daily_api_cap_usd: 10,
  builtin_pi_providers: [],
  agent_configs: [codex],
  agent_probes: [],
};

const sampleInvite: RelayInvitation = {
  v: 1,
  role: "mesh",
  origin: "wss://relay.example.test",
  routing_token: "rt_wire_test_token",
  kid: "kid-wire",
  psk: "psk_wire_test_secret",
  node_id: "remote-node-2",
  public_key_hex: "b".repeat(64),
  nonce: "nonce_wire_test",
  expires_at_ms: Date.now() + 300_000,
  signature: "sig_wire_test",
};

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("wires SSH transport mode switching and all blind relay RPCs through App and useGateway with hosts.list refresh", async () => {
  let hostsState: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "disabled",
    servers: [
      {
        node_id: "peer-relay",
        alias: "Office Box",
        endpoint_url: "relay://peer-relay",
        active_path: "blind_relay",
        online: true,
        latency_ms: 14,
        daemon_version: "0.7.0",
        enabled_agents: [{ slot: "codex" }],
        reconnect_on_launch: true,
      },
    ],
    ssh_targets: [
      {
        target_id: "ssh-box",
        label: "GPU Box",
        source: { kind: "ssh_config", alias: "gpu-box" },
        hostname: "gpu.internal",
        port: 22,
        username: "dev",
        identity_file: null,
        proxy_jump: null,
        use_multiplexing: true,
        reconnect_on_launch: true,
        bound_node_id: null,
        transport_mode: "auto",
        transport_revision: 2,
        connection_state: { status: "disconnected" },
      },
    ],
  };

  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: storage.get.bind(storage),
    setItem: vi.fn((k: string, v: string) => storage.set(k, v)),
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ node_id: "local", display_name: "Local" }),
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), {
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));

  const calls: { method: string; params: unknown }[] = [];
  const replies: Record<string, unknown> = {
    "prefs.ui_surface_get": {
      default_worker_surface: "chat",
      auto_open_project_shell: false,
      remember_last_launch_choice_per_project: true,
      terminal_font_family: "monospace",
      terminal_font_size: 13,
      terminal_line_height: 1.25,
      terminal_copy_on_select: false,
    },
    "pty.list": [],
    "profile.list": [],
    "project.list": [],
    "mount.list": [],
    "board.issue_list": [],
    "group.list": [],
    "bot.list": [],
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({ thread_id, items: [] }),
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      cooldowns: [],
      budget: {
        node_id: target_node_id,
        utc_date: "2026-12-27",
        daily_cap_usd: 10,
        today_spent_usd: 0,
        budget_reached: false,
        entries: [],
      },
    }),
    "hosts.list": () => hostsState,
    "hosts.ssh_transport_set": (params: { target_id: string; mode: "auto" | "ssh_stdio" | "ssh_forward" | "blind_relay"; expected_revision: number }) => {
      const updated = {
        ...hostsState.ssh_targets[0]!,
        transport_mode: params.mode,
        transport_revision: params.expected_revision + 1,
      };
      hostsState = { ...hostsState, ssh_targets: [updated] };
      return updated;
    },
    "hosts.relay_configure": (params: { enabled: boolean }) => {
      const relay_status = params.enabled ? "registered" as const : "disabled" as const;
      hostsState = { ...hostsState, relay_status };
      return { relay_status, session_only: true };
    },
    "hosts.relay_invite": () => ({ invitation: sampleInvite }),
    "hosts.relay_pair": () => {
      const added = {
        node_id: sampleInvite.node_id,
        alias: "Paired Relay Node",
        endpoint_url: "relay://" + sampleInvite.node_id,
        active_path: "blind_relay" as const,
        online: true,
        latency_ms: 21,
        daemon_version: "0.7.0",
        enabled_agents: [],
        reconnect_on_launch: true,
      };
      hostsState = { ...hostsState, servers: [...hostsState.servers, added] };
      return added;
    },
    "hosts.relay_revoke": ({ node_id }: { node_id?: string }) => {
      hostsState = { ...hostsState, servers: hostsState.servers.filter(s => s.node_id !== node_id) };
      return null;
    },
    "node.settings_get": settings,
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
    "thread.list": [],
    "inbox.list": [],
    "inbox.list_proposals": [],
    "thread.unsubscribe": { unsubscribed: true },
  };

  const socket = {
    onmessage: null as null | ((message: { data: string }) => void),
    onopen: null as null | (() => void),
    onclose: null as null | (() => void),
    close: vi.fn(),
    send(data: string) {
      const { id, method, params } = JSON.parse(data);
      calls.push({ method, params });
      if (!(method in replies)) throw new Error("Unexpected call " + method);
      const reply = replies[method];
      const result = typeof reply === "function" ? reply(params) : reply;
      socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
    },
  };

  render(<App socketFactory={() => socket} />);
  await act(async () => socket.onopen!());

  // Navigate to Remote Hosts
  fireEvent.click(screen.getByRole("button", { name: "网格主机" }));
  const hostsHeading = await screen.findByRole("heading", { level: 1, name: "网格主机" });
  const hostsView = within(hostsHeading.closest(".hosts") as HTMLElement);
  await hostsView.findByText("GPU Box");

  // 1. Switch SSH transport mode
  const sshCard = within(hostsView.getByText("GPU Box").closest("section")!);
  fireEvent.change(sshCard.getByLabelText("传输模式"), { target: { value: "ssh_forward" } });
  await waitFor(() => {
    expect(calls).toContainEqual({
      method: "hosts.ssh_transport_set",
      params: { target_id: "ssh-box", mode: "ssh_forward", expected_revision: 2 },
    });
  });

  // 2. Configure relay
  const relayCard = within(hostsView.getByRole("heading", { name: "自托管盲中继" }).nextElementSibling as HTMLElement);
  fireEvent.change(relayCard.getByLabelText("中继地址"), { target: { value: "wss://relay.example.test" } });
  fireEvent.change(relayCard.getByLabelText("中继凭据"), { target: { value: "reg-key-abc" } });
  fireEvent.click(relayCard.getByRole("button", { name: "保存并连接中继" }));
  await waitFor(() => {
    expect(calls).toContainEqual({
      method: "hosts.relay_configure",
      params: { enabled: true, origin: "wss://relay.example.test", credential: "reg-key-abc" },
    });
  });
  await waitFor(() => expect(relayCard.getByText(/已连接注册/)).toBeTruthy());

  // 3. Issue invitation
  fireEvent.click(relayCard.getByRole("button", { name: "生成配对邀请" }));
  await waitFor(() => {
    expect(calls).toContainEqual({ method: "hosts.relay_invite", params: {} });
  });
  expect(await relayCard.findByLabelText("一次性配对邀请")).toBeTruthy();

  // 4. Pair invitation
  fireEvent.change(relayCard.getByLabelText("粘贴对端配对邀请"), {
    target: { value: JSON.stringify(sampleInvite) },
  });
  fireEvent.click(relayCard.getByRole("button", { name: "配对连接" }));
  await waitFor(() => {
    expect(calls).toContainEqual({
      method: "hosts.relay_pair",
      params: { invitation: sampleInvite },
    });
  });
  await hostsView.findByText("Paired Relay Node");

  // 5. Revoke peer
  const peerCard = within(hostsView.getByText("Office Box").closest("section")!);
  fireEvent.click(peerCard.getByRole("button", { name: "撤销中继访问" }));
  fireEvent.click(peerCard.getByRole("button", { name: "确认撤销" }));
  await waitFor(() => {
    expect(calls).toContainEqual({
      method: "hosts.relay_revoke",
      params: { node_id: "peer-relay" },
    });
  });
  await waitFor(() => expect(hostsView.queryByText("Office Box")).toBeNull());
});

it("[P1-5] preserves write success with independent refresh notice when hosts.list fails, and refreshes revision when ssh_transport_set fails post-commit", async () => {
  let hostsState: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "disabled",
    servers: [
      {
        node_id: "peer-relay",
        alias: "Office Box",
        endpoint_url: "",
        active_path: "blind_relay",
        online: true,
        latency_ms: 14,
        daemon_version: "0.7.0",
        enabled_agents: [{ slot: "codex" }],
        reconnect_on_launch: true,
      },
    ],
    ssh_targets: [
      {
        target_id: "ssh-box",
        label: "GPU Box",
        source: { kind: "ssh_config", alias: "gpu-box" },
        hostname: "gpu.internal",
        port: 22,
        username: "dev",
        identity_file: null,
        proxy_jump: null,
        use_multiplexing: true,
        reconnect_on_launch: true,
        bound_node_id: "node-gpu",
        transport_mode: "auto",
        transport_revision: 2,
        connection_state: { status: "connected", daemon_version: "0.7.0" },
      },
    ],
  };

  let failHostsList = false;
  let sshTransportAttempts = 0;

  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: storage.get.bind(storage),
    setItem: vi.fn((k: string, v: string) => storage.set(k, v)),
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ node_id: "local", display_name: "Local" }),
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), {
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));

  const calls: { method: string; params: unknown }[] = [];
  const replies: Record<string, unknown> = {
    "prefs.ui_surface_get": {
      default_worker_surface: "chat",
      auto_open_project_shell: false,
      remember_last_launch_choice_per_project: true,
      terminal_font_family: "monospace",
      terminal_font_size: 13,
      terminal_line_height: 1.25,
      terminal_copy_on_select: false,
    },
    "pty.list": [],
    "profile.list": [],
    "project.list": [],
    "mount.list": [],
    "board.issue_list": [],
    "group.list": [],
    "bot.list": [],
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({ thread_id, items: [] }),
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      cooldowns: [],
      budget: {
        node_id: target_node_id,
        utc_date: "2026-12-27",
        daily_cap_usd: 10,
        today_spent_usd: 0,
        budget_reached: false,
        entries: [],
      },
    }),
    "hosts.list": () => {
      if (failHostsList) {
        return { __rpcError: { code: 500, message: "temporary list timeout" } };
      }
      return hostsState;
    },
    "hosts.ssh_transport_set": (params: { target_id: string; mode: "auto" | "ssh_stdio" | "ssh_forward" | "blind_relay"; expected_revision: number }) => {
      sshTransportAttempts += 1;
      const updated = {
        ...hostsState.ssh_targets[0]!,
        transport_mode: params.mode,
        transport_revision: params.expected_revision + 1,
      };
      hostsState = { ...hostsState, ssh_targets: [updated] };
      if (sshTransportAttempts === 1) {
        // Server committed revision 3, then dial failed
        return { __rpcError: { code: 502, message: "SSH tunnel unavailable" } };
      }
      return updated;
    },
    "hosts.relay_configure": (params: { enabled: boolean }) => {
      const relay_status = params.enabled ? "registered" as const : "disabled" as const;
      hostsState = { ...hostsState, relay_status };
      return { relay_status, session_only: true };
    },
    "hosts.relay_pair": () => {
      const added = {
        node_id: sampleInvite.node_id,
        alias: "Paired Relay Node",
        endpoint_url: "",
        active_path: "blind_relay" as const,
        online: true,
        latency_ms: 21,
        daemon_version: "0.7.0",
        enabled_agents: [],
        reconnect_on_launch: true,
      };
      hostsState = { ...hostsState, servers: [...hostsState.servers, added] };
      return added;
    },
    "hosts.relay_revoke": ({ node_id }: { node_id?: string }) => {
      hostsState = { ...hostsState, servers: hostsState.servers.filter(s => s.node_id !== node_id) };
      return null;
    },
    "node.settings_get": settings,
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
    "thread.list": [],
    "inbox.list": [],
    "inbox.list_proposals": [],
    "thread.unsubscribe": { unsubscribed: true },
  };

  const socket = {
    onmessage: null as null | ((message: { data: string }) => void),
    onopen: null as null | (() => void),
    onclose: null as null | (() => void),
    close: vi.fn(),
    send(data: string) {
      const { id, method, params } = JSON.parse(data);
      calls.push({ method, params });
      if (!(method in replies)) throw new Error("Unexpected call " + method);
      const reply = replies[method];
      const out = typeof reply === "function" ? reply(params) : reply;
      if (out && typeof out === "object" && "__rpcError" in out) {
        socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, error: (out as { __rpcError: unknown }).__rpcError }) });
      } else {
        socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result: out }) });
      }
    },
  };

  render(<App socketFactory={() => socket} />);
  await act(async () => socket.onopen!());

  fireEvent.click(screen.getByRole("button", { name: "网格主机" }));
  const hostsHeading = await screen.findByRole("heading", { level: 1, name: "网格主机" });
  const hostsView = within(hostsHeading.closest(".hosts") as HTMLElement);
  await hostsView.findByText("GPU Box");

  // 1. SSH transport set commits revision 3 then fails dial -> must keep primary error AND refresh revision to 3
  const sshCard = within(hostsView.getByText("GPU Box").closest("section")!);
  const select = sshCard.getByLabelText("传输模式") as HTMLSelectElement;
  fireEvent.change(select, { target: { value: "ssh_forward" } });
  await waitFor(() => {
    expect(sshCard.getByRole("alert").textContent).toContain("SSH tunnel unavailable");
  });

  // Next retry MUST send expected_revision: 3 (synced via hosts.list after dial error)
  fireEvent.change(select, { target: { value: "ssh_stdio" } });
  await waitFor(() => {
    expect(calls).toContainEqual({
      method: "hosts.ssh_transport_set",
      params: { target_id: "ssh-box", mode: "ssh_stdio", expected_revision: 3 },
    });
  });

  // 2. Now make hosts.list fail after successful writes (configure / pair / revoke)
  failHostsList = true;
  const relayCard = within(hostsView.getByRole("heading", { name: "自托管盲中继" }).nextElementSibling as HTMLElement);

  // 2a. Configure succeeds while hosts.list fails -> status updates, no false configure error, independent refresh notice shown
  fireEvent.change(relayCard.getByLabelText("中继地址"), { target: { value: "wss://relay.example.test" } });
  fireEvent.change(relayCard.getByLabelText("中继凭据"), { target: { value: "reg-key-abc" } });
  fireEvent.click(relayCard.getByRole("button", { name: "保存并连接中继" }));
  await waitFor(() => expect(relayCard.getByText(/已连接注册/)).toBeTruthy());
  expect(relayCard.queryByRole("alert")).toBeNull();
  expect(screen.getByText("操作已生效，列表刷新失败（请重试刷新）")).toBeTruthy();

  // 2b. Pair succeeds while hosts.list fails -> input cleared, node rendered, no false pair error
  const pairInput = relayCard.getByLabelText("粘贴对端配对邀请") as HTMLTextAreaElement;
  fireEvent.change(pairInput, { target: { value: JSON.stringify(sampleInvite) } });
  fireEvent.click(relayCard.getByRole("button", { name: "配对连接" }));
  await waitFor(() => expect(pairInput.value).toBe(""));
  expect(hostsView.getByText("Paired Relay Node")).toBeTruthy();
  expect(relayCard.queryByRole("alert")).toBeNull();
  expect(screen.getByText("操作已生效，列表刷新失败（请重试刷新）")).toBeTruthy();

  // 2c. Revoke succeeds while hosts.list fails -> revoked node removed (no stale remnant), no false revoke error
  const peerCard = within(hostsView.getByText("Office Box").closest("section")!);
  fireEvent.click(peerCard.getByRole("button", { name: "撤销中继访问" }));
  fireEvent.click(peerCard.getByRole("button", { name: "确认撤销" }));
  await waitFor(() => expect(hostsView.queryByText("Office Box")).toBeNull());
  expect(screen.getByText("操作已生效，列表刷新失败（请重试刷新）")).toBeTruthy();

  // 2d. Manual refresh recovery clears the refresh-failed notice
  failHostsList = false;
  fireEvent.click(hostsView.getByRole("button", { name: "刷新主机列表" }));
  await waitFor(() => expect(screen.queryByText("操作已生效，列表刷新失败（请重试刷新）")).toBeNull());
});

it("[P1-5] guards out-of-order refresh failures, clears blind_relay online state on direct-endpoint revoke fallback, and surfaces SSH dial + refresh double failure", async () => {
  const hostsState: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "registered",
    servers: [
      {
        node_id: "peer-dual-path",
        alias: "Dual Path Box",
        endpoint_url: "ws://10.0.0.9:9400/mesh",
        active_path: "blind_relay",
        online: true,
        latency_ms: 19,
        daemon_version: "0.7.0",
        enabled_agents: [{ slot: "codex" }],
        reconnect_on_launch: true,
      },
    ],
    ssh_targets: [
      {
        target_id: "ssh-box",
        label: "GPU Box",
        source: { kind: "ssh_config", alias: "gpu-box" },
        hostname: "gpu.internal",
        port: 22,
        username: "dev",
        identity_file: null,
        proxy_jump: null,
        use_multiplexing: true,
        reconnect_on_launch: true,
        bound_node_id: "node-gpu",
        transport_mode: "auto",
        transport_revision: 5,
        connection_state: { status: "connected", daemon_version: "0.7.0" },
      },
    ],
  };

  let hostsListMode: "ok" | "fail" | "hold_first_then_ok" = "ok";
  let pendingStaleHostsListId: number | null = null;

  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: storage.get.bind(storage),
    setItem: vi.fn((k: string, v: string) => storage.set(k, v)),
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ node_id: "local", display_name: "Local" }),
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), {
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));

  const replies: Record<string, unknown> = {
    "prefs.ui_surface_get": {
      default_worker_surface: "chat",
      auto_open_project_shell: false,
      remember_last_launch_choice_per_project: true,
      terminal_font_family: "monospace",
      terminal_font_size: 13,
      terminal_line_height: 1.25,
      terminal_copy_on_select: false,
    },
    "pty.list": [],
    "profile.list": [],
    "project.list": [],
    "mount.list": [],
    "board.issue_list": [],
    "group.list": [],
    "bot.list": [],
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({ thread_id, items: [] }),
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      cooldowns: [],
      budget: {
        node_id: target_node_id,
        utc_date: "2026-12-27",
        daily_cap_usd: 10,
        today_spent_usd: 0,
        budget_reached: false,
        entries: [],
      },
    }),
    "hosts.ssh_transport_set": () => ({
      __rpcError: { code: 502, message: "SSH tunnel unavailable" },
    }),
    "hosts.relay_configure": (params: { enabled: boolean }) => ({
      relay_status: params.enabled ? "registered" as const : "disabled" as const,
      session_only: true,
    }),
    "hosts.relay_revoke": () => null,
    "node.settings_get": settings,
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
    "thread.list": [],
    "inbox.list": [],
    "inbox.list_proposals": [],
    "thread.unsubscribe": { unsubscribed: true },
  };

  const socket = {
    onmessage: null as null | ((message: { data: string }) => void),
    onopen: null as null | (() => void),
    onclose: null as null | (() => void),
    close: vi.fn(),
    send(data: string) {
      const { id, method, params } = JSON.parse(data);
      if (method === "hosts.list") {
        if (hostsListMode === "hold_first_then_ok" && pendingStaleHostsListId === null) {
          pendingStaleHostsListId = id;
          hostsListMode = "ok";
          return;
        }
        if (hostsListMode === "fail") {
          socket.onmessage!({
            data: JSON.stringify({ jsonrpc: "2.0", id, error: { code: 500, message: "temporary list timeout" } }),
          });
          return;
        }
        socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result: hostsState }) });
        return;
      }
      if (!(method in replies)) throw new Error("Unexpected call " + method);
      const reply = replies[method];
      const out = typeof reply === "function" ? reply(params) : reply;
      if (out && typeof out === "object" && "__rpcError" in out) {
        socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, error: (out as { __rpcError: unknown }).__rpcError }) });
      } else {
        socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result: out }) });
      }
    },
  };

  render(<App socketFactory={() => socket} />);
  await act(async () => socket.onopen!());

  fireEvent.click(screen.getByRole("button", { name: "网格主机" }));
  const hostsHeading = await screen.findByRole("heading", { level: 1, name: "网格主机" });
  const hostsView = within(hostsHeading.closest(".hosts") as HTMLElement);
  await hostsView.findByText("Dual Path Box");

  // 1. Out-of-order refresh race: write triggers slow hosts.list #1, manual refresh #2 succeeds first, then #1 fails -> NO warning
  hostsListMode = "hold_first_then_ok";
  const relayCard = within(hostsView.getByRole("heading", { name: "自托管盲中继" }).nextElementSibling as HTMLElement);
  fireEvent.change(relayCard.getByLabelText("中继地址"), { target: { value: "wss://relay.example.test" } });
  fireEvent.change(relayCard.getByLabelText("中继凭据"), { target: { value: "reg-key-order" } });
  fireEvent.click(relayCard.getByRole("button", { name: "保存并连接中继" }));
  await waitFor(() => expect(pendingStaleHostsListId).not.toBeNull());

  fireEvent.click(hostsView.getByRole("button", { name: "刷新主机列表" }));
  await waitFor(() => expect(screen.queryByText(/列表刷新失败/)).toBeNull());

  await act(async () => {
    socket.onmessage!({
      data: JSON.stringify({
        jsonrpc: "2.0",
        id: pendingStaleHostsListId,
        error: { code: 500, message: "stale refresh timeout" },
      }),
    });
  });
  expect(screen.queryByText(/列表刷新失败/)).toBeNull();

  // 2. Revoking a blind_relay peer that ALSO has a direct endpoint_url while hosts.list fails:
  //    retained card must immediately clear blind_relay path & online state (no longer shows relay online).
  hostsListMode = "fail";
  const dualCard = within(hostsView.getByText("Dual Path Box").closest("section")!);
  expect(dualCard.getByText("在线")).toBeTruthy();
  expect(dualCard.getByText("自托管盲中继")).toBeTruthy();

  fireEvent.click(dualCard.getByRole("button", { name: "撤销中继访问" }));
  fireEvent.click(dualCard.getByRole("button", { name: "确认撤销" }));

  await waitFor(() => expect(dualCard.getByText("离线")).toBeTruthy());
  expect(dualCard.queryByText("在线")).toBeNull();
  expect(dualCard.queryByText("自托管盲中继")).toBeNull();
  expect(dualCard.queryByText(/端到端 Noise 加密/)).toBeNull();
  expect((dualCard.getByRole("button", { name: "远程终端" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText("操作已生效，列表刷新失败（请重试刷新）")).toBeTruthy();

  // Clear banner via successful refresh before testing SSH double-failure
  hostsListMode = "ok";
  fireEvent.click(hostsView.getByRole("button", { name: "刷新主机列表" }));
  await waitFor(() => expect(screen.queryByText(/列表刷新失败/)).toBeNull());

  // 3. SSH transport dial failure AND subsequent hosts.list failure -> primary dial error AND stale-list warning both shown
  hostsListMode = "fail";
  const sshCard = within(hostsView.getByText("GPU Box").closest("section")!);
  fireEvent.change(sshCard.getByLabelText("传输模式"), { target: { value: "ssh_forward" } });
  await waitFor(() => {
    expect(sshCard.getByRole("alert").textContent).toContain("SSH tunnel unavailable");
  });
  expect(screen.getByText(/主机列表刷新失败.*可能已过期/)).toBeTruthy();

  // Manual refresh recovery clears the stale-list warning
  hostsListMode = "ok";
  fireEvent.click(hostsView.getByRole("button", { name: "刷新主机列表" }));
  await waitFor(() => expect(screen.queryByText(/主机列表刷新失败.*可能已过期/)).toBeNull());
});

it("[P1-6] disconnects same-node connected SSH targets (auto and blind_relay) and removes node from derived online list when revoke succeeds but hosts.list fails", async () => {
  const hostsState: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "registered",
    servers: [
      {
        node_id: "node-ssh-auto",
        alias: "SSH Auto Relay Box",
        endpoint_url: "",
        active_path: "blind_relay",
        online: true,
        latency_ms: 16,
        daemon_version: "0.7.0",
        enabled_agents: [{ slot: "codex" }],
        reconnect_on_launch: true,
      },
      {
        node_id: "node-ssh-relay",
        alias: "SSH Blind Relay Box",
        endpoint_url: "relay://node-ssh-relay",
        active_path: "blind_relay",
        online: true,
        latency_ms: 22,
        daemon_version: "0.7.0",
        enabled_agents: [{ slot: "codex" }],
        reconnect_on_launch: true,
      },
      {
        node_id: "node-ssh-direct",
        alias: "SSH Direct Box",
        endpoint_url: "ws://10.0.0.12:9400/mesh",
        active_path: "ssh_forward",
        online: true,
        latency_ms: 8,
        daemon_version: "0.7.0",
        enabled_agents: [{ slot: "codex" }],
        reconnect_on_launch: true,
      },
    ],
    ssh_targets: [
      {
        target_id: "ssh-auto-box",
        label: "GPU Auto Box",
        source: { kind: "ssh_config", alias: "gpu-auto" },
        hostname: "gpu-auto.internal",
        port: 22,
        username: "dev",
        identity_file: null,
        proxy_jump: null,
        use_multiplexing: true,
        reconnect_on_launch: true,
        bound_node_id: "node-ssh-auto",
        transport_mode: "auto",
        transport_revision: 1,
        connection_state: { status: "connected", daemon_version: "0.7.0" },
      },
      {
        target_id: "ssh-relay-box",
        label: "GPU Relay Box",
        source: { kind: "ssh_config", alias: "gpu-relay" },
        hostname: "gpu-relay.internal",
        port: 22,
        username: "dev",
        identity_file: null,
        proxy_jump: null,
        use_multiplexing: true,
        reconnect_on_launch: true,
        bound_node_id: "node-ssh-relay",
        transport_mode: "blind_relay",
        transport_revision: 2,
        connection_state: { status: "connected", daemon_version: "0.7.0" },
      },
      {
        target_id: "ssh-direct-box",
        label: "GPU Direct Box",
        source: { kind: "ssh_config", alias: "gpu-direct" },
        hostname: "gpu-direct.internal",
        port: 22,
        username: "dev",
        identity_file: null,
        proxy_jump: null,
        use_multiplexing: true,
        reconnect_on_launch: true,
        bound_node_id: "node-ssh-direct",
        transport_mode: "ssh_forward",
        transport_revision: 3,
        connection_state: { status: "connected", daemon_version: "0.7.0" },
      },
    ],
  };

  let failHostsList = false;

  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: storage.get.bind(storage),
    setItem: vi.fn((k: string, v: string) => storage.set(k, v)),
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ node_id: "local", display_name: "Local" }),
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), {
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));

  const replies: Record<string, unknown> = {
    "prefs.ui_surface_get": {
      default_worker_surface: "chat",
      auto_open_project_shell: false,
      remember_last_launch_choice_per_project: true,
      terminal_font_family: "monospace",
      terminal_font_size: 13,
      terminal_line_height: 1.25,
      terminal_copy_on_select: false,
    },
    "pty.list": [],
    "profile.list": [],
    "project.list": [],
    "mount.list": [],
    "board.issue_list": [],
    "group.list": [],
    "bot.list": [],
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({ thread_id, items: [] }),
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      cooldowns: [],
      budget: {
        node_id: target_node_id,
        utc_date: "2026-12-27",
        daily_cap_usd: 10,
        today_spent_usd: 0,
        budget_reached: false,
        entries: [],
      },
    }),
    "hosts.list": () => (
      failHostsList
        ? { __rpcError: { code: 500, message: "temporary list timeout" } }
        : hostsState
    ),
    "hosts.relay_revoke": () => null,
    "node.settings_get": settings,
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
    "thread.list": [],
    "inbox.list": [],
    "inbox.list_proposals": [],
    "thread.unsubscribe": { unsubscribed: true },
  };

  const socket = {
    onmessage: null as null | ((message: { data: string }) => void),
    onopen: null as null | (() => void),
    onclose: null as null | (() => void),
    close: vi.fn(),
    send(data: string) {
      const { id, method, params } = JSON.parse(data);
      if (!(method in replies)) throw new Error("Unexpected call " + method);
      const reply = replies[method];
      const out = typeof reply === "function" ? reply(params) : reply;
      if (out && typeof out === "object" && "__rpcError" in out) {
        socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, error: (out as { __rpcError: unknown }).__rpcError }) });
      } else {
        socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result: out }) });
      }
    },
  };

  async function readDerivedOnlineNodeIds() {
    fireEvent.click(screen.getByRole("button", { name: "新建 Worker" }));
    const dialog = await screen.findByRole("dialog", { name: "新建 Worker" });
    const select = within(dialog).getByLabelText("目标设备") as HTMLSelectElement;
    const ids = Array.from(select.options).map(option => option.value);
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建 Worker" })).toBeNull());
    return ids;
  }

  render(<App socketFactory={() => socket} />);
  await act(async () => socket.onopen!());

  fireEvent.click(screen.getByRole("button", { name: "网格主机" }));
  const hostsHeading = await screen.findByRole("heading", { level: 1, name: "网格主机" });
  const hostsView = within(hostsHeading.closest(".hosts") as HTMLElement);
  await hostsView.findByText("SSH Auto Relay Box");
  await hostsView.findByText("GPU Auto Box");

  // Baseline: all three remote nodes are online and both relay-backed SSH targets show connected
  expect(await readDerivedOnlineNodeIds()).toEqual(["local", "node-ssh-auto", "node-ssh-relay", "node-ssh-direct"]);

  failHostsList = true;

  // 1. Revoke blind_relay peer bound to an SSH target with transport_mode = "auto" while hosts.list fails
  const autoServerCard = within(hostsView.getByText("SSH Auto Relay Box").closest("section")!);
  const autoSshCard = within(hostsView.getByText("GPU Auto Box").closest("section")!);
  expect(autoSshCard.getByText(/已连接 · hitchd 0\.7\.0/)).toBeTruthy();
  expect(autoSshCard.getByText("自托管盲中继", { selector: "span.badge" })).toBeTruthy();
  expect((autoSshCard.getByRole("button", { name: "远程终端" }) as HTMLButtonElement).disabled).toBe(false);

  fireEvent.click(autoServerCard.getByRole("button", { name: "撤销中继访问" }));
  fireEvent.click(autoServerCard.getByRole("button", { name: "确认撤销" }));

  await waitFor(() => expect(autoServerCard.getByText("离线")).toBeTruthy());
  expect(autoServerCard.queryByText("在线")).toBeNull();
  expect(autoServerCard.queryByText("自托管盲中继")).toBeNull();
  expect((autoServerCard.getByRole("button", { name: "远程终端" }) as HTMLButtonElement).disabled).toBe(true);

  expect(autoSshCard.getByText("未连接")).toBeTruthy();
  expect(autoSshCard.queryByText(/已连接/)).toBeNull();
  expect(autoSshCard.queryByText("自托管盲中继", { selector: "span.badge" })).toBeNull();
  expect(autoSshCard.queryByRole("button", { name: "远程终端" })).toBeNull();
  expect(autoSshCard.getByRole("button", { name: "Connect" })).toBeTruthy();
  expect(screen.getByText("操作已生效，列表刷新失败（请重试刷新）")).toBeTruthy();
  expect(await readDerivedOnlineNodeIds()).toEqual(["local", "node-ssh-relay", "node-ssh-direct"]);

  // 2. Revoke blind_relay peer bound to an SSH target with transport_mode = "blind_relay" while hosts.list fails
  const relayServerCard = within(hostsView.getByText("SSH Blind Relay Box").closest("section")!);
  const relaySshCard = within(hostsView.getByText("GPU Relay Box").closest("section")!);
  expect(relaySshCard.getByText(/已连接 · hitchd 0\.7\.0/)).toBeTruthy();
  expect(relaySshCard.getByText("自托管盲中继", { selector: "span.badge" })).toBeTruthy();
  expect((relaySshCard.getByRole("button", { name: "远程终端" }) as HTMLButtonElement).disabled).toBe(false);

  fireEvent.click(relayServerCard.getByRole("button", { name: "撤销中继访问" }));
  fireEvent.click(relayServerCard.getByRole("button", { name: "确认撤销" }));

  await waitFor(() => expect(relayServerCard.getByText("离线")).toBeTruthy());
  expect(relayServerCard.queryByText("在线")).toBeNull();
  expect(relayServerCard.queryByText("自托管盲中继")).toBeNull();
  expect((relayServerCard.getByRole("button", { name: "远程终端" }) as HTMLButtonElement).disabled).toBe(true);

  expect(relaySshCard.getByText("未连接")).toBeTruthy();
  expect(relaySshCard.queryByText(/已连接/)).toBeNull();
  expect(relaySshCard.queryByText("自托管盲中继", { selector: "span.badge" })).toBeNull();
  expect(relaySshCard.queryByRole("button", { name: "远程终端" })).toBeNull();
  expect(relaySshCard.getByRole("button", { name: "Connect" })).toBeTruthy();

  // Unrelated non-blind-relay SSH target stays connected and online
  const directSshCard = within(hostsView.getByText("GPU Direct Box").closest("section")!);
  expect(directSshCard.getByText(/已连接 · hitchd 0\.7\.0/)).toBeTruthy();
  expect((directSshCard.getByRole("button", { name: "远程终端" }) as HTMLButtonElement).disabled).toBe(false);
  expect(await readDerivedOnlineNodeIds()).toEqual(["local", "node-ssh-direct"]);
});
