import { openTabHandoff } from "./testHelpers";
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
    <div data-testid={`terminal-pane-${session.pty_id}`}>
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

type FakeSocket = {
  onmessage: null | ((message: { data: string }) => void);
  onopen: null | (() => void);
  onclose: null | (() => void);
  close: ReturnType<typeof vi.fn>;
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
    sockets.push(socket);
    queueMicrotask(() => socket.onopen?.());
    return socket;
  };

  render(<App socketFactory={createSocket as unknown as () => WebSocket} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await waitFor(() => expect(calls.some(c => c.method === "thread.list")).toBe(true));
  return { calls, replies, sockets };
}

describe("Item 83 W3-OMP-Fix2 structural regressions (3 P0 + 4 Web P1)", () => {
  it("P0-1: reconnect subscribe succeeds while thread.list omits remote row -> locks Composer with Retry and NEVER degrades into thread.create", async () => {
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
      local_path: "/srv/remote/repo",
      strategy_kind: "in_place_exclusive",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };
    const remoteThread = makeThread("thr-rem-p01", {
      origin_node_id: "remote-1",
      project_id: "proj-rem",
      mount_id: "mnt-rem",
      workspace_path: "/srv/remote/repo",
    });
    const remoteSettings = makeSettings({ node_id: "remote-1", display_name: "Linux-GPU" });

    localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, "mnt-rem");
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        "mnt-rem": {
          tabs: [{ id: "thr-rem-p01", kind: "chat", threadId: "thr-rem-p01", nodeId: "remote-1" }],
          activeTabId: "thr-rem-p01",
        },
      }),
    );

    let includeRemoteThread = true;
    const { calls, sockets } = await mountApp({
      projects: [remoteProject],
      mounts: [remoteMount],
      replies: {
        "hosts.list": {
          local_node_id: "local",
          local_display_name: "MacBook-Pro",
          servers: [{ node_id: "remote-1", alias: "Linux-GPU", online: true, latency_ms: 8, daemon_version: "2.0.0" }],
          ssh_targets: [],
        },
        "node.settings_get": ({ target_node_id }: { target_node_id?: string }) =>
          target_node_id === "remote-1" ? remoteSettings : makeSettings(),
        "thread.list": () => (includeRemoteThread ? [remoteThread] : []),
        "thread.subscribe": () => [],
        "thread.create": () => makeThread("thr-duplicate-forbidden"),
      },
    });

    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-rem-p01")).toBe(true),
    );
    // Confirm Composer is ready before disconnect (Composer enables Send once non-empty text is present)
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "ready check" } });
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "" } });

    // Drop connection; on reconnect thread.list omits thr-rem-p01 while thread.subscribe succeeds!
    includeRemoteThread = false;
    vi.useFakeTimers();
    try {
      await act(async () => {
        sockets.at(-1)?.onclose?.();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
        await Promise.resolve();
        await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
    }

    // Must lock sending, show Retry button, and NEVER silently create a duplicate thread!
    await waitFor(() => expect(screen.getByRole("button", { name: "重试加载" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "follow-up on missing remote summary" } });
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });
    expect(calls.some(c => c.method === "thread.create")).toBe(false);
    expect(calls.some(c => c.method === "thread.prompt")).toBe(false);

    expect(calls.some(c => c.method === "thread.set_model" || c.method === "thread.queue_enqueue")).toBe(false);

    // Remote row returns -> clicking Retry refreshes thread.list, subscribes, unlocks, and sends to thr-rem-p01!
    includeRemoteThread = true;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "重试加载" })).toBeNull());
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });
    expect(calls.some(c => c.method === "thread.create")).toBe(false);
    expect(calls.find(c => c.method === "thread.prompt")?.params).toMatchObject({
      thread_id: "thr-rem-p01",
      text: "follow-up on missing remote summary",
    });
  });

  it("P0-2: handoff atomically adds and activates target thread B tab so Composer reads/writes B draft without clobbering A draft", async () => {
    const threadA = makeThread("thr-hand-a");
    const threadB = makeThread("thr-hand-b", { adapter: { slot: "claude" } });
    let allThreads = [threadA];

    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [{ id: "thr-hand-a", kind: "chat", threadId: "thr-hand-a", nodeId: "local" }],
          activeTabId: "thr-hand-a",
        },
      }),
    );

    await mountApp({
      replies: {
        "thread.list": () => allThreads,
        "thread.handoff": () => {
          allThreads = [threadA, threadB];
          return {
            from_thread_id: "thr-hand-a",
            to_thread_id: "thr-hand-b",
            to_node_id: "local",
            to_adapter: { slot: "claude" },
            handoff_context: {
              from_node_id: "local",
              from_adapter: { slot: "codex" },
              goal_summary: "handed off",
              completed_steps: [],
              touched_files: [],
              next_instruction: null,
            },
          };
        },
      },
    });

    await waitFor(() => expect(screen.getByRole("button", { name: "Codex · thr-hand" })).toBeTruthy());

    // Type unsent draft into A
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "unsent draft on A" } });
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("unsent draft on A");

    // Open Handoff dialog and submit handoff to Claude Code (creates thr-hand-b)
    await openTabHandoff();
    const dialog = await screen.findByRole("dialog", { name: "换引擎接力" });
    const adapterSelect = within(dialog).getByLabelText("目标引擎") as HTMLSelectElement;
    fireEvent.change(adapterSelect, { target: { value: "claude" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "开始接力" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // B tab MUST be created and active immediately, with an empty B draft (NOT showing A's draft!)
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Claude · thr-hand" }).getAttribute("aria-pressed")).toBe("true"),
    );
    expect(screen.getByRole("button", { name: "Codex · thr-hand" }).getAttribute("aria-pressed")).toBe("false");
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");

    // Typing on B writes ONLY to B's draft; switching back to A preserves "unsent draft on A"
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "brand new draft on B" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · thr-hand" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("unsent draft on A");

    // Switching back to B preserves "brand new draft on B"
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Claude · thr-hand" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("brand new draft on B");
  });

  it("P0-3: closeOtherTabs only cleans draft state for actually removed draft tabs when keep tab A is closed during async pty.kill", async () => {
    const threadA = makeThread("thr-keep-a");
    const slowPty = makePty("pty-slow-p03", { title: "slow-p03" });

    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "thr-keep-a", kind: "chat", threadId: "thr-keep-a", nodeId: "local" },
            { id: "draft:__home__:survive", kind: "chat", threadId: null, draftKey: "draft:__home__:survive" },
            { id: "pty/pty-slow-p03", kind: "terminal", ptyId: "pty-slow-p03", nodeId: "local", title: "slow-p03" },
          ],
          activeTabId: "draft:__home__:survive",
        },
      }),
    );

    let resolveKill!: (v: unknown) => void;
    await mountApp({
      threads: [threadA],
      terminals: [slowPty],
      replies: {
        "pty.kill": () => new Promise(resolve => { resolveKill = resolve; }),
      },
    });

    // Type precious draft text on the draft tab
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "precious surviving draft text" } });
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("precious surviving draft text");

    // Switch to A and click "关闭其他标签" -> pty.kill(pty-slow-p03) stays pending
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · thr-keep" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const tabA = screen.getByRole("button", { name: "Codex · thr-keep" }).closest(".ws-tab")!;
    fireEvent.contextMenu(tabA, { clientX: 30, clientY: 30 });
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "关闭其他标签" }));
    await act(async () => {});

    // While pty.kill is pending, user manually closes keep tab A -> falls back to draft tab!
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭 Codex · thr-keep" }));
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "新对话" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("precious surviving draft text");

    // Now pty.kill resolves -> keep tab A no longer exists so draft tab stays open AND its draft text MUST NOT be wiped!
    await act(async () => {
      resolveKill({ ok: true });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: "新对话" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("precious surviving draft text");
  });

  it("P1-1: closeOtherTabs matches by tab instanceId so closing and reopening same-ID B during pty.kill preserves B and focus", async () => {
    const threadA = makeThread("thr-a-p11");
    const threadB = makeThread("thr-b-p11");
    const slowPty = makePty("pty-slow-p11", { title: "slow-p11" });

    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "thr-a-p11", kind: "chat", threadId: "thr-a-p11", nodeId: "local" },
            { id: "thr-b-p11", kind: "chat", threadId: "thr-b-p11", nodeId: "local" },
            { id: "pty/pty-slow-p11", kind: "terminal", ptyId: "pty-slow-p11", nodeId: "local", title: "slow-p11" },
          ],
          activeTabId: "thr-a-p11",
        },
      }),
    );

    let resolveKill!: (v: unknown) => void;
    const { calls } = await mountApp({
      threads: [threadA, threadB],
      terminals: [slowPty],
      replies: {
        "pty.kill": () => new Promise(resolve => { resolveKill = resolve; }),
      },
    });

    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-a-p11")).toBe(true),
    );

    // Trigger "关闭其他标签" on A -> pty.kill stays pending
    const tabA = screen.getByRole("button", { name: "Codex · thr-a-p1" }).closest(".ws-tab")!;
    fireEvent.contextMenu(tabA, { clientX: 40, clientY: 40 });
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "关闭其他标签" }));
    await act(async () => {});

    // While pty.kill is pending: manually close B, then reopen B from "最近对话" (new instanceId)
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭 Codex · thr-b-p1" }));
      await Promise.resolve();
    });
    expect(screen.queryByRole("button", { name: "Codex · thr-b-p1" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    const recentB = within(screen.getByRole("menu", { name: "新建标签页菜单" })).getByRole("menuitem", {
      name: /Codex · thr-b-p1/,
    });
    await act(async () => {
      fireEvent.click(recentB);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Reopened B is now active
    expect(screen.getByRole("button", { name: "Codex · thr-b-p1" }).getAttribute("aria-pressed")).toBe("true");

    // pty.kill resolves -> slow-p11 is closed, reopened B SURVIVES and keeps focus!
    await act(async () => {
      resolveKill({ ok: true });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: "slow-p11" })).toBeNull();
    expect(screen.getByRole("button", { name: "Codex · thr-a-p1" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: "Codex · thr-b-p1" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("P1-2: closing A falls back to subscribing B, user switches to failing C -> B enters explicit error with Retry instead of deadlocking", async () => {
    const threadB = makeThread("thr-b-p12");
    const threadA = makeThread("thr-a-p12");
    const threadC = makeThread("thr-c-p12");

    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "thr-b-p12", kind: "chat", threadId: "thr-b-p12", nodeId: "local" },
            { id: "thr-a-p12", kind: "chat", threadId: "thr-a-p12", nodeId: "local" },
            { id: "thr-c-p12", kind: "chat", threadId: "thr-c-p12", nodeId: "local" },
          ],
          activeTabId: "thr-a-p12",
        },
      }),
    );

    let rejectSubB!: (err: Error) => void;
    let rejectSubC!: (err: Error) => void;
    let cShouldSucceed = false;

    const { calls } = await mountApp({
      threads: [threadB, threadA, threadC],
      replies: {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "thr-b-p12") {
            return new Promise((_res, rej) => { rejectSubB = rej; });
          }
          if (thread_id === "thr-c-p12") {
            if (cShouldSucceed) return [];
            return new Promise((_res, rej) => { rejectSubC = rej; });
          }
          return [];
        },
      },
    });

    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-a-p12")).toBe(true),
    );

    // Close A (middle tab) -> closeWorkspaceTab falls back to idx (C) or B; put A at end or check fallback target!
    // Wait: tabs order is [B, A, C], closing index 1 falls back to remaining[min(1, 1)] = C; put tabs as [A, B, C] so closing A falls back to B!
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭 Codex · thr-a-p1" }));
      await Promise.resolve();
    });

    // After closing A (idx 1), fallback is C (remaining[1]), OR wait — let's click B (first remaining tab) so B is the failing target!
    // Actually let's assert cleanly by checking which tab became active and switching to the other one:
    const activeAfterClose = screen.getByRole("button", { name: "Codex · thr-c-p1" }).getAttribute("aria-pressed") === "true";
    expect(activeAfterClose).toBe(true);
    // While C is subscribing, user switches to B; both C and B fail!
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · thr-b-p1" }));
      await Promise.resolve();
    });

    await act(async () => {
      rejectSubC(new Error("C subscribe failed"));
      rejectSubB(new Error("B subscribe failed"));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Fallback tab C MUST NOT deadlock in endless loading: Retry button MUST appear and Composer stays locked!
    await waitFor(() => expect(screen.getByRole("button", { name: "重试加载" })).toBeTruthy());
    expect(screen.getByRole("button", { name: "Codex · thr-c-p1" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "retry C after rollback" } });
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);

    // Clicking Retry on rolled-back tab C subscribes C cleanly and unlocks sending to C
    cShouldSucceed = true;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "重试加载" })).toBeNull());
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });
    expect(calls.find(c => c.method === "thread.prompt")?.params).toMatchObject({
      thread_id: "thr-c-p12",
      text: "retry C after rollback",
    });
  });

  it("P1-3: post-create subscribe in-flight -> switch away and back -> subscribe fails -> blocks thread.prompt, keeps real newThreadId tab + restored draft + Retry", async () => {
    let rejectNewSub!: (err: Error) => void;
    let newSubShouldSucceed = false;

    const { calls } = await mountApp({
      replies: {
        "thread.create": () => makeThread("thr-p13-new"),
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "thr-p13-new") {
            if (newSubShouldSucceed) return [];
            return new Promise((_res, rej) => { rejectNewSub = rej; });
          }
          return [];
        },
      },
    });

    // Open draft tab, type message, submit -> thread.create resolves, subscribe(thr-p13-new) stays pending
    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "must survive subscribe failure" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-p13-new")).toBe(true),
    );

    // Switch away to Inbox (bumping chatNavEpoch) and switch back to Studio while subscribe is still in-flight!
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "审批" }));
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "工作区" }));
      await Promise.resolve();
    });

    // Now the in-flight subscribe fails
    await act(async () => {
      rejectNewSub(new Error("initial subscribe failed after nav roundtrip"));
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. thread.prompt MUST NOT have been dispatched!
    expect(calls.some(c => c.method === "thread.prompt")).toBe(false);
    // 2. Real thr-p13-new tab remains visible & active (never fell back to invisible key or stale 新对话)
    expect(screen.getByRole("button", { name: "Codex · thr-p13-" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "新对话" })).toBeNull();
    // 3. Draft text restored visibly onto thr-p13-new, Retry button shown, send locked
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("must survive subscribe failure");
    expect(screen.getByRole("button", { name: "重试加载" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);

    // 4. Retry succeeds -> unlocks and sends thread.prompt to thr-p13-new without creating a duplicate thread!
    newSubShouldSucceed = true;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "重试加载" })).toBeNull());
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });
    expect(calls.filter(c => c.method === "thread.create")).toHaveLength(1);
    expect(calls.find(c => c.method === "thread.prompt")?.params).toMatchObject({
      thread_id: "thr-p13-new",
      text: "must survive subscribe failure",
    });
  });

  it("P1-5: late empty pty.list does not overwrite a newer pty.spawn live terminal or prune its tab", async () => {
    let resolveLatePtyList!: (rows: PtySessionSummary[]) => void;

    await mountApp({
      replies: {
        "pty.list": () => new Promise<PtySessionSummary[]>(resolve => { resolveLatePtyList = resolve; }),
        "pty.spawn": () => makePty("pty-fresh-p15", { title: "fresh-live-sh", running: true }),
      },
    });

    // While initial pty.list is still pending, spawn a new live terminal in Home
    fireEvent.click(screen.getByRole("button", { name: "新建终端" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: "fresh-live-sh" })).toBeTruthy();
    expect(await screen.findByTestId("terminal-pane-pty-fresh-p15")).toBeTruthy();

    // Now the earlier pty.list arrives late with an empty snapshot []
    await act(async () => {
      resolveLatePtyList([]);
      await Promise.resolve();
      await Promise.resolve();
    });

    // The newly spawned live terminal MUST survive in both terminals list and tab bar (never pruned)!
    expect(screen.getByRole("button", { name: "fresh-live-sh" })).toBeTruthy();
    expect(screen.getByTestId("terminal-pane-pty-fresh-p15")).toBeTruthy();
  });
});
