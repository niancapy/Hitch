import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  NodeSettingsSnapshot,
  PermissionRequest,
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

vi.mock("@hitch/ui-terminal", () => ({
  HitchTerminalPane: ({ ptyId, title }: { ptyId?: string; title?: string }) => (
    <div data-testid={`terminal-pane-${ptyId ?? "unknown"}`}>
      <span>{title ?? ptyId ?? ""}</span>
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
  delete (window as unknown as { __HITCH_DESKTOP_CHROME__?: unknown }).__HITCH_DESKTOP_CHROME__;
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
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

type MountOptions = {
  projects?: ProjectSummary[];
  mounts?: ProjectMount[];
  threads?: ThreadSummary[];
  terminals?: PtySessionSummary[];
  inbox?: PermissionRequest[];
  autoOpenShell?: boolean;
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
      auto_open_project_shell: options.autoOpenShell ?? false,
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
    "inbox.list": options.inbox ?? [],
    "inbox.list_proposals": [],
    "bot.binding_list": [],
    "inbox.resolve_permission": { ok: true },
    "pty.kill": { ok: true },
    ...(options.replies ?? {}),
  };

  const calls: { method: string; params: unknown }[] = [];
  let activeSocket: {
    onmessage: null | ((message: { data: string }) => void);
    onopen: null | (() => void);
    onclose: null | (() => void);
    close: ReturnType<typeof vi.fn>;
    send: (data: string | Uint8Array) => void;
  } | null = null;

  const createSocket = () => {
    const socket = {
      onmessage: null as null | ((message: { data: string }) => void),
      onopen: null as null | (() => void),
      onclose: null as null | (() => void),
      close: vi.fn(),
      send(data: string | Uint8Array) {
        if (typeof data !== "string") return;
        const { id, method, params } = JSON.parse(data);
        calls.push({ method, params });
        const reply = replies[method];
        const result = typeof reply === "function" ? reply(params) : reply;
        const respond = (value: unknown) => {
          const body = value instanceof Error
            ? { error: { code: 404, message: value.message } }
            : { result: value };
          socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...body }) });
        };
        if (result instanceof Promise) void result.then(respond, err => respond(err instanceof Error ? err : new Error(String(err))));
        else respond(result);
      },
    };
    activeSocket = socket;
    queueMicrotask(() => socket.onopen?.());
    return socket;
  };

  render(<App socketFactory={createSocket as unknown as () => WebSocket} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await waitFor(() => expect(calls.some(c => c.method === "thread.list")).toBe(true));
  return { calls, replies, socket: activeSocket! };
}

describe("Item 83 W3-OMP-Fix structural regressions (5 P0 + 8 P1)", () => {
  it("P0-1 (recent thread): opening recent thread B whose subscribe fails rolls back atomically to A without highlighting B", async () => {
    const threadA = makeThread("thr-a");
    const threadB = makeThread("thr-b");
    const approvalA: PermissionRequest = {
      request_id: "req-a",
      node_id: "local",
      thread_id: "thr-a",
      turn_id: "turn-a",
      tool_name: "bash",
      summary: "echo a",
      options: ["allow_once", "reject_once"],
      created_at_ms: 1_700_000_000_000,
    };

    // Only A is open in tabs; B appears under "最近对话"
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [{ id: "thr-a", kind: "chat", threadId: "thr-a", nodeId: "local" }],
          activeTabId: "thr-a",
        },
      }),
    );

    const { calls } = await mountApp({
      threads: [threadA, threadB],
      inbox: [approvalA],
      replies: {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "thr-b") return new Error("recent subscribe B failed");
          return [];
        },
      },
    });

    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-a")).toBe(true),
    );

    // Open "+" menu and click recent thread B
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    const recentItem = within(screen.getByRole("menu", { name: "新建标签页菜单" })).getByRole("menuitem", {
      name: /Codex · thr-b/,
    });
    await act(async () => {
      fireEvent.click(recentItem);
      await Promise.resolve();
      await Promise.resolve();
    });

    // B must NOT be highlighted or opened; A remains active & error is shown
    expect(screen.getByRole("alert").textContent).toContain("recent subscribe B failed");
    expect(screen.getByRole("button", { name: "Codex · thr-a" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "Codex · thr-b" })).toBeNull();
  });

  it("P0-1 (close A fallback to B): when subscribe(B) fails after closing A, A is detached, B stays locked with Retry, and sending/approvals cannot hit A", async () => {
    const threadA = makeThread("thr-a");
    const threadB = makeThread("thr-b");
    const approvalA: PermissionRequest = {
      request_id: "req-a",
      node_id: "local",
      thread_id: "thr-a",
      turn_id: "turn-a",
      tool_name: "bash",
      summary: "rm -rf /tmp/a",
      options: ["allow_once", "reject_once"],
      created_at_ms: 1_700_000_000_000,
    };

    let failB = true;
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "thr-a", kind: "chat", threadId: "thr-a", nodeId: "local" },
            { id: "thr-b", kind: "chat", threadId: "thr-b", nodeId: "local" },
          ],
          activeTabId: "thr-a",
        },
      }),
    );

    const { calls } = await mountApp({
      threads: [threadA, threadB],
      inbox: [approvalA],
      replies: {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "thr-b" && failB) return new Error("subscribe B down");
          return [];
        },
      },
    });

    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-a")).toBe(true),
    );

    // Close active tab A -> falls back to B -> subscribe(B) fails
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭 Codex · thr-a" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // B is selected, A's approval bar is gone, send is strictly locked, Retry button is shown
    expect(screen.getByRole("button", { name: "Codex · thr-b" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("rm -rf /tmp/a")).toBeNull();
    expect(screen.getByRole("button", { name: "重试加载" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "must not hit A" } });
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });
    expect(calls.some(c => c.method === "thread.prompt")).toBe(false);
    expect(calls.some(c => c.method === "thread.create")).toBe(false);

    // Now B recovers and user clicks Retry -> unlocks and sends to B!
    failB = false;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole("button", { name: "重试加载" })).toBeNull();
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });
    expect(calls.find(c => c.method === "thread.prompt")?.params).toMatchObject({
      thread_id: "thr-b",
      text: "must not hit A",
    });
  });

  it("P0-2: remote workspace draft disables send until mount.list resolves and syncs Composer to remote engines/models", async () => {
    const remoteProject: ProjectSummary = {
      project_id: "proj-rem",
      name: "RemoteApp",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      mount_count: 1,
      active_issue_count: 0,
      last_hlc_key: "1",
    };
    const remoteMount: ProjectMount = {
      mount_id: "mnt-rem",
      project_id: "proj-rem",
      node_id: "remote-1",
      label: "RemoteRepo",
      role: "primary-dev",
      local_path: "/srv/remote/repo",
      strategy_kind: "in_place_exclusive",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };
    const remoteSettings = makeSettings({
      node_id: "remote-1",
      display_name: "Linux-GPU",
      agent_configs: [
        {
          adapter: { slot: "claude" },
          enabled: true,
          label: "Claude Code",
          binary_path: null,
          default_provider: null,
          default_model: "claude-sonnet-4-5",
          default_effort: "high",
          args: [],
          extra_env: {},
          opens_as: "chat",
          tui_command: null,
          tui_extra_args: [],
        },
      ],
    });

    localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, "mnt-rem");
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        "mnt-rem": {
          tabs: [{ id: "draft:mnt-rem:1", kind: "chat", threadId: null, draftKey: "draft:mnt-rem:1", preferredAdapter: "codex" }],
          activeTabId: "draft:mnt-rem:1",
        },
      }),
    );

    let resolveMountList!: (v: ProjectMount[]) => void;
    const { calls } = await mountApp({
      projects: [remoteProject],
      replies: {
        "hosts.list": {
          local_node_id: "local",
          local_display_name: "MacBook-Pro",
          servers: [{ node_id: "remote-1", alias: "Linux-GPU", online: true, latency_ms: 12, daemon_version: "2.0.0" }],
          ssh_targets: [],
        },
        "mount.list": () => new Promise<ProjectMount[]>(resolve => { resolveMountList = resolve; }),
        "node.settings_get": ({ target_node_id }: { target_node_id?: string }) =>
          target_node_id === "remote-1" ? remoteSettings : makeSettings(),
        "thread.create": (params: Record<string, unknown>) =>
          makeThread("thr-rem-created", {
            origin_node_id: String(params.target_node_id ?? "local"),
            mount_id: (params.mount_id as string | undefined) ?? undefined,
            project_id: (params.project_id as string | null) ?? null,
            adapter: params.adapter as ThreadSummary["adapter"],
            workspace_path: (params.workspace_path as string | null) ?? null,
          }),
      },
    });

    // BEFORE mount.list resolves: Composer send MUST be disabled & status shown; cannot mis-send to local
    expect(screen.getByText("正在解析工作区挂载信息…")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "run on remote" } });
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });
    expect(calls.some(c => c.method === "thread.create")).toBe(false);

    // Resolve mount.list -> App automatically loads remote-1 node settings and aligns Composer to Claude Code!
    await act(async () => {
      resolveMountList([remoteMount]);
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(calls.some(c => c.method === "node.settings_get" && (c.params as { target_node_id?: string })?.target_node_id === "remote-1")).toBe(true),
    );
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false),
    );
    // Context bar reflects Linux-GPU and send uses remote-1 + remote's available claude adapter
    expect(within(screen.getByLabelText("运行上下文")).getByText("Linux-GPU")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const createCall = calls.find(c => c.method === "thread.create");
    expect(createCall?.params).toMatchObject({
      target_node_id: "remote-1",
      mount_id: "mnt-rem",
      adapter: { slot: "claude" },
    });
  });

  it("P0-3: valid Home workspace with prototype-chain draftKey (constructor/__proto__/toString) never crashes on render or typing", async () => {
    localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, HOME_WORKSPACE_ID);
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "draft-bad-1", kind: "chat", threadId: null, draftKey: "constructor" },
            { id: "draft-bad-2", kind: "chat", threadId: null, draftKey: "__proto__" },
            { id: "toString", kind: "chat", threadId: null, draftKey: "toString" },
          ],
          activeTabId: "draft-bad-1",
        },
      }),
    );

    await expect(mountApp()).resolves.toBeTruthy();
    // All poisoned draft tabs were dropped cleanly -> empty state shown, no TypeError crash
    expect(screen.getByRole("region", { name: "工作区 Home 空态" })).toBeTruthy();
    expect(localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY) ?? "").not.toContain("constructor");
    expect(localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY) ?? "").not.toContain("toString");
  });

  it("P0-4: second paragraph typed while thread.create is in flight migrates atomically to real threadId even after switching away", async () => {
    const project: ProjectSummary = {
      project_id: "proj-p04",
      name: "P04",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      mount_count: 1,
      active_issue_count: 0,
      last_hlc_key: "1",
    };
    const mountA: ProjectMount = {
      mount_id: "mnt-p04",
      project_id: "proj-p04",
      node_id: "local",
      label: "RepoP04",
      role: "primary-dev",
      local_path: "/Users/dev/RepoP04",
      strategy_kind: "in_place_exclusive",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };

    let resolveCreate!: (v: ThreadSummary) => void;
    await mountApp({
      projects: [project],
      mounts: [mountA],
      replies: {
        "thread.create": () => new Promise<ThreadSummary>(resolve => { resolveCreate = resolve; }),
      },
    });

    // Open draft in RepoP04 and send first prompt
    fireEvent.click(screen.getByRole("button", { name: "工作区 RepoP04" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "first paragraph" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await act(async () => {});

    // While thread.create is in-flight, type second paragraph and switch away to Home
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "second paragraph in flight" } });
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    await act(async () => {});

    // thread.create resolves while user is on Home
    await act(async () => {
      resolveCreate(makeThread("thr-p04-real", { project_id: "proj-p04", mount_id: "mnt-p04", workspace_path: "/Users/dev/RepoP04" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Switch back to RepoP04 -> promoted thread tab has the migrated second paragraph in Composer!
    fireEvent.click(screen.getByRole("button", { name: "工作区 RepoP04" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Codex · thr-p04-" })).toBeTruthy();
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("second paragraph in flight");
  });

  it("P0-5: closeOtherTabs snapshot preserves new tab B opened during async pty.kill and does not hijack focus back to A", async () => {
    const threadA = makeThread("thr-a");
    const pty1 = makePty("pty-slow-kill", { title: "slow-zsh" });

    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "thr-a", kind: "chat", threadId: "thr-a", nodeId: "local" },
            { id: "pty/pty-slow-kill", kind: "terminal", ptyId: "pty-slow-kill", nodeId: "local", title: "slow-zsh" },
          ],
          activeTabId: "thr-a",
        },
      }),
    );

    let resolveKill!: (v: unknown) => void;
    const { calls } = await mountApp({
      threads: [threadA],
      terminals: [pty1],
      replies: {
        "pty.kill": () => new Promise(resolve => { resolveKill = resolve; }),
        "thread.create": () => makeThread("thr-b-new"),
      },
    });

    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-a")).toBe(true),
    );

    // Trigger "关闭其他标签" on A -> pty.kill(pty-slow-kill) is now pending
    const tabA = screen.getByRole("button", { name: "Codex · thr-a" }).closest(".ws-tab")!;
    fireEvent.contextMenu(tabA, { clientX: 40, clientY: 40 });
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "关闭其他标签" }));
    await act(async () => {});

    // While pty.kill is still pending, user opens a new draft tab B and focuses B
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "新建标签页菜单" })).getByRole("menuitem", { name: /新建 Agent 对话/ }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "新对话" }).getAttribute("aria-pressed")).toBe("true");

    // Now pty.kill resolves -> ONLY slow-zsh is removed; newly opened draft B stays open AND stays focused!
    await act(async () => {
      resolveKill({ ok: true });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: "slow-zsh" })).toBeNull();
    expect(screen.getByRole("button", { name: "Codex · thr-a" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "新对话" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Codex · thr-a" }).getAttribute("aria-pressed")).toBe("false");

    // Sending from focused draft B creates a new thread (NEVER sends to A!)
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "from new draft B" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls.some(c => c.method === "thread.create")).toBe(true);
    expect(calls.some(c => c.method === "thread.prompt" && (c.params as { thread_id: string }).thread_id === "thr-a")).toBe(false);
  });

  it("P1-1: refresh restore subscribe failure locks Composer and never creates a brand-new thread with empty id", async () => {
    const restoredThread = makeThread("thr-restore-fail");
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [{ id: "thr-restore-fail", kind: "chat", threadId: "thr-restore-fail", nodeId: "local" }],
          activeTabId: "thr-restore-fail",
        },
      }),
    );

    let shouldFail = true;
    const { calls } = await mountApp({
      threads: [restoredThread],
      replies: {
        "thread.subscribe": () => (shouldFail ? new Error("restore subscribe failed") : []),
      },
    });

    const retry = await screen.findByRole("button", { name: "重试加载" });
    const failure = screen.getByText("restore subscribe failed");
    expect(failure.closest('[role="alert"]')?.contains(retry)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "查看 Diff" }));
    expect(screen.getByRole("tab", { name: "Git 更改" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("restore subscribe failed")).toBe(failure);
    fireEvent.click(screen.getByRole("button", { name: "查看 Diff" }));

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "do not spawn new thread" } });
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });
    expect(calls.some(c => c.method === "thread.create")).toBe(false);
    expect(calls.some(c => c.method === "thread.prompt")).toBe(false);

    // Retry succeeds -> sends thread.prompt to thr-restore-fail
    shouldFail = false;
    await act(async () => {
      fireEvent.click(retry);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });
    expect(calls.some(c => c.method === "thread.create")).toBe(false);
    expect(calls.find(c => c.method === "thread.prompt")?.params).toMatchObject({
      thread_id: "thr-restore-fail",
      text: "do not spawn new thread",
    });
  });

  it("P1-2: thread.create succeeds but subscribe(newThreadId) fails -> keeps real thread tab visible, restores draft text, locks send, and allows retry", async () => {
    let failNewSub = true;
    const { calls } = await mountApp({
      replies: {
        "thread.create": () => makeThread("thr-created-p12"),
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "thr-created-p12" && failNewSub) return new Error("subscribe after create failed");
          return [];
        },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "initial prompt for p12" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Real thread tab MUST stay selected (never lost to invisible key), prompt text restored visibly, Retry shown, send locked
    expect(screen.getByRole("button", { name: "Codex · thr-crea" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("initial prompt for p12");
    expect(screen.getByRole("button", { name: "重试加载" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);

    // Retry subscribe -> succeeds, unlocks send, and sends to thr-created-p12 without recreating thread!
    failNewSub = false;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });
    expect(calls.filter(c => c.method === "thread.create")).toHaveLength(1);
    expect(calls.find(c => c.method === "thread.prompt")?.params).toMatchObject({
      thread_id: "thr-created-p12",
      text: "initial prompt for p12",
    });
  });

  it("P1-3: Command Palette and Desktop Menu new-chat always allocate fresh unique draftKey without inheriting old text or full_access", async () => {
    let desktopMenuListener: ((event: { payload: string }) => void) | null = null;
    (window as unknown as { __HITCH_DESKTOP_CHROME__?: unknown }).__HITCH_DESKTOP_CHROME__ = {
      version: 1,
      platform: "macos",
    };
    (window as unknown as { __TAURI__?: unknown }).__TAURI__ = {
      event: {
        listen: vi.fn(async (eventName: string, handler: (event: { payload: string }) => void) => {
          if (eventName === "hitch://menu-action") {
            desktopMenuListener = handler;
          }
          return () => {};
        }),
      },
      window: {
        getCurrentWindow: () => ({
          isMaximized: async () => false,
          isFullscreen: async () => false,
          onResized: async () => () => {},
        }),
      },
    };

    await mountApp();

    // Open draft 1, type text, switch permission to full_access
    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "old dangerous draft" } });
    fireEvent.click(screen.getByRole("button", { name: /权限模式/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /完全访问/ }));
    expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("aria-label")).toContain("完全访问");

    // 1. Trigger Command Palette -> "新建对话"
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await act(async () => {});
    const cmdDialog = screen.getByRole("dialog");
    fireEvent.click(within(cmdDialog).getByText("新建对话"));
    await act(async () => {});

    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
    expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("aria-label")).not.toContain("完全访问");

    // Type and escalate draft 2, then trigger Desktop menu "new-chat"
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "second dangerous draft" } });
    fireEvent.click(screen.getByRole("button", { name: /权限模式/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /完全访问/ }));

    expect(desktopMenuListener).toBeTruthy();
    await act(async () => {
      desktopMenuListener!({ payload: "new-chat" });
      await Promise.resolve();
    });

    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
    expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("aria-label")).not.toContain("完全访问");
    // Three distinct draft tabs exist in Home
    expect(screen.getAllByRole("button", { name: "新对话" })).toHaveLength(3);
  });

  it("P1-5: legacy Home terminal tab without nodeId is NOT pruned when local pty.list returns first and backfills nodeId on remote pty.list", async () => {
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [{ id: "pty/pty-legacy-rem", kind: "terminal", ptyId: "pty-legacy-rem", title: "legacy-remote-sh" }],
          activeTabId: "pty/pty-legacy-rem",
        },
      }),
    );

    let resolveRemotePtys!: (v: PtySessionSummary[]) => void;
    await mountApp({
      replies: {
        "hosts.list": {
          local_node_id: "local",
          local_display_name: "MacBook-Pro",
          servers: [{ node_id: "remote-1", alias: "DevBox", online: true, latency_ms: 10, daemon_version: "2.0.0" }],
          ssh_targets: [],
        },
        "pty.list": ({ target_node_id }: { target_node_id: string }) => {
          if (target_node_id === "remote-1") {
            return new Promise<PtySessionSummary[]>(resolve => { resolveRemotePtys = resolve; });
          }
          return [];
        },
      },
    });

    // Local pty.list already returned empty, remote pty.list still pending -> legacy Home terminal MUST NOT be pruned!
    const beforeRemote = JSON.parse(localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY) ?? "{}") as Record<
      string,
      { tabs: Array<{ id: string; nodeId?: string }> }
    >;
    expect(beforeRemote[HOME_WORKSPACE_ID]?.tabs.map(t => t.id)).toEqual(["pty/pty-legacy-rem"]);

    // Remote pty.list resolves with pty-legacy-rem -> nodeId is backfilled and persisted!
    await act(async () => {
      resolveRemotePtys([makePty("pty-legacy-rem", { origin_node_id: "remote-1", title: "legacy-remote-sh", cwd: "/srv/other" })]);
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      const afterRemote = JSON.parse(localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY) ?? "{}") as Record<
        string,
        { tabs: Array<{ id: string; nodeId?: string }> }
      >;
      expect(afterRemote[HOME_WORKSPACE_ID]?.tabs[0]?.nodeId).toBe("remote-1");
    });
  });

  it("P1-6: dual restored terminals enable '关闭其他', and mixed closeOther preserves unconfirmed remote terminal with error", async () => {
    const pty1 = makePty("pty-1", { title: "zsh-1" });
    const pty2 = makePty("pty-2", { title: "zsh-2" });

    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "pty/pty-1", kind: "terminal", ptyId: "pty-1", nodeId: "local", title: "zsh-1" },
            { id: "pty/pty-2", kind: "terminal", ptyId: "pty-2", nodeId: "local", title: "zsh-2" },
            { id: "pty/pty-rem-unconf", kind: "terminal", ptyId: "pty-rem-unconf", nodeId: "remote-1", title: "rem-unconf" },
          ],
          activeTabId: "pty/pty-1",
        },
      }),
    );

    const { calls } = await mountApp({
      replies: {
        "hosts.list": {
          local_node_id: "local",
          local_display_name: "MacBook-Pro",
          servers: [{ node_id: "remote-1", alias: "DevBox", online: true, latency_ms: 10, daemon_version: "2.0.0" }],
          ssh_targets: [],
        },
        "pty.list": ({ target_node_id }: { target_node_id: string }) => {
          if (target_node_id === "remote-1") return new Error("remote pty.list offline");
          return [pty1, pty2];
        },
      },
    });

    await waitFor(() => expect(screen.getByRole("button", { name: "zsh-1" })).toBeTruthy());
    await waitFor(() => expect(screen.getByRole("button", { name: "zsh-2" })).toBeTruthy());

    // Right-click pty-1 tab -> "关闭其他" MUST be enabled (not disabled when openIds only has 1 restored terminal!)
    const tab1 = screen.getByRole("button", { name: "zsh-1" }).closest(".ws-tab")!;
    fireEvent.contextMenu(tab1, { clientX: 50, clientY: 50 });
    const closeOthersItem = within(screen.getByRole("menu")).getByRole("menuitem", { name: "关闭其他" }) as HTMLButtonElement;
    expect(closeOthersItem.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(closeOthersItem);
      await Promise.resolve();
      await Promise.resolve();
    });

    // pty-2 was killed & removed; unconfirmed remote terminal pty-rem-unconf is PRESERVED and error surfaced!
    expect(calls.some(c => c.method === "pty.kill" && (c.params as { pty_id: string }).pty_id === "pty-2")).toBe(true);
    expect(screen.queryByRole("button", { name: "zsh-2" })).toBeNull();
    expect(screen.getByRole("button", { name: "rem-unconf" })).toBeTruthy();
    expect(screen.getAllByRole("alert").some(el => el.textContent?.includes("未确认"))).toBe(true);
  });

  it("P1-7: plain shell belonging to another project at the same node & cwd does not hijack or block current workspace drawer", async () => {
    const projA: ProjectSummary = {
      project_id: "proj-a",
      name: "ProjA",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      mount_count: 1,
      active_issue_count: 0,
      last_hlc_key: "1",
    };
    const projB: ProjectSummary = {
      project_id: "proj-b",
      name: "ProjB",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      mount_count: 1,
      active_issue_count: 0,
      last_hlc_key: "1",
    };
    const mountA: ProjectMount = {
      mount_id: "mnt-a",
      project_id: "proj-a",
      node_id: "local",
      label: "SameDirA",
      role: "primary-dev",
      local_path: "/srv/shared-dir",
      strategy_kind: "in_place_exclusive",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };
    const mountB: ProjectMount = {
      mount_id: "mnt-b",
      project_id: "proj-b",
      node_id: "local",
      label: "SameDirB",
      role: "primary-dev",
      local_path: "/srv/shared-dir",
      strategy_kind: "in_place_exclusive",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };
    const threadA = makeThread("thr-proj-a", {
      project_id: "proj-a",
      mount_id: "mnt-a",
      workspace_path: "/srv/shared-dir",
    });
    const shellBelongingToB = makePty("pty-b-shell", {
      title: "proj-b-shell",
      project_id: "proj-b",
      mount_id: "mnt-b",
      cwd: "/srv/shared-dir",
    });

    localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, "mnt-a");
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        "mnt-a": {
          tabs: [{ id: "thr-proj-a", kind: "chat", threadId: "thr-proj-a", nodeId: "local" }],
          activeTabId: "thr-proj-a",
        },
      }),
    );

    const { calls } = await mountApp({
      projects: [projA, projB],
      mounts: [mountA, mountB],
      threads: [threadA],
      terminals: [shellBelongingToB],
      autoOpenShell: true,
      replies: {
        "pty.spawn": (params: Record<string, unknown>) =>
          makePty("pty-a-fresh", {
            title: "proj-a-shell",
            project_id: (params.project_id as string | null) ?? null,
            mount_id: (params.mount_id as string | null) ?? null,
            cwd: String(params.cwd ?? "/srv/shared-dir"),
          }),
      },
    });

    // Must spawn a fresh shell bound to proj-a/mnt-a (NOT hijacked by proj-b's shell!)
    const drawerA = await screen.findByLabelText("终端抽屉");
    expect(within(drawerA).getByText(/proj-a-shell/)).toBeTruthy();
    expect(within(drawerA).queryByText(/proj-b-shell/)).toBeNull();
    expect(calls.some(c => c.method === "pty.spawn" && (c.params as { mount_id?: string })?.mount_id === "mnt-a")).toBe(true);
  });

  it("P1-8: remote chat tabs are NOT pruned when remote node is offline or skipped by thread.list, while dead local chat tabs ARE pruned", async () => {
    const remoteProject: ProjectSummary = {
      project_id: "proj-rem",
      name: "RemoteProj",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      mount_count: 1,
      active_issue_count: 0,
      last_hlc_key: "1",
    };
    const remoteMount: ProjectMount = {
      mount_id: "mnt-rem",
      project_id: "proj-rem",
      node_id: "remote-1",
      label: "RemoteRepo",
      role: "primary-dev",
      local_path: "/srv/RemoteRepo",
      strategy_kind: "in_place_exclusive",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };

    localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, "mnt-rem");
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        "mnt-rem": {
          tabs: [{ id: "thr-rem-offline", kind: "chat", threadId: "thr-rem-offline", nodeId: "remote-1" }],
          activeTabId: "thr-rem-offline",
        },
        [HOME_WORKSPACE_ID]: {
          tabs: [{ id: "thr-local-deleted", kind: "chat", threadId: "thr-local-deleted", nodeId: "local" }],
          activeTabId: "thr-local-deleted",
        },
      }),
    );

    await mountApp({
      projects: [remoteProject],
      mounts: [remoteMount],
      threads: [], // remote-1 offline/timed out; thr-local-deleted genuinely deleted on local
    });

    await waitFor(() => {
      const persisted = JSON.parse(localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY) ?? "{}") as Record<
        string,
        { tabs: { id: string }[] }
      >;
      // Local dead tab was pruned
      expect(persisted[HOME_WORKSPACE_ID]?.tabs ?? []).toEqual([]);
      // Remote chat tab was PRESERVED!
      expect(persisted["mnt-rem"]?.tabs.map(t => t.id)).toEqual(["thr-rem-offline"]);
    });

    // Preserved remote tab remains visible in tab bar and locked with Retry button (no empty-id thread.create)
    expect(screen.getByRole("button", { name: "对话 · thr-rem-" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试加载" })).toBeTruthy();
  });
});
