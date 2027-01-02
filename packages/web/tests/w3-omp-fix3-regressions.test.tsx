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

describe("Item 83 W3-OMP-Fix3 regressions (1 P0 + 7 P1)", () => {
  async function mountCodex(replies: Record<string, unknown>) {
    const thread = makeThread("thr-codex-a");
    localStorage.setItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify({
      [HOME_WORKSPACE_ID]: {
        tabs: [{ id: thread.thread_id, kind: "chat", threadId: thread.thread_id, nodeId: "local" }],
        activeTabId: thread.thread_id,
      },
    }));
    const app = await mountApp({ threads: [thread], replies });
    await waitFor(() => expect(app.calls).toContainEqual({
      method: "thread.subscribe", params: expect.objectContaining({ thread_id: thread.thread_id }),
    }));
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog = within(screen.getByRole("dialog", { name: "选择模型与智能体" }));
    fireEvent.click(dialog.getByRole("tab", { name: /Claude/ }));
    return { ...app, dialog, textarea: screen.getByLabelText("消息") as HTMLTextAreaElement };
  }

  it("waits for set_model, updates the active tab in place and preserves the next draft and focus", async () => {
    let resolveModel!: (thread: ThreadSummary) => void;
    const { calls, dialog, textarea } = await mountCodex({
      "thread.set_model": () => new Promise<ThreadSummary>(resolve => { resolveModel = resolve; }),
    });
    fireEvent.click(dialog.getByRole("button", { name: "手动输入模型 ID…" }));
    const input = dialog.getByLabelText("自定义模型 ID");
    fireEvent.change(input, { target: { value: " claude-opus " } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.change(textarea, { target: { value: "continue here" } });
    await act(async () => { fireEvent.submit(textarea.form!); });
    expect(calls).toContainEqual({
      method: "thread.set_model",
      params: { thread_id: "thr-codex-a", adapter: { slot: "claude" }, model: "claude-opus", effort: "high" },
    });
    expect(calls.some(c => c.method === "thread.prompt")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    fireEvent.click(screen.getByRole("button", { name: "推理强度：低" }));
    fireEvent.keyDown(window, { key: "Escape" });
    textarea.focus();
    fireEvent.change(textarea, { target: { value: "next draft" } });
    await act(async () => { resolveModel(makeThread("thr-codex-a", { adapter: { slot: "claude" } })); });
    expect(calls.filter(c => c.method === "thread.prompt")).toEqual([{
      method: "thread.prompt", params: { thread_id: "thr-codex-a", text: "continue here", permission_mode: "ask" },
    }]);
    expect(calls.some(c => c.method === "thread.create" || c.method === "thread.handoff")).toBe(false);
    expect(screen.getByRole("button", { name: "Claude · thr-code" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText(/原地切换/)).toBeNull();
    expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("claude-opus低");
    expect(screen.getByLabelText("消息")).toBe(textarea);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe("next draft");
  });

  it.each([new Error("engine unavailable"), makeThread("thr-codex-a")])(
    "does not prompt the old engine when an empty-model switch is rejected or unconfirmed (%#)",
    async response => {
      const settings = makeSettings();
      settings.agent_configs[1]!.default_model = null;
      const { calls, dialog, textarea } = await mountCodex({
        "node.settings_get": settings,
        "thread.set_model": response,
      });
      fireEvent.click(dialog.getByRole("button", { name: "使用该引擎默认模型" }));
      fireEvent.change(textarea, { target: { value: " retry me " } });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "发送" })); });
      expect(calls).toContainEqual({
        method: "thread.set_model",
        params: { thread_id: "thr-codex-a", adapter: { slot: "claude" }, model: "", effort: "high" },
      });
      expect(calls.some(c => c.method === "thread.prompt" || c.method === "thread.create")).toBe(false);
      expect(screen.getByRole("button", { name: "Codex · thr-code" }).getAttribute("aria-pressed")).toBe("true");
      expect(textarea.value).toBe(" retry me ");
    },
  );

  function pushModel(sockets: FakeSocket[], seq: number, slot: string, model: string) {
    act(() => {
      const event = {
        thread_id: "thr-codex-a", turn_id: "model-" + seq, seq, item_id: null, created_at_ms: 1000 + seq,
        event_kind: "model_changed", payload: { thread_id: "thr-codex-a", adapter: { slot }, model, effort: "medium" },
      };
      sockets.at(-1)?.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method: "event.thread_event", params: { event } }) });
    });
  }

  it("restores the draft when another client supersedes an in-flight switch", async () => {
    let reply!: (thread: ThreadSummary) => void;
    const { calls, sockets, dialog, textarea } = await mountCodex({
      "thread.set_model": () => new Promise<ThreadSummary>(resolve => { reply = resolve; }),
    });
    fireEvent.click(dialog.getByRole("button", { name: "使用该引擎默认模型" }));
    fireEvent.change(textarea, { target: { value: "only for Claude" } });
    await act(async () => { fireEvent.submit(textarea.form!); });
    pushModel(sockets, 2, "codex", "gpt-5");
    await act(async () => { reply(makeThread("thr-codex-a", { adapter: { slot: "claude" }, last_seq: 1 })); });
    expect(calls.some(c => c.method === "thread.prompt")).toBe(false);
    expect(screen.getByRole("button", { name: "Codex · thr-code" }).getAttribute("aria-pressed")).toBe("true");
    expect(textarea.value).toBe("only for Claude");
  });

  it("projects model changes from another client without treating them as a running handoff", async () => {
    const { calls, sockets, textarea } = await mountCodex({});
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.change(textarea, { target: { value: "continue on the updated model" } });
    pushModel(sockets, 2, "claude", "claude-opus");
    pushModel(sockets, 1, "codex", "gpt-5");
    expect(screen.getByRole("button", { name: "Claude · thr-code" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("claude-opus中");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "发送" })); });
    expect(calls.some(c => c.method === "thread.set_model" || c.method === "thread.create")).toBe(false);
    expect(calls.find(c => c.method === "thread.prompt")?.params).toMatchObject({
      thread_id: "thr-codex-a", text: "continue on the updated model",
    });
  });

  it("freezes the new engine, model and effort in the queue without changing the running turn", async () => {
    const { calls, dialog, textarea } = await mountCodex({
      "thread.subscribe": [{
        thread_id: "thr-codex-a", turn_id: "turn-1", seq: 1, event_kind: "turn_started",
        item_id: null, created_at_ms: 1000, payload: { has_checkpoint: true },
      }],
      "thread.queue_enqueue": (params: object) => ({ item: {
        ...params, queue_id: "q-1", position: 0, status: "queued", created_at_ms: 1001, updated_at_ms: 1001,
      } }),
    });
    fireEvent.click(dialog.getByRole("button", { name: "使用该引擎默认模型" }));
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    fireEvent.click(screen.getByRole("button", { name: "推理强度：低" }));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.change(textarea, { target: { value: "next turn" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "加入队列" })); });
    expect(calls).toContainEqual({
      method: "thread.queue_enqueue",
      params: { thread_id: "thr-codex-a", text: "next turn", attachments: [], frozen_config: {
        agent_slot: "claude", model: "claude-sonnet-4-5", effort: "low", permission_mode: "ask",
      } },
    });
    expect(calls.some(c => ["thread.set_model", "thread.prompt", "thread.create"].includes(c.method))).toBe(false);
    expect(screen.getByRole("button", { name: "Codex · thr-code" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("can still explicitly open a separate Claude draft without changing the existing Codex thread", async () => {
    const { calls, dialog } = await mountCodex({
      "thread.create": (params: { adapter: ThreadSummary["adapter"] }) =>
        makeThread("thr-claude-new", { adapter: params.adapter }),
    });
    fireEvent.click(dialog.getByRole("button", { name: "使用该引擎默认模型" }));

    // Clicking the explicit CTA opens a new draft tab pre-selected with Claude in the current workspace
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /用 Claude.*新建对话标签页/ }));
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: "新对话" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Codex · thr-code" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("claude-sonnet-4-5");

    // Sending in the new pre-selected Claude draft tab creates a Claude thread without touching thread A
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "hello claude" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const createCall = calls.find(c => c.method === "thread.create");
    expect(createCall?.params).toMatchObject({ adapter: { slot: "claude" } });
    expect(calls.some(c => c.method === "thread.prompt" && (c.params as { thread_id: string }).thread_id === "thr-codex-a")).toBe(false);
    expect(calls.some(c => c.method === "thread.prompt" && (c.params as { thread_id: string }).thread_id === "thr-claude-new")).toBe(true);
  });

  it("P1-1: initial subscribe fails while user is on Inbox page -> returning to Studio restores error alert, Retry button, and draft text", async () => {
    let rejectSub!: (err: Error) => void;
    let allowSub = false;

    const { calls } = await mountApp({
      replies: {
        "thread.create": () => makeThread("thr-p11-inbox"),
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "thr-p11-inbox") {
            if (allowSub) return [];
            return new Promise((_res, rej) => { rejectSub = rej; });
          }
          return [];
        },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "draft survives inbox sub error" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-p11-inbox")).toBe(true),
    );

    // Switch to Inbox page BEFORE subscribe settles
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "审批" }));
      await Promise.resolve();
    });

    // Subscribe fails WHILE user is on Inbox page
    await act(async () => {
      rejectSub(new Error("subscribe failed during inbox visit"));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Return to Studio workspace
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "工作区" }));
      await Promise.resolve();
    });

    // MUST show real tab, restored draft text, persisted error message, Retry button, and locked Send
    expect(calls.some(c => c.method === "thread.prompt")).toBe(false);
    expect(screen.getByRole("button", { name: "Codex · thr-p11-" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("draft survives inbox sub error");
    expect(screen.getByText("subscribe failed during inbox visit")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试加载" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);

    // Retry succeeds -> unlocks and sends cleanly to thr-p11-inbox
    allowSub = true;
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
      thread_id: "thr-p11-inbox",
      text: "draft survives inbox sub error",
    });
  });

  it("P1-2: roundtrip Studio -> Inbox -> Studio before thread.create resolves still subscribes, promotes tab in-place, and restores draft on prompt failure", async () => {
    let resolveCreate!: (v: ThreadSummary) => void;

    const { calls } = await mountApp({
      replies: {
        "thread.create": () => new Promise<ThreadSummary>(resolve => { resolveCreate = resolve; }),
        "thread.prompt": () => new Error("prompt rejected after roundtrip"),
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "roundtrip create prompt" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });
    expect(calls.some(c => c.method === "thread.create")).toBe(true);

    // Switch to Inbox and back to Studio BEFORE thread.create resolves
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "审批" }));
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "工作区" }));
      await Promise.resolve();
    });

    // Now thread.create resolves -> must subscribe, promote draft in-place, and when prompt rejects restore draft onto real tab!
    await act(async () => {
      resolveCreate(makeThread("thr-p12-rt"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-p12-rt")).toBe(true);
    expect(screen.getByRole("button", { name: "Codex · thr-p12-" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "新对话" })).toBeNull();
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("roundtrip create prompt");
  });

  it("P1-2b: thread.create resolves while still on Inbox and prompt rejects -> returning to Studio shows promoted real tab, subscribes, and preserves draft", async () => {
    let resolveCreate!: (v: ThreadSummary) => void;

    const { calls } = await mountApp({
      replies: {
        "thread.create": () => new Promise<ThreadSummary>(resolve => { resolveCreate = resolve; }),
        "thread.prompt": () => new Error("prompt rejected while on inbox"),
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "inbox create prompt" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await Promise.resolve();
    });

    // Switch to Inbox and stay there while thread.create resolves and thread.prompt rejects
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "审批" }));
      await Promise.resolve();
    });
    await act(async () => {
      resolveCreate(makeThread("thr-p12-inbox"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Return to Studio -> real tab thr-p12-inbox is active, subscribed cleanly, with restored draft intact!
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "工作区" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-p12-inbox")).toBe(true);
    expect(screen.getByRole("button", { name: "Codex · thr-p12-" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "新对话" })).toBeNull();
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("inbox create prompt");
  });

  it("P1-3: closing A falls back to cold-subscribing B -> Inbox roundtrip + subscribe failure -> B enters error with Retry instead of sticking in loading", async () => {
    const threadA = makeThread("thr-a-p13");
    const threadB = makeThread("thr-b-p13");
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "thr-a-p13", kind: "chat", threadId: "thr-a-p13", nodeId: "local" },
            { id: "thr-b-p13", kind: "chat", threadId: "thr-b-p13", nodeId: "local" },
          ],
          activeTabId: "thr-a-p13",
        },
      }),
    );

    let rejectSubB!: (err: Error) => void;
    let bShouldSucceed = false;

    const { calls } = await mountApp({
      threads: [threadA, threadB],
      replies: {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "thr-b-p13") {
            if (bShouldSucceed) return [];
            return new Promise((_res, rej) => { rejectSubB = rej; });
          }
          return [];
        },
      },
    });

    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-a-p13")).toBe(true),
    );

    // Close A -> falls back to cold-subscribing B
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭 Codex · thr-a-p1" }));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-b-p13")).toBe(true),
    );

    // Roundtrip to Inbox and back while B's cold subscribe is pending, then reject B's subscribe
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "审批" }));
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "工作区" }));
      await Promise.resolve();
    });
    await act(async () => {
      rejectSubB(new Error("B cold subscribe failed after inbox roundtrip"));
      await Promise.resolve();
      await Promise.resolve();
    });

    // B MUST show Retry button (NOT stuck in loading!) and lock Send until retried
    await waitFor(() => expect(screen.getByRole("button", { name: "重试加载" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "after retry B" } });
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);

    bShouldSucceed = true;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "重试加载" })).toBeNull());
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("P1-4: closeOtherTabs on A removes cold-subscribing B -> late subscribe(B) does NOT reopen B or steal focus", async () => {
    const threadA = makeThread("thr-a-p14");
    const threadB = makeThread("thr-b-p14");
    const slowPty = makePty("pty-p14-slow", { title: "pty-p14-slow" });
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "thr-a-p14", kind: "chat", threadId: "thr-a-p14", nodeId: "local" },
            { id: "thr-b-p14", kind: "chat", threadId: "thr-b-p14", nodeId: "local" },
            { id: "pty/pty-p14-slow", kind: "terminal", ptyId: "pty-p14-slow", nodeId: "local", title: "pty-p14-slow" },
          ],
          activeTabId: "thr-a-p14",
        },
      }),
    );

    let resolveSubB!: (v: unknown) => void;
    let resolveKill!: (v: unknown) => void;

    const { calls } = await mountApp({
      threads: [threadA, threadB],
      terminals: [slowPty],
      replies: {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "thr-b-p14") {
            return new Promise(resolve => { resolveSubB = resolve; });
          }
          return [];
        },
        "pty.kill": () => new Promise(resolve => { resolveKill = resolve; }),
      },
    });

    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-a-p14")).toBe(true),
    );

    // Click B -> cold subscribe(B) stays pending while A remains active tab
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · thr-b-p1" }));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-b-p14")).toBe(true),
    );

    // Trigger "关闭其他标签" on A -> kill pty-p14-slow -> removes B and pty-p14-slow
    const tabA = screen.getByRole("button", { name: "Codex · thr-a-p1" }).closest(".ws-tab")!;
    fireEvent.contextMenu(tabA, { clientX: 40, clientY: 40 });
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "关闭其他标签" }));
    await act(async () => {});

    await act(async () => {
      resolveKill({ ok: true });
      await Promise.resolve();
      await Promise.resolve();
    });

    // B is gone from the tab bar
    expect(screen.queryByRole("button", { name: "Codex · thr-b-p1" })).toBeNull();
    expect(screen.getByRole("button", { name: "Codex · thr-a-p1" }).getAttribute("aria-pressed")).toBe("true");

    // Late subscribe(B) resolves -> MUST NOT reopen B or steal focus from A!
    await act(async () => {
      resolveSubB([]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: "Codex · thr-b-p1" })).toBeNull();
    expect(screen.getByRole("button", { name: "Codex · thr-a-p1" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("P1-5: closing missing-summary tab during Retry thread.list prevents late thread.list from reopening closed tab", async () => {
    const keepThread = makeThread("thr-keep-p15");
    const remoteThread = makeThread("thr-missing-p15", { origin_node_id: "remote-1" });
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "thr-keep-p15", kind: "chat", threadId: "thr-keep-p15", nodeId: "local" },
            { id: "thr-missing-p15", kind: "chat", threadId: "thr-missing-p15", nodeId: "remote-1" },
          ],
          activeTabId: "thr-missing-p15",
        },
      }),
    );

    let listCallCount = 0;
    let resolveRetryList!: (rows: ThreadSummary[]) => void;

    await mountApp({
      threads: [keepThread],
      replies: {
        "thread.list": () => {
          listCallCount += 1;
          if (listCallCount === 1) return [keepThread];
          return new Promise<ThreadSummary[]>(resolve => { resolveRetryList = resolve; });
        },
      },
    });

    // Missing-summary tab shows Retry button
    const retryBtn = await screen.findByRole("button", { name: "重试加载" });
    expect(retryBtn.closest('[role="alert"]')?.textContent).toContain("该会话暂不可用");
    expect(screen.queryByText(/请点击下方「重试加载」/)).toBeNull();
    fireEvent.click(retryBtn);
    await act(async () => {});

    // While retry thread.list is pending, user closes thr-missing-p15 -> falls back to thr-keep-p15
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /关闭 .*thr-miss/ }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole("button", { name: /thr-miss/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Codex · thr-keep" }).getAttribute("aria-pressed")).toBe("true");

    // Late retry thread.list now resolves WITH thr-missing-p15 present -> MUST NOT reopen it or steal focus!
    await act(async () => {
      resolveRetryList([keepThread, remoteThread]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: /thr-miss/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Codex · thr-keep" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("P1-6: stale pty.list with running=true after event.pty_exited does NOT overwrite exited state or trigger pty.kill on close", async () => {
    let resolveStalePtyList!: (rows: PtySessionSummary[]) => void;

    const { calls, sockets } = await mountApp({
      replies: {
        "pty.list": () => new Promise<PtySessionSummary[]>(resolve => { resolveStalePtyList = resolve; }),
        "pty.spawn": () => makePty("pty-p16-exit", { title: "pty-p16-exit", running: true, exit_code: null }),
      },
    });

    // Spawn terminal while initial pty.list is still in flight
    fireEvent.click(screen.getByRole("button", { name: "新建终端" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "pty-p16-exit" })).toBeTruthy();

    // Terminal exits via event.pty_exited
    await act(async () => {
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          jsonrpc: "2.0",
          method: "event.pty_exited",
          params: { origin_node_id: "local", pty_id: "pty-p16-exit", exit_code: 0 },
        }),
      });
      await Promise.resolve();
    });

    // Stale pty.list now arrives late claiming pty-p16-exit is still running=true!
    await act(async () => {
      resolveStalePtyList([makePty("pty-p16-exit", { title: "pty-p16-exit", running: true, exit_code: null })]);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Close the exited terminal tab -> MUST NOT call pty.kill!
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭 pty-p16-exit" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: "pty-p16-exit" })).toBeNull();
    expect(calls.some(c => c.method === "pty.kill")).toBe(false);
  });

  it("P1-7: tab context menu '查看变更' catches first-subscribe failure via run() with visible error and zero unhandled rejections", async () => {
    const threadA = makeThread("thr-a-p17");
    const threadB = makeThread("thr-b-p17");
    localStorage.setItem(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        [HOME_WORKSPACE_ID]: {
          tabs: [
            { id: "thr-a-p17", kind: "chat", threadId: "thr-a-p17", nodeId: "local" },
            { id: "thr-b-p17", kind: "chat", threadId: "thr-b-p17", nodeId: "local" },
          ],
          activeTabId: "thr-a-p17",
        },
      }),
    );

    const unhandled: unknown[] = [];
    const onWindowUnhandled = (event: PromiseRejectionEvent) => { unhandled.push(event.reason); };
    const onProcessUnhandled = (reason: unknown) => { unhandled.push(reason); };
    const nodeProc = (globalThis as {
      process?: {
        on?: (event: string, listener: (reason: unknown) => void) => void;
        off?: (event: string, listener: (reason: unknown) => void) => void;
      };
    }).process;
    window.addEventListener("unhandledrejection", onWindowUnhandled);
    nodeProc?.on?.("unhandledRejection", onProcessUnhandled);
    try {
      const { calls } = await mountApp({
        threads: [threadA, threadB],
        replies: {
          "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
            if (thread_id === "thr-b-p17") {
              return new Error("background diff subscribe boom");
            }
            return [];
          },
        },
      });

      await waitFor(() =>
        expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "thr-a-p17")).toBe(true),
      );

      const tabB = screen.getByRole("button", { name: "Codex · thr-b-p1" }).closest(".ws-tab")!;
      fireEvent.contextMenu(tabB, { clientX: 60, clientY: 60 });
      await act(async () => {
        fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "查看变更" }));
        await Promise.resolve();
        await Promise.resolve();
        await new Promise(resolve => setTimeout(resolve, 10));
      });

      expect(unhandled).toHaveLength(0);
      expect(await screen.findByText(/background diff subscribe boom/)).toBeTruthy();
    } finally {
      window.removeEventListener("unhandledrejection", onWindowUnhandled);
      nodeProc?.off?.("unhandledRejection", onProcessUnhandled);
    }
  });
});
