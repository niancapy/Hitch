import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CachedAgentCapability, NodeAgentSlotConfig, NodeSettingsSnapshot } from "@hitch/protocol";
import { HandoffDialog, Settings, WorkerProfilesPanel } from "../src";

const nodes = [{ id: "lab", name: "Lab", online: true }, { id: "other", name: "Other", online: true }];
const codex: NodeAgentSlotConfig = {
  adapter: { slot: "codex" }, label: "Codex", enabled: true, binary_path: null,
  default_provider: null, default_model: null, default_effort: null, args: [], extra_env: {},
  opens_as: "follow_default", tui_command: null, tui_extra_args: [],
};
const snapshot: NodeSettingsSnapshot = {
  external_skill_sync: { enabled: false, targets: ["shared"] },
  node_id: "lab", display_name: "Lab", os_arch: "test", daemon_version: "2", config_revision: 3,
  worktree_root: "/test", enable_os_sandbox: false, auto_allow_command_prefixes: [],
  today_api_spent_usd: 0, daily_api_cap_usd: 0, agent_probes: [], agent_configs: [codex],
  builtin_pi_providers: ["east", "west"].map(name => ({
    name, api: "openai-completions", base_url: "https://example.test", models: ["quick"], has_api_key: false,
  })),
};
const capability: CachedAgentCapability = {
  adapter_slot: "codex", capability_source_version: "1", models: ["basic", "deep", "plain"], modes: [],
  has_model_select: true, authority: "authoritative", stale_reason: null, probed_at_ms: 1,
  default_model: "basic", reasoning_efforts: ["low", "medium"],
  model_info: [
    { id: "deep", label: "Deep Model", source: "test", reasoning_efforts: ["high", "xhigh"], default_effort: "high" },
    { id: "plain", label: "Plain", source: "test", reasoning_efforts: [] },
  ],
};
const capabilitiesByNode = {
  lab: [capability, { ...capability, adapter_slot: "custom_acp:dev", models: ["tool"], model_info: [] }],
  other: [{ ...capability, models: ["remote"], model_info: [], reasoning_efforts: ["max"] },
    { ...capability, adapter_slot: "custom_acp:dev", models: ["remote-tool"], model_info: [] }],
};
const settingsProps = {
  snapshot, section: "models" as const, busy: false, onPatch: vi.fn(), onProbe: vi.fn(), onRefresh: vi.fn(),
  onSave: vi.fn(), onSavePrefs: vi.fn(), prefs: {
    default_worker_surface: "chat" as const, auto_open_project_shell: false, remember_last_launch_choice_per_project: true,
    terminal_font_family: "monospace", terminal_font_size: 13, terminal_line_height: 1.25, terminal_copy_on_select: false,
  },
};

afterEach(cleanup);

function select(name: string, scope: Pick<typeof screen, "getByRole"> = screen) {
  return scope.getByRole<HTMLSelectElement>("combobox", { name });
}

function values(control: HTMLSelectElement) {
  return Array.from(control.options, option => option.value);
}

function change(control: HTMLElement, value: string) {
  fireEvent.change(control, { target: { value } });
}

it("keeps unlisted settings, then reconciles effort on model changes and submits an empty unsupported effort", () => {
  const onPatch = vi.fn();
  render(<Settings {...settingsProps} onPatch={onPatch} capabilitiesByNode={capabilitiesByNode}
    snapshot={{ ...snapshot, agent_configs: [{ ...codex, default_model: "old", default_effort: "turbo" }] }} />);
  fireEvent.click(screen.getByText("路径与默认模型"));
  const model = select("默认模型");
  const effort = select("默认档位");
  expect(model.value).toBe("old");
  expect(effort.value).toBe("turbo");
  fireEvent.click(screen.getByLabelText("自定义模型 ID"));
  change(screen.getByLabelText("默认模型"), "plain");
  expect(effort.disabled).toBe(true);
  fireEvent.click(screen.getByLabelText("取消自定义模型 ID"));
  expect(select("默认模型").value).toBe("old");
  expect(effort.value).toBe("turbo");
  const restored = select("默认模型");
  expect(restored.options[0]?.text).toContain("basic");
  expect(within(restored).getByRole<HTMLOptionElement>("option", { name: /Deep Model/ }).value).toBe("deep");
  change(restored, "basic");
  expect(values(effort)).toEqual(["", "low", "medium"]);
  change(effort, "low");
  change(restored, "deep");
  expect(values(effort)).toEqual(["", "high", "xhigh"]);
  expect(effort.value).toBe("high");
  expect(effort.options[2]?.text).toMatch(/超高.*xhigh/);
  change(effort, "xhigh");
  change(restored, "basic");
  expect(effort.value).toBe("medium");
  change(restored, "plain");
  expect(effort.disabled).toBe(true);
  expect(effort.value).toBe("");
  expect(new FormData(restored.form!).get("effort")).toBe("");
  fireEvent.click(screen.getByText("保存 Codex"));
  expect(onPatch).toHaveBeenCalledWith({ target_node_id: "lab", expected_revision: 3,
    patch: { agent_configs: [{ adapter: codex.adapter, binary_path: null, default_model: "plain", default_effort: null }] } });
});

it("matches short Pi IDs to the selected provider and keeps qualified IDs when following the default", () => {
  const pi = { ...codex, adapter: { slot: "builtin_pi" } as const, default_provider: "east", default_model: "quick" };
  const providers = snapshot.builtin_pi_providers.map(p => ({ ...p, models: ["quick", p.name + "/full", "org/nested"] }));
  render(<Settings {...settingsProps} snapshot={{ ...snapshot, agent_configs: [pi], builtin_pi_providers: providers }}
    capabilitiesByNode={{ lab: [{ ...capability, adapter_slot: "builtin_pi", models: [],
      model_info: [{ id: "east/quick", label: "Quick", source: "test", reasoning_efforts: ["high"] }] }] }} />);
  fireEvent.click(screen.getByText("路径与默认模型"));
  const provider = select("默认供应商");
  expect(values(provider)).toEqual(["", "east", "west"]);
  expect(provider.value).toBe("east");
  expect(select("默认模型").value).toBe("quick");
  expect(values(select("默认档位"))).toEqual(["", "high"]);
  change(select("默认档位"), "high");
  change(provider, "west");
  expect(values(select("默认模型"))).toEqual(["", "quick", "full", "west/org/nested"]);
  expect(select("默认档位").value).toBe("medium");
  change(provider, "");
  const model = select("默认模型");
  expect(values(model)).toContain("west/quick");
  change(model, "west/quick");
  const data = new FormData(model.form!);
  expect([data.get("provider"), data.get("model"), data.get("effort")]).toEqual(["", "west/quick", "medium"]);
  fireEvent.click(screen.getByLabelText("自定义供应商"));
  change(screen.getByLabelText("默认供应商"), "east");
  const manual = new FormData(select("默认模型").form!);
  expect([manual.get("provider"), manual.get("model")]).toEqual(["east", ""]);
  fireEvent.click(screen.getByLabelText("取消自定义供应商"));
  expect(select("默认模型").value).toBe("west/quick");
  fireEvent.click(screen.getByLabelText("自定义模型 ID"));
  change(select("默认供应商"), "east");
  expect(screen.queryByLabelText("取消自定义模型 ID")).toBeNull();
  expect(new FormData(select("默认模型").form!).get("model")).toBe("");
});

it("retains the saved provider and unsupported historical effort until explicitly cleared", () => {
  const pi = { ...codex, adapter: { slot: "builtin_pi" } as const, default_provider: "legacy", enabled: false,
    default_model: "legacy/original", default_effort: "old" };
  render(<Settings {...settingsProps} snapshot={{ ...snapshot, agent_configs: [pi] }}
    capabilitiesByNode={{ lab: [{ ...capability, adapter_slot: "builtin_pi", reasoning_efforts: [] }] }}
    onRefreshCapabilities={vi.fn()} />);
  fireEvent.click(screen.getByText("路径与默认模型"));
  const form = select("默认供应商").form!;
  const data = new FormData(form);
  expect([data.get("provider"), data.get("model"), data.get("effort")]).toEqual(["legacy", "legacy/original", "old"]);
  expect(screen.getByText(/先启用该引擎/).textContent).toContain("探测模型");
  expect(screen.queryByText("刷新模型")).toBeNull();
  change(select("默认档位"), "");
  expect(select("默认档位").disabled).toBe(true);
  expect(new FormData(form).get("effort")).toBe("");
});

it("allows manual IDs and efforts without probes, cancels back to selection and refreshes only the target", () => {
  const onRefreshCapabilities = vi.fn();
  render(<Settings {...settingsProps} onRefreshCapabilities={onRefreshCapabilities} />);
  fireEvent.click(screen.getByText("路径与默认模型"));
  expect(values(select("默认模型"))).toEqual([""]);
  expect(values(select("默认档位"))).toEqual(["", "low", "medium", "high", "xhigh"]);
  fireEvent.click(screen.getByText("刷新模型"));
  expect(onRefreshCapabilities).toHaveBeenCalledWith("lab");
  fireEvent.click(screen.getByLabelText("自定义模型 ID"));
  change(screen.getByRole("textbox", { name: "默认模型" }), "trial");
  fireEvent.click(screen.getByLabelText("取消自定义模型 ID"));
  expect(select("默认模型").value).toBe("");
  fireEvent.click(screen.getByLabelText("自定义模型 ID"));
  change(screen.getByLabelText("默认模型"), "new");
  fireEvent.click(screen.getByLabelText("自定义推理档位"));
  change(screen.getByLabelText("默认档位"), "auto");
  const data = new FormData(screen.getByText("保存 Codex").closest("form")!);
  expect([data.get("model"), data.get("effort")]).toEqual(["new", "auto"]);
});

it("isolates profile and fallback devices, including follow-current and custom ACP slot IDs", () => {
  const save = vi.fn().mockResolvedValue(false);
  const load = vi.fn();
  render(<WorkerProfilesPanel nodes={nodes} busy={false} profiles={[]} onSave={save} onDelete={vi.fn()}
    currentNodeId="lab" capabilitiesByNode={capabilitiesByNode} onLoadCapabilities={load} />);
  fireEvent.click(screen.getByText("新建工种"));
  change(screen.getByLabelText("工种名称"), "Review");
  change(select("默认设备"), "other");
  const primary = select("模型");
  expect(values(primary)).toEqual(["", "remote"]);
  expect(load).toHaveBeenCalledWith("other");
  change(primary, "remote");
  change(select("推理档位"), "max");
  fireEvent.click(screen.getByText("添加备选"));
  const step = within(screen.getByRole("group", { name: "备选 1" }));
  expect(values(select("模型", step))).toEqual(["", "remote"]);
  change(select("设备", step), "lab");
  expect(values(select("模型", step))).toEqual(["", "deep", "plain", "basic"]);
  change(select("设备", step), "");
  expect(values(select("模型", step))).toEqual(["", "remote"]);
  change(select("引擎", step), "custom_acp");
  change(step.getByLabelText("槽位 ID"), "dev");
  expect(values(select("模型", step))).toEqual(["", "remote-tool"]);
  change(select("模型", step), "remote-tool");
  change(select("推理档位", step), "medium");
  fireEvent.click(screen.getByText("保存工种"));
  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    default_node_id: "other", default_model: "remote", default_effort: "max",
    fallback_chain: [{ adapter: { slot: "custom_acp", slot_id: "dev" }, node_id: null, model: "remote-tool", effort: "medium" }],
  }));
});

it("updates inherited destinations when the settings device or primary device changes", () => {
  const props = { profiles: [], nodes, capabilitiesByNode, busy: false, onSave: vi.fn(), onDelete: vi.fn() };
  const { rerender } = render(<WorkerProfilesPanel {...props} currentNodeId="lab" />);
  fireEvent.click(screen.getByText("新建工种"));
  change(select("模型"), "deep");
  rerender(<WorkerProfilesPanel {...props} currentNodeId="other" />);
  expect(values(select("模型"))).toEqual(["", "remote"]);
  expect(select("模型").value).toBe("");
  fireEvent.click(screen.getByText("添加备选"));
  const step = within(screen.getByRole("group", { name: "备选 1" }));
  change(select("模型", step), "remote");
  change(select("默认设备"), "lab");
  expect(values(select("模型", step))).toEqual(["", "deep", "plain", "basic"]);
  expect(select("模型", step).value).toBe("");
});

it("round-trips unknown offline device names even when they collide with object keys", () => {
  const save = vi.fn().mockResolvedValue(false);
  const profile = {
    profile_id: "p", name: "Offline", description: "", primary_adapter: codex.adapter, default_node_id: "constructor",
    default_model: "saved", default_effort: "old", system_prompt_prefix: null, max_turn_budget_usd: null, updated_at_ms: 1,
    fallback_chain: [{ adapter: codex.adapter, node_id: "__proto__", model: "backup", effort: "max" }],
  };
  render(<WorkerProfilesPanel profiles={[profile]} nodes={nodes} busy={false} onSave={save} onDelete={vi.fn()}
    capabilitiesByNode={capabilitiesByNode} snapshotsByNode={{ lab: snapshot }} degradedCapabilitiesByNode={{}} />);
  fireEvent.click(screen.getByText("编辑"));
  fireEvent.click(screen.getByText("保存工种"));
  expect(save).toHaveBeenCalledWith({ ...profile, updated_at_ms: expect.any(Number) });
});

it("does not probe an offline profile target and keeps its form values through a late capability update", () => {
  const load = vi.fn();
  const props = { profiles: [], onLoadCapabilities: load, busy: false, onSave: vi.fn(), onDelete: vi.fn() };
  const { rerender } = render(<WorkerProfilesPanel {...props} nodes={[{ ...nodes[0]!, online: false }]} />);
  fireEvent.click(screen.getByText("新建工种"));
  expect(load).not.toHaveBeenCalled();
  expect(screen.getByText(/设备离线/).textContent).toContain("手动输入");
  fireEvent.click(screen.getByLabelText("自定义模型 ID"));
  change(screen.getByLabelText("模型"), "offline-model");
  rerender(<WorkerProfilesPanel {...props} nodes={nodes} loadingCapabilities={new Map([["lab", 1]])} />);
  expect(load).toHaveBeenCalledWith("lab");
  expect(screen.getByText(/正在读取模型列表/).getAttribute("aria-live")).toBe("polite");
  rerender(<WorkerProfilesPanel {...props} nodes={nodes} capabilitiesByNode={capabilitiesByNode} />);
  expect(new FormData(select("默认设备").form!).get("primarymodel")).toBe("offline-model");
  expect(values(select("推理档位"))).toEqual(["", "low", "medium"]);
});

it("uses only the latest handoff destination, and switches engines without submitting a previous selection", async () => {
  const submit = vi.fn();
  let finish!: (node: NodeSettingsSnapshot) => void;
  const delayed = new Promise<NodeSettingsSnapshot>(resolve => { finish = resolve; });
  const other = { ...snapshot, node_id: "other", agent_configs: [codex, { ...codex, adapter: { slot: "builtin_pi" } as const }] };
  render(<HandoffDialog profiles={[]} nodes={[...nodes, { id: "slow", name: "Slow", online: true }]}
    current={snapshot} busy={false} error="" capabilitiesByNode={capabilitiesByNode} onClose={vi.fn()} onSubmit={submit}
    onLoadNode={async id => id === "slow" ? delayed : other} />);
  change(select("模型"), "deep");
  change(select("推理档位"), "xhigh");
  change(select("目标设备"), "slow");
  await act(async () => change(select("目标设备"), "other"));
  await act(async () => finish({ ...snapshot, node_id: "slow" }));
  expect(select("目标设备").value).toBe("other");
  expect(values(select("模型"))).toEqual(["", "remote"]);
  expect(values(select("推理档位"))).toEqual(["", "max"]);
  change(select("模型"), "remote");
  change(select("目标引擎"), "builtin_pi");
  expect(values(select("模型"))).toEqual(["", "east/quick", "west/quick"]);
  expect(select("模型").value).toBe("");
  change(select("模型"), "east/quick");
  fireEvent.click(screen.getByText("开始接力"));
  expect(submit).toHaveBeenCalledWith({ target_node_id: "other", target_adapter: { slot: "builtin_pi" },
    model: "east/quick", effort: undefined, extra_instruction: undefined });
});
