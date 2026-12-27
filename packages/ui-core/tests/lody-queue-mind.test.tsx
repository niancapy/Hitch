import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  BotMindDocuments,
  BotMindHistoryResult,
  BotMindRollbackResult,
  BotRecord,
  NodeSettingsSnapshot,
  QueuedMessage,
  QueuedMessageConfig,
  TurnContinuationRecord,
  WorkerProfile,
} from "@hitch/protocol";
import {
  BotStudioPanel,
  Composer,
  MessageQueueTray,
  Timeline,
  TurnContinuationBanner,
} from "../src";

const EMOJI_OR_SYMBOL_ICON_RE = /[\u{2300}-\u{23FF}\u{25A0}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const nodes = [
  { id: "local", name: "Local-Dev", online: true },
  { id: "remote", name: "Linux-GPU", online: true },
];

const snapshot: NodeSettingsSnapshot = {
  node_id: "local",
  display_name: "Local-Dev",
  os_arch: "windows-x86_64",
  daemon_version: "2.2.0",
  config_revision: 1,
  worktree_root: "/worktrees",
  daily_api_cap_usd: 20,
  today_api_spent_usd: 2,
  enable_os_sandbox: true,
  auto_allow_command_prefixes: [],
  builtin_pi_providers: [],
  agent_probes: [],
  agent_configs: [
    {
      adapter: { slot: "codex" },
      label: "Codex",
      enabled: true,
      binary_path: null,
      default_model: "o3",
      default_effort: "high",
      default_provider: null,
      args: [],
      extra_env: {},
      opens_as: "follow_default",
      tui_command: null,
      tui_extra_args: [],
    },
    {
      adapter: { slot: "claude" },
      label: "Claude",
      enabled: true,
      binary_path: null,
      default_model: "sonnet-4",
      default_effort: "medium",
      default_provider: null,
      args: [],
      extra_env: {},
      opens_as: "follow_default",
      tui_command: null,
      tui_extra_args: [],
    },
  ],
};

const profiles: WorkerProfile[] = [
  {
    profile_id: "prof-lead",
    name: "Lead-Architect",
    description: "Main lead profile",
    primary_adapter: { slot: "codex" },
    default_node_id: "local",
    default_model: "o3",
    default_effort: "high",
    system_prompt_prefix: null,
    max_turn_budget_usd: 5,
    updated_at_ms: 1,
    fallback_chain: [],
  },
];

function makeQueued(overrides: Partial<QueuedMessage> & { queue_id: string; position: number; text: string }): QueuedMessage {
  return {
    thread_id: "th-1",
    frozen_config: {
      agent_slot: "codex",
      model: "o3",
      effort: "high",
      permission_mode: "ask",
    },
    attachments: [],
    status: "queued",
    created_at_ms: 1_700_000_000_000 + overrides.position * 1000,
    updated_at_ms: 1_700_000_000_000 + overrides.position * 1000,
    ...overrides,
  };
}

function assertCleanSvgIconsAndNoEmoji(root: HTMLElement) {
  expect(EMOJI_OR_SYMBOL_ICON_RE.test(root.textContent ?? "")).toBe(false);
  const svgs = Array.from(root.querySelectorAll("svg"));
  expect(svgs.length).toBeGreaterThan(0);
  for (const svg of svgs) {
    if (svg.classList.contains("hitch-logo")) continue;
    expect(svg.classList.contains("hitch-icon")).toBe(true);
    expect(svg.getAttribute("stroke-width")).toBe("1.5");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
  }
}

it("MessageQueueTray keeps user-collapsed state across new enqueued items and shows config diffs only on mismatch", () => {
  const onEdit = vi.fn();
  const onRemove = vi.fn();

  const itemSame = makeQueued({
    queue_id: "q-1",
    position: 1,
    text: "Run cargo test after this turn",
    frozen_config: { agent_slot: "codex", model: "o3", effort: "high", permission_mode: "ask" },
  });
  const itemDiff = makeQueued({
    queue_id: "q-2",
    position: 2,
    text: "Audit with Claude low effort",
    frozen_config: { agent_slot: "claude", model: "sonnet-4", effort: "low", permission_mode: "auto" },
  });
  const currentConfig: QueuedMessageConfig = {
    agent_slot: "codex",
    model: "o3",
    effort: "high",
    permission_mode: "ask",
  };

  const { rerender, container } = render(
    <MessageQueueTray
      items={[itemSame, itemDiff]}
      currentConfig={currentConfig}
      onEdit={onEdit}
      onRemove={onRemove}
    />,
  );

  // Expanded by default
  const toggle = screen.getByRole("button", { name: /待发送队列/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(within(toggle).getByText("2")).toBeTruthy();

  // First item matches currentConfig -> zero diff badges
  const rows = screen.getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(within(rows[0]!).queryByLabelText("冻结配置差异")).toBeNull();

  // Second item differs on all 4 fields -> displays compact diff badges
  const diffWrap = within(rows[1]!).getByLabelText("冻结配置差异");
  expect(within(diffWrap).getByText("引擎: Claude")).toBeTruthy();
  expect(within(diffWrap).getByText("模型: sonnet-4")).toBeTruthy();
  expect(within(diffWrap).getByText("档位: low")).toBeTruthy();
  expect(within(diffWrap).getByText("权限: 自动")).toBeTruthy();

  assertCleanSvgIconsAndNoEmoji(container);

  // User manually collapses tray
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("listitem")).toBeNull();

  // New message enqueued -> updates count to 3 WITHOUT forcing collapsed tray open!
  const itemThird = makeQueued({ queue_id: "q-3", position: 3, text: "Deploy preview" });
  rerender(
    <MessageQueueTray
      items={[itemSame, itemDiff, itemThird]}
      currentConfig={currentConfig}
      onEdit={onEdit}
      onRemove={onRemove}
    />,
  );
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(within(toggle).getByText("3")).toBeTruthy();
  expect(screen.queryByRole("listitem")).toBeNull();

  // Re-expanding shows all 3 items and Remove invokes callback with queue_id
  fireEvent.click(toggle);
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "移除第 2 条排队消息" }));
  expect(onRemove).toHaveBeenCalledWith("q-2");
});

it("Composer supports enqueueing while busy, in-place queue editing with lossless draft stash/restore, Escape cancel, and removal", async () => {
  const onSend = vi.fn().mockResolvedValue(true);
  const onEnqueue = vi.fn().mockResolvedValue(true);
  const onSaveQueueEdit = vi.fn().mockResolvedValue(true);
  const onRemoveQueueItem = vi.fn().mockResolvedValue(true);

  const initialQueue: QueuedMessage[] = [
    makeQueued({
      queue_id: "q-1",
      position: 1,
      text: "First queued prompt",
      frozen_config: { agent_slot: "claude", model: "sonnet-4", effort: "low", permission_mode: "read_only" },
    }),
    makeQueued({
      queue_id: "q-2",
      position: 2,
      text: "Second queued prompt",
      frozen_config: { agent_slot: "codex", model: "o3", effort: "high", permission_mode: "ask" },
    }),
  ];

  function Harness() {
    const [text, setText] = useState("My unsent draft text");
    const [queue, setQueue] = useState<QueuedMessage[]>(initialQueue);

    return (
      <Composer
        nodes={nodes}
        snapshot={snapshot}
        adapter={{ slot: "codex" }}
        busy={true}
        text={text}
        onTextChange={setText}
        onNodeChange={vi.fn()}
        onSend={onSend}
        queueItems={queue}
        onEnqueue={async (nextText, frozenConfig) => {
          const ok = await onEnqueue(nextText, frozenConfig);
          if (ok) {
            setQueue(prev => [
              ...prev,
              makeQueued({
                queue_id: `q-${prev.length + 1}`,
                position: prev.length + 1,
                text: nextText,
                frozen_config: frozenConfig,
              }),
            ]);
            setText("");
          }
          return ok;
        }}
        onSaveQueueEdit={async (queueId, nextText, frozenConfig) => {
          const ok = await onSaveQueueEdit(queueId, nextText, frozenConfig);
          if (ok) {
            setQueue(prev =>
              prev.map(item =>
                item.queue_id === queueId ? { ...item, text: nextText, frozen_config: frozenConfig } : item,
              ),
            );
          }
          return ok;
        }}
        onRemoveQueueItem={async queueId => {
          await onRemoveQueueItem(queueId);
          setQueue(prev => prev.filter(item => item.queue_id !== queueId));
          return true;
        }}
      />
    );
  }

  const { container } = render(<Harness />);

  // Customize current composer config before entering queue edit
  fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
  const customDlg = screen.getByRole("dialog", { name: "选择模型与智能体" });
  fireEvent.click(within(customDlg).getByRole("button", { name: "推理强度：超高" }));
  fireEvent.click(within(customDlg).getByRole("button", { name: "手动输入模型 ID…" }));
  fireEvent.change(within(customDlg).getByLabelText("自定义模型 ID"), { target: { value: "o3-mini" } });
  fireEvent.click(within(customDlg).getByRole("button", { name: "应用" }));
  fireEvent.click(screen.getByRole("button", { name: /权限模式/ }));
  fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /自动放行/ }));

  // 1. Click Edit on item #1 -> stashes draft & config, loads item #1 into Composer with cobalt edit banner
  fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条排队消息" }));
  expect(screen.getByText(/正在编辑第.*1.*条排队消息 · 原位保存，不改变发送顺序/)).toBeTruthy();
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("First queued prompt");
  expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("sonnet-4");
  expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("低");
  expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("data-permission-mode")).toBe("read_only");
  assertCleanSvgIconsAndNoEmoji(container);

  // Edit text and frozen config, then click Save -> calls onSaveQueueEdit (NOT onSend) and restores stashed draft!
  fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Edited first prompt" } });
  fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "选择模型与智能体" })).getByRole("button", { name: "推理强度：中" }));
  fireEvent.keyDown(window, { key: "Escape" });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
  });
  expect(onSend).not.toHaveBeenCalled();
  expect(onSaveQueueEdit).toHaveBeenCalledWith("q-1", "Edited first prompt", {
    agent_slot: "claude",
    model: "sonnet-4",
    effort: "medium",
    permission_mode: "read_only",
  });
  // Stashed draft & config restored losslessly!
  expect(screen.queryByText(/正在编辑第/)).toBeNull();
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("My unsent draft text");
  expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("o3-mini");
  expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("超高");
  expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("data-permission-mode")).toBe("auto");

  // 2. Click Edit on item #2 -> press Escape -> cancels edit and restores original draft without saving
  fireEvent.click(screen.getByRole("button", { name: "编辑第 2 条排队消息" }));
  expect(screen.getByText(/正在编辑第.*2.*条排队消息/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Abandoned edit" } });
  fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Escape" });
  expect(screen.queryByText(/正在编辑第/)).toBeNull();
  expect(onSaveQueueEdit).toHaveBeenCalledTimes(1);
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("My unsent draft text");
  expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("o3-mini");

  // 3. Submit while busy -> calls onEnqueue with frozen config instead of onSend
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "加入队列" }));
  });
  expect(onSend).not.toHaveBeenCalled();
  expect(onEnqueue).toHaveBeenCalledWith("My unsent draft text", {
    agent_slot: "codex",
    model: "o3-mini",
    effort: "xhigh",
    permission_mode: "auto",
  });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");

  // 4. Remove queued item
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "移除第 1 条排队消息" }));
  });
  expect(onRemoveQueueItem).toHaveBeenCalledWith("q-1");
});

it("TurnContinuationBanner renders pending (with cancel), dispatched, exhausted, and hides cancelled", () => {
  const onCancel = vi.fn();
  const base: TurnContinuationRecord = {
    thread_id: "th-1",
    interrupted_turn_id: "turn-0",
    continuation_turn_id: null,
    attempt_count: 0,
    status: "pending",
    cancel_reason: null,
    created_at_ms: 1000,
    updated_at_ms: 1000,
  };

  // Pending state with cancel action
  const { rerender, container } = render(
    <Timeline
      events={[]}
      busy={false}
      onRollback={vi.fn()}
      continuation={base}
      onCancelContinuation={onCancel}
    />,
  );
  expect(screen.getByText("检测到上次重启中断，将自动续推一次（continue）")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "取消续推" }));
  expect(onCancel).toHaveBeenCalledTimes(1);
  assertCleanSvgIconsAndNoEmoji(container);

  // Dispatched state (quiet, no cancel button)
  rerender(
    <Timeline
      events={[]}
      busy={false}
      onRollback={vi.fn()}
      continuation={{ ...base, status: "dispatched", attempt_count: 1, continuation_turn_id: "turn-1" }}
      onCancelContinuation={onCancel}
    />,
  );
  expect(screen.getByText("已自动续推中断轮次（最多 1 次）")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "取消续推" })).toBeNull();
  assertCleanSvgIconsAndNoEmoji(container);

  // Exhausted state
  rerender(
    <Timeline
      events={[]}
      busy={false}
      onRollback={vi.fn()}
      continuation={{ ...base, status: "exhausted", attempt_count: 1 }}
      onCancelContinuation={onCancel}
    />,
  );
  expect(screen.getByText("自动续推再次中断，已停止自动重试，请手动确认后继续")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "取消续推" })).toBeNull();
  assertCleanSvgIconsAndNoEmoji(container);

  // Cancelled state renders nothing
  rerender(<TurnContinuationBanner record={{ ...base, status: "cancelled" }} onCancel={onCancel} />);
  expect(screen.queryByRole("status")).toBeNull();
});

it("BotStudioPanel displays session_frozen badge, Git history with two-step rollback, refresh, and surfaces errors without swallowing", async () => {
  const bot: BotRecord = {
    bot_id: "bot-mind-1",
    name: "Mind-Bot",
    host_node_id: "local",
    visible_nodes: ["local"],
    default_profile: "prof-lead",
    soul_sha256: "1111aaaa2222",
    memory_sha256: "3333bbbb4444",
    home_thread_id: null,
    sleep_status: "awake",
    last_active_at_ms: Date.now() - 30_000,
    last_hlc_key: "1",
    deleted: false,
  };

  const docsV2: BotMindDocuments = {
    bot_id: "bot-mind-1",
    soul_md: "# Soul v2",
    memory_md: "# Memory v2",
    soul_sha256: "1111aaaa2222",
    memory_sha256: "3333bbbb4444",
  };
  const docsV1: BotMindDocuments = {
    bot_id: "bot-mind-1",
    soul_md: "# Soul v1",
    memory_md: "# Memory v1",
    soul_sha256: "000011112222",
    memory_sha256: "999988887777",
  };
  const historyInitial: BotMindHistoryResult = {
    bot_id: "bot-mind-1",
    session_frozen: true,
    commits: [
      {
        commit_oid: "abcdef1234567890",
        message: "Refine review checklist",
        timestamp_ms: Date.now() - 5 * 60_000,
        changed_paths: ["SOUL.md", "MEMORY.md"],
      },
      {
        commit_oid: "1234567890abcdef",
        message: "Initial persona setup",
        timestamp_ms: Date.now() - 2 * 3_600_000,
        changed_paths: ["SOUL.md"],
      },
    ],
  };
  const historyAfterRollback: BotMindHistoryResult = {
    bot_id: "bot-mind-1",
    session_frozen: true,
    commits: [
      {
        commit_oid: "9988776655443322",
        message: "Revert to 1234567",
        timestamp_ms: Date.now() - 1000,
        changed_paths: ["SOUL.md", "MEMORY.md"],
      },
      ...historyInitial.commits,
    ],
  };

  const onMindGet = vi.fn<() => Promise<BotMindDocuments>>()
    .mockResolvedValueOnce(docsV2)
    .mockResolvedValueOnce(docsV1);
  const onMindHistory = vi.fn<() => Promise<BotMindHistoryResult>>()
    .mockResolvedValueOnce(historyInitial)
    .mockResolvedValueOnce(historyAfterRollback);
  const rollbackResult: BotMindRollbackResult = {
    bot_id: "bot-mind-1",
    rolled_back_to: "1234567890abcdef",
    new_commit_oid: "9988776655443322",
    session_frozen: true,
  };
  const onMindRollback = vi.fn()
    .mockRejectedValueOnce(new Error("git tree dirty"))
    .mockResolvedValueOnce(rollbackResult);

  const { container } = render(
    <BotStudioPanel
      bots={[bot]}
      nodes={nodes}
      profiles={profiles}
      projects={[]}
      takeovers={[]}
      busy={false}
      onBotUpsert={vi.fn().mockResolvedValue(undefined)}
      onBotDelete={vi.fn().mockResolvedValue(true)}
      onBotWake={vi.fn().mockResolvedValue(true)}
      onBotSleep={vi.fn().mockResolvedValue(true)}
      onMindGet={onMindGet}
      onMindPut={vi.fn().mockResolvedValue(docsV2)}
      onMindHistory={onMindHistory}
      onMindRollback={onMindRollback}
      onTakeoverBind={vi.fn().mockResolvedValue(true)}
      onTakeoverUnbind={vi.fn().mockResolvedValue(true)}
    />,
  );
  await act(async () => { await Promise.resolve(); });

  // Session frozen semantic badge rendered
  expect(
    screen.getByText("当前常驻会话已冻结记忆快照（保护 Prompt 缓存，新会话或重连生效）"),
  ).toBeTruthy();

  // Commits rendered with short SHA, message, changed paths, and relative time
  const historyPanel = screen.getByLabelText("记忆版本历史");
  expect(within(historyPanel).getByText("abcdef1")).toBeTruthy();
  expect(within(historyPanel).getByText("Refine review checklist")).toBeTruthy();
  expect(within(historyPanel).getByText("5 分钟前")).toBeTruthy();
  expect(within(historyPanel).getByText("1234567")).toBeTruthy();
  expect(within(historyPanel).getByText("Initial persona setup")).toBeTruthy();
  expect(within(historyPanel).getByText("2 小时前")).toBeTruthy();
  expect(within(historyPanel).getAllByText("SOUL.md").length).toBeGreaterThanOrEqual(2);
  expect(within(historyPanel).getByText("MEMORY.md")).toBeTruthy();
  assertCleanSvgIconsAndNoEmoji(container);

  // First click shows two-step confirmation (does NOT call rollback yet)
  fireEvent.click(screen.getByRole("button", { name: "回滚至 1234567" }));
  expect(onMindRollback).not.toHaveBeenCalled();

  // First confirm fails -> error is explicitly displayed, never swallowed
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "确认回滚至 1234567" }));
  });
  expect(onMindRollback).toHaveBeenCalledWith({
    bot_id: "bot-mind-1",
    commit_oid: "1234567890abcdef",
  });
  expect(screen.getByRole("alert").textContent).toContain("git tree dirty");

  // Retry confirm succeeds -> refreshes docs & history and updates SOUL/MEMORY editors
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "确认回滚至 1234567" }));
  });
  expect(onMindGet).toHaveBeenCalledTimes(2);
  expect(onMindHistory).toHaveBeenCalledTimes(2);
  expect((screen.getByLabelText("SOUL.md") as HTMLTextAreaElement).value).toBe("# Soul v1");
  expect((screen.getByLabelText("MEMORY.md") as HTMLTextAreaElement).value).toBe("# Memory v1");
  expect(within(historyPanel).getByText("9988776")).toBeTruthy();
});

it("protects new Lody CSS button classes against .btn cascade and hides queue diff tags under 520px", async () => {
  const fsMod = "node:fs";
  const pathMod = "node:path";
  const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
    readFileSync: (path: string, encoding: "utf8") => string;
  };
  const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
    resolve: (...segments: string[]) => string;
  };
  const baseDir = (import.meta as unknown as { dirname?: string }).dirname ?? ".";
  const stylesCss = readFileSync(resolve(baseDir, "../src/styles.css"), "utf8");
  const workbenchesCss = readFileSync(resolve(baseDir, "../src/components/workbenches.css"), "utf8");

  expect(stylesCss).toMatch(/\.btn\.queue-tray-toggle\s*\{/);
  expect(stylesCss).toMatch(/\.btn\.queue-row-btn\s*\{/);
  expect(stylesCss).toMatch(/\.btn\.continuation-cancel-btn\s*\{/);
  expect(stylesCss).toMatch(/\.composer\s+\.btn\.composer-enqueue-btn/);
  expect(stylesCss).toMatch(/@media\s*\(max-width:\s*520px\)[\s\S]*?\.queue-diff-tags[\s\S]*?display:\s*none/);
  expect(stylesCss).toMatch(/@container\s*\(max-width:\s*520px\)[\s\S]*?\.queue-diff-tags[\s\S]*?display:\s*none/);

  expect(workbenchesCss).toMatch(/\.btn\.mind-rollback-btn/);
  expect(workbenchesCss).toMatch(/\.btn\.mind-rollback-confirm/);
  expect(workbenchesCss).toMatch(/\.btn\.mind-rollback-cancel/);
});

it("P0: Composer isolates queue edit state from parent draft so unmounting mid-edit never overwrites or loses unsent draft", async () => {
  const onSend = vi.fn().mockResolvedValue(true);
  const onSaveQueueEdit = vi.fn().mockResolvedValue(true);
  let parentDraft = "Original unsent draft";
  const onTextChange = vi.fn((next: string) => {
    parentDraft = next;
  });

  const queuedItem = makeQueued({
    queue_id: "q-p0",
    position: 1,
    text: "Queued item content",
    frozen_config: { agent_slot: "claude", model: "sonnet-4", effort: "low", permission_mode: "read_only" },
  });

  function renderComposer() {
    return render(
      <Composer
        nodes={nodes}
        snapshot={snapshot}
        adapter={{ slot: "codex" }}
        busy={true}
        text={parentDraft}
        onTextChange={onTextChange}
        onNodeChange={vi.fn()}
        onSend={onSend}
        queueItems={[queuedItem]}
        onEnqueue={vi.fn().mockResolvedValue(true)}
        onSaveQueueEdit={onSaveQueueEdit}
      />,
    );
  }

  const view = renderComposer();
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Original unsent draft");

  // Entering queue edit mode and typing inside the edit buffer MUST NOT call parent onTextChange
  fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条排队消息" }));
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Queued item content");
  fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Mid-edit temporary change" } });
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Mid-edit temporary change");
  expect(onTextChange).not.toHaveBeenCalled();
  expect(parentDraft).toBe("Original unsent draft");

  // Unmount mid-edit (simulating switching threads where Composer key changes) and remount
  view.unmount();
  renderComposer();
  expect(parentDraft).toBe("Original unsent draft");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Original unsent draft");
});

it("P1-1: Composer skips onSaveQueueEdit on no-op save and preserves or removes queued attachments accurately", async () => {
  const onSaveQueueEdit = vi.fn().mockResolvedValue(true);
  const initialItem = makeQueued({
    queue_id: "q-att",
    position: 1,
    text: "Inspect spec and code",
    frozen_config: { agent_slot: "codex", model: "o3", effort: "high", permission_mode: "ask" },
    attachments: ["docs/spec.md", "src/main.rs"],
  });

  function Harness() {
    const [text, setText] = useState("Untouched draft");
    const [queue, setQueue] = useState<QueuedMessage[]>([initialItem]);
    return (
      <Composer
        nodes={nodes}
        snapshot={snapshot}
        adapter={{ slot: "codex" }}
        busy={true}
        text={text}
        onTextChange={setText}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
        queueItems={queue}
        onEnqueue={vi.fn().mockResolvedValue(true)}
        onSaveQueueEdit={async (queueId, nextText, frozenConfig, attachments) => {
          const ok = await onSaveQueueEdit(queueId, nextText, frozenConfig, attachments);
          if (ok) {
            setQueue(prev =>
              prev.map(item =>
                item.queue_id === queueId
                  ? { ...item, text: nextText, frozen_config: frozenConfig, attachments }
                  : item,
              ),
            );
          }
          return ok;
        }}
      />
    );
  }

  const { container } = render(<Harness />);

  // 1. Open edit and click Save without any modifications -> MUST NOT call onSaveQueueEdit
  fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条排队消息" }));
  expect(screen.getByText("docs/spec.md")).toBeTruthy();
  expect(screen.getByText("src/main.rs")).toBeTruthy();
  assertCleanSvgIconsAndNoEmoji(container);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
  });
  expect(onSaveQueueEdit).not.toHaveBeenCalled();
  expect(screen.queryByText(/正在编辑第/)).toBeNull();
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Untouched draft");

  // 2. Edit text only -> MUST preserve both existing attachments
  fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条排队消息" }));
  fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Inspect spec and code thoroughly" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
  });
  expect(onSaveQueueEdit).toHaveBeenCalledTimes(1);
  expect(onSaveQueueEdit).toHaveBeenLastCalledWith(
    "q-att",
    "Inspect spec and code thoroughly",
    { agent_slot: "codex", model: "o3", effort: "high", permission_mode: "ask" },
    ["docs/spec.md", "src/main.rs"],
  );

  // 3. Remove one attachment without editing text -> counts as a change and passes remaining attachments
  fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条排队消息" }));
  fireEvent.click(screen.getByRole("button", { name: "移除附件 docs/spec.md" }));
  expect(screen.queryByText("docs/spec.md")).toBeNull();
  expect(screen.getByText("src/main.rs")).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
  });
  expect(onSaveQueueEdit).toHaveBeenCalledTimes(2);
  expect(onSaveQueueEdit).toHaveBeenLastCalledWith(
    "q-att",
    "Inspect spec and code thoroughly",
    { agent_slot: "codex", model: "o3", effort: "high", permission_mode: "ask" },
    ["src/main.rs"],
  );
});

it("P1-3: BotStudioPanel guards cross-bot async history/rollback races and distinguishes post-rollback refresh failure from rollback failure", async () => {
  const botA: BotRecord = {
    bot_id: "bot-a",
    name: "Alpha-Bot",
    host_node_id: "local",
    visible_nodes: ["local"],
    default_profile: "prof-lead",
    soul_sha256: "aaaa1111",
    memory_sha256: "aaaa2222",
    home_thread_id: null,
    sleep_status: "awake",
    last_active_at_ms: 100,
    last_hlc_key: "1",
    deleted: false,
  };
  const botB: BotRecord = {
    ...botA,
    bot_id: "bot-b",
    name: "Beta-Bot",
    soul_sha256: "bbbb1111",
    memory_sha256: "bbbb2222",
  };

  const historyA: BotMindHistoryResult = {
    bot_id: "bot-a",
    session_frozen: true,
    commits: [
      { commit_oid: "aaaa111222333444", message: "Alpha commit", timestamp_ms: Date.now() - 60_000, changed_paths: ["SOUL.md"] },
    ],
  };
  const historyB: BotMindHistoryResult = {
    bot_id: "bot-b",
    session_frozen: false,
    commits: [
      { commit_oid: "bbbb999888777666", message: "Beta commit", timestamp_ms: Date.now() - 120_000, changed_paths: ["MEMORY.md"] },
    ],
  };

  let rejectStaleRefreshA!: (err: Error) => void;
  let rejectStaleRollbackA!: (err: Error) => void;
  let mindGetFailForB = false;
  let historyCallsA = 0;

  const onMindGet = vi.fn(async (botId: string): Promise<BotMindDocuments> => {
    if (botId === "bot-b" && mindGetFailForB) {
      throw new Error("network timeout on refresh");
    }
    return {
      bot_id: botId,
      soul_md: `# Soul of ${botId}`,
      memory_md: `# Memory of ${botId}`,
      soul_sha256: botId === "bot-a" ? "aaaa1111" : "bbbb1111",
      memory_sha256: botId === "bot-a" ? "aaaa2222" : "bbbb2222",
    };
  });

  const onMindHistory = vi.fn(async (botId: string): Promise<BotMindHistoryResult> => {
    if (botId === "bot-a") {
      historyCallsA += 1;
      if (historyCallsA === 1) return historyA;
      return new Promise<BotMindHistoryResult>((_resolve, reject) => {
        rejectStaleRefreshA = reject;
      });
    }
    return historyB;
  });

  const onMindRollback = vi.fn(async ({ bot_id, commit_oid }: { bot_id: string; commit_oid: string }): Promise<BotMindRollbackResult> => {
    if (bot_id === "bot-a") {
      return new Promise<BotMindRollbackResult>((_resolve, reject) => {
        rejectStaleRollbackA = reject;
      });
    }
    return {
      bot_id,
      rolled_back_to: commit_oid,
      new_commit_oid: "fedcba9876543210",
      session_frozen: false,
    };
  });

  render(
    <BotStudioPanel
      bots={[botA, botB]}
      nodes={nodes}
      profiles={profiles}
      projects={[]}
      takeovers={[]}
      busy={false}
      onBotUpsert={vi.fn().mockResolvedValue(undefined)}
      onBotDelete={vi.fn().mockResolvedValue(true)}
      onBotWake={vi.fn().mockResolvedValue(true)}
      onBotSleep={vi.fn().mockResolvedValue(true)}
      onMindGet={onMindGet}
      onMindPut={vi.fn().mockResolvedValue(undefined)}
      onMindHistory={onMindHistory}
      onMindRollback={onMindRollback}
      onTakeoverBind={vi.fn().mockResolvedValue(true)}
      onTakeoverUnbind={vi.fn().mockResolvedValue(true)}
    />,
  );
  await act(async () => { await Promise.resolve(); });

  // Alpha-Bot is selected and shows frozen badge + Alpha commit
  expect(screen.getByText("Alpha commit")).toBeTruthy();
  expect(screen.getByText(/当前常驻会话已冻结记忆快照/)).toBeTruthy();

  // Start async refresh AND rollback on Alpha-Bot, then switch to Beta-Bot before either settles
  fireEvent.click(screen.getByRole("button", { name: "刷新历史" }));
  fireEvent.click(screen.getByRole("button", { name: "回滚至 aaaa111" }));
  fireEvent.click(screen.getByRole("button", { name: "确认回滚至 aaaa111" }));

  // Switch to Beta-Bot
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /Beta-Bot/ }));
    await Promise.resolve();
  });

  // Beta-Bot should immediately have clean state (not frozen, no pending confirm/loading, Beta commit shown)
  expect(screen.getByText("Beta commit")).toBeTruthy();
  expect(screen.queryByText(/当前常驻会话已冻结记忆快照/)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  const betaRollbackBtn = screen.getByRole("button", { name: "回滚至 bbbb999" }) as HTMLButtonElement;
  expect(betaRollbackBtn.disabled).toBe(false);

  // Now reject Alpha-Bot's stale refresh and rollback promises -> MUST NOT pollute Beta-Bot!
  await act(async () => {
    rejectStaleRefreshA(new Error("stale alpha history error"));
    rejectStaleRollbackA(new Error("stale alpha rollback error"));
    await Promise.resolve();
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Beta commit")).toBeTruthy();
  expect(screen.queryByText(/当前常驻会话已冻结记忆快照/)).toBeNull();

  // On Beta-Bot: rollback RPC succeeds, but subsequent mind_get refresh fails ->
  // MUST NOT misreport as "回滚失败", must report rollback succeeded + refresh failed!
  mindGetFailForB = true;
  fireEvent.click(screen.getByRole("button", { name: "回滚至 bbbb999" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "确认回滚至 bbbb999" }));
    await Promise.resolve();
  });

  const alertText = screen.getByRole("alert").textContent ?? "";
  expect(alertText).not.toContain("回滚失败");
  expect(alertText).toContain("已回滚至 bbbb999");
  expect(alertText).toContain("刷新视图失败");
});
