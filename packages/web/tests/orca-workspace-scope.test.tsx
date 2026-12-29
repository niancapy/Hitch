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
  const socket = {
    onmessage: null as null | ((message: { data: string }) => void),
    onopen: null as null | (() => void),
    onclose: null as null | (() => void),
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
      const reply = replies[method];
      const result = typeof reply === "function" ? reply(params) : reply;
      socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
    },
  };

  render(<App socketFactory={() => socket as unknown as WebSocket} />);
  await act(async () => socket.onopen!());

  return { calls, storage };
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
});
