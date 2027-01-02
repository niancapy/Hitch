import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  PermissionMode,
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
  external_skill_sync: { enabled: false, targets: ["shared"] },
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

describe("Three-tier permission UI/UX regressions (ui-core)", () => {
  it("renders permission pill for ask / auto / full_access with danger emphasis on full_access and accurate Chinese copy", () => {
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

    const permBtn = screen.getByRole("button", { name: "权限模式：请求批准" });
    expect(permBtn.getAttribute("data-permission-mode")).toBe("ask");
    expect(permBtn.getAttribute("aria-haspopup")).toBe("menu");
    expect(permBtn.textContent).toContain("请求批准");
    expect(permBtn.classList.contains("is-auto")).toBe(false);
    expect(permBtn.classList.contains("is-danger")).toBe(false);
    expect(EMOJI_RE.test(container.textContent ?? "")).toBe(false);

    // Open menu and verify three-tier descriptions
    fireEvent.click(permBtn);
    const menu = screen.getByRole("menu", { name: "权限模式" });
    expect(within(menu).getByText("写文件、编辑代码与执行命令均需你批准")).toBeTruthy();
    expect(within(menu).getByText("工作区内安全读写与常用命令自动放行，越界或高危仍需确认")).toBeTruthy();
    expect(within(menu).getByText("ACP YOLO 模式：跳过审批与沙箱限制，完全自动执行")).toBeTruthy();

    const fullAccessItem = within(menu).getByRole("menuitemradio", { name: /完全访问/ });
    expect(fullAccessItem.classList.contains("is-danger")).toBe(true);

    // Switch to auto -> label updates to 帮我批准 with is-auto styling
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /帮我批准/ }));
    const autoBtn = screen.getByRole("button", { name: "权限模式：帮我批准" });
    expect(autoBtn.getAttribute("data-permission-mode")).toBe("auto");
    expect(autoBtn.textContent).toContain("帮我批准");
    expect(autoBtn.classList.contains("is-auto")).toBe(true);
    expect(autoBtn.classList.contains("is-danger")).toBe(false);

    // Switch to full_access -> label updates to 完全访问 with is-danger high-risk warning styling
    fireEvent.click(autoBtn);
    fireEvent.click(
      within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /完全访问/ }),
    );
    const fullBtn = screen.getByRole("button", { name: "权限模式：完全访问" });
    expect(fullBtn.getAttribute("data-permission-mode")).toBe("full_access");
    expect(fullBtn.textContent).toContain("完全访问");
    expect(fullBtn.classList.contains("is-danger")).toBe(true);
    expect(fullBtn.classList.contains("is-auto")).toBe(false);
  });

  it("normalizes legacy read_only snapshot value to ask (请求批准)", () => {
    render(
      <Composer
        nodes={[{ id: "local", name: "Workstation" }]}
        snapshot={sampleSnapshot}
        permissionMode={"read_only" as unknown as PermissionMode}
        busy={false}
        text=""
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
      />,
    );

    const permBtn = screen.getByRole("button", { name: "权限模式：请求批准" });
    expect(permBtn.getAttribute("data-permission-mode")).toBe("ask");
    expect(permBtn.textContent).toContain("请求批准");
    expect(permBtn.classList.contains("is-danger")).toBe(false);
  });

  it("shows accurate permission-switch hint when idle queue vs non-empty queue with frozen permissions, and hides on revert, idle, draft, or queue edit", () => {
    const queueItem: QueuedMessage = {
      queue_id: "q-1",
      thread_id: "t-run",
      position: 0,
      text: "Follow up",
      frozen_config: { agent_slot: "codex", permission_mode: "full_access" },
      attachments: [],
      status: "queued",
      created_at_ms: 1_700_000_000_100,
      updated_at_ms: 1_700_000_000_100,
    };

    // 1. Running with NO queued messages -> promises next-turn effect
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
        queueItems={[]}
        queuedMessageCount={0}
        onEnqueue={vi.fn().mockResolvedValue(true)}
        onSaveQueueEdit={vi.fn().mockResolvedValue(true)}
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
      />,
    );

    // Initially same as persisted -> no hint
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();

    // Switch to auto while running (queue confirmed empty: 0) -> status hint promises next turn
    fireEvent.click(screen.getByRole("button", { name: "权限模式：请求批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /帮我批准/ }));
    expect(screen.getByRole("status").textContent).toBe("权限已切换为「帮我批准」，将在下一轮生效");

    // 1b. When queue is unconfirmed (queuedMessageCount === undefined), NEVER promise next-turn effect even if queueItems is []
    rerender(
      <Composer
        nodes={[{ id: "local", name: "Workstation" }]}
        snapshot={sampleSnapshot}
        threadId="t-run"
        permissionMode="auto"
        persistedPermissionMode="ask"
        threadRunning
        busy={false}
        text=""
        queueItems={[]}
        queuedMessageCount={undefined}
        onEnqueue={vi.fn().mockResolvedValue(true)}
        onSaveQueueEdit={vi.fn().mockResolvedValue(true)}
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
      />,
    );
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();
    expect(screen.getByRole("status").textContent).toBe(
      "权限已切换为「帮我批准」，仅对之后新发送的消息生效（已排队消息保留各自冻结权限）",
    );

    // 2. When queued messages exist (e.g. head frozen at full_access), hint MUST NOT falsely promise next-turn effect
    rerender(
      <Composer
        nodes={[{ id: "local", name: "Workstation" }]}
        snapshot={sampleSnapshot}
        threadId="t-run"
        permissionMode="auto"
        persistedPermissionMode="ask"
        threadRunning
        busy={false}
        text=""
        queueItems={[queueItem]}
        queuedMessageCount={1}
        onEnqueue={vi.fn().mockResolvedValue(true)}
        onSaveQueueEdit={vi.fn().mockResolvedValue(true)}
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
      />,
    );
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();
    expect(screen.getByRole("status").textContent).toBe(
      "权限已切换为「帮我批准」，仅对之后新发送的消息生效；队列中已排队的 1 条消息保留各自冻结权限",
    );

    // Entering queue edit mode hides the running-switch hint
    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));
    expect(screen.queryByText(/保留各自冻结权限/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(
      screen.getByText("权限已切换为「帮我批准」，仅对之后新发送的消息生效；队列中已排队的 1 条消息保留各自冻结权限"),
    ).toBeTruthy();

    // Switching back to persisted mode ("ask") removes the hint
    fireEvent.click(screen.getByRole("button", { name: "权限模式：帮我批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /请求批准/ }));
    expect(screen.queryByText(/保留各自冻结权限/)).toBeNull();
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();

    // Switch to full_access while running with queue -> hint reflects queued messages
    fireEvent.click(screen.getByRole("button", { name: "权限模式：请求批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /完全访问/ }));
    expect(
      screen.getByText("权限已切换为「完全访问」，仅对之后新发送的消息生效；队列中已排队的 1 条消息保留各自冻结权限"),
    ).toBeTruthy();

    // Once turn finishes (threadRunning = false) -> hint automatically disappears
    rerender(
      <Composer
        nodes={[{ id: "local", name: "Workstation" }]}
        snapshot={sampleSnapshot}
        threadId="t-run"
        permissionMode="full_access"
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
    expect(screen.queryByText(/保留各自冻结权限/)).toBeNull();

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

  it("renders mode notes in ThreadApprovalBar for auto and full_access fallback, and hides for ask or omitted", () => {
    const req = makePermissionRequest();
    const expectedAutoNote = "当前为「帮我批准」模式；该操作超出工作区范围或属于需人工确认的敏感/高危操作";
    const expectedFullAccessNote = "当前为「完全访问」模式；底层引擎仍发起了人工审批兜底请求，请核对后再放行";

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

    const autoNote = screen.getByRole("note");
    expect(autoNote.textContent).toBe(expectedAutoNote);
    expect(autoNote.classList.contains("is-danger")).toBe(false);
    expect(EMOJI_RE.test(container.textContent ?? "")).toBe(false);

    // full_access fallback -> danger note
    rerender(
      <ThreadApprovalBar
        requests={[req]}
        adapter={{ slot: "codex" }}
        permissionMode="full_access"
        drafts={{}}
        onDraft={vi.fn()}
        onResolve={vi.fn()}
      />,
    );
    const fullAccessNote = screen.getByRole("note");
    expect(fullAccessNote.textContent).toBe(expectedFullAccessNote);
    expect(fullAccessNote.classList.contains("is-danger")).toBe(true);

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
