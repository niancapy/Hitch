import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  NodeSettingsSnapshot,
  ProjectMount,
  ProjectSummary,
  PtySessionSummary,
  ThreadSummary,
} from "@hitch/protocol";
import { App } from "../src/App";
import {
  ACTIVE_WORKSPACE_STORAGE_KEY,
  HOME_WORKSPACE_ID,
  WORKSPACE_TABS_STORAGE_KEY,
} from "../src/workspaceTabs";

vi.mock("../src/TerminalSession", () => ({
  default: ({ session }: { session: PtySessionSummary }) => (
    <div data-testid={`terminal-pane-${session.pty_id}`} data-running={String(session.running)} data-exit-code={String(session.exit_code)}>
      <span>{session.title ?? session.pty_id}</span>
    </div>
  ),
}));

beforeEach(() => {
  const bag = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => bag.get(k) ?? null,
    setItem: (k: string, v: string) => { bag.set(k, String(v)); },
    removeItem: (k: string) => { bag.delete(k); },
    clear: () => { bag.clear(); },
    key: (i: number) => Array.from(bag.keys())[i] ?? null,
    get length() { return bag.size; },
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ node_id: "local", display_name: "MacBook-Pro" }),
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeSettings(overrides: Partial<NodeSettingsSnapshot> = {}): NodeSettingsSnapshot {
  return {
    external_skill_sync: { enabled: false, targets: ["shared"] },
    node_id: "local",
    display_name: "MacBook-Pro",
    os_arch: "macOS arm64",
    daemon_version: "2.0.0",
    config_revision: 1,
    worktree_root: "/tmp/worktrees",
    enable_os_sandbox: false,
    auto_allow_command_prefixes: [],
    today_api_spent_usd: 0,
    daily_api_cap_usd: 15,
    agent_configs: [
      {
        adapter: { slot: "codex" },
        enabled: true,
        label: "Codex",
        binary_path: null,
        default_provider: null,
        default_model: "gpt-5.4",
        default_effort: "high",
        args: [],
        extra_env: {},
        opens_as: "chat",
        tui_command: null,
        tui_extra_args: [],
      },
    ],
    builtin_pi_providers: [],
    agent_probes: [],
    ...overrides,
  };
}

function makeProject(id = "proj-1", overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    project_id: id,
    name: "Hitch",
    conventions_path: null,
    max_auto_cycles: 3,
    verify_commands: [],
    mount_count: 1,
    active_issue_count: 0,
    last_hlc_key: "1",
    ...overrides,
  };
}

function makeMount(id = "mnt-1", overrides: Partial<ProjectMount> = {}): ProjectMount {
  return {
    mount_id: id,
    project_id: "proj-1",
    node_id: "local",
    role: "primary-dev",
    local_path: "/Users/dev/Code/Hitch",
    label: "Hitch-Main",
    strategy_kind: "in_place_exclusive",
    worktree_include: [],
    setup_commands: [],
    verify_commands: [],
    last_hlc_key: "1",
    deleted: false,
    ...overrides,
  };
}

function makeThread(id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    thread_id: id,
    origin_node_id: "local",
    trace_id: `tr-${id}`,
    thread_kind: "direct",
    project_id: null,
    issue_id: null,
    bot_id: null,
    adapter: { slot: "codex" },
    permission_mode: "ask",
    workspace_path: null,
    last_seq: 0,
    status: "idle",
    created_at_ms: 1_700_000_000_000,
    updated_at_ms: 1_700_000_000_000,
    ...overrides,
  };
}

function makePty(id: string, overrides: Partial<PtySessionSummary> = {}): PtySessionSummary {
  return {
    pty_id: id,
    origin_node_id: "local",
    session_kind: { kind: "plain_shell", shell_override: null },
    title: id,
    project_id: null,
    mount_id: null,
    cwd: "/Users/dev/Code/Hitch",
    cols: 100,
    rows: 30,
    current_byte_offset: 0,
    running: true,
    exit_code: null,
    ...overrides,
  };
}

type FakeSocket = {
  onmessage: null | ((message: { data: string }) => void);
  onopen: null | (() => void);
  onclose: null | (() => void);
  close: () => void;
  send: (data: string | Uint8Array) => void;
};

type MountOptions = {
  projects?: ProjectSummary[];
  mounts?: ProjectMount[];
  threads?: ThreadSummary[];
  terminals?: PtySessionSummary[];
  replies?: Record<string, unknown>;
};

async function mountApp(options: MountOptions = {}) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() =>
      Object.assign(new EventTarget(), { matches: false, addListener: vi.fn(), removeListener: vi.fn() }),
    ),
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

  const nodeSettings = makeSettings();
  const replies: Record<string, unknown> = {
    "prefs.ui_surface_get": {
      theme: "light",
      default_worker_mode: "chat",
      auto_open_project_shell: false,
      terminal_font_family: "monospace",
      terminal_font_size: 13,
      terminal_cursor_style: "block",
      terminal_scrollback_lines: 5000,
      terminal_copy_on_select: false,
      terminal_right_click_paste: true,
      terminal_shell_override: null,
      terminal_custom_args: [],
    },
    "project.list": options.projects ?? [],
    "mount.list": options.mounts ?? [],
    "pty.list": options.terminals ?? [],
    "worker.profile_list": [],
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      cooldowns: [],
      budget: {
        node_id: target_node_id,
        utc_date: "2026-12-29",
        today_spent_usd: 0,
        daily_cap_usd: 15,
        budget_reached: false,
        entries: [],
      },
    }),
    "hosts.list": { local_node_id: "local", local_display_name: "MacBook-Pro", servers: [], ssh_targets: [] },
    "node.settings_get": nodeSettings,
    "node.builtin_pi_providers_get": (params?: { target_node_id?: string }) => ({
      node_id: params?.target_node_id ?? "local",
      config_revision: 1,
      providers: [],
    }),
    "node.agents_probe": [],
    "agent.capabilities_refresh": { entries: [], degraded_slots: [] } satisfies AgentCapabilitiesRefreshResult,
    "thread.list": options.threads ?? [],
    "thread.subscribe": [],
    "thread.unsubscribe": { unsubscribed: true },
    "orchestrator.tasks_list": ({ parent_thread_id }: { parent_thread_id: string }) => ({ parent_thread_id, hold: false, tasks: [], runs: [] }),
    "thread.queue_list": { items: [] },
    "thread.prompt": "turn-1",
    "thread.set_model": {},
    "inbox.list": [],
    "inbox.list_proposals": [],
    "bot.binding_list": [],
    "inbox.resolve_permission": { ok: true },
    "pty.kill": { ok: true },
    ...(options.replies ?? {}),
  };

  const calls: { method: string; params: unknown }[] = [];
  const sockets: FakeSocket[] = [];

  const createSocket = () => {
    const socket: FakeSocket = {
      onmessage: null,
      onopen: null,
      onclose: null,
      close: vi.fn(),
      send(data: string | Uint8Array) {
        if (typeof data !== "string") return;
        const req = JSON.parse(data) as { id?: string; method: string; params?: unknown };
        calls.push({ method: req.method, params: req.params });
        if (!req.id) return;
        const reply = replies[req.method];
        const value = typeof reply === "function" ? reply(req.params, calls) : reply;
        const respond = (resolved: unknown) => {
          queueMicrotask(() => {
            if (resolved instanceof Error) {
              socket.onmessage?.({
                data: JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: resolved.message } }),
              });
            } else {
              socket.onmessage?.({
                data: JSON.stringify({ jsonrpc: "2.0", id: req.id, result: resolved ?? null }),
              });
            }
          });
        };
        if (value && typeof (value as PromiseLike<unknown>).then === "function") {
          (value as Promise<unknown>).then(respond, err => respond(err instanceof Error ? err : new Error(String(err))));
        } else {
          respond(value);
        }
      },
    };
    sockets.push(socket);
    return socket as unknown as WebSocket;
  };

  render(<App socketFactory={createSocket} />);
  await act(async () => {
    sockets[0]!.onopen?.();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  await waitFor(() => expect(calls.some(c => c.method === "node.settings_get")).toBe(true));
  return { calls, sockets };
}

describe("Item 83 W3-OMP-Fix4 regressions (P1-1, P1-2, P1-3)", () => {
  it("P1-1a: Home draft bound to a mounted directory migrates tab to resolvedCreatedWsId and switches active workspace without being pruned", async () => {
    const project = makeProject();
    const mount = makeMount("mnt-1", { local_path: "/Users/dev/Code/Hitch" });

    const { calls } = await mountApp({
      projects: [project],
      mounts: [mount],
      replies: {
        "thread.create": () =>
          makeThread("thr-p11a-mnt", {
            mount_id: "mnt-1",
            project_id: "proj-1",
            workspace_path: "/Users/dev/Code/Hitch",
          }),
      },
    });

    // Open a draft tab in Home and select the mounted directory
    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "选择工作目录" }));
    const dirList = screen.getByRole("list", { name: "已知项目与最近目录" });
    fireEvent.click(within(dirList).getByRole("button", { name: /\/Users\/dev\/Code\/Hitch/ }));

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "hello mounted workspace" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls.some(c => c.method === "thread.prompt" && (c.params as { thread_id: string }).thread_id === "thr-p11a-mnt")).toBe(true);
    // Active workspace migrated to mnt-1, real tab is active and NOT pruned by reconcileWorkspaceTabsStore
    expect(localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY)).toBe("mnt-1");
    expect(screen.getByRole("button", { name: "Codex · thr-p11a" }).getAttribute("aria-pressed")).toBe("true");
    // Home no longer holds the old draft tab
    const storedTabs = JSON.parse(localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY) || "{}") as Record<
      string,
      { tabs: Array<{ id: string }>; activeTabId: string | null }
    >;
    expect(storedTabs[HOME_WORKSPACE_ID]?.tabs ?? []).toEqual([]);
    expect(storedTabs["mnt-1"]?.tabs.map(t => t.id)).toEqual(["thr-p11a-mnt"]);
    expect(storedTabs["mnt-1"]?.activeTabId).toBe("thr-p11a-mnt");
  });

  it("P1-1b: Home draft targeting mounted directory whose initial subscribe fails while on Inbox -> returning to Studio preserves real tab in resolvedCreatedWsId, draft text, and Retry button", async () => {
    const project = makeProject();
    const mount = makeMount("mnt-1", { local_path: "/Users/dev/Code/Hitch" });
    let rejectSub!: (err: Error) => void;
    let allowSub = false;

    const { calls } = await mountApp({
      projects: [project],
      mounts: [mount],
      replies: {
        "thread.create": () =>
          makeThread("thr-p11b-mnt", {
            mount_id: "mnt-1",
            project_id: "proj-1",
            workspace_path: "/Users/dev/Code/Hitch",
          }),
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "thr-p11b-mnt") {
            if (allowSub) return [];
            return new Promise<unknown[]>((_res, rej) => { rejectSub = rej; });
          }
          return [];
        },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "选择工作目录" }));
    const dirList = screen.getByRole("list", { name: "已知项目与最近目录" });
    fireEvent.click(within(dirList).getByRole("button", { name: /\/Users\/dev\/Code\/Hitch/ }));

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "draft survives cross-ws inbox sub error" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-p11b-mnt")).toBe(true),
    );

    // Switch to Inbox before initial subscribe settles
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "审批" }));
      await Promise.resolve();
    });

    // Initial subscribe fails while user is on Inbox
    await act(async () => {
      rejectSub(new Error("cross-ws subscribe failed during inbox"));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Return to Studio workspace
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "工作区" }));
      await Promise.resolve();
    });

    // MUST land in mnt-1 with real tab preserved (never pruned), draft text intact, error alert and Retry button visible
    expect(localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY)).toBe("mnt-1");
    expect(screen.getByRole("button", { name: "Codex · thr-p11b" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("draft survives cross-ws inbox sub error");
    expect(screen.getByText("cross-ws subscribe failed during inbox")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试加载" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);

    // Clicking Retry succeeds and unlocks Send
    allowSub = true;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "重试加载" })).toBeNull());
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("P1-1c: Home draft targeting mounted directory receives thread.create while on Inbox and prompt rejects -> returning to Studio preserves real tab in resolvedCreatedWsId and draft text", async () => {
    const project = makeProject();
    const mount = makeMount("mnt-1", { local_path: "/Users/dev/Code/Hitch" });
    let resolveCreate!: (t: ThreadSummary) => void;

    const { calls } = await mountApp({
      projects: [project],
      mounts: [mount],
      replies: {
        "thread.create": () => new Promise<ThreadSummary>(resolve => { resolveCreate = resolve; }),
        "thread.prompt": () => new Error("prompt rejected while on inbox"),
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "选择工作目录" }));
    const dirList = screen.getByRole("list", { name: "已知项目与最近目录" });
    fireEvent.click(within(dirList).getByRole("button", { name: /\/Users\/dev\/Code\/Hitch/ }));

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "inbox create cross-ws draft" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });

    // Switch to Inbox before thread.create resolves
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "审批" }));
      await Promise.resolve();
    });

    await act(async () => {
      resolveCreate(
        makeThread("thr-p11c-mnt", {
          mount_id: "mnt-1",
          project_id: "proj-1",
          workspace_path: "/Users/dev/Code/Hitch",
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Return to Studio
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "工作区" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY)).toBe("mnt-1");
    expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-p11c-mnt")).toBe(true);
    expect(screen.getByRole("button", { name: "Codex · thr-p11c" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("inbox create cross-ws draft");
    const storedTabs = JSON.parse(localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY) || "{}") as Record<
      string,
      { tabs: Array<{ id: string }> }
    >;
    expect(storedTabs[HOME_WORKSPACE_ID]?.tabs ?? []).toEqual([]);
    expect(storedTabs["mnt-1"]?.tabs.map(t => t.id)).toEqual(["thr-p11c-mnt"]);
  });

  it("P1-2a: closing missing-summary tab during Retry thread.list drops late stale response before mutating threads so existing and newly created local tabs survive", async () => {
    const keepThread = makeThread("thr-keep-p12a");
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "thr-keep-p12a", kind: "chat", threadId: "thr-keep-p12a", nodeId: "local" },
            { id: "thr-missing-p12a", kind: "chat", threadId: "thr-missing-p12a", nodeId: "remote-1" },
          ],
          activeTabId: "thr-keep-p12a",
        },
      }),
    );

    let listCallCount = 0;
    let resolveCreate!: (t: ThreadSummary) => void;
    let resolveRetryList!: (rows: ThreadSummary[]) => void;

    await mountApp({
      threads: [keepThread],
      replies: {
        "thread.list": () => {
          listCallCount += 1;
          if (listCallCount === 1) return [keepThread];
          return new Promise<ThreadSummary[]>(resolve => { resolveRetryList = resolve; });
        },
        "thread.create": () => new Promise<ThreadSummary>(resolve => { resolveCreate = resolve; }),
      },
    });

    // Open a draft tab via the tabbar menu and start an in-flight thread.create
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "新建标签页菜单" })).getByRole("menuitem", { name: /新建 Agent 对话/ }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "create local thread during stale retry" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });

    // Switch to missing-summary tab and click Retry -> thread.list #2 is now in flight
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "对话 · thr-miss" }));
      await Promise.resolve();
    });
    const retryBtn = await screen.findByRole("button", { name: "重试加载" });
    fireEvent.click(retryBtn);
    await act(async () => {});

    // Close thr-missing-p12a while retry thread.list is still pending and focus thr-keep-p12a, then draft's thread.create resolves
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /关闭 .*thr-miss/ }));
      fireEvent.click(screen.getByRole("button", { name: "Codex · thr-keep" }));
      await Promise.resolve();
    });
    await act(async () => {
      resolveCreate(makeThread("thr-new-p12a"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Codex · thr-keep" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Codex · thr-new-" })).toBeTruthy();

    // Late stale thread.list #2 now resolves with an empty list -> MUST be dropped BEFORE mutating threads!
    await act(async () => {
      resolveRetryList([]);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Both thr-keep-p12a and thr-new-p12a MUST survive in threads & tab bar and NEVER be pruned!
    expect(screen.getByRole("button", { name: "Codex · thr-keep" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Codex · thr-new-" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /thr-miss/ })).toBeNull();
  });

  it("P1-2b: concurrent local thread.create completing while active Retry thread.list is in-flight is preserved when Retry merges threads", async () => {
    const keepThread = makeThread("thr-keep-p12b");
    const remoteThread = makeThread("thr-missing-p12b", { origin_node_id: "remote-1" });
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "thr-keep-p12b", kind: "chat", threadId: "thr-keep-p12b", nodeId: "local" },
            { id: "thr-missing-p12b", kind: "chat", threadId: "thr-missing-p12b", nodeId: "remote-1" },
          ],
          activeTabId: "thr-keep-p12b",
        },
      }),
    );

    let listCallCount = 0;
    let resolveCreate!: (t: ThreadSummary) => void;
    let resolveRetryList!: (rows: ThreadSummary[]) => void;

    await mountApp({
      threads: [keepThread],
      replies: {
        "thread.list": () => {
          listCallCount += 1;
          if (listCallCount === 1) return [keepThread];
          return new Promise<ThreadSummary[]>(resolve => { resolveRetryList = resolve; });
        },
        "thread.create": () => new Promise<ThreadSummary>(resolve => { resolveCreate = resolve; }),
      },
    });

    // Open a draft tab via the tabbar menu and kick off an in-flight thread.create
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "新建标签页菜单" })).getByRole("menuitem", { name: /新建 Agent 对话/ }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "concurrent bg create" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });

    // Switch to thr-missing-p12b and click Retry (thread.list #2 starts BEFORE thread.create resolves)
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "对话 · thr-miss" }));
      await Promise.resolve();
    });
    const retryBtn = await screen.findByRole("button", { name: "重试加载" });
    fireEvent.click(retryBtn);
    await act(async () => {});

    // Now the concurrent local thread.create resolves while Retry thread.list #2 is still in flight
    await act(async () => {
      resolveCreate(makeThread("thr-bg-p12b"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Codex · thr-bg-p" })).toBeTruthy();

    // Now Retry thread.list #2 resolves (still active on thr-missing-p12b!) WITHOUT thr-bg-p12b
    await act(async () => {
      resolveRetryList([keepThread, remoteThread]);
      await Promise.resolve();
      await Promise.resolve();
    });

    // thr-bg-p12b MUST still be preserved in threads & tab bar and NOT pruned by reconcileWorkspaceTabsStore!
    expect(screen.getByRole("button", { name: "Codex · thr-bg-p" })).toBeTruthy();
  });

  it("P1-3: event.pty_exited arriving BEFORE pty.spawn RPC response preserves running=false & exit_code and never triggers pty.kill on close", async () => {
    let resolveSpawn!: (pty: PtySessionSummary) => void;

    const { calls, sockets } = await mountApp({
      replies: {
        "pty.spawn": () => new Promise<PtySessionSummary>(resolve => { resolveSpawn = resolve; }),
      },
    });

    // Kick off pty.spawn
    fireEvent.click(screen.getByRole("button", { name: "新建终端" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.some(c => c.method === "pty.spawn")).toBe(true);

    // Fast-exiting process pushes event.pty_exited BEFORE pty.spawn RPC response arrives
    await act(async () => {
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          jsonrpc: "2.0",
          method: "event.pty_exited",
          params: { origin_node_id: "local", pty_id: "pty-fast-p13", exit_code: 42 },
        }),
      });
      await Promise.resolve();
    });

    // Now pty.spawn RPC response arrives with running: true, exit_code: null
    await act(async () => {
      resolveSpawn(makePty("pty-fast-p13", { title: "pty-fast-p13", running: true, exit_code: null }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const pane = screen.getByTestId("terminal-pane-pty-fast-p13");
    expect(pane.getAttribute("data-running")).toBe("false");
    expect(pane.getAttribute("data-exit-code")).toBe("42");

    // Closing the already-exited terminal tab MUST NOT send pty.kill!
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭 pty-fast-p13" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: "pty-fast-p13" })).toBeNull();
    expect(calls.some(c => c.method === "pty.kill")).toBe(false);
  });
});
