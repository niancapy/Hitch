import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodeSettingsSnapshot } from "@hitch/protocol";
import { Composer } from "../src/Composer";

afterEach(cleanup);

function makeSnapshot(): NodeSettingsSnapshot {
  return {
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

describe("Composer P0 cross-adapter guard on existing thread", () => {
  it("blocks direct submit when selected engine differs from thread adapter and exposes new-draft/revert/handoff CTAs", () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const onOpenNewDraftWithAdapter = vi.fn();
    const onOpenHandoff = vi.fn();

    render(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={makeSnapshot()}
        threadId="thr-codex-1"
        adapter={{ slot: "codex" }}
        busy={false}
        text="cross adapter check"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSend}
        onOpenNewDraftWithAdapter={onOpenNewDraftWithAdapter}
        onOpenHandoff={onOpenHandoff}
      />,
    );

    // Switch engine to Claude inside ModelPickerPopover
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog).getByRole("tab", { name: /Claude/ }));

    // Direct submit is disabled and form submit is blocked
    const sendBtn = screen.getByRole("button", { name: "发送" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    fireEvent.submit(textarea.form!);
    expect(onSend).not.toHaveBeenCalled();

    // New draft CTA passes chosen adapter slot
    fireEvent.click(screen.getByRole("button", { name: /用 Claude.*新建对话标签页/ }));
    expect(onOpenNewDraftWithAdapter).toHaveBeenCalledWith("claude");

    // Handoff CTA triggers handoff
    fireEvent.click(screen.getByRole("button", { name: "发起接力" }));
    expect(onOpenHandoff).toHaveBeenCalledTimes(1);

    // Revert CTA switches back to Codex and re-enables direct send
    fireEvent.click(screen.getByRole("button", { name: "切回 Codex" }));
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ adapter: { slot: "codex" } }));
  });
});
