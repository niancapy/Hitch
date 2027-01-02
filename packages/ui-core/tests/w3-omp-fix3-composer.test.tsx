import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CachedAgentCapability, NodeSettingsSnapshot } from "@hitch/protocol";
import { Composer } from "../src/Composer";

afterEach(cleanup);

function makeSnapshot(): NodeSettingsSnapshot {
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
  };
}

const capability = {
  capability_source_version: "1", has_model_select: true, authority: "authoritative",
  stale_reason: null, probed_at_ms: 1,
} as const;

function mount(snapshot = makeSnapshot()) {
  const onSend = vi.fn().mockResolvedValue(true);
  const onOpenNewDraftWithAdapter = vi.fn();
  const capabilities: CachedAgentCapability[] = [
    { ...capability, modes: [], adapter_slot: "codex", models: ["proxy/gpt-5", "gpt-5.4", "gpt-5"] },
    { ...capability, modes: [], adapter_slot: "claude", models: ["astra", "opus-4"], model_info: [
      { id: "astra", label: "Claude Sonnet 4.5", source: "test", reasoning_efforts: ["low", "medium"] },
    ] },
  ];
  const { unmount } = render(
    <Composer nodes={[{ id: "local", name: "MacBook-Pro" }]} snapshot={snapshot} capabilities={capabilities}
      threadId="thr-codex-1" adapter={{ slot: "codex" }} busy={false}
      text="cross adapter check" onTextChange={vi.fn()} onNodeChange={vi.fn()}
      onSend={onSend} onOpenNewDraftWithAdapter={onOpenNewDraftWithAdapter} />,
  );
  const trigger = screen.getByRole("button", { name: /选择模型与智能体/ });
  fireEvent.click(trigger);
  const dialog = within(screen.getByRole("dialog", { name: "选择模型与智能体" }));
  return { dialog, trigger, unmount, onSend, onOpenNewDraftWithAdapter };
}

describe("Composer engine selection", () => {
  it("browses without switching, commits a model, allows direct submit and can revert", async () => {
    const { dialog, trigger, onSend, onOpenNewDraftWithAdapter } = mount();
    fireEvent.click(dialog.getByRole("tab", { name: /Claude/ }));
    expect(trigger.textContent).toContain("gpt-5.4");
    expect(screen.queryByText(/原地切换/)).toBeNull();
    fireEvent.click(dialog.getByRole("option", { name: /Claude Sonnet/ }));
    expect(screen.getByRole("status").textContent).toMatch(/下次发送.*原地切换.*Claude.*保留/);
    const send = screen.getByRole("button", { name: "发送" }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    await act(async () => { fireEvent.click(send); });
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({
      adapter: { slot: "claude" }, model: "astra", effort: "medium",
    }));
    fireEvent.click(screen.getByRole("button", { name: /新建对话标签页/ }));
    expect(onOpenNewDraftWithAdapter).toHaveBeenCalledWith("claude");
    fireEvent.click(screen.getByRole("button", { name: "切回 Codex" }));
    expect(screen.queryByText(/原地切换/)).toBeNull();
    expect(trigger.textContent).toContain("gpt-5.4");
    await act(async () => { fireEvent.click(send); });
    expect(onSend).toHaveBeenLastCalledWith(expect.objectContaining({ adapter: { slot: "codex" } }));
  });

  it.each([false, true])("requires a deliberate choice after the original engine is disabled (running=%s)", async running => {
    const snapshot = makeSnapshot();
    const onSend = vi.fn().mockResolvedValue(true);
    const onEnqueue = vi.fn().mockResolvedValue(true);
    const props = {
      nodes: [], threadId: "thr-codex-1", adapter: { slot: "codex" } as const, busy: false,
      threadRunning: running, text: "keep private", onTextChange: vi.fn(), onNodeChange: vi.fn(), onSend, onEnqueue,
    };
    const disabled = { ...snapshot, agent_configs: snapshot.agent_configs.slice(1) };
    const { rerender } = render(<Composer {...props} snapshot={running ? snapshot : disabled} />);
    if (running) rerender(<Composer {...props} snapshot={disabled} />);
    const submit = screen.getByRole("button", { name: running ? "加入队列" : "发送" }) as HTMLButtonElement;
    fireEvent.submit(submit.form!);
    expect(onSend).not.toHaveBeenCalled();
    expect(onEnqueue).not.toHaveBeenCalled();
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    fireEvent.click(screen.getByRole("tab", { name: /Claude/ }));
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "使用该引擎默认模型" }));
    expect(submit.disabled).toBe(false);
    await act(async () => { fireEvent.click(submit); });
    if (running) {
      expect(onEnqueue).toHaveBeenCalledWith("keep private", expect.objectContaining({
        agent_slot: "claude", model: "claude-sonnet-4-5", effort: "high",
      }), "keep private");
    } else {
      expect(onSend).toHaveBeenCalledWith(expect.objectContaining({
        adapter: { slot: "claude" }, model: "claude-sonnet-4-5", effort: "high",
      }));
    }
  });

  it("keeps preview effort local until selection and supports restricted storage", async () => {
    const blocked = () => { throw new Error("storage disabled"); };
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked });
    try {
      const { dialog, trigger, onSend } = mount();
      fireEvent.click(dialog.getByRole("tab", { name: /Claude/ }));
      fireEvent.click(dialog.getByRole("button", { name: /收藏.*Sonnet/ }));
      fireEvent.click(dialog.getByRole("button", { name: /取消收藏.*Sonnet/ }));
      expect(dialog.queryByText("常用收藏")).toBeNull();
      fireEvent.click(dialog.getByRole("button", { name: "推理强度：低" }));
      fireEvent.keyDown(window, { key: "Escape" });
      expect(trigger.textContent).toContain("gpt-5.4高");
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("tab", { name: /Claude/ }));
      fireEvent.click(screen.getByRole("button", { name: "推理强度：低" }));
      fireEvent.click(screen.getByRole("option", { name: /Sonnet/ }));
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "发送" })); });
      expect(onSend).toHaveBeenCalledWith(expect.objectContaining({
        adapter: { slot: "claude" }, model: "astra", effort: "low",
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ranks compact and multi-field queries across engines and applies the best result on Enter", () => {
    const { dialog, trigger } = mount();
    const input = dialog.getByRole("textbox", { name: "搜索所有模型和智能体" });
    const search = (value: string) => fireEvent.change(input, { target: { value } });
    search("sonnet45");
    expect(dialog.getByRole("option").textContent).toContain("Claude Sonnet 4.5");
    search("claude astra");
    expect(dialog.getByRole("option").textContent).toContain("astra");
    search("opus 4");
    expect(dialog.getByRole("option").textContent).toContain("opus-4");
    search("claude:sonnet_4/5");
    expect(dialog.getByRole("option").textContent).toContain("astra");
    search("gpt5");
    expect(dialog.getAllByRole("option").map(row => row.textContent)).toEqual([
      expect.stringContaining("gpt-5"), expect.stringContaining("gpt-5.4"), expect.stringContaining("proxy/gpt-5"),
    ]);
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(trigger.textContent).toContain("gpt-5");
    expect(trigger.textContent).not.toContain("5.4");
    expect(document.activeElement).toBe(trigger);
  });

  it("persists favorites, scopes them to enabled engines and selects across the rail", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k), setItem: (k: string, v: string) => storage.set(k, v) });
    try {
      const first = mount();
      fireEvent.click(first.dialog.getByRole("tab", { name: /Claude/ }));
      fireEvent.click(first.dialog.getByRole("button", { name: /收藏.*Sonnet/ }));
      expect(first.trigger.textContent).toContain("gpt-5.4");
      first.unmount();
      const snapshot = makeSnapshot();
      snapshot.agent_configs[1]!.enabled = false;
      const disabled = mount(snapshot);
      expect(disabled.dialog.queryByRole("option", { name: /Sonnet/ })).toBeNull();
      disabled.unmount();
      const remote = mount({ ...makeSnapshot(), node_id: "remote" });
      expect(remote.dialog.queryByRole("option", { name: /Sonnet/ })).toBeNull();
      remote.unmount();
      const { dialog, trigger } = mount();
      const rows = within(dialog.getByRole("listbox", { name: "模型列表" })).getAllByRole("option");
      expect(rows[0]!.textContent).toContain("Sonnet");
      expect(dialog.getByRole("button", { name: /取消收藏.*Sonnet/ }).getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(rows[0]!);
      expect(trigger.textContent).toContain("Sonnet");
      expect(screen.getByRole("status").textContent).toContain("Claude");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
