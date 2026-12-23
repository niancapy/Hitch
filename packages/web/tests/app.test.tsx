import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NodeAgentSlotConfig, NodeSettingsSnapshot, PermissionRequest } from "@hitch/protocol";
import { App } from "../src/App";

const codex: NodeAgentSlotConfig = {
  adapter: { slot: "codex" }, label: "Codex", enabled: true, binary_path: null,
  default_model: null, default_effort: null, default_provider: null, args: [], extra_env: {},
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

async function mount(compact = false) {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ node_id: "local", display_name: "Local" }) }));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: compact && query.includes("max-width"), addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  const replies: Record<string, unknown> = {
    "node.settings_get": settings,
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 5, providers: [] },
    "thread.list": [{ thread_id: "t", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example" }],
    "inbox.list": [request],
    "inbox.resolve_permission": null,
    "thread.cancel": null,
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
  render(<App socketFactory={factory} />);
  await act(async () => socket.onopen!());
  expect(factory).toHaveBeenCalledWith(expect.stringMatching(/^ws:.*\/ws$/));
  expect(fetch).toHaveBeenCalledWith("/health", expect.anything());
  expect(calls).toContainEqual({ method: "node.settings_get", params: { target_node_id: "local" } });
  function push(method: string, params: object) {
    act(() => socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", method, params }) }));
  }
  return { calls, replies, push };
}

async function click(label: string) {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: label })); });
}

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
    target_node_id: "local", expected_revision: 7, patch: { agent_configs: [{ ...codex, enabled: false }] },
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
  await waitFor(() => expect(screen.queryByText("answer")).toBeNull());
});
