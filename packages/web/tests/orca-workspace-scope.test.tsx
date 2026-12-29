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
        try {
          const reply = replies[method];
          const result = typeof reply === "function" ? reply(params) : reply;
          socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
        } catch (err) {
          socket.onmessage!({
            data: JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
            }),
          });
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

describe("Item 81: Slim 6-item navigation, workspace sidebar scope & disabled bot/board polling in App", () => {
  it("renders 6-item slim navigation (retaining 资源与追踪 and 网格主机, retiring 看板 and Bots) and hides OrcaSidebar on non-workspace pages", async () => {
    const { calls } = await mountApp();

    // First rail button is named 工作区 (not 对话), and 看板 / Bots are removed
    const workspaceBtn = screen.getByRole("button", { name: "工作区" });
    expect(workspaceBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "对话" })).toBeNull();
    expect(screen.queryByRole("button", { name: "看板" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Bots" })).toBeNull();

    // Sidebar is visible in workspace view and has no Bots region
    expect(screen.getByRole("textbox", { name: "筛选对话" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Bots 列表" })).toBeNull();

    // Switch across all 5 non-workspace rail items (including 资源与追踪 and 网格主机)
    for (const navLabel of ["资源与追踪", "审批", "变更", "网格主机", "设备设置"]) {
      fireEvent.click(screen.getByRole("button", { name: navLabel }));
      expect(screen.queryByRole("textbox", { name: "筛选对话" })).toBeNull();
      expect(screen.queryByRole("button", { name: "切换侧栏" })).toBeNull();
    }

    // Switch back to 工作区 -> OrcaSidebar reappears cleanly
    fireEvent.click(workspaceBtn);
    expect(screen.getByRole("textbox", { name: "筛选对话" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "切换侧栏" })).toBeTruthy();

    // Verify no retired board/bot/group/takeover/proposal RPCs were called during init or navigation
    const methods = calls.map(c => c.method);
    for (const method of methods) {
      expect(method).not.toMatch(/^(board|bot|group|takeover)\./);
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
});
