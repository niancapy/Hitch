import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  PermissionRequest,
  QueuedMessage,
} from "@hitch/protocol";
import { Composer, ThreadApprovalBar } from "../src";

const EMOJI_RE =
  /[\u{2300}-\u{23FF}\u{25A0}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const baseSlot: NodeAgentSlotConfig = {
  adapter: { slot: "codex" },
  label: "Codex",
  enabled: true,
  binary_path: null,
  opens_as: "follow_default",
  default_provider: null,
  default_model: "gpt-5.4",
  default_effort: "medium",
  args: [],
  extra_env: {},
  tui_command: null,
  tui_extra_args: [],
};

const sampleSnapshot: NodeSettingsSnapshot = {
  node_id: "local",
  display_name: "Workstation",
  os_arch: "darwin-aarch64",
  daemon_version: "2.0.0",
  config_revision: 1,
  worktree_root: "/tmp/worktrees",
  enable_os_sandbox: false,
  auto_allow_command_prefixes: [],
  today_api_spent_usd: 0,
  daily_api_cap_usd: 20,
  builtin_pi_providers: [],
  agent_configs: [baseSlot],
  agent_probes: [],
};

function makePermissionRequest(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    request_id: "req-auto-1",
    node_id: "local",
    thread_id: "t-auto",
    turn_id: "turn-1",
    tool_name: "bash",
    summary: JSON.stringify({
      command: "cat /etc/hosts",
      explanation: "Read system hosts file outside workspace",
    }),
    options: ["allow_once", "allow_always", "reject_once"],
    created_at_ms: 1_700_000_000_000,
    ...overrides,
  };
}

describe("Auto-approve UI/UX regressions (ui-core)", () => {
  it("renders permission pill with visible label, warn styling for auto, preserved aria/data contracts, and accurate boundary descriptions", () => {
    const { container } = render(
      <Composer
        nodes={[{ id: "local", name: "Workstation" }]}
        snapshot={sampleSnapshot}
        permissionMode="ask"
        busy={false}
        text=""
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
      />,
    );

    const permBtn = screen.getByRole("button", { name: "权限模式：每次询问" });
    expect(permBtn.getAttribute("data-permission-mode")).toBe("ask");
    expect(permBtn.getAttribute("aria-haspopup")).toBe("menu");
    expect(permBtn.textContent).toContain("每次询问");
    expect(permBtn.classList.contains("is-warn")).toBe(false);
    expect(EMOJI_RE.test(container.textContent ?? "")).toBe(false);

    // Open menu and verify refined safety-boundary descriptions
    fireEvent.click(permBtn);
    const menu = screen.getByRole("menu", { name: "权限模式" });
    expect(within(menu).getByText("仅允许工作区内只读检查，拦截写入与命令")).toBeTruthy();
    expect(within(menu).getByText("修改文件或执行命令前请求确认")).toBeTruthy();
    expect(within(menu).getByText("工作区内读写与常规命令自动放行，越界或高危操作仍需审批")).toBeTruthy();

    // Switch to auto -> label updates to 自动放行 and gains is-warn visual emphasis
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /自动放行/ }));
    const autoBtn = screen.getByRole("button", { name: "权限模式：自动放行" });
    expect(autoBtn.getAttribute("data-permission-mode")).toBe("auto");
    expect(autoBtn.textContent).toContain("自动放行");
    expect(autoBtn.classList.contains("is-warn")).toBe(true);

    // Switch to read_only -> label updates to 只读 and clears is-warn
    fireEvent.click(autoBtn);
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /只读/ }));
    const roBtn = screen.getByRole("button", { name: "权限模式：只读" });
    expect(roBtn.getAttribute("data-permission-mode")).toBe("read_only");
    expect(roBtn.textContent).toContain("只读");
    expect(roBtn.classList.contains("is-warn")).toBe(false);
  });

  it("shows next-turn permission hint only while running with mode different from persistedPermissionMode, and hides on revert, idle, draft, or queue edit", () => {
    const queueItem: QueuedMessage = {
      queue_id: "q-1",
      thread_id: "t-run",
      position: 0,
      text: "Follow up",
      frozen_config: { agent_slot: "codex", permission_mode: "ask" },
      attachments: [],
      status: "queued",
      created_at_ms: 1_700_000_000_100,
      updated_at_ms: 1_700_000_000_100,
    };

    const { rerender } = render(
      <Composer
        nodes={[{ id: "local", name: "Workstation" }]}
        snapshot={sampleSnapshot}
        threadId="t-run"
        permissionMode="ask"
        persistedPermissionMode="ask"
        threadRunning
        busy={false}
        text=""
        queueItems={[queueItem]}
        onEnqueue={vi.fn().mockResolvedValue(true)}
        onSaveQueueEdit={vi.fn().mockResolvedValue(true)}
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
      />,
    );

    // Initially same as persisted -> no hint
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();

    // Switch to auto while running -> status hint appears
    fireEvent.click(screen.getByRole("button", { name: "权限模式：每次询问" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /自动放行/ }));
    const statusHint = screen.getByRole("status");
    expect(statusHint.textContent).toBe("权限已切换为「自动放行」，将在下一轮生效");

    // Entering queue edit mode hides the running-switch hint
    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByText("权限已切换为「自动放行」，将在下一轮生效")).toBeTruthy();

    // Switching back to persisted mode ("ask") removes the hint
    fireEvent.click(screen.getByRole("button", { name: "权限模式：自动放行" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /每次询问/ }));
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();

    // Switch to read_only while running -> hint appears with 只读
    fireEvent.click(screen.getByRole("button", { name: "权限模式：每次询问" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /只读/ }));
    expect(screen.getByText("权限已切换为「只读」，将在下一轮生效")).toBeTruthy();

    // Once turn finishes (threadRunning = false) -> hint automatically disappears
    rerender(
      <Composer
        nodes={[{ id: "local", name: "Workstation" }]}
        snapshot={sampleSnapshot}
        threadId="t-run"
        permissionMode="read_only"
        persistedPermissionMode="ask"
        threadRunning={false}
        busy={false}
        text=""
        queueItems={[queueItem]}
        onEnqueue={vi.fn().mockResolvedValue(true)}
        onSaveQueueEdit={vi.fn().mockResolvedValue(true)}
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
      />,
    );
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();

    // Draft session (persistedPermissionMode undefined) -> never shows hint
    rerender(
      <Composer
        nodes={[{ id: "local", name: "Workstation" }]}
        snapshot={sampleSnapshot}
        threadId=""
        permissionMode="auto"
        persistedPermissionMode={undefined}
        threadRunning
        busy={false}
        text=""
        onEnqueue={vi.fn().mockResolvedValue(true)}
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
      />,
    );
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();
  });

  it("renders safety-boundary note in ThreadApprovalBar only when permissionMode is auto", () => {
    const req = makePermissionRequest();
    const expectedNote = "当前为工作区自动放行；该操作超出工作区范围或属于需人工确认的敏感/高危操作";

    const { rerender, container } = render(
      <ThreadApprovalBar
        requests={[req]}
        adapter={{ slot: "codex" }}
        permissionMode="auto"
        drafts={{}}
        onDraft={vi.fn()}
        onResolve={vi.fn()}
      />,
    );

    const note = screen.getByRole("note");
    expect(note.textContent).toBe(expectedNote);
    expect(EMOJI_RE.test(container.textContent ?? "")).toBe(false);

    // ask mode -> hidden
    rerender(
      <ThreadApprovalBar
        requests={[req]}
        adapter={{ slot: "codex" }}
        permissionMode="ask"
        drafts={{}}
        onDraft={vi.fn()}
        onResolve={vi.fn()}
      />,
    );
    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.queryByText(expectedNote)).toBeNull();

    // read_only mode -> hidden
    rerender(
      <ThreadApprovalBar
        requests={[req]}
        adapter={{ slot: "codex" }}
        permissionMode="read_only"
        drafts={{}}
        onDraft={vi.fn()}
        onResolve={vi.fn()}
      />,
    );
    expect(screen.queryByRole("note")).toBeNull();

    // omitted -> hidden
    rerender(
      <ThreadApprovalBar
        requests={[req]}
        adapter={{ slot: "codex" }}
        drafts={{}}
        onDraft={vi.fn()}
        onResolve={vi.fn()}
      />,
    );
    expect(screen.queryByRole("note")).toBeNull();
  });
});
