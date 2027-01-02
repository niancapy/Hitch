import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BotRoutine, RoomGoal, RoomGoalTask, TicketRecord, TicketListParams } from "@hitch/protocol";
import type { OrchestrationTask, OrchestratorSnapshot, WorkerDelivery, WorkerGate, DiffFile, NodeAgentSlotConfig, NodeSettingsSnapshot, PermissionRequest, ReviewBatchSubmission } from "@hitch/protocol";
import { App } from "../src/App";
import { openTabHandoff, openNewChatDraft, openThreadInWorkspace } from "./testHelpers";

const codex: NodeAgentSlotConfig = {
  adapter: { slot: "codex" }, label: "Codex", enabled: true, binary_path: null,
  default_model: null, default_effort: null, default_provider: null, args: [], extra_env: {},
  opens_as: "follow_default", tui_command: null, tui_extra_args: [],
};
const settings: NodeSettingsSnapshot = {
  external_skill_sync: { enabled: false, targets: ["shared"] },
  node_id: "local", display_name: "Local", os_arch: "test", daemon_version: "2", config_revision: 7,
  worktree_root: "/test", enable_os_sandbox: false, auto_allow_command_prefixes: [],
  today_api_spent_usd: 0, daily_api_cap_usd: 10, builtin_pi_providers: [],
  agent_configs: [
    codex,
    { ...codex, label: "SystemPi", adapter: { slot: "system_pi" } },
    { ...codex, label: "Claude", enabled: false, adapter: { slot: "claude" } },
    { ...codex, label: "BuiltinPi", adapter: { slot: "builtin_pi" } },
  ],
  agent_probes: [{
    adapter: { slot: "system_pi" }, enabled: true, resolved_path: "/test/pi", version: "1",
    binary_found: true, auth_state: "ready", quota_state: { state: "healthy" }, detail_note: "本地 Skills 12 项",
  }],
};
const request: PermissionRequest = {
  request_id: "r1", node_id: "local", thread_id: "t", turn_id: "turn", tool_name: "Read",
  summary: "example", options: ["allow_once", "reject_once"], created_at_ms: 0,
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.head.innerHTML = "";
});

async function mount(compact = false, onBackgroundPermission?: (request: PermissionRequest) => void, ids = ["t"],
  initial: Record<string, unknown> = {}, botsEnabled?: boolean, storage = new Map<string, string>()) {
  vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ node_id: "local", display_name: "Local", ...(botsEnabled !== undefined && { bots_enabled: botsEnabled }) }) }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const media = Object.assign(new EventTarget(), { matches: compact });
  vi.stubGlobal("matchMedia", (query: string) => query.includes("max-width") ? media :
    Object.assign(new EventTarget(), { matches: false, addListener: vi.fn(), removeListener: vi.fn() }));
  const replies: Record<string, unknown> = {
    "prefs.ui_surface_get": {
      default_worker_surface: "chat", auto_open_project_shell: false, remember_last_launch_choice_per_project: true,
      terminal_font_family: "monospace", terminal_font_size: 13, terminal_line_height: 1.25, terminal_copy_on_select: false,
    },
    "pty.list": [],
    "profile.list": [],
    "project.list": [],
    "mount.list": [],
    "board.issue_list": [],
    "ticket.list": Object.assign(new Error("Method not found"), { code: -32601 }),
    "board.comment_list": [],
    "mesh.list_artifacts": [],
    "group.list": [],
    "bot.list": [],
    "bot.binding_list": [],
    "bot.routine_list": [],
    "bot.mind_list_files": { bot_id: "bot-1", host_node_id: "remote", files: [] },
    "bot.mind_history": ({ bot_id }: { bot_id: string }) => ({ bot_id, session_frozen: false, commits: [] }),
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
    "orchestrator.tasks_list": ({ parent_thread_id }: { parent_thread_id: string }) => ({ parent_thread_id, hold: false, tasks: [], runs: [] }),
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({ thread_id, items: [] }),
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => quota(target_node_id),
    "hosts.list": { local_node_id: "local", local_display_name: "Local", servers: [], ssh_targets: [] },
    "pty.detach": null,
    "node.settings_get": settings,
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 5, providers: [] },
    "thread.list": ids.map(thread_id => ({ thread_id, adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example" })),
    "inbox.list": [request],
    "inbox.list_proposals": [],
    "inbox.resolve_permission": null,
    "thread.cancel": null,
    "thread.unsubscribe": { unsubscribed: true },
    ...initial,
  };
  const calls: { method: string; params: unknown }[] = [];
  const input: Uint8Array[] = [];
  const socket = {
    onmessage: null as null | ((message: { data: string }) => void),
    onopen: null as null | (() => void),
    onclose: null as null | (() => void),
    close: vi.fn(),
    send(data: string | Uint8Array) {
      if (typeof data !== "string") { input.push(data); return; }
      const { id, method, params } = JSON.parse(data);
      calls.push({ method, params });
      if (!(method in replies)) throw new Error("Unexpected call " + method);
      const reply = replies[method];
      const result = typeof reply === "function" ? reply(params) : reply;
      function respond(value: unknown) {
        const body = value instanceof Error ? { error: { code: "code" in value ? value.code : 409,
          message: value.message, data: "data" in value ? value.data : undefined } } : { result: value };
        socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, ...body }) });
      }
      if (result instanceof Promise) void result.then(respond);
      else respond(result);
    },
  };
  const factory = vi.fn().mockReturnValue(socket);
  render(<App socketFactory={factory} onBackgroundPermission={onBackgroundPermission} />);
  await act(async () => socket.onopen!());
  expect(factory).toHaveBeenCalledWith(expect.stringMatching(/^ws:.*\/ws$/));
  expect(fetch).toHaveBeenCalledWith("/health", expect.anything());
  expect(calls).toContainEqual({ method: "node.settings_get", params: { target_node_id: "local" } });
  function push(method: string, params: object) {
    act(() => socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", method, params }) }));
  }
  function failInput(pty_id: string) {
    act(() => socket.onmessage!({ data: JSON.stringify({
      jsonrpc: "2.0", id: null, error: { code: -32000, message: "broken pipe", data: { pty_id, kind: "pty_input_failed" } },
    }) }));
  }
  return { calls, replies, push, media, input, socket, failInput };
}

async function click(label: string) {
  if (label === "新建对话") {
    const existingDraftTab = screen.queryByRole("button", { name: "新对话" });
    if (existingDraftTab) {
      await act(async () => { fireEvent.click(existingDraftTab); });
      return;
    }
    openNewChatDraft(true);
    await act(async () => {});
    return;
  }
  if (label.startsWith("Codex · ")) {
    openThreadInWorkspace(label);
    await act(async () => {});
    return;
  }
  const normalized = label.startsWith("关闭 Chat Worker · ")
    ? label.replace(/^关闭 Chat Worker · /, "关闭 ")
    : label;
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: normalized })); });
}

function quota(node_id: string, spent = 0) {
  return { node_id, cooldowns: [], budget: { node_id, utc_date: "2026-12-24",
    today_spent_usd: spent, daily_cap_usd: 10, budget_reached: spent >= 10, entries: [] } };
}

const changes: DiffFile[] = ["a.ts", "b.ts"].map(path => ({
  old_path: path, new_path: path, binary: false, hunks: [{
    header: "@@ -1 +1,2 @@", old_start: 1, old_lines: 1, new_start: 1, new_lines: 2,
    lines: [
      { kind: "deletion", old_line: 1, new_line: null, content: "removed" },
      { kind: "addition", old_line: null, new_line: 1, content: "added" },
      { kind: "addition", old_line: null, new_line: 2, content: "more" },
    ],
  }],
}));

function typeIn(label: string, value: string) {
  if (label === "消息" && !screen.queryByLabelText("消息")) {
    openNewChatDraft();
  }
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

async function openInspectorDiffTab() {
  if (!screen.queryByRole("tab", { name: /^Git 更改/ })) {
    await click("切换检查器");
  }
  await act(async () => {
    fireEvent.mouseDown(screen.getByRole("tab", { name: /^Git 更改/ }), { button: 0 });
  });
}

it("retains the full review across navigation, resize, refresh and RPC failure, then streams the new turn", { timeout: 15_000 }, async () => {
  const { calls, replies, push, media } = await mount();
  const event = { thread_id: "t", turn_id: "turn", item_id: null, created_at_ms: 1 };
  replies["thread.subscribe"] = [{ ...event, seq: 1, event_kind: "turn_completed", payload: {} }];
  replies["workspace.diff"] = changes;
  await click("Codex · t");
  await openInspectorDiffTab();
  expect(calls.at(-1)).toEqual({ method: "workspace.diff", params: { thread_id: "t", turn_id: "turn" } });
  expect(screen.queryByRole("button", { name: "展开审阅" })).toBeNull();
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(screen.getByText("removed").closest("button")!.className).toContain("deletion");
  fireEvent.click(screen.getByText("removed"));
  typeIn("行批注", "one");
  await click("b.ts");
  fireEvent.click(screen.getByText("added"));
  fireEvent.click(screen.getByText("more"), { shiftKey: true });
  typeIn("行批注", "two");
  fireEvent.click(screen.getByText("more"));
  typeIn("行批注", "three");
  typeIn("总评", "check all");
  await click("切换深色");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(screen.getByText("more").closest("button")!.getAttribute("aria-pressed")).toBe("true");
  for (const page of ["审批", "设备设置"]) {
    await click(page);
    await click("工作区");
    await openInspectorDiffTab();
    expect(screen.getByText("待发批注 · 3")).toBeTruthy();
    expect(screen.getByDisplayValue("three")).toBeTruthy();
  }
  act(() => {
    media.matches = true;
    media.dispatchEvent(new Event("change"));
  });
  await click("切换检查器");
  await click("刷新变更");
  expect(screen.getByDisplayValue("check all")).toBeTruthy();
  await click("编辑批注 1");
  typeIn("行批注", "edited");
  await click("删除批注 3");
  fireEvent.click(screen.getByText("more"));
  typeIn("行批注", "replacement");
  const expected: ReviewBatchSubmission = {
    thread_id: "t", turn_id: "turn", git_tree_oid: "HEAD",
    annotations: [
      { path: "a.ts", side: "old", start_line: 1, end_line: 1, body_md: "edited\n\n总评：check all" },
      { path: "b.ts", side: "new", start_line: 1, end_line: 2, body_md: "two" },
      { path: "a.ts", side: "new", start_line: 2, end_line: 2, body_md: "replacement" },
    ],
  };
  replies["workspace.submit_review_batch"] = new Error("Worker busy");
  await click("发送批注打回");
  expect(screen.getByRole("alert").textContent).toContain("Worker busy");
  expect(screen.getByText("待发批注 · 3")).toBeTruthy();
  expect(screen.getByDisplayValue("check all")).toBeTruthy();
  replies["workspace.submit_review_batch"] = "next";
  await click("发送批注打回");
  expect(calls.filter(call => call.method === "workspace.submit_review_batch").map(c => c.params))
    .toEqual([expected, expected]);
  expect(screen.getByText("已打回原会话")).toBeTruthy();
  await click("查看对话");
  push("event.thread_event", { event: {
    ...event, turn_id: "next", seq: 2, event_kind: "assistant_delta", payload: { text: "revising" },
  } });
  expect(screen.getByText("revising")).toBeTruthy();
  await openInspectorDiffTab();
  expect(screen.getByText("待发批注 · 0")).toBeTruthy();
  expect(screen.queryByDisplayValue("check all")).toBeNull();
  expect(calls.at(-1)).toEqual({ method: "workspace.diff", params: { thread_id: "t", turn_id: "next" } });
});

it("keeps thread drafts isolated through the inspector, a mobile failure and a successful review", async () => {
  const { replies, media } = await mount(false, undefined, ["t", "other"]);
  const event = { seq: 1, event_kind: "turn_completed", created_at_ms: 1, payload: {}, turn_id: "turn" };
  replies["thread.subscribe"] = [{ ...event, thread_id: "t" }];
  replies["workspace.diff"] = changes;
  await click("Codex · t");
  await openInspectorDiffTab();
  fireEvent.click(await screen.findByText("removed"));
  typeIn("行批注", "first draft");
  typeIn("总评", "original");
  act(() => {
    media.matches = true;
    media.dispatchEvent(new Event("change"));
  });
  await click("切换检查器");
  expect(screen.getByDisplayValue("first draft")).toBeTruthy();
  replies["workspace.submit_review_batch"] = new Error("Please retry");
  await click("发送批注打回");
  expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toContain("Please retry");
  expect(screen.queryByRole("button", { name: "展开审阅" })).toBeNull();
  act(() => {
    media.matches = false;
    media.dispatchEvent(new Event("change"));
  });
  replies["thread.subscribe"] = [{ ...event, thread_id: "other" }];
  await click("Codex · other");
  await openInspectorDiffTab();
  expect(screen.getByText("待发批注 · 0")).toBeTruthy();
  expect(screen.queryByDisplayValue("original")).toBeNull();
  fireEvent.click(screen.getByText("more"));
  typeIn("行批注", "other draft");
  replies["workspace.submit_review_batch"] = "turn-2";
  await click("发送批注打回");
  expect(screen.getByText("待发批注 · 0")).toBeTruthy();
  expect(screen.queryByLabelText("行批注")).toBeNull();
  replies["thread.subscribe"] = [];
  replies["workspace.diff"] = new Error("Read failed");
  await click("Codex · t");
  await openInspectorDiffTab();
  expect(screen.getByRole("alert").textContent).toContain("Read failed");
  replies["workspace.diff"] = changes;
  await click("刷新变更");
  expect(screen.getByDisplayValue("first draft")).toBeTruthy();
  expect(screen.getByDisplayValue("original")).toBeTruthy();
});

it("notifies the background host only once per new permission across both push channels", async () => {
  const notify = vi.fn();
  const { push } = await mount(false, notify);
  const next = { ...request, request_id: "second" };
  push("event.permission_requested", next);
  push("event.inbox_updated", { pending: [request, next] });
  expect(notify.mock.calls).toEqual([[next]]);
});

it("skips browser notifications and sends one native notification per new background approval", async () => {
  const invoke = vi.fn().mockResolvedValue(undefined);
  const errors = vi.spyOn(console, "error");
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  try {
    const { push } = await mount();
    await act(async () => push("event.permission_requested", { ...request, request_id: "browser" }));
    expect(screen.getByRole("button", { name: "审批" }).textContent).toBe("2");
    expect(errors).not.toHaveBeenCalled();

    vi.stubGlobal("__TAURI__", { core: { invoke } });
    focus.mockReturnValue(true);
    push("event.permission_requested", { ...request, request_id: "foreground" });
    expect(invoke).not.toHaveBeenCalled();
    focus.mockReturnValue(false);
    const next = { ...request, request_id: "next" };
    push("event.inbox_updated", { pending: [request, next] });
    push("event.permission_requested", next);
    expect(invoke.mock.calls).toEqual([
      ["notify_inbox", { title: "Hitch · 待审批", body: "Read 请求权限，请在 Inbox 中处理。" }],
    ]);
  } finally {
    focus.mockRestore();
    errors.mockRestore();
  }
});

it("exposes a small Tauri notification event only in the background", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const host = vi.fn();
  window.addEventListener("hitch:background-permission", host);
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  try {
    const { push } = await mount();
    push("event.permission_requested", { ...request, request_id: "foreground" });
    expect(host).not.toHaveBeenCalled();
    focus.mockReturnValue(false);
    push("event.inbox_updated", { pending: [request, { ...request, request_id: "next" }] });
    expect(host.mock.calls.map(([event]) => event.detail)).toEqual([
      { request_id: "next", thread_id: "t", tool_name: "Read" },
    ]);
  } finally {
    focus.mockRestore();
    window.removeEventListener("hitch:background-permission", host);
  }
});

it("sends null when clearing the program path, model and effort", async () => {
  const { calls, replies } = await mount(false, undefined, ["t"], { "agent.capabilities_refresh": modelCatalog });
  await click("设备设置");
  const populated = { ...codex, binary_path: "codex", default_model: "gpt-5", default_effort: "high" };
  replies["node.settings_patch"] = { ...settings, config_revision: 8, agent_configs: [populated] };
  fireEvent.click(screen.getAllByText("路径与默认模型")[0]!);
  const form = () => within(screen.getByText("保存 Codex").closest("form")!);
  const fields = [["高级 ACP 适配器路径（非普通 CLI）", "codex"], ["默认模型", "gpt-5"], ["默认档位", "high"]] as const;
  for (const [label, value] of fields) {
    fireEvent.change(form().getByLabelText(label), { target: { value } });
  }
  await click("保存 Codex");
  expect(calls).toContainEqual({ method: "node.settings_patch", params: {
    target_node_id: "local", expected_revision: 7,
    patch: { agent_configs: [{ adapter: codex.adapter, binary_path: "codex", default_model: "gpt-5", default_effort: "high" }] },
  } });
  replies["node.settings_patch"] = { ...settings, config_revision: 9 };
  for (const [label, value] of fields) {
    const input = form().getByLabelText<HTMLInputElement>(label);
    expect(input.value).toBe(value);
    fireEvent.change(input, { target: { value: input.tagName === "SELECT" ? "" : "  " } });
  }
  await click("保存 Codex");
  expect(calls).toContainEqual({ method: "node.settings_patch", params: {
    target_node_id: "local", expected_revision: 8,
    patch: { agent_configs: [{ adapter: codex.adapter, binary_path: null, default_model: null, default_effort: null }] },
  } });
  expect(screen.getByText(/修订 9/)).toBeTruthy();
  for (const [label] of fields) expect(form().getByLabelText<HTMLInputElement>(label).value).toBe("");
});

it("uses only enabled engines and immediately reselects after a revisioned patch", async () => {
  const { calls, replies } = await mount();
  openNewChatDraft();
  fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
  const picker1 = screen.getByRole("dialog", { name: "选择模型与智能体" });
  expect(within(picker1).queryByRole("tab", { name: "Claude" })).toBeNull();
  expect(within(picker1).getByRole("tab", { name: "Codex" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(window, { key: "Escape" });

  await click("设备设置");
  replies["node.settings_patch"] = {
    ...settings, config_revision: 8, agent_configs: [{ ...codex, enabled: false }, ...settings.agent_configs.slice(1)],
  };
  await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "Codex" })); });
  expect(calls).toContainEqual({ method: "node.settings_patch", params: {
    target_node_id: "local", expected_revision: 7, patch: { agent_configs: [{ adapter: codex.adapter, enabled: false }] },
  } });
  await click("工作区");
  fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
  const picker2 = screen.getByRole("dialog", { name: "选择模型与智能体" });
  expect(within(picker2).queryByRole("tab", { name: "Codex" })).toBeNull();
  expect(within(picker2).getByRole("tab", { name: "Pi" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(window, { key: "Escape" });

  await click("设备设置");
  replies["node.settings_patch"] = new Error("Revision conflict");
  await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "Pi" })); });
  expect(screen.getByRole("alert").textContent).toContain("请刷新设备设置");
  expect(screen.getByRole("switch", { name: "Pi" }).getAttribute("aria-checked")).toBe("true");
  replies["node.settings_patch"] = {
    ...settings, config_revision: 9, agent_configs: settings.agent_configs.map(slot => ({ ...slot, enabled: false })),
  };
  await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "Pi" })); });
  await click("工作区");
  expect(screen.getByRole("button", { name: /前往启用引擎/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /选择模型与智能体/ })).toBeNull();
});

it("renders the SystemPi probe and writes masked provider credentials with the provider revision", async () => {
  const { calls, replies } = await mount();
  await click("设备设置");
  expect(screen.getByText("本地 Skills 12 项")).toBeTruthy();
  await click("添加供应商");
  const secret = screen.getByLabelText("API Key") as HTMLInputElement;
  expect(secret.type).toBe("password");
  fireEvent.change(secret, { target: { value: "test-only" } });
  fireEvent.change(screen.getByLabelText("模型列表"), { target: { value: "one, two" } });
  const provider = {
    name: "anthropic", api: "anthropic-messages", base_url: "https://api.anthropic.com",
    models: ["one", "two"], has_api_key: false,
  };
  replies["node.builtin_pi_providers_put"] = {
    node_id: "local", config_revision: 6, providers: [{ ...provider, has_api_key: true }],
  };
  await click("保存供应商");
  expect(calls).toContainEqual({ method: "node.builtin_pi_providers_put", params: {
    target_node_id: "local", expected_revision: 5, providers: [provider], api_keys: { anthropic: "test-only" },
  } });
  expect(screen.getByText("已配置")).toBeTruthy();
  expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
  await click("工作区");
  openNewChatDraft();
  fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
  const picker = screen.getByRole("dialog", { name: "选择模型与智能体" });
  fireEvent.click(within(picker).getByRole("tab", { name: "Hitch Agent" }));
  expect(within(picker).getByRole("option", { name: /anthropic\/one/ })).toBeTruthy();
});

it("keeps drafts by request id through push reorder and navigation, then sends only the intended decision", async () => {
  const { calls, push, replies } = await mount();
  await click("审批");
  expect(screen.getByText(/Codex.*\/example/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("拒绝理由 r1"), { target: { value: "保留文件" } });
  const second = { ...request, request_id: "r2" };
  vi.useFakeTimers();
  push("event.inbox_updated", { pending: [second, request] });
  await click("工作区");
  await click("审批");
  expect((screen.getByLabelText("拒绝理由 r1") as HTMLTextAreaElement).value).toBe("保留文件");
  expect((screen.getByLabelText("拒绝理由 r2") as HTMLTextAreaElement).value).toBe("");
  const allow = screen.getAllByRole("button", { name: "允许一次" })[0] as HTMLButtonElement;
  expect(allow.disabled).toBe(true);
  act(() => vi.advanceTimersByTime(400));
  await act(async () => { fireEvent.click(allow); });
  expect((screen.getByRole("button", { name: "拒绝并继续" }) as HTMLButtonElement).disabled).toBe(true);
  act(() => vi.advanceTimersByTime(400));
  replies["inbox.list"] = [];
  await click("拒绝并继续");
  expect(calls.filter(c => c.method === "inbox.resolve_permission").map(c => c.params)).toEqual([
    { target_node_id: "local", request_id: "r2", decision: "allow_once" },
    { target_node_id: "local", request_id: "r1", decision: "reject_once", reason: "保留文件" },
  ]);
  push("event.inbox_updated", { pending: [second] });
  expect((screen.getByRole("button", { name: "中止本轮" }) as HTMLButtonElement).disabled).toBe(true);
  act(() => vi.advanceTimersByTime(400));
  vi.useRealTimers();
  await click("中止本轮");
  expect(calls).toContainEqual({ method: "thread.cancel", params: { target_node_id: "local", thread_id: "t", turn_id: "turn" } });
});

it("synchronizes both themes, favicon and browser chrome and opens mobile Inspector Diff", async () => {
  document.head.innerHTML = '<meta name="theme-color"><link rel="icon" href="/icons/favicon_dark.ico"><link rel="apple-touch-icon">';
  await mount(true);
  await click("切换深色");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(localStorage.getItem("hitch.theme")).toBe("dark");
  expect(document.querySelector("meta")!.content).toBe("#1B1C1F");
  expect(document.querySelector("link")!.media).toBe("all");
  await click("切换浅色");
  expect(document.querySelector("meta")!.content).toBe("#F5F5F5");
  expect(document.querySelector("link")!.media).toBe("not all");
  await click("切换侧栏");
  await act(async () => {
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /Home/ }));
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: "变更" })).toBeNull();
  await click("切换检查器");
  expect(screen.getByRole("dialog", { name: "检查器" })).toBeTruthy();
  await act(async () => {
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Git 更改" }), { button: 0 });
  });
  expect(screen.getByText(/当前对话未绑定 Git 仓库，暂无代码变更/)).toBeTruthy();
});

it("keeps unsent text on a new thread when the gateway refuses a prompt", async () => {
  const { replies } = await mount();
  replies["thread.create"] = { thread_id: "new", origin_node_id: "local", adapter: { slot: "codex" } };
  replies["thread.subscribe"] = [];
  replies["thread.prompt"] = new Error("Thread busy");
  typeIn("消息", "Retry this");
  await click("发送");
  expect(screen.getByRole("alert").textContent).toContain("Thread busy");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Retry this");
});

it("creates and subscribes before prompting, streams responses and removes rolled-back events", async () => {
  const { calls, replies, push } = await mount();
  replies["thread.create"] = { thread_id: "new", origin_node_id: "local", adapter: { slot: "codex" } };
  replies["thread.subscribe"] = [];
  replies["thread.prompt"] = "turn";
  replies["thread.set_model"] = replies["thread.create"];
  replies["thread.rollback"] = { seq_before_turn: 0, turn_id: "turn", thread_id: "new" };
  typeIn("消息", "Hello");
  fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
  const dlg = screen.getByRole("dialog", { name: "选择模型与智能体" });
  fireEvent.click(within(dlg).getByRole("button", { name: "推理强度：高" }));
  fireEvent.click(within(dlg).getByRole("button", { name: "手动输入模型 ID…" }));
  fireEvent.change(within(dlg).getByLabelText("自定义模型 ID"), { target: { value: "chosen" } });
  fireEvent.click(within(dlg).getByRole("button", { name: "应用" }));
  await click("发送");
  expect(calls.slice(-4)).toEqual([
    { method: "thread.create", params: expect.objectContaining({ target_node_id: "local", adapter: { slot: "codex" }, permission_mode: "ask" }) },
    { method: "thread.subscribe", params: { thread_id: "new", after_seq: 0 } },
    { method: "thread.set_model", params: { thread_id: "new", adapter: { slot: "codex" }, model: "chosen", effort: "high" } },
    { method: "thread.prompt", params: { thread_id: "new", text: "Hello" } },
  ]);
  const event = { thread_id: "new", turn_id: "turn", created_at_ms: 123, item_id: null };
  push("event.thread_event", { event: { ...event, seq: 1, event_kind: "turn_started", payload: { has_checkpoint: true } } });
  push("event.thread_event", { event: { ...event, seq: 2, event_kind: "assistant_delta", payload: { text: "answer" } } });
  push("event.thread_event", { event: { ...event, seq: 3, event_kind: "turn_completed", payload: {} } });
  expect(screen.getByText("answer")).toBeTruthy();
  await click("回滚到此轮前");
  await click("确认回滚");
  expect(calls).toContainEqual({ method: "thread.rollback", params: { thread_id: "new", turn_id: "turn" } });
  expect(screen.getByText("answer")).toBeTruthy();
  push("event.thread_event", { event: { ...event, seq: 4, event_kind: "rolled_back",
    payload: { kind: "rolled_back", rolled_back_to_turn_id: "turn", seq_before_turn: 0, git_tree_oid: "abc" } } });
  await waitFor(() => expect(screen.queryByText("answer")).toBeNull());
});

it("projects a remote rollback identically on replay and keeps the next turn", async () => {
  const original = { thread_id: "t", turn_id: "old", created_at_ms: 1, item_id: null,
    seq: 1, event_kind: "user_message", payload: "old prompt" };
  const rollback = { ...original, seq: 2, turn_id: "marker", event_kind: "rolled_back",
    payload: { kind: "rolled_back", rolled_back_to_turn_id: "old", seq_before_turn: 0, git_tree_oid: "abc" } };
  const next = { ...original, seq: 3, turn_id: "new", event_kind: "assistant_delta", payload: "new response" };
  const live = await mount();
  live.replies["thread.subscribe"] = [original];
  await click("Codex · t");
  expect(screen.getByRole("button", { name: "old prompt" })).toBeTruthy();
  live.push("event.thread_event", { event: rollback });
  expect(screen.queryAllByText("old prompt")).toHaveLength(0);
  await openInspectorDiffTab();
  expect(screen.getByText("此对话暂无可审阅的轮次")).toBeTruthy();
  live.push("event.thread_event", { event: next });
  expect(screen.getByText("new response")).toBeTruthy();
  cleanup();
  const replay = await mount();
  replay.replies["thread.subscribe"] = [original, rollback, next];
  await click("Codex · t");
  expect(replay.calls).toContainEqual({ method: "thread.subscribe", params: { thread_id: "t", after_seq: 0 } });
  expect(screen.queryAllByText("old prompt")).toHaveLength(0);
  expect(screen.getByText("new response")).toBeTruthy();
});

it("releases threads when switching or starting a new conversation and resumes at the last event", async () => {
  const { calls, replies } = await mount(false, undefined, ["t", "other"]);
  replies["thread.subscribe"] = [{ thread_id: "t", turn_id: "old", seq: 5,
    created_at_ms: 1, item_id: null, event_kind: "turn_completed", payload: { final_text: "saved" } }];
  await click("Codex · t");
  replies["thread.subscribe"] = [];
  await click("Codex · other");
  expect(calls).toContainEqual({ method: "thread.unsubscribe", params: { thread_id: "t" } });
  await click("新建对话");
  expect(calls).toContainEqual({ method: "thread.unsubscribe", params: { thread_id: "other" } });
  await click("Codex · t");
  expect(calls.at(-1)).toEqual({ method: "thread.subscribe", params: { thread_id: "t", after_seq: 5 } });
  expect(screen.getByText("saved")).toBeTruthy();
});

it("saves terminal preferences and follows the global, per-device and per-launch modes", async () => {
  const { calls, replies } = await mount();
  await click("设备设置");
  typeIn("默认 Worker 打开方式", "terminal");
  typeIn("终端字体", "Test Mono");
  typeIn("字号", "16");
  typeIn("行高", "1.5");
  fireEvent.click(screen.getByRole("switch", { name: "选中即复制" }));
  fireEvent.click(screen.getByRole("switch", { name: "记住每个工作区的手选偏好" }));
  const prefs = { default_worker_surface: "terminal", auto_open_project_shell: false,
    remember_last_launch_choice_per_project: false, terminal_font_family: "Test Mono",
    terminal_font_size: 16, terminal_line_height: 1.5, terminal_copy_on_select: true };
  replies["prefs.ui_surface_put"] = prefs;
  await click("保存工作台偏好");
  expect(calls.at(-1)).toEqual({ method: "prefs.ui_surface_put", params: { prefs } });
  await click("新建 Worker");
  expect(screen.getByRole("button", { name: "终端" }).getAttribute("aria-pressed")).toBe("true");
  await click("关闭");
  const pi = { ...settings.agent_configs[1]!, opens_as: "terminal", tui_command: "pi", tui_extra_args: ["--flag"] };
  const updated = { ...settings, config_revision: 8, agent_configs: [codex, pi] };
  replies["node.settings_patch"] = updated;
  await act(async () => typeIn("Pi 默认打开方式", "terminal"));
  expect(calls).toContainEqual({ method: "node.settings_patch", params: { target_node_id: "local", expected_revision: 7,
    patch: { agent_configs: [{ adapter: { slot: "system_pi" }, opens_as: "terminal" }] } } });
  replies["node.settings_patch"] = { ...updated, config_revision: 9, agent_configs: [{ ...codex, opens_as: "chat" }, pi] };
  await act(async () => typeIn("Codex 默认打开方式", "chat"));
  await click("新建 Worker");
  expect(screen.getByRole("button", { name: "聊天" }).getAttribute("aria-pressed")).toBe("true");
  typeIn("Agent", "system_pi");
  expect(screen.getByRole("button", { name: "终端" }).getAttribute("aria-pressed")).toBe("true");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "聊天" })); });
  expect(screen.getByRole("button", { name: "聊天" }).getAttribute("aria-pressed")).toBe("true");
  await click("关闭");
  fireEvent.click(screen.getAllByText("路径与默认模型")[1]!);
  const form = within(screen.getByText("保存 Pi").closest("form")!);
  fireEvent.change(form.getByLabelText("启动命令"), { target: { value: "  " } });
  fireEvent.change(form.getByLabelText("附加参数（每行一个）"), { target: { value: "" } });
  await click("保存 Pi");
  expect(calls).toContainEqual({ method: "node.settings_patch", params: { target_node_id: "local", expected_revision: 9,
    patch: { agent_configs: [expect.objectContaining({ adapter: { slot: "system_pi" }, tui_command: null, tui_extra_args: [] })] } } });
});

const tui = { pty_id: "p", title: "Pi", origin_node_id: "local", cwd: "/example", project_id: null,
  mount_id: null, running: true, exit_code: null, cols: 80, rows: 24, current_byte_offset: 0,
  session_kind: { kind: "agent_tui_worker", adapter: { slot: "system_pi" }, model: null, effort: null, extra_args: [] } };

// Limit repeated lookups to the named control while the terminal DOM is mounted.
async function clickReviewButton(label: string) {
  await act(async () => { fireEvent.click(screen.getByText(label, { selector: "button" })); });
}

async function draftTerminalReview() {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const [gateway] = await Promise.all([mount(), import("../src/TerminalSession")]);
  gateway.replies["workspace.diff"] = changes;
  gateway.replies["pty.spawn"] = tui;
  const attached = new Promise<void>(resolve => {
    gateway.replies["pty.attach"] = () => {
      resolve();
      return { ...tui, snapshot_base64: "" };
    };
  });
  fireEvent.click(screen.getByLabelText("新建 Worker"));
  await clickReviewButton("终端");
  await clickReviewButton("启动 Worker");
  await attached;
  expect(gateway.calls).toContainEqual({ method: "pty.attach",
    params: { pty_id: "p", target_node_id: "local", last_byte_offset: 0 } });
  await click("查看 Diff");
  const review = within(screen.getByLabelText("工作区变更"));
  fireEvent.click(review.getByText("removed"));
  fireEvent.change(review.getByLabelText("行批注"), { target: { value: "first" } });
  fireEvent.click(review.getByLabelText("b.ts", { selector: "button" }));
  fireEvent.click(review.getByText("more"));
  fireEvent.change(review.getByLabelText("行批注"), { target: { value: "second" } });
  fireEvent.change(review.getByLabelText("总评"), { target: { value: "both files" } });
  return { ...gateway, review };
}

function expectTerminalDraft(review: ReturnType<typeof within>) {
  expect(review.getByText("待发批注 · 2")).toBeTruthy();
  expect(review.getByText("a.ts · 旧 1")).toBeTruthy();
  expect(review.getByText("first")).toBeTruthy();
  expect(review.getAllByText("b.ts · 新 2")).toHaveLength(2);
  expect((review.getByLabelText("行批注") as HTMLTextAreaElement).value).toBe("second");
  expect((review.getByLabelText("总评") as HTMLTextAreaElement).value).toBe("both files");
  expect(screen.queryByText("已粘贴到终端输入框")).toBeNull();
}

it.each([
  ["disconnect", "连接已断开"], ["exit", "终端已退出"], ["send error", "write failed"],
])("keeps the full TUI review and explains %s", async (failure, reason) => {
  const { socket, push, input, review } = await draftTerminalReview();
  if (failure === "disconnect") act(() => socket.onclose!());
  if (failure === "exit") {
    await act(async () => push("event.pty_exited", { pty_id: "p", origin_node_id: "local", exit_code: 3 }));
  }
  if (failure === "send error") vi.spyOn(socket, "send").mockImplementationOnce(() => { throw new Error("write failed"); });
  await clickReviewButton("粘贴批注到 TUI");
  expect(input).toHaveLength(0);
  expectTerminalDraft(review);
  expect(screen.getByRole("alert").textContent).toContain(reason);
  expect(screen.getByRole("alert").textContent).toContain("批注");
});

it("never restores a confirmed TUI review on a later null-id keyboard failure", async () => {
  const { failInput, replies, input } = await draftTerminalReview();
  replies["pty.write_input"] = { written_bytes: 94 };
  await clickReviewButton("粘贴批注到 TUI");
  expect(screen.getByText("已粘贴到终端输入框")).toBeTruthy();
  expect(screen.getByText("待发批注 · 0")).toBeTruthy();
  failInput("other");
  expect(screen.getByText("待发批注 · 0")).toBeTruthy();
  failInput("p");
  expect(screen.getByText("待发批注 · 0")).toBeTruthy();
  expect((screen.getByLabelText("总评") as HTMLTextAreaElement).value).toBe("");
  expect(screen.getByRole("alert").textContent).toContain("终端输入失败 · broken pipe");
  expect(input).toHaveLength(0);
});

it("retains both files, the summary and newer notes across two failed TUI submissions", async () => {
  const { replies, calls, review } = await draftTerminalReview();
  replies["pty.write_input"] = new Error("queue full");
  await clickReviewButton("粘贴批注到 TUI");
  expectTerminalDraft(review);
  expect(screen.getByRole("alert").textContent).toContain("粘贴批注失败，草稿已保留 · queue full");
  fireEvent.click(review.getByText("added"));
  fireEvent.change(review.getByLabelText("行批注"), { target: { value: "newer" } });
  fireEvent.change(review.getByLabelText("总评"), { target: { value: "both files\nmore feedback" } });
  replies["pty.write_input"] = new Error("timed out");
  await clickReviewButton("粘贴批注到 TUI");
  expect(screen.getByRole("alert").textContent).toContain("粘贴批注失败，草稿已保留 · timed out");
  expect(review.getByText("待发批注 · 3")).toBeTruthy();
  expect(review.getByText("first")).toBeTruthy();
  expect(review.getByText("second")).toBeTruthy();
  expect((review.getByLabelText("行批注") as HTMLTextAreaElement).value).toBe("newer");
  expect((review.getByLabelText("总评") as HTMLTextAreaElement).value).toBe("both files\nmore feedback");
  expect(calls.filter(c => c.method === "pty.write_input").map(c => c.params)).toEqual([
    { pty_id: "p", target_node_id: "local", data: "请处理以下审阅意见 a.ts (old 1-1) first  总评：both files · b.ts (new 2-2) second" },
    { pty_id: "p", target_node_id: "local", data: "请处理以下审阅意见 a.ts (old 1-1) first  总评：both files more feedback · b.ts (new 2-2) second · b.ts (new 1-1) newer" },
  ]);
});

it("clears only unchanged TUI notes when the write is acknowledged", { timeout: 15_000 }, async () => {
  const { socket, replies, review } = await draftTerminalReview();
  let id: number;
  vi.spyOn(socket, "send").mockImplementationOnce(data => { id = JSON.parse(String(data)).id; });
  await clickReviewButton("粘贴批注到 TUI");
  expectTerminalDraft(review);
  expect((screen.getByRole("button", { name: "粘贴批注到 TUI" }) as HTMLButtonElement).disabled).toBe(true);
  typeIn("行批注", "edited");
  fireEvent.click(screen.getByText("added"));
  typeIn("行批注", "newer");
  typeIn("总评", "more feedback");
  await act(async () => socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result: { written_bytes: 94 } }) }));
  expect(screen.getByText("待发批注 · 2")).toBeTruthy();
  expect(screen.queryByText("first")).toBeNull();
  expect(screen.getByText("edited")).toBeTruthy();
  expect((screen.getByLabelText("行批注") as HTMLTextAreaElement).value).toBe("newer");
  expect((screen.getByLabelText("总评") as HTMLTextAreaElement).value).toBe("more feedback");
  replies["pty.write_input"] = new Error("queue full");
  await clickReviewButton("粘贴批注到 TUI");
  expect(screen.getByRole("alert").textContent).toContain("queue full");
  expect(screen.queryByText("已粘贴到终端输入框")).toBeNull();
  expect(screen.getByText("待发批注 · 2")).toBeTruthy();
});

it("splits Chat, TUI and Shell, sends a review only to the active TUI and detaches on close", { timeout: 15_000 }, async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const { calls, replies, input, push } = await mount();
  replies["thread.subscribe"] = [{ thread_id: "t", turn_id: "turn", seq: 1, created_at_ms: 1,
    event_kind: "turn_completed", payload: { final_text: "chat text" } }];
  replies["workspace.diff"] = changes;
  replies["pty.spawn"] = tui;
  replies["pty.attach"] = { ...tui, snapshot_base64: "" };
  await click("Codex · t");
  await click("查看 Diff");
  await click("新建 Worker");
  typeIn("Agent", "system_pi");
  await click("终端");
  await click("启动 Worker");
  expect(calls).toContainEqual({ method: "pty.spawn", params: expect.objectContaining({
    target_node_id: "local", cwd: "/example", create_new_worktree: false, session_kind: tui.session_kind,
  }) });
  await waitFor(() => expect(calls).toContainEqual({ method: "pty.attach",
    params: { pty_id: "p", target_node_id: "local", last_byte_offset: 0 } }));
  const tabs = screen.getByRole("navigation", { name: "会话标签" }).parentElement!;
  fireEvent.click(within(tabs).getByRole("button", { name: "向右拆分" }));
  expect(screen.getByText("chat text")).toBeTruthy();
  const shell = { ...tui, pty_id: "s", title: "bash", session_kind: { kind: "plain_shell", shell_override: null } };
  replies["pty.spawn"] = shell;
  replies["pty.attach"] = { ...shell, snapshot_base64: "" };
  await act(async () => { fireEvent.keyDown(window, { ctrlKey: true, code: "Backquote" }); });
  expect(screen.queryByLabelText("终端抽屉")).toBeNull();
  expect(calls).toContainEqual({ method: "pty.spawn", params: expect.objectContaining({ cwd: "/example", session_kind: shell.session_kind }) });
  expect(document.querySelectorAll(".xterm")).toHaveLength(2);
  fireEvent.contextMenu(tabs.querySelector(".ws-tab.is-active")!);
  fireEvent.click(screen.getByRole("menuitem", { name: "向下拆分" }));
  expect(document.querySelector(".session-grid.down")?.querySelectorAll(".session-pane")).toHaveLength(3);
  // Focus back to TUI tab Pi so review annotation targets p
  await act(async () => { fireEvent.click(within(tabs).getByRole("button", { name: "Pi" })); });
  expect(calls).toContainEqual({ method: "workspace.diff", params: { thread_id: "t", turn_id: "turn" } });
  const review = within(screen.getByLabelText("工作区变更"));
  fireEvent.click(review.getByText("added"));
  fireEvent.change(review.getByLabelText("行批注"), { target: { value: "检查\n输入" } });
  replies["pty.write_input"] = { written_bytes: 56 };
  await act(async () => { fireEvent.click(review.getByRole("button", { name: "粘贴批注到 TUI" })); });
  expect(input).toHaveLength(0);
  expect(calls).toContainEqual({ method: "pty.write_input", params: {
    pty_id: "p", target_node_id: "local", data: "请处理以下审阅意见 a.ts (new 1-1) 检查 输入",
  } });
  expect(review.getByText("待发批注 · 0")).toBeTruthy();
  expect(calls.some(c => c.method === "workspace.submit_review_batch")).toBe(false);
  push("event.pty_exited", { pty_id: "p", origin_node_id: "remote", exit_code: 9 });
  expect(screen.queryByText(/Exited \(9\)/)).toBeNull();
  push("event.pty_exited", { pty_id: "p", origin_node_id: "local", exit_code: 3 });
  expect(screen.getByText(/Exited \(3\)/)).toBeTruthy();
  await act(async () => { fireEvent.click(within(tabs).getByRole("button", { name: "关闭 Pi" })); });
  expect(calls).toContainEqual({ method: "pty.detach", params: { pty_id: "p", target_node_id: "local" } });
  expect(calls.some(c => c.method === "pty.kill")).toBe(false);
});

it("sends an isolated worktree request with an explicit working directory", async () => {
  const { calls, replies } = await mount();
  replies["pty.spawn"] = new Error("No repository");
  await click("新建 Worker");
  typeIn("工作目录", "/repo");
  await click("终端");
  typeIn("目录策略", "new");
  await click("启动 Worker");
  expect(calls.at(-1)).toMatchObject({ method: "pty.spawn", params: { cwd: "/repo", create_new_worktree: true } });
  expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toContain("No repository");
});

it("addresses the standalone PTY worktree and opens a single automatic shell there", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const { calls, replies } = await mount();
  await click("设备设置");
  fireEvent.click(screen.getByRole("switch", { name: "进入工作区自动打开 Shell 抽屉" }));
  replies["prefs.ui_surface_put"] = { ...replies["prefs.ui_surface_get"] as object, auto_open_project_shell: true };
  await click("保存工作台偏好");
  const tui = { pty_id: "worker", title: "Codex", origin_node_id: "local", cwd: "/repo-isolated", project_id: null,
    mount_id: null, running: true, exit_code: null, cols: 80, rows: 24, current_byte_offset: 0,
    session_kind: { kind: "agent_tui_worker", adapter: { slot: "codex" }, model: null, effort: null, extra_args: [] } };
  const shell = { ...tui, pty_id: "shell", title: "bash", session_kind: { kind: "plain_shell", shell_override: null } };
  replies["workspace.diff"] = changes;
  replies["pty.spawn"] = vi.fn().mockReturnValueOnce(tui).mockReturnValueOnce(shell);
  replies["pty.attach"] = ({ pty_id }: { pty_id: string }) => ({ ...tui, pty_id, snapshot_base64: "" });
  replies["pty.resize"] = { cols: 80, rows: 24, is_controller: true };
  await click("新建 Worker");
  typeIn("工作目录", "/repo");
  await click("终端");
  typeIn("目录策略", "new");
  await click("启动 Worker");
  const drawer = await screen.findByLabelText("终端抽屉");
  await click("查看 Diff");
  expect(calls).toContainEqual({ method: "workspace.diff", params: { thread_id: "worker", turn_id: "worker" } });
  expect(calls.filter(c => c.method === "pty.spawn").map(c => c.params)).toEqual([
    expect.objectContaining({ cwd: "/repo", create_new_worktree: true }),
    expect.objectContaining({ cwd: "/repo-isolated", create_new_worktree: false, session_kind: shell.session_kind }),
  ]);
  await act(async () => { fireEvent.click(await within(drawer).findByText("适配本机宽度")); });
  expect(calls).toContainEqual({ method: "pty.resize", params: {
    target_node_id: "local", pty_id: "shell", cols: 80, rows: 24, take_control: true,
  } });
  fireEvent.click(within(drawer).getByRole("button", { name: "bash · 收起终端" }));
  expect(within(drawer).getByRole("button", { name: "bash · 展开终端" }).getAttribute("aria-expanded")).toBe("false");
});

const server = { node_id: "remote", alias: "DevBox", endpoint_url: "ws://dev.test:9400/mesh",
  online: true, latency_ms: 14, daemon_version: "3", enabled_agents: [{ slot: "codex" }], reconnect_on_launch: true };
const hosts = { local_node_id: "local", local_display_name: "Local", servers: [server], ssh_targets: [] };
const remote = { ...settings, node_id: "remote", display_name: "DevBox", os_arch: "Linux arm64",
  config_revision: 42, agent_configs: [{ ...codex, label: "Remote Codex" }] };
const provider = { name: "example", api: "openai-completions", base_url: "https://example.test", models: ["one"], has_api_key: true };
const remoteReplies = {
  "hosts.list": hosts,
  "node.settings_get": ({ target_node_id }: { target_node_id: string }) => target_node_id === "local" ? settings : remote,
  "node.builtin_pi_providers_get": ({ target_node_id }: { target_node_id: string }) => target_node_id === "local"
    ? { node_id: "local", config_revision: 7, providers: [provider] }
    : { node_id: "remote", config_revision: 21, providers: [] },
};

function modelCatalog({ node_id }: { node_id: string }) {
  return { entries: [{ adapter_slot: "codex", capability_source_version: "1", modes: [], has_model_select: true,
    authority: "authoritative", stale_reason: null, probed_at_ms: 1,
    models: node_id === "local" ? ["gpt-5"] : ["fast"], reasoning_efforts: node_id === "local" ? ["high"] : ["low"] }],
    degraded_slots: [] };
}

it("loads the profile target independently, reuses its capabilities in settings and refreshes stale results", async () => {
  const { calls, replies } = await mount(false, undefined, [], {
    ...remoteReplies, "agent.capabilities_refresh": modelCatalog,
    "node.settings_get": ({ target_node_id }: { target_node_id: string }) => target_node_id === "local"
      ? settings : { ...remote, builtin_pi_providers: [provider] },
  });
  await click("设备设置");
  await click("Worker Profiles");
  await click("新建工种");
  const models = () => Array.from(screen.getByLabelText<HTMLSelectElement>("模型").options, option => option.value);
  expect(models()).toEqual(["", "gpt-5"]);
  await act(async () => typeIn("默认设备", "remote"));
  expect(models()).toEqual(["", "fast"]);
  expect(screen.getByLabelText("推理档位").textContent).toMatch(/低.*low/);
  typeIn("主引擎", "builtin_pi");
  expect(models()).toEqual(["", "example/one"]);
  await click("模型与供应商");
  await act(async () => fireEvent.click(within(screen.getByRole("navigation", { name: "设置设备" }))
    .getByRole("button", { name: /DevBox/ })));
  fireEvent.click(screen.getByText("路径与默认模型"));
  const model = screen.getByRole<HTMLSelectElement>("combobox", { name: "默认模型" });
  expect(model.options[1]?.value).toBe("fast");
  expect(calls.filter(c => c.method === "agent.capabilities_refresh").map(c => c.params)).toEqual([
    { node_id: "local", force: false }, { node_id: "remote", force: false },
  ]);
  replies["node.agents_probe"] = [];
  const entry = modelCatalog({ node_id: "remote" }).entries[0];
  replies["agent.capabilities_refresh"] = { entries: [{ ...entry, reasoning_efforts: [] }], degraded_slots: [] };
  await click("重新探测");
  replies["agent.capabilities_refresh"] = { entries: [{ ...entry, models: [], reasoning_efforts: undefined,
    stale_reason: "timeout" }], degraded_slots: ["codex"] };
  await click("重新探测");
  expect(model.options[1]?.value).toBe("fast");
  expect(screen.getByLabelText<HTMLSelectElement>("默认档位").disabled).toBe(true);
  replies["agent.capabilities_refresh"] = { entries: [{ ...entry, models: ["fresh"] }], degraded_slots: [] };
  await click("刷新模型");
  expect(model.options[1]?.value).toBe("fresh");
  expect(screen.getByLabelText<HTMLSelectElement>("默认档位").disabled).toBe(false);
  expect(calls.at(-1)).toEqual({ method: "agent.capabilities_refresh", params: { node_id: "remote", force: true } });
});

it("discards late device snapshots, handles remote revision conflicts and clones only public provider fields", async () => {
  const { calls, replies } = await mount(false, undefined, [], { ...remoteReplies, "agent.capabilities_refresh": modelCatalog });
  await click("设备设置");
  let finish!: (node: NodeSettingsSnapshot) => void;
  const delayed = new Promise<NodeSettingsSnapshot>(resolve => { finish = resolve; });
  replies["node.settings_get"] = vi.fn().mockReturnValueOnce(delayed).mockImplementation(remoteReplies["node.settings_get"]);
  async function choose(name: RegExp) {
    const bar = screen.getByRole("navigation", { name: "设置设备" });
    await act(async () => { fireEvent.click(within(bar).getByRole("button", { name })); });
  }
  await choose(/DevBox/);
  await choose(/Local/);
  expect(screen.queryByText("从本机克隆 Provider 配置到此设备")).toBeNull();
  await choose(/DevBox/);
  await act(async () => finish({ ...remote, display_name: "stale", config_revision: 3 }));
  expect(screen.getByText(/修订 42/)).toBeTruthy();
  expect(calls).toContainEqual({ method: "agent.capabilities_refresh", params: { node_id: "remote", force: false } });
  expect(screen.getByLabelText<HTMLSelectElement>("默认模型").options[1]?.value).toBe("fast");
  replies["node.settings_patch"] = new Error("Conflict");
  const toggle = () => fireEvent.click(screen.getByRole("switch", { name: "Remote Codex" }));
  await act(async () => { toggle(); });
  expect(calls.at(-1)).toEqual({ method: "node.settings_patch", params: { target_node_id: "remote",
    expected_revision: 42, patch: { agent_configs: [{ adapter: { slot: "codex" }, enabled: false }] } } });
  expect(screen.getByRole("alert").textContent).toContain("配置版本冲突");
  await click("刷新");
  expect(calls.slice(-2)).toEqual(["node.settings_get", "node.builtin_pi_providers_get"].map(method =>
    ({ method, params: { target_node_id: "remote" } })));
  replies["node.settings_patch"] = { ...remote, config_revision: 43 };
  typeIn("Worktree 根目录", "/dev/repo");
  typeIn("每日 API 上限（USD）", "12.5");
  await click("保存设备设置");
  expect(calls).toContainEqual({ method: "node.settings_patch", params: { target_node_id: "remote",
    expected_revision: 42, patch: { worktree_root: "/dev/repo", daily_api_cap_usd: 12.5 } } });
  replies["node.agents_probe"] = [];
  await click("重新探测");
  const refresh = { method: "agent.capabilities_refresh", params: { node_id: "remote", force: true } };
  expect(calls.slice(-2)).toEqual([{ method: "node.agents_probe", params: { target_node_id: "remote" } }, refresh]);
  await click("从本机克隆 Provider 配置到此设备");
  expect(calls.at(-1)).toEqual({ method: "node.builtin_pi_providers_get", params: { target_node_id: "local" } });
  expect(screen.getByText(/本机密钥不可读/)).toBeTruthy();
  expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
  typeIn("API Key", "new-test-key");
  replies["node.builtin_pi_providers_put"] = { node_id: "remote", config_revision: 22, providers: [provider] };
  await click("确认克隆并保存");
  expect(calls.slice(-2)).toEqual([{ method: "node.builtin_pi_providers_put", params: {
    target_node_id: "remote", expected_revision: 21, api_keys: { example: "new-test-key" },
    providers: [{ ...provider, has_api_key: false }],
  } }, refresh]);
  expect(screen.getByText(/DevBox 的 Provider 配置已保存/)).toBeTruthy();
});

it("never sends a provider update that would reuse a key at a new URL", async () => {
  const { calls, replies } = await mount(false, undefined, [], remoteReplies);
  await click("设备设置");
  const changed = { ...provider, base_url: "https://other.test" };
  const method = "node.builtin_pi_providers_put";
  replies[method] = { node_id: "local", config_revision: 8, providers: [changed] };
  typeIn("Base URL", changed.base_url);
  await click("保存供应商");
  expect(calls.filter(call => call.method === method)).toEqual([]);
  expect(screen.getByRole("alert").textContent).toContain("旧密钥");
  typeIn("API Key", "replacement");
  await click("保存供应商");
  expect(calls.slice(-2)).toEqual([{ method, params: { target_node_id: "local", expected_revision: 7,
    providers: [changed], api_keys: { example: "replacement" } } },
    { method: "agent.capabilities_refresh", params: { node_id: "local", force: true } }]);
});

it("keeps interleaved SSH bootstraps independent when host-a fails and host-b connects", async () => {
  const ssh_targets = ["host-a", "host-b"].map(target_id => ({
    target_id, label: target_id, hostname: target_id, port: 22, username: "user", source: { kind: "manual" },
    identity_file: null, proxy_jump: null, use_multiplexing: false, reconnect_on_launch: false,
    bound_node_id: null, connection_state: { status: "disconnected" },
  }));
  const finish = new Map<string, (value: unknown) => void>();
  const method = "hosts.ssh_connect_bootstrap";
  const { calls, replies, push } = await mount(false, undefined, [], {
    "hosts.list": { ...hosts, ssh_targets },
    [method]: ({ target_id }: { target_id: string }) => new Promise(resolve => finish.set(target_id, resolve)),
  });
  await click("网格主机");
  const a = within(screen.getByText("host-a").closest("section")!);
  const b = within(screen.getByText("host-b").closest("section")!);
  fireEvent.click(a.getByText("Connect"));
  fireEvent.click(b.getByText("Connect"));
  fireEvent.click(a.getByText("Connect"));
  expect(calls.filter(call => call.method === method)).toEqual([
    { method, params: { target_id: "host-a" } }, { method, params: { target_id: "host-b" } },
  ]);
  const progress = (target_id: string, stage: string, detail: string) =>
    push("event.ssh_bootstrap_progress", { target_id, stage, detail });
  progress("host-a", "verifying_ssh_and_host_key", "verify A");
  progress("host-b", "probing_remote_platform", "probe B");
  progress("host-a", "deploying_hitchd_binary", "deploy A");
  expect(a.getByRole("progressbar").getAttribute("value")).toBe("3");
  expect(a.getByText("deploy A")).toBeTruthy();
  expect(b.getByRole("progressbar").getAttribute("value")).toBe("2");
  expect(b.getByText("probe B")).toBeTruthy();
  await act(async () => finish.get("host-a")!(new Error("A failed")));
  progress("host-a", "promoting_with_self_test", "late A");
  progress("host-b", "starting_service_and_probing_agents", "start B");
  expect(a.getByRole("alert").textContent).toBe("A failed");
  expect(a.queryByRole("progressbar")).toBeNull();
  expect(b.getByRole("progressbar").getAttribute("value")).toBe("6");
  expect(b.getByText("Connect").hasAttribute("disabled")).toBe(true);
  replies["hosts.list"] = { ...hosts, ssh_targets: [ssh_targets[0], { ...ssh_targets[1], bound_node_id: "b",
    connection_state: { status: "connected", daemon_version: "3" } }] };
  await act(async () => finish.get("host-b")!({ node_id: "b", detected_agents: [] }));
  expect(b.getByText(/已连接 · hitchd 3/)).toBeTruthy();
  expect(b.queryByRole("progressbar")).toBeNull();
  expect(b.queryByRole("alert")).toBeNull();
  expect(a.getByRole("alert").textContent).toBe("A failed");
  fireEvent.click(a.getByText("重试"));
  expect(a.queryByRole("alert")).toBeNull();
  expect(calls.at(-1)).toEqual({ method, params: { target_id: "host-a" } });
  expect(b.getByText(/已连接 · hitchd 3/)).toBeTruthy();
  await act(async () => finish.get("host-a")!(new Error("retry failed")));
});

it("pairs, scans, dismisses, restores, adds and bootstraps an SSH host through all six events", async () => {
  const { calls, replies, push } = await mount();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await click("网格主机");
  const access_link = "hitch://pair?test";
  replies["hosts.advertise_link_create"] = { access_link, payload: { expires_at_ms: 12345, endpoint_url: "ws://local.test" } };
  await click("生成配对链接");
  await click("复制");
  expect(writeText).toHaveBeenCalledWith(access_link);
  expect(screen.getByText(/过期/)).toBeTruthy();
  replies["hosts.server_pair_add"] = server;
  replies["hosts.list"] = hosts;
  typeIn("服务器别名", "DevBox");
  typeIn("远端配对链接", access_link);
  await click("配对");
  expect(calls).toContainEqual({ method: "hosts.server_pair_add", params: { alias: "DevBox", access_link } });
  expect(screen.getByText(server.endpoint_url)).toBeTruthy();
  const scanned = { target_id: "ssh", label: "Lab", source: { kind: "ssh_config", alias: "lab" },
    hostname: "lab.test", port: 22, username: "user", identity_file: null, proxy_jump: null, use_multiplexing: false,
    reconnect_on_launch: false, bound_node_id: null, connection_state: { status: "disconnected" } };
  replies["hosts.ssh_scan_config"] = [scanned];
  replies["hosts.list"] = { ...hosts, ssh_targets: [scanned] };
  await click("扫描 ~/.ssh/config");
  expect(calls).toContainEqual({ method: "hosts.ssh_scan_config", params: {} });
  expect(screen.getByText("user@lab.test:22")).toBeTruthy();
  replies["hosts.ssh_target_dismiss"] = null;
  replies["hosts.list"] = hosts;
  await click("忽略");
  expect(screen.queryByText("user@lab.test:22")).toBeNull();
  fireEvent.click(screen.getByText("已忽略别名（可恢复）"));
  replies["hosts.ssh_target_restore"] = null;
  replies["hosts.list"] = { ...hosts, ssh_targets: [scanned] };
  await click("恢复");
  for (const action of ["dismiss", "restore"]) {
    expect(calls).toContainEqual({ method: "hosts.ssh_target_" + action, params: { ssh_alias: "lab" } });
  }
  const manual = { ...scanned, target_id: "", label: "Work", source: { kind: "manual" }, hostname: "work.test",
    port: 2222, username: "dev", identity_file: "/test/key", proxy_jump: "jump", use_multiplexing: true, reconnect_on_launch: true };
  await click("手动添加 SSH 主机");
  for (const [label, value] of [["别名", "Work"], ["Host", "work.test"], ["端口", "2222"], ["用户名", "dev"],
    ["私钥路径", "/test/key"], ["ProxyJump", "jump"]] as const) typeIn(label, value);
  for (const name of ["ControlMaster", "启动时重连"]) fireEvent.click(screen.getByRole("switch", { name }));
  const added = { ...manual, target_id: "work" };
  replies["hosts.ssh_target_upsert"] = added;
  replies["hosts.list"] = { ...hosts, ssh_targets: [scanned, added] };
  await click("添加主机");
  expect(calls).toContainEqual({ method: "hosts.ssh_target_upsert", params: { target: manual } });
  expect(screen.getByText(/dev@work.test:2222.*jump/)).toBeTruthy();
  const card = () => within(screen.getByText(/dev@work.test:2222/).closest("section")!);
  await click("隐藏");
  expect(screen.queryByText(/dev@work.test:2222/)).toBeNull();
  await click("恢复");
  expect(card().getByText("手动")).toBeTruthy();
  replies["hosts.ssh_connect_bootstrap"] = new Error("SSH unavailable");
  await act(async () => { fireEvent.click(card().getByText("Connect")); });
  expect(card().getByRole("alert").textContent).toContain("SSH unavailable");
  let connected!: (result: unknown) => void;
  replies["hosts.ssh_connect_bootstrap"] = new Promise(resolve => { connected = resolve; });
  await click("重试");
  expect(calls.at(-1)).toEqual({ method: "hosts.ssh_connect_bootstrap", params: { target_id: "work" } });
  const stages = ["verifying_ssh_and_host_key", "probing_remote_platform", "deploying_hitchd_binary",
    "promoting_with_self_test", "exchanging_mesh_trust_keys", "starting_service_and_probing_agents"];
  stages.forEach((stage, index) => {
    push("event.ssh_bootstrap_progress", { stage, detail: "working", target_id: "work" });
    push("event.ssh_bootstrap_progress", { stage, detail: "unrelated", target_id: "ssh" });
    expect(screen.queryByText(/unrelated/)).toBeNull();
    expect((card().getByRole("progressbar") as HTMLProgressElement).value).toBe(index + 1);
  });
  replies["hosts.list"] = { ...hosts, ssh_targets: [scanned, { ...added, bound_node_id: "work-node",
    connection_state: { status: "connected", daemon_version: "3" } }] };
  await act(async () => connected({ node_id: "work-node", detected_agents: [] }));
  expect(card().getByText(/已连接/)).toBeTruthy();
  expect(card().getByText("远程终端")).toBeTruthy();
  replies["node.settings_get"] = { ...remote, node_id: "work-node" };
  replies["node.builtin_pi_providers_get"] = { node_id: "work-node", providers: [], config_revision: 2 };
  await act(async () => { fireEvent.click(card().getByText("管理设置")); });
  expect(calls).toContainEqual({ method: "node.settings_get", params: { target_node_id: "work-node" } });
  expect(screen.getByRole("button", { name: /Work.*在线/ }).getAttribute("aria-pressed")).toBe("true");
});

it("routes remote Shell tabs, reload, detach, shell menu and enabled Worker choices to the selected node", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const shell = { ...tui, origin_node_id: "remote", title: "zsh", session_kind: { kind: "plain_shell", shell_override: null } };
  const initial = { ...remoteReplies, "pty.spawn": shell, "pty.attach": { ...shell, snapshot_base64: "" }, "workspace.diff": [] };
  const first = await mount(false, undefined, [], initial);
  await click("网格主机");
  await click("远程终端");
  expect(first.calls).toContainEqual({ method: "pty.spawn", params: expect.objectContaining({
    target_node_id: "remote", session_kind: shell.session_kind, cwd: null }) });
  const attach = { method: "pty.attach", params: { target_node_id: "remote", pty_id: "p", last_byte_offset: 0 } };
  await waitFor(() => expect(first.calls).toContainEqual(attach));
  expect(within(screen.getByLabelText("会话标签")).getByText("zsh")).toBeTruthy();
  cleanup();
  const { calls, replies } = await mount(false, undefined, [], { ...initial,
    "pty.kill": { pty_id: "p", exit_code: null },
    "pty.list": ({ target_node_id }: { target_node_id: string }) => target_node_id === "remote" ? [shell] : [] });
  await waitFor(() => expect(calls).toContainEqual(attach));
  await click("关闭 zsh");
  expect(calls).toContainEqual({ method: "pty.kill", params: { target_node_id: "remote", pty_id: "p" } });
  expect(calls).toContainEqual({ method: "pty.detach", params: { target_node_id: "remote", pty_id: "p" } });
  await click("打开终端");
  await click("DevBox");
  expect(calls).toContainEqual({ method: "pty.spawn", params: expect.objectContaining({ target_node_id: "remote", cwd: null }) });
  await click("新建 Worker");
  const dialog = within(screen.getByRole("dialog"));
  await act(async () => { fireEvent.change(dialog.getByLabelText("目标设备"), { target: { value: "remote" } }); });
  expect(dialog.getByRole("option", { name: "Remote Codex" })).toBeTruthy();
  expect(dialog.queryByRole("option", { name: "SystemPi" })).toBeNull();
  replies["pty.spawn"] = new Error("test stop");
  await click("终端");
  await click("启动 Worker");
  expect(calls.at(-1)).toMatchObject({ method: "pty.spawn", params: { target_node_id: "remote",
    session_kind: { kind: "agent_tui_worker", adapter: { slot: "codex" } } } });
});

const reviewer = {
  profile_id: "review", name: "Reviewer", description: "", primary_adapter: { slot: "codex" },
  default_node_id: null, default_model: null, default_effort: null, system_prompt_prefix: null,
  fallback_chain: [], max_turn_budget_usd: null, updated_at_ms: 1,
};

it("creates, edits and confirms deletion of global profiles, keeping failed input", async () => {
  const { calls, replies } = await mount(false, undefined, [], { "profile.list": [reviewer] });
  await click("设备设置");
  expect(screen.getByText("Reviewer")).toBeTruthy();
  await click("新建工种");
  typeIn("工种名称", "Builder");
  typeIn("单轮预算上限（USD）", "3.5");
  replies["profile.upsert"] = new Error("save refused");
  await click("保存工种");
  expect(screen.getByRole("alert").textContent).toContain("save refused");
  expect(screen.getByDisplayValue("Builder")).toBeTruthy();
  replies["profile.upsert"] = (params: unknown) => params;
  await click("保存工种");
  const created = calls.at(-1)!.params;
  expect(created).toMatchObject({ name: "Builder", max_turn_budget_usd: 3.5, profile_id: expect.any(String) });
  const card = () => within(screen.getByText("Builder").closest("section")!);
  fireEvent.click(card().getByText("编辑"));
  typeIn("描述", "build it");
  await click("保存工种");
  expect(calls.at(-1)!.params).toMatchObject({ ...(created as object), description: "build it", updated_at_ms: expect.any(Number) });
  fireEvent.click(card().getByText("删除"));
  expect(calls.at(-1)!.method).toBe("profile.upsert");
  replies["profile.delete"] = { deleted: false };
  await click("确认删除");
  expect(screen.getByText(/工种删除失败/)).toBeTruthy();
  replies["profile.delete"] = { deleted: true };
  await click("确认删除");
  expect(calls.at(-1)).toEqual({ method: "profile.delete", params: { profile_id: (created as typeof reviewer).profile_id } });
  expect(screen.queryByText("Builder")).toBeNull();
});

it("isolates quota pushes by device and ignores late reads after a cooldown is cleared", async () => {
  const { calls, replies, push } = await mount(false, undefined, [], remoteReplies);
  await click("设备设置");
  let finish!: (value: unknown) => void;
  replies["quota.status_get"] = new Promise(resolve => { finish = resolve; });
  const bar = within(screen.getByRole("navigation", { name: "设置设备" }));
  await act(async () => { fireEvent.click(bar.getByRole("button", { name: /DevBox/ })); });
  expect(calls).toContainEqual({ method: "quota.status_get", params: { target_node_id: "remote" } });
  push("event.quota_updated", { ...quota("remote", 12), cooldowns: [
    { node_id: "remote", adapter: codex.adapter, reset_at_ms: 1234, reason: "remote limit" },
  ] });
  push("event.quota_updated", quota("local", 4));
  expect(screen.getByText("$12 / $10")).toBeTruthy();
  expect(screen.queryByText("$4 / $10")).toBeNull();
  replies["quota.cooldown_clear"] = quota("remote", 13);
  await click("解除冷却");
  expect(calls.at(-1)).toEqual({ method: "quota.cooldown_clear", params: { target_node_id: "remote", adapter: codex.adapter } });
  await act(async () => finish(quota("remote", 1)));
  expect(screen.getByText("$13 / $10")).toBeTruthy();
  expect(screen.queryByText("解除冷却")).toBeNull();
});

const handoff = {
  from_thread_id: "t", to_thread_id: "new", to_node_id: "remote", to_adapter: codex.adapter,
  handoff_context: { from_thread_id: "t", from_node_id: "local", from_adapter: codex.adapter, goal_summary: "Ship feature",
    completed_steps: ["Audit"], touched_files: ["src/feature.ts"], diff_excerpt: null, next_instruction: "Test" },
};

it("retains a rejected handoff and subscribes to the new device thread with structured context", async () => {
  const { calls, replies, push } = await mount(false, undefined, ["t"], {
    ...remoteReplies, "thread.subscribe": [], "agent.capabilities_refresh": modelCatalog,
  });
  await click("Codex · t");
  await openTabHandoff();
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.queryByRole("option", { name: "Claude" })).toBeNull();
  await act(async () => { fireEvent.change(dialog.getByLabelText("目标设备"), { target: { value: "remote" } }); });
  expect(dialog.getByRole("option", { name: "Remote Codex" })).toBeTruthy();
  expect(dialog.getByRole<HTMLSelectElement>("combobox", { name: "模型" }).options[1]?.value).toBe("fast");
  expect(dialog.getByLabelText("推理档位").textContent).toMatch(/低.*low/);
  fireEvent.change(dialog.getByLabelText("模型"), { target: { value: "fast" } });
  typeIn("交接补充指令", "keep tests");
  replies["thread.handoff"] = new Error("engine busy");
  await click("开始接力");
  expect(dialog.getByRole("alert").textContent).toBe("engine busy");
  expect(dialog.getByDisplayValue("keep tests")).toBeTruthy();
  expect(calls.at(-1)).toEqual({ method: "thread.handoff", params: { thread_id: "t", target_node_id: "remote",
    target_adapter: codex.adapter, model: "fast", extra_instruction: "keep tests" } });
  replies["thread.handoff"] = handoff;
  await click("开始接力");
  expect(dialog.getByText(/正在等待目标线程/)).toBeTruthy();
  replies["thread.list"] = [{ thread_id: "new", origin_node_id: "remote", adapter: codex.adapter }];
  replies["thread.subscribe"] = new Error("cannot subscribe");
  await click("打开已创建的接力会话");
  expect(dialog.getByRole("alert").textContent).toBe("cannot subscribe");
  expect(dialog.getByDisplayValue("keep tests")).toBeTruthy();
  replies["thread.subscribe"] = [];
  await click("打开已创建的接力会话");
  expect(calls.filter(c => c.method === "thread.handoff")).toHaveLength(2);
  expect(calls).toContainEqual({ method: "thread.subscribe", params: { thread_id: "new", after_seq: 0 } });
  expect(calls).toContainEqual({ method: "thread.unsubscribe", params: { thread_id: "t" } });
  expect(screen.getByText(/Local.*→.*DevBox/)).toBeTruthy();
  expect(screen.getByText(/Ship feature/)).toBeTruthy();
  expect(screen.getByText(/Audit/)).toBeTruthy();
  expect(screen.getByText(/src\/feature.ts/)).toBeTruthy();
  push("event.thread_event", { event: { thread_id: "new", turn_id: "turn", seq: 1, item_id: null,
    event_kind: "assistant_delta", payload: { text: "resuming" }, created_at_ms: 1 } });
  expect(screen.getByText("resuming")).toBeTruthy();
  const target = { thread_id: "new", origin_node_id: "local", adapter: { slot: "system_pi" } };
  replies["thread.list"] = [target];
  await act(async () => push("event.thread_event", { event: { thread_id: "new", turn_id: "turn", seq: 2,
    event_kind: "model_changed", payload: { ...target, model: "alternate", effort: "high" }, created_at_ms: 2 } }));
  expect(screen.getByText(/Local.*→.*Local.*Pi/)).toBeTruthy();
  expect(screen.getByRole("button", { name: /^目标设备/ }).getAttribute("data-node-id")).toBe("local");
  const trigger = screen.getByRole("button", { name: /选择模型与智能体/ });
  expect(trigger.textContent).toContain("alternate");
  expect(trigger.textContent).toContain("高");
  expect(screen.getByLabelText("中止本轮")).toBeTruthy();
});

it("refreshes profiles and quota on reconnect", async () => {
  const { socket, replies } = await mount(false, undefined, []);
  replies["quota.status_get"] = quota("local", 7);
  replies["profile.list"] = [reviewer];
  vi.useFakeTimers();
  try {
    act(() => socket.onclose!());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  } finally { vi.useRealTimers(); }
  await click("设备设置");
  expect(screen.getByText("Reviewer")).toBeTruthy();
  expect(screen.getByText("$7 / $10")).toBeTruthy();
});

it("triggers remote Daemon self-upgrade in Settings and surfaces promoted, rolled_back and RPC errors without swallowing", async () => {
  const remoteSettings: NodeSettingsSnapshot = {
    ...settings,
    node_id: "remote-linux",
    display_name: "Remote-Linux",
    os_arch: "linux-x86_64",
    daemon_version: "0.5.0",
  };
  let remoteVersion = "0.5.0";
  const { calls, replies } = await mount(false, undefined, [], {
    "hosts.list": {
      local_node_id: "local", local_display_name: "Local",
      servers: [{ node_id: "remote-linux", alias: "Remote-Linux", endpoint_url: "ws://linux:9400", online: true,
        latency_ms: 12, daemon_version: "0.5.0", enabled_agents: [{ slot: "codex" }], reconnect_on_launch: true }],
      ssh_targets: [],
    },
    "node.settings_get": ({ target_node_id }: { target_node_id: string }) =>
      target_node_id === "remote-linux" ? { ...remoteSettings, daemon_version: remoteVersion } : settings,
    "node.builtin_pi_providers_get": ({ target_node_id }: { target_node_id: string }) =>
      ({ node_id: target_node_id, config_revision: 1, providers: [] }),
  });

  await click("设备设置");
  await act(async () => {
    fireEvent.click(within(screen.getByRole("navigation", { name: "设置设备" })).getByRole("button", { name: /Remote-Linux/ }));
  });
  expect(screen.getByRole("heading", { name: "一键热升级远端 Daemon" })).toBeTruthy();

  // 1) Watchdog RolledBack outcome
  const sampleSha = "a".repeat(64);
  typeIn("升级源", "https://releases.hitch.dev/hitchd-0.6.0-bad.tar.gz");
  typeIn("校验 SHA-256", sampleSha);
  typeIn("期望版本", "0.6.0");
  replies["node.self_upgrade"] = {
    node_id: "remote-linux",
    outcome: "rolled_back",
    previous_version: "0.5.0",
    active_version: "0.5.0",
    observed_ms: 15_000,
    rollback_reason: "watchdog health check failed after 15s",
  };
  await click("一键热升级远端 Daemon");
  expect(calls.at(-1)).toEqual({
    method: "node.self_upgrade",
    params: {
      target_node_id: "remote-linux",
      source: "https://releases.hitch.dev/hitchd-0.6.0-bad.tar.gz",
      expected_sha256: sampleSha,
      expected_version: "0.6.0",
    },
  });
  const rollbackAlert = screen.getByRole("alert", { name: "Daemon 热升级结果" });
  expect(rollbackAlert.getAttribute("data-outcome")).toBe("rolled_back");
  expect(rollbackAlert.textContent).toContain("看门狗已自动回滚");
  expect(rollbackAlert.textContent).toContain("0.5.0 -> 0.5.0");
  expect(rollbackAlert.textContent).toContain("watchdog health check failed after 15s");

  // 2) Promoted outcome refreshes target node settings
  typeIn("升级源", "https://releases.hitch.dev/hitchd-0.6.0.tar.gz");
  remoteVersion = "0.6.0";
  replies["node.self_upgrade"] = {
    node_id: "remote-linux",
    outcome: "promoted",
    previous_version: "0.5.0",
    active_version: "0.6.0",
    observed_ms: 30_000,
    rollback_reason: null,
  };
  await click("一键热升级远端 Daemon");
  const promotedStatus = screen.getByRole("status", { name: "Daemon 热升级结果" });
  expect(promotedStatus.getAttribute("data-outcome")).toBe("promoted");
  expect(promotedStatus.textContent).toContain("热升级已生效");
  expect(promotedStatus.textContent).toContain("0.5.0 -> 0.6.0");
  expect(promotedStatus.textContent).toContain("30000 ms");
  await waitFor(() => expect(screen.getByText(/hitchd 0\.6\.0 · 修订 7/)).toBeTruthy());

  // 3) RPC error is never swallowed
  replies["node.self_upgrade"] = new Error("checksum verification failed on peer");
  await click("一键热升级远端 Daemon");
  expect(screen.getByRole("alert", { name: "热升级错误" }).textContent).toContain("checksum verification failed on peer");
});

it("supports Ctrl+K CommandPalette, Ctrl+B sidebar collapse, Ctrl+, settings and guided empty state actions", async () => {
  const { replies } = await mount(false, undefined, ["t"]);
  replies["thread.subscribe"] = [{
    thread_id: "t", turn_id: "turn-1", seq: 1, item_id: null,
    event_kind: "tool_call", payload: { tool_name: "edit", path: "src/index.ts" }, created_at_ms: 1000,
  }, {
    thread_id: "t", turn_id: "turn-1", seq: 2, item_id: null,
    event_kind: "assistant_delta", payload: { text: "Done editing" }, created_at_ms: 1001,
  }, {
    thread_id: "t", turn_id: "turn-1", seq: 3, item_id: null,
    event_kind: "turn_completed", payload: {}, created_at_ms: 1002,
  }];
  replies["workspace.diff"] = changes;

  // Empty state exposes real quick actions (without retired board action)
  expect(screen.getByRole("button", { name: /新建 Agent 对话/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /新建终端/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /打开项目看板/ })).toBeNull();

  // Workspace view: Ctrl+B collapses and restores the desktop sidebar
  expect(screen.getByLabelText("筛选项目与工作区")).toBeTruthy();
  await act(async () => { fireEvent.keyDown(window, { ctrlKey: true, key: "b" }); });
  expect(screen.queryByLabelText("筛选项目与工作区")).toBeNull();
  await act(async () => { fireEvent.keyDown(window, { ctrlKey: true, key: "b" }); });
  expect(screen.getByLabelText("筛选项目与工作区")).toBeTruthy();

  // Ctrl+, navigates straight to Settings
  await act(async () => { fireEvent.keyDown(window, { ctrlKey: true, key: "," }); });
  expect(screen.getByRole("heading", { name: "设备设置" })).toBeTruthy();

  // Ctrl+K opens CommandPalette, filters for dark theme, and executes via Enter
  await act(async () => { fireEvent.keyDown(window, { ctrlKey: true, key: "k" }); });
  const palette = screen.getByRole("dialog", { name: "命令面板" });
  const search = within(palette).getByLabelText("搜索命令");
  fireEvent.change(search, { target: { value: "深色主题" } });
  await act(async () => { fireEvent.keyDown(search, { key: "Enter" }); });
  expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull();
  expect(document.documentElement.dataset.theme).toBe("dark");

  // Ctrl+K jumps directly to a thread and Timeline edited-file capsule opens Diff
  await act(async () => { fireEvent.keyDown(window, { ctrlKey: true, key: "k" }); });
  const palette2 = screen.getByRole("dialog", { name: "命令面板" });
  const search2 = within(palette2).getByLabelText("搜索命令");
  fireEvent.change(search2, { target: { value: "Codex · t" } });
  await act(async () => { fireEvent.keyDown(search2, { key: "Enter" }); });
  expect(await screen.findByText("Done editing")).toBeTruthy();
  await click("src/index.ts");
  expect(screen.getByLabelText("工作区变更")).toBeTruthy();
});

it("P1-6: lets Ctrl+B, Ctrl+K and Ctrl+, pass through to @xterm/xterm while keeping Ctrl+` and Meta shortcuts", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const [{ replies }] = await Promise.all([mount(), import("../src/TerminalSession")]);
  const shellPty = {
    ...tui, pty_id: "s-keys", title: "bash",
    session_kind: { kind: "plain_shell", shell_override: null },
  };
  replies["pty.spawn"] = shellPty;
  replies["pty.attach"] = { ...shellPty, snapshot_base64: "" };

  // Open terminal tab with Ctrl+`
  await act(async () => { fireEvent.keyDown(window, { ctrlKey: true, code: "Backquote" }); });
  const xtermRoot = document.querySelector(".session-pane .xterm") as HTMLElement;
  expect(xtermRoot).toBeTruthy();
  const xtermInput = (xtermRoot.querySelector("textarea") ?? xtermRoot) as HTMLElement;

  // Ctrl+B inside .xterm must NOT collapse sidebar and must NOT be prevented
  const ctrlB = new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { xtermInput.dispatchEvent(ctrlB); });
  expect(ctrlB.defaultPrevented).toBe(false);
  expect(screen.getByLabelText("筛选项目与工作区")).toBeTruthy();

  // Ctrl+K inside .xterm must NOT open CommandPalette and must NOT be prevented
  const ctrlK = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { xtermInput.dispatchEvent(ctrlK); });
  expect(ctrlK.defaultPrevented).toBe(false);
  expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull();

  // Ctrl+, inside .xterm must NOT jump to Settings and must NOT be prevented
  const ctrlComma = new KeyboardEvent("keydown", { key: ",", ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { xtermInput.dispatchEvent(ctrlComma); });
  expect(ctrlComma.defaultPrevented).toBe(false);
  expect(screen.queryByRole("heading", { name: "设备设置" })).toBeNull();

  // Meta+K (macOS Cmd+K) inside .xterm still toggles CommandPalette
  const metaK = new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true });
  await act(async () => { xtermInput.dispatchEvent(metaK); });
  expect(metaK.defaultPrevented).toBe(true);
  expect(screen.getByRole("dialog", { name: "命令面板" })).toBeTruthy();
  await act(async () => { fireEvent.keyDown(window, { key: "Escape" }); });

  // Ctrl+` inside .xterm still handled by Hitch (spawns terminal tab)
  const ctrlBackquote = new KeyboardEvent("keydown", {
    key: "`", code: "Backquote", ctrlKey: true, bubbles: true, cancelable: true,
  });
  await act(async () => { xtermInput.dispatchEvent(ctrlBackquote); });
  expect(ctrlBackquote.defaultPrevented).toBe(true);
});

it("wires Lody message queue events/RPCs and turn continuation lifecycle end-to-end", async () => {
  const pendingContinuation = {
    thread_id: "t", interrupted_turn_id: "turn-old", continuation_turn_id: null,
    attempt_count: 0, status: "pending", cancel_reason: null, created_at_ms: 10, updated_at_ms: 10,
  };
  const q1 = {
    queue_id: "q-1", thread_id: "t", position: 1, text: "Queued follow-up",
    frozen_config: { agent_slot: "codex", model: "o3", effort: "high", permission_mode: "ask" },
    attachments: [], status: "queued", created_at_ms: 100, updated_at_ms: 100,
  };
  const q2 = {
    queue_id: "q-2", thread_id: "t", position: 2, text: "Second queued step",
    frozen_config: { agent_slot: "system_pi", model: "claude-sonnet-4", effort: "low", permission_mode: "auto" },
    attachments: [], status: "queued", created_at_ms: 200, updated_at_ms: 200,
  };

  const { calls, replies, push } = await mount(false, undefined, ["t"], {
    "turn.continuation_list": { continuations: [pendingContinuation] },
    "thread.queue_list": { thread_id: "t", items: [q1] },
    "thread.subscribe": [{
      thread_id: "t", turn_id: "turn-live", item_id: null, seq: 1,
      event_kind: "assistant_delta", payload: { text: "Streaming reply" }, created_at_ms: 50,
    }],
  });

  // 1. Select active thread -> shows pending continuation banner + queued message tray loaded via thread.queue_list
  await click("Codex · t");
  expect(calls).toContainEqual({ method: "turn.continuation_list", params: {} });
  expect(calls).toContainEqual({ method: "thread.queue_list", params: { thread_id: "t" } });
  expect(screen.getByText("检测到上次重启中断，将自动续推一次（continue）")).toBeTruthy();
  expect(screen.getByText("Queued follow-up")).toBeTruthy();

  // Cancel continuation via turn.continuation_cancel
  replies["turn.continuation_cancel"] = { cancelled: true };
  await click("取消续推");
  expect(calls).toContainEqual({ method: "turn.continuation_cancel", params: { thread_id: "t" } });
  expect(screen.queryByText("检测到上次重启中断，将自动续推一次（continue）")).toBeNull();

  // Live event.turn_continuation_updated transitions to exhausted (and ignores stale older timestamp)
  push("event.turn_continuation_updated", {
    record: { ...pendingContinuation, status: "exhausted", attempt_count: 1, updated_at_ms: Date.now() + 5_000 },
    reason: "exhausted",
  });
  expect(screen.getByText("自动续推再次中断，已停止自动重试，请手动确认后继续")).toBeTruthy();
  push("event.turn_continuation_updated", {
    record: { ...pendingContinuation, status: "pending", updated_at_ms: 1 },
    reason: "stale",
  });
  expect(screen.getByText("自动续推再次中断，已停止自动重试，请手动确认后继续")).toBeTruthy();

  // 2. Collapse queue tray, receive event.queue_updated -> count updates to 2 without expanding
  const trayToggle = screen.getByRole("button", { name: /待发送队列/ });
  fireEvent.click(trayToggle);
  expect(trayToggle.getAttribute("aria-expanded")).toBe("false");
  push("event.queue_updated", { thread_id: "t", reason: "enqueued", items: [q1, q2] });
  expect(trayToggle.getAttribute("aria-expanded")).toBe("false");
  expect(within(trayToggle).getByText("2")).toBeTruthy();

  // Expand tray, type draft, edit q-1 in-place -> calls thread.queue_edit & restores draft
  fireEvent.click(trayToggle);
  typeIn("消息", "Keep this draft");
  fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条排队消息" }));
  expect(screen.getByText(/正在编辑第.*1.*条排队消息/)).toBeTruthy();
  typeIn("消息", "Edited follow-up");
  replies["thread.queue_edit"] = { item: { ...q1, text: "Edited follow-up" }, changed: true };
  await click("保存修改");
  expect(calls).toContainEqual({
    method: "thread.queue_edit",
    params: {
      thread_id: "t", queue_id: "q-1", text: "Edited follow-up",
      frozen_config: { agent_slot: "codex", model: "o3", effort: "high", permission_mode: "ask" },
      attachments: [],
    },
  });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Keep this draft");

  // Enqueue draft while turn is active -> calls thread.queue_enqueue
  replies["thread.queue_enqueue"] = {
    item: { ...q2, queue_id: "q-3", position: 3, text: "Keep this draft" },
  };
  await click("加入队列");
  expect(calls).toContainEqual({
    method: "thread.queue_enqueue",
    params: expect.objectContaining({ thread_id: "t", text: "Keep this draft", attachments: [] }),
  });

  // Remove queued item -> calls thread.queue_remove
  replies["thread.queue_remove"] = { removed: true };
  await click("移除第 1 条排队消息");
  expect(calls).toContainEqual({
    method: "thread.queue_remove",
    params: { thread_id: "t", queue_id: "q-1" },
  });
});

it("P0 & P1-1: keeps unsent draft intact when switching threads mid-queue-edit, skips no-op queue_edit RPC, and preserves attachments", async () => {
  const q1 = {
    queue_id: "q-1", thread_id: "t1", position: 1, text: "Queued with files",
    frozen_config: { agent_slot: "codex", model: "o3", effort: "high", permission_mode: "ask" },
    attachments: ["src/a.ts", "README.md"], status: "queued", created_at_ms: 100, updated_at_ms: 100,
  };

  const { calls, replies } = await mount(false, undefined, ["t1", "t2"], {
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({
      thread_id,
      items: thread_id === "t1" ? [q1] : [],
    }),
    "thread.subscribe": ({ thread_id }: { thread_id: string }) =>
      thread_id === "t1"
        ? [{
            thread_id: "t1", turn_id: "turn-1", item_id: null, seq: 1,
            event_kind: "assistant_delta", payload: { text: "Running t1" }, created_at_ms: 50,
          }]
        : [],
  });

  await click("Codex · t1");
  typeIn("消息", "Unsent draft for t1");

  // Enter queue edit mode and type a temporary edit, then switch to t2 and back to t1
  fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条排队消息" }));
  typeIn("消息", "Half-edited queued text");
  await click("Codex · t2");
  await click("Codex · t1");

  // P0: Original unsent draft MUST still be intact!
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Unsent draft for t1");

  // P1-1a: No-op save MUST NOT trigger thread.queue_edit RPC
  const editCallsBefore = calls.filter(c => c.method === "thread.queue_edit").length;
  fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条排队消息" }));
  await click("保存修改");
  expect(calls.filter(c => c.method === "thread.queue_edit")).toHaveLength(editCallsBefore);
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Unsent draft for t1");

  // P1-1b: Real edit MUST preserve existing attachments instead of sending []
  fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条排队消息" }));
  typeIn("消息", "Updated queued with files");
  replies["thread.queue_edit"] = {
    item: { ...q1, text: "Updated queued with files" },
    changed: true,
  };
  await click("保存修改");
  expect(calls.filter(c => c.method === "thread.queue_edit")).toHaveLength(editCallsBefore + 1);
  expect(calls.findLast(c => c.method === "thread.queue_edit")).toEqual({
    method: "thread.queue_edit",
    params: {
      thread_id: "t1",
      queue_id: "q-1",
      text: "Updated queued with files",
      frozen_config: { agent_slot: "codex", model: "o3", effort: "high", permission_mode: "ask" },
      attachments: ["src/a.ts", "README.md"],
    },
  });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Unsent draft for t1");
});

it("P1-2: refreshes active thread queue via thread.queue_list on WS reconnect and ignores stale fetch after newer event.queue_updated", async () => {
  const q1 = {
    queue_id: "q-1", thread_id: "t", position: 1, text: "Initial queued",
    frozen_config: { agent_slot: "codex", model: "o3", effort: "high", permission_mode: "ask" },
    attachments: [], status: "queued", created_at_ms: 100, updated_at_ms: 100,
  };
  const q2 = { ...q1, queue_id: "q-2", position: 2, text: "Synced on reconnect", created_at_ms: 200, updated_at_ms: 200 };
  const q3 = { ...q1, queue_id: "q-3", position: 3, text: "Newer live push", created_at_ms: 300, updated_at_ms: 300 };

  const { calls, replies, push, socket } = await mount(false, undefined, ["t"], {
    "thread.queue_list": { thread_id: "t", items: [q1] },
    "thread.subscribe": [{
      thread_id: "t", turn_id: "turn-live", item_id: null, seq: 1,
      event_kind: "assistant_delta", payload: { text: "Streaming" }, created_at_ms: 50,
    }],
  });

  await click("Codex · t");
  expect(screen.getByText("Initial queued")).toBeTruthy();
  const listCountBefore = calls.filter(c => c.method === "thread.queue_list").length;

  // 1. Reconnect -> must re-fetch thread.queue_list for active thread "t"
  replies["thread.queue_list"] = { thread_id: "t", items: [q1, q2] };
  vi.useFakeTimers();
  try {
    act(() => socket.onclose!());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  } finally { vi.useRealTimers(); }

  expect(calls.filter(c => c.method === "thread.queue_list").length).toBeGreaterThan(listCountBefore);
  expect(screen.getByText("Synced on reconnect")).toBeTruthy();

  // 2. Reconnect with slow stale thread.queue_list -> newer event.queue_updated arrives first -> stale fetch MUST NOT overwrite
  let resolveStaleQueue!: (value: unknown) => void;
  replies["thread.queue_list"] = () => new Promise(resolve => { resolveStaleQueue = resolve; });
  vi.useFakeTimers();
  try {
    act(() => socket.onclose!());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  } finally { vi.useRealTimers(); }

  push("event.queue_updated", { thread_id: "t", reason: "enqueued", items: [q1, q3] });
  expect(screen.getByText("Newer live push")).toBeTruthy();

  await act(async () => {
    resolveStaleQueue({ thread_id: "t", items: [q1] });
  });
  expect(screen.getByText("Newer live push")).toBeTruthy();
});

it("P1-4: cancelTurnContinuation does not pollute updated_at_ms with client Date.now() so subsequent server broadcasts are accepted", async () => {
  const pendingContinuation = {
    thread_id: "t", interrupted_turn_id: "turn-old", continuation_turn_id: null,
    attempt_count: 0, status: "pending", cancel_reason: null, created_at_ms: 100, updated_at_ms: 100,
  };

  const { replies, push } = await mount(false, undefined, ["t"], {
    "turn.continuation_list": { continuations: [pendingContinuation] },
    "thread.subscribe": [{
      thread_id: "t", turn_id: "turn-old", item_id: null, seq: 1,
      event_kind: "turn_completed", payload: { final_text: "Done" }, created_at_ms: 90,
    }],
  });

  await click("Codex · t");
  expect(screen.getByText("检测到上次重启中断，将自动续推一次（continue）")).toBeTruthy();

  replies["turn.continuation_cancel"] = { cancelled: true };
  await click("取消续推");
  expect(screen.queryByText("检测到上次重启中断，将自动续推一次（continue）")).toBeNull();

  // Authoritative server event with server timestamp (105 > 100, far behind browser Date.now()) MUST NOT be rejected
  push("event.turn_continuation_updated", {
    record: { ...pendingContinuation, status: "exhausted", attempt_count: 1, updated_at_ms: 105 },
    reason: "exhausted",
  });
  expect(screen.getByText("自动续推再次中断，已停止自动重试，请手动确认后继续")).toBeTruthy();
});

it("PM-560: returns failed prompt losslessly when user typed new text, switched threads, or is editing a queued item", async () => {
  const q1 = {
    queue_id: "q-edit",
    thread_id: "t1",
    position: 1,
    text: "Queued item content",
    frozen_config: { agent_slot: "codex", model: "o3", effort: "high", permission_mode: "ask" },
    attachments: [],
    status: "queued",
    created_at_ms: 100,
    updated_at_ms: 100,
  };

  const { replies } = await mount(false, undefined, ["t1", "t2"], {
    "inbox.list": [],
    "thread.subscribe": ({ thread_id }: { thread_id: string }) => [
      {
        thread_id,
        turn_id: "turn-done",
        item_id: null,
        seq: 1,
        event_kind: "turn_completed",
        payload: { final_text: "Ready " + thread_id },
        created_at_ms: 10,
      },
    ],
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({
      thread_id,
      items: thread_id === "t1" ? [q1] : [],
    }),
  });

  await click("Codex · t1");

  // Case 1: User sends Message A, immediately starts typing Message B while prompt is in flight, then A fails
  let rejectPrompt1!: (value: unknown) => void;
  replies["thread.prompt"] = () => new Promise(resolve => { rejectPrompt1 = resolve; });
  typeIn("消息", "Message A");
  await click("发送");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
  typeIn("消息", "Message B");
  await act(async () => { rejectPrompt1(new Error("RPC failed")); });
  expect(screen.getByRole("alert").textContent).toContain("RPC failed");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Message A\n\nMessage B");

  // Case 2: User sends from t1, switches to t2 and types a draft there while t1's prompt fails -> switch back finds it intact
  let rejectPrompt2!: (value: unknown) => void;
  replies["thread.prompt"] = () => new Promise(resolve => { rejectPrompt2 = resolve; });
  typeIn("消息", "Failed while away");
  await click("发送");
  await click("Codex · t2");
  typeIn("消息", "Draft in t2");
  await act(async () => { rejectPrompt2(new Error("Network down")); });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Draft in t2");
  await click("Codex · t1");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Failed while away");

  // Case 3: User sends from t1, starts editing queued item q-1 while prompt is in flight, then prompt fails
  // -> MUST NOT pollute queue edit buffer; cancelling edit reveals the restored draft
  let rejectPrompt3!: (value: unknown) => void;
  replies["thread.prompt"] = () => new Promise(resolve => { rejectPrompt3 = resolve; });
  typeIn("消息", "Failed during queue edit");
  await click("发送");
  fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条排队消息" }));
  typeIn("消息", "My in-progress queue edit");
  await act(async () => { rejectPrompt3(new Error("Gateway busy")); });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("My in-progress queue edit");
  fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Escape" });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Failed during queue edit");
});

it("PM-512: starts silent stopwatch on sendPrompt, clears on failure, shows seconds past 10s, and clears on first token or remote start", async () => {
  vi.useFakeTimers();
  try {
    const baseTime = 1_700_500_000_000;
    vi.setSystemTime(baseTime);

    const { replies, push } = await mount(false, undefined, ["t1", "t2"], {
      "inbox.list": [],
      "thread.subscribe": ({ thread_id }: { thread_id: string }) =>
        thread_id === "t1"
          ? [
              {
                thread_id: "t1",
                turn_id: "turn-0",
                item_id: null,
                seq: 1,
                event_kind: "turn_completed",
                payload: { final_text: "Previous reply", usage: { input_tokens: 18_000, output_tokens: 3_800 } },
                created_at_ms: baseTime - 30_000,
              },
            ]
          : [
              {
                thread_id: "t2",
                turn_id: "turn-remote",
                item_id: null,
                seq: 1,
                event_kind: "turn_started",
                payload: { started_at_ms: baseTime - 15_000 },
                created_at_ms: baseTime - 15_000,
              },
            ],
    });

    await click("Codex · t1");

    // 1. Failed send MUST clear clock immediately (no ghost stopwatch after 15s)
    replies["thread.prompt"] = new Error("Model offline");
    typeIn("消息", "Will fail");
    await click("发送");
    act(() => { vi.advanceTimersByTime(15_000); });
    expect(screen.queryByText(/思考中…/)).toBeNull();

    // 2. Successful send starts clock immediately: quiet < 10s, shows 14s + tokens past 10s, clears on first token
    replies["thread.prompt"] = "turn-2";
    typeIn("消息", "Long reasoning prompt");
    await click("发送");
    expect(screen.getByText("思考中…")).toBeTruthy();
    expect(screen.queryByText(/\d+s/)).toBeNull();

    act(() => { vi.advanceTimersByTime(14_000); });
    expect(screen.getByText("14s")).toBeTruthy();
    expect(screen.getByText(/~21\.8K tokens/)).toBeTruthy();

    push("event.thread_event", {
      event: {
        thread_id: "t1",
        turn_id: "turn-2",
        item_id: null,
        seq: 2,
        event_kind: "assistant_delta",
        payload: { text: "First streamed token" },
        created_at_ms: Date.now(),
      },
    });
    expect(screen.queryByText(/思考中…/)).toBeNull();
    expect(screen.getByText("First streamed token")).toBeTruthy();

    // 3. Remote-triggered active thread backfills started_at_ms from server event
    await click("Codex · t2");
    expect(screen.getByText(/思考中…/)).toBeTruthy();
    expect(screen.getByText(/\d+s/)).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("PM-540: renders unified ThreadApprovalBar above Composer even with empty timeline and syncs resolution with sidebar badge", async () => {
  const acpReq: PermissionRequest = {
    request_id: "acp-1",
    node_id: "local",
    thread_id: "t1",
    turn_id: "turn-1",
    tool_name: "acp.run_command",
    summary: "cargo check --workspace",
    options: ["allow_once", "allow_always", "reject_once"],
    created_at_ms: 1000,
  };
  const scriptReq: PermissionRequest = {
    request_id: "script-2",
    node_id: "local",
    thread_id: "t1",
    turn_id: "turn-1",
    tool_name: "script.exec",
    summary: "node scripts/rule-index.mjs check",
    options: ["allow_once", "reject_once"],
    created_at_ms: 2000,
  };

  const { calls, replies } = await mount(false, undefined, ["t1"], {
    "inbox.list": [acpReq, scriptReq],
    "thread.subscribe": [],
  });

  // Sidebar workspace row indicates awaiting_permission from the exact same requests store
  const homeBtn = screen.getByRole("button", { name: /Home/ });
  expect(homeBtn.querySelector(".status-dot.warn")).toBeTruthy();

  await click("Codex · t1");

  // Even though timeline has 0 events, unified approval bar appears directly above Composer
  const bar = screen.getByRole("region", { name: "当前会话待审批" });
  expect(within(bar).getByText("acp.run_command")).toBeTruthy();
  expect(within(bar).getByText("cargo check --workspace")).toBeTruthy();
  expect(within(bar).getByText("1 / 2 待审批")).toBeTruthy();

  // Approve first request with allow_always -> advances to scriptReq
  replies["inbox.list"] = [scriptReq];
  await act(async () => {
    fireEvent.click(within(bar).getByRole("button", { name: "始终允许" }));
  });
  expect(calls).toContainEqual({
    method: "inbox.resolve_permission",
    params: { target_node_id: "local", request_id: "acp-1", decision: "allow_always" },
  });
  expect(within(bar).getByText("script.exec")).toBeTruthy();
  expect(within(bar).getByText("1 项待审批")).toBeTruthy();

  // Reject second request with reason -> sends reject_once and clears both bar and sidebar warn dot
  fireEvent.change(within(bar).getByLabelText("审批拒绝理由 script-2"), { target: { value: "Skip for now" } });
  replies["inbox.list"] = [];
  await act(async () => {
    fireEvent.click(within(bar).getByRole("button", { name: "拒绝" }));
  });
  expect(calls).toContainEqual({
    method: "inbox.resolve_permission",
    params: {
      target_node_id: "local",
      request_id: "script-2",
      decision: "reject_once",
      reason: "Skip for now",
    },
  });
  expect(screen.queryByRole("region", { name: "当前会话待审批" })).toBeNull();
  expect(screen.getByRole("button", { name: "Codex · t1" }).querySelector(".status-dot.warn")).toBeNull();
});

it("P0-2: late sendPrompt success does not wipe newly typed identical draft A", async () => {
  let resolvePrompt!: (value: unknown) => void;
  const { replies } = await mount(false, undefined, ["t1"], {
    "inbox.list": [],
    "thread.subscribe": [{
      thread_id: "t1", turn_id: "turn-0", item_id: null, seq: 1,
      event_kind: "turn_completed", payload: { final_text: "Ready" }, created_at_ms: 10,
    }],
  });

  await click("Codex · t1");
  replies["thread.prompt"] = () => new Promise(resolve => { resolvePrompt = resolve; });

  typeIn("消息", "Same draft A");
  await click("发送");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");

  // User re-types the exact same string while the first thread.prompt is still in flight
  typeIn("消息", "Same draft A");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Same draft A");

  // Old RPC resolves successfully -> newly typed identical draft MUST stay intact
  await act(async () => { resolvePrompt("turn-1"); });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Same draft A");
});

it("P1-1: late thread.create does not steal focus or migrate draft C when user switched threads or opened a new draft", async () => {
  let resolveCreate1!: (value: unknown) => void;
  let rejectPrompt1!: (value: unknown) => void;
  const { replies } = await mount(false, undefined, ["t1"], {
    "inbox.list": [],
    "thread.subscribe": ({ thread_id }: { thread_id: string }) => [{
      thread_id, turn_id: "turn-0", item_id: null, seq: 1,
      event_kind: "turn_completed", payload: { final_text: "Done " + thread_id }, created_at_ms: 10,
    }],
  });

  // Scenario A: User starts from new chat, submits A, then switches to t1 and types T1 draft
  replies["thread.create"] = () => new Promise(resolve => { resolveCreate1 = resolve; });
  replies["thread.prompt"] = () => new Promise(resolve => { rejectPrompt1 = resolve; });
  typeIn("消息", "Message A");
  await click("发送");

  await click("Codex · t1");
  typeIn("消息", "Draft on t1");

  await act(async () => {
    resolveCreate1({ thread_id: "new-a", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example" });
  });
  // Must stay on t1 with Draft on t1 untouched!
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Draft on t1");

  // Even if prompt for new-a fails later, A goes back to new-a without touching t1
  await act(async () => { rejectPrompt1(new Error("prompt failed")); });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Draft on t1");
  await click("Codex · new-a");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Message A");

  // Scenario B: User clicks 新建对话, submits B, then clicks 新建对话 again and types C
  let resolveCreate2!: (value: unknown) => void;
  replies["thread.create"] = () => new Promise(resolve => { resolveCreate2 = resolve; });
  replies["thread.prompt"] = "turn-b";
  await click("新建对话");
  typeIn("消息", "Message B");
  await click("发送");

  await click("新建对话");
  typeIn("消息", "Fresh draft C");

  await act(async () => {
    resolveCreate2({ thread_id: "new-b", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example" });
  });
  // Focus MUST remain on the fresh new draft page and draft C MUST NOT be stolen into new-b
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Fresh draft C");
  await click("Codex · new-b");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
});

it("P1-2: prevents concurrent plain sendPrompt on same thread by routing follow-up submit to enqueue and guards clock with unique token", async () => {
  vi.useFakeTimers();
  try {
    const baseTime = 1_700_600_000_000;
    vi.setSystemTime(baseTime);
    let resolvePromptA!: (value: unknown) => void;
    let rejectEnqueueB!: (value: unknown) => void;
    const { calls, replies } = await mount(false, undefined, ["t1"], {
      "inbox.list": [],
      "thread.subscribe": [{
        thread_id: "t1", turn_id: "turn-0", item_id: null, seq: 1,
        event_kind: "turn_completed", payload: { final_text: "Ready" }, created_at_ms: baseTime - 5000,
      }],
    });

    await click("Codex · t1");
    replies["thread.prompt"] = () => new Promise(resolve => { resolvePromptA = resolve; });
    replies["thread.queue_enqueue"] = () => new Promise(resolve => { rejectEnqueueB = resolve; });

    // Submit A (in flight)
    typeIn("消息", "Prompt A");
    await click("发送");
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(1);
    expect(screen.getByText("思考中…")).toBeTruthy();

    // User can still type B immediately and submit -> MUST enqueue instead of firing a 2nd concurrent thread.prompt
    typeIn("消息", "Follow-up B");
    const submitBtn = screen.getByRole("button", { name: "加入队列" });
    await act(async () => { fireEvent.click(submitBtn); });
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(1);
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(1);

    // Even if enqueue B fails in the same millisecond, A's silent stopwatch MUST keep running
    await act(async () => { rejectEnqueueB(new Error("enqueue failed")); });
    act(() => { vi.advanceTimersByTime(12_000); });
    expect(screen.getByText("12s")).toBeTruthy();

    await act(async () => { resolvePromptA("turn-a"); });
    expect(screen.getByText("12s")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("P1-3: clears enqueued draft atomically by version even if tab is closed before enqueue RPC resolves", async () => {
  let resolveEnqueue1!: (value: unknown) => void;
  const q1 = {
    queue_id: "q-close-1", thread_id: "t1", position: 1, text: "Queued before close",
    frozen_config: { agent_slot: "codex", permission_mode: "ask" },
    attachments: [], status: "queued", created_at_ms: 100, updated_at_ms: 100,
  };
  const { replies } = await mount(false, undefined, ["t1", "t2"], {
    "inbox.list": [],
    "thread.subscribe": ({ thread_id }: { thread_id: string }) => [{
      thread_id, turn_id: "turn-live", item_id: null, seq: 1,
      event_kind: "user_message", payload: { text: "Running " + thread_id }, created_at_ms: 10,
    }],
  });

  await click("Codex · t1");
  replies["thread.queue_enqueue"] = () => new Promise(resolve => { resolveEnqueue1 = resolve; });
  typeIn("消息", "Queued before close");
  await click("加入队列");

  // Close t1 tab BEFORE thread.queue_enqueue resolves -> Composer for t1 unmounts
  await click("关闭 Chat Worker · Running t1");

  // Enqueue RPC resolves while t1 is closed
  await act(async () => { resolveEnqueue1({ item: q1 }); });

  // Reopen t1 -> draft MUST be empty, NOT left behind! (title became "Running t1" after user_message loaded)
  await click("Running t1");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");

  // Also verify: if user edits a new draft before enqueue resolves, new draft is preserved
  let resolveEnqueue2!: (value: unknown) => void;
  replies["thread.queue_enqueue"] = () => new Promise(resolve => { resolveEnqueue2 = resolve; });
  typeIn("消息", "Queued then replaced");
  await click("加入队列");
  await click("Codex · t2");
  await click("Running t1");
  typeIn("消息", "Brand new draft while waiting");
  await act(async () => { resolveEnqueue2({ item: { ...q1, queue_id: "q-close-2", position: 2, text: "Queued then replaced" } }); });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Brand new draft while waiting");

  // Also verify: if enqueue fails, original draft stays intact
  replies["thread.queue_enqueue"] = new Error("queue full");
  await click("加入队列");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Brand new draft while waiting");
});

it("P1-4: end-to-end prompt rollback preserves indentation, trailing whitespace, and whitespace-only follow-up text", async () => {
  let rejectPrompt!: (value: unknown) => void;
  const { calls, replies } = await mount(false, undefined, ["t1"], {
    "inbox.list": [],
    "thread.subscribe": [{
      thread_id: "t1", turn_id: "turn-0", item_id: null, seq: 1,
      event_kind: "turn_completed", payload: { final_text: "Ready" }, created_at_ms: 10,
    }],
  });

  await click("Codex · t1");
  replies["thread.prompt"] = () => new Promise(resolve => { rejectPrompt = resolve; });
  const rawCode = "  function foo() {\n    return 1;\n  }  ";
  typeIn("消息", rawCode);
  await click("发送");

  // RPC sends trimmed text
  expect(calls.findLast(c => c.method === "thread.prompt")).toEqual({
    method: "thread.prompt",
    params: { thread_id: "t1", text: rawCode.trim(), permission_mode: "ask" },
  });

  // User types whitespace-only follow-up while in flight
  typeIn("消息", "   ");
  await act(async () => { rejectPrompt(new Error("timeout")); });

  // Rollback MUST preserve full rawCode indentation/trailing spaces AND the whitespace-only follow-up
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe(`${rawCode}\n\n   `);
});

it("P1-5: prevents duplicate inbox.resolve_permission across tab switches, unrelated busy resets, and Inbox navigation", async () => {
  const req1: PermissionRequest = {
    request_id: "dup-1", node_id: "local", thread_id: "t1", turn_id: "turn-1",
    tool_name: "bash.exec", summary: "echo hi", options: ["allow_once", "reject_once"], created_at_ms: 1000,
  };
  let resolvePerm!: (value: unknown) => void;
  const { calls, replies } = await mount(false, undefined, ["t1", "t2"], {
    "inbox.list": [req1],
    "thread.subscribe": [],
  });

  await click("Codex · t1");
  replies["inbox.resolve_permission"] = () => new Promise(resolve => { resolvePerm = resolve; });

  const bar = screen.getByRole("region", { name: "当前会话待审批" });
  fireEvent.click(within(bar).getByRole("button", { name: "允许一次" }));
  expect(calls.filter(c => c.method === "inbox.resolve_permission")).toHaveLength(1);

  // Switch to t2 and back to t1 (runs unrelated selectThread which resets global busy to false!)
  await click("Codex · t2");
  await click("Codex · t1");

  const barAfter = screen.getByRole("region", { name: "当前会话待审批" });
  const allowBtnAfter = within(barAfter).getByRole("button", { name: "允许一次" }) as HTMLButtonElement;
  expect(allowBtnAfter.disabled).toBe(true);
  fireEvent.click(allowBtnAfter);
  expect(calls.filter(c => c.method === "inbox.resolve_permission")).toHaveLength(1);

  // Switch to Inbox page -> same request_id MUST also be disabled there
  await click("审批");
  const inbox = within(screen.getByRole("region", { name: "跨会话审批" }));
  const inboxAllowBtn = inbox.getByRole("button", { name: "允许一次" }) as HTMLButtonElement;
  expect(inboxAllowBtn.disabled).toBe(true);
  fireEvent.click(inboxAllowBtn);
  expect(calls.filter(c => c.method === "inbox.resolve_permission")).toHaveLength(1);

  // Failure unlocks and shows error
  await act(async () => { resolvePerm(new Error("permission error")); });
  expect(screen.getByRole("alert").textContent).toContain("permission error");
  expect((inbox.getByRole("button", { name: "允许一次" }) as HTMLButtonElement).disabled).toBe(false);

  // Retry succeeds and removes item
  replies["inbox.resolve_permission"] = null;
  replies["inbox.list"] = [];
  await act(async () => { fireEvent.click(inbox.getByRole("button", { name: "允许一次" })); });
  expect(calls.filter(c => c.method === "inbox.resolve_permission")).toHaveLength(2);
  expect(screen.queryByText("bash.exec")).toBeNull();
});

it("P1-6: real replayed turn_started replaces provisional thread.list updated_at_ms start time", async () => {
  vi.useFakeTimers();
  try {
    const now = 1_700_700_000_000;
    vi.setSystemTime(now);

    await mount(false, undefined, ["trun"], {
      "inbox.list": [],
      "thread.list": [{
        thread_id: "trun",
        adapter: { slot: "codex" },
        origin_node_id: "local",
        workspace_path: "/example",
        status: "running",
        updated_at_ms: now - 2_000, // Provisional summary timestamp is only 2s ago
      }],
      "thread.subscribe": [{
        thread_id: "trun",
        turn_id: "turn-real",
        item_id: null,
        seq: 1,
        event_kind: "turn_started",
        payload: { started_at_ms: now - 45_000 }, // True start was 45s ago!
        created_at_ms: now - 45_000,
      }],
    });

    await click("Codex · trun");
    expect(screen.getByText("45s")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("P1-7: rejected thread.cancel and thread.rollback keep running turn silent stopwatch alive", async () => {
  vi.useFakeTimers();
  try {
    const t0 = 1_700_800_000_000;
    vi.setSystemTime(t0);

    const { replies } = await mount(false, undefined, ["t1"], {
      "inbox.list": [],
      "thread.subscribe": [
        {
          thread_id: "t1", turn_id: "turn-0", item_id: null, seq: 1,
          event_kind: "turn_completed", payload: { final_text: "Old turn" }, created_at_ms: t0 - 60_000,
        },
        {
          thread_id: "t1", turn_id: "turn-live", item_id: null, seq: 2,
          event_kind: "turn_started", payload: { started_at_ms: t0 - 12_000 }, created_at_ms: t0 - 12_000,
        },
      ],
    });

    await click("Codex · t1");
    expect(screen.getByText("12s")).toBeTruthy();

    // Cancel rejected -> stopwatch MUST survive!
    replies["thread.cancel"] = new Error("cancel rejected");
    await click("中止本轮");
    expect(screen.getByRole("alert").textContent).toContain("cancel rejected");
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(screen.getByText("15s")).toBeTruthy();

    // Rollback rejected (from an idle-looking or active button when triggered) -> stopwatch MUST survive!
    // Trigger rollback on turn-0 while turn-live is waiting (or test via new prompt where rollback dialog is opened)
    replies["thread.prompt"] = "turn-2";
    replies["thread.rollback"] = new Error("rollback rejected");
    const { replies: replies2 } = await (async () => {
      cleanup();
      return mount(false, undefined, ["t2"], {
        "inbox.list": [],
        "thread.subscribe": [
          {
            thread_id: "t2", turn_id: "turn-old", item_id: null, seq: 1,
            event_kind: "turn_started", payload: { has_checkpoint: true }, created_at_ms: t0 - 31_000,
          },
          {
            thread_id: "t2", turn_id: "turn-old", item_id: null, seq: 2,
            event_kind: "turn_completed", payload: { final_text: "Done" }, created_at_ms: t0 - 30_000,
          },
        ],
      });
    })();
    await click("Codex · t2");
    replies2["thread.prompt"] = "turn-new";
    replies2["thread.rollback"] = new Error("rollback rejected");
    typeIn("消息", "Start silent turn");
    await click("发送");
    act(() => { vi.advanceTimersByTime(11_000); });
    expect(screen.getByText("11s")).toBeTruthy();
    await click("回滚到此轮前");
    await click("确认回滚");
    expect(screen.getByRole("alert").textContent).toContain("rollback rejected");
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(screen.getByText("13s")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("P1-8 & P1-9: keeps silent stopwatch across stderr-only diagnostic tool_result and +60s server clock skew", async () => {
  vi.useFakeTimers();
  try {
    const clientNow = 1_700_900_000_000;
    vi.setSystemTime(clientNow);

    const { replies, push } = await mount(false, undefined, ["t1"], {
      "inbox.list": [],
      "thread.subscribe": [{
        thread_id: "t1", turn_id: "turn-0", item_id: null, seq: 1,
        event_kind: "turn_completed", payload: { final_text: "Prior" },
        created_at_ms: clientNow + 60_000, // Server clock is 60s ahead of client!
      }],
    });

    await click("Codex · t1");
    replies["thread.prompt"] = "turn-1";
    typeIn("消息", "Run skewed turn");
    await click("发送");

    // Immediately shows silent waiting despite previous turn_completed being +60s in the future
    expect(screen.getByText("思考中…")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(11_000); });
    expect(screen.getByText("11s")).toBeTruthy();

    // Server sends turn_started + stderr-only diagnostic tool_result (still +60s skewed)
    push("event.thread_event", {
      event: {
        thread_id: "t1", turn_id: "turn-1", item_id: null, seq: 2,
        event_kind: "turn_started", payload: {}, created_at_ms: clientNow + 60_500,
      },
    });
    push("event.thread_event", {
      event: {
        thread_id: "t1", turn_id: "turn-1", item_id: null, seq: 3,
        event_kind: "tool_result", payload: { stderr: "ACP booting..." }, created_at_ms: clientNow + 61_000,
      },
    });

    // Stderr diagnostic line MUST NOT clear stopwatch
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(screen.getByText("13s")).toBeTruthy();

    // First real assistant_delta clears stopwatch
    push("event.thread_event", {
      event: {
        thread_id: "t1", turn_id: "turn-1", item_id: null, seq: 4,
        event_kind: "assistant_delta", payload: { text: "Real answer" }, created_at_ms: clientNow + 73_000,
      },
    });
    expect(screen.queryByText(/思考中…/)).toBeNull();
    expect(screen.getByText("Real answer")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("P0-1 (App integration): remote resolution switching r1 to r2 unmounts r1 button and blocks laggy click from approving r2", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(1_700_950_000_000);
    const req1: PermissionRequest = {
      request_id: "r1", node_id: "local", thread_id: "t1", turn_id: "turn-1",
      tool_name: "read_file", summary: "cat README.md", options: ["allow_once", "reject_once"], created_at_ms: 1000,
    };
    const req2: PermissionRequest = {
      request_id: "r2", node_id: "local", thread_id: "t1", turn_id: "turn-1",
      tool_name: "bash.exec", summary: "rm -rf /tmp/prod", options: ["allow_once", "reject_once"], created_at_ms: 2000,
    };
    const { calls, push } = await mount(false, undefined, ["t1"], {
      "inbox.list": [req1, req2],
      "thread.subscribe": [],
    });

    await click("Codex · t1");
    const bar = screen.getByRole("region", { name: "当前会话待审批" });
    const r1Allow = within(bar).getByRole("button", { name: "允许一次" });

    // User starts pressing r1, then r1 vanishes remotely and card switches to r2
    fireEvent.pointerDown(r1Allow);
    push("event.inbox_updated", { pending: [req2] });

    expect(r1Allow.isConnected).toBe(false);
    const r2Allow = within(bar).getByRole("button", { name: "允许一次" });
    expect(r2Allow).not.toBe(r1Allow);

    // Laggy clicks on detached r1 button or immediate click on r2 MUST NOT fire RPC
    fireEvent.click(r1Allow);
    fireEvent.click(r2Allow);
    expect(calls.filter(c => c.method === "inbox.resolve_permission")).toHaveLength(0);

    // After guard window expires, intentional click approves r2
    act(() => { vi.advanceTimersByTime(450); });
    await act(async () => {
      fireEvent.pointerDown(r2Allow);
      fireEvent.click(r2Allow);
    });
    expect(calls.filter(c => c.method === "inbox.resolve_permission")).toEqual([
      { method: "inbox.resolve_permission", params: { target_node_id: "local", request_id: "r2", decision: "allow_once" } },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("R2-P0-1: blocks laggy click on r2 after r1 -> [] -> 50ms -> r2 gap across ThreadApprovalBar unmount", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(1_701_000_000_000);
    const req1: PermissionRequest = {
      request_id: "r1", node_id: "local", thread_id: "t1", turn_id: "turn-1",
      tool_name: "read_file", summary: "cat README.md", options: ["allow_once", "reject_once"], created_at_ms: 1000,
    };
    const req2: PermissionRequest = {
      request_id: "r2", node_id: "local", thread_id: "t1", turn_id: "turn-1",
      tool_name: "bash.exec", summary: "rm -rf /tmp/danger", options: ["allow_once", "reject_once"], created_at_ms: 2000,
    };
    const { calls, replies, push } = await mount(false, undefined, ["t1"], {
      "inbox.list": [req1],
      "thread.subscribe": [],
    });

    await click("Codex · t1");
    const bar1 = screen.getByRole("region", { name: "当前会话待审批" });
    const r1Allow = within(bar1).getByRole("button", { name: "允许一次" });

    // Click allow on r1 -> inbox.list returns [] -> ThreadApprovalBar unmounts
    replies["inbox.resolve_permission"] = null;
    replies["inbox.list"] = [];
    await act(async () => {
      fireEvent.pointerDown(r1Allow);
      fireEvent.click(r1Allow);
    });
    expect(screen.queryByRole("region", { name: "当前会话待审批" })).toBeNull();
    expect(calls.filter(c => c.method === "inbox.resolve_permission").map(c => (c.params as { request_id: string }).request_id)).toEqual(["r1"]);

    // 50ms later (inside guard window), r2 arrives via event.inbox_updated
    act(() => { vi.advanceTimersByTime(50); });
    push("event.inbox_updated", { pending: [req2] });

    const bar2 = screen.getByRole("region", { name: "当前会话待审批" });
    const r2Allow = within(bar2).getByRole("button", { name: "允许一次" }) as HTMLButtonElement;
    // Immediate laggy click in the same spot MUST NOT approve r2
    await act(async () => {
      fireEvent.pointerDown(r2Allow);
      fireEvent.click(r2Allow);
    });
    expect(calls.filter(c => c.method === "inbox.resolve_permission").map(c => (c.params as { request_id: string }).request_id)).toEqual(["r1"]);
    expect(r2Allow.disabled).toBe(true);

    // After guard window expires, a deliberate click approves r2
    act(() => { vi.advanceTimersByTime(450); });
    expect(r2Allow.disabled).toBe(false);
    await act(async () => {
      fireEvent.pointerDown(r2Allow);
      fireEvent.click(r2Allow);
    });
    expect(calls.filter(c => c.method === "inbox.resolve_permission").map(c => (c.params as { request_id: string }).request_id)).toEqual(["r1", "r2"]);
  } finally {
    vi.useRealTimers();
  }
});

it("R2-New-P0: failed thread.create and unsent blank-page drafts stay recoverable in shared blank draft bucket", async () => {
  let rejectCreate1!: (err: unknown) => void;
  let rejectCreate2!: (err: unknown) => void;
  const { replies } = await mount(false, undefined, ["t1"], {
    "inbox.list": [],
    "thread.subscribe": [{
      thread_id: "t1", turn_id: "turn-0", item_id: null, seq: 1,
      event_kind: "turn_completed", payload: { final_text: "Ready" }, created_at_ms: 10,
    }],
  });

  // Case 1: Unsent draft A on blank page -> switch to t1 -> click 新建对话 -> A is still there
  typeIn("消息", "Unsent blank A");
  await click("Codex · t1");
  await click("新建对话");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Unsent blank A");

  // Case 2: Send A from blank page -> switch to t1 -> thread.create fails -> click 新建对话 -> A recovered
  replies["thread.create"] = () => new Promise(resolve => { rejectCreate1 = resolve; });
  typeIn("消息", "Failed create A");
  await click("发送");
  await click("Codex · t1");
  await act(async () => { rejectCreate1(new Error("create offline")); });
  await click("新建对话");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Failed create A");

  // Case 3: Send A2 -> switch to t1 -> click 新建对话 & type C -> thread.create fails -> merged as "A2\n\nC"
  replies["thread.create"] = () => new Promise(resolve => { rejectCreate2 = resolve; });
  typeIn("消息", "Failed create A2");
  await click("发送");
  await click("Codex · t1");
  await click("新建对话");
  typeIn("消息", "New draft C");
  await act(async () => { rejectCreate2(new Error("create timeout")); });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Failed create A2\n\nNew draft C");
});

it("R2-P1-1: late thread.create does not steal focus or draft C after closing last tab or navigating to Hosts", async () => {
  let resolveCreate1!: (value: unknown) => void;
  let resolveCreate2!: (value: unknown) => void;
  const { calls, replies } = await mount(false, undefined, ["t1"], {
    "inbox.list": [],
    "thread.subscribe": ({ thread_id }: { thread_id: string }) => [{
      thread_id, turn_id: "turn-0", item_id: null, seq: 1,
      event_kind: "turn_completed", payload: { final_text: "Ready " + thread_id }, created_at_ms: 10,
    }],
  });

  // Scenario A: blank page sends A -> switch to t1 -> close last tab t1 (back to blank page) -> type C -> late create resolves
  replies["thread.create"] = () => new Promise(resolve => { resolveCreate1 = resolve; });
  replies["thread.prompt"] = "turn-a";
  typeIn("消息", "Prompt A");
  await click("发送");
  await click("Codex · t1");
  await click("关闭 Chat Worker · Codex · t1");
  typeIn("消息", "Draft C after close");

  await act(async () => {
    resolveCreate1({ thread_id: "new-after-close", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example" });
  });
  // Must remain on blank page with Draft C untouched and no leaked subscription to new-after-close
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Draft C after close");
  expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "new-after-close")).toBe(false);

  // Scenario B: blank page sends B -> navigate to Hosts ("网格主机") -> late create resolves
  replies["thread.create"] = () => new Promise(resolve => { resolveCreate2 = resolve; });
  replies["thread.prompt"] = "turn-b";
  typeIn("消息", "Prompt B");
  await click("发送");
  await click("网格主机");

  await act(async () => {
    resolveCreate2({ thread_id: "new-while-hosts", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example" });
  });
  // Must stay on Hosts page (pressed) and NOT steal focus back to studio or subscribe leaked thread
  expect(screen.getByRole("button", { name: "网格主机" }).getAttribute("aria-pressed")).toBe("true");
  expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "new-while-hosts")).toBe(false);
});

it("R2-P1-2: locks newly created thread before activation through prompt in-flight and pre-turn_started window so follow-ups enqueue", async () => {
  vi.useFakeTimers();
  try {
    const baseTime = 1_701_100_000_000;
    vi.setSystemTime(baseTime);
    let resolveCreate!: (value: unknown) => void;
    let resolvePromptA!: (value: unknown) => void;
    const { calls, replies } = await mount(false, undefined, [], {
      "inbox.list": [],
      "thread.subscribe": [],
    });

    replies["thread.create"] = () => new Promise(resolve => { resolveCreate = resolve; });
    replies["thread.prompt"] = () => new Promise(resolve => { resolvePromptA = resolve; });
    replies["thread.queue_enqueue"] = ({ thread_id, text, frozen_config }: { thread_id: string; text: string; frozen_config: unknown }) => ({
      item: {
        queue_id: "q-" + text, thread_id, position: 1, text, frozen_config,
        attachments: [], status: "queued", created_at_ms: Date.now(), updated_at_ms: Date.now(),
      },
    });

    // Submit A from blank page
    typeIn("消息", "First A");
    await click("发送");

    // thread.create resolves -> activates new-locked while thread.prompt(new-locked, A) is still pending
    await act(async () => {
      resolveCreate({ thread_id: "new-locked", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example" });
    });
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(1);

    // Advance 6s, then user submits B on new-locked while A's prompt is still in flight
    act(() => { vi.advanceTimersByTime(6_000); });
    typeIn("消息", "Follow-up B");
    const queueBtn1 = screen.getByRole("button", { name: "加入队列" });
    await act(async () => { fireEvent.click(queueBtn1); });
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(1);
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(1);

    // A's thread.prompt resolves, but turn_started has NOT arrived yet -> still locked to enqueue & clock continues from A
    await act(async () => { resolvePromptA("turn-a"); });
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(screen.getByText("11s")).toBeTruthy();

    typeIn("消息", "Follow-up C");
    const queueBtn2 = screen.getByRole("button", { name: "加入队列" });
    await act(async () => { fireEvent.click(queueBtn2); });
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(1);
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(2);
    expect(screen.getByText("11s")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("R2-P1-3: clears draft on enqueue immediately so A failure + B enqueue success leaves only A, and dual failure restores A then B then C", async () => {
  let rejectPromptA!: (err: unknown) => void;
  let resolveEnqueueB!: (value: unknown) => void;
  const qB = {
    queue_id: "q-b-1", thread_id: "t1", position: 1, text: "Queued B",
    frozen_config: { agent_slot: "codex", permission_mode: "ask" },
    attachments: [], status: "queued", created_at_ms: 100, updated_at_ms: 100,
  };
  const { replies } = await mount(false, undefined, ["t1"], {
    "inbox.list": [],
    "thread.subscribe": [{
      thread_id: "t1", turn_id: "turn-0", item_id: null, seq: 1,
      event_kind: "turn_completed", payload: { final_text: "Ready" }, created_at_ms: 10,
    }],
  });

  await click("Codex · t1");
  replies["thread.prompt"] = () => new Promise(resolve => { rejectPromptA = resolve; });
  replies["thread.queue_enqueue"] = () => new Promise(resolve => { resolveEnqueueB = resolve; });

  // A in flight -> enqueue B -> close tab -> A fails first -> B succeeds -> reopen t1
  typeIn("消息", "Prompt A");
  await click("发送");
  typeIn("消息", "Queued B");
  await click("加入队列");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");

  await click("关闭 Chat Worker · Codex · t1");
  await act(async () => { rejectPromptA(new Error("A failed")); });
  replies["thread.queue_list"] = { items: [qB] };
  await act(async () => { resolveEnqueueB({ item: qB }); });

  await click("Codex · t1");
  // Queue has B; composer MUST contain only "Prompt A", NOT duplicated "Prompt A\n\nQueued B"
  expect(screen.getByText("Queued B")).toBeTruthy();
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Prompt A");

  // Dual failure: A2 fails first, B2 enqueue also fails after user typed C -> ordered "Prompt A2\n\nQueued B2\n\nTyped C"
  let rejectPromptA2!: (err: unknown) => void;
  let rejectEnqueueB2!: (err: unknown) => void;
  replies["thread.prompt"] = () => new Promise(resolve => { rejectPromptA2 = resolve; });
  replies["thread.queue_enqueue"] = () => new Promise(resolve => { rejectEnqueueB2 = resolve; });
  typeIn("消息", "Prompt A2");
  await click("发送");
  typeIn("消息", "Queued B2");
  await click("加入队列");
  typeIn("消息", "Typed C");

  await act(async () => { rejectPromptA2(new Error("A2 failed")); });
  await act(async () => { rejectEnqueueB2(new Error("B2 failed")); });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Prompt A2\n\nQueued B2\n\nTyped C");
});

it("R2-P1-9: negative server clock skew (-60s) does not jump local stopwatch from 11s to 1m 11s on second turn event", async () => {
  vi.useFakeTimers();
  try {
    const clientNow = 1_701_200_000_000;
    vi.setSystemTime(clientNow);

    const { replies, push } = await mount(false, undefined, ["t1"], {
      "inbox.list": [],
      "thread.subscribe": [{
        thread_id: "t1", turn_id: "turn-0", item_id: null, seq: 1,
        event_kind: "turn_completed", payload: { final_text: "Prior" },
        created_at_ms: clientNow - 120_000,
      }],
    });

    await click("Codex · t1");
    replies["thread.prompt"] = "turn-neg";
    typeIn("消息", "Run negative skewed turn");
    await click("发送");

    // Advance 11s locally -> displays 11s
    act(() => { vi.advanceTimersByTime(11_000); });
    expect(screen.getByText("11s")).toBeTruthy();

    // Server clock is 60s BEHIND browser: turn_started then user_message arrive for same turn
    push("event.thread_event", {
      event: {
        thread_id: "t1", turn_id: "turn-neg", item_id: null, seq: 2,
        event_kind: "turn_started", payload: { started_at_ms: clientNow - 60_000 },
        created_at_ms: clientNow - 60_000,
      },
    });
    expect(screen.getByText("11s")).toBeTruthy();

    push("event.thread_event", {
      event: {
        thread_id: "t1", turn_id: "turn-neg", item_id: null, seq: 3,
        event_kind: "user_message", payload: { text: "Run negative skewed turn" },
        created_at_ms: clientNow - 59_900,
      },
    });
    // MUST stay at 11s and NEVER jump to 1m 11s!
    expect(screen.getByText("11s")).toBeTruthy();
    expect(screen.queryByText(/1m 11s/)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("R3-P0a: switching target node from an empty thread preserves blank draft A and safely merges non-empty thread drafts", async () => {
  await mount(false, undefined, ["t1"], {
    ...remoteReplies,
    "inbox.list": [],
    "thread.subscribe": [{
      thread_id: "t1", turn_id: "turn-0", item_id: null, seq: 1,
      event_kind: "turn_completed", payload: { final_text: "Ready" }, created_at_ms: 10,
    }],
  });

  // Path A: blank page has draft A -> switch to empty t1 -> switch target node -> blank & 新建对话 still show A
  typeIn("消息", "Blank draft A");
  await click("Codex · t1");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /^目标设备/ }));
  });
  await act(async () => {
    fireEvent.click(within(screen.getByRole("menu", { name: "选择运行设备" })).getByRole("menuitemradio", { name: /DevBox/ }));
  });
  expect(screen.getByRole("button", { name: /^目标设备/ }).getAttribute("data-node-id")).toBe("remote");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Blank draft A");

  await click("新建对话");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Blank draft A");

  // Safe migration from non-empty active thread t1 merges with existing blank bucket instead of clobbering it
  await click("Codex · t1");
  typeIn("消息", "Thread draft D");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /^目标设备/ }));
  });
  await act(async () => {
    fireEvent.click(within(screen.getByRole("menu", { name: "选择运行设备" })).getByRole("menuitemradio", { name: /DevBox/ }));
  });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Blank draft A\n\nThread draft D");
  await click("Codex · t1");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
});

it("R3-P0b: switching target node while pending thread.create fails keeps both returned draft A and newly typed draft C", async () => {
  let rejectCreate!: (err: unknown) => void;
  let resolveLoadNode!: (node: NodeSettingsSnapshot) => void;
  const { replies } = await mount(false, undefined, ["t1"], {
    ...remoteReplies,
    "inbox.list": [],
    "thread.subscribe": [{
      thread_id: "t1", turn_id: "turn-0", item_id: null, seq: 1,
      event_kind: "turn_completed", payload: { final_text: "Ready" }, created_at_ms: 10,
    }],
  });

  // Path B: send A from blank page (thread.create pending) -> type C -> switch node (loadNode pending)
  // -> thread.create fails while loadNode is awaiting (prev[""] becomes "Failed A\n\nTyped C")
  // -> loadNode settles -> MUST retain both A and C without overwriting with stale "Typed C"
  replies["thread.create"] = () => new Promise(resolve => { rejectCreate = resolve; });

  typeIn("消息", "Failed A");
  await click("发送");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
  typeIn("消息", "Typed C");

  replies["node.settings_get"] = () => new Promise(resolve => { resolveLoadNode = resolve; });
  fireEvent.click(screen.getByRole("button", { name: /^目标设备/ }));
  fireEvent.click(within(screen.getByRole("menu", { name: "选择运行设备" })).getByRole("menuitemradio", { name: /DevBox/ }));

  await act(async () => {
    rejectCreate(new Error("create failed during loadNode"));
  });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Failed A\n\nTyped C");

  await act(async () => {
    resolveLoadNode(remote);
  });
  expect(screen.getByRole("button", { name: /^目标设备/ }).getAttribute("data-node-id")).toBe("remote");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Failed A\n\nTyped C");
});

it("R3-P1: holds source blank lock until selectThread settles so concurrent submit B during slow initial subscribe never creates a duplicate thread", async () => {
  let resolveCreateA!: (value: unknown) => void;
  let resolveSubscribeA!: (value: unknown) => void;
  let resolvePromptA!: (value: unknown) => void;
  const { calls, replies } = await mount(false, undefined, ["t1"], {
    "inbox.list": [],
    "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
      if (thread_id === "new-slow") {
        return new Promise(resolve => { resolveSubscribeA = resolve; });
      }
      if (thread_id === "new-abandoned") {
        return new Promise(resolve => { resolveSubscribeA = resolve; });
      }
      return [{
        thread_id, turn_id: "turn-0", item_id: null, seq: 1,
        event_kind: "turn_completed", payload: { final_text: "Ready " + thread_id }, created_at_ms: 10,
      }];
    },
  });

  replies["thread.create"] = () => new Promise(resolve => { resolveCreateA = resolve; });
  replies["thread.prompt"] = () => new Promise(resolve => { resolvePromptA = resolve; });
  replies["thread.queue_enqueue"] = ({ thread_id, text, frozen_config }: { thread_id: string; text: string; frozen_config: unknown }) => ({
    item: {
      queue_id: "q-" + text, thread_id, position: 1, text, frozen_config,
      attachments: [], status: "queued", created_at_ms: Date.now(), updated_at_ms: Date.now(),
    },
  });

  // 1. Submit A from blank page -> thread.create resolves, but initial thread.subscribe("new-slow") is still pending
  typeIn("消息", "Prompt A");
  await click("发送");
  expect(calls.filter(c => c.method === "thread.create")).toHaveLength(1);

  await act(async () => {
    resolveCreateA({ thread_id: "new-slow", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example" });
  });
  expect(calls.filter(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "new-slow")).toHaveLength(1);

  // UI is still on blank page while selectThread awaits subscribe -> user types B and clicks 发送
  typeIn("消息", "Prompt B");
  await click("发送");

  // MUST NOT trigger a second thread.create, MUST keep B intact, and MUST NOT cause duplicate thread / unsubscribe race
  expect(calls.filter(c => c.method === "thread.create")).toHaveLength(1);
  expect(screen.getByRole("alert").textContent).toContain("当前对话正在发送中");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Prompt B");

  // 2. Now initial subscribe resolves -> activates new-slow, migrates B, and keeps new-slow locked while prompt A is in flight
  await act(async () => {
    resolveSubscribeA([]);
  });
  expect(calls.filter(c => c.method === "thread.create")).toHaveLength(1);
  expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(1);
  expect(calls.findLast(c => c.method === "thread.prompt")).toEqual({
    method: "thread.prompt",
    params: { thread_id: "new-slow", text: "Prompt A" },
  });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Prompt B");

  // Submitting B now on activated new-slow enqueues into new-slow instead of sending a 2nd prompt or creating a 2nd thread
  await click("加入队列");
  expect(calls.filter(c => c.method === "thread.create")).toHaveLength(1);
  expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(1);
  expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(1);

  await act(async () => { resolvePromptA("turn-a"); });

  // 3. Navigating away during slow subscribe abandons activation, unsubscribes, and releases blank source lock cleanly
  let resolveCreate2!: (value: unknown) => void;
  replies["thread.create"] = () => new Promise(resolve => { resolveCreate2 = resolve; });
  replies["thread.prompt"] = "turn-abandoned";
  await click("新建对话");
  typeIn("消息", "Prompt C");
  await click("发送");
  await act(async () => {
    resolveCreate2({ thread_id: "new-abandoned", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example" });
  });
  await click("Codex · t1");
  await act(async () => { resolveSubscribeA([]); });
  expect(calls).toContainEqual({ method: "thread.unsubscribe", params: { thread_id: "new-abandoned" } });

  // Blank lock was released after abandoned selectThread settled -> user can start a new chat normally
  replies["thread.create"] = { thread_id: "new-ok", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example" };
  replies["thread.prompt"] = "turn-ok";
  await click("新建对话");
  typeIn("消息", "Prompt D");
  await click("发送");
  expect(calls.filter(c => c.method === "thread.create")).toHaveLength(3);
  expect(calls.findLast(c => c.method === "thread.prompt")).toEqual({
    method: "thread.prompt",
    params: { thread_id: "new-ok", text: "Prompt D" },
  });
});

it("never calls retired bot/group/takeover/proposal RPCs, filters legacy bot_home threads, and ignores board/proposal inbox alerts", async () => {
  const { calls, push } = await mount(false, undefined, [], {
    "thread.list": [
      {
        thread_id: "t-work",
        thread_kind: "direct",
        bot_id: null,
        adapter: { slot: "codex" },
        origin_node_id: "local",
        workspace_path: "/example",
      },
      {
        thread_id: "t-bot",
        thread_kind: "bot_home",
        bot_id: "editor",
        adapter: { slot: "codex" },
        origin_node_id: "local",
        workspace_path: "/work",
      },
    ],
    "inbox.list": [],
    "thread.subscribe": [],
  });

  // No retired Bot / Group / Takeover / Proposal RPCs are ever invoked on startup
  const methods = calls.map(c => c.method);
  for (const method of methods) {
    expect(method).not.toMatch(/^(bot|group|takeover|board)\./);
    expect(method).not.toMatch(/^inbox\..*proposal/);
  }

  // Only normal workspace thread is rendered; legacy bot_home thread is filtered out
  expect(screen.getByRole("button", { name: "Codex · t-work" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Codex · t-bot" })).toBeNull();

  // Pushed legacy board alerts and bot proposals do NOT inflate Inbox unread count or render board cards
  await act(async () => {
    push("event.inbox_item", {
      kind: "loop_halted",
      issue_id: "iss-legacy-1",
      project_id: "proj-1",
      title: "Legacy Halted Issue",
      auto_retry_count: 3,
      reason: "old loop",
      created_at_ms: 1,
    });
    push("event.inbox_item", {
      kind: "review_ready",
      issue_id: "iss-legacy-2",
      project_id: "proj-1",
      title: "Legacy Review Issue",
      verify_receipt: null,
      created_at_ms: 2,
    });
    push("event.inbox_item", {
      kind: "bot_draft_confirm",
      proposal_id: "p-legacy",
      proposer_bot_id: null,
      thread_id: "t-workspace",
      created_at_ms: 3,
      draft: {
        name: "Editor",
        host_node_id: "local",
        default_profile: "default",
        soul_md: "Review",
        bindings: [{ node_id: "local", local_path: "/work" }],
        memory_seed: [],
      },
    });
  });

  const inboxBtn = screen.getByRole("button", { name: "审批" });
  expect(inboxBtn.textContent).not.toMatch(/\d/);
  await click("审批");
  expect(screen.queryByText("Legacy Halted Issue")).toBeNull();
  expect(screen.queryByText("Legacy Review Issue")).toBeNull();
  expect(screen.queryByText("创建 Bot · Editor")).toBeNull();
  expect(screen.getByText("当前没有待处理的权限请求")).toBeTruthy();
});

it("Orca keeps the live composer and tab through approvals, hosts, settings and Escape", async () => {
  const { calls } = await mount(false, undefined, ["t"], { "thread.subscribe": [] });
  await click("Codex · t");
  typeIn("消息", "保留现场");
  const composer = screen.getByLabelText("消息");
  const tabs = screen.getByRole("navigation", { name: "会话标签" });
  expect(document.querySelector("header.topbar")?.contains(tabs)).toBe(true);
  expect(screen.queryByLabelText("终端抽屉")).toBeNull();
  expect(screen.queryByRole("tab", { name: "Git 更改" })).toBeNull();
  await click("审批");
  expect(screen.getByLabelText("消息")).toBe(composer);
  expect(screen.getByRole("navigation", { name: "会话标签" })).toBe(tabs);
  typeIn("拒绝理由 r1", "先检查");
  await click("回到原会话 · Read");
  expect(document.activeElement?.closest(".approval-bar")).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "当前会话待审批" })).getByDisplayValue("先检查")).toBeTruthy();
  await click("工作区");
  expect(screen.getByLabelText("消息")).toBe(composer);
  for (const page of ["网格主机", "设备设置"]) {
    await click(page);
    expect(document.querySelector(".sidebar-shell")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "会话标签" })).toBeNull();
    if (page === "网格主机") fireEvent.keyDown(window, { key: "Escape" });
    else await click("工作区");
    expect(screen.getByRole("button", { name: "Codex · t" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByDisplayValue("保留现场")).toBe(composer);
  }
  expect(calls.filter(c => c.method === "thread.subscribe").map(c => c.params)).toEqual([expect.objectContaining({ thread_id: "t" })]);
  await click("查看 Diff");
  expect(screen.getByRole("tab", { name: "Git 更改" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByRole("separator", { name: "调整检查器宽度" }).getAttribute("aria-valuenow")).toBe("360");
});

it("Orca resolves another session's request in place and jumps to a specific pending request", async () => {
  const allow = { ...request, thread_id: "t2", tool_name: "Read other", options: ["allow_once", "allow_always", "reject_once"] };
  const edit = { ...request, request_id: "r2", thread_id: "t2", tool_name: "Edit other" };
  const { calls, replies } = await mount(false, undefined, ["t1", "t2"], {
    "inbox.list": [allow, edit], "thread.subscribe": [],
  });
  await click("Codex · t1");
  typeIn("消息", "保留 t1");
  await click("审批");
  const panel = within(screen.getByRole("region", { name: "跨会话审批" }));
  typeIn("拒绝理由 r2", "保护文件");
  await click("回到原会话 · Edit other");
  const bar = within(screen.getByRole("region", { name: "当前会话待审批" }));
  expect(bar.getByLabelText("审批拒绝理由 r2")).toBe(document.activeElement);
  expect(bar.getByDisplayValue("保护文件")).toBeTruthy();
  await click("Codex · t1");
  replies["inbox.list"] = [edit];
  await act(async () => { fireEvent.click(panel.getAllByRole("button", { name: "始终允许" })[0]!); });
  expect(calls).toContainEqual({ method: "inbox.resolve_permission", params: {
    target_node_id: "local", request_id: "r1", decision: "allow_always",
  } });
  expect(screen.getByDisplayValue("保留 t1")).toBeTruthy();
  fireEvent.click(panel.getByRole("button", { name: "全部" }));
  expect(panel.getByText("Read other").closest("article")?.textContent).toContain("始终允许");
  fireEvent.click(panel.getByRole("button", { name: "待处理" }));
  expect(panel.queryByText("Read other")).toBeNull();
  expect(panel.getByDisplayValue("保护文件")).toBeTruthy();
});

it("Orca guards a replaced approval at the end of a non-empty list for 400ms", async () => {
  const second = { ...request, request_id: "r2" };
  const { calls, push, replies } = await mount(false, undefined, ["t"], { "inbox.list": [request, second] });
  await click("审批");
  vi.useFakeTimers();
  replies["inbox.list"] = [request];
  const action = (name: string) => screen.getAllByRole("button", { name })[1] as HTMLButtonElement;
  await act(async () => { fireEvent.click(action("允许一次")); });
  push("event.permission_requested", { ...request, request_id: "r3" });
  act(() => vi.advanceTimersByTime(399));
  expect(action("允许一次").disabled).toBe(true);
  expect(action("中止本轮").disabled).toBe(true);
  fireEvent.click(action("允许一次"));
  expect(calls.filter(c => c.method === "inbox.resolve_permission")).toHaveLength(1);
  act(() => vi.advanceTimersByTime(1));
  expect(action("允许一次").disabled).toBe(false);
  expect(action("中止本轮").disabled).toBe(false);
});

it("Orca skips the current tab on both sides of a closed history entry", async () => {
  await mount(false, undefined, ["x", "a", "b", "y"], { "thread.subscribe": [] });
  for (const id of ["x", "a", "b", "a", "y"]) await click("Codex · " + id);
  await click("关闭 Codex · b");
  for (const [direction, expected] of [["后退", "a"], ["后退", "x"], ["前进", "a"], ["前进", "y"]] as const) {
    await click(direction);
    expect(screen.getByRole("button", { name: "Codex · " + expected }).getAttribute("aria-pressed")).toBe("true");
  }
});

it("Orca keeps approval errors visible inside a compact sheet with the draft intact", async () => {
  await mount(true, undefined, ["t"], { "inbox.resolve_permission": new Error("审批失败") });
  await click("审批");
  typeIn("拒绝理由 r1", "等确认");
  await click("拒绝并继续");
  const panel = within(screen.getByRole("region", { name: "跨会话审批" }));
  expect(panel.getByRole("alert").textContent).toContain("审批失败");
  expect(panel.getByDisplayValue("等确认")).toBeTruthy();
});

it("Orca surfaces approval errors in zen mode after hiding Diff", async () => {
  await mount(false, undefined, ["t"], { "thread.subscribe": [], "inbox.resolve_permission": new Error("审批失败") });
  await click("Codex · t");
  await click("查看 Diff");
  await click("禅模式");
  await click("允许一次");
  expect(screen.getByRole("alert").textContent).toContain("审批失败");
});

it("opens the manual picker from Composer even with a live TUI and keeps its xterm attached", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const [{ calls }] = await Promise.all([mount(false, undefined, [], {
    "pty.spawn": tui, "pty.attach": { ...tui, snapshot_base64: "" },
  }), import("../src/TerminalSession")]);
  await click("Pi TUI");
  await waitFor(() => expect(calls).toContainEqual({ method: "pty.attach",
    params: { pty_id: "p", target_node_id: "local", last_byte_offset: 0 } }));
  await click("新建标签页");
  fireEvent.click(screen.getByRole("menuitem", { name: "新建 Agent 对话" }));
  await click("向右拆分");
  typeIn("消息", "保留草稿");
  await click("选择终端或 TUI Agent");
  const dialog = screen.getByRole("dialog", { name: "选择终端或 TUI Agent" });
  expect(within(dialog).getByRole("button", { name: "普通终端 (Shell)" })).toBeTruthy();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.getByDisplayValue("保留草稿")).toBeTruthy();
  expect(screen.getByLabelText("向右拆分").getAttribute("aria-pressed")).toBe("true");
  expect(calls.filter(c => ["pty.spawn", "pty.attach", "pty.detach"].includes(c.method)).map(c => c.method))
    .toEqual(["pty.spawn", "pty.attach"]);
});

const parent = { parent_thread_id: "t", target_node_id: "local" };
const update = { parent_thread_id: "t", origin_node_id: "local" };
const gate: WorkerGate = {
  node_id: "remote", adapter: { slot: "codex" }, request_id: "q1", content_id: "content-1",
  dispatch_id: "d1", run_id: "r1", kind: "question", requires_human: true, request_version: 1,
  action: "选择环境", impact: "测试环境", summary: "使用哪个分区？", options: [], expires_at_ms: 4_000_000_000_000,
};
const task: OrchestrationTask = {
  parent_thread_id: "t", task_id: "build", dispatch_id: "d1", run_id: "r1", node_id: "remote",
  adapter: { slot: "codex" }, target_mount_id: "mnt", deps: ["setup"], status: "dispatched",
  reachability: "reachable", reason: null, attempt: 1, failure_streak: 0, circuit_broken: false,
  summary: "已检查依赖", delivery_mode: "keep_worktree", delivery: null, previous_deliveries: [],
  pending_gate: null, last_answer: null,
};

function panelData(...tasks: OrchestrationTask[]): OrchestratorSnapshot {
  return { parent_thread_id: "t", hold: false, tasks, runs: tasks.map(t => ({
    run_id: t.run_id, thread_id: t.dispatch_id, parent_thread_id: t.parent_thread_id, adapter: t.adapter,
    node_id: t.node_id, depth: 1, profile_id: null, status: "running", report: null, workspace_path: null,
    pending_question: null, created_at_ms: 1, updated_at_ms: 2,
  })) };
}

async function openChecks() {
  await click("切换检查器");
  await mindTab("检查项与子任务");
}

async function mountParent(data: OrchestratorSnapshot) {
  const result = await mount(false, undefined, [], {
    ...remoteReplies, "inbox.list": [], "thread.subscribe": [], "orchestrator.tasks_list": data,
    "thread.list": ["t", "other"].map(thread_id => ({
      thread_id, origin_node_id: "local", thread_kind: "direct", adapter: { slot: "codex" }, workspace_path: "/example",
    })),
  });
  await click("Codex · t");
  await openChecks();
  return result;
}

const expandPanel = () => fireEvent.click(screen.getByRole("button", { name: /^子任务 / }));

it("shows only tasks or Hold, projects delivery and liveness, and targets the parent for writes", async () => {
  const { calls, push, replies } = await mountParent(panelData());
  expect(screen.queryByRole("region", { name: "子任务" })).toBeNull();
  expect(calls).toContainEqual({ method: "orchestrator.tasks_list", params: parent });
  const delivery: WorkerDelivery = {
    exec_node_id: "remote", run_id: "r1", mount_id: "mnt", branch: "work/one", retained: true,
    worktree_path_ref: "tree-one", baseline_sha: null, commit_sha: null, verified: false, omitted: [], artifact: null,
  };
  const data = panelData({ ...task, delivery },
    { ...task, task_id: "diff", run_id: "r2", dispatch_id: "d2", reachability: "unverifiable", delivery_mode: "patch",
      delivery: { ...delivery, run_id: "r2", baseline_sha: "base-2", omitted: [{ path: "large.bin", reason: "size" }],
        artifact: { artifact_id: "art-2", issue_id: null, thread_id: "t", origin_node_id: "remote", file_name: "diff.patch",
          mime_type: "text/plain", byte_size: 14, sha256_hex: "a".repeat(64), created_at_ms: 9 } } },
    { ...task, task_id: "save", run_id: "r3", dispatch_id: "d3", status: "failed", circuit_broken: true, delivery_mode: "commit",
      delivery: { ...delivery, run_id: "r3", baseline_sha: "base-3", commit_sha: "sha-3", verified: true } },
    { ...task, task_id: "lost", run_id: "r4", dispatch_id: "d4", reachability: "unreachable" });
  replies["orchestrator.tasks_list"] = data;
  await act(async () => push("event.orchestrator_updated", update));
  expandPanel();
  const panel = screen.getByRole("region", { name: "子任务" });
  for (const s of ["DevBox", "Codex", "setup", "dispatched", "running", "circuit_broken", "无法核实", "unreachable",
    "已检查依赖", "keep_worktree", "work/one", "mnt", "tree-one", "patch", "base-2", "art-2", "未通过校验",
    "large.bin", "commit", "base-3", "sha-3"]) expect(panel.textContent).toContain(s);
  for (const label of ["取消 diff", "取消 lost"]) expect(screen.getByRole<HTMLButtonElement>("button", { name: label }).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "取消 save" })).toBeNull();
  replies["orchestrator.hold_set"] = replies["orchestrator.tasks_list"] = { ...data, hold: true };
  await click("急停");
  expect(calls).toContainEqual({ method: "orchestrator.hold_set", params: { ...parent, hold: true } });
  expandPanel();
  expect(calls.filter(c => c.method === "orchestrator.hold_set")).toHaveLength(1);
  expandPanel();
  replies["orchestrator.task_cancel"] = { cancelled: true };
  replies["orchestrator.tasks_list"] = { ...panelData(), hold: true };
  await click("取消 build");
  expect(calls).toContainEqual({ method: "orchestrator.task_cancel", params: { ...parent, dispatch_id: "d1", run_id: "r1" } });
  replies["orchestrator.hold_set"] = replies["orchestrator.tasks_list"] = panelData();
  await click("恢复");
  expect(calls).toContainEqual({ method: "orchestrator.hold_set", params: { ...parent, hold: false } });
  expect(screen.queryByRole("region", { name: "子任务" })).toBeNull();
});

it("isolates Ask drafts by content and submits an exact answer or a single permission decision", async () => {
  const { calls, push, replies } = await mountParent(panelData({ ...task, pending_gate: gate }));
  expect(screen.getByText("1 待决策")).toBeTruthy();
  expandPanel();
  expect(screen.getByText("业务提问")).toBeTruthy();
  typeIn("答复", "旧答案");
  await act(async () => push("event.orchestrator_updated", update));
  expect(screen.getByLabelText<HTMLTextAreaElement>("答复").value).toBe("旧答案");
  const replace = async (card: WorkerGate) => {
    replies["orchestrator.tasks_list"] = panelData({ ...task, pending_gate: card });
    await act(async () => push("event.orchestrator_updated", update));
  };
  await replace({ ...gate, content_id: "content-2", summary: "更新后使用哪个分区？" });
  expect(screen.getByLabelText<HTMLTextAreaElement>("答复").value).toBe("");
  typeIn("答复", "东区");
  replies["orchestrator.gate_resolve"] = { resolved: true };
  await click("提交答复");
  const scope = { ...parent, run_id: "r1", dispatch_id: "d1", request_id: "q1" };
  expect(calls.findLast(c => c.method === "orchestrator.gate_resolve")?.params).toEqual({
    ...scope, content_id: "content-2", decision: "reply", reply: "东区",
  });
  await replace({ ...gate, content_id: "content-3", options: ["东", "西"] });
  expect(screen.queryByLabelText("答复")).toBeNull();
  fireEvent.click(screen.getByLabelText("西"));
  await click("提交答复");
  expect(calls.findLast(c => c.method === "orchestrator.gate_resolve")?.params).toEqual({
    ...scope, content_id: "content-3", decision: "reply", reply: "西",
  });
  await replace({ ...gate, content_id: "permission-1", kind: "permission", request_id: "approve",
    action: "写入配置", impact: "仅影响隔离分支", options: ["allow_once", "reject_once"] });
  expect(screen.getByText("权限审批")).toBeTruthy();
  expect(screen.getByText(/仅影响隔离分支/)).toBeTruthy();
  let finish!: (v: unknown) => void;
  replies["orchestrator.gate_resolve"] = new Promise(resolve => { finish = resolve; });
  await click("拒绝本次");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "允许本次" }).disabled).toBe(true);
  await click("拒绝本次");
  expect(calls.filter(c => c.method === "orchestrator.gate_resolve").slice(2)).toEqual([
    { method: "orchestrator.gate_resolve", params: {
      ...scope, request_id: "approve", content_id: "permission-1", decision: "reject_once",
    } },
  ]);
  replies["orchestrator.tasks_list"] = panelData({ ...task, last_answer: "reject_once" });
  await act(async () => finish({ resolved: true }));
  expect(screen.queryByText("权限审批")).toBeNull();
  expect(screen.getByText(/上次答复/).textContent).toContain("reject_once");
});

it.each([[409, "过期"], [403, "权限"], [404, "离线"]] as const)("shows %i and reconciles a failed decision", async (code, message) => {
  const { calls, replies } = await mountParent(panelData({ ...task, pending_gate: gate }));
  expandPanel();
  const panel = screen.getByRole("region", { name: "子任务" });
  panel.scrollTop = 300;
  typeIn("答复", "待核实");
  replies["orchestrator.gate_resolve"] = Object.assign(new Error("rejected"), { code });
  replies["orchestrator.tasks_list"] = panelData({ ...task, pending_gate: { ...gate, content_id: "new", summary: "新问题" } });
  await click("提交答复");
  expect(screen.getByRole("alert").textContent).toContain(message);
  expect(panel.scrollTop).toBe(0);
  expect(screen.getByText("新问题")).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("答复").value).toBe("");
  expect(calls.at(-1)).toEqual({ method: "orchestrator.tasks_list", params: parent });
});

it("ignores other origins, late reads after switching parents, and reconciles after reconnect", async () => {
  const { calls, replies, push, socket } = await mountParent(panelData(task));
  let stale!: (v: unknown) => void;
  replies["orchestrator.tasks_list"] = new Promise(resolve => { stale = resolve; });
  push("event.orchestrator_updated", { ...update, origin_node_id: "other" });
  push("event.orchestrator_updated", { ...update, parent_thread_id: "other" });
  expect(calls.filter(c => c.method === "orchestrator.tasks_list")).toEqual([{ method: "orchestrator.tasks_list", params: parent }]);
  push("event.orchestrator_updated", update);
  replies["orchestrator.tasks_list"] = { ...panelData(), parent_thread_id: "other" };
  await click("Codex · other");
  await act(async () => stale(panelData({ ...task, pending_gate: gate })));
  expect(screen.queryByRole("region", { name: "子任务" })).toBeNull();
  replies["orchestrator.tasks_list"] = { ...panelData(), parent_thread_id: "other", hold: true };
  vi.useFakeTimers();
  act(() => socket.onclose!());
  await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  vi.useRealTimers();
  expandPanel();
  expect(screen.getByRole("button", { name: "恢复" })).toBeTruthy();
  expect(calls.findLast(c => c.method === "orchestrator.tasks_list")?.params).toEqual({ ...parent, parent_thread_id: "other" });
});

it("routes a mounted parent to its owner and never replaces a newer gate with an older read", async () => {
  const thread_id = "chat_local_remote_t";
  const scope = { parent_thread_id: thread_id, target_node_id: "remote" };
  const card = { ...gate, node_id: "local", kind: "permission" as const, options: ["reject_once"] };
  const data = { ...panelData({ ...task, node_id: "local", parent_thread_id: thread_id, pending_gate: card }),
    parent_thread_id: thread_id };
  const { calls, replies, push } = await mount(false, undefined, [], {
    ...remoteReplies, "thread.subscribe": [], "inbox.list": [], "orchestrator.tasks_list": data,
    "thread.list": [{ thread_id, origin_node_id: "remote", thread_kind: "direct", adapter: { slot: "codex" }, workspace_path: "/example" }],
  });
  await click("Codex · chat_loc");
  await openChecks();
  expect(calls).toContainEqual({ method: "orchestrator.tasks_list", params: scope });
  expandPanel();
  expect(screen.queryByRole("button", { name: "允许本次" })).toBeNull();
  typeIn("理由草稿", "仅供核对");
  const notify = () => push("event.orchestrator_updated", { parent_thread_id: thread_id, origin_node_id: "remote" });
  let stale!: (data: unknown) => void;
  replies["orchestrator.tasks_list"] = new Promise(resolve => { stale = resolve; });
  notify();
  replies["orchestrator.tasks_list"] = { ...data, tasks: data.tasks.map(t => ({
    ...t, pending_gate: { ...card, summary: "再次确认", content_id: "replaced" },
  })) };
  await act(async () => notify());
  await act(async () => stale(data));
  expect(screen.getByText("再次确认")).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("理由草稿").value).toBe("");
  typeIn("理由草稿", "保留在本机");
  replies["orchestrator.gate_resolve"] = { resolved: false };
  await click("拒绝本次");
  expect(calls.findLast(c => c.method === "orchestrator.gate_resolve")?.params).toEqual({
    ...scope, dispatch_id: "d1", run_id: "r1", request_id: "q1", content_id: "replaced", decision: "reject_once",
  });
  expect(screen.getByRole("alert").textContent).toContain("未能确认");
  expect(screen.getByText("再次确认")).toBeTruthy();
  replies["orchestrator.tasks_list"] = Object.assign(new Error("denied"), { code: 403 });
  await act(async () => notify());
  expect(screen.queryByText("再次确认")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("权限");
});

it("locks offline controls, restores the latest parent on reconnect and opens only the known execution device", async () => {
  const { socket, replies, calls } = await mountParent(panelData({ ...task, pending_gate: gate }));
  expandPanel();
  typeIn("答复", "草稿");
  vi.useFakeTimers();
  act(() => socket.onclose!());
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "提交答复" }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "取消 build" }).disabled).toBe(true);
  expect(screen.getByText(/宿主离线/)).toBeTruthy();
  replies["orchestrator.tasks_list"] = panelData({ ...task, pending_gate: { ...gate, content_id: "fresh" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  vi.useRealTimers();
  expect(screen.getByLabelText<HTMLTextAreaElement>("答复").value).toBe("");
  expect(calls.some(c => c.method === "orchestrator.gate_resolve")).toBe(false);
  fireEvent.click(screen.getByText(/运行详情/));
  await click("查看设备 DevBox");
  expect(calls).toContainEqual({ method: "node.settings_get", params: { target_node_id: "remote" } });
  expect(screen.getByText("Worker Profiles")).toBeTruthy();
});

it("prevents cross-run answers and only offers cancellation for active tasks", async () => {
  const { replies, push, calls } = await mountParent(panelData({ ...task, pending_gate: gate }));
  expandPanel();
  typeIn("答复", "原任务的草稿");
  const next = { ...task, dispatch_id: "d2", run_id: "r2", task_id: "lint" };
  replies["orchestrator.tasks_list"] = panelData({ ...next, pending_gate: gate });
  await act(async () => push("event.orchestrator_updated", update));
  expect(screen.getByLabelText<HTMLTextAreaElement>("答复").value).toBe("");
  typeIn("答复", "与当前 Run 不匹配");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "提交答复" }).disabled).toBe(true);
  const list = (["blocked", "ready", "cancelled", "succeeded"] as const).map((status, i) => ({
    ...task, task_id: status, status, dispatch_id: "dispatch-" + i, run_id: "run-" + i,
  }));
  replies["orchestrator.tasks_list"] = panelData(...list);
  await act(async () => push("event.orchestrator_updated", update));
  for (const status of ["blocked", "ready"]) {
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "取消 " + status }).disabled).toBe(false);
  }
  for (const status of ["cancelled", "succeeded"]) {
    expect(screen.queryByRole("button", { name: "取消 " + status })).toBeNull();
  }
  expect(calls.filter(c => c.method === "orchestrator.gate_resolve")).toEqual([]);
});

it("keeps a focused draft while reconciling a notification and enforces the UTF-8 reply limit", async () => {
  const { replies, push } = await mountParent(panelData({ ...task, pending_gate: gate }));
  expandPanel();
  const answer = screen.getByLabelText<HTMLTextAreaElement>("答复");
  answer.focus();
  typeIn("答复", "答".repeat(2731));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "提交答复" }).disabled).toBe(true);
  let finish!: (value: unknown) => void;
  replies["orchestrator.tasks_list"] = new Promise(resolve => { finish = resolve; });
  push("event.orchestrator_updated", update);
  expect(answer.disabled).toBe(false);
  await act(async () => finish(panelData({ ...task, pending_gate: gate })));
  expect(document.activeElement).toBe(answer);
  typeIn("答复", "答".repeat(2730));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "提交答复" }).disabled).toBe(false);
});

it("cancels unstarted work on Hold at the parent and trusts its latest execution link evidence", async () => {
  const { calls, replies, push } = await mount(false, undefined, [], {
    ...remoteReplies, "hosts.list": { ...hosts, servers: [{ ...server, online: false }] },
    "thread.subscribe": [], "inbox.list": [],
    "thread.list": [{ thread_id: "t", origin_node_id: "local", thread_kind: "direct", adapter: { slot: "codex" } }],
    "orchestrator.tasks_list": { ...panelData({ ...task, status: "ready" }), hold: true },
    "orchestrator.task_cancel": { cancelled: true },
  });
  await click("Codex · t");
  await openChecks();
  expandPanel();
  replies["orchestrator.tasks_list"] = panelData({ ...task, reachability: "unreachable", pending_gate: gate });
  await click("取消 build");
  expect(calls).toContainEqual({ method: "orchestrator.task_cancel", params: { ...parent, dispatch_id: "d1", run_id: "r1" } });
  typeIn("答复", "确认");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "提交答复" }).disabled).toBe(true);
  replies["orchestrator.tasks_list"] = panelData({ ...task, pending_gate: gate });
  await act(async () => push("event.orchestrator_updated", update));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "提交答复" }).disabled).toBe(false);
});

it("recovers missed Mesh updates for an empty remote panel without a WebSocket reconnect", async () => {
  const thread_id = "chat_local_remote_mesh";
  const empty = { ...panelData(), parent_thread_id: thread_id };
  const { replies } = await mount(false, undefined, [], {
    ...remoteReplies, "thread.subscribe": [], "inbox.list": [], "orchestrator.tasks_list": empty,
    "thread.list": [{ thread_id, origin_node_id: "remote", thread_kind: "direct", adapter: { slot: "codex" } }],
  });
  vi.useFakeTimers();
  await click("Codex · chat_loc");
  await openChecks();
  expect(screen.queryByRole("region", { name: "子任务" })).toBeNull();
  replies["orchestrator.tasks_list"] = { ...empty, hold: true };
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(screen.getByRole("button", { name: "恢复" })).toBeTruthy();
  replies["orchestrator.tasks_list"] = Object.assign(new Error("offline"), { code: 404 });
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "恢复" }).disabled).toBe(true);
  replies["orchestrator.tasks_list"] = empty;
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(screen.queryByRole("region", { name: "子任务" })).toBeNull();
});

const bot = {
  bot_id: "bot-1", slug: "scribe", name: "Scribe", description: "校对", host_node_id: "remote",
  home_thread_id: "home-1", sleep_status: "awake", default_adapter: { slot: "codex" },
  default_model: "fast", default_effort: "low", deleted: false, last_hlc_key: "001",
  default_profile: "default", visible_nodes: [], last_active_at_ms: 1, soul_sha256: null, memory_sha256: null,
};
const offer = {
  kind: "bot_draft_confirm", proposal_id: "offer", thread_id: "", created_at_ms: 1, proposer_bot_id: null,
  draft: { name: "Reviewer", host_node_id: "local", default_profile: "default", soul_md: "Review",
    bindings: [{ node_id: "local", local_path: "/work" }], memory_seed: [] },
};
const botHome = { thread_id: "home-1", thread_kind: "bot_home", bot_id: bot.bot_id, origin_node_id: "remote",
  adapter: { slot: "codex" }, workspace_path: "/work" };
function mountBots(replies: Record<string, unknown> = {}, enabled = true) {
  return mount(false, undefined, [], {
    ...remoteReplies, "agent.capabilities_refresh": modelCatalog, "inbox.list": [], "thread.list": [botHome],
    "bot.list": [bot], "thread.subscribe": [], ...replies,
  }, enabled);
}

async function botMenu(name: string) {
  const row = screen.getByRole("button", { name: /打开对话 Scribe/ });
  if (name === "编辑设置") fireEvent.keyDown(row, { key: "F10", shiftKey: true });
  else fireEvent.contextMenu(row);
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name })));
}

it("Bots disabled ignores snapshots and pushes and isolates BotHome", async () => {
  const { calls, push } = await mountBots({}, false);
  push("event.bot_updated", bot);
  push("event.inbox_item", offer);
  push("event.proposal_updated", { item: offer, status: "pending" });
  fireEvent.focus(window);
  expect(screen.queryByRole("region", { name: "Bots 列表" })).toBeNull();
  expect(screen.queryByText(/Codex · home-1/)).toBeNull();
  await click("审批");
  expect(screen.queryByText(/创建 Bot · Reviewer/)).toBeNull();
  expect(calls.map(c => c.method)).not.toContain("bot.list");
  expect(calls.map(c => c.method)).not.toContain("inbox.list_proposals");
});

it.each(["local", "remote"])("Bots creates on %s with live model choices and opens only the new DM", async host => {
  const saved = { ...bot, bot_id: "bot-2", name: "Code Review", slug: "review", host_node_id: host, home_thread_id: "home-2" };
  const { calls } = await mountBots({ "bot.create": saved, "hosts.list": { ...hosts, servers: [
    server, { ...server, node_id: "offline", alias: "Lab", online: false }] } });
  const list = screen.getByRole("region", { name: "Bots 列表" });
  expect(list.textContent).toMatch(/Scribe.*@scribe.*DevBox.*在线.*活跃/);
  expect(screen.queryByText(/Codex · home-1/)).toBeNull();
  await click("新建 Bot");
  typeIn("名称", "Code Review");
  expect(screen.getByLabelText<HTMLInputElement>("@slug").value).toBe("code-review");
  typeIn("@slug", "review");
  typeIn("专长简介", "审查变更");
  typeIn("初始 SOUL.md", "# Review");
  expect(screen.getByRole<HTMLOptionElement>("option", { name: /Lab.*离线/ }).disabled).toBe(true);
  await act(async () => typeIn("宿主设备", host));
  const model = host === "local" ? "gpt-5" : "fast";
  const effort = host === "local" ? "high" : "low";
  expect(screen.getByLabelText("模型").textContent).toContain(model);
  typeIn("模型", model);
  typeIn("推理档位", effort);
  await click("创建 Bot");
  expect(calls).toContainEqual({ method: "bot.create", params: { target_node_id: host, name: "Code Review", slug: "review",
    description: "审查变更", adapter: { slot: "codex" }, model, effort, soul: "# Review" } });
  expect(calls).toContainEqual({ method: "thread.subscribe", params: { thread_id: "home-2", after_seq: 0 } });
  expect(screen.getByRole("heading", { name: "Code Review" })).toBeTruthy();
});

it("Bots replays remote DM, retries failed sends, streams and isolates consult replies", async () => {
  const receipt = { bot_id: "bot-1", host_node_id: "remote", accepted: true, turn_id: "turn", thread_id: "home-1" };
  const delta = { thread_id: "home-1", turn_id: "prev", seq: 1, item_id: null, event_kind: "assistant_delta",
    payload: { text: "旧消息" }, created_at_ms: 1 };
  const { calls, replies, push } = await mountBots({ "bot.send": new Error("Host unavailable"),
    "thread.subscribe": [delta] });
  await click("打开对话 Scribe");
  expect(screen.getByText("旧消息")).toBeTruthy();
  typeIn("消息", "Hello");
  await click("发送");
  expect(screen.getByText(/Host unavailable/)).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("消息").value).toBe("Hello");
  replies["bot.send"] = receipt;
  await click("发送");
  expect(calls).toContainEqual({ method: "bot.send", params: { bot: "bot-1", text: "Hello", mode: "send",
    request_id: expect.stringMatching(/^[\da-f-]{36}$/) } });
  push("event.thread_event", { event: { ...delta, turn_id: "turn", seq: 2, payload: { text: "已收到" } } });
  push("event.thread_event", { event: { ...delta, turn_id: "turn", seq: 3, event_kind: "turn_completed", payload: {} } });
  expect(screen.getByText("已收到")).toBeTruthy();
  await click("只读咨询");
  expect(screen.queryByText("已收到")).toBeNull();
  replies["bot.send"] = { ...receipt, thread_id: "consult-2" };
  replies["thread.subscribe"] = [{ ...delta, thread_id: "consult-2", turn_id: "turn", payload: { text: "咨询结果" } }];
  typeIn("消息", "只读问题");
  await click("发送");
  expect(calls).toContainEqual({ method: "bot.send", params: { bot: "bot-1", text: "只读问题", mode: "consult",
    request_id: expect.any(String) } });
  expect(calls).toContainEqual({ method: "thread.subscribe", params: { thread_id: "consult-2", after_seq: 0 } });
  expect(screen.getByText("咨询结果")).toBeTruthy();
  replies["thread.subscribe"] = [];
  await click("私聊");
  expect(screen.queryByText("咨询结果")).toBeNull();
  expect(screen.getByText("已收到")).toBeTruthy();
  expect(calls).toContainEqual({ method: "thread.subscribe", params: { thread_id: "home-1", after_seq: 3 } });
});

it("Bots edits settings from the keyboard, sleeps, wakes, and confirms deletion", async () => {
  const { calls, push } = await mountBots({ "bot.sleep": { ...bot, sleep_status: "sleeping" }, "bot.wake": bot,
    "bot.update": { ...bot, description: "审校" }, "bot.delete": { deleted: true } });
  await botMenu("编辑设置");
  expect(screen.getByLabelText<HTMLSelectElement>("宿主设备").disabled).toBe(true);
  typeIn("专长简介", "审校");
  await click("保存设置");
  expect(calls).toContainEqual({ method: "bot.update", params: { bot: "bot-1", description: "审校" } });
  await botMenu("休眠");
  expect(calls).toContainEqual({ method: "bot.sleep", params: { bot_id: "bot-1" } });
  await click("打开对话 Scribe");
  expect(screen.getByLabelText<HTMLTextAreaElement>("消息").disabled).toBe(true);
  await click("唤醒");
  expect(calls).toContainEqual({ method: "bot.wake", params: { bot_id: "bot-1" } });
  push("event.bot_updated", { ...bot, sleep_status: "sleeping", last_hlc_key: "004" });
  expect(screen.getByRole("button", { name: "唤醒" })).toBeTruthy();
  await botMenu("删除 Bot");
  expect(screen.getByText(/历史.*工作区.*Git/)).toBeTruthy();
  expect(calls.map(c => c.method)).not.toContain("bot.delete");
  await click("确认删除");
  expect(calls).toContainEqual({ method: "bot.delete", params: { bot_id: "bot-1" } });
  expect(screen.queryByText("Scribe")).toBeNull();
});

const mind = { bot_id: "bot-1", soul_md: "# Scribe", memory_md: "旧记忆", soul_sha256: "s", memory_sha256: "m" };
async function mindTab(name: string) {
  await act(async () => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 }));
}

it("Bots saves only edited mind files, keeps rejected drafts, searches, forgets and reloads rollback", async () => {
  const oid = "a".repeat(40);
  const { calls, replies } = await mountBots({ "bot.mind_get": mind, "bot.mind_put": new Error("SecretDetected"),
    "bot.memory_search": [{ path: "MEMORY.md", snippet: "偏好英文" }], "bot.memory_forget": { forgotten: true },
    "bot.mind_history": { bot_id: "bot-1", session_frozen: true,
      commits: [{ commit_oid: oid, message: "初始记忆", changed_paths: ["MEMORY.md"], timestamp_ms: 1 }] },
    "bot.mind_rollback": { bot_id: "bot-1", session_frozen: true, rolled_back_to: oid, new_commit_oid: "b".repeat(40) },
  });
  await botMenu("SOUL 与记忆");
  expect(calls).toContainEqual({ method: "bot.mind_get", params: { bot_id: "bot-1" } });
  expect(screen.getByLabelText<HTMLTextAreaElement>("SOUL.md 正文").value).toBe("# Scribe");
  typeIn("SOUL.md 正文", "校对员");
  await click("保存");
  expect(screen.getByText(/敏感|密钥/)).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("SOUL.md 正文").value).toBe("校对员");
  replies["bot.mind_put"] = { ...mind, soul_md: "校对员" };
  await click("保存");
  expect(calls).toContainEqual({ method: "bot.mind_put", params: { bot_id: "bot-1", soul_md: "校对员" } });
  await mindTab("MEMORY.md");
  typeIn("MEMORY.md 正文", "偏好英文");
  replies["bot.mind_put"] = { ...mind, soul_md: "校对员", memory_md: "偏好英文" };
  await click("保存");
  expect(calls).toContainEqual({ method: "bot.mind_put", params: { bot_id: "bot-1", memory_md: "偏好英文" } });
  await mindTab("检索与遗忘");
  typeIn("事实或主题", "英文");
  await click("检索");
  expect(screen.getByText("偏好英文")).toBeTruthy();
  expect(calls).toContainEqual({ method: "bot.memory_search", params: { bot: "bot-1", query: "英文" } });
  await click("遗忘");
  expect(calls.map(c => c.method)).not.toContain("bot.memory_forget");
  await click("确认遗忘");
  expect(calls).toContainEqual({ method: "bot.memory_forget", params: { bot: "bot-1", fact_or_topic: "英文" } });
  await mindTab("修订历史");
  expect(screen.getByText(/冻结/)).toBeTruthy();
  expect(screen.getByText("初始记忆")).toBeTruthy();
  await click("回滚");
  replies["bot.mind_get"] = { ...mind, memory_md: "还原的记忆" };
  await click("确认回滚");
  expect(calls).toContainEqual({ method: "bot.mind_rollback", params: { bot_id: "bot-1", commit_oid: oid } });
  await mindTab("MEMORY.md");
  expect(screen.getByLabelText<HTMLTextAreaElement>("MEMORY.md 正文").value).toBe("还原的记忆");
});

it("Bots keeps offline hosts visible and blocks remote writes", async () => {
  const { calls } = await mountBots({ "hosts.list": { ...hosts, servers: [{ ...server, online: false }] } });
  await click("打开对话 Scribe");
  expect(screen.getByText(/宿主设备离线/)).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("消息").disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "休眠" }).disabled).toBe(true);
  await click("SOUL 与记忆");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "保存" }).disabled).toBe(true);
  expect(calls.map(c => c.method)).not.toContain("bot.mind_put");
  expect(calls.map(c => c.method)).not.toContain("thread.subscribe");
});

it.each(["approve", "reject"])("Bots resolves creation offers with %s and removes stale cards", async action => {
  const { calls, push } = await mountBots({ "inbox.list_proposals": [offer],
    "inbox.resolve_proposal": { proposal_id: "offer", status: action === "approve" ? "approved" : "rejected",
      already_resolved: false, result: {} } });
  await click("审批");
  expect(screen.getByText("创建 Bot · Reviewer")).toBeTruthy();
  await click(action === "approve" ? "确认创建" : "拒绝");
  expect(calls).toContainEqual({ method: "inbox.resolve_proposal", params: { proposal_id: "offer", action } });
  expect(screen.queryByText("创建 Bot · Reviewer")).toBeNull();
  const item = { ...offer, proposal_id: "next" };
  push("event.inbox_item", item);
  expect(screen.getByText("创建 Bot · Reviewer")).toBeTruthy();
  push("event.proposal_updated", { item, status: "expired" });
  expect(screen.queryByText("创建 Bot · Reviewer")).toBeNull();
});

it("Bots preserves newer push state over stale lists and removes offers resolved during initial load", async () => {
  let resolveOffers!: (items: unknown[]) => void;
  const pending = new Promise<unknown[]>(resolve => { resolveOffers = resolve; });
  const { push } = await mountBots({ "inbox.list_proposals": pending });
  await act(async () => {
    push("event.bot_updated", { ...bot, last_hlc_key: "003", sleep_status: "sleeping" });
    push("event.proposal_updated", { item: offer, status: "approved" });
    resolveOffers([offer]);
  });
  expect(screen.getByRole("region", { name: "Bots 列表" }).textContent).toContain("休眠");
  await click("审批");
  expect(screen.queryByText("创建 Bot · Reviewer")).toBeNull();
});

it("Bots recovers a failed replay and blocks writes if a newly disconnected host disappears from the catalog", async () => {
  const { calls, replies } = await mountBots({ "thread.subscribe": new Error("Host offline") });
  await click("打开对话 Scribe");
  expect(screen.getByText(/Host offline/)).toBeTruthy();
  replies["thread.subscribe"] = [{ thread_id: "home-1", turn_id: "prev", seq: 1, item_id: null,
    event_kind: "turn_completed", payload: { final_text: "重试成功" }, created_at_ms: 1 }];
  await click("重试加载");
  expect(screen.getByText("重试成功")).toBeTruthy();
  replies["hosts.list"] = { ...hosts, servers: [{ ...server, online: false }] };
  replies["bot.list"] = [];
  typeIn("消息", "未发送草稿");
  await click("发送");
  expect(calls.map(call => call.method)).not.toContain("bot.send");
  await click("刷新 Bots");
  expect(screen.getByLabelText<HTMLTextAreaElement>("消息").value).toBe("未发送草稿");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "发送" }).disabled).toBe(true);
  expect(screen.getByRole("region", { name: "Bots 列表" }).textContent).toContain("离线");
});

it("Bots keeps consultation draft separate and retains the request ID on uncertain retry", async () => {
  const { calls } = await mountBots({ "bot.send": new Error("bot.send timeout") });
  await click("打开对话 Scribe");
  typeIn("消息", "私聊草稿");
  await click("只读咨询");
  expect(screen.getByLabelText<HTMLTextAreaElement>("消息").value).toBe("");
  typeIn("消息", "咨询草稿");
  await click("发送");
  await click("发送");
  const requests = calls.filter(call => call.method === "bot.send").map(call => call.params);
  expect(requests[0]).toMatchObject({ mode: "consult", text: "咨询草稿", request_id: expect.any(String) });
  expect(requests[1]).toEqual(requests[0]);
  await click("私聊");
  expect(screen.getByLabelText<HTMLTextAreaElement>("消息").value).toBe("私聊草稿");
});

it("Bots keeps an unsaved mind open when an apparently online host times out in the aggregate catalog", async () => {
  const { replies, calls } = await mountBots({ "bot.mind_get": mind });
  await botMenu("SOUL 与记忆");
  typeIn("SOUL.md 正文", "不要丢失");
  replies["bot.list"] = ({ target_node_id }: { target_node_id?: string }) =>
    target_node_id ? new Error("Host timeout") : [];
  await act(async () => fireEvent.focus(window));
  expect(screen.getByLabelText<HTMLTextAreaElement>("SOUL.md 正文").value).toBe("不要丢失");
  expect(calls).toContainEqual({ method: "bot.list", params: { target_node_id: "remote" } });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "保存" }).disabled).toBe(true);
  await click("收起侧边栏");
  await click("SOUL 与记忆");
  expect(screen.getByLabelText<HTMLTextAreaElement>("SOUL.md 正文").value).toBe("不要丢失");
  await click("放弃草稿…");
  await click("放弃修改");
  expect(screen.queryByRole("tab", { name: "文件" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  await click("SOUL 与记忆");
  expect(screen.queryByRole("button", { name: "放弃草稿…" })).toBeNull();
  expect(screen.getByLabelText<HTMLTextAreaElement>("SOUL.md 正文").value).not.toBe("不要丢失");
});

it("Bots closes the mind drawer after tab navigation", async () => {
  await mountBots({ "bot.mind_get": mind });
  await click("打开对话 Scribe");
  await click("SOUL 与记忆");
  await mindTab("修订历史");
  await click("收起侧边栏");
  expect(screen.queryByRole("tab", { name: "修订历史" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("Bots leaves the existing engine untouched when editing a legacy Bot", async () => {
  const legacy = { ...bot, default_adapter: null, default_model: null, default_effort: null, slug: null };
  const { calls } = await mountBots({ "bot.list": [legacy], "bot.update": { ...legacy, description: "仅改简介" } });
  await botMenu("编辑设置");
  typeIn("专长简介", "仅改简介");
  await click("保存设置");
  expect(calls).toContainEqual({ method: "bot.update", params: { bot: "bot-1", description: "仅改简介" } });
});

it("Bots discloses explicit visibility beyond the proposed bindings before approval", async () => {
  await mountBots({ "inbox.list_proposals": [{ ...offer, draft: { ...offer.draft, visible_nodes: ["local", "Lab"] } }] });
  await click("审批");
  expect(screen.getByText(/可见设备.*local.*Lab/)).toBeTruthy();
});

it("Bots resumes the latest consultation per Bot after leaving the conversation", async () => {
  const { calls, replies } = await mountBots({ "bot.send": { bot_id: bot.bot_id, host_node_id: "remote",
    accepted: true, turn_id: "t", thread_id: "consult-3" } });
  await click("打开对话 Scribe");
  await click("只读咨询");
  typeIn("消息", "独立咨询");
  await click("发送");
  await click("审批");
  await click("工作区");
  await click("打开对话 Scribe");
  replies["thread.subscribe"] = [{ thread_id: "consult-3", turn_id: "t", seq: 1, item_id: null,
    event_kind: "turn_completed", payload: { final_text: "后台咨询结果" }, created_at_ms: 1 }];
  await click("只读咨询");
  expect(screen.getByText("后台咨询结果")).toBeTruthy();
  expect(screen.getByText("独立咨询")).toBeTruthy();
  expect(calls).toContainEqual({ method: "thread.unsubscribe", params: { thread_id: "consult-3" } });
});

it("Bots retries the same unconfirmed send after navigating away without losing the draft", async () => {
  const { calls } = await mountBots({ "bot.send": new Error("bot.send timeout") });
  await click("打开对话 Scribe");
  typeIn("消息", "保留请求");
  await click("发送");
  await click("工作区");
  await click("打开对话 Scribe");
  expect(screen.getByLabelText<HTMLTextAreaElement>("消息").value).toBe("保留请求");
  await click("发送");
  const sends = calls.filter(c => c.method === "bot.send");
  expect(sends[0]?.params).toMatchObject({ text: "保留请求", request_id: expect.any(String) });
  expect(sends[1]?.params).toEqual(sends[0]?.params);
});

it("Bots checks current host availability even for a menu opened before a catalog timeout", async () => {
  const { replies, calls } = await mountBots({ "bot.sleep": { ...bot, sleep_status: "sleeping" } });
  fireEvent.contextMenu(screen.getByRole("button", { name: "打开对话 Scribe" }));
  replies["bot.list"] = ({ target_node_id }: { target_node_id?: string }) =>
    target_node_id ? new Error("Host timeout") : [];
  await act(async () => fireEvent.focus(window));
  expect(screen.getByRole("region", { name: "Bots 列表" }).textContent).toContain("未确认");
  const sleep = screen.getByRole<HTMLButtonElement>("menuitem", { name: "休眠" });
  expect(sleep.disabled).toBe(true);
  await act(async () => fireEvent.click(sleep));
  expect(calls.map(call => call.method)).not.toContain("bot.sleep");
});

it("Bots explicitly clears stored model and effort when returning to engine defaults", async () => {
  const { calls } = await mountBots({ "bot.update": bot });
  await botMenu("编辑设置");
  typeIn("模型", "");
  typeIn("推理档位", "");
  await click("保存设置");
  expect(calls).toContainEqual({ method: "bot.update", params: { bot: "bot-1", model: "", effort: "" } });
});

it("Bots clears stored overrides when switching engines without choosing a model", async () => {
  const local = { ...bot, host_node_id: "local" };
  const { calls } = await mountBots({ "bot.list": [local], "bot.update": local });
  await botMenu("编辑设置");
  typeIn("引擎", "system_pi");
  await click("保存设置");
  expect(calls).toContainEqual({ method: "bot.update", params: {
    bot: "bot-1", adapter: { slot: "system_pi" }, model: "", effort: "",
  } });
});

it("Bots clears only the stored effort for a model without reasoning levels", async () => {
  const entry = modelCatalog({ node_id: "remote" }).entries[0];
  const { calls } = await mountBots({ "bot.update": bot, "agent.capabilities_refresh": {
    entries: [{ ...entry, models: ["fast", "plain"],
      model_info: [{ id: "plain", label: "Plain", source: "test", reasoning_efforts: [] }] }], degraded_slots: [],
  } });
  await botMenu("编辑设置");
  typeIn("模型", "plain");
  expect(screen.getByLabelText<HTMLSelectElement>("推理档位").disabled).toBe(true);
  await click("保存设置");
  expect(calls).toContainEqual({ method: "bot.update", params: { bot: "bot-1", model: "plain", effort: "" } });
});

it("Bots omits already empty overrides when renaming a Bot with an enabled engine", async () => {
  const defaults = { ...bot, default_model: null, default_effort: null };
  const { calls } = await mountBots({ "bot.list": [defaults], "bot.update": defaults });
  await botMenu("编辑设置");
  typeIn("名称", "Writer");
  await click("保存设置");
  expect(calls).toContainEqual({ method: "bot.update", params: { bot: "bot-1", name: "Writer" } });
});

it.each([false, true])("Bots returns focus to the exact menu trigger on Escape (compact=%s)", async compact => {
  await mount(compact, undefined, [], { ...remoteReplies, "bot.list": [bot] }, true);
  if (compact) await click("切换侧栏");
  const link = screen.getByRole("button", { name: "打开对话 Scribe" });
  const more = screen.getByRole("button", { name: "Scribe 菜单" });
  fireEvent.contextMenu(within(link).getByText("Scribe"));
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(document.activeElement).toBe(link);
  fireEvent.keyDown(more, { key: "F10", shiftKey: true });
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(document.activeElement).toBe(more);
});

it("Bots explains why a manually cleared slug blocks creation", async () => {
  await mountBots();
  await click("新建 Bot");
  const form = within(screen.getByRole("dialog"));
  expect(form.queryByRole("alert")).toBeNull();
  typeIn("名称", "Writer");
  typeIn("@slug", "");
  expect(form.getByRole("alert").textContent).toContain("@slug");
  expect(form.getByRole<HTMLButtonElement>("button", { name: "创建 Bot" }).disabled).toBe(true);
  typeIn("@slug", "writer");
  expect(form.queryByRole("alert")).toBeNull();
  expect(form.getByRole<HTMLButtonElement>("button", { name: "创建 Bot" }).disabled).toBe(false);
});

it.each(["removed", "restored", "resending"])("Bots ignores a late result when the catalog entry is %s", async state => {
  let finish!: (reply: object) => void;
  const { calls, replies } = await mountBots({ "bot.send": new Promise(resolve => { finish = resolve; }) });
  await click("打开对话 Scribe");
  await click("只读咨询");
  typeIn("消息", "旧咨询");
  await click("发送");
  expect(calls).toContainEqual({ method: "bot.send", params: { bot: "bot-1", text: "旧咨询", mode: "consult",
    request_id: expect.any(String) } });
  replies["bot.list"] = [];
  await click("刷新 Bots");
  expect(screen.queryByRole("button", { name: "打开对话 Scribe" })).toBeNull();
  async function restore() {
    replies["bot.list"] = [bot];
    await click("刷新 Bots");
    await click("打开对话 Scribe");
  }
  if (state !== "removed") await restore();
  if (state === "restored") typeIn("消息", "新草稿");
  let complete!: (reply: object) => void;
  if (state === "resending") {
    replies["bot.send"] = new Promise(resolve => { complete = resolve; });
    typeIn("消息", "新私聊");
    await click("发送");
  }
  await act(async () => finish(state === "resending" ? new Error("stale failure") : {
    bot_id: "bot-1", host_node_id: "remote", accepted: true, thread_id: "removed-consult", turn_id: "t",
  }));
  if (state === "removed") await restore();
  if (state === "resending") {
    expect(screen.queryByText(/stale failure/)).toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>("消息").disabled).toBe(true);
    await act(async () => complete({ bot_id: "bot-1", host_node_id: "remote", accepted: true,
      thread_id: "home-1", turn_id: "new" }));
    expect(screen.getByLabelText<HTMLTextAreaElement>("消息").disabled).toBe(false);
    expect(screen.getByText("新私聊").textContent).toBe("新私聊");
  }
  if (state === "restored") expect(screen.getByLabelText<HTMLTextAreaElement>("消息").value).toBe("新草稿");
  await click("只读咨询");
  expect(calls).not.toContainEqual({ method: "thread.subscribe", params: { thread_id: "removed-consult", after_seq: 0 } });
  expect(screen.queryByText("旧咨询")).toBeNull();
});

it("Bots switches from DM to a preserved unavailable tab and shows the retry action", async () => {
  const storage = new Map([["hitch.workspace.tabs.v1", JSON.stringify({
    __home__: { activeTabId: "missing", tabs: [{ id: "missing", kind: "chat", threadId: "missing", nodeId: "remote" }] },
  })]]);
  await mount(false, undefined, [], { ...remoteReplies, "bot.list": [bot], "thread.subscribe": [] }, true, storage);
  await click("打开对话 Scribe");
  expect(screen.getByRole("heading", { name: "Scribe" }).textContent).toBe("Scribe");
  await click("切换到 对话 · missing");
  expect(screen.queryByRole("region", { name: "Bot 对话" })).toBeNull();
  expect(screen.getByRole("button", { name: "重试加载" }).closest('[role="alert"]')?.textContent).toContain("该会话暂不可用");
});

it("Bots shows the proposed reasoning effort even without a model override", async () => {
  await mountBots({ "inbox.list_proposals": [{ ...offer, draft: { ...offer.draft, default_effort: "high" } }] });
  await click("审批");
  expect(screen.getByText(/推理档位/).textContent).toBe("推理档位 · high");
});

const localBot = { ...bot, bot_id: "bot-2", name: "Author", slug: "author", host_node_id: "local" };
const scribe = { group_id: "r", member_id: "bot-1", member_kind: "bot", slug: "scribe", bot_host_node_id: "remote",
  muted: false, deleted: false, joined_at_ms: 1, last_hlc_key: "001" };
const author = { ...scribe, member_id: "bot-2", slug: "author", bot_host_node_id: "local" };
const room = { group_id: "r", name: "校对组", description: "一起校对", created_at_ms: 1, last_hlc_key: "001",
  deleted: false, members: [scribe], reply_mode: "mentions", default_bot_id: null, max_root_turns: 12, paused: false, hold_id: "" };
const otherRoom = { ...room, group_id: "s", name: "讨论组", members: [] };
function roomMessage(seq: number, body_md: string, group_id = "r") {
  return { group_id, message_id: "msg-" + seq, seq, body_md, sender_kind: "bot", sender_id: "bot-1",
    sender_name: "Scribe", origin_node_id: "remote", created_at_ms: seq, message_kind: "message",
    root_id: null, root_node_id: null, reply_to_id: null, chain_depth: 0, mentions: [] };
}
function mountRooms(replies: Record<string, unknown> = {}) {
  return mountBots({ "bot.list": [bot, localBot], "group.list": [room], "group.get": room,
    "group.list_messages": [], ...replies });
}
async function roomMenu(item: string, name = room.name) {
  fireEvent.contextMenu(screen.getByRole("button", { name: "打开群聊 " + name }));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: item })));
}

it.each([false, undefined])("Rooms ignores pushes and timers when bots_enabled is %s", async enabled => {
  vi.useFakeTimers();
  const { push, calls } = await mount(false, undefined, [], { "group.list": [room] }, enabled);
  push("event.group_updated", room);
  push("event.group_message_received", roomMessage(1, "不能投递"));
  push("event.group_resync", {});
  fireEvent.focus(window);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.queryByRole("region", { name: "群组" })).toBeNull();
  expect(screen.queryByText("新建群组")).toBeNull();
  expect(screen.queryByText("不能投递")).toBeNull();
  expect(calls.filter(c => c.method.startsWith("group."))).toEqual([]);
});

it.each([false, true])("Rooms restores the exact context menu trigger on Escape (compact=%s)", async compact => {
  await mount(compact, undefined, [], { "group.list": [room] }, true);
  if (compact) await click("切换侧栏");
  const link = screen.getByRole("button", { name: "打开群聊 校对组" });
  const more = screen.getByRole("button", { name: "校对组 菜单" });
  fireEvent.contextMenu(within(link).getByText("校对组"));
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(document.activeElement).toBe(link);
  fireEvent.keyDown(more, { key: "F10", shiftKey: true });
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(document.activeElement).toBe(more);
});

it("Rooms creates a multi-host group, edits settings, stops, resumes and confirms soft deletion outside the session tree", async () => {
  const created = { ...room, members: [scribe, author], reply_mode: "default_bot", default_bot_id: "bot-1", max_root_turns: 4 };
  const renamed = { ...created, name: "复核组", last_hlc_key: "002", reply_mode: "all", default_bot_id: null };
  const { calls, replies } = await mountRooms({ "group.list": [], "group.create": created, "group.get": created,
    "group.update": renamed, "group.delete": { ...renamed, deleted: true } });
  await click("新建群组");
  const dialog = within(screen.getByRole("dialog"));
  typeIn("群名", "校对组");
  typeIn("简介", "一起校对");
  typeIn("单根最大轮次", "4");
  fireEvent.click(dialog.getByRole("checkbox", { name: /Scribe.*DevBox.*在线/ }));
  fireEvent.click(dialog.getByRole("checkbox", { name: /Author.*本机.*在线/ }));
  typeIn("回复模式", "default_bot");
  typeIn("默认 Bot", "bot-1");
  await click("创建群组");
  expect(calls).toContainEqual({ method: "group.create", params: { name: "校对组", description: "一起校对",
    members: ["bot-1", "bot-2"], reply_mode: "default_bot", default_bot_id: "bot-1", max_root_turns: 4 } });
  const chat = within(screen.getByRole("region", { name: "群聊" }));
  expect(chat.getByRole("heading").textContent).toBe("校对组");
  expect(chat.getByText(/2 位成员.*2 在线/)).toBeTruthy();
  await click("编辑设置");
  typeIn("群名", "复核组");
  typeIn("回复模式", "all");
  await click("保存设置");
  expect(calls).toContainEqual({ method: "group.update", params: expect.objectContaining({ group_id: "r",
    name: "复核组", reply_mode: "all", default_bot_id: "", expected_last_hlc_key: "001" }) });
  replies["group.update"] = { ...renamed, paused: true, last_hlc_key: "003" };
  await click("暂停");
  expect(calls.at(-1)).toEqual({ method: "group.update", params: { group_id: "r", paused: true, expected_last_hlc_key: "002" } });
  expect(within(screen.getByRole("region", { name: "群组" })).getByText("已暂停")).toBeTruthy();
  replies["group.update"] = { ...renamed, last_hlc_key: "004" };
  await roomMenu("恢复", "复核组");
  expect(calls.at(-1)).toEqual({ method: "group.update", params: { group_id: "r", paused: false, expected_last_hlc_key: "003" } });
  await roomMenu("删除群组", "复核组");
  expect(screen.getByRole("dialog").textContent).toMatch(/软删除.*保留/);
  expect(calls.some(c => c.method === "group.delete")).toBe(false);
  await click("确认删除");
  expect(calls).toContainEqual({ method: "group.delete", params: { group_id: "r", expected_last_hlc_key: "004" } });
  expect(screen.queryByRole("region", { name: "群聊" })).toBeNull();
  expect(screen.queryByText("复核组")).toBeNull();
  expect(calls.filter(c => ["thread.create", "thread.subscribe"].includes(c.method))).toEqual([]);
});

it("Rooms manages membership and mute independently by Bot ID on the bound host", async () => {
  const both = { ...room, members: [scribe, author] };
  const { calls, replies } = await mountRooms({ "group.add_member": both, "group.remove_member": room,
    "group.set_member_muted": { ...room, members: [{ ...scribe, muted: true }, author] } });
  await roomMenu("成员管理");
  expect(screen.getByRole("tabpanel").textContent).toMatch(/Scribe.*DevBox.*在线/);
  await click("添加 Author");
  expect(calls).toContainEqual({ method: "group.add_member", params: { group_id: "r", bot_id: "bot-2", bot_host_node_id: "local" } });
  await click("静音 Scribe");
  expect(calls).toContainEqual({ method: "group.set_member_muted", params: { group_id: "r", bot_id: "bot-1", muted: true } });
  replies["group.set_member_muted"] = both;
  await click("取消静音 Scribe");
  expect(calls).toContainEqual({ method: "group.set_member_muted", params: { group_id: "r", bot_id: "bot-1", muted: false } });
  await click("移除 Author");
  expect(calls).toContainEqual({ method: "group.remove_member", params: { group_id: "r", bot_id: "bot-2" } });
  expect(screen.getByRole("button", { name: "添加 Author" })).toBeTruthy();
});

it("Rooms sends @slug and @all as ordinary messages without a type selector and retries with the same IDs", async () => {
  const { calls, replies, push } = await mountRooms({ "group.post_message": new Error("Ambiguous bot. Candidates: bot-1") });
  await click("打开群聊 校对组");
  const input = screen.getByLabelText<HTMLTextAreaElement>("群消息");
  const key = (key: string) => fireEvent.keyDown(input, { key });
  typeIn("群消息", "你好 @");
  key("Escape");
  expect(screen.queryByRole("listbox")).toBeNull();
  typeIn("群消息", "你好 @sc");
  key("Tab");
  expect(input.value).toBe("你好 @scribe ");
  typeIn("群消息", input.value + "@");
  key("ArrowDown");
  expect(within(screen.getByRole("listbox")).getByRole("option", { selected: true }).textContent).toContain("@scribe");
  key("ArrowUp");
  key("Enter");
  expect(input.value).toBe("你好 @scribe @all ");
  expect(screen.queryByRole("combobox", { name: "消息类型" })).toBeNull();
  await click("发送");
  const params = { group_id: "r", body_md: "你好 @scribe @all", message_kind: "message",
    request_id: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/),
    message_id: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/) };
  const posts = () => calls.filter(c => c.method === "group.post_message").map(c => c.params);
  expect(posts()).toEqual([params]);
  expect(screen.getByRole("alert").textContent).toContain("Ambiguous bot");
  expect(input.value).toBe("你好 @scribe @all ");
  const result = { ...roomMessage(1, "你好 @scribe @all"), sender_kind: "human",
    message_id: (posts()[0] as { message_id: string }).message_id };
  replies["group.post_message"] = result;
  await click("发送");
  expect(posts()[1]).toEqual(posts()[0]);
  push("event.group_message_received", result);
  expect(input.value).toBe("");
  expect(screen.getAllByText("你好 @scribe @all")).toHaveLength(1);
  expect(screen.getByRole("log").textContent).not.toContain("普通消息");
  typeIn("群消息", "@sc");
  fireEvent.click(screen.getByRole("option", { name: /@scribe/ }));
  expect(input.value).toBe("@scribe ");
  replies["group.post_message"] = new Error("Unknown or non-member bot");
  await click("发送");
  expect(posts()[2]).toMatchObject({ message_kind: "message", body_md: "@scribe" });
  expect(posts()[2]).not.toMatchObject({ request_id: (posts()[0] as { request_id: string }).request_id });
  expect(screen.getByRole("alert").textContent).toContain("Unknown or non-member");
  expect(input.value).toBe("@scribe ");
});

it("Rooms keeps type labels on Bot and CLI history", async () => {
  await mountRooms({ "group.list_messages": [
    { ...roomMessage(1, "构建已完成"), message_kind: "status" },
    { ...roomMessage(2, "可以发布吗？"), message_kind: "question", sender_kind: "human", sender_id: "owner" },
    { ...roomMessage(3, "请继续核对"), message_kind: "handoff" },
  ] });
  await click("打开群聊 校对组");
  const log = within(screen.getByRole("log"));
  expect(log.getByText("构建已完成").closest("article")?.textContent).toContain("仅同步状态(不唤醒)");
  expect(log.getByText("可以发布吗？").closest("article")?.textContent).toContain("提问");
  expect(log.getByText("请继续核对").closest("article")?.textContent).toContain("交接");
});

it("Rooms reconciles Lagged and reconnect with paged history, live events and deletion", async () => {
  const first = roomMessage(1, "最早一条");
  const history = [first, ...Array.from({ length: 50 }, (_, i) => roomMessage(i + 2, "回复 " + (i + 2)))];
  const { calls, push, socket, replies } = await mountRooms({
    "group.list_messages": ({ since, limit }: { since: number; limit: number }) => history.filter(m => m.seq > since).slice(0, limit),
  });
  await roomMenu("打开群聊");
  const log = within(screen.getByRole("log"));
  expect(log.queryByText("最早一条")).toBeNull();
  expect(log.getByText("回复 51")).toBeTruthy();
  await click("加载更早消息");
  expect(log.getByText("最早一条")).toBeTruthy();
  const live = roomMessage(53, "来自远端");
  push("event.group_message_received", live);
  push("event.group_message_received", live);
  expect(log.getAllByText("来自远端")).toHaveLength(1);
  expect(screen.getByRole("log").textContent).toMatch(/Scribe.*@scribe.*DevBox/);
  history.push(roomMessage(52, "丢帧补齐"), live);
  const paused = { ...room, paused: true, last_hlc_key: "002" };
  replies["group.list"] = [paused, otherRoom];
  replies["group.get"] = paused;
  await act(async () => push("event.group_resync", {}));
  expect(log.getAllByText("来自远端")).toHaveLength(1);
  expect(log.getByText("丢帧补齐").compareDocumentPosition(log.getByText("来自远端")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByRole("button", { name: "恢复" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "打开群聊 讨论组" })).toBeTruthy();
  history.push({ ...roomMessage(54, "Room turn limit reached"), sender_kind: "system", message_kind: "status" });
  vi.useFakeTimers();
  act(() => socket.onclose!());
  await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  vi.useRealTimers();
  expect(log.getAllByText("Room turn limit reached")).toHaveLength(1);
  expect(log.getAllByText("来自远端")).toHaveLength(1);
  expect(calls.filter(c => c.method === "group.get").map(c => c.params)).toEqual([{ group_id: "r" }, { group_id: "r" }, { group_id: "r" }]);
  push("event.group_updated", { ...paused, deleted: true, last_hlc_key: "003" });
  push("event.group_updated", paused);
  expect(screen.queryByRole("region", { name: "群聊" })).toBeNull();
  expect(screen.queryByText("校对组")).toBeNull();
});

it("Rooms isolates drafts, late reads, hidden-room events and stale lists across switches", async () => {
  let finish!: (value: object) => void;
  let finishList!: (value: object) => void;
  const { replies, push } = await mountRooms({ "group.list": [room, otherRoom],
    "group.get": ({ group_id }: { group_id: string }) => group_id === "r" ? room : otherRoom,
    "group.list_messages": new Promise(resolve => { finish = resolve; }) });
  await click("打开群聊 校对组");
  typeIn("群消息", "第一份草稿");
  replies["group.list_messages"] = [roomMessage(1, "第二个群", "s")];
  await click("打开群聊 讨论组");
  push("event.group_message_received", roomMessage(3, "隐藏群消息"));
  await act(async () => finish([roomMessage(1, "迟到历史")]));
  expect(screen.getByRole("log").textContent).toContain("第二个群");
  expect(screen.getByRole("log").textContent).not.toMatch(/隐藏群消息|迟到历史/);
  expect(screen.getByLabelText<HTMLTextAreaElement>("群消息").value).toBe("");
  replies["group.list_messages"] = [];
  await click("打开群聊 校对组");
  expect(screen.getByLabelText<HTMLTextAreaElement>("群消息").value).toBe("第一份草稿");
  replies["group.list"] = new Promise(resolve => { finishList = resolve; });
  push("event.group_resync", {});
  push("event.group_updated", { ...room, deleted: true });
  await act(async () => finishList([room, otherRoom]));
  expect(screen.queryByText("校对组")).toBeNull();
  expect(screen.getByRole("button", { name: "打开群聊 讨论组" })).toBeTruthy();
});

it("Rooms edits multi-host membership in order without depending on a push for each receipt", async () => {
  const both = { ...room, members: [scribe, author] };
  const switched = { ...both, last_hlc_key: "002", reply_mode: "default_bot", default_bot_id: "bot-2" };
  const { calls } = await mountRooms({ "group.add_member": both, "group.update": switched,
    "group.remove_member": { ...switched, members: [author] } });
  await roomMenu("编辑群设置");
  const form = within(screen.getByRole("tabpanel"));
  fireEvent.click(form.getByRole("checkbox", { name: /Scribe/ }));
  fireEvent.click(form.getByRole("checkbox", { name: /Author/ }));
  typeIn("回复模式", "default_bot");
  typeIn("默认 Bot", "bot-2");
  await click("保存设置");
  expect(calls.filter(c => c.method.startsWith("group.") && c.method !== "group.list")).toEqual([
    { method: "group.list_messages", params: { group_id: "r", limit: 51, since: 0 } },
    { method: "group.get", params: { group_id: "r" } },
    { method: "group.add_member", params: { group_id: "r", bot_id: "bot-2", bot_host_node_id: "local" } },
    { method: "group.update", params: expect.objectContaining({ group_id: "r", expected_last_hlc_key: "001",
      reply_mode: "default_bot", default_bot_id: "bot-2" }) },
    { method: "group.remove_member", params: { group_id: "r", bot_id: "bot-1" } },
  ]);
  await roomMenu("成员管理");
  expect(screen.getByRole("button", { name: "添加 Scribe" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "移除 Author" })).toBeTruthy();
});

it("Rooms retains settings and reconciles partial writes before retrying", async () => {
  const both = { ...room, members: [scribe, author] };
  const { calls, replies } = await mountRooms({ "group.add_member": both, "group.update": new Error("Busy") });
  await roomMenu("编辑群设置");
  typeIn("群名", "临时改名");
  fireEvent.click(screen.getByRole("checkbox", { name: /Author/ }));
  replies["group.list"] = [both];
  await click("保存设置");
  expect(screen.getByRole("alert").textContent).toContain("Busy");
  expect(screen.getByLabelText<HTMLInputElement>("群名").value).toBe("临时改名");
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Author/ }).checked).toBe(true);
  replies["group.update"] = { ...both, name: "临时改名", last_hlc_key: "002" };
  await click("保存设置");
  expect(calls.filter(c => c.method === "group.add_member").map(c => c.params)).toEqual([
    { group_id: "r", bot_id: "bot-2", bot_host_node_id: "local" },
  ]);
  expect(screen.getByRole("button", { name: "打开群聊 临时改名" }).textContent).toContain("2 位成员");
});

it("Rooms preserves the committed pause after a stop-confirmation failure and ignores a stale get", async () => {
  let finish!: (result: object) => void;
  const { replies, push } = await mountRooms({ "group.update": new Error("Missing stop confirmation"),
    "group.get": new Promise(resolve => { finish = resolve; }) });
  await click("打开群聊 校对组");
  push("event.group_updated", { ...room, members: [{ ...scribe, muted: true }] });
  await act(async () => finish(room));
  await click("成员");
  expect(screen.getByRole("button", { name: "取消静音 Scribe" })).toBeTruthy();
  await click("收起侧边栏");
  const paused = { ...room, paused: true, last_hlc_key: "002" };
  replies["group.list"] = [paused];
  replies["group.get"] = paused;
  await click("暂停");
  expect(screen.getByRole("alert").textContent).toContain("Missing stop confirmation");
  expect(screen.getByRole("button", { name: "恢复" })).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("群消息").disabled).toBe(false);
});

it("Rooms clears the active chat and listeners when a new health snapshot drops the gate", async () => {
  const { push, calls, socket } = await mountRooms();
  await click("打开群聊 校对组");
  const before = calls.filter(c => c.method.startsWith("group."));
  vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ node_id: "local", display_name: "Local" })));
  vi.useFakeTimers();
  act(() => socket.onclose!());
  await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  vi.useRealTimers();
  push("event.group_updated", room);
  push("event.group_resync", {});
  expect(screen.queryByRole("region", { name: "群聊" })).toBeNull();
  expect(screen.queryByRole("region", { name: "群组" })).toBeNull();
  expect(calls.filter(c => c.method.startsWith("group."))).toEqual(before);
});

it("Rooms seeks the latest window of a large, non-contiguous history before loading older pages", async () => {
  const history = Array.from({ length: 5000 }, (_, i) => roomMessage(2 * i + 3, "历史 " + i));
  let fetched = 0;
  await mountRooms({ "group.list_messages": ({ since, limit }: { since: number; limit: number }) => {
    const rows = history.filter(m => m.seq > since).slice(0, limit);
    fetched += rows.length;
    return rows;
  } });
  await click("打开群聊 校对组");
  const log = within(screen.getByRole("log"));
  expect(log.getAllByRole("article")).toHaveLength(50);
  expect(log.getByText("历史 4999")).toBeTruthy();
  expect(log.queryByText("历史 4949")).toBeNull();
  expect(fetched).toBeLessThan(1500);
  await click("加载更早消息");
  expect(log.getAllByRole("article")).toHaveLength(100);
  expect(log.getByText("历史 4900")).toBeTruthy();
  expect(log.getAllByText("历史 4950")).toHaveLength(1);
});

it("Rooms keeps an in-flight failure with its original group and leaves the next draft alone", async () => {
  let rejectPost!: (value: Error) => void;
  const { calls } = await mountRooms({ "group.list": [room, otherRoom],
    "group.get": ({ group_id }: { group_id: string }) => group_id === "r" ? room : otherRoom,
    "group.post_message": new Promise(resolve => { rejectPost = resolve; }) });
  await click("打开群聊 校对组");
  typeIn("群消息", "请求复核");
  await act(async () => fireEvent.keyDown(screen.getByLabelText("群消息"), { key: "Enter" }));
  expect(calls.find(c => c.method === "group.post_message")?.params).toMatchObject({
    group_id: "r", message_kind: "message", body_md: "请求复核",
  });
  await click("打开群聊 讨论组");
  typeIn("群消息", "另一个群的草稿");
  await act(async () => rejectPost(new Error("Room turn limit reached")));
  expect(screen.queryByText(/Room turn limit reached/)).toBeNull();
  expect(screen.getByLabelText<HTMLTextAreaElement>("群消息").value).toBe("另一个群的草稿");
  await click("打开群聊 校对组");
  expect(screen.getByRole("alert").textContent).toContain("Room turn limit reached");
  expect(screen.getByLabelText<HTMLTextAreaElement>("群消息").value).toBe("请求复核");
});

it("Rooms fills every gap after the first empty history was confirmed", async () => {
  const { replies, push } = await mountRooms();
  await click("打开群聊 校对组");
  const backlog = Array.from({ length: 60 }, (_, i) => roomMessage(i + 1, "追补 " + (i + 1)));
  push("event.group_message_received", backlog[0]!);
  replies["group.list_messages"] = ({ since, limit }: { since: number; limit: number }) =>
    backlog.filter(row => row.seq > since).slice(0, limit);
  await act(async () => push("event.group_resync", {}));
  const log = within(screen.getByRole("log"));
  expect(log.getAllByRole("article").map(el => el.querySelector("p")?.textContent)).toEqual(backlog.map(m => m.body_md));
});

it("Rooms distinguishes reserved and ambiguous handles from selectable single-member mentions", async () => {
  const group = { ...room, members: [scribe, { ...author, slug: "scribe" },
    { ...author, member_id: "broadcast", slug: "all" }, { ...author, member_id: "reserved", slug: "everyone" }] };
  const { calls } = await mountRooms({ "group.list": [group], "group.get": group, "group.post_message": new Error("Unexpected broadcast") });
  await click("打开群聊 校对组");
  typeIn("群消息", "@");
  const choices = within(screen.getByRole("listbox")).getAllByRole("option");
  expect(choices.filter(el => el.getAttribute("aria-disabled") !== "true").map(el => el.textContent)).toEqual(["@all 全部成员"]);
  expect(choices.filter(el => el.textContent?.includes("同名")).map(el => el.textContent)).toEqual([
    expect.stringContaining("DevBox"), expect.stringContaining("本机"),
  ]);
  expect(choices.filter(el => el.textContent?.includes("全员保留词"))).toHaveLength(2);
  typeIn("群消息", "@everyone");
  const input = screen.getByLabelText<HTMLTextAreaElement>("群消息");
  await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
  expect(calls.filter(c => c.method === "group.post_message")).toEqual([]);
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(input.value).toBe("@everyone");
  typeIn("群消息", "@sc");
  expect(screen.getByRole("listbox").textContent).toContain("同名");
  fireEvent.keyDown(screen.getByLabelText("群消息"), { key: "Escape" });
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("Rooms keeps the user's scroll position when the receipt follows the live echo", async () => {
  let finish!: (value: object) => void;
  const { calls, push } = await mountRooms({ "group.post_message": new Promise(resolve => { finish = resolve; }) });
  await click("打开群聊 校对组");
  const log = screen.getByRole("log");
  Object.defineProperties(log, { scrollHeight: { value: 1200 }, clientHeight: { value: 400 } });
  typeIn("群消息", "已发");
  await click("发送");
  const params = calls.find(c => c.method === "group.post_message")!.params as { message_id: string };
  const echo = { ...roomMessage(1, "已发"), sender_kind: "human", message_id: params.message_id };
  push("event.group_message_received", echo);
  log.scrollTop = 120;
  fireEvent.scroll(log);
  await act(async () => finish(echo));
  expect(log.scrollTop).toBe(120);
  expect(within(log).getAllByText("已发")).toHaveLength(1);
});

it("Rooms lets the owner deselect a newly offline candidate without losing the form", async () => {
  const { replies } = await mountRooms();
  await click("新建群组");
  typeIn("群名", "保留群名");
  const form = within(screen.getByRole("dialog"));
  fireEvent.click(form.getByRole("checkbox", { name: /Scribe/ }));
  replies["hosts.list"] = { ...hosts, servers: [{ ...server, online: false }] };
  replies["bot.list"] = [localBot];
  await act(async () => fireEvent.focus(window));
  const remote = form.getByRole<HTMLInputElement>("checkbox", { name: /Scribe.*离线/ });
  const create = form.getByRole<HTMLButtonElement>("button", { name: "创建群组" });
  expect(create.disabled).toBe(true);
  expect(remote.disabled).toBe(false);
  fireEvent.click(remote);
  expect(remote.checked).toBe(false);
  expect(remote.disabled).toBe(true);
  expect(create.disabled).toBe(false);
  expect(screen.getByLabelText<HTMLInputElement>("群名").value).toBe("保留群名");
});

it("Rooms reopens the history search when new messages overtake its upper bound", async () => {
  const history = Array.from({ length: 90 }, (_, i) => roomMessage(i + 1, "消息 " + (i + 1)));
  const probes: number[] = [];
  let release!: () => void;
  await mountRooms({ "group.list_messages": ({ since, limit }: { since: number; limit: number }) => {
    probes.push(since);
    if (probes.length > 24) return new Error("历史请求超出测试上限");
    const rows = history.filter(m => m.seq > since).slice(0, limit);
    if (probes.length === 2) return new Promise(resolve => { release = () => resolve(rows); });
    return rows;
  } });
  await click("打开群聊 校对组");
  for (let seq = 91; seq <= 120; seq++) history.push(roomMessage(seq, "消息 " + seq));
  await act(async () => release());
  expect(probes.length, probes.join(", ")).toBeLessThanOrEqual(24);
  const log = within(screen.getByRole("log"));
  expect(log.getAllByRole("article").map(el => el.querySelector("p")?.textContent))
    .toEqual(Array.from({ length: 50 }, (_, i) => "消息 " + (71 + i)));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "加载更早消息" }).disabled).toBe(false);
});

it("Rooms bounds continuous history growth and permits a retry", async () => {
  let tail = 90;
  let requests = 0;
  const { replies } = await mountRooms({ "group.list_messages": ({ since, limit }: { since: number; limit: number }) => {
    if (++requests > 150) return new Error("历史请求超出测试上限");
    const count = Math.min(limit, Math.max(0, tail - since));
    if (count < 50) tail = since + 51;
    return Array.from({ length: count }, (_, i) => roomMessage(since + i + 1, "持续写入"));
  } });
  await click("打开群聊 校对组");
  expect(screen.getByRole("alert").textContent).toContain("群历史分页未收敛");
  expect(requests).toBeLessThanOrEqual(128);
  replies["group.list_messages"] = [roomMessage(1, "已恢复")];
  await click("重试加载");
  expect(screen.getByRole("log").textContent).toContain("已恢复");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("Rooms suppresses code mentions and resumes completion after a leading inline code span", async () => {
  await mountRooms();
  await click("打开群聊 校对组");
  for (const text of ["```py\n@", "~~~\n@", "`@sc"]) {
    typeIn("群消息", text);
    expect(screen.queryByRole("listbox"), text).toBeNull();
  }
  typeIn("群消息", "```code``` @sc");
  expect(screen.getByRole("option", { name: /@scribe/ })).toBeTruthy();
});

it.each(["@sc", "@everyone"])("Rooms leaves Shift+Enter to the textarea with candidates for %s", async text => {
  const group = { ...room, members: [scribe, { ...author, slug: "everyone" }] };
  const { calls } = await mountRooms({ "group.list": [group], "group.get": group });
  await click("打开群聊 校对组");
  const input = screen.getByLabelText<HTMLTextAreaElement>("群消息");
  typeIn("群消息", text);
  expect(screen.getByRole("option").getAttribute("aria-disabled")).toBe(text === "@everyone" ? "true" : null);
  expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true })).toBe(true);
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(input.value).toBe(text);
  typeIn("群消息", text + "\n");
  expect(input.value).toBe(text + "\n");
  expect(calls.filter(c => c.method === "group.post_message")).toEqual([]);
});

it("Rooms does not complete or send on modified keys or during IME composition", async () => {
  const { calls } = await mountRooms();
  await click("打开群聊 校对组");
  const input = screen.getByLabelText<HTMLTextAreaElement>("群消息");
  typeIn("群消息", "@sc");
  for (const key of ["Enter", "Tab"]) {
    for (const modifier of ["ctrlKey", "metaKey", "altKey", "isComposing"]) {
      expect(fireEvent.keyDown(input, { key, [modifier]: true }), key + " " + modifier).toBe(true);
      expect(input.value).toBe("@sc");
    }
  }
  expect(fireEvent.keyDown(input, { key: "Tab", shiftKey: true })).toBe(true);
  expect(input.value).toBe("@sc");
  typeIn("群消息", "输入法选词");
  expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(true);
  expect(calls.filter(c => c.method === "group.post_message")).toEqual([]);
});

it("Rooms accepts a newer list revision after a concurrent group.get completes first", async () => {
  const { replies, push } = await mountRooms();
  await click("打开群聊 校对组");
  let resolveList!: (rows: object[]) => void;
  replies["group.list"] = new Promise(resolve => { resolveList = resolve; });
  replies["group.get"] = { ...room, name: "较早详情", last_hlc_key: "002" };
  await act(async () => push("event.group_resync", {}));
  const chat = within(screen.getByRole("region", { name: "群聊" }));
  expect(chat.getByRole("heading").textContent).toBe("较早详情");
  await act(async () => resolveList([{ ...room, name: "最新群名", last_hlc_key: "003", paused: true }]));
  expect(chat.getByRole("heading").textContent).toBe("最新群名");
  expect(screen.getByRole("button", { name: "打开群聊 最新群名" }).textContent).toContain("已暂停");
});

it("Rooms excludes removed members from the sidebar and header counts", async () => {
  const group = { ...room, members: [scribe, { ...author, deleted: true }] };
  await mountRooms({ "group.list": [group], "group.get": group });
  expect(screen.getByRole("button", { name: "打开群聊 校对组" }).textContent).toContain("1 位成员");
  await click("打开群聊 校对组");
  expect(screen.getByRole("region", { name: "群聊" }).textContent).toContain("1 位成员 · 1 在线");
});

it("Rooms reports a changed older page without dropping the loaded window", async () => {
  const history = Array.from({ length: 200 }, (_, i) => roomMessage(i + 1, "消息 " + (i + 1)));
  const { replies } = await mountRooms({
    "group.list_messages": ({ since, limit }: { since: number; limit: number }) =>
      history.filter(m => m.seq > since && (m.seq <= 60 || m.seq > 150)).slice(0, limit),
  });
  await click("打开群聊 校对组");
  let reads = 0;
  replies["group.list_messages"] = ({ since, limit }: { since: number; limit: number }) => {
    if (++reads > 24) return new Error("历史请求超出测试上限");
    return history.filter(m => m.seq > since && (reads > 1 || m.seq > 150)).slice(0, limit);
  };
  await click("加载更早消息");
  expect(screen.getByRole("alert").textContent).toContain("群历史分页范围已变化");
  const log = within(screen.getByRole("log"));
  expect(log.getByText("消息 151")).toBeTruthy();
  expect(log.queryByText("消息 150")).toBeNull();
  await click("加载更早消息");
  expect(log.getByText("消息 150")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

const goal: RoomGoal = { group_id: "r", goal_md: "检查发布包", revision: 3, updated_at_ms: 1, updated_by: "local" };
const checklist: RoomGoalTask = {
  group_id: "r", task_id: "check", title: "校对清单", description: "逐项核对", revision: 2, status: "dispatched",
  assignee_bot_id: "bot-1", assignee_node_id: "remote", deps: [], linked_task_id: "worker", linked_run_id: "run",
  artifact_id: "bundle", gate_pending: true, created_at_ms: 1, updated_at_ms: 1,
};
const routine: BotRoutine = {
  bot_id: "bot-1", host_node_id: "remote", routine_id: "daily", name: "每日校对", prompt: "阅读报告",
  schedule_kind: "cron", schedule_expr: "0 9 * * *", timezone: "+08:00", missed_policy: "coalesce_latest",
  enabled: true, paused: false, next_run_at_utc_ms: 1800000000000, last_run_at_utc_ms: 1799913600000,
  last_status: "failed", last_error: "超出预算", revision: 4, created_at_ms: 1, updated_at_ms: 1,
};
const uuid = expect.stringMatching(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const planMethod = /^(group\.(goal|task)|bot\.routine)_/;
const routineEvent = { bot_id: "bot-1", routine_id: "daily" };

it("Planning ignores disabled snapshots, timers, focus and all change notifications", async () => {
  vi.useFakeTimers();
  const { calls, push } = await mountBots({ "group.list": [room] }, false);
  push("event.group_goal_updated", { group_id: "r" });
  push("event.bot_routine_updated", routineEvent);
  push("event.group_resync", {});
  fireEvent.focus(window);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.queryByRole("button", { name: /^(目标|例程)$/ })).toBeNull();
  expect(calls.filter(c => planMethod.test(c.method))).toEqual([]);
});

it("Planning protects the original goal revision, reloads on conflict and confirms clearing", async () => {
  const { replies, calls, push } = await mountRooms({
    "group.goal_get": goal, "group.task_list": [], "group.goal_set": new Error("Revision conflict"),
  });
  await click("打开群聊 校对组");
  expect(calls.filter(c => planMethod.test(c.method))).toEqual([]);
  expect(screen.getByLabelText("群消息").parentElement!.querySelector("select,[role=combobox]")).toBeNull();
  const trigger = screen.getByRole("button", { name: "目标" });
  await click("目标");
  expect(calls.filter(c => planMethod.test(c.method))).toEqual([
    { method: "group.goal_get", params: { group_id: "r" } }, { method: "group.task_list", params: { group_id: "r" } },
  ]);
  const text = () => screen.getByLabelText<HTMLTextAreaElement>("共享目标").value;
  expect(text()).toBe("检查发布包");
  expect(screen.getByText(/版本 3/)).toBeTruthy();
  typeIn("共享目标", "准备发布");
  await click("保存目标");
  expect(calls).toContainEqual({ method: "group.goal_set", params: {
    group_id: "r", goal_md: "准备发布", expected_revision: 3, request_id: uuid,
  } });
  expect(screen.getByRole("alert").textContent).toContain("版本冲突");
  replies["group.goal_get"] = { ...goal, goal_md: "同事已更新", revision: 4 };
  await act(async () => push("event.group_goal_updated", { group_id: "r" }));
  expect(text()).toBe("准备发布");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "保存目标" }).disabled).toBe(true);
  await click("重新加载");
  expect(text()).toBe("同事已更新");
  typeIn("共享目标", "可以发布");
  replies["group.goal_set"] = replies["group.goal_get"] = { ...goal, goal_md: "可以发布", revision: 5 };
  await click("保存目标");
  expect(calls).toContainEqual({ method: "group.goal_set", params: {
    group_id: "r", goal_md: "可以发布", expected_revision: 4, request_id: uuid,
  } });
  await click("清空目标");
  expect(calls.some(c => c.method === "group.goal_clear")).toBe(false);
  replies["group.goal_clear"] = replies["group.goal_get"] = { ...goal, goal_md: "", revision: 6 };
  await click("确认清空");
  expect(calls).toContainEqual({ method: "group.goal_clear", params: { group_id: "r", expected_revision: 5, request_id: uuid } });
  expect(text()).toBe("");
  await click("收起侧边栏");
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it("Planning creates, assigns, reassigns, unblocks and cancels tasks using independent task revisions", async () => {
  const team = { ...room, members: [scribe, author, { ...scribe, member_id: "former", slug: "former", deleted: true }] };
  const added: RoomGoalTask = { ...checklist, task_id: "docs", title: "写说明", description: "记录变更", revision: 1,
    status: "blocked", deps: ["check"], assignee_bot_id: null, assignee_node_id: null, gate_pending: false,
    linked_task_id: null, linked_run_id: null, artifact_id: null };
  const { calls, replies } = await mountRooms({ "group.list": [team], "group.get": team, "group.goal_get": goal,
    "group.task_list": [checklist], "group.task_add": added });
  await click("打开群聊 校对组");
  await click("目标");
  const linked = screen.getByRole("article", { name: "校对清单" });
  expect(linked.textContent).toMatch(/执行中.*逐项核对.*Scribe.*DevBox.*bundle.*待审批/);
  expect(within(linked).queryByRole("button", { name: "取消任务" })).toBeNull();
  await click("新建任务");
  typeIn("任务标题", "写说明");
  typeIn("摘要", "记录变更");
  fireEvent.click(screen.getByRole("checkbox", { name: /校对清单/ }));
  replies["group.task_list"] = [checklist, added];
  await click("创建任务");
  expect(calls).toContainEqual({ method: "group.task_add", params: {
    group_id: "r", title: "写说明", description: "记录变更", deps: ["check"], expected_revision: 0, request_id: uuid,
  } });
  const item = () => screen.getByRole("article", { name: "写说明" });
  expect(item().textContent).toMatch(/阻塞.*依赖.*校对清单/);
  expect(within(item()).queryByRole("option", { name: /former/ })).toBeNull();
  for (const [revision, botId, host] of [[1, "bot-1", "remote"], [2, "bot-2", "local"]] as const) {
    replies["group.task_assign"] = { ...added, revision: revision + 1, assignee_bot_id: botId, assignee_node_id: host };
    replies["group.task_list"] = [checklist, replies["group.task_assign"]];
    await act(async () => typeIn("指派 写说明", botId));
    expect(calls).toContainEqual({ method: "group.task_assign", params: { group_id: "r", task_id: "docs",
      expected_revision: revision, assignee_bot_id: botId, assignee_node_id: host, request_id: uuid } });
  }
  await act(async () => fireEvent.click(within(item()).getByRole("button", { name: "更新任务" })));
  fireEvent.click(screen.getByRole("checkbox", { name: /校对清单/ }));
  const ready = { ...added, assignee_bot_id: "bot-2", assignee_node_id: "local", status: "ready", deps: [], revision: 4 };
  replies["group.task_update"] = ready;
  replies["group.task_list"] = [checklist, ready];
  await click("保存任务");
  expect(calls).toContainEqual({ method: "group.task_update", params: {
    group_id: "r", task_id: "docs", deps: [], expected_revision: 3, request_id: uuid,
  } });
  expect(item().textContent).toContain("就绪");
  replies["group.task_cancel"] = { ...ready, status: "cancelled", revision: 5 };
  replies["group.task_list"] = [checklist, replies["group.task_cancel"]];
  await click("取消任务");
  expect(calls).toContainEqual({ method: "group.task_cancel", params: {
    group_id: "r", task_id: "docs", expected_revision: 4, request_id: uuid,
  } });
  expect(item().textContent).toContain("已取消");
});

it("Planning filters goal events, rejects late reads and disables writes after access loss", async () => {
  const { push, calls, replies } = await mountRooms({ "group.goal_get": goal, "group.task_list": [] });
  await click("打开群聊 校对组");
  await click("目标");
  push("event.group_goal_updated", { group_id: "other" });
  expect(calls.filter(c => c.method === "group.goal_get").map(c => c.params)).toEqual([{ group_id: "r" }]);
  let resolveStale!: (goal: RoomGoal) => void;
  replies["group.goal_get"] = new Promise<RoomGoal>(resolve => { resolveStale = resolve; });
  push("event.group_goal_updated", { group_id: "r" });
  replies["group.goal_get"] = { ...goal, goal_md: "二次更新", revision: 6 };
  replies["group.task_list"] = [checklist];
  await act(async () => push("event.group_goal_updated", { group_id: "r" }));
  await act(async () => resolveStale(goal));
  expect(screen.getByLabelText<HTMLTextAreaElement>("共享目标").value).toBe("二次更新");
  expect(screen.getByText("校对清单")).toBeTruthy();
  replies["group.goal_get"] = Object.assign(new Error("Forbidden"), { code: 403 });
  await act(async () => push("event.group_resync", {}));
  expect(screen.getByRole("alert").textContent).toContain("无权");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "新建任务" }).disabled).toBe(true);
});

it.each([["at", "2000000000000"], ["every", "3600"], ["cron", "0 9 * * MON-FRI"]])(
  "Planning creates %s routines and preserves rejected inputs", async (kind, expr) => {
    const { replies, calls } = await mountBots({ "bot.routine_list": [],
      "bot.routine_create": Object.assign(new Error("Invalid schedule"), { code: -32602 }) });
    await click("打开对话 Scribe");
    await click("例程");
    await click("新建例程");
    typeIn("名称", "检查任务");
    typeIn("周期", kind);
    typeIn("表达式", expr);
    typeIn("时区", "+15:00");
    typeIn("漏跑策略", "coalesce_latest");
    typeIn("提示词", "检查日志");
    await click("创建例程");
    expect(screen.getByRole("alert").textContent).toContain("Invalid schedule");
    expect(screen.getByLabelText<HTMLTextAreaElement>("提示词").value).toBe("检查日志");
    typeIn("时区", "+08:00");
    replies["bot.routine_create"] = { ...routine, name: "检查任务", prompt: "检查日志", schedule_kind: kind, schedule_expr: expr };
    replies["bot.routine_list"] = [replies["bot.routine_create"]];
    await click("创建例程");
    expect(calls).toContainEqual({ method: "bot.routine_create", params: {
      bot: "bot-1", name: "检查任务", prompt: "检查日志", schedule_kind: kind, schedule_expr: expr, timezone: "+08:00",
      missed_policy: "coalesce_latest", request_id: uuid,
    } });
    expect(screen.getByRole("article", { name: "检查任务" }).textContent).toContain(expr);
  });

it("Planning edits only changed routine fields, protects drafts, pauses, resumes and confirms deletion", async () => {
  const { calls, replies, push } = await mountBots({ "bot.routine_list": [routine], "bot.routine_update": new Error("Conflict") });
  await click("打开对话 Scribe");
  const trigger = screen.getByRole("button", { name: "例程" });
  await click("例程");
  expect(calls).toContainEqual({ method: "bot.routine_list", params: { bot: "bot-1" } });
  const row = () => screen.getByRole("article", { name: "每日校对" });
  expect(row().textContent).toMatch(/已启用.*cron.*0 9 \* \* \*.*\+08:00.*合并.*下次.*上次.*超出预算/);
  await click("编辑例程");
  typeIn("提示词", "最初草稿");
  await click("保存例程");
  expect(screen.getByRole("alert").textContent).toContain("版本冲突");
  replies["bot.routine_list"] = [{ ...routine, revision: 5, prompt: "其他设备的版本" }];
  await act(async () => push("event.bot_routine_updated", routineEvent));
  expect(screen.getByLabelText<HTMLTextAreaElement>("提示词").value).toBe("最初草稿");
  await click("重新加载");
  await click("编辑例程");
  expect(screen.getByLabelText<HTMLTextAreaElement>("提示词").value).toBe("其他设备的版本");
  typeIn("提示词", "请复查");
  const base = { bot: "bot-1", routine_id: "daily", request_id: uuid };
  for (const [action, name, version] of [["update", "保存例程", 5], ["pause", "暂停", 6], ["resume", "恢复", 7]] as const) {
    const method = "bot.routine_" + action;
    replies[method] = { ...routine, revision: version + 1, prompt: "请复查", paused: action === "pause" };
    replies["bot.routine_list"] = [replies[method]];
    await click(name);
    expect(calls).toContainEqual({ method, params: { ...base, expected_revision: version,
      ...(action === "update" && { prompt: "请复查" }) } });
    expect(row().textContent).toContain(action === "pause" ? "已暂停" : "已启用");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "立即运行" }).disabled).toBe(action === "pause");
  }
  await click("删除例程");
  expect(calls.some(c => c.method === "bot.routine_delete")).toBe(false);
  replies["bot.routine_delete"] = { ...routine, enabled: false, revision: 9 };
  replies["bot.routine_list"] = [];
  await click("确认删除");
  expect(calls).toContainEqual({ method: "bot.routine_delete", params: { ...base, expected_revision: 8 } });
  expect(screen.queryByRole("article", { name: "每日校对" })).toBeNull();
  fireEvent.keyDown(screen.getByText("暂无事项需要你"), { key: "Escape" });
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it("Planning preserves an uncertain run across reopen and reconciles only the current Bot", async () => {
  const { calls, replies, push } = await mountBots({ "bot.routine_list": [routine],
    "bot.routine_run": Object.assign(new Error("timeout"), { code: 408 }) });
  await click("打开对话 Scribe");
  await click("例程");
  push("event.bot_routine_updated", { ...routineEvent, bot_id: "other" });
  expect(calls.filter(c => c.method === "bot.routine_list").map(c => c.params)).toEqual([{ bot: "bot-1" }]);
  await click("立即运行");
  expect(screen.getByRole("alert").textContent).toContain("timeout");
  await click("收起侧边栏");
  await click("例程");
  const runs = () => calls.filter(c => c.method === "bot.routine_run").map(c => c.params);
  expect(runs()).toEqual([{ bot: "bot-1", routine_id: "daily", expected_revision: 4, request_id: uuid }]);
  replies["bot.routine_run"] = { bot_id: "bot-1", host_node_id: "remote", thread_id: "home-1", turn_id: "turn",
    slug: "scribe", accepted: true };
  await click("重试运行");
  expect(runs()).toEqual([runs()[0], runs()[0]]);
  expect(screen.getByText(/已受理/)).toBeTruthy();
  replies["bot.routine_list"] = [{ ...routine, name: "更新的计划", revision: 5 }];
  await act(async () => push("event.bot_routine_updated", routineEvent));
  expect(screen.getByRole("article", { name: "更新的计划" }).textContent).toContain("已启用");
  await click("立即运行");
  expect(runs()[2]).toEqual({ bot: "bot-1", routine_id: "daily", expected_revision: 5, request_id: uuid });
  expect(runs()[2]).not.toMatchObject({ request_id: (runs()[0] as { request_id: string }).request_id });
});

const acceptedRun = { bot_id: "bot-1", host_node_id: "remote", thread_id: "home-1", turn_id: "turn",
  slug: "scribe", accepted: true };

it.each([409, 403, 404, -32602])("Planning releases a fresh run rejected with %i before recording", async code => {
  const { calls, replies } = await mountBots({ "bot.routine_list": [routine],
    "bot.routine_run": Object.assign(new Error("Rejected"), { code }) });
  await click("打开对话 Scribe");
  await click("例程");
  replies["bot.routine_list"] = [{ ...routine, revision: 5, name: "修订后校对" }];
  await click("立即运行");
  expect(screen.queryByRole("button", { name: "重试运行" })).toBeNull();
  expect(screen.queryByRole("button", { name: "放弃重试" })).toBeNull();
  if (code === 409) expect(screen.getByRole("alert").textContent).toContain("版本已变化");
  else await click("重新加载");
  expect(screen.getByRole("article", { name: "修订后校对" }).textContent).toContain("已启用");
  replies["bot.routine_run"] = acceptedRun;
  await click("立即运行");
  const attempts = calls.filter(c => c.method === "bot.routine_run").map(c => c.params);
  expect(attempts).toEqual([
    { bot: "bot-1", routine_id: "daily", expected_revision: 4, request_id: uuid },
    { bot: "bot-1", routine_id: "daily", expected_revision: 5, request_id: uuid },
  ]);
  expect(attempts[1]).not.toMatchObject({ request_id: (attempts[0] as { request_id: string }).request_id });
  expect(screen.getByText(/已受理/)).toBeTruthy();
});

it.each([false, true])("Planning keeps a timed-out run until explicit abandonment (retry conflict=%s)", async retry => {
  const { calls, replies, push } = await mountBots({ "bot.routine_list": [routine],
    "bot.routine_run": Object.assign(new Error("timeout"), { code: 408 }) });
  await click("打开对话 Scribe");
  await click("例程");
  await click("立即运行");
  const attempts = () => calls.filter(c => c.method === "bot.routine_run").map(c => c.params);
  const first = attempts()[0] as { request_id: string };
  expect(first).toEqual({ bot: "bot-1", routine_id: "daily", expected_revision: 4, request_id: uuid });
  expect(screen.getByRole("button", { name: "重试运行" })).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "放弃重试" }).disabled).toBe(false);
  expect(screen.getByRole("alert").textContent).toContain("请核对当前状态 · Error: timeout");
  replies["bot.routine_list"] = [{ ...routine, revision: 6 }];
  if (retry) {
    await act(async () => push("event.bot_routine_updated", routineEvent));
    replies["bot.routine_run"] = Object.assign(new Error("Conflict"), { code: 409 });
    await click("重试运行");
    expect(screen.getByRole("button", { name: "重试运行" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "立即运行" })).toBeNull();
  }
  await click("放弃重试");
  expect(attempts()).toEqual(retry ? [first, first] : [first]);
  expect(screen.queryByRole("button", { name: "重试运行" })).toBeNull();
  expect(screen.queryByRole("button", { name: "放弃重试" })).toBeNull();
  replies["bot.routine_run"] = acceptedRun;
  await click("立即运行");
  expect(attempts().at(-1)).toEqual({ bot: "bot-1", routine_id: "daily", expected_revision: 6, request_id: uuid });
  expect(attempts().at(-1)).not.toMatchObject({ request_id: first.request_id });
  expect(screen.getByText(/已受理/)).toBeTruthy();
});

it("Planning retries a failed read without discarding a draft hidden behind the error", async () => {
  const { replies, push } = await mountBots({ "bot.routine_list": [routine] });
  await click("打开对话 Scribe");
  await click("例程");
  await click("编辑例程");
  typeIn("提示词", "待核对的修改");
  const changed = { ...routine, revision: 5, prompt: "其他设备的内容" };
  replies["bot.routine_list"] = [changed];
  await act(async () => push("event.bot_routine_updated", routineEvent));
  replies["bot.routine_list"] = Object.assign(new Error("Forbidden"), { code: 403 });
  await act(async () => push("event.group_resync", {}));
  expect(screen.getByRole("alert").textContent).toContain("无权");
  replies["bot.routine_list"] = [changed];
  await click("重新加载");
  expect(screen.getByLabelText<HTMLTextAreaElement>("提示词").value).toBe("待核对的修改");
  expect(screen.getByRole("alert").textContent).toContain("版本冲突");
  await click("重新加载");
  expect(screen.queryByLabelText("提示词")).toBeNull();
});

it("Planning rechecks remote host availability before writes and retains the offline draft", async () => {
  const { calls, replies } = await mountBots({ "bot.routine_list": [routine] });
  await click("打开对话 Scribe");
  await click("例程");
  await click("编辑例程");
  typeIn("提示词", "离线保留");
  replies["hosts.list"] = { ...hosts, servers: [{ ...server, online: false }] };
  await click("保存例程");
  expect(screen.getByRole("tabpanel").textContent).toContain("离线");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "保存例程" }).disabled).toBe(true);
  expect(screen.getByLabelText<HTMLTextAreaElement>("提示词").value).toBe("离线保留");
  expect(calls.filter(c => planMethod.test(c.method))).toEqual([{ method: "bot.routine_list", params: { bot: "bot-1" } }]);
});

it("Planning releases an offline save without letting its late reply unlock a later save", async () => {
  let finishOld!: (row: BotRoutine) => void;
  let finishNew!: (row: BotRoutine) => void;
  const { replies } = await mountBots({ "bot.routine_list": [routine],
    "bot.routine_update": new Promise<BotRoutine>(resolve => { finishOld = resolve; }) });
  await click("打开对话 Scribe");
  await click("例程");
  await click("编辑例程");
  const save = () => screen.getByRole<HTMLButtonElement>("button", { name: "保存例程" });
  typeIn("提示词", "旧请求");
  await click("保存例程");
  replies["bot.list"] = ({ target_node_id }: { target_node_id?: string }) => target_node_id ? new Error("Host timeout") : [];
  await act(async () => fireEvent.focus(window));
  expect(screen.getByRole("tabpanel").textContent).toContain("离线");
  replies["bot.list"] = [bot];
  await act(async () => fireEvent.focus(window));
  expect(save().disabled).toBe(false);
  typeIn("提示词", "新请求");
  replies["bot.routine_update"] = new Promise<BotRoutine>(resolve => { finishNew = resolve; });
  await click("保存例程");
  await act(async () => finishOld({ ...routine, prompt: "旧请求" }));
  expect(save().disabled).toBe(true);
  expect(screen.getByLabelText<HTMLTextAreaElement>("提示词").value).toBe("新请求");
  const updated = { ...routine, prompt: "新请求", revision: 5 };
  replies["bot.routine_list"] = [updated];
  await act(async () => finishNew(updated));
  expect(screen.queryByLabelText("提示词")).toBeNull();
});

it.each([["打开群聊 校对组", "目标", "新建任务"], ["打开对话 Scribe", "例程", "新建例程"]])(
  "Planning reconciles %s after reconnect, then forgets the drawer when disabled", async (chat, entry, action) => {
    const { calls, socket, replies, push } = await mountRooms({ "bot.routine_list": [routine],
      "group.goal_get": goal, "group.task_list": [] });
    await click(chat);
    await click(entry);
    replies["group.task_list"] = [checklist];
    replies["bot.routine_list"] = [{ ...routine, name: "每周检查" }];
    vi.useFakeTimers();
    act(() => socket.onclose!());
    expect(screen.getByRole<HTMLButtonElement>("button", { name: action }).disabled).toBe(true);
    expect(screen.getByRole("tabpanel").textContent).toContain("离线");
    await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
    expect(screen.getByRole("tabpanel").textContent).toContain(entry === "目标" ? "校对清单" : "每周检查");
    const before = calls.filter(c => planMethod.test(c.method));
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ node_id: "local", display_name: "Local", bots_enabled: false })));
    act(() => socket.onclose!());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
    push("event.group_goal_updated", { group_id: "r" });
    push("event.bot_routine_updated", routineEvent);
    push("event.group_resync", {});
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.queryByRole("tablist", { name: "侧边栏" })).toBeNull();
    expect(screen.queryByText(entry)).toBeNull();
    expect(calls.filter(c => planMethod.test(c.method))).toEqual(before);
  });

it.each(["目标", "例程"])("Planning removes the %s drawer and ignores updates on a tombstone", async entry => {
  const { calls, push } = await mountRooms({ "bot.routine_list": [routine], "group.goal_get": goal, "group.task_list": [] });
  const group = entry === "目标";
  await click(group ? "打开群聊 校对组" : "打开对话 Scribe");
  await click(entry);
  const before = calls.filter(c => planMethod.test(c.method));
  await act(async () => push(group ? "event.group_updated" : "event.bot_updated", {
    ...(group ? room : bot), deleted: true, last_hlc_key: "002",
  }));
  push("event.group_goal_updated", { group_id: "r" });
  push("event.bot_routine_updated", routineEvent);
  expect(screen.queryByRole("tablist", { name: "侧边栏" })).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain(group ? "群组已删除" : "Bot 已删除");
  expect(calls.filter(c => planMethod.test(c.method))).toEqual(before);
});

it("Planning rejects foreign rows and pages the current Bot list on resync", async () => {
  const { replies, push, calls } = await mountBots({ "bot.routine_list": [{ ...routine, host_node_id: "local" }] });
  await click("打开对话 Scribe");
  await click("例程");
  expect(screen.getByRole("alert").textContent).toContain("归属不匹配");
  expect(screen.queryByText("每日校对")).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "新建例程" }).disabled).toBe(true);
  replies["bot.routine_list"] = Array.from({ length: 31 }, (_, i) => ({ ...routine, routine_id: String(i), name: "计划 " + i }));
  await act(async () => push("event.group_resync", {}));
  expect(screen.getAllByRole("article")).toHaveLength(30);
  expect(screen.queryByText("计划 30")).toBeNull();
  await click("加载更多例程");
  expect(screen.getByRole("article", { name: "计划 30" }).textContent).toContain("超出预算");
  expect(calls.filter(c => planMethod.test(c.method)).map(c => c.params)).toEqual([{ bot: "bot-1" }, { bot: "bot-1" }]);
});

it("Planning distinguishes recorded failures from lost receipts without auto-running on refresh", async () => {
  const { replies, calls, push } = await mountBots({ "bot.routine_list": [routine],
    "bot.routine_run": Object.assign(new Error("DailyBudgetReached"), { code: 429, data: { recorded: true } }) });
  await click("打开对话 Scribe");
  await click("例程");
  await click("立即运行");
  expect(screen.getByRole("alert").textContent).toContain("DailyBudgetReached");
  await act(async () => push("event.bot_routine_updated", routineEvent));
  const attempts = () => calls.filter(c => c.method === "bot.routine_run").map(c => c.params);
  expect(attempts()).toEqual([{ bot: "bot-1", routine_id: "daily", expected_revision: 4, request_id: uuid }]);
  replies["bot.routine_run"] = { bot_id: "bot-1", host_node_id: "remote", thread_id: "home-1", turn_id: "turn",
    slug: "scribe", accepted: true };
  await click("立即运行");
  expect(attempts()[1]).not.toEqual(attempts()[0]);
  expect(screen.getByText(/已受理/)).toBeTruthy();
});

it("Planning refuses to clear a newer goal and to delete a changed routine", async () => {
  const { replies, calls, push } = await mountRooms({ "group.goal_get": goal, "group.task_list": [], "bot.routine_list": [routine] });
  await click("打开群聊 校对组");
  await click("目标");
  await click("清空目标");
  replies["group.goal_get"] = { ...goal, goal_md: "对端目标", revision: 4 };
  await act(async () => push("event.group_goal_updated", { group_id: "r" }));
  expect(screen.getByRole("alert").textContent).toContain("版本冲突");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "确认清空" }).disabled).toBe(true);
  await click("收起侧边栏");
  await click("打开对话 Scribe");
  await click("例程");
  await click("删除例程");
  replies["bot.routine_list"] = [{ ...routine, revision: 5, prompt: "对端提示词" }];
  await act(async () => push("event.bot_routine_updated", routineEvent));
  expect(screen.getByRole("alert").textContent).toContain("版本冲突");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "确认删除" }).disabled).toBe(true);
  expect(calls.filter(c => ["bot.routine_delete", "group.goal_clear"].includes(c.method))).toEqual([]);
});

it("Planning aborts a manual run if access is revoked during the host check", async () => {
  const { calls, replies, push } = await mountBots({ "bot.routine_list": [routine] });
  await click("打开对话 Scribe");
  await click("例程");
  let confirmHost!: (result: typeof hosts) => void;
  replies["hosts.list"] = new Promise<typeof hosts>(resolve => { confirmHost = resolve; });
  await click("立即运行");
  replies["bot.routine_list"] = Object.assign(new Error("Forbidden"), { code: 403 });
  await act(async () => push("event.bot_routine_updated", routineEvent));
  await act(async () => confirmHost(hosts));
  expect(screen.getByRole("alert").textContent).toContain("无权");
  expect(calls.filter(c => c.method === "bot.routine_run")).toEqual([]);
});

it("Planning binds a visible retry to the original request even if the first receipt arrives during host verification", async () => {
  let accept!: (result: object) => void;
  const { calls, replies } = await mountBots({ "bot.routine_list": [routine],
    "bot.routine_run": new Promise<object>(resolve => { accept = resolve; }) });
  await click("打开对话 Scribe");
  await click("例程");
  await click("立即运行");
  await click("收起侧边栏");
  await click("例程");
  let confirm!: (result: typeof hosts) => void;
  replies["hosts.list"] = new Promise<typeof hosts>(resolve => { confirm = resolve; });
  await click("重试运行");
  const receipt = { bot_id: "bot-1", host_node_id: "remote", thread_id: "home-1", turn_id: "run", slug: "scribe", accepted: true };
  await act(async () => accept(receipt));
  replies["bot.routine_run"] = receipt;
  await act(async () => confirm(hosts));
  const attempts = calls.filter(c => c.method === "bot.routine_run").map(c => c.params);
  expect(attempts[0]).toEqual({ bot: "bot-1", routine_id: "daily", expected_revision: 4, request_id: uuid });
  expect(attempts).toEqual([attempts[0], attempts[0]]);
});

it("Orca assembly checks skills lazily, patches selection and writes the current revision", async () => {
  const status = { node_id: "local", config_revision: 7, targets: [
    { target: "shared", path: "~/.agents/skills", status: "modified", skills: [] },
  ] };
  const { calls } = await mount(false, undefined, [], {
    "agent.capabilities_refresh": modelCatalog,
    "node.settings_patch": ({ patch, expected_revision }: { patch: object; expected_revision: number }) =>
      ({ ...settings, ...patch, config_revision: expected_revision + 1 }),
    "node.skills_status": { ...status, config_revision: 9 }, "node.skills_install": { ...status, config_revision: 9 },
    "node.skills_uninstall": { ...status, config_revision: 9 },
  });
  await click("设备设置");
  await click("模型与供应商");
  expect(calls.map(c => c.method)).not.toContain("node.skills_status");
  const toggle = screen.getByRole("switch", { name: "启用外部终端技能持久化" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => fireEvent.click(toggle));
  expect(calls).toContainEqual({ method: "node.settings_patch", params: { target_node_id: "local",
    expected_revision: 7, patch: { external_skill_sync: { enabled: true, targets: ["shared"] } } } });
  await act(async () => fireEvent.click(screen.getByRole("checkbox", { name: "Codex" })));
  expect(calls).toContainEqual({ method: "node.settings_patch", params: { target_node_id: "local",
    expected_revision: 8, patch: { external_skill_sync: { enabled: true, targets: ["shared", "codex"] } } } });
  await click("检查状态");
  expect(calls.at(-1)).toEqual({ method: "node.skills_status", params: { target_node_id: "local" } });
  expect(screen.getByText("已修改").parentElement?.textContent).toContain("~/.agents/skills");
  for (const [action, method] of [["安装或更新", "node.skills_install"], ["卸载托管技能", "node.skills_uninstall"]] as const) {
    await click(action);
    expect(calls).toContainEqual({ method, params: { target_node_id: "local", expected_revision: 9, targets: ["shared", "codex"] } });
  }
});

it("Orca assembly ignores a late skills check after switching devices", async () => {
  let finish!: (value: unknown) => void;
  const { replies } = await mount(false, undefined, [], { ...remoteReplies, "agent.capabilities_refresh": modelCatalog,
    "node.skills_status": new Promise(resolve => { finish = resolve; }) });
  await click("设备设置");
  await click("模型与供应商");
  await click("检查状态");
  await act(async () => fireEvent.click(within(screen.getByRole("navigation", { name: "设置设备" }))
    .getByRole("button", { name: /DevBox/ })));
  replies["node.skills_status"] = { node_id: "remote", config_revision: remote.config_revision,
    targets: [{ target: "codex", path: "remote-dir", status: "installed", skills: [] }] };
  await click("检查状态");
  await act(async () => finish({ node_id: "local", config_revision: 7,
    targets: [{ target: "codex", path: "local-dir", status: "conflict", skills: [] }] }));
  expect(screen.getByText("已同步").parentElement?.textContent).toContain("remote-dir");
  expect(screen.queryByText("冲突")).toBeNull();
});

it("Orca assembly keeps Home and compact Bot and Room navigation independent", async () => {
  await mountRooms();
  await click("收起 Bots");
  expect(screen.queryByRole("region", { name: "Bots 列表" })).toBeNull();
  expect(screen.getByRole("button", { name: "Home" })).toBeTruthy();
  await click("打开对话 Scribe");
  expect(screen.getByRole("region", { name: "Bot 对话" }).textContent).toContain("@scribe");
  await click("打开群聊 校对组");
  await click("成员");
  expect(screen.getByRole("tab", { name: "成员" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByRole("region", { name: "群聊" }).textContent).toContain("校对组");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("Orca assembly persists chat width and active pane shortcuts without hijacking input", async () => {
  const storage = new Map<string, string>();
  await mount(false, undefined, ["t"], { "thread.subscribe": [] }, false, storage);
  await click("Codex · t");
  expect(screen.queryByRole("button", { name: "换引擎接力" })).toBeNull();
  await click("聊天设置");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "全宽" }));
  fireEvent.keyDown(document, { key: "Escape" });
  const pane = document.querySelector<HTMLElement>(".studio .history")!;
  fireEvent.keyDown(pane, { key: "=", metaKey: true });
  fireEvent.keyDown(screen.getByLabelText("消息"), { key: "-", metaKey: true });
  expect(JSON.parse(storage.get("hitch.chat.display")!)).toEqual({ fontSizePx: 14, readingWidth: "full" });
  expect(pane.closest<HTMLElement>("[style*='--chat-prose-size']")?.style.getPropertyValue("--chat-prose-size")).toBe("14px");
  fireEvent.keyDown(pane, { key: "0", metaKey: true });
  expect(JSON.parse(storage.get("hitch.chat.display")!).fontSizePx).toBe(13);
});

it("Orca assembly drills into Bot settings and subscribes to a WorkerRun without a composer", async () => {
  const run = { run_id: "r", thread_id: "child", node_id: "remote", status: "completed", title: "检查构建",
    created_at_ms: 1, updated_at_ms: 4001, finished_at_ms: 4001, adapter: codex.adapter,
    workspace_path: "/work", pending_question: null,
    report: { run_id: "r", status: "completed", executed_node_id: "remote", executed_adapter: codex.adapter,
      fallback_used: false, truncated: false, pending_question: null, error_summary: null, finished_at_ms: 4001,
      summary: "已通过", changed_files: ["src/test.ts"], diff_stats: "1 insertion" } };
  const result = { bot_id: bot.bot_id, host_node_id: "remote", runs: [run] };
  const { calls, replies } = await mountBots({ "thread.list": [botHome, {
    ...botHome, bot_id: null, thread_kind: "worker_run", thread_id: "child",
  }], "bot.worker_runs_list": { ...result,
    runs: [{ ...run, status: "running", finished_at_ms: null, report: null }] },
    "bot.routine_list": [routine] });
  expect(screen.queryByText("Codex · child")).toBeNull();
  await click("打开对话 Scribe");
  await click("编辑设置");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "删除 Bot…" })).toBeTruthy();
  await click("返回 Scribe");
  await mindTab("聊天");
  expect(calls).toContainEqual({ method: "bot.worker_runs_list", params: { bot_id: "bot-1", limit: 200 } });
  replies["thread.subscribe"] = [{ thread_id: "child", turn_id: "work", seq: 1, event_kind: "assistant_delta",
    item_id: null, payload: { text: "正在检查构建日志" }, created_at_ms: 1 }];
  await act(async () => fireEvent.click(screen.getByText("检查构建")));
  expect(screen.getByText("正在检查构建日志")).toBeTruthy();
  expect(calls).toContainEqual({ method: "thread.subscribe", params: { thread_id: "child", after_seq: 0 } });
  expect(screen.queryByLabelText("消息")).toBeNull();
  expect(screen.getByText("暂无交付报告")).toBeTruthy();
  replies["bot.worker_runs_list"] = result;
  await click("刷新任务会话");
  expect(screen.getByText(/src\/test.ts/)).toBeTruthy();
  replies["thread.subscribe"] = [];
  await click("返回 Bot 对话");
  expect(screen.queryByText("正在检查构建日志")).toBeNull();
  expect(screen.getByLabelText("消息")).toBeTruthy();
  await click("Bot 设置");
  expect(screen.getByRole("button", { name: "返回 Scribe" })).toBeTruthy();
});

it("Orca assembly lists remote directories lazily and drops an old preview on workspace switch", async () => {
  let finish!: (value: unknown) => void;
  const source = { mount_id: "m", node_id: "remote", label: "测试挂载", local_path: "/repo", project_id: "p",
    role: "primary-dev", strategy_kind: "in_place_exclusive", deleted: false, last_hlc_key: "1" };
  const { calls, replies } = await mount(false, undefined, [], { ...remoteReplies,
    "project.list": [{ project_id: "p", name: "项目甲", last_hlc_key: "1" }], "mount.list": [source],
    "workspace.list_dir": ({ relative_path = "" }) => ({ mount_id: "m", relative_path, truncated: !relative_path, entries: relative_path
      ? ["readme", "data", "denied", "note"].map(name => ({ name, relative_path: "src/" + name, kind: "file" })) : [{ name: "src", relative_path: "src", kind: "dir" }] }),
    "workspace.read_file": { mount_id: "m", relative_path: "src/data", is_binary: true, content: "不可读内容" },
  });
  await click("工作区 测试挂载");
  expect(calls.map(c => c.method)).not.toContain("workspace.list_dir");
  await click("切换检查器");
  expect(screen.getByText(/目录过大/)).toBeTruthy();
  await click("src");
  typeIn("筛选文件名", "data");
  expect(screen.queryByRole("button", { name: "readme" })).toBeNull();
  await click("data");
  expect(screen.getByText(/二进制文件/)).toBeTruthy();
  expect(screen.queryByText("不可读内容")).toBeNull();
  typeIn("筛选文件名", "");
  replies["workspace.read_file"] = Object.assign(new Error("Protected workspace path"), { code: 403 });
  await click("denied");
  expect(screen.getByText(/访问被拒绝/)).toBeTruthy();
  replies["workspace.read_file"] = { mount_id: "m", relative_path: "src/note", content: "片段", truncated: true, size_bytes: 999 };
  await click("note");
  expect(screen.getByText(/内容已截断.*999 B/)).toBeTruthy();
  replies["workspace.read_file"] = new Promise(resolve => { finish = resolve; });
  await click("readme");
  expect(calls).toContainEqual({ method: "workspace.read_file", params: {
    mount_id: "m", target_node_id: "remote", relative_path: "src/readme" } });
  await click("Home");
  await act(async () => finish({ mount_id: "m", relative_path: "src/readme", content: "错误的旧内容" }));
  expect(screen.queryByText("错误的旧内容")).toBeNull();
  expect(screen.queryByRole("button", { name: "src" })).toBeNull();
});

it("Orca assembly scopes visible nodes, sleep, mounts and takeover to the inspected Bot", async () => {
  const mount = { mount_id: "m", node_id: "local", project_id: "p", label: "校对工作区", local_path: "/repo", deleted: false };
  const binding = { ...mount, bot_id: bot.bot_id, binding_id: "b", is_primary: false };
  const { calls, replies } = await mountBots({
    "project.list": [{ project_id: "p", name: "项目甲" }], "mount.list": [mount],
    "bot.sleep": { ...bot, sleep_status: "sleeping" }, "bot.wake": bot, "bot.update": { ...bot, visible_nodes: ["remote", "local"] },
    "bot.binding_upsert": binding, "bot.binding_delete": { deleted: true },
    "takeover.bind": { project_id: "p", bot_id: bot.bot_id, takeover_id: "take", role: "owner", autonomy_mode: "supervised" },
  });
  await click("打开对话 Scribe");
  await click("例程");
  await click("Bot 设置");
  const toggle = () => screen.getByRole("switch", { name: "运行状态" });
  await act(async () => fireEvent.click(toggle()));
  expect(calls).toContainEqual({ method: "bot.sleep", params: { bot_id: bot.bot_id } });
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  await act(async () => fireEvent.click(toggle()));
  expect(calls).toContainEqual({ method: "bot.wake", params: { bot_id: bot.bot_id } });
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "DevBox" }).disabled).toBe(true);
  fireEvent.click(screen.getByRole("checkbox", { name: "Local" }));
  typeIn("绑定目录", "m");
  replies["bot.binding_list"] = [binding];
  await click("绑定");
  expect(calls).toContainEqual({ method: "bot.binding_upsert", params: {
    bot_id: "bot-1", mount_id: "m", project_id: "p", node_id: "local", local_path: "/repo" } });
  fireEvent.change(screen.getByRole("combobox", { name: /项目甲.*接管模式/ }), { target: { value: "supervised" } });
  await click("应用接管模式");
  expect(calls).toContainEqual({ method: "takeover.bind", params: {
    bot_id: "bot-1", takeover_id: null, project_id: "p", autonomy_mode: "supervised", allowed_profiles: [], role: "owner" } });
  replies["bot.binding_list"] = [];
  await click("移除绑定");
  expect(calls).toContainEqual({ method: "bot.binding_delete", params: { binding_id: "b" } });
  await click("保存设置");
  expect(calls).toContainEqual({ method: "bot.update", params: { bot: "bot-1", visible_nodes: ["remote", "local"] } });
});

it("Orca assembly opens read-only mind topics and ignores a late previous file", async () => {
  const owner = { bot_id: bot.bot_id, host_node_id: bot.host_node_id };
  let finish!: (result: object) => void;
  const { replies, calls } = await mountBots({ "bot.mind_get": mind,
    "bot.mind_list_files": { ...owner, files: [
      { path: "MISTAKES.md", kind: "mistakes", editable: false, size_bytes: 42 },
      { path: "memory/task.md", kind: "topic", editable: false, size_bytes: 333 },
    ] },
    "bot.mind_topic_get": new Promise(resolve => { finish = resolve; }),
  });
  await botMenu("SOUL 与记忆");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /MISTAKES.md/ })));
  replies["bot.mind_topic_get"] = { ...owner, path: "memory/task.md", truncated: true, content: "文件片段" };
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /memory\/task.md/ })));
  expect(calls).toContainEqual({ method: "bot.mind_topic_get", params: { bot_id: "bot-1", path: "memory/task.md" } });
  await act(async () => finish({ ...owner, path: "MISTAKES.md", content: "旧错题" }));
  const preview = screen.getByRole("region", { name: "只读预览" });
  expect(preview.textContent).toContain("文件片段");
  expect(preview.textContent).toContain("已截断");
  expect(preview.textContent).not.toContain("旧错题");
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
});

it("Orca assembly shows checks and preserves the decision draft while inspecting history", async () => {
  const { calls } = await mountParent(panelData({ ...task, pending_gate: gate }));
  expect(screen.getByRole("tab", { name: "检查项与子任务" }).textContent).toContain("1");
  expandPanel();
  typeIn("答复", "检查草稿");
  fireEvent.click(screen.getByText(/运行详情/));
  await click("查看设备 DevBox");
  await click("工作区");
  expect(screen.getByLabelText<HTMLTextAreaElement>("答复").value).toBe("检查草稿");
  await mindTab("会话历史");
  typeIn("搜索会话", "other");
  expect(screen.queryByRole("region", { name: "子任务" })).toBeNull();
  const history = within(screen.getByRole("tabpanel"));
  expect(history.queryByText("Codex · t")).toBeNull();
  await mindTab("检查项与子任务");
  expect(screen.getByLabelText<HTMLTextAreaElement>("答复").value).toBe("检查草稿");
  await mindTab("会话历史");
  await act(async () => fireEvent.click(within(screen.getByRole("tabpanel")).getByText("Codex · other")));
  expect(calls).toContainEqual({ method: "thread.subscribe", params: { thread_id: "other", after_seq: 0 } });
});

it("Orca assembly preserves newer drafts when an old mind save completes after reopening", async () => {
  let finish!: (result: object) => void;
  const { calls } = await mountBots({ "bot.mind_get": mind, "bot.mind_put": new Promise(resolve => { finish = resolve; }) });
  await botMenu("SOUL 与记忆");
  typeIn("SOUL.md 正文", "先提交的版本");
  await click("保存");
  expect(calls).toContainEqual({ method: "bot.mind_put", params: { bot_id: bot.bot_id, soul_md: "先提交的版本" } });
  await mindTab("主页");
  await mindTab("文件");
  typeIn("SOUL.md 正文", "切页后修改");
  await mindTab("MEMORY.md");
  typeIn("MEMORY.md 正文", "未保存的记忆");
  await act(async () => finish({ ...mind, soul_md: "先提交的版本" }));
  await mindTab("主页");
  await mindTab("文件");
  expect(screen.getByLabelText<HTMLTextAreaElement>("SOUL.md 正文").value).toBe("切页后修改");
  await mindTab("MEMORY.md");
  expect(screen.getByLabelText<HTMLTextAreaElement>("MEMORY.md 正文").value).toBe("未保存的记忆");
});

it("Orca assembly keeps agent settings available on older nodes without skill sync", async () => {
  const { calls } = await mount(false, undefined, [], {
    "node.settings_get": { ...settings, external_skill_sync: undefined }, "agent.capabilities_refresh": modelCatalog,
  });
  await click("设备设置");
  await click("模型与供应商");
  expect(screen.getByText(/请升级所选设备/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "保存 Codex" })).toBeTruthy();
  expect(calls.some(c => c.method.startsWith("node.skills_"))).toBe(false);
});

it("Orca assembly keeps the selected approval when opening and closing checks", async () => {
  await mount(false, undefined, ["t"], { "thread.subscribe": [], "inbox.list": [request, { ...request, request_id: "r2" }] });
  await click("Codex · t");
  await click("下一条待审批");
  typeIn("审批拒绝理由 r2", "需要审查");
  await openChecks();
  expect(within(screen.getByRole("tabpanel")).getByDisplayValue("需要审查")).toBeTruthy();
  await click("切换检查器");
  expect(screen.getByLabelText<HTMLInputElement>("审批拒绝理由 r2").value).toBe("需要审查");
});

it.each(["Bot", "Room"])("Orca assembly keeps the new %s editor open after a late save", async kind => {
  let finish!: (value: object) => void;
  const group = kind === "Room";
  const field = group ? "群名" : "专长简介";
  const method = group ? "group.update" : "bot.update";
  const { calls } = await mountRooms({
    "group.list": [room, otherRoom], "group.get": ({ group_id }: { group_id: string }) => group_id === "r" ? room : otherRoom,
    [method]: new Promise(resolve => { finish = resolve; }),
  });
  await click(group ? "打开群聊 校对组" : "打开对话 Scribe");
  await click("编辑设置");
  typeIn(field, "旧编辑器");
  await click("保存设置");
  expect(calls.map(c => c.method)).toContain(method);
  await click(group ? "打开群聊 讨论组" : "打开对话 Author");
  await click("编辑设置");
  typeIn(field, "当前草稿");
  await act(async () => finish({ ...(group ? room : bot), last_hlc_key: "002" }));
  expect(screen.getByLabelText<HTMLInputElement>(field).value).toBe("当前草稿");
});

it("Orca assembly routes decision gates and takeover proposals to the owning Bot", async () => {
  const common = { bot_id: bot.bot_id, thread_id: bot.home_thread_id, created_at_ms: 1 };
  const gate = { ...common, proposal_id: "gate", kind: "decision_gate", title: "是否继续校对", project_id: null,
    summary_md: "检查完成", options: ["继续校对", "暂停校对"] };
  const takeover = { ...common, proposal_id: "take", kind: "takeover_confirm", plan: { project_id: "sample",
    mounts: [{ node_id: "local", local_path: "/work", strategy_kind: "manual", verify_commands: [] }] } };
  const { calls, push } = await mountBots({ "inbox.list_proposals": [gate, { ...gate, bot_id: "other", proposal_id: "other" }],
    "inbox.resolve_proposal": { status: "approved" } });
  await click("打开对话 Scribe");
  await click("例程");
  await act(async () => push("event.inbox_item", takeover));
  expect(screen.getByRole("tab", { name: "主页" }).textContent).toContain("2");
  await click("继续校对");
  await click("确认接管");
  expect(calls.filter(c => c.method === "inbox.resolve_proposal").map(c => c.params)).toEqual([
    { proposal_id: "gate", action: "approve", option: "继续校对" }, { proposal_id: "take", action: "approve" },
  ]);
});

it("Inspector closes from the Room members tab and restores focus to its trigger", async () => {
  await mountRooms();
  await click("打开群聊 校对组");
  const trigger = screen.getByRole("button", { name: "成员" });
  await click("成员");
  const tab = screen.getByRole("tab", { name: "成员" });
  tab.focus();
  fireEvent.keyDown(tab, { key: "Escape" });
  expect(screen.queryByRole("tablist", { name: "侧边栏" })).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("Inspector leaves Escape to the IME while composing a mind document", async () => {
  await mountBots({ "bot.mind_get": mind });
  await botMenu("SOUL 与记忆");
  const input = screen.getByLabelText("SOUL.md 正文");
  expect(fireEvent.keyDown(input, { key: "Escape", isComposing: true })).toBe(true);
  expect(screen.getByLabelText("SOUL.md 正文")).toBe(input);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByLabelText("SOUL.md 正文")).toBeNull();
});

it("Inspector reports a rejected mind save globally after switching tabs and keeps the draft", async () => {
  let finish!: (result: Error) => void;
  const { calls } = await mountBots({ "bot.mind_get": mind, "bot.mind_put": new Promise(resolve => { finish = resolve; }) });
  await botMenu("SOUL 与记忆");
  typeIn("SOUL.md 正文", "保留这次编辑");
  await click("保存");
  expect(calls).toContainEqual({ method: "bot.mind_put", params: { bot_id: bot.bot_id, soul_md: "保留这次编辑" } });
  await mindTab("主页");
  await act(async () => finish(new Error("SecretDetected")));
  expect(screen.getByRole("button", { name: "关闭错误" }).closest('[role="alert"]')?.textContent)
    .toContain("检测到密钥或敏感信息，请脱敏后重试。");
  expect(screen.queryByText(/SecretDetected/)).toBeNull();
  await mindTab("文件");
  expect(screen.getByLabelText<HTMLTextAreaElement>("SOUL.md 正文").value).toBe("保留这次编辑");
});

it("Inspector reports a failed binding removal after the Bot settings panel closes", async () => {
  let finish!: (result: Error) => void;
  const { calls } = await mountBots({
    "bot.binding_list": [{ bot_id: bot.bot_id, binding_id: "b", node_id: "remote", local_path: "/repo", deleted: false }],
    "bot.binding_delete": new Promise(resolve => { finish = resolve; }),
  });
  await botMenu("编辑设置");
  await click("移除绑定");
  expect(calls).toContainEqual({ method: "bot.binding_delete", params: { binding_id: "b" } });
  await click("收起侧边栏");
  await act(async () => finish(new Error("不允许移除此绑定")));
  expect(screen.getByRole("button", { name: "关闭错误" }).closest('[role="alert"]')?.textContent)
    .toContain("不允许移除此绑定");
});

it("Inspector scopes preview errors to the failed mind topic", async () => {
  const owner = { bot_id: bot.bot_id, host_node_id: bot.host_node_id };
  const { replies } = await mountBots({ "bot.mind_get": mind,
    "bot.mind_list_files": { ...owner, files: ["memory/a.md", "memory/b.md"].map(path =>
      ({ path, kind: "topic", editable: false, size_bytes: 5 })) },
    "bot.mind_topic_get": new Error("主题不可用"),
  });
  await botMenu("SOUL 与记忆");
  const open = (name: RegExp) => act(async () => fireEvent.click(screen.getByRole("button", { name })));
  await open(/memory\/a.md/);
  expect(screen.getByRole("alert").textContent).toContain("主题不可用");
  replies["bot.mind_topic_get"] = { ...owner, path: "memory/b.md", content: "可读主题", truncated: false };
  await open(/memory\/b.md/);
  expect(screen.getByRole("region", { name: "只读预览" }).textContent).toContain("可读主题");
  expect(screen.queryByText(/主题不可用/)).toBeNull();
  replies["bot.mind_topic_get"] = new Error("主题不可用");
  await open(/memory\/a.md/);
  expect(screen.getByRole("alert").textContent).toContain("主题不可用");
  await mindTab("MEMORY.md");
  expect(screen.queryByText(/主题不可用/)).toBeNull();
});

it.each(["before", "during", "after"])("Inspector clears only the acknowledged draft when reopened %s the save reply", async timing => {
  let finish!: (result: object) => void;
  const { replies } = await mountBots({ "bot.mind_get": mind, "bot.mind_put": new Promise(resolve => { finish = resolve; }) });
  await botMenu("SOUL 与记忆");
  await mindTab("MEMORY.md");
  typeIn("MEMORY.md 正文", "独立草稿");
  await mindTab("SOUL.md");
  typeIn("SOUL.md 正文", "已提交");
  await click("保存");
  await mindTab("主页");
  let finishRead: ((result: object) => void) | undefined;
  if (timing === "during") replies["bot.mind_get"] = new Promise(resolve => { finishRead = resolve; });
  if (timing !== "after") await mindTab("文件");
  const saved = { ...mind, soul_md: "已提交" };
  replies["bot.mind_get"] = saved;
  await act(async () => finish(saved));
  if (finishRead) await act(async () => finishRead?.(mind));
  if (timing === "after") await mindTab("文件");
  expect(screen.getByLabelText<HTMLTextAreaElement>("SOUL.md 正文").value).toBe("已提交");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "保存" }).disabled).toBe(true);
  await mindTab("MEMORY.md");
  expect(screen.getByLabelText<HTMLTextAreaElement>("MEMORY.md 正文").value).toBe("独立草稿");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "保存" }).disabled).toBe(false);
});

it("Inspector counts only enabled unpaused routines in the Bot settings summary", async () => {
  await mountBots({ "bot.routine_list": [routine,
    { ...routine, routine_id: "paused", name: "暂停中", paused: true },
    { ...routine, routine_id: "disabled", name: "已停用", enabled: false },
  ] });
  await botMenu("编辑设置");
  expect(screen.getByRole("button", { name: /管理例程/ }).textContent).toContain("1 / 3 已启用");
  expect(screen.getByText("每日校对").parentElement?.textContent).toContain("0 9 * * *");
  for (const name of ["暂停中", "已停用"]) expect(screen.getByText(name).parentElement?.textContent).toContain("已暂停");
});

const ticket: TicketRecord = {
  ticket_id: "tk", host_node_id: "local", display_seq: 42, project_id: null, mount_id: null, group_id: null,
  parent_ticket_id: null, root_ticket_id: "tk", ticket_depth: 0, origin_root_msg_id: null, origin_hold_id: null,
  creator_kind: "human", creator_id: "local", creator_node_id: "local", assignee_kind: "unassigned",
  assignee_id: null, assignee_node_id: null, reviewer_kind: "none", reviewer_id: null, reviewer_node_id: null,
  claimed_by_id: null, claimed_at_ms: null, delegation_chain: [], title: "发布校验", description_md: "先构建",
  acceptance_md: "零错误", kind: "task", priority: "p1", deps: [], verify_commands: ["pnpm test"],
  allowed_paths: [], delivery_mode: "keep_worktree", require_heterogeneous_review: true, status: "open",
  block_kind: null, blocked_reason: null, rework_count: 1, max_reworks: 3, revision: 7, host_seq: 9, deleted: false,
  linked_parent_thread_id: null, linked_orch_task_id: null, linked_run_id: null, active_proposal_id: null,
  latest_artifact_id: null, latest_verify_receipt: null, worktree_ref: null, created_at_ms: 1, updated_at_ms: 2, closed_at_ms: null,
};
const myTicket = { ...ticket, assignee_kind: "human", assignee_node_id: "local", assignee_id: "local" } as const;
const reviewTicket = { ...ticket, status: "in_review", reviewer_kind: "human", reviewer_id: "local",
  reviewer_node_id: "local", assignee_kind: "bot", assignee_id: "bot-1", assignee_node_id: "remote" } as const;
function ticketDetail(row: TicketRecord, paused = false) {
  return { ticket: row, budget: { root_ticket_id: row.root_ticket_id, host_node_id: row.host_node_id,
    max_depth: 2, max_total_subtickets: 12, created_subtickets: 4, max_total_hops: 24, hops_used: 6, paused }, reviews: [] };
}
function ticketData(row = ticket) {
  return { "ticket.list": [row], "ticket.get": ticketDetail(row), "ticket.events": [], "inbox.list": [] };
}
async function openTicket(row = ticket, extra: Record<string, unknown> = {}) {
  const app = await mount(false, undefined, [], { ...ticketData(row), ...extra }, false);
  await click("工单");
  await click("#42 发布校验");
  return app;
}
const ticketBase = { ticket_id: "tk", host_node_id: "local", expected_revision: 7, request_id: uuid };

it("Tickets keeps D-1 navigation, creates once and retries only the lost assignment", async () => {
  const { calls, replies } = await mount(false, undefined, [], { ...ticketData(myTicket),
    "ticket.create": ticket, "ticket.assign": Object.assign(new Error("timeout"), { code: 408 }) }, false);
  const nav = screen.getByRole("button", { name: "工单" });
  expect(nav.textContent).toBe("1");
  expect(nav.querySelector("svg")!.style.strokeWidth).toBe("1.35");
  await click("工单");
  await click("新建工单");
  expect(screen.queryByRole("option", { name: /Bot/ })).toBeNull();
  typeIn("标题", "发布校验");
  typeIn("说明", "先构建");
  typeIn("验收标准", "零错误");
  typeIn("验证命令", "pnpm lint\npnpm test");
  typeIn("指派对象", "human:local");
  fireEvent.click(screen.getByLabelText("异构盲审"));
  await click("创建工单");
  expect(calls.find(c => c.method === "ticket.create")?.params).toMatchObject({ title: "发布校验", request_id: uuid,
    description_md: "先构建", acceptance_md: "零错误", verify_commands: ["pnpm lint", "pnpm test"], require_heterogeneous_review: false });
  expect(screen.getByRole("alert").textContent).toContain("已创建");
  replies["ticket.assign"] = myTicket;
  await click("重试指派");
  const assignments = calls.filter(c => c.method === "ticket.assign").map(c => c.params);
  expect(assignments).toEqual([expect.objectContaining({ ...ticketBase, assignee_kind: "human", assignee_id: "local",
    assignee_node_id: "local" }), assignments[0]]);
  expect(calls.filter(c => c.method === "ticket.create")).toHaveLength(1);
});

it("Tickets pages over 200 rows, switches lanes and combines ownership, status, Room, project, executor and search", async () => {
  const many = Array.from({ length: 205 }, (_, i) => ({ ...ticket, ticket_id: "list" + i, display_seq: i, title: "修复 " + i }));
  const rows = [...many, { ...myTicket, group_id: "r", project_id: "p", status: "claimed" },
    { ...reviewTicket, ticket_id: "review", title: "校对" }, { ...ticket, ticket_id: "end", status: "done", title: "完毕" }];
  const { calls } = await mountRooms({ "ticket.list": ({ offset = 0, limit = 30, status, assignee_id }: TicketListParams) =>
      rows.filter(t => (!status || status === t.status) && (!assignee_id || assignee_id === t.assignee_id)).slice(offset, offset + limit),
    "project.list": [{ project_id: "p", name: "示例工程" }] });
  await click("工单");
  for (const name of ["待处理", "执行中", "待验收", "已结束"]) expect(screen.getByRole("region", { name })).toBeTruthy();
  expect(calls).not.toContainEqual({ method: "ticket.list", params: { offset: 30, limit: 30 } });
  expect(screen.getByRole("button", { name: "工单" }).textContent).toBe("2");
  const lane = within(screen.getByRole("region", { name: "待处理" }));
  expect(lane.getAllByRole("button", { name: /^#/ })).toHaveLength(30);
  await act(async () => fireEvent.click(lane.getByText("加载更多")));
  expect(lane.getAllByRole("button", { name: /^#/ })).toHaveLength(60);
  expect(calls).toContainEqual({ method: "ticket.list", params: { offset: 30, limit: 30 } });
  await click("列表");
  expect(screen.getAllByRole("button", { name: /^#/ })).toHaveLength(30);
  await click("待我处理");
  expect(screen.getByText("校对")).toBeTruthy();
  expect(screen.queryByText("完毕")).toBeNull();
  typeIn("筛选状态", "claimed");
  typeIn("筛选 Room", "r");
  typeIn("筛选项目", "p");
  typeIn("筛选执行者", "human:local");
  typeIn("搜索工单", "校验");
  expect(screen.getAllByRole("button", { name: /^#/ }).map(b => b.getAttribute("aria-label"))).toEqual(["#42 发布校验"]);
  typeIn("搜索工单", "不匹配");
  expect(screen.queryByText("发布校验")).toBeNull();
});

it("Tickets reconciles pushes, superseded resyncs and reconnection without regressing revisions", async () => {
  const { socket, replies, push } = await mount(false, undefined, [], ticketData(), false);
  await click("工单");
  const changed = { ...ticket, revision: 8, host_seq: 10, title: "推送" };
  const send = (snapshot: TicketRecord) => push("event.ticket_updated", { ...snapshot, snapshot, event: {} });
  let finish!: (rows: TicketRecord[]) => void;
  replies["ticket.list"] = new Promise(resolve => { finish = resolve; });
  await act(async () => push("event.ticket_resync", {}));
  send(changed);
  send(ticket);
  expect(screen.getByText("推送")).toBeTruthy();
  replies["ticket.list"] = [{ ...changed, title: "补拉", revision: 9, host_seq: 11 }];
  await act(async () => push("event.ticket_resync", {}));
  await act(async () => finish([ticket]));
  expect(screen.getByText("补拉")).toBeTruthy();
  vi.useFakeTimers();
  act(() => socket.onclose!());
  replies["ticket.list"] = [{ ...changed, title: "重连", revision: 10, host_seq: 12 }];
  await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  vi.useRealTimers();
  expect(screen.getByText("重连")).toBeTruthy();
});

it("Tickets protects edit revision and draft on 409, refreshes and retries identical writes with the same UUID", async () => {
  const { calls, replies } = await openTicket(ticket, { "ticket.update": new Error("conflict") });
  await click("编辑工单");
  typeIn("标题", "我的草稿");
  await click("保存修改");
  expect(screen.getByRole("alert").textContent).toContain("版本冲突");
  replies["ticket.get"] = ticketDetail({ ...ticket, revision: 8, title: "并发标题", description_md: "新说明" });
  await click("刷新同步");
  expect(screen.getByLabelText<HTMLInputElement>("标题").value).toBe("我的草稿");
  replies["ticket.update"] = Object.assign(new Error("timeout"), { code: 408 });
  await click("保存修改");
  replies["ticket.update"] = { ...ticket, revision: 9, title: "我的草稿" };
  await click("保存修改");
  const writes = calls.filter(c => c.method === "ticket.update").map(c => c.params);
  expect(writes).toEqual([{ ...ticketBase, title: "我的草稿" },
    { ...ticketBase, expected_revision: 8, title: "我的草稿" }, writes[1]]);
  expect(writes[1]).not.toEqual(expect.objectContaining({ request_id: (writes[0] as { request_id: string }).request_id }));
});

it.each([
  [ticket, "认领", "claim", {}],
  [{ ...myTicket, status: "claimed" }, "开始", "start", {}],
  [ticket, "关闭工单", "close", {}],
  [{ ...ticket, status: "done" }, "重开", "reopen", {}],
  [ticket, "取消工单", "cancel", {}],
  [ticket, "暂停自动流转", "hold_set", { paused: true }],
  [ticket, "恢复自动流转", "hold_set", { paused: false }],
  [reviewTicket, "验收通过", "review", { verdict: "approved" }],
] as const)("Tickets submits a revisioned action %#", async (row, label, method, fields) => {
  const { calls } = await openTicket(row, { "ticket.get": ticketDetail(row, label === "恢复自动流转"),
    ["ticket." + method]: { ...row, revision: 8 } });
  await click(label);
  expect(calls).toContainEqual({ method: "ticket." + method, params: { ...ticketBase, ...fields } });
});

it.each([
  [ticket, "评论", "评论内容", "已复核", "发送评论", "comment", { body_md: "已复核" }],
  [ticket, "标记阻塞", "阻塞原因", "待确认", "确认阻塞", "block", { reason: "decision_gate:待确认" }],
  [reviewTicket, "打回返工", "返工意见", "修正边界", "确认打回", "review",
    { verdict: "rejected", findings_md: "修正边界", p0_count: 1, p1_count: 0 }],
  [ticket, "转单", "指派对象", "human:remote", "确认转单", "transfer",
    { assignee_kind: "human", assignee_id: "remote", assignee_node_id: "remote" }],
  [{ ...myTicket, status: "in_progress" }, "提交验收", "验收人", "human:remote", "确认提交", "submit_review",
    { reviewer_kind: "human", reviewer_id: "remote", reviewer_node_id: "remote" }],
] as const)("Tickets sends form payload %#", async (row, label, field, value, confirm, method, fields) => {
  const { calls } = await openTicket(row, { ...remoteReplies, ["ticket." + method]: { ...row, revision: 8 } });
  await click(label);
  typeIn(field, value);
  if (method === "block") fireEvent.click(screen.getByLabelText("发起 DecisionGate"));
  if (method === "review") typeIn("P0 数量", "1");
  await click(confirm);
  expect(calls).toContainEqual({ method: "ticket." + method, params: { ...ticketBase, ...fields } });
});

it("Tickets reads offline mirrors, guardrails, receipt and paged history while blocking writes", async () => {
  const row = { ...ticket, host_node_id: "gone", latest_verify_receipt: { mount_id: "m", executed_on_node: "gone",
    git_tree_oid: "tree-abcdef", commands_run: ["pnpm test"], exit_code: 0, duration_ms: 314, stderr_tail: null } };
  const { calls } = await openTicket(row, { "ticket.events": ({ after_seq }: { after_seq: number }) =>
    Array.from({ length: after_seq === 0 ? 30 : 1 }, (_, i) => ({ ticket_id: "tk", host_node_id: "gone",
      seq: after_seq + i + 1, event_kind: "comment", created_at_ms: 1, payload: { body_md: "评论 " + (after_seq + i + 1) } })) });
  const drawer = screen.getByRole("dialog", { name: "工单详情" });
  for (const text of ["宿主离线 · 只读镜像", "深度 0/2", "返工 1/3", "跳数 6/24", "子单 4/12", "Hold", "零错误",
    "1 条命令", "退出码 0", "tree-abcdef", "314 ms"]) expect(drawer.textContent).toContain(text);
  for (const name of ["认领", "编辑工单", "暂停自动流转", "取消工单"]) {
    const button = within(drawer).getByRole<HTMLButtonElement>("button", { name });
    expect(button.matches(":disabled")).toBe(true);
    fireEvent.click(button);
  }
  expect(calls.filter(c => /^ticket\.(claim|hold_set|cancel|update)$/.test(c.method))).toEqual([]);
  expect(screen.queryByText("评论 31")).toBeNull();
  await click("加载更多事件");
  expect(calls).toContainEqual({ method: "ticket.events", params: { ticket_id: "tk", host_node_id: "gone", after_seq: 30, limit: 30 } });
  expect(screen.getByText("评论 31")).toBeTruthy();
});

it("Tickets projects Room tasks into the shared sheet, protects IME and restores focus", async () => {
  const row = { ...ticket, group_id: "r" };
  const { calls } = await mountRooms({ ...ticketData(row), "group.goal_get": goal });
  await click("打开群聊 校对组");
  await click("目标");
  expect(calls).toContainEqual({ method: "ticket.list", params: expect.objectContaining({ group_id: "r" }) });
  expect(screen.getByLabelText<HTMLTextAreaElement>("共享目标").value).toBe("检查发布包");
  const trigger = within(screen.getByRole("article", { name: "发布校验" })).getByRole("button", { name: "发布校验" });
  trigger.focus();
  await act(async () => fireEvent.click(trigger));
  const drawer = screen.getByRole("dialog", { name: "工单详情" });
  fireEvent.keyDown(drawer, { key: "Escape", isComposing: true });
  expect(drawer.isConnected).toBe(true);
  fireEvent.keyDown(drawer, { key: "Escape" });
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it("Tickets merges owner reviews and local gates into Inbox with Bots off, isolating decisions", async () => {
  const proposal = { kind: "decision_gate", proposal_id: "ticket:tk:7", title: "裁决", thread_id: "", bot_id: "",
    summary_md: "是否重开", options: ["Reopen", "Cancel"], created_at_ms: 1, project_id: null };
  const row = { ...ticket, status: "blocked", active_proposal_id: proposal.proposal_id } as const;
  const review = { ...reviewTicket, ticket_id: "other", title: "等待复核" };
  const { calls, replies } = await mount(false, undefined, [], { ...ticketData(row),
    "ticket.list": [row, review, { ...review, ticket_id: "foreign", title: "异地复核", reviewer_id: "remote", reviewer_node_id: "remote" }],
    "inbox.list_proposals": [proposal], "inbox.resolve_proposal": { status: "approved" } }, false);
  await click("审批");
  expect(screen.queryByText("异地复核")).toBeNull();
  const jump = async (title: string) => act(async () => fireEvent.click(
    within(screen.getByRole("article", { name: title })).getByRole("button", { name: "查看工单" })));
  await jump("发布校验");
  await click("Reopen");
  expect(calls).toContainEqual({ method: "inbox.resolve_proposal", params: {
    proposal_id: "ticket:tk:7", action: "approve", option: "Reopen" } });
  await click("关闭");
  replies["ticket.get"] = ticketDetail(review);
  await jump("等待复核");
  expect(screen.getByRole("dialog").textContent).toContain("等待复核");
  expect(screen.queryByText("是否重开")).toBeNull();
});

it("Tickets scopes Worker decisions and late feedback to content_id and opens Run, Delivery and Artifact", async () => {
  const row = { ...ticket, status: "blocked", linked_parent_thread_id: "t", linked_orch_task_id: "build",
    linked_run_id: "r1", latest_artifact_id: "art" } as const;
  const delivery: WorkerDelivery = { exec_node_id: "remote", run_id: "r1", mount_id: "mnt", branch: "work/one",
    retained: true, worktree_path_ref: "tree-one", baseline_sha: null, commit_sha: null, verified: false, omitted: [], artifact: null };
  let fail!: (error: Error) => void;
  const { calls, push, replies } = await openTicket(row, { "orchestrator.tasks_list": panelData({ ...task, delivery, pending_gate: gate }),
    "orchestrator.gate_resolve": new Promise(resolve => { fail = resolve; }),
    "mesh.list_artifacts": [{ artifact_id: "art", issue_id: "tk", thread_id: "t", file_name: "bundle.patch", byte_size: 48 }] });
  typeIn("答复", "旧答案");
  await click("提交答复");
  replies["orchestrator.tasks_list"] = panelData({ ...task, delivery, pending_gate: { ...gate, content_id: "second" } });
  await act(async () => push("event.orchestrator_updated", update));
  await act(async () => fail(new Error("旧卡失败")));
  expect(screen.getByLabelText<HTMLTextAreaElement>("答复").value).toBe("");
  expect(screen.queryByRole("alert")).toBeNull();
  typeIn("答复", "新的意见");
  replies["orchestrator.gate_resolve"] = { resolved: true };
  await click("提交答复");
  expect(calls.findLast(c => c.method === "orchestrator.gate_resolve")?.params).toMatchObject({
    content_id: "second", request_id: "q1", reply: "新的意见", run_id: "r1" });
  await click("WorkerRun");
  expect(screen.getByText(/Run r1/)).toBeTruthy();
  await click("Delivery");
  expect(screen.getByText(/tree-one/)).toBeTruthy();
  await click("Artifact");
  expect(screen.getByText(/bundle.patch/)).toBeTruthy();
});

it("Tickets keeps the same creation UUID across transport loss and binds Room, mount and Bot", async () => {
  const row = { ...ticket, group_id: "r", project_id: "p", mount_id: "mnt" };
  const { replies, calls } = await mountRooms({ ...ticketData(row),
    "project.list": [{ project_id: "p", name: "发行" }],
    "mount.list": [{ mount_id: "mnt", label: "主挂载", project_id: "p", node_id: "local", local_path: "/work" }],
    "ticket.create": Object.assign(new Error("timeout"), { code: 408 }), "ticket.assign": row });
  await click("工单");
  await click("新建工单");
  typeIn("标题", "发布校验");
  typeIn("关联 Room", "r");
  typeIn("关联项目", "p");
  typeIn("关联挂载", "mnt");
  typeIn("指派对象", "bot:bot-1");
  await click("创建工单");
  replies["ticket.create"] = row;
  await click("创建工单");
  const creates = calls.filter(c => c.method === "ticket.create").map(c => c.params);
  expect(creates).toEqual([expect.objectContaining({ title: "发布校验", request_id: uuid, group_id: "r", project_id: "p", mount_id: "mnt" }),
    creates[0]]);
  expect(calls).toContainEqual({ method: "ticket.assign", params: { ...ticketBase, assignee_kind: "bot", assignee_id: "bot-1",
    assignee_node_id: "remote" } });
});

it("Tickets refuses writes after a remote host disappears and lets the owner re-check from the drawer", async () => {
  const { calls, replies } = await openTicket({ ...ticket, host_node_id: "remote" }, remoteReplies);
  replies["hosts.list"] = { ...hosts, servers: [{ ...server, online: false }] };
  await click("认领");
  expect(screen.getByRole("dialog").textContent).toContain("宿主离线 · 只读镜像");
  expect(calls.map(c => c.method)).not.toContain("ticket.claim");
  replies["hosts.list"] = hosts;
  await click("刷新同步");
  expect(screen.getByRole("dialog").textContent).toContain("宿主在线");
});

it("Tickets rejects a stale detail and rebases an open form only on explicit refresh", async () => {
  const { replies, push, calls } = await openTicket();
  await click("评论");
  typeIn("评论内容", "正在输入");
  const snapshot = { ...ticket, revision: 10, host_seq: 15, title: "新标题" };
  replies["ticket.get"] = ticketDetail(snapshot);
  await act(async () => push("event.ticket_updated", { ...snapshot, snapshot, event: {} }));
  await click("发送评论");
  expect(calls.map(c => c.method)).not.toContain("ticket.comment");
  expect(screen.getByRole("alert").textContent).toContain("版本冲突");
  replies["ticket.get"] = ticketDetail(ticket);
  await click("刷新同步");
  expect(screen.getByRole("dialog").textContent).toContain("新标题");
  expect(screen.getByLabelText<HTMLTextAreaElement>("评论内容").value).toBe("正在输入");
  replies["ticket.get"] = ticketDetail(snapshot);
  replies["ticket.comment"] = { ...snapshot, revision: 11 };
  await click("刷新同步");
  await click("发送评论");
  expect(calls).toContainEqual({ method: "ticket.comment", params: { ...ticketBase, expected_revision: 10, body_md: "正在输入" } });
});

it("Tickets projects a cached Room list even while the goal owner is unreachable", async () => {
  const row = { ...ticket, group_id: "r", host_node_id: "gone" };
  await mountRooms({ ...ticketData(row), "group.goal_get": Object.assign(new Error("offline"), { code: 408 }) });
  await click("打开群聊 校对组");
  await click("目标");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "新建任务" }).disabled).toBe(true);
  await click("发布校验");
  expect(screen.getByRole("dialog", { name: "工单详情" }).textContent).toContain("宿主离线 · 只读镜像");
});

it("Tickets filters unrelated Bot pushes while a ticket proposal keeps Inbox live with Bots off", async () => {
  const row = { ...ticket, status: "blocked", active_proposal_id: "ticket:tk:7" } as const;
  const { push } = await mount(false, undefined, [], ticketData(row), false);
  push("event.inbox_item", offer);
  await click("审批");
  expect(screen.getByText("发布校验")).toBeTruthy();
  expect(screen.queryByText(/创建 Bot · Reviewer/)).toBeNull();
});

it("Tickets preserves paged audit history and asks for the next sequence after a byte-limited short page", async () => {
  const { calls } = await openTicket(ticket, { "ticket.events": ({ after_seq }: { after_seq: number }) =>
    after_seq >= 2 ? [] : [{ ticket_id: "tk", host_node_id: "local", seq: after_seq + 1, event_kind: "comment",
      payload: { body_md: after_seq ? "后续记录" : "首条记录" }, created_at_ms: 1 }] });
  expect(screen.getByText("首条记录")).toBeTruthy();
  await click("加载更多事件");
  expect(screen.getByText("后续记录")).toBeTruthy();
  expect(calls).toContainEqual({ method: "ticket.events", params: { ticket_id: "tk", host_node_id: "local", after_seq: 1, limit: 30 } });
});

it("Tickets keeps the host verification diagnosis and reviewer after a 409", async () => {
  await openTicket({ ...myTicket, status: "in_progress", mount_id: "mnt" }, { ...remoteReplies,
    "ticket.submit_review": new Error("Verification exited 1: test failed") });
  await click("提交验收");
  typeIn("验收人", "human:remote");
  await click("确认提交");
  expect(screen.getByRole("alert").textContent).toContain("Verification exited 1: test failed");
  await click("刷新同步");
  expect(screen.getByLabelText<HTMLSelectElement>("验收人").value).toBe("human:remote");
});

it("Tickets requests remote artifacts with the authorized parent and rejects unrelated metadata", async () => {
  const row = { ...ticket, host_node_id: "remote", linked_parent_thread_id: "parent", linked_run_id: "run",
    latest_artifact_id: "art" };
  const { calls } = await openTicket(row, { ...remoteReplies, "mesh.list_artifacts": [
    { artifact_id: "art", issue_id: "tk", thread_id: "unrelated", file_name: "wrong.patch" },
    { artifact_id: "art", issue_id: "tk", thread_id: "parent", file_name: "right.patch", byte_size: 198 },
  ] });
  await click("Artifact");
  expect(calls).toContainEqual({ method: "mesh.list_artifacts",
    params: { target_node_id: "remote", thread_id: "parent", issue_id: "tk" } });
  expect(screen.queryByText(/wrong.patch/)).toBeNull();
  expect(screen.getByText(/right.patch/).textContent).toContain("198 B");
});

it("Tickets preserves linked Worker gate and artifact metadata in the native Room projection", async () => {
  const row = { ...ticket, group_id: "r", ticket_id: "check", linked_parent_thread_id: "t", status: "in_progress",
    linked_run_id: "run", linked_orch_task_id: "worker" } as const;
  const { replies, push } = await mountRooms({ ...ticketData(row), "group.goal_get": goal, "group.task_list": [checklist] });
  await click("打开群聊 校对组");
  await click("目标");
  const item = () => screen.getByRole("article", { name: "发布校验" });
  expect(item().textContent).toMatch(/产物 · bundle.*待审批/);
  replies["group.task_list"] = [{ ...checklist, linked_run_id: "another" }];
  await act(async () => push("event.group_goal_updated", { group_id: "r" }));
  expect(item().textContent).not.toMatch(/bundle|待审批/);
});

it("Tickets never rewrites a multiline verification command or untouched CRLF body when rebasing a title", async () => {
  const original = { ...ticket, description_md: "first\r\nsecond", verify_commands: ["export CHECK_SCOPE=all\nnode verify.js", "  pnpm test  "] };
  const { calls, replies } = await openTicket(original, { "ticket.update": new Error("conflict") });
  await click("编辑工单");
  typeIn("标题", "修正标题");
  await click("保存修改");
  replies["ticket.get"] = ticketDetail({ ...original, revision: 8, verify_commands: ["pnpm lint"] });
  await click("刷新同步");
  await click("保存修改");
  expect(calls.filter(c => c.method === "ticket.update").map(c => c.params)).toEqual([
    { ...ticketBase, title: "修正标题" }, { ...ticketBase, expected_revision: 8, title: "修正标题" }]);
});

it("Tickets replays the original revision and UUID when the committed comment arrives before a lost receipt", async () => {
  let timeout!: (error: Error) => void;
  const { calls, push, replies } = await openTicket(ticket, { "ticket.comment": new Promise(resolve => { timeout = resolve; }) });
  await click("评论");
  typeIn("评论内容", "只发一次");
  await click("发送评论");
  const snapshot = { ...ticket, revision: 8, host_seq: 10 };
  replies["ticket.get"] = ticketDetail(snapshot);
  await act(async () => push("event.ticket_updated", { ...snapshot, snapshot, event: {} }));
  await act(async () => timeout(Object.assign(new Error("timeout"), { code: 408 })));
  await click("刷新同步");
  replies["ticket.comment"] = snapshot;
  await click("发送评论");
  const comments = calls.filter(c => c.method === "ticket.comment").map(c => c.params);
  expect(comments).toEqual([{ ...ticketBase, body_md: "只发一次" }, comments[0]]);
});

it("Tickets never applies review findings to a different pending review after sync", async () => {
  const review = { review_id: "first", verdict: "pending", round: 1, reviewer_id: "local", reviewer_node_id: "local" };
  const { calls, replies, push } = await openTicket(reviewTicket, { "ticket.get": { ...ticketDetail(reviewTicket), reviews: [review] } });
  await click("打回返工");
  typeIn("返工意见", "第一轮不符");
  const snapshot = { ...reviewTicket, revision: 10, host_seq: 15, rework_count: 2 };
  replies["ticket.get"] = { ...ticketDetail(snapshot), reviews: [{ ...review, review_id: "second", round: 2 }] };
  await act(async () => push("event.ticket_updated", { ...snapshot, snapshot, event: {} }));
  await click("刷新同步");
  expect(screen.getByLabelText<HTMLTextAreaElement>("返工意见").value).toBe("第一轮不符");
  await click("确认打回");
  expect(calls.map(c => c.method)).not.toContain("ticket.review");
  expect(screen.getByRole("alert").textContent).toContain("验收轮次");
  await click("返回");
  await click("打回返工");
  expect(screen.getByLabelText<HTMLTextAreaElement>("返工意见").value).toBe("");
});

it("Tickets keeps Room Worker decisions when a responding owner is missing from the cached host list", async () => {
  const row = { ...ticket, host_node_id: "peer", group_id: "r", ticket_id: "check", linked_parent_thread_id: "t",
    status: "in_progress", linked_run_id: "run", linked_orch_task_id: "worker" } as const;
  await mountRooms({ ...ticketData(row), "group.goal_get": goal, "group.task_list": [checklist] });
  await click("打开群聊 校对组");
  await click("目标");
  const item = screen.getByRole("article", { name: "发布校验" });
  expect(item.textContent).toMatch(/产物 · bundle.*待审批/);
  expect(within(item).getByRole<HTMLButtonElement>("button", { name: "更新任务" }).disabled).toBe(true);
});

it("Tickets keeps native Room rows if only the supplemental Worker query fails", async () => {
  const row = { ...ticket, group_id: "r", linked_parent_thread_id: "t", status: "in_progress", linked_run_id: "run" } as const;
  await mountRooms({ ...ticketData(row), "group.goal_get": goal,
    "group.task_list": Object.assign(new Error("unavailable"), { code: 408 }) });
  await click("打开群聊 校对组");
  await click("目标");
  expect(screen.getByRole("article", { name: "发布校验" }).textContent).toContain("先构建");
  expect(screen.getByRole("status").textContent).toContain("Worker");
});

it("Tickets never removes an existing invalid command implicitly when saving unrelated edits", async () => {
  const { calls } = await openTicket({ ...ticket, verify_commands: ["   ", ""] }, { "ticket.update": ticket });
  await click("编辑工单");
  typeIn("标题", "只改标题");
  await click("保存修改");
  expect(calls.find(c => c.method === "ticket.update")?.params).toEqual({ ...ticketBase, title: "只改标题" });
});

it("Tickets starts a separate request for identical findings in a new review round after a lost receipt", async () => {
  const review = { review_id: "first", verdict: "pending", round: 1, reviewer_id: "local", reviewer_node_id: "local" };
  const { calls, replies, push } = await openTicket(reviewTicket, { "ticket.get": { ...ticketDetail(reviewTicket), reviews: [review] },
    "ticket.review": Object.assign(new Error("timeout"), { code: 408 }) });
  async function reject() {
    await click("打回返工");
    typeIn("返工意见", "相同意见");
    await click("确认打回");
  }
  await reject();
  const snapshot = { ...reviewTicket, revision: 10, host_seq: 15, rework_count: 2 };
  replies["ticket.get"] = { ...ticketDetail(snapshot), reviews: [{ ...review, review_id: "second", round: 2 }] };
  await act(async () => push("event.ticket_updated", { ...snapshot, snapshot, event: {} }));
  await click("刷新同步");
  await click("返回");
  await reject();
  const reviews = calls.filter(c => c.method === "ticket.review").map(c => c.params as { request_id: string });
  expect(reviews[1]).toMatchObject({ expected_revision: 10, findings_md: "相同意见", request_id: uuid });
  expect(reviews[1]?.request_id).not.toBe(reviews[0]?.request_id);
});

const approvalMethods = ["inbox.resolve_proposal", "orchestrator.gate_resolve"] as const;
async function pendingTicketApproval(method: typeof approvalMethods[number]) {
  const proposal = { kind: "decision_gate", proposal_id: "ticket:tk:7", title: "裁决", thread_id: "", bot_id: "",
    summary_md: "是否重开", options: ["Reopen", "Cancel"], created_at_ms: 1, project_id: null };
  const inbox = method === "inbox.resolve_proposal";
  const row: TicketRecord = { ...ticket, status: "blocked", ...(inbox ? { active_proposal_id: proposal.proposal_id } :
    { linked_parent_thread_id: "t", linked_orch_task_id: "build", linked_run_id: "r1" }) };
  const other = { ...ticket, ticket_id: "another", display_seq: 43, title: "另一张工单" };
  let fail!: (error: Error) => void;
  const app = await openTicket(row, { "ticket.list": [row, other], "inbox.list_proposals": [proposal],
    "orchestrator.tasks_list": panelData({ ...task, pending_gate: gate }), [method]: new Promise(resolve => { fail = resolve; }) });
  if (!inbox) typeIn("答复", "一区");
  await click(inbox ? "Reopen" : "提交答复");
  expect(app.calls.find(c => c.method === method)?.params).toMatchObject(
    inbox ? { proposal_id: "ticket:tk:7" } : { content_id: "content-1", reply: "一区" });
  return { fail, other, replies: app.replies };
}

it.each(approvalMethods)("Tickets #137 locks all drawer exits during %s and unlocks on failure", async method => {
  const { fail } = await pendingTicketApproval(method);
  const drawer = screen.getByRole("dialog", { name: "工单详情" });
  await click("关闭");
  expect(drawer.isConnected).toBe(true);
  fireEvent.keyDown(drawer, { key: "Escape" });
  expect(drawer.isConnected).toBe(true);
  fireEvent.pointerDown(document.querySelector(".veil")!, { button: 0, pointerType: "mouse" });
  expect(drawer.isConnected).toBe(true);
  await act(async () => fail(new Error("审批被拒绝")));
  expect(within(drawer).getByRole("alert").textContent).toMatch(/审批被拒绝|请求已过期/);
  await click("关闭");
  expect(drawer.isConnected).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(approvalMethods)("Tickets #137 reports late %s failures after an external drawer switch", async method => {
  const { fail, other, replies } = await pendingTicketApproval(method);
  replies["ticket.get"] = ticketDetail(other);
  await act(async () => fireEvent.click(screen.getByText("另一张工单")));
  expect(screen.getByRole("dialog").textContent).toContain("另一张工单");
  await act(async () => fail(new Error("审批被拒绝")));
  expect(within(screen.getByRole("dialog")).queryByRole("alert")).toBeNull();
  await click("关闭");
  expect(screen.getByRole("alert").textContent).toMatch(/#42.*(审批被拒绝|请求已过期)/);
});

it.each([true, false])("Tickets #137 refreshes the Room host before reloading tasks (cached=%s)", async cached => {
  const row = { ...ticket, group_id: "r", host_node_id: "remote" };
  const { calls, replies } = await mountRooms({ ...ticketData(row),
    "group.goal_get": cached ? goal : Object.assign(new Error("offline"), { code: 408 }),
    "hosts.list": { ...hosts, servers: cached ? [{ ...server, online: false }] : [] } });
  await click("打开群聊 校对组");
  await click("目标");
  const create = screen.getByRole<HTMLButtonElement>("button", { name: "新建任务" });
  expect(create.disabled).toBe(true);
  let online!: (value: typeof hosts) => void;
  replies["group.goal_get"] = goal;
  replies["hosts.list"] = new Promise(resolve => { online = resolve; });
  const start = calls.length;
  await click("刷新任务");
  await click("刷新任务");
  const reads = () => calls.slice(start).map(c => c.method).filter(m => m === "hosts.list" || m === "group.goal_get");
  expect(reads()).toEqual(["hosts.list"]);
  expect(create.disabled).toBe(true);
  await act(async () => online(hosts));
  expect(reads()).toEqual(["hosts.list", "group.goal_get"]);
  expect(calls.slice(start)).toContainEqual({ method: "ticket.list", params: { group_id: "r", offset: 0, limit: 30 } });
  expect(create.disabled).toBe(false);
  expect(screen.queryByText("宿主离线 · 只读镜像")).toBeNull();
});

it("Tickets #137 clears list busy state immediately on disconnect during ticket.list", async () => {
  const { socket } = await mount(false, undefined, [], { "ticket.list": new Promise(() => {}) }, false);
  await click("工单");
  const list = screen.getByRole("region", { name: "工单" });
  expect(list.getAttribute("aria-busy")).toBe("true");
  act(() => socket.onclose!());
  expect(list.getAttribute("aria-busy")).toBe("false");
  expect(screen.queryByText("同步工单中…")).toBeNull();
});

it("Tickets #137 clears detail and timeline busy states on disconnect during both reads", async () => {
  const pending = new Promise(() => {});
  const { socket } = await openTicket(ticket, { "ticket.get": pending, "ticket.events": pending });
  const detail = screen.getByRole("dialog").querySelector(".ticket-detail")!;
  const timeline = screen.getByRole("region", { name: "事件时间线" });
  expect(detail.getAttribute("aria-busy")).toBe("true");
  const loadingEvents = timeline.getAttribute("aria-busy");
  act(() => socket.onclose!());
  expect(detail.getAttribute("aria-busy")).toBe("false");
  expect(loadingEvents).toBe("true");
  expect(timeline.getAttribute("aria-busy")).toBe("false");
  expect(detail.textContent).toContain("宿主离线 · 只读镜像");
});

it("Tickets #137 prevents closing a dependency block", async () => {
  await openTicket({ ...ticket, status: "blocked", block_kind: "deps", deps: ["setup"] });
  expect(screen.queryByRole("button", { name: "关闭工单" })).toBeNull();
});

it("Tickets #137 assigns an unclaimed block with Bots off", async () => {
  const { calls } = await openTicket({ ...ticket, status: "blocked", block_kind: "manual" }, { "ticket.assign": myTicket });
  await click("指派");
  expect(screen.getByLabelText<HTMLSelectElement>("指派对象").querySelector('option[value^="bot:"]')).toBeNull();
  typeIn("指派对象", "human:local");
  await click("确认指派");
  expect(calls).toContainEqual({ method: "ticket.assign", params: { ...ticketBase,
    assignee_kind: "human", assignee_id: "local", assignee_node_id: "local" } });
});

it("Tickets #137 prevents submitting an assignment after a concurrent claim and refresh", async () => {
  const { calls, replies, push } = await openTicket({ ...ticket, status: "blocked", block_kind: "manual" });
  await click("指派");
  typeIn("指派对象", "human:local");
  const snapshot: TicketRecord = { ...ticket, revision: 8, host_seq: 10, status: "claimed", claimed_by_id: "remote" };
  replies["ticket.get"] = ticketDetail(snapshot);
  await act(async () => push("event.ticket_updated", { ...snapshot, snapshot, event: {} }));
  await click("刷新同步");
  expect(screen.getByRole("button", { name: "确认指派" }).matches(":disabled")).toBe(true);
  await click("确认指派");
  expect(calls.map(c => c.method)).not.toContain("ticket.assign");
});

it.each([{ claimed_by_id: "local" }, { block_kind: "rework_exhausted" as const }, { active_proposal_id: "ticket:tk:7" }])(
  "Tickets #137 hides assignment on a protected block %j", async fields => {
    await openTicket({ ...ticket, status: "blocked", ...fields });
    expect(screen.queryByRole("button", { name: "指派" })).toBeNull();
  });

it("Tickets #137 skips offline artifact requests and disables blocked assignment", async () => {
  const { calls } = await openTicket({ ...ticket, status: "blocked", host_node_id: "gone", latest_artifact_id: "art" });
  await click("Artifact");
  expect(calls.map(c => c.method)).not.toContain("mesh.list_artifacts");
  expect(screen.getByText(/art · 宿主离线/).textContent).toContain("无法查看");
  expect(screen.getByRole("button", { name: "指派" }).matches(":disabled")).toBe(true);
});
