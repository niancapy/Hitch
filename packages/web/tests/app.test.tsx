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
  vi.unstubAllGlobals();
  document.head.innerHTML = "";
});

async function mount(compact = false, onBackgroundPermission?: (request: PermissionRequest) => void, ids = ["t"]) {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ node_id: "local", display_name: "Local" }) }));
  const media = Object.assign(new EventTarget(), { matches: compact });
  vi.stubGlobal("matchMedia", (query: string) => query.includes("max-width") ? media : { matches: false });
  const replies: Record<string, unknown> = {
    "node.settings_get": settings,
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 5, providers: [] },
    "thread.list": ids.map(thread_id => ({ thread_id, adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example" })),
    "inbox.list": [request],
    "inbox.resolve_permission": null,
    "thread.cancel": null,
    "thread.unsubscribe": { unsubscribed: true },
  };
  const calls: { method: string; params: unknown }[] = [];
  const socket = {
    onmessage: null as null | ((message: { data: string }) => void),
    onopen: null as null | (() => void),
    onclose: null,
    close: vi.fn(),
    send(data: string) {
      const { id, method, params } = JSON.parse(data);
      calls.push({ method, params });
      if (!(method in replies)) throw new Error("Unexpected call " + method);
      const result = replies[method];
      const body = result instanceof Error ? { error: { code: 409, message: result.message } } : { result };
      socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, ...body }) });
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
  return { calls, replies, push, media };
}

async function click(label: string) {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: label })); });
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

it("retains the full review across navigation, resize, refresh and RPC failure, then streams the new turn", async () => {
  const { calls, replies, push, media } = await mount();
  const event = { thread_id: "t", turn_id: "turn", item_id: null, created_at_ms: 1 };
  replies["thread.subscribe"] = [{ ...event, seq: 1, event_kind: "turn_completed", payload: {} }];
  replies["workspace.diff"] = changes;
  await click("codex · t");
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
  for (const page of ["对话", "审批", "设备设置"]) {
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
  await click("codex · t");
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
  await click("codex · other");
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
  await click("codex · t");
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
  const fields = [["程序路径", "codex"], ["默认模型", "gpt-5"], ["默认档位", "high"]] as const;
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
  expect(screen.queryByRole("option", { name: "Claude" })).toBeNull();
  expect((screen.getByLabelText("引擎") as HTMLSelectElement).value).toBe("codex");
  await click("设备设置");
  replies["node.settings_patch"] = {
    ...settings, config_revision: 8, agent_configs: [{ ...codex, enabled: false }, ...settings.agent_configs.slice(1)],
  };
  await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "Codex" })); });
  expect(calls).toContainEqual({ method: "node.settings_patch", params: {
    target_node_id: "local", expected_revision: 7, patch: { agent_configs: [{ adapter: codex.adapter, enabled: false }] },
  } });
  await click("对话");
  expect(screen.queryByRole("option", { name: "Codex" })).toBeNull();
  expect((screen.getByLabelText("引擎") as HTMLSelectElement).value).toBe("system_pi");
  await click("设备设置");
  replies["node.settings_patch"] = new Error("Revision conflict");
  await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "SystemPi" })); });
  expect(screen.getByRole("alert").textContent).toContain("请刷新设备设置");
  expect(screen.getByRole("switch", { name: "SystemPi" }).getAttribute("aria-checked")).toBe("true");
  replies["node.settings_patch"] = {
    ...settings, config_revision: 9, agent_configs: settings.agent_configs.map(slot => ({ ...slot, enabled: false })),
  };
  await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "SystemPi" })); });
  await click("对话");
  expect(screen.getByText("请在设备设置启用引擎")).toBeTruthy();
  expect((screen.getByLabelText("引擎") as HTMLSelectElement).options.length).toBe(0);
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
  await click("对话");
  fireEvent.change(screen.getByLabelText("引擎"), { target: { value: "builtin_pi" } });
  expect(document.querySelector("#models option")?.getAttribute("value")).toBe("anthropic/one");
});

it("keeps drafts by request id through push reorder and navigation, then sends only the intended decision", async () => {
  const { calls, push, replies } = await mount();
  await click("审批");
  expect(screen.getByText(/codex.*\/example/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("拒绝理由 r1"), { target: { value: "保留文件" } });
  const second = { ...request, request_id: "r2" };
  push("event.inbox_updated", { pending: [second, request] });
  await click("对话");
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
  expect(screen.getByRole("dialog", { name: "检查器" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Diff" }).getAttribute("aria-selected")).toBe("true");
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
  fireEvent.change(screen.getByLabelText("模型"), { target: { value: "chosen" } });
  fireEvent.change(screen.getByLabelText("推理档位"), { target: { value: "high" } });
  await click("发送");
  expect(calls.slice(-4)).toEqual([
    { method: "thread.create", params: expect.objectContaining({ target_node_id: "local", adapter: { slot: "codex" }, permission_mode: "ask" }) },
    { method: "thread.subscribe", params: { thread_id: "new", after_seq: 0 } },
    { method: "thread.set_model", params: { thread_id: "new", adapter: { slot: "codex" }, model: "chosen", effort: "high" } },
    { method: "thread.prompt", params: { thread_id: "new", text: "Hello" } },
  ]);
  const event = { thread_id: "new", turn_id: "turn", created_at_ms: 123, item_id: null };
  push("event.thread_event", { event: { ...event, seq: 1, event_kind: "assistant_delta", payload: { text: "answer" } } });
  push("event.thread_event", { event: { ...event, seq: 2, event_kind: "turn_completed", payload: {} } });
  expect(screen.getByText("answer")).toBeTruthy();
  await click("回滚到此轮前");
  await click("确认回滚");
  expect(calls).toContainEqual({ method: "thread.rollback", params: { thread_id: "new", turn_id: "turn" } });
  expect(screen.getByText("answer")).toBeTruthy();
  push("event.thread_event", { event: { ...event, seq: 3, event_kind: "rolled_back",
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
  await click("codex · t");
  expect(screen.getByRole("button", { name: "old prompt" })).toBeTruthy();
  live.push("event.thread_event", { event: rollback });
  expect(screen.queryAllByText("old prompt")).toHaveLength(0);
  await click("变更");
  expect(screen.getByText("此对话暂无可审阅的轮次")).toBeTruthy();
  await click("对话");
  live.push("event.thread_event", { event: next });
  expect(screen.getByText("new response")).toBeTruthy();
  cleanup();
  const replay = await mount();
  replay.replies["thread.subscribe"] = [original, rollback, next];
  await click("codex · t");
  expect(replay.calls).toContainEqual({ method: "thread.subscribe", params: { thread_id: "t", after_seq: 0 } });
  expect(screen.queryAllByText("old prompt")).toHaveLength(0);
  expect(screen.getByText("new response")).toBeTruthy();
});

it("releases threads when switching or starting a new conversation and resumes at the last event", async () => {
  const { calls, replies } = await mount(false, undefined, ["t", "other"]);
  replies["thread.subscribe"] = [{ thread_id: "t", turn_id: "old", seq: 5,
    created_at_ms: 1, item_id: null, event_kind: "turn_completed", payload: { final_text: "saved" } }];
  await click("codex · t");
  replies["thread.subscribe"] = [];
  await click("codex · other");
  expect(calls).toContainEqual({ method: "thread.unsubscribe", params: { thread_id: "t" } });
  await click("新建对话");
  expect(calls).toContainEqual({ method: "thread.unsubscribe", params: { thread_id: "other" } });
  await click("codex · t");
  expect(calls.at(-1)).toEqual({ method: "thread.subscribe", params: { thread_id: "t", after_seq: 5 } });
  expect(screen.getByText("saved")).toBeTruthy();
});
