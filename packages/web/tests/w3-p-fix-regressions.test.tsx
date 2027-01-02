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

describe("Item 83 W3-P-Fix regressions (3 P0 + 10 P1)", () => {
  it("P0-1: cold switch A -> B rolls back to A on subscribe failure and never shows B while targeting A", async () => {
    const threadA = makeThread("thr-a");
    const threadB = makeThread("thr-b");
    const approvalA: PermissionRequest = {
      request_id: "req-a",
      node_id: "local",
      thread_id: "thr-a",
      turn_id: "turn-a",
      tool_name: "bash",
      summary: "echo hi",
      options: ["allow_once", "reject_once"],
      created_at_ms: 1_700_000_000_000,
    };

    // Pre-seed both tabs open in Home with A active
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        __home__: {
          tabs: [
            { id: "thr-a", kind: "chat", threadId: "thr-a" },
            { id: "thr-b", kind: "chat", threadId: "thr-b" },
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
          if (thread_id === "thr-b") return new Error("subscribe B rejected");
          return [];
        },
      },
    });

    // Wait for A to hydrate and subscribe
    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-a")).toBe(true),
    );
    const tabABtn = screen.getByRole("button", { name: "Codex · thr-a" });
    const tabBBtn = screen.getByRole("button", { name: "Codex · thr-b" });
    expect(tabABtn.getAttribute("aria-pressed")).toBe("true");

    // Click cold tab B whose subscribe rejects -> MUST stay on A and surface error
    await act(async () => {
      fireEvent.click(tabBBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole("alert").textContent).toContain("subscribe B rejected");
    expect(screen.getByRole("button", { name: "Codex · thr-a" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Codex · thr-b" }).getAttribute("aria-pressed")).toBe("false");

    // Sending a message targets A (matching the active UI tab A, never UI-B -> send-A mismatch)
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "still on A" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });
    const promptCall = calls.find(c => c.method === "thread.prompt");
    expect(promptCall?.params).toMatchObject({ thread_id: "thr-a", text: "still on A" });
  });

  it("P0-2: never writes unsanitized first prompt secret to localStorage and cleans legacy chat titles on boot", async () => {
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        __home__: {
          tabs: [{ id: "thr-old", kind: "chat", threadId: "thr-old", title: "sk-legacy-secret-999" }],
          activeTabId: "thr-old",
        },
      }),
    );

    let resolvePrompt!: (v: unknown) => void;
    await mountApp({
      threads: [makeThread("thr-old")],
      replies: {
        "thread.create": () => makeThread("thr-new-secret"),
        "thread.prompt": () => new Promise(resolve => { resolvePrompt = resolve; }),
      },
    });

    // Legacy title was stripped immediately on boot
    expect(localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY) ?? "").not.toContain("sk-legacy-secret-999");

    // Open new draft tab and send secret prompt while prompt hangs
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "新建标签页菜单" })).getByRole("menuitem", { name: /新建 Agent 对话/ }));
    await act(async () => {});

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "use key sk-secret-token-123 please" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // While prompt is hanging, localStorage MUST NOT contain the secret
    expect(localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY) ?? "").not.toContain("sk-secret-token-123");
    await act(async () => {
      resolvePrompt(new Error("prompt failed"));
      await Promise.resolve();
    });
    expect(localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY) ?? "").not.toContain("sk-secret-token-123");
  });

  it("P0-3: recovers safely when localStorage is poisoned with constructor and __proto__ keys", async () => {
    localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, "constructor");
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      '{"__proto__":{"tabs":[{"id":"bad","kind":"chat","threadId":"bad"}],"activeTabId":"bad"},"constructor":{"tabs":[]}}',
    );

    await expect(mountApp()).resolves.toBeTruthy();
    expect(screen.getByRole("region", { name: "工作区 Home 空态" })).toBeTruthy();
  });

  it("P1-2: hydrates active persisted chat tab with subscribe on refresh so follow-up sends thread.prompt instead of thread.create", async () => {
    const hydrated = makeThread("thr-hydrated");
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        __home__: {
          tabs: [{ id: "thr-hydrated", kind: "chat", threadId: "thr-hydrated" }],
          activeTabId: "thr-hydrated",
        },
      }),
    );

    const { calls } = await mountApp({ threads: [hydrated] });
    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-hydrated")).toBe(true),
    );

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "continue existing thread" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });

    expect(calls.some(c => c.method === "thread.create")).toBe(false);
    expect(calls.some(c => c.method === "thread.prompt" && (c.params as { thread_id: string }).thread_id === "thr-hydrated")).toBe(true);
  });

  it("P1-3: assigns unique draftKey per new draft and clears text & full_access permission on close", async () => {
    await mountApp();

    // Open first draft, enter text and switch permission to full_access
    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "dangerous draft text" } });
    fireEvent.click(screen.getByRole("button", { name: /权限模式/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /完全访问/ }));
    expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("aria-label")).toContain("完全访问");

    // Close the draft tab
    fireEvent.click(screen.getByRole("button", { name: "关闭 新对话" }));
    await act(async () => {});

    // Open a brand new draft tab -> MUST start with empty text and safe default 'ask' permission
    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
    expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("aria-label")).not.toContain("完全访问");
  });

  it("P1-4: replaces origin draft in-place on late thread.create and late pty.spawn does not steal focus", async () => {
    const project: ProjectSummary = {
      project_id: "proj-1",
      name: "Alpha",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      mount_count: 1,
      active_issue_count: 0,
      last_hlc_key: "1",
    };
    const mountA: ProjectMount = {
      mount_id: "mnt-a",
      project_id: "proj-1",
      node_id: "local",
      label: "Repo A",
      role: "primary-dev",
      local_path: "/Users/dev/RepoA",
      strategy_kind: "in_place_exclusive",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };

    let resolveCreate!: (v: unknown) => void;
    let resolveSpawn!: (v: unknown) => void;
    await mountApp({
      projects: [project],
      mounts: [mountA],
      replies: {
        "thread.create": () => new Promise(resolve => { resolveCreate = resolve; }),
        "pty.spawn": () => new Promise(resolve => { resolveSpawn = resolve; }),
      },
    });

    // Open draft in Repo A and submit (thread.create pending)
    fireEvent.click(screen.getByRole("button", { name: "工作区 Repo A" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "async create" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await act(async () => {});

    // Switch away to Home before thread.create resolves
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    await act(async () => {});
    expect(screen.getByRole("region", { name: "工作区 Home 空态" })).toBeTruthy();

    // Late thread.create resolves -> MUST NOT steal focus from Home, and MUST replace Repo A's draft in-place
    await act(async () => {
      resolveCreate(makeThread("thr-late-a", { project_id: "proj-1", mount_id: "mnt-a", workspace_path: "/Users/dev/RepoA" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("region", { name: "工作区 Home 空态" })).toBeTruthy();

    // Switch back to Repo A -> draft tab was replaced in-place with thr-late-a (no stale 新对话 tab)
    fireEvent.click(screen.getByRole("button", { name: "工作区 Repo A" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Codex · thr-late" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "新对话" })).toBeNull();

    // Now trigger late pty.spawn in Repo A and switch away to Inbox before it resolves
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "新建标签页菜单" })).getByRole("menuitem", { name: /新建终端/ }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "审批" }));
    await act(async () => {});

    await act(async () => {
      resolveSpawn(makePty("pty-late-a", { project_id: "proj-1", mount_id: "mnt-a", cwd: "/Users/dev/RepoA", title: "late-zsh" }));
      await Promise.resolve();
    });
    // Still on Inbox (late pty.spawn did NOT steal focus!)
    expect(screen.queryByTestId("terminal-pane-pty-late-a")).toBeNull();
    // Return to studio (Repo A) -> late-zsh was added to Repo A's tab bar without stealing active tab from thr-late-a
    fireEvent.click(screen.getByRole("button", { name: "工作区" }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "late-zsh" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Codex · thr-late" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("P1-5: Home draft does not inherit directory or mount_id after visiting a local mounted workspace", async () => {
    const project: ProjectSummary = {
      project_id: "proj-local",
      name: "LocalProj",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      mount_count: 1,
      active_issue_count: 0,
      last_hlc_key: "1",
    };
    const localMount: ProjectMount = {
      mount_id: "mnt-local",
      project_id: "proj-local",
      node_id: "local",
      label: "LocalRepo",
      role: "primary-dev",
      local_path: "/Users/dev/LocalRepo",
      strategy_kind: "in_place_exclusive",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };

    const { calls } = await mountApp({
      projects: [project],
      mounts: [localMount],
      replies: {
        "thread.create": (params: Record<string, unknown>) =>
          makeThread("thr-home-clean", {
            mount_id: (params.mount_id as string | undefined) ?? undefined,
            project_id: (params.project_id as string | null) ?? null,
            workspace_path: (params.workspace_path as string | null) ?? null,
          }),
      },
    });

    // Open Home draft -> switch to LocalRepo -> switch back to Home draft -> send
    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "工作区 LocalRepo" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    await act(async () => {});

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "hello home" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });

    const createCall = calls.find(c => c.method === "thread.create");
    expect(createCall).toBeTruthy();
    expect(createCall!.params).toMatchObject({
      mount_id: null,
      project_id: null,
    });
    expect((createCall!.params as Record<string, unknown>).workspace_path).toBeUndefined();
  });

  it("P1-8: keeps remote terminal tabs when local pty.list returns first and remote pty.list fails", async () => {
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

    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        "mnt-rem": {
          tabs: [{ id: "pty/pty-rem-1", kind: "terminal", ptyId: "pty-rem-1", nodeId: "remote-1", title: "remote-bash" }],
          activeTabId: "pty/pty-rem-1",
        },
      }),
    );

    await mountApp({
      projects: [remoteProject],
      mounts: [remoteMount],
      replies: {
        "hosts.list": {
          local_node_id: "local",
          local_display_name: "MacBook-Pro",
          servers: [{ node_id: "remote-1", alias: "DevBox", online: true, latency_ms: 10, daemon_version: "2.0.0" }],
          ssh_targets: [],
        },
        "pty.list": ({ target_node_id }: { target_node_id: string }) => {
          if (target_node_id === "remote-1") return new Error("remote pty.list timeout");
          return [];
        },
      },
    });

    const persisted = JSON.parse(localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY) ?? "{}") as Record<string, { tabs: { id: string }[] }>;
    expect(persisted["mnt-rem"]?.tabs.map(t => t.id)).toEqual(["pty/pty-rem-1"]);
  });

  it("P1-9: closeOtherTabs calls real pty.kill on running terminals and retains terminals whose kill fails", async () => {
    const keepThread = makeThread("thr-keep");
    const ptyOk = makePty("pty-ok", { title: "zsh-ok" });
    const ptyFail = makePty("pty-fail", { title: "zsh-fail" });

    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        __home__: {
          tabs: [
            { id: "thr-keep", kind: "chat", threadId: "thr-keep" },
            { id: "pty/pty-ok", kind: "terminal", ptyId: "pty-ok", nodeId: "local", title: "zsh-ok" },
            { id: "pty/pty-fail", kind: "terminal", ptyId: "pty-fail", nodeId: "local", title: "zsh-fail" },
          ],
          activeTabId: "thr-keep",
        },
      }),
    );

    const { calls } = await mountApp({
      threads: [keepThread],
      terminals: [ptyOk, ptyFail],
      replies: {
        "pty.kill": ({ pty_id }: { pty_id: string }) => {
          if (pty_id === "pty-fail") return new Error("kill denied");
          return { ok: true };
        },
      },
    });

    const keepTab = screen.getByRole("button", { name: "Codex · thr-keep" }).closest(".ws-tab")!;
    fireEvent.contextMenu(keepTab, { clientX: 50, clientY: 40 });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "关闭其他标签" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const killedIds = calls
      .filter(c => c.method === "pty.kill")
      .map(c => (c.params as { pty_id: string }).pty_id);
    expect(killedIds).toEqual(expect.arrayContaining(["pty-ok", "pty-fail"]));

    // pty-ok removed, pty-fail retained, error alert shown
    expect(screen.queryByRole("button", { name: "zsh-ok" })).toBeNull();
    expect(screen.getByRole("button", { name: "zsh-fail" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("kill denied");
  });

  it("P1-10: auto_open_project_shell opens shell drawer without stealing chat focus and isolates drawer per workspace", async () => {
    const project: ProjectSummary = {
      project_id: "proj-iso",
      name: "IsoProj",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      mount_count: 2,
      active_issue_count: 0,
      last_hlc_key: "1",
    };
    const mountA: ProjectMount = {
      mount_id: "mnt-iso-a",
      project_id: "proj-iso",
      node_id: "local",
      label: "IsoA",
      role: "primary-dev",
      local_path: "/Users/dev/IsoA",
      strategy_kind: "in_place_exclusive",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };
    const mountB: ProjectMount = {
      mount_id: "mnt-iso-b",
      project_id: "proj-iso",
      node_id: "local",
      label: "IsoB",
      role: "primary-dev",
      local_path: "/Users/dev/IsoB",
      strategy_kind: "in_place_exclusive",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };
    const threadA = makeThread("thr-iso-a", {
      project_id: "proj-iso",
      mount_id: "mnt-iso-a",
      workspace_path: "/Users/dev/IsoA",
    });

    localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, "mnt-iso-a");
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        "mnt-iso-a": {
          tabs: [{ id: "thr-iso-a", kind: "chat", threadId: "thr-iso-a" }],
          activeTabId: "thr-iso-a",
        },
      }),
    );

    await mountApp({
      projects: [project],
      mounts: [mountA, mountB],
      threads: [threadA],
      autoOpenShell: true,
      replies: {
        "pty.spawn": (params: Record<string, unknown>) =>
          makePty("pty-auto-a", {
            title: "auto-zsh-a",
            project_id: (params.project_id as string | null) ?? null,
            mount_id: (params.mount_id as string | null) ?? null,
            cwd: String(params.cwd ?? "/Users/dev/IsoA"),
          }),
      },
    });

    // Auto-open shell appears in drawer WITHOUT stealing chat focus (Composer stays visible and active)
    const drawerA = await screen.findByLabelText("终端抽屉");
    expect(within(drawerA).getByText(/auto-zsh-a/)).toBeTruthy();
    expect(screen.getByLabelText("消息")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Codex · thr-iso-" }).getAttribute("aria-pressed")).toBe("true");

    // Switch to IsoB -> IsoA's drawer MUST NOT leak into IsoB
    fireEvent.click(screen.getByRole("button", { name: "工作区 IsoB" }));
    await act(async () => {});
    expect(screen.queryByLabelText("终端抽屉")).toBeNull();
  });
});
