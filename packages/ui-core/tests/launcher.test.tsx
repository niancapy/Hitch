import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NodeAgentSlotConfig, NodeSettingsSnapshot, UiSurfacePreferences } from "@hitch/protocol";
import { NodeSwitcherBar, ProviderEditor, WorkerLauncher } from "../src";

const agent: NodeAgentSlotConfig = {
  adapter: { slot: "codex" }, label: "Codex", enabled: true, binary_path: null, opens_as: "chat",
  default_provider: null, default_model: null, default_effort: null, args: [], extra_env: {},
  tui_command: null, tui_extra_args: [],
};
const snapshot: NodeSettingsSnapshot = {
  external_skill_sync: { enabled: false, targets: ["shared"] },
  node_id: "local", display_name: "Local", os_arch: "test", daemon_version: "2", config_revision: 1,
  worktree_root: "/test", enable_os_sandbox: false, auto_allow_command_prefixes: [], agent_probes: [],
  today_api_spent_usd: 0, daily_api_cap_usd: 10, builtin_pi_providers: [],
  agent_configs: [
    agent, { ...agent, label: "SystemPi", adapter: { slot: "system_pi" }, opens_as: "terminal" },
    { ...agent, label: "Claude", adapter: { slot: "claude" }, enabled: false },
    { ...agent, label: "BuiltinPi", adapter: { slot: "builtin_pi" }, opens_as: "follow_default" },
  ],
};
const prefs: UiSurfacePreferences = {
  default_worker_surface: "terminal", remember_last_launch_choice_per_project: true, auto_open_project_shell: false,
  terminal_font_family: "monospace", terminal_font_size: 13, terminal_line_height: 1.25, terminal_copy_on_select: false,
};

beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("blocks a provider URL change until the user replaces or explicitly clears its key", () => {
  const provider = { name: "one", api: "test", base_url: "https://old.test/v1", models: ["one"], has_api_key: true };
  const onSave = vi.fn();
  render(<ProviderEditor busy={false} onSave={onSave}
    providers={{ node_id: "local", config_revision: 3, providers: [provider] }} />);
  const save = screen.getByText("保存供应商");
  const changeUrl = (value: string) => fireEvent.change(screen.getByLabelText("Base URL"), { target: { value } });
  const typeKey = (value: string) => fireEvent.change(screen.getByLabelText("API Key"), { target: { value } });
  changeUrl("https://new.test/v1");
  expect(screen.getByRole("alert").textContent).toMatch(/旧密钥.*新地址.*新密钥.*清空/);
  typeKey("   ");
  fireEvent.click(save);
  fireEvent.submit(save.closest("form")!);
  expect(onSave).not.toHaveBeenCalled();
  typeKey("new-test-key");
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(save);
  expect(onSave).toHaveBeenLastCalledWith({ target_node_id: "local", expected_revision: 3,
    providers: [{ ...provider, base_url: "https://new.test/v1" }], api_keys: { one: "new-test-key" } });

  changeUrl("https://another.test/v1");
  expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
  fireEvent.click(screen.getByLabelText("清空旧密钥"));
  fireEvent.click(save);
  expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ api_keys: { one: "" } }));
  changeUrl(provider.base_url);
  fireEvent.click(save);
  expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ providers: [provider], api_keys: {} }));
  changeUrl(provider.base_url + "/");
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(save);
  expect(onSave).toHaveBeenCalledTimes(4);
  expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ providers: [provider], api_keys: {} }));
});

it("keeps remote-only providers and requires a new key before redirecting a configured endpoint", async () => {
  const existing = { name: "one", api: "test", base_url: "https://remote.test", models: ["old"], has_api_key: true };
  const other = { ...existing, name: "remote-only" };
  const changed = { ...existing, base_url: "https://local.test", models: ["new"] };
  const onSave = vi.fn();
  render(<ProviderEditor busy={false} onSave={onSave}
    providers={{ node_id: "remote", config_revision: 8, providers: [existing, other] }}
    onClone={async () => ({ node_id: "local", config_revision: 3, providers: [changed] })} />);
  fireEvent.change(screen.getAllByLabelText("API Key")[0]!, { target: { value: "before-clone" } });
  fireEvent.click(screen.getByText("从本机克隆 Provider 配置到此设备"));
  const confirm = await screen.findByText("确认克隆并保存");
  expect((screen.getAllByLabelText("API Key")[0] as HTMLInputElement).value).toBe("");
  expect(screen.getByRole("alert").textContent).toContain("旧密钥");
  fireEvent.click(confirm);
  expect(onSave).not.toHaveBeenCalled();
  fireEvent.change(screen.getAllByLabelText("API Key")[0]!, { target: { value: "test-only" } });
  fireEvent.click(confirm);
  expect(onSave).toHaveBeenCalledWith({ target_node_id: "remote", expected_revision: 8,
    providers: [changed, other], api_keys: { one: "test-only" } });
});

it("identifies the local device and shows online, offline and selected nodes", () => {
  const onChange = vi.fn();
  render(<NodeSwitcherBar selected="dev" local="local" busy={false} onChange={onChange} nodes={[
    { id: "local", name: "Desk", online: true, os: "Windows", version: "2" },
    { id: "dev", name: "Dev", online: true, latency: 8, version: "3", os: "Linux x64" },
    { id: "lab", name: "Lab", online: false },
  ]} />);
  expect(screen.getByRole("button", { name: /Dev.*在线.*8 ms.*Linux x64.*hitchd 3/ }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: /Lab.*离线/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Desk.*本机/ }));
  expect(onChange).toHaveBeenCalledWith("local");
});

it("filters disabled agents and recalls only successful manual choices in the selected project", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
  const onLaunch = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const open = (project_id: string) => render(<WorkerLauncher snapshot={snapshot} prefs={prefs} nodes={[]}
    initialCwd="/test" directories={[{ cwd: "/test", project_id, mount_id: null }]} busy={false}
    onNodeChange={vi.fn()} onLaunch={onLaunch} />);
  const pressed = (name: string) => screen.getByRole("button", { name }).getAttribute("aria-pressed");
  const choose = (value: string) => fireEvent.change(screen.getByLabelText("Agent"), { target: { value } });
  const first = open("one");
  expect(screen.queryByText("Claude")).toBeNull();
  expect(pressed("聊天")).toBe("true");
  choose("system_pi");
  expect(pressed("终端")).toBe("true");
  choose("builtin_pi");
  expect(pressed("终端")).toBe("true");
  choose("codex");
  fireEvent.click(screen.getByText("终端"));
  fireEvent.click(screen.getByText("启动 Worker"));
  await waitFor(() => expect(onLaunch).toHaveBeenCalledWith(expect.objectContaining({ mode: "terminal", slot: agent })));
  expect(storage.size).toBe(0);
  fireEvent.click(screen.getByText("启动 Worker"));
  await waitFor(() => expect(storage.size).toBe(1));
  first.unmount();
  const second = open("one");
  expect(pressed("终端")).toBe("true");
  second.unmount();
  open("two");
  expect(pressed("聊天")).toBe("true");
});

it("keeps a custom ACP without a TUI command in chat even with terminal defaults", () => {
  vi.stubGlobal("localStorage", { getItem: () => "terminal" });
  const custom: NodeAgentSlotConfig = { ...agent, adapter: { slot: "custom_acp", slot_id: "demo" },
    opens_as: "follow_default", tui_command: "  " };
  const onLaunch = vi.fn().mockResolvedValue(true);
  render(<WorkerLauncher snapshot={{ ...snapshot, agent_configs: [custom] }} prefs={prefs}
    nodes={[]} directories={[]} busy={false} onNodeChange={vi.fn()} onLaunch={onLaunch} />);
  expect((screen.getByText("终端") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByText("启动 Worker"));
  expect(onLaunch).toHaveBeenCalledWith(expect.objectContaining({ mode: "chat", slot: custom }));
});
