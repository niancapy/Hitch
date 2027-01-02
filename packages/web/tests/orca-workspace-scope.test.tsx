import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
} from "@hitch/protocol";
import { App } from "../src/App";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const baseSlot: NodeAgentSlotConfig = {
  adapter: { slot: "codex" },
  label: "Codex",
  enabled: true,
  binary_path: null,
  default_model: "gpt-5.4",
  default_effort: "medium",
  default_provider: null,
  args: [],
  extra_env: {},
  opens_as: "follow_default",
  tui_command: null,
  tui_extra_args: [],
};

function makeSettings(): NodeSettingsSnapshot {
  return {
    external_skill_sync: { enabled: false, targets: ["shared"] },
    node_id: "local",
    display_name: "MacBook-Pro",
    os_arch: "darwin-aarch64",
    daemon_version: "2.0.0",
    config_revision: 1,
    worktree_root: "/Users/dev/worktrees",
    enable_os_sandbox: false,
    auto_allow_command_prefixes: [],
    today_api_spent_usd: 0,
    daily_api_cap_usd: 15,
    builtin_pi_providers: [],
    agent_configs: [
      { ...baseSlot, adapter: { slot: "codex" }, label: "Codex", enabled: true },
      { ...baseSlot, adapter: { slot: "antigravity" }, label: "Antigravity", enabled: true, default_model: "gemini-neon" },
    ],
    agent_probes: [],
  };
}

async function mountApp(options: {
  initialStorage?: Record<string, string>;
  replies?: Record<string, unknown>;
} = {}) {
  const storage = new Map<string, string>(Object.entries(options.initialStorage ?? {}));
  vi.stubGlobal("localStorage", {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ node_id: "local", display_name: "MacBook-Pro" }),
    }),
  );
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () =>
    Object.assign(new EventTarget(), { matches: false, addListener: vi.fn(), removeListener: vi.fn() }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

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
    "turn.continuation_list": { continuations: [] },
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      cooldowns: [],
      budget: {
        node_id: target_node_id,
        utc_date: "2026-12-27",
        today_spent_usd: 0,
        daily_cap_usd: 15,
        budget_reached: false,
        entries: [],
      },
    }),
    "hosts.list": { local_node_id: "local", local_display_name: "MacBook-Pro", servers: [], ssh_targets: [] },
    "node.settings_get": makeSettings(),
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
    "node.agents_probe": [],
    "agent.capabilities_refresh": {
      entries: [
        {
          adapter_slot: "codex",
          capability_source_version: "1",
          models: ["gpt-5.4"],
          modes: [],
          has_model_select: true,
          authority: "authoritative",
          stale_reason: null,
          probed_at_ms: 1,
        },
      ],
      degraded_slots: [],
    } satisfies AgentCapabilitiesRefreshResult,
    "thread.list": [],
    "inbox.list": [],
    "project.upsert": (params: { project_id: string; name: string; conventions_path: string | null; max_auto_cycles: number; verify_commands: string[] }) => ({
      ...params,
      last_hlc_key: "hlc-1",
    }),
    "mount.upsert": (params: {
      mount_id: string;
      project_id: string;
      node_id: string;
      role: string;
      local_path: string;
      strategy_kind: string;
      worktree_include: string[];
      setup_commands: string[];
      verify_commands: string[];
    }) => ({
      ...params,
      deleted: false,
      last_hlc_key: "hlc-2",
    }),
    ...(options.replies ?? {}),
  };

  const calls: { method: string; params: unknown }[] = [];
  type MockSocket = {
    onmessage: null | ((message: { data: string }) => void);
    onopen: null | (() => void);
    onclose: null | (() => void);
    close: ReturnType<typeof vi.fn>;
    send: (data: string | Uint8Array) => void;
  };
  const sockets: MockSocket[] = [];
  const createSocket = (): MockSocket => {
    const socket: MockSocket = {
      onmessage: null,
      onopen: null,
      onclose: null,
      close: vi.fn(),
      send(data: string | Uint8Array) {
        if (typeof data !== "string") return;
        const { id, method, params } = JSON.parse(data);
        calls.push({ method, params });
        if (/^(bot|group|takeover|board)\./.test(method) || /^inbox\..*proposal/.test(method)) {
          socket.onmessage!({
            data: JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32004, message: "disabled" } }),
          });
          return;
        }
        const deliverError = (err: unknown) => {
          socket.onmessage?.({
            data: JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
            }),
          });
        };
        try {
          const reply = replies[method];
          const result = typeof reply === "function" ? reply(params) : reply;
          if (result && typeof (result as PromiseLike<unknown>).then === "function") {
            void Promise.resolve(result).then(
              resolved => {
                socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, result: resolved }) });
              },
              deliverError,
            );
          } else {
            socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
          }
        } catch (err) {
          deliverError(err);
        }
      },
    };
    sockets.push(socket);
    return socket;
  };

  render(<App socketFactory={() => createSocket() as unknown as WebSocket} />);
  await act(async () => sockets[0]!.onopen!());

  return { calls, storage, replies, sockets };
}

describe("Slim 4-item navigation, workspace sidebar scope & disabled retired polling in App", () => {
  it("renders 4-item slim navigation (retiring 变更 and 资源与追踪) and hides OrcaSidebar on non-workspace pages", async () => {
    const { calls } = await mountApp();

    // First rail button is named 工作区, and retired nav items are absent
    const workspaceBtn = screen.getByRole("button", { name: "工作区" });
    expect(workspaceBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "对话" })).toBeNull();
    expect(screen.queryByRole("button", { name: "看板" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Bots" })).toBeNull();
    expect(screen.queryByRole("button", { name: "变更" })).toBeNull();
    expect(screen.queryByRole("button", { name: "资源与追踪" })).toBeNull();

    // Sidebar is visible in workspace view and has no Bots region
    expect(screen.getByRole("textbox", { name: "筛选项目与工作区" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Bots 列表" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "审批" }));
    expect(screen.queryByRole("textbox", { name: "筛选项目与工作区" })).toBeNull();
    expect(screen.getByRole("button", { name: "切换侧栏" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("region", { name: "跨会话审批" })).toBeTruthy();
    for (const navLabel of ["网格主机", "设备设置"]) {
      fireEvent.click(screen.getByRole("button", { name: navLabel }));
      expect(screen.queryByRole("textbox", { name: "筛选项目与工作区" })).toBeNull();
      expect(screen.queryByRole("button", { name: "切换侧栏" })).toBeNull();
    }

    // Switch back to 工作区 -> OrcaSidebar reappears cleanly
    fireEvent.click(workspaceBtn);
    expect(screen.getByRole("textbox", { name: "筛选项目与工作区" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "切换侧栏" })).toBeTruthy();

    // Verify no retired board/bot/group/takeover/proposal/observability RPCs were called during init or navigation
    const methods = calls.map(c => c.method);
    for (const method of methods) {
      expect(method).not.toMatch(/^(board|bot|group|takeover|observability)\./);
      expect(method).not.toMatch(/^inbox\..*proposal/);
    }
  });

  it("opens real 新建项目 dialog from OrcaSidebar and creates project + mount via project.upsert / mount.upsert (P1-4)", async () => {
    const { calls } = await mountApp();

    // Clicking 新建项目 opens the 新建项目 dialog (NOT 新建 Worker)
    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "新建 Worker" })).toBeNull();

    fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "Hitch Core" } });
    fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: "/Users/dev/hitch-core" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });

    const projectCall = calls.find(c => c.method === "project.upsert");
    const mountCall = calls.find(c => c.method === "mount.upsert");
    expect(projectCall).toBeTruthy();
    expect((projectCall!.params as { name: string }).name).toBe("Hitch Core");
    expect(mountCall).toBeTruthy();
    expect((mountCall!.params as { local_path: string; node_id: string }).local_path).toBe("/Users/dev/hitch-core");
    expect((mountCall!.params as { local_path: string; node_id: string }).node_id).toBe("local");

    // Dialog closes and created project appears in OrcaSidebar
    expect(screen.queryByRole("dialog", { name: "新建项目" })).toBeNull();
    expect(screen.getByRole("region", { name: "项目 Hitch Core" })).toBeTruthy();
  });

  it("P1-A: falls back to displayed online local node on submit when selected remote node goes offline after host refresh", async () => {
    vi.useFakeTimers();
    try {
      let remoteOnline = true;
      const { calls, sockets } = await mountApp({
        replies: {
          "hosts.list": () => ({
            local_node_id: "local",
            local_display_name: "MacBook-Pro",
            servers: [
              {
                node_id: "remote-1",
                alias: "GPU-Box",
                online: remoteOnline,
                latency_ms: remoteOnline ? 12 : null,
              },
            ],
            ssh_targets: [],
          }),
        },
      });

      fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
      const nodeSelect = screen.getByLabelText("目标设备") as HTMLSelectElement;
      fireEvent.change(nodeSelect, { target: { value: "remote-1" } });
      expect(nodeSelect.value).toBe("remote-1");

      fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "Remote Fallback App" } });
      fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: "/workspace/fallback-app" } });

      // Remote node goes offline and hosts list refreshes via reconnect
      remoteOnline = false;
      await act(async () => {
        sockets[sockets.length - 1]!.onclose!();
        await vi.advanceTimersByTimeAsync(1500);
      });
      await act(async () => {
        sockets[sockets.length - 1]!.onopen!();
      });

      // Dropdown displays online local node, and submitting mounts to "local" (NEVER offline "remote-1")
      expect((screen.getByLabelText("目标设备") as HTMLSelectElement).value).toBe("local");
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
      });

      const mountCall = calls.find(c => c.method === "mount.upsert");
      expect(mountCall).toBeTruthy();
      expect((mountCall!.params as { node_id: string }).node_id).toBe("local");
      expect(calls.filter(c => c.method === "mount.upsert" && (c.params as { node_id: string }).node_id === "remote-1")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("P1-B: reuses created project_id and mount_id on retry when mount.upsert fails after project.upsert succeeds", async () => {
    let mountAttempts = 0;
    const { calls } = await mountApp({
      replies: {
        "mount.upsert": (params: {
          mount_id: string;
          project_id: string;
          node_id: string;
          role: string;
          local_path: string;
          strategy_kind: string;
          worktree_include: string[];
          setup_commands: string[];
          verify_commands: string[];
        }) => {
          mountAttempts += 1;
          if (mountAttempts === 1) {
            throw new Error("path does not exist");
          }
          return {
            ...params,
            deleted: false,
            last_hlc_key: "hlc-2",
          };
        },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "Retry Project" } });
    fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: "/invalid/path" } });

    // First attempt: project.upsert succeeds, mount.upsert fails -> dialog stays open with error
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });
    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeTruthy();
    expect(screen.getByText(/path does not exist/)).toBeTruthy();

    const firstProjectCalls = calls.filter(c => c.method === "project.upsert");
    const firstMountCalls = calls.filter(c => c.method === "mount.upsert");
    expect(firstProjectCalls).toHaveLength(1);
    expect(firstMountCalls).toHaveLength(1);
    const createdProjectId = (firstProjectCalls[0]!.params as { project_id: string }).project_id;
    const stableMountId = (firstMountCalls[0]!.params as { mount_id: string }).mount_id;

    // User fixes path and retries -> MUST NOT create a second project, reuses original project_id & mount_id
    fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: "/valid/path" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });

    expect(screen.queryByRole("dialog", { name: "新建项目" })).toBeNull();
    const allProjectCalls = calls.filter(c => c.method === "project.upsert");
    const allMountCalls = calls.filter(c => c.method === "mount.upsert");
    expect(allProjectCalls).toHaveLength(1);
    expect(allMountCalls).toHaveLength(2);
    expect((allMountCalls[1]!.params as { project_id: string; mount_id: string; local_path: string })).toMatchObject({
      project_id: createdProjectId,
      mount_id: stableMountId,
      local_path: "/valid/path",
    });
    expect(screen.getAllByRole("region", { name: "项目 Retry Project" })).toHaveLength(1);
  });

  it("W3-R1-R3 #1: aborts mount.upsert and keeps draft when remote-1 goes offline via background hosts.list during delayed project.upsert", async () => {
    let hostsCallCount = 0;
    let resolveBackgroundHosts: ((value: unknown) => void) | undefined;
    let resolveDelayedProject: ((value: unknown) => void) | undefined;
    let capturedProjectParams: { project_id: string; name: string; conventions_path: string | null; max_auto_cycles: number; verify_commands: string[] } | undefined;

    const { calls } = await mountApp({
      replies: {
        "hosts.list": () => {
          hostsCallCount += 1;
          if (hostsCallCount === 1) {
            return {
              local_node_id: "local",
              local_display_name: "MacBook-Pro",
              servers: [{ node_id: "remote-1", alias: "GPU-Box", online: true, latency_ms: 12 }],
              ssh_targets: [],
            };
          }
          if (hostsCallCount === 2) {
            return new Promise(resolve => {
              resolveBackgroundHosts = resolve;
            });
          }
          return {
            local_node_id: "local",
            local_display_name: "MacBook-Pro",
            servers: [{ node_id: "remote-1", alias: "GPU-Box", online: false, latency_ms: null }],
            ssh_targets: [],
          };
        },
        "project.upsert": (params: { project_id: string; name: string; conventions_path: string | null; max_auto_cycles: number; verify_commands: string[] }) => {
          capturedProjectParams = params;
          return new Promise(resolve => {
            resolveDelayedProject = resolve;
          });
        },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    expect(resolveBackgroundHosts).toBeTruthy();

    const nodeSelect = screen.getByLabelText("目标设备") as HTMLSelectElement;
    fireEvent.change(nodeSelect, { target: { value: "remote-1" } });
    expect(nodeSelect.value).toBe("remote-1");

    fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "Async Node Race" } });
    fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: "/workspace/race" } });

    // Submit starts delayed project.upsert
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });
    expect(resolveDelayedProject).toBeTruthy();
    expect(capturedProjectParams).toBeTruthy();

    // While project.upsert is in flight, background hosts.list marks remote-1 offline
    await act(async () => {
      resolveBackgroundHosts!({
        local_node_id: "local",
        local_display_name: "MacBook-Pro",
        servers: [{ node_id: "remote-1", alias: "GPU-Box", online: false, latency_ms: null }],
        ssh_targets: [],
      });
    });
    expect((screen.getByLabelText("目标设备") as HTMLSelectElement).value).toBe("local");

    // Now delayed project.upsert resolves -> MUST abort mount.upsert (never mount to offline remote-1)
    await act(async () => {
      resolveDelayedProject!({
        ...capturedProjectParams!,
        last_hlc_key: "hlc-1",
      });
    });

    expect(calls.filter(c => c.method === "mount.upsert")).toHaveLength(0);
    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeTruthy();
    expect(screen.getByText(/目标节点已离线/)).toBeTruthy();

    // User confirms online local node and retries -> skips project.upsert, mounts to local reusing project_id
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });

    expect(screen.queryByRole("dialog", { name: "新建项目" })).toBeNull();
    expect(calls.filter(c => c.method === "project.upsert")).toHaveLength(1);
    const mountCalls = calls.filter(c => c.method === "mount.upsert");
    expect(mountCalls).toHaveLength(1);
    expect(mountCalls[0]!.params).toMatchObject({
      project_id: capturedProjectParams!.project_id,
      node_id: "local",
      local_path: "/workspace/race",
    });
    expect(screen.getAllByRole("region", { name: "项目 Async Node Race" })).toHaveLength(1);
  });

  it("W3-R1-R3 #2: reuses the exact same project_id on retry after initial project.upsert timeout failure", async () => {
    let projectAttempts = 0;
    let rejectFirstProject: ((err: Error) => void) | undefined;

    const { calls } = await mountApp({
      replies: {
        "project.upsert": (params: { project_id: string; name: string; conventions_path: string | null; max_auto_cycles: number; verify_commands: string[] }) => {
          projectAttempts += 1;
          if (projectAttempts === 1) {
            return new Promise((_, reject) => {
              rejectFirstProject = reject;
            });
          }
          return {
            ...params,
            last_hlc_key: "hlc-2",
          };
        },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "Timeout Idempotent" } });
    fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: "/workspace/idempotent" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });
    expect(rejectFirstProject).toBeTruthy();

    // Simulate timeout failure on first project.upsert
    await act(async () => {
      rejectFirstProject!(new Error("project.upsert timeout"));
    });

    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeTruthy();
    expect(screen.getByText(/project\.upsert timeout/)).toBeTruthy();
    expect(calls.filter(c => c.method === "mount.upsert")).toHaveLength(0);

    // Direct retry -> MUST send exact same project_id
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });

    expect(screen.queryByRole("dialog", { name: "新建项目" })).toBeNull();
    const projectCalls = calls.filter(c => c.method === "project.upsert");
    expect(projectCalls).toHaveLength(2);
    const firstId = (projectCalls[0]!.params as { project_id: string }).project_id;
    const secondId = (projectCalls[1]!.params as { project_id: string }).project_id;
    expect(firstId).toBeTruthy();
    expect(secondId).toBe(firstId);

    const mountCalls = calls.filter(c => c.method === "mount.upsert");
    expect(mountCalls).toHaveLength(1);
    expect((mountCalls[0]!.params as { project_id: string }).project_id).toBe(firstId);
    expect(screen.getAllByRole("region", { name: "项目 Timeout Idempotent" })).toHaveLength(1);
  });

  it("W3-R1-R3 #3: guards close/cancel while mount.upsert is in flight and allows safe retry after failure without duplicate projects", async () => {
    let mountAttempts = 0;
    let rejectFirstMount: ((err: Error) => void) | undefined;

    const { calls } = await mountApp({
      replies: {
        "mount.upsert": (params: {
          mount_id: string;
          project_id: string;
          node_id: string;
          role: string;
          local_path: string;
          strategy_kind: string;
          worktree_include: string[];
          setup_commands: string[];
          verify_commands: string[];
        }) => {
          mountAttempts += 1;
          if (mountAttempts === 1) {
            return new Promise((_, reject) => {
              rejectFirstMount = reject;
            });
          }
          return {
            ...params,
            deleted: false,
            last_hlc_key: "hlc-3",
          };
        },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "InFlight Guard" } });
    fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: "/workspace/inflight" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });
    expect(rejectFirstMount).toBeTruthy();

    // While mount.upsert is in flight, cancel is disabled and close/Escape cannot dismiss dialog or drop draft
    const cancelBtn = screen.getByRole("button", { name: "取消" }) as HTMLButtonElement;
    expect(cancelBtn.disabled).toBe(true);
    fireEvent.click(cancelBtn);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    fireEvent.keyDown(screen.getByRole("dialog", { name: "新建项目" }), { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeTruthy();

    // First mount.upsert fails -> dialog remains open, cancel re-enabled, error visible
    await act(async () => {
      rejectFirstMount!(new Error("mount failed"));
    });
    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeTruthy();
    expect(screen.getByText(/mount failed/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "取消" }) as HTMLButtonElement).disabled).toBe(false);

    // Retry succeeds without calling project.upsert again and reuses original project_id & mount_id
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });
    expect(screen.queryByRole("dialog", { name: "新建项目" })).toBeNull();

    const projectCalls = calls.filter(c => c.method === "project.upsert");
    const mountCalls = calls.filter(c => c.method === "mount.upsert");
    expect(projectCalls).toHaveLength(1);
    expect(mountCalls).toHaveLength(2);
    expect(mountCalls[1]!.params).toMatchObject({
      project_id: (projectCalls[0]!.params as { project_id: string }).project_id,
      mount_id: (mountCalls[0]!.params as { mount_id: string }).mount_id,
    });
    expect(screen.getAllByRole("region", { name: "项目 InFlight Guard" })).toHaveLength(1);
  });

  it("W3-R1-R4 #1: blocks mount.upsert when hosts.list (remote-1 offline) and project.upsert resolve back-to-back in the same microtask without React render in between", async () => {
    let hostsCallCount = 0;
    let resolveBackgroundHosts: ((value: unknown) => void) | undefined;
    let resolveDelayedProject: ((value: unknown) => void) | undefined;
    let capturedProjectParams: { project_id: string; name: string; conventions_path: string | null; max_auto_cycles: number; verify_commands: string[] } | undefined;

    const { calls } = await mountApp({
      replies: {
        "hosts.list": () => {
          hostsCallCount += 1;
          if (hostsCallCount === 1) {
            return {
              local_node_id: "local",
              local_display_name: "MacBook-Pro",
              servers: [{ node_id: "remote-1", alias: "GPU-Box", online: true, latency_ms: 12 }],
              ssh_targets: [],
            };
          }
          if (hostsCallCount === 2) {
            return new Promise(resolve => {
              resolveBackgroundHosts = resolve;
            });
          }
          return {
            local_node_id: "local",
            local_display_name: "MacBook-Pro",
            servers: [{ node_id: "remote-1", alias: "GPU-Box", online: true, latency_ms: 12 }],
            ssh_targets: [],
          };
        },
        "project.upsert": (params: { project_id: string; name: string; conventions_path: string | null; max_auto_cycles: number; verify_commands: string[] }) => {
          capturedProjectParams = params;
          return new Promise(resolve => {
            resolveDelayedProject = resolve;
          });
        },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    expect(resolveBackgroundHosts).toBeTruthy();

    fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "remote-1" } });
    fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "Same Microtask Race" } });
    fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: "/workspace/microtask-race" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });
    expect(resolveDelayedProject).toBeTruthy();
    expect(capturedProjectParams).toBeTruthy();

    // Resolve hosts.list (marking remote-1 offline) and project.upsert back-to-back inside a single callback
    // with NO React render in between
    await act(async () => {
      resolveBackgroundHosts!({
        local_node_id: "local",
        local_display_name: "MacBook-Pro",
        servers: [{ node_id: "remote-1", alias: "GPU-Box", online: false, latency_ms: null }],
        ssh_targets: [],
      });
      resolveDelayedProject!({
        ...capturedProjectParams!,
        last_hlc_key: "hlc-1",
      });
    });

    expect(calls.filter(c => c.method === "mount.upsert")).toHaveLength(0);
    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeTruthy();
    expect(screen.getByText(/目标节点已离线/)).toBeTruthy();
  });

  it("W3-R1-R4 #2: blocks mount.upsert and shows explicit error when post-project hosts.list refresh rejects, then retries reusing the same project_id once refresh recovers", async () => {
    let hostsCallCount = 0;
    let shouldFailPostProjectHosts = true;

    const { calls } = await mountApp({
      replies: {
        "hosts.list": () => {
          hostsCallCount += 1;
          if (hostsCallCount <= 2) {
            return {
              local_node_id: "local",
              local_display_name: "MacBook-Pro",
              servers: [{ node_id: "remote-1", alias: "GPU-Box", online: true, latency_ms: 12 }],
              ssh_targets: [],
            };
          }
          if (shouldFailPostProjectHosts) {
            return Promise.reject(new Error("hosts.list network error"));
          }
          return {
            local_node_id: "local",
            local_display_name: "MacBook-Pro",
            servers: [{ node_id: "remote-1", alias: "GPU-Box", online: true, latency_ms: 14 }],
            ssh_targets: [],
          };
        },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "remote-1" } });
    fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "Hosts Refresh Reject" } });
    fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: "/workspace/refresh-reject" } });

    // First submit: project.upsert succeeds, then post-project hosts.list refresh rejects
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });

    const projectCallsAfterFirst = calls.filter(c => c.method === "project.upsert");
    expect(projectCallsAfterFirst).toHaveLength(1);
    const createdProjectId = (projectCallsAfterFirst[0]!.params as { project_id: string }).project_id;
    expect(calls.filter(c => c.method === "mount.upsert")).toHaveLength(0);
    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeTruthy();
    expect(screen.getByText(/刷新主机状态失败/)).toBeTruthy();

    // Hosts refresh recovers -> retry succeeds without duplicate project.upsert and reuses same project_id
    shouldFailPostProjectHosts = false;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });

    expect(screen.queryByRole("dialog", { name: "新建项目" })).toBeNull();
    expect(calls.filter(c => c.method === "project.upsert")).toHaveLength(1);
    const mountCalls = calls.filter(c => c.method === "mount.upsert");
    expect(mountCalls).toHaveLength(1);
    expect(mountCalls[0]!.params).toMatchObject({
      project_id: createdProjectId,
      node_id: "remote-1",
      local_path: "/workspace/refresh-reject",
    });
    expect(screen.getAllByRole("region", { name: "项目 Hosts Refresh Reject" })).toHaveLength(1);
  });

  it("W3-R1-R5: aborts mount.upsert and keeps draft when pre-mount refresh A is superseded by concurrent refresh B (A rejects and is skipped by version), then retries reusing same project_id after B resolves", async () => {
    let hostsCallCount = 0;
    let rejectRefreshA: ((reason?: unknown) => void) | undefined;
    let resolveRefreshB: ((value: unknown) => void) | undefined;

    const { calls } = await mountApp({
      replies: {
        "hosts.list": () => {
          hostsCallCount += 1;
          if (hostsCallCount <= 2) {
            return {
              local_node_id: "local",
              local_display_name: "MacBook-Pro",
              servers: [{ node_id: "remote-1", alias: "GPU-Box", endpoint_url: "http://remote-1:9400", enabled_agents: [], online: true, latency_ms: 12 }],
              ssh_targets: [],
            };
          }
          if (hostsCallCount === 3) {
            // Pre-mount refresh A
            return new Promise((_resolve, reject) => {
              rejectRefreshA = reject;
            });
          }
          if (hostsCallCount === 4) {
            // Concurrent refresh B triggered while A is still in flight
            return new Promise(resolve => {
              resolveRefreshB = resolve;
            });
          }
          return {
            local_node_id: "local",
            local_display_name: "MacBook-Pro",
            servers: [{ node_id: "remote-1", alias: "GPU-Box", endpoint_url: "http://remote-1:9400", enabled_agents: [], online: false, latency_ms: null }],
            ssh_targets: [],
          };
        },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "remote-1" } });
    fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "Concurrent Hosts Refresh" } });
    fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: "/workspace/concurrent-refresh" } });

    // Submit starts project.upsert (resolves immediately) and then pre-mount refresh A (in flight)
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });
    expect(rejectRefreshA).toBeTruthy();

    // Trigger concurrent refresh B from the Remote Hosts page while refresh A is still pending
    fireEvent.click(screen.getByRole("button", { name: "网格主机", hidden: true }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "刷新主机列表", hidden: true }));
    });
    expect(resolveRefreshB).toBeTruthy();

    // Refresh A rejects after being superseded by refresh B -> version check skips throw, returns null
    await act(async () => {
      rejectRefreshA!(new Error("stale refresh A failed"));
    });

    const projectCallsAfterFirst = calls.filter(c => c.method === "project.upsert");
    expect(projectCallsAfterFirst).toHaveLength(1);
    const createdProjectId = (projectCallsAfterFirst[0]!.params as { project_id: string }).project_id;
    expect(calls.filter(c => c.method === "mount.upsert")).toHaveLength(0);
    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeTruthy();
    expect(screen.getByText(/并发刷新/)).toBeTruthy();

    // Concurrent refresh B finishes reporting remote-1 offline -> return to workspace and retry on online local node
    await act(async () => {
      resolveRefreshB!({
        local_node_id: "local",
        local_display_name: "MacBook-Pro",
        servers: [{ node_id: "remote-1", alias: "GPU-Box", endpoint_url: "http://remote-1:9400", enabled_agents: [], online: false, latency_ms: null }],
        ssh_targets: [],
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "工作区", hidden: true }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建项目" }));
    });

    expect(screen.queryByRole("dialog", { name: "新建项目" })).toBeNull();
    expect(calls.filter(c => c.method === "project.upsert")).toHaveLength(1);
    const mountCalls = calls.filter(c => c.method === "mount.upsert");
    expect(mountCalls).toHaveLength(1);
    expect(mountCalls[0]!.params).toMatchObject({
      project_id: createdProjectId,
      node_id: "local",
      local_path: "/workspace/concurrent-refresh",
    });
    expect(screen.getAllByRole("region", { name: "项目 Concurrent Hosts Refresh" })).toHaveLength(1);
  });
});
