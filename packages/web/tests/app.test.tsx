import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DiffFile, NodeAgentSlotConfig, NodeSettingsSnapshot, PermissionRequest, ReviewBatchSubmission } from "@hitch/protocol";
import { App } from "../src/App";

const codex: NodeAgentSlotConfig = {
  adapter: { slot: "codex" }, label: "Codex", enabled: true, binary_path: null,
  default_model: null, default_effort: null, default_provider: null, args: [], extra_env: {},
  opens_as: "follow_default", tui_command: null, tui_extra_args: [],
};
const settings: NodeSettingsSnapshot = {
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
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.head.innerHTML = "";
});

async function mount(compact = false, onBackgroundPermission?: (request: PermissionRequest) => void, ids = ["t"],
  initial: Record<string, unknown> = {}) {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ node_id: "local", display_name: "Local" }) }));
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
    "board.comment_list": [],
    "mesh.list_artifacts": [],
    "group.list": [],
    "bot.list": [],
    "bot.binding_list": [],
    "bot.mind_history": ({ bot_id }: { bot_id: string }) => ({ bot_id, session_frozen: false, commits: [] }),
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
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
        const body = value instanceof Error ? { error: { code: 409, message: value.message } } : { result: value };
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
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: label })); });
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
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

it("retains the full review across navigation, resize, refresh and RPC failure, then streams the new turn", { timeout: 15_000 }, async () => {
  const { calls, replies, push, media } = await mount();
  const event = { thread_id: "t", turn_id: "turn", item_id: null, created_at_ms: 1 };
  replies["thread.subscribe"] = [{ ...event, seq: 1, event_kind: "turn_completed", payload: {} }];
  replies["workspace.diff"] = changes;
  await click("Codex · t");
  await click("变更");
  expect(calls.at(-1)).toEqual({ method: "workspace.diff", params: { thread_id: "t", turn_id: "turn" } });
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
  for (const page of ["工作区", "审批", "设备设置"]) {
    await click(page);
    await click("变更");
    expect(screen.getByText("待发批注 · 3")).toBeTruthy();
    expect(screen.getByDisplayValue("three")).toBeTruthy();
  }
  act(() => {
    media.matches = true;
    media.dispatchEvent(new Event("change"));
  });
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
  await click("变更");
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
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Diff" }), { button: 0 });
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
  await click("展开审阅");
  expect(screen.getByDisplayValue("first draft")).toBeTruthy();
  act(() => {
    media.matches = false;
    media.dispatchEvent(new Event("change"));
  });
  replies["thread.subscribe"] = [{ ...event, thread_id: "other" }];
  await click("工作区");
  await click("Codex · other");
  await click("变更");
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
  await click("工作区");
  await click("Codex · t");
  await click("变更");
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
  const { calls, replies } = await mount();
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
  replies["node.settings_patch"] = { ...settings, config_revision: 9 };
  for (const [label, value] of fields) {
    const input = form().getByLabelText<HTMLInputElement>(label);
    expect(input.value).toBe(value);
    fireEvent.change(input, { target: { value: label === "默认模型" ? "" : "  " } });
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
  push("event.inbox_updated", { pending: [second, request] });
  await click("工作区");
  await click("审批");
  expect((screen.getByLabelText("拒绝理由 r1") as HTMLTextAreaElement).value).toBe("保留文件");
  expect((screen.getByLabelText("拒绝理由 r2") as HTMLTextAreaElement).value).toBe("");
  await act(async () => { fireEvent.click(screen.getAllByText("允许本次")[0]!); });
  replies["inbox.list"] = [];
  await click("拒绝并继续");
  expect(calls.filter(c => c.method === "inbox.resolve_permission").map(c => c.params)).toEqual([
    { target_node_id: "local", request_id: "r2", decision: "allow_once" },
    { target_node_id: "local", request_id: "r1", decision: "reject_once", reason: "保留文件" },
  ]);
  push("event.inbox_updated", { pending: [second] });
  await click("中止本轮");
  expect(calls).toContainEqual({ method: "thread.cancel", params: { thread_id: "t", turn_id: "turn" } });
});

it("synchronizes both themes, favicon and browser chrome and opens mobile Diff", async () => {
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
  await click("新建对话");
  expect(screen.queryByRole("dialog")).toBeNull();
  await click("变更");
  expect(screen.getByRole("button", { name: "变更" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByRole("button", { name: "切换侧栏" })).toBeNull();
  expect(screen.getByText(/当前对话未绑定 Git 仓库，暂无代码变更/)).toBeTruthy();
  await click("切换检查器");
  expect(screen.getByRole("dialog", { name: "检查器" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Diff" })).toBeTruthy();
});

it("keeps unsent text on a new thread when the gateway refuses a prompt", async () => {
  const { replies } = await mount();
  replies["thread.create"] = { thread_id: "new", origin_node_id: "local", adapter: { slot: "codex" } };
  replies["thread.subscribe"] = [];
  replies["thread.prompt"] = new Error("Thread busy");
  fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Retry this" } });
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
  fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Hello" } });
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
  await click("变更");
  expect(screen.getByText("此对话暂无可审阅的轮次")).toBeTruthy();
  await click("工作区");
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
  expect(screen.getByText("终端").getAttribute("aria-pressed")).toBe("true");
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
  expect(screen.getByText("聊天").getAttribute("aria-pressed")).toBe("true");
  typeIn("Agent", "system_pi");
  expect(screen.getByText("终端").getAttribute("aria-pressed")).toBe("true");
  await click("聊天");
  expect(screen.getByText("聊天").getAttribute("aria-pressed")).toBe("true");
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
  fireEvent.click(within(tabs).getByRole("button", { name: "Split Right" }));
  expect(screen.getByText("chat text")).toBeTruthy();
  const shell = { ...tui, pty_id: "s", title: "bash", session_kind: { kind: "plain_shell", shell_override: null } };
  replies["pty.spawn"] = shell;
  replies["pty.attach"] = { ...shell, snapshot_base64: "" };
  await act(async () => { fireEvent.keyDown(window, { ctrlKey: true, code: "Backquote" }); });
  const drawer = screen.getByLabelText("终端抽屉");
  expect(drawer.querySelector(".xterm")).toBeTruthy();
  expect(calls).toContainEqual({ method: "pty.spawn", params: expect.objectContaining({ cwd: "/example", session_kind: shell.session_kind }) });
  expect(document.querySelectorAll(".xterm")).toHaveLength(2);
  fireEvent.click(within(tabs).getByRole("button", { name: "Split Down" }));
  expect(screen.getByLabelText("Split Down").getAttribute("aria-pressed")).toBe("true");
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
  await act(async () => { fireEvent.click(within(tabs).getByRole("button", { name: "关闭 Terminal Worker · Pi" })); });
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

it("discards late device snapshots, handles remote revision conflicts and clones only public provider fields", async () => {
  const { calls, replies } = await mount(false, undefined, [], remoteReplies);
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
  expect(calls.at(-1)).toEqual({ method: "node.agents_probe", params: { target_node_id: "remote" } });
  await click("从本机克隆 Provider 配置到此设备");
  expect(calls.at(-1)).toEqual({ method: "node.builtin_pi_providers_get", params: { target_node_id: "local" } });
  expect(screen.getByText(/本机密钥不可读/)).toBeTruthy();
  expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
  typeIn("API Key", "new-test-key");
  replies["node.builtin_pi_providers_put"] = { node_id: "remote", config_revision: 22, providers: [provider] };
  await click("确认克隆并保存");
  expect(calls.at(-1)).toEqual({ method: "node.builtin_pi_providers_put", params: {
    target_node_id: "remote", expected_revision: 21, api_keys: { example: "new-test-key" },
    providers: [{ ...provider, has_api_key: false }],
  } });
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
  expect(calls.at(-1)).toEqual({ method, params: { target_node_id: "local", expected_revision: 7,
    providers: [changed], api_keys: { example: "replacement" } } });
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
  expect(within(screen.getByLabelText("会话标签")).getByText("DevBox · zsh")).toBeTruthy();
  cleanup();
  const { calls, replies } = await mount(false, undefined, [], { ...initial,
    "pty.list": ({ target_node_id }: { target_node_id: string }) => target_node_id === "remote" ? [shell] : [] });
  await waitFor(() => expect(calls).toContainEqual(attach));
  await click("关闭 DevBox · zsh");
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
  const { calls, replies, push } = await mount(false, undefined, ["t"], { ...remoteReplies, "thread.subscribe": [] });
  await click("Codex · t");
  await click("换引擎接力");
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.queryByRole("option", { name: "Claude" })).toBeNull();
  await act(async () => { fireEvent.change(dialog.getByLabelText("目标设备"), { target: { value: "remote" } }); });
  expect(dialog.getByRole("option", { name: "Remote Codex" })).toBeTruthy();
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

it("operates Projects, Multi-Mounts, Kanban Board, VerifyGate, Steer and preserves live chat events across board pushes", async () => {
  const proj = {
    project_id: "p1", name: "Hitch v2", conventions_path: "AGENTS.md",
    max_auto_cycles: 3, verify_commands: ["cargo test"], mount_count: 1, active_issue_count: 1, last_hlc_key: "1",
  };
  const mountItem = {
    mount_id: "m1", project_id: "p1", node_id: "local", role: "primary-dev",
    local_path: "/srv/hitch", strategy_kind: "git_worktree",
    worktree_include: [], setup_commands: [], verify_commands: ["cargo test"], last_hlc_key: "1", deleted: false,
  };
  const issue = {
    issue_id: "i1", project_id: "p1", parent_issue_id: null, title: "Ship Board UI",
    description_md: "Build M5 board", column_state: "in_progress", target_mount_id: "m1",
    blocked_by: [], assigned_profile: null, auto_retry_count: 2, verify_receipt: null, last_hlc_key: "1", deleted: false,
  };
  const { calls, replies, push } = await mount(false, undefined, ["t"], {
    "project.list": [proj],
    "mount.list": [mountItem],
    "board.issue_list": [issue],
    "thread.subscribe": [{ thread_id: "t", turn_id: "turn1", seq: 1, item_id: null,
      event_kind: "assistant_delta", payload: { text: "Active chat ledger" }, created_at_ms: 1 }],
  });

  // Open chat thread first so we can verify Pure Alma ledger invariant later
  await click("Codex · t");
  expect(screen.getByText("Active chat ledger")).toBeTruthy();

  // Navigate to Board workbench
  await click("看板");
  expect(screen.getByText("/srv/hitch")).toBeTruthy();
  await click("Ship Board UI");
  expect(calls).toContainEqual({ method: "board.comment_list", params: { issue_id: "i1" } });

  // Type Steer draft, then receive live event.board_updated -> draft MUST NOT be wiped!
  typeIn("评论或纠偏内容", "Do not drop this steer");
  push("event.board_updated", {
    project_id: "p1",
    issue: { ...issue, last_hlc_key: "2" },
    latest_comment: {
      comment_id: "c-live", issue_id: "i1", author_kind: "worker", author_id: "w1",
      is_steer: false, body_md: "Live worker update", artifact_ids: [], created_at_ms: 10,
    },
  });
  expect(screen.getByText("Live worker update")).toBeTruthy();
  expect((screen.getByLabelText("评论或纠偏内容") as HTMLTextAreaElement).value).toBe("Do not drop this steer");

  // Submit Steer comment
  replies["board.comment_add"] = {
    comment_id: "c-steer", issue_id: "i1", author_kind: "human", author_id: "Local",
    is_steer: true, body_md: "Do not drop this steer", artifact_ids: [], created_at_ms: 20,
  };
  fireEvent.click(screen.getByRole("checkbox", { name: /Steer（运行中纠偏注入）/ }));
  await click("发送 Steer 纠偏");
  expect(calls.at(-1)).toEqual({
    method: "board.comment_add",
    params: {
      issue_id: "i1", author_kind: "human", author_id: "Local",
      is_steer: true, body_md: "Do not drop this steer", artifact_ids: [],
    },
  });

  // Move InProgress -> InReview with gate failure + loop_halted
  const failReceipt = {
    mount_id: "m1", executed_on_node: "local", git_tree_oid: "1122334455667788",
    commands_run: ["cargo test"], exit_code: 1, duration_ms: 500, stderr_tail: "assert failed",
  };
  replies["board.issue_move"] = {
    issue: { ...issue, column_state: "blocked", auto_retry_count: 3, verify_receipt: failReceipt, last_hlc_key: "3" },
    gate_passed: false, receipt: failReceipt, loop_halted: true, unlocked_issue_ids: [],
  };
  await click("提交审阅 (InReview)");
  expect(screen.getByRole("alert").textContent).toContain("已触发 3 次返工熔断");
  expect(screen.getByText(/tree: 1122334455/)).toBeTruthy();

  // Verify active chat thread history was NEVER overwritten
  await click("工作区");
  expect(screen.getByText("Active chat ledger")).toBeTruthy();
});

it("manages Bot Studio live updates, mind persistence and takeovers, plus Global Inbox alerts & deep-link Ship & Done", async () => {
  const proj = {
    project_id: "p1", name: "Hitch v2", conventions_path: null,
    max_auto_cycles: 3, verify_commands: [], mount_count: 0, active_issue_count: 1, last_hlc_key: "1",
  };
  const reviewIssue = {
    issue_id: "i-rev", project_id: "p1", parent_issue_id: null, title: "Verify M5 Delivery",
    description_md: "", column_state: "in_review", target_mount_id: null,
    blocked_by: [], assigned_profile: null, auto_retry_count: 0,
    verify_receipt: {
      mount_id: "m1", executed_on_node: "local", git_tree_oid: "9988776655443322",
      commands_run: ["pnpm verify"], exit_code: 0, duration_ms: 300, stderr_tail: null,
    },
    last_hlc_key: "1", deleted: false,
  };
  const bot = {
    bot_id: "b1", name: "Chief-Bot", host_node_id: "local", visible_nodes: ["local"],
    default_profile: "review", soul_sha256: "abc1234567890", memory_sha256: "def1234567890",
    home_thread_id: null, sleep_status: "sleeping", last_active_at_ms: 1, last_hlc_key: "1", deleted: false,
  };
  const { calls, replies, push, socket } = await mount(false, undefined, ["t"], {
    "project.list": [proj],
    "board.issue_list": [reviewIssue],
    "bot.list": [bot],
    "bot.mind_get": {
      bot_id: "b1", soul_md: "# Soul v1", memory_md: "# Mem v1",
      soul_sha256: "abc1234567890", memory_sha256: "def1234567890",
    },
    "thread.subscribe": [{ thread_id: "t", turn_id: "turn1", seq: 1, item_id: null,
      event_kind: "assistant_delta", payload: { text: "Survived reconnect" }, created_at_ms: 1 }],
  });

  // Subscribe to thread first
  await click("Codex · t");
  expect(screen.getByText("Survived reconnect")).toBeTruthy();

  // Push loop_halted & review_ready via event.inbox_item -> badge becomes 1 (existing perm) + 2 = 3
  push("event.inbox_item", {
    kind: "loop_halted", issue_id: "i-halt", project_id: "p1",
    title: "Stuck Task", auto_retry_count: 3, reason: "3x failure", created_at_ms: 10,
  });
  push("event.inbox_item", {
    kind: "review_ready", issue_id: "i-rev", project_id: "p1",
    title: "Verify M5 Delivery", verify_receipt: reviewIssue.verify_receipt, created_at_ms: 20,
  });
  expect(screen.getByRole("button", { name: "审批" }).textContent).toBe("3");

  // Open Inbox -> click "前往看板 Ship & Done" -> deep-links directly to Board + issue detail
  await click("审批");
  expect(screen.getByText("Stuck Task")).toBeTruthy();
  expect(screen.getByText("Verify M5 Delivery")).toBeTruthy();
  await click("前往看板 Ship & Done");
  expect(screen.getByRole("region", { name: "卡片详情" })).toBeTruthy();

  // Execute Ship & Done -> review_ready alert auto-clears (unread badge drops from 3 to 2)
  replies["board.issue_move"] = {
    issue: { ...reviewIssue, column_state: "done", last_hlc_key: "2" },
    gate_passed: true, receipt: reviewIssue.verify_receipt, loop_halted: false, unlocked_issue_ids: [],
  };
  await click("Ship & Done");
  expect(screen.getByRole("button", { name: "审批" }).textContent).toBe("2");

  // Open Bot Studio -> wake bot, fail mind save (retains draft), bind takeover
  await click("Bots");
  expect(screen.getByDisplayValue("# Soul v1")).toBeTruthy();
  replies["bot.wake"] = { ...bot, sleep_status: "awake", last_hlc_key: "2" };
  await click("唤醒 (Wake)");
  expect(calls.at(-1)).toEqual({ method: "bot.wake", params: { bot_id: "b1" } });

  typeIn("SOUL.md", "# Soul Draft Kept");
  replies["bot.mind_put"] = new Error("disk full");
  await click("保存 SOUL & MEMORY");
  expect(screen.getByDisplayValue("# Soul Draft Kept")).toBeTruthy();

  replies["takeover.bind"] = {
    takeover_id: "tk-9", project_id: "p1", bot_id: "b1", role: "lead",
    autonomy_mode: "supervised", allowed_profiles: [], active: true, last_hlc_key: "2",
  };
  await click("接管工程 / 换帅绑定");
  expect(calls.at(-1)).toEqual({
    method: "takeover.bind",
    params: { takeover_id: null, project_id: "p1", bot_id: "b1", role: "lead", autonomy_mode: "supervised", allowed_profiles: [] },
  });

  // Reconnect refreshes M5 snapshots without overwriting active chat thread ledger
  replies["bot.list"] = [{ ...bot, sleep_status: "awake", name: "Chief-Bot-Synced", last_hlc_key: "5" }];
  replies["thread.subscribe"] = [];
  vi.useFakeTimers();
  try {
    act(() => socket.onclose!());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  } finally { vi.useRealTimers(); }
  expect(screen.getAllByText("Chief-Bot-Synced").length).toBeGreaterThanOrEqual(2);
  // Draft edited before reconnect is still preserved!
  expect(screen.getByDisplayValue("# Soul Draft Kept")).toBeTruthy();
  await click("工作区");
  expect(screen.getByText("Survived reconnect")).toBeTruthy();
});

it("handles project/mount CRUD and live bot/takeover/permission inbox_item pushes cleanly", async () => {
  const { calls, replies, push } = await mount(false, undefined, []);
  await click("看板");
  await click("新建工程");
  typeIn("工程名称", "Core Mesh");
  typeIn("规范文件路径", "AGENTS.md");
  replies["project.upsert"] = {
    project_id: "p-new", name: "Core Mesh", conventions_path: "AGENTS.md",
    max_auto_cycles: 3, verify_commands: [], last_hlc_key: "1", deleted: false,
  };
  await click("保存工程");
  expect(calls.at(-1)).toMatchObject({ method: "project.upsert", params: { name: "Core Mesh", conventions_path: "AGENTS.md", max_auto_cycles: 3 } });

  // Live bot_updated & takeover_updated + inbox_item(permission)
  push("event.bot_updated", {
    bot_id: "b-live", name: "Live-Bot", host_node_id: "local", visible_nodes: ["local"],
    default_profile: "default", soul_sha256: null, memory_sha256: null,
    home_thread_id: null, sleep_status: "awake", last_active_at_ms: 1, last_hlc_key: "1", deleted: false,
  });
  push("event.takeover_updated", {
    takeover_id: "tk-live", project_id: "p-new", bot_id: "b-live", role: "lead",
    autonomy_mode: "autonomous", allowed_profiles: [], active: true, last_hlc_key: "1",
  });
  push("event.inbox_item", {
    kind: "permission", request_id: "r-live", node_id: "local", thread_id: "t", turn_id: "turn",
    tool_name: "Write", summary: "write file", options: ["allow_once", "reject_once"], created_at_ms: 5,
  });
  expect(screen.getByRole("button", { name: "审批" }).textContent).toBe("2");

  replies["bot.mind_get"] = { bot_id: "b-live", soul_md: "", memory_md: "", soul_sha256: "", memory_sha256: "" };
  await click("Bots");
  expect(screen.getAllByText("Live-Bot").length).toBeGreaterThanOrEqual(2);
  expect(screen.getByText("autonomous")).toBeTruthy();
});

it("opens cross-node Trace Waterfall from Board issue detail, queries by trace_id and renders Mesh Resource Dashboard", async () => {
  const proj = {
    project_id: "p-m6", name: "Hitch Mesh", conventions_path: "AGENTS.md",
    max_auto_cycles: 3, verify_commands: ["pnpm verify"], mount_count: 0, active_issue_count: 1, last_hlc_key: "1",
  };
  const issue = {
    issue_id: "iss-m6-1", project_id: "p-m6", parent_issue_id: null, title: "Trace Linux+Win Pipeline",
    description_md: "End-to-end distributed trace", column_state: "in_review", target_mount_id: null,
    blocked_by: [], assigned_profile: null, auto_retry_count: 0, verify_receipt: null, last_hlc_key: "1", deleted: false,
  };
  const waterfall = {
    trace_id: "tr-m6-001",
    issue_id: "iss-m6-1",
    started_at_ms: 1000,
    ended_at_ms: 3000,
    total_duration_ms: 2000,
    nodes_involved: ["local", "win-box"],
    spans: [
      {
        span_id: "sp-1", parent_span_id: null, node_id: "local", kind: "worker_run",
        label: "Linux Codex Run", adapter: { slot: "codex" }, status: "completed",
        started_at_ms: 1000, ended_at_ms: 2200, duration_ms: 1200, detail: "linux build ok",
      },
      {
        span_id: "sp-2", parent_span_id: "sp-1", node_id: "win-box", kind: "verify_gate",
        label: "Windows ConPTY Gate", adapter: null, status: "ok",
        started_at_ms: 2200, ended_at_ms: 3000, duration_ms: 800, detail: "windows tests passed",
      },
    ],
  };
  const dashboard = {
    utc_date: "2026-12-25",
    total_spent_usd: 12.5,
    total_spent_micros: 12_500_000,
    online_nodes: 2,
    total_nodes: 2,
    alert_slots: [
      {
        node_id: "local", node_name: "Local", adapter: { slot: "claude" },
        kind: "cooldown", reason: "429 rate limit", remaining_cooldown_ms: 45_000,
        spent_usd: 2.5, cap_usd: 10,
      },
      {
        node_id: "win-box", node_name: "Win-Box", adapter: { slot: "codex" },
        kind: "daily_budget_reached", reason: "daily cap hit", remaining_cooldown_ms: null,
        spent_usd: 10, cap_usd: 10,
      },
    ],
    nodes: [
      {
        node_id: "local", display_name: "Local", online: true, utc_date: "2026-12-25",
        daily_cap_usd: 10, today_spent_usd: 2.5, spent_micros: 2_500_000, cap_micros: 10_000_000,
        budget_reached: false,
        cost_entries: [{ adapter_slot: "codex", provider_name: "openai", input_tokens: 1000, output_tokens: 500, est_cost_usd: 2.5 }],
        cooldowns: [],
        workload: { active_threads: 2, running_workers: 1, open_issues: 3 },
      },
      {
        node_id: "win-box", display_name: "Win-Box", online: true, utc_date: "2026-12-25",
        daily_cap_usd: 10, today_spent_usd: 10, spent_micros: 10_000_000, cap_micros: 10_000_000,
        budget_reached: true,
        cost_entries: [{ adapter_slot: "codex", provider_name: "openai", input_tokens: 5000, output_tokens: 1500, est_cost_usd: 10 }],
        cooldowns: [],
        workload: { active_threads: 1, running_workers: 0, open_issues: 1 },
      },
    ],
  };

  const { calls, replies } = await mount(false, undefined, ["t"], {
    "hosts.list": {
      local_node_id: "local", local_display_name: "Local",
      servers: [{ node_id: "win-box", alias: "Win-Box", endpoint_url: "ws://win:9400", online: true,
        latency_ms: 8, daemon_version: "0.5.0", enabled_agents: [{ slot: "codex" }], reconnect_on_launch: true }],
      ssh_targets: [],
    },
    "project.list": [proj],
    "board.issue_list": [issue],
    "observability.trace_waterfall": waterfall,
    "observability.mesh_dashboard": dashboard,
    "quota.cooldown_clear": quota("local", 2.5),
    "thread.subscribe": [{ thread_id: "t", turn_id: "turn1", seq: 1, item_id: null,
      event_kind: "assistant_delta", payload: { text: "Chat kept during M6" }, created_at_ms: 1 }],
  });

  // Subscribe chat first to verify no overwrite
  await click("Codex · t");
  expect(screen.getByText("Chat kept during M6")).toBeTruthy();

  // Board -> select issue -> click "展开执行追踪瀑布流（Trace）"
  await click("看板");
  await click("Trace Linux+Win Pipeline");
  await click("展开执行追踪瀑布流（Trace）");

  expect(calls).toContainEqual({
    method: "observability.trace_waterfall",
    params: { issue_id: "iss-m6-1", include_remote_nodes: true },
  });
  expect(screen.getByText("tr-m6-001")).toBeTruthy();
  expect(screen.getByText("Linux Codex Run")).toBeTruthy();
  expect(screen.getByText("Windows ConPTY Gate")).toBeTruthy();

  // Direct trace_id query
  replies["observability.trace_waterfall"] = { ...waterfall, trace_id: "tr-direct-9" };
  typeIn("Trace ID", "tr-direct-9");
  await click("查询 Trace");
  expect(calls.at(-1)).toEqual({
    method: "observability.trace_waterfall",
    params: { trace_id: "tr-direct-9", include_remote_nodes: true },
  });
  expect(screen.getByText("tr-direct-9")).toBeTruthy();

  // Switch to Resource Dashboard tab -> loads observability.mesh_dashboard({})
  await act(async () => {
    fireEvent.mouseDown(screen.getByRole("tab", { name: "资源/配额仪表盘" }), { button: 0 });
  });
  expect(calls).toContainEqual({ method: "observability.mesh_dashboard", params: {} });
  expect(screen.getByText("$12.50")).toBeTruthy();
  expect(screen.getByText("2 / 2")).toBeTruthy();
  expect(screen.getByText(/剩余冷却 45s/)).toBeTruthy();
  expect(screen.getByText(/预算超限 · Daily Budget Reached/)).toBeTruthy();

  // Clear cooldown triggers quota.cooldown_clear and refreshes dashboard
  await click("解除冷却");
  expect(calls).toContainEqual({
    method: "quota.cooldown_clear",
    params: { target_node_id: "local", adapter: { slot: "claude" } },
  });

  // Custom UTC date query
  fireEvent.change(screen.getByLabelText("UTC 日期"), { target: { value: "2026-12-20" } });
  await click("查询日期");
  expect(calls.at(-1)).toEqual({
    method: "observability.mesh_dashboard",
    params: { utc_date: "2026-12-20" },
  });

  // Active chat history preserved
  await click("工作区");
  expect(screen.getByText("Chat kept during M6")).toBeTruthy();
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
  expect(rollbackAlert.textContent).toContain("RolledBack");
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
  expect(promotedStatus.textContent).toContain("Promoted");
  expect(promotedStatus.textContent).toContain("0.5.0 -> 0.6.0");
  expect(promotedStatus.textContent).toContain("30000 ms");
  await waitFor(() => expect(screen.getByText(/hitchd 0\.6\.0 · 修订 7/)).toBeTruthy());

  // 3) RPC error is never swallowed
  replies["node.self_upgrade"] = new Error("checksum verification failed on peer");
  await click("一键热升级远端 Daemon");
  expect(screen.getByRole("alert", { name: "热升级错误" }).textContent).toContain("checksum verification failed on peer");
});

it("preserves in-flight delete tombstones when stale reconnect snapshots resolve later", async () => {
  const proj = {
    project_id: "p1", name: "Hitch v2", conventions_path: null,
    max_auto_cycles: 3, verify_commands: [], mount_count: 0, active_issue_count: 2, last_hlc_key: "1",
  };
  const issueA = {
    issue_id: "i-a", project_id: "p1", parent_issue_id: null, title: "Issue A",
    description_md: "", column_state: "todo", target_mount_id: null,
    blocked_by: [], assigned_profile: null, auto_retry_count: 0, verify_receipt: null, last_hlc_key: "1", deleted: false,
  };
  const issueB = { ...issueA, issue_id: "i-b", title: "Issue B" };
  const botA = {
    bot_id: "b-a", name: "Bot A", host_node_id: "local", visible_nodes: ["local"],
    default_profile: "review", soul_sha256: null, memory_sha256: null,
    home_thread_id: null, sleep_status: "sleeping", last_active_at_ms: 1, last_hlc_key: "1", deleted: false,
  };
  const botB = { ...botA, bot_id: "b-b", name: "Bot B" };

  const { replies, push, socket } = await mount(false, undefined, [], {
    "project.list": [proj],
    "board.issue_list": [issueA, issueB],
    "bot.list": [botA, botB],
    "bot.mind_get": { bot_id: "b-b", soul_md: "", memory_md: "", soul_sha256: "", memory_sha256: "" },
  });

  let resolveIssues!: (value: unknown) => void;
  let resolveBots!: (value: unknown) => void;
  replies["board.issue_list"] = () => new Promise(resolve => { resolveIssues = resolve; });
  replies["bot.list"] = () => new Promise(resolve => { resolveBots = resolve; });

  vi.useFakeTimers();
  try {
    act(() => socket.onclose!());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  } finally { vi.useRealTimers(); }

  // Live delete events arrive while reconnect snapshots are still in flight
  push("event.board_updated", {
    project_id: "p1",
    issue: { ...issueA, deleted: true, last_hlc_key: "2" },
    latest_comment: null,
  });
  push("event.bot_updated", { ...botA, deleted: true, last_hlc_key: "2" });

  // Stale snapshots containing the deleted items resolve afterwards
  await act(async () => {
    resolveIssues([issueA, issueB]);
    resolveBots([botA, botB]);
  });

  await click("看板");
  expect(screen.queryByText("Issue A")).toBeNull();
  expect(screen.getByText("Issue B")).toBeTruthy();

  await click("Bots");
  expect(screen.queryByText("Bot A")).toBeNull();
  expect(screen.getAllByText("Bot B").length).toBeGreaterThanOrEqual(1);
});

it("drops offline-deleted items while keeping unrelated in-flight live updates on reconnect", async () => {
  const proj = {
    project_id: "p1", name: "Hitch v2", conventions_path: null,
    max_auto_cycles: 3, verify_commands: [], mount_count: 0, active_issue_count: 2, last_hlc_key: "1",
  };
  const issueA = {
    issue_id: "i-a", project_id: "p1", parent_issue_id: null, title: "Zombie Issue A",
    description_md: "", column_state: "todo", target_mount_id: null,
    blocked_by: [], assigned_profile: null, auto_retry_count: 0, verify_receipt: null, last_hlc_key: "1", deleted: false,
  };
  const issueB = { ...issueA, issue_id: "i-b", title: "Issue B Old" };
  const botA = {
    bot_id: "b-a", name: "Zombie Bot A", host_node_id: "local", visible_nodes: ["local"],
    default_profile: "review", soul_sha256: null, memory_sha256: null,
    home_thread_id: null, sleep_status: "sleeping", last_active_at_ms: 1, last_hlc_key: "1", deleted: false,
  };
  const botB = { ...botA, bot_id: "b-b", name: "Bot B Old" };

  const { replies, push, socket } = await mount(false, undefined, [], {
    "project.list": [proj],
    "board.issue_list": [issueA, issueB],
    "bot.list": [botA, botB],
    "bot.mind_get": { bot_id: "b-b", soul_md: "", memory_md: "", soul_sha256: "", memory_sha256: "" },
  });

  let resolveIssues!: (value: unknown) => void;
  let resolveBots!: (value: unknown) => void;
  replies["board.issue_list"] = () => new Promise(resolve => { resolveIssues = resolve; });
  replies["bot.list"] = () => new Promise(resolve => { resolveBots = resolve; });

  vi.useFakeTimers();
  try {
    act(() => socket.onclose!());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  } finally { vi.useRealTimers(); }

  // Unrelated item B receives a live update while snapshot (where A was deleted offline) is in flight
  push("event.board_updated", {
    project_id: "p1",
    issue: { ...issueB, title: "Issue B Live", last_hlc_key: "3" },
    latest_comment: null,
  });
  push("event.bot_updated", { ...botB, name: "Bot B Live", last_hlc_key: "3" });

  // Authoritative snapshot returns without A and with older B
  await act(async () => {
    resolveIssues([issueB]);
    resolveBots([botB]);
  });

  await click("看板");
  expect(screen.queryByText("Zombie Issue A")).toBeNull();
  expect(screen.getByText("Issue B Live")).toBeTruthy();
  expect(screen.queryByText("Issue B Old")).toBeNull();

  await click("Bots");
  expect(screen.queryByText("Zombie Bot A")).toBeNull();
  expect(screen.getAllByText("Bot B Live").length).toBeGreaterThanOrEqual(1);
  expect(screen.queryByText("Bot B Old")).toBeNull();
});

it("reconciles stale review_ready and loop_halted inbox alerts against authoritative reconnect issue snapshot", async () => {
  const proj = {
    project_id: "p1", name: "Hitch v2", conventions_path: null,
    max_auto_cycles: 3, verify_commands: [], mount_count: 0, active_issue_count: 3, last_hlc_key: "1",
  };
  const receipt = {
    mount_id: "m1", executed_on_node: "local", git_tree_oid: "9988776655443322",
    commands_run: ["pnpm verify"], exit_code: 0, duration_ms: 100, stderr_tail: null,
  };
  const issueDoneOffline = {
    issue_id: "i-rev", project_id: "p1", parent_issue_id: null, title: "Completed Offline",
    description_md: "", column_state: "in_review", target_mount_id: null,
    blocked_by: [], assigned_profile: null, auto_retry_count: 0, verify_receipt: receipt, last_hlc_key: "1", deleted: false,
  };
  const issueDeletedOffline = {
    issue_id: "i-del", project_id: "p1", parent_issue_id: null, title: "Deleted Offline",
    description_md: "", column_state: "blocked", target_mount_id: null,
    blocked_by: [], assigned_profile: null, auto_retry_count: 3, verify_receipt: null, last_hlc_key: "1", deleted: false,
  };
  const issueStillHalted = {
    issue_id: "i-keep", project_id: "p1", parent_issue_id: null, title: "Still Halted",
    description_md: "", column_state: "blocked", target_mount_id: null,
    blocked_by: [], assigned_profile: null, auto_retry_count: 3, verify_receipt: null, last_hlc_key: "1", deleted: false,
  };

  const { replies, push, socket } = await mount(false, undefined, [], {
    "project.list": [proj],
    "board.issue_list": [issueDoneOffline, issueDeletedOffline, issueStillHalted],
  });

  push("event.inbox_item", {
    kind: "review_ready", issue_id: "i-rev", project_id: "p1",
    title: "Completed Offline", verify_receipt: receipt, created_at_ms: 10,
  });
  push("event.inbox_item", {
    kind: "loop_halted", issue_id: "i-del", project_id: "p1",
    title: "Deleted Offline", auto_retry_count: 3, reason: "stale halt", created_at_ms: 20,
  });
  push("event.inbox_item", {
    kind: "loop_halted", issue_id: "i-keep", project_id: "p1",
    title: "Still Halted", auto_retry_count: 3, reason: "still blocked", created_at_ms: 30,
  });
  // 1 pending permission + 3 board alerts = 4
  expect(screen.getByRole("button", { name: "审批" }).textContent).toBe("4");

  // On reconnect: i-rev is done, i-del is deleted, i-keep remains blocked
  replies["board.issue_list"] = [
    { ...issueDoneOffline, column_state: "done", last_hlc_key: "2" },
    issueStillHalted,
  ];
  vi.useFakeTimers();
  try {
    act(() => socket.onclose!());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  } finally { vi.useRealTimers(); }

  // Only 1 permission + 1 still-blocked alert remain
  expect(screen.getByRole("button", { name: "审批" }).textContent).toBe("2");
  await click("审批");
  expect(screen.queryByText("Completed Offline")).toBeNull();
  expect(screen.queryByText("Deleted Offline")).toBeNull();
  expect(screen.getByText("Still Halted")).toBeTruthy();
});

it("retains live canonical-HLC bot and takeover updates when stale reconnect snapshots resolve later", async () => {
  const proj = {
    project_id: "p1", name: "Hitch v2", conventions_path: null,
    max_auto_cycles: 3, verify_commands: [], mount_count: 0, active_issue_count: 0, last_hlc_key: "0000019b00000001:00000001:local",
  };
  const oldBot = {
    bot_id: "b-hlc", name: "Bot Stale Snapshot", host_node_id: "local", visible_nodes: ["local"],
    default_profile: "review", soul_sha256: null, memory_sha256: null,
    home_thread_id: null, sleep_status: "sleeping", last_active_at_ms: 1,
    last_hlc_key: "0000019b00000001:00000001:local", deleted: false,
  };
  const oldTakeover = {
    takeover_id: "tk-hlc", project_id: "p1", bot_id: "b-hlc", role: "stale-role",
    autonomy_mode: "supervised", allowed_profiles: [], active: true,
    last_hlc_key: "0000019b00000001:00000002:local",
  };

  const { replies, push, socket } = await mount(false, undefined, [], {
    "project.list": [proj],
    "bot.list": [oldBot],
    "takeover.list": [oldTakeover],
    "bot.mind_get": { bot_id: "b-hlc", soul_md: "", memory_md: "", soul_sha256: "", memory_sha256: "" },
  });

  let resolveBots!: (value: unknown) => void;
  let resolveTakeovers!: (value: unknown) => void;
  replies["bot.list"] = () => new Promise(resolve => { resolveBots = resolve; });
  replies["takeover.list"] = () => new Promise(resolve => { resolveTakeovers = resolve; });

  vi.useFakeTimers();
  try {
    act(() => socket.onclose!());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  } finally { vi.useRealTimers(); }

  // Live updates with strictly greater canonical HLC keys arrive during reconnect
  push("event.bot_updated", {
    ...oldBot,
    name: "Bot Live Canonical",
    sleep_status: "awake",
    last_hlc_key: "0000019b00000002:00000001:local",
  });
  push("event.takeover_updated", {
    ...oldTakeover,
    role: "live-canonical-role",
    autonomy_mode: "autonomous",
    last_hlc_key: "0000019b00000002:00000002:local",
  });

  // Stale snapshots resolve afterwards -> must NOT roll back live canonical updates
  await act(async () => {
    resolveBots([oldBot]);
    resolveTakeovers([oldTakeover]);
  });

  await click("Bots");
  expect(screen.getAllByText("Bot Live Canonical").length).toBeGreaterThanOrEqual(1);
  expect(screen.queryByText("Bot Stale Snapshot")).toBeNull();
  expect(screen.getByText(/live-canonical-role/)).toBeTruthy();
  expect(screen.getByText("autonomous")).toBeTruthy();
  expect(screen.queryByText(/stale-role/)).toBeNull();
});

it("records remote bot.deleted tombstone during reconnect so stale takeoverList cannot resurrect deleted bot or its takeover", async () => {
  const proj = {
    project_id: "p1", name: "Hitch v2", conventions_path: null,
    max_auto_cycles: 3, verify_commands: [], mount_count: 0, active_issue_count: 0, last_hlc_key: "0000019b00000001:00000001:local",
  };
  const doomedBot = {
    bot_id: "b-doomed", name: "Doomed Bot", host_node_id: "local", visible_nodes: ["local"],
    default_profile: "review", soul_sha256: null, memory_sha256: null,
    home_thread_id: null, sleep_status: "awake", last_active_at_ms: 1,
    last_hlc_key: "0000019b00000001:00000001:local", deleted: false,
  };
  const survivorBot = {
    ...doomedBot, bot_id: "b-survivor", name: "Survivor Bot",
    last_hlc_key: "0000019b00000001:00000002:local",
  };
  const doomedTakeover = {
    takeover_id: "tk-doomed", project_id: "p1", bot_id: "b-doomed", role: "lead",
    autonomy_mode: "autonomous", allowed_profiles: [], active: true,
    last_hlc_key: "0000019b00000001:00000003:local",
  };
  const survivorTakeover = {
    takeover_id: "tk-survivor", project_id: "p1", bot_id: "b-survivor", role: "survivor-reviewer",
    autonomy_mode: "supervised", allowed_profiles: [], active: true,
    last_hlc_key: "0000019b00000001:00000004:local",
  };

  const { replies, push, socket } = await mount(false, undefined, [], {
    "project.list": [proj],
    "bot.list": [doomedBot, survivorBot],
    "takeover.list": [doomedTakeover, survivorTakeover],
    "bot.mind_get": { bot_id: "b-survivor", soul_md: "", memory_md: "", soul_sha256: "", memory_sha256: "" },
  });

  let resolveBots!: (value: unknown) => void;
  let resolveTakeovers!: (value: unknown) => void;
  replies["bot.list"] = () => new Promise(resolve => { resolveBots = resolve; });
  replies["takeover.list"] = () => new Promise(resolve => { resolveTakeovers = resolve; });

  vi.useFakeTimers();
  try {
    act(() => socket.onclose!());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); socket.onopen!(); });
  } finally { vi.useRealTimers(); }

  // Even if bot.list resolves first (releasing inFlightBotOverlay) before the remote delete arrives,
  // receiving event.bot_updated({ deleted: true }) while takeover.list is still in flight
  // must record the tombstone in inFlightDeletedBots and clear the deleted bot's takeover!
  await act(async () => {
    resolveBots([doomedBot, survivorBot]);
  });

  push("event.bot_updated", {
    ...doomedBot,
    deleted: true,
    last_hlc_key: "0000019b00000003:00000001:remote",
  });

  // Stale takeover.list containing doomedTakeover(active=true) resolves afterwards
  await act(async () => {
    resolveTakeovers([doomedTakeover, survivorTakeover]);
  });

  await click("Bots");
  expect(screen.queryByText("Doomed Bot")).toBeNull();
  expect(screen.queryByText(/绑定将换帅/)).toBeNull();
  expect(screen.queryByText(/b-doomed/)).toBeNull();
  expect(screen.getAllByText("Survivor Bot").length).toBeGreaterThanOrEqual(1);
  expect(screen.getByText(/survivor-reviewer/)).toBeTruthy();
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

  // Empty state exposes real quick actions
  expect(screen.getByRole("button", { name: /发起编码对话/ })).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /打开项目看板/ })); });
  expect(screen.getByRole("heading", { name: "看板" })).toBeTruthy();

  // Return to workspace view: Ctrl+B collapses and restores the desktop sidebar
  await click("工作区");
  expect(screen.getByLabelText("筛选对话")).toBeTruthy();
  await act(async () => { fireEvent.keyDown(window, { ctrlKey: true, key: "b" }); });
  expect(screen.queryByLabelText("筛选对话")).toBeNull();
  await act(async () => { fireEvent.keyDown(window, { ctrlKey: true, key: "b" }); });
  expect(screen.getByLabelText("筛选对话")).toBeTruthy();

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

  // Open terminal drawer with Ctrl+`
  await act(async () => { fireEvent.keyDown(window, { ctrlKey: true, code: "Backquote" }); });
  const drawer = screen.getByLabelText("终端抽屉");
  const xtermRoot = drawer.querySelector(".xterm") as HTMLElement;
  expect(xtermRoot).toBeTruthy();
  const xtermInput = (xtermRoot.querySelector("textarea") ?? xtermRoot) as HTMLElement;

  // Ctrl+B inside .xterm must NOT collapse sidebar and must NOT be prevented
  const ctrlB = new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { xtermInput.dispatchEvent(ctrlB); });
  expect(ctrlB.defaultPrevented).toBe(false);
  expect(screen.getByLabelText("筛选对话")).toBeTruthy();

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

  // Ctrl+` inside .xterm still toggles the terminal drawer
  const ctrlBackquote = new KeyboardEvent("keydown", {
    key: "`", code: "Backquote", ctrlKey: true, bubbles: true, cancelable: true,
  });
  await act(async () => { xtermInput.dispatchEvent(ctrlBackquote); });
  expect(ctrlBackquote.defaultPrevented).toBe(true);
  expect(within(drawer).getByRole("button", { name: "bash · 展开终端" }).getAttribute("aria-expanded")).toBe("false");
});

it("wires Lody message queue events/RPCs, turn continuation lifecycle, and Bot mind Git history/rollback end-to-end", async () => {
  const bot = {
    bot_id: "b-mind", name: "Mind-Lead", host_node_id: "local", visible_nodes: ["local"],
    default_profile: "default", soul_sha256: "aaaa1111bbbb", memory_sha256: "cccc2222dddd",
    home_thread_id: null, sleep_status: "awake", last_active_at_ms: 100, last_hlc_key: "1", deleted: false,
  };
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
    "bot.list": [bot],
    "bot.mind_get": {
      bot_id: "b-mind", soul_md: "# Soul v2", memory_md: "# Mem v2",
      soul_sha256: "aaaa1111bbbb", memory_sha256: "cccc2222dddd",
    },
    "bot.mind_history": {
      bot_id: "b-mind", session_frozen: true,
      commits: [{
        commit_oid: "1122334455667788", message: "Update persona rules",
        timestamp_ms: Date.now() - 120_000, changed_paths: ["SOUL.md"],
      }],
    },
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

  // 3. Open Bots -> shows session_frozen badge & Git history -> confirm rollback calls bot.mind_rollback and refreshes
  await click("Bots");
  expect(calls).toContainEqual({ method: "bot.mind_history", params: { bot_id: "b-mind", limit: 20 } });
  expect(screen.getByText("当前常驻会话已冻结记忆快照（保护 Prompt 缓存，新会话或重连生效）")).toBeTruthy();
  expect(screen.getByText("1122334")).toBeTruthy();

  replies["bot.mind_rollback"] = {
    bot_id: "b-mind", rolled_back_to: "1122334455667788",
    new_commit_oid: "ffeeddccbbaa9988", session_frozen: true,
  };
  replies["bot.mind_get"] = {
    bot_id: "b-mind", soul_md: "# Soul v1", memory_md: "# Mem v1",
    soul_sha256: "000011112222", memory_sha256: "999988887777",
  };
  replies["bot.mind_history"] = {
    bot_id: "b-mind", session_frozen: true,
    commits: [
      { commit_oid: "ffeeddccbbaa9988", message: "Rollback to 1122334", timestamp_ms: Date.now(), changed_paths: ["SOUL.md"] },
      { commit_oid: "1122334455667788", message: "Update persona rules", timestamp_ms: Date.now() - 120_000, changed_paths: ["SOUL.md"] },
    ],
  };
  await click("回滚至 1122334");
  await click("确认回滚至 1122334");
  expect(calls).toContainEqual({
    method: "bot.mind_rollback",
    params: { bot_id: "b-mind", commit_oid: "1122334455667788" },
  });
  expect((screen.getByLabelText("SOUL.md") as HTMLTextAreaElement).value).toBe("# Soul v1");
  expect(screen.getByText("ffeeddc")).toBeTruthy();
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

  // Sidebar indicates awaiting_permission from the exact same requests store
  const threadBtn = screen.getByRole("button", { name: "Codex · t1" });
  expect(threadBtn.querySelector(".status-dot.warn")).toBeTruthy();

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
    params: { thread_id: "t1", text: rawCode.trim(), permission_mode: "read_only" },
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
  const inboxAllowBtn = screen.getByRole("button", { name: "允许本次" }) as HTMLButtonElement;
  expect(inboxAllowBtn.disabled).toBe(true);
  fireEvent.click(inboxAllowBtn);
  expect(calls.filter(c => c.method === "inbox.resolve_permission")).toHaveLength(1);

  // Failure unlocks and shows error
  await act(async () => { resolvePerm(new Error("permission error")); });
  expect(screen.getByRole("alert").textContent).toContain("permission error");
  expect((screen.getByRole("button", { name: "允许本次" }) as HTMLButtonElement).disabled).toBe(false);

  // Retry succeeds and removes item
  replies["inbox.resolve_permission"] = null;
  replies["inbox.list"] = [];
  await click("允许本次");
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

it("R2-P1-1: late thread.create does not steal focus or draft C after closing last tab or navigating to Inbox", async () => {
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

  // Scenario B: blank page sends B -> navigate to Inbox ("审批") -> late create resolves
  replies["thread.create"] = () => new Promise(resolve => { resolveCreate2 = resolve; });
  replies["thread.prompt"] = "turn-b";
  typeIn("消息", "Prompt B");
  await click("发送");
  await click("审批");

  await act(async () => {
    resolveCreate2({ thread_id: "new-while-inbox", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example" });
  });
  // Must stay on Inbox page (pressed) and NOT steal focus back to studio or subscribe leaked thread
  expect(screen.getByRole("button", { name: "审批" }).getAttribute("aria-pressed")).toBe("true");
  expect(calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "new-while-inbox")).toBe(false);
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

it("Wave 2 resolves only the active thread draft inline and rejects another in Inbox", async () => {
  const item = {
    kind: "bot_draft_confirm", proposal_id: "p1", thread_id: "t", created_at_ms: 1,
    draft: { name: "Editor", host_node_id: "local", default_profile: "default", soul_md: "Review",
      bindings: [{ node_id: "local", local_path: "/work" }], memory_seed: [] },
  };
  const { calls, replies, push } = await mount(false, undefined, ["t", "other"], {
    "thread.subscribe": [],
    "inbox.list_proposals": [item, { ...item, proposal_id: "p2", thread_id: "other",
      draft: { ...item.draft, name: "Builder" } }],
    "inbox.resolve_proposal": ({ proposal_id }: { proposal_id: string }) => proposal_id === "p1"
      ? { proposal_id, status: "approved", result: { bot_id: "editor", home_thread_id: "home", project_id: "project" } }
      : { proposal_id, status: "rejected", result: {} },
  });
  await click("Codex · t");
  expect(screen.getByText("创建 Bot · Editor")).toBeTruthy();
  expect(screen.queryByText("创建 Bot · Builder")).toBeNull();
  fireEvent.click(screen.getByText("微调"));
  typeIn("名称", "Reviewer");
  const bot = { bot_id: "editor", name: "Reviewer", host_node_id: "local", visible_nodes: ["local"],
    default_profile: "default", last_hlc_key: "1", sleep_status: "awake", home_thread_id: "home" };
  replies["thread.list"] = [...replies["thread.list"] as object[], {
    thread_id: "home", bot_id: "editor", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/work",
  }];
  let finishList!: (bots: object[]) => void;
  replies["bot.list"] = new Promise(resolve => { finishList = resolve; });
  const beforeApproval = calls.length;
  await click("确认创建");
  for (const method of ["thread.list", "project.list", "mount.list", "bot.list"]) {
    expect(calls.slice(beforeApproval).map(call => call.method)).toContain(method);
  }
  expect(calls).toContainEqual({ method: "inbox.resolve_proposal", params: {
    proposal_id: "p1", action: "approve", overrides: { name: "Reviewer" },
  } });
  expect(screen.queryByText("创建 Bot · Reviewer")).toBeNull();
  push("event.bot_updated", { ...bot, name: "Live Reviewer", last_hlc_key: "2" });
  await act(async () => finishList([bot]));
  expect(screen.getByRole("button", { name: "打开 Bot Live Reviewer" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Codex · home" })).toBeTruthy();
  await click("审批");
  expect(screen.getByText("创建 Bot · Builder")).toBeTruthy();
  const beforeRejection = calls.length;
  await click("拒绝");
  expect(calls.slice(beforeRejection).map(call => call.method)).not.toContain("thread.list");
  expect(calls).toContainEqual({ method: "inbox.resolve_proposal", params: { proposal_id: "p2", action: "reject" } });
  expect(screen.queryByText("创建 Bot · Builder")).toBeNull();
});

it("Wave 2 lists and removes the selected Bot Studio device binding", async () => {
  const { calls } = await mount(false, undefined, ["t"], {
    "bot.list": [{ bot_id: "lead", name: "Lead", host_node_id: "local", visible_nodes: ["local", "peer"],
      default_profile: "default", soul_sha256: "", memory_sha256: "", sleep_status: "awake" }],
    "bot.mind_get": { bot_id: "lead", soul_md: "", memory_md: "" },
    "bot.binding_list": [
      { binding_id: "one", bot_id: "lead", node_id: "local", local_path: "/work/a", role_label: "primary",
        workspace_strategy: "git_worktree", is_primary: true },
      { binding_id: "two", bot_id: "lead", node_id: "peer", local_path: "/work/b", role_label: "remote-dev",
        workspace_strategy: "read_only", is_primary: false },
    ],
    "bot.binding_delete": { deleted: true },
  });
  await click("Bots");
  const panel = within(screen.getByRole("region", { name: "设备绑定" }));
  expect(calls).toContainEqual({ method: "bot.binding_list", params: { bot_id: "lead" } });
  for (const text of ["主设备", "peer", "/work/a", "/work/b", "remote-dev", "read_only"]) {
    expect(panel.getByText(text)).toBeTruthy();
  }
  await click("移除绑定 /work/b");
  expect(calls).toContainEqual({ method: "bot.binding_delete", params: { binding_id: "two" } });
  expect(panel.queryByText("/work/b")).toBeNull();
  expect(panel.getByText("/work/a")).toBeTruthy();
});
