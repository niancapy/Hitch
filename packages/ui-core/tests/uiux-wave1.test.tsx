import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ThreadEvent, ThreadSummary } from "@hitch/protocol";
import { afterEach, expect, it, vi } from "vitest";
import {
  CommandPalette,
  extractTouchedFiles,
  groupThreadsByTime,
  SIDEBAR_WIDTH_KEY,
  SidebarThreadList,
  Timeline,
  WelcomeEmptyState,
  Workbench,
} from "../src";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeEvent(
  seq: number,
  turn_id: string,
  event_kind: ThreadEvent["event_kind"],
  payload: ThreadEvent["payload"],
): ThreadEvent {
  return {
    thread_id: "thread-1",
    turn_id,
    item_id: null,
    seq,
    event_kind,
    payload,
    created_at_ms: 1_700_000_000_000 + seq * 1000,
  };
}

function makeThread(thread_id: string, updated_at_ms: number): ThreadSummary {
  return {
    thread_id,
    origin_node_id: "local",
    trace_id: "tr-1",
    thread_kind: "direct",
    project_id: null,
    issue_id: null,
    bot_id: null,
    adapter: { slot: "codex" },
    workspace_path: "/repo",
    last_seq: 1,
    status: "idle",
    created_at_ms: updated_at_ms,
    updated_at_ms,
  };
}

it("filters, navigates with keyboard and executes items in CommandPalette", () => {
  const onOpenChange = vi.fn();
  const onChat = vi.fn();
  const onSettings = vi.fn();
  const onTheme = vi.fn();

  render(
    <CommandPalette
      open
      onOpenChange={onOpenChange}
      items={[
        { id: "chat", label: "切换到 对话", group: "工作台", keywords: ["studio"], onSelect: onChat },
        { id: "settings", label: "切换到 设备设置", group: "工作台", keywords: ["config"], shortcut: "Ctrl ,", onSelect: onSettings },
        { id: "theme", label: "切换深色主题", group: "快捷操作", keywords: ["dark"], onSelect: onTheme },
      ]}
    />,
  );

  const dialog = screen.getByRole("dialog", { name: "命令面板" });
  const input = within(dialog).getByLabelText("搜索命令");

  // ArrowDown moves selection from index 0 to index 1 (settings), Enter executes it
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onOpenChange).toHaveBeenCalledWith(false);
  expect(onSettings).toHaveBeenCalledTimes(1);

  // Filter narrows list and shows empty state for unmatched queries
  fireEvent.change(input, { target: { value: "dark" } });
  expect(within(dialog).getByRole("option", { name: /切换深色主题/ })).toBeTruthy();
  expect(within(dialog).queryByRole("option", { name: /设备设置/ })).toBeNull();

  fireEvent.change(input, { target: { value: "zzzz-no-match" } });
  expect(within(dialog).getByText(/未找到匹配/)).toBeTruthy();

  // Escape closes palette
  fireEvent.keyDown(input, { key: "Escape" });
  expect(onOpenChange).toHaveBeenLastCalledWith(false);
});

it("keeps ActivityGroup collapsed by default and preserves explicit user toggle across streamed deltas", () => {
  const initial: ThreadEvent[] = [
    makeEvent(1, "turn-1", "user_message", "Fix the bug"),
    makeEvent(2, "turn-1", "thought_delta", { text: "Reading " }),
    makeEvent(3, "turn-1", "tool_call", { tool_name: "read_file", path: "src/app.ts" }),
    makeEvent(4, "turn-1", "tool_result", { output: "ok", file_path: "src/app.ts" }),
  ];

  const { rerender } = render(<Timeline busy={false} events={initial} onRollback={vi.fn()} />);

  const details = screen.getByText(/Reading/).closest("details")!;
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")!.textContent).toContain("正在思考并执行");

  // User explicitly expands the activity group
  fireEvent.click(details.querySelector("summary")!);
  expect(details.open).toBe(true);

  // New incremental events arrive in the same turn & group -> expand state MUST stay true!
  const updated: ThreadEvent[] = [
    ...initial,
    makeEvent(5, "turn-1", "tool_call", { tool_name: "edit_file", path: "src/utils.ts" }),
    makeEvent(6, "turn-1", "assistant_delta", { text: "Fixed both files." }),
    makeEvent(7, "turn-1", "turn_completed", {}),
  ];
  rerender(<Timeline busy={false} events={updated} onRollback={vi.fn()} />);

  const detailsAfter = screen.getByText(/Reading/).closest("details")!;
  expect(detailsAfter.open).toBe(true);
  expect(detailsAfter.querySelector("summary")!.textContent).toContain("已思考并执行 3 项操作");
  expect(screen.getByText("Fixed both files.")).toBeTruthy();
});

it("extracts edited/touched files and wires Edited Files capsule click to onOpenDiff", () => {
  const onOpenDiff = vi.fn();
  const events: ThreadEvent[] = [
    makeEvent(1, "turn-1", "user_message", "Update styles"),
    makeEvent(2, "turn-1", "tool_call", { tool_name: "edit", arguments: { file_path: "packages/ui-core/src/styles.css" } }),
    makeEvent(3, "turn-1", "tool_result", { touched_files: ["packages/ui-core/src/styles.css", "packages/ui-core/src/icons.tsx"] }),
    makeEvent(4, "turn-1", "assistant_delta", { text: "Updated." }),
    makeEvent(5, "turn-1", "turn_completed", {}),
  ];

  expect(extractTouchedFiles(events)).toEqual([
    "packages/ui-core/src/styles.css",
    "packages/ui-core/src/icons.tsx",
  ]);

  render(<Timeline busy={false} events={events} onRollback={vi.fn()} onOpenDiff={onOpenDiff} />);
  fireEvent.click(screen.getByRole("button", { name: "packages/ui-core/src/icons.tsx" }));
  expect(onOpenDiff).toHaveBeenCalledWith("packages/ui-core/src/icons.tsx");
});

it("renders Conversation Outline Rail only for >= 2 turns with hover preview and smooth scroll", () => {
  const singleTurn = [
    makeEvent(1, "turn-1", "user_message", "First question"),
    makeEvent(2, "turn-1", "assistant_delta", { text: "First answer" }),
    makeEvent(3, "turn-1", "turn_completed", {}),
  ];
  const { rerender } = render(<Timeline busy={false} events={singleTurn} onRollback={vi.fn()} />);
  expect(screen.queryByRole("navigation", { name: "对话大纲" })).toBeNull();

  const twoTurns = [
    ...singleTurn,
    makeEvent(4, "turn-2", "user_message", "Second question"),
    makeEvent(5, "turn-2", "assistant_delta", { text: "Second answer" }),
    makeEvent(6, "turn-2", "turn_completed", {}),
  ];
  rerender(<Timeline busy={false} events={twoTurns} onRollback={vi.fn()} />);

  const rail = screen.getByRole("navigation", { name: "对话大纲" });
  const ticks = within(rail).getAllByRole("button");
  expect(ticks).toHaveLength(2);

  // Hovering tick 1 reveals the prompt preview tooltip
  fireEvent.mouseEnter(ticks[0]!.parentElement!);
  expect(within(rail).getByRole("tooltip").textContent).toContain("First question");

  // Clicking tick 1 marks it active and scrolls the turn into view
  const scrollIntoView = vi.fn();
  const firstArticle = document.querySelector('article[data-turn-id="turn-1"]') as HTMLElement;
  firstArticle.scrollIntoView = scrollIntoView;
  fireEvent.click(ticks[0]!);
  expect(ticks[0]!.getAttribute("aria-current")).toBe("true");
  expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
});

it("groups sidebar threads by local time buckets and filters in real time", () => {
  const now = new Date(2026, 11, 25, 15, 0, 0).getTime();
  const today = new Date(2026, 11, 25, 10, 0, 0).getTime();
  const yesterday = new Date(2026, 11, 24, 18, 0, 0).getTime();
  const threeDaysAgo = new Date(2026, 11, 22, 9, 0, 0).getTime();
  const twentyDaysAgo = new Date(2026, 11, 5, 9, 0, 0).getTime();

  const threads = [
    makeThread("t-today", today),
    makeThread("t-yesterday", yesterday),
    makeThread("t-week", threeDaysAgo),
    makeThread("t-older", twentyDaysAgo),
  ];

  const grouped = groupThreadsByTime(threads, now);
  expect(grouped.map(g => [g.label, g.items.map(i => i.thread_id)])).toEqual([
    ["今天", ["t-today"]],
    ["昨天", ["t-yesterday"]],
    ["近 7 天", ["t-week"]],
    ["更早", ["t-older"]],
  ]);

  const onSelect = vi.fn();
  render(
    <SidebarThreadList
      nowMs={now}
      selectedId="t-today"
      busy={false}
      onSelect={onSelect}
      items={[
        { thread: threads[0]!, title: "Fix ConPTY race", status: "running" },
        { thread: threads[1]!, title: "Audit diff view", status: "awaiting_permission" },
        { thread: threads[2]!, title: "Refactor sidebar", status: "idle" },
        { thread: threads[3]!, title: "Initial setup", status: "idle" },
      ]}
    />,
  );

  expect(screen.getByRole("region", { name: "今天" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "昨天" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "近 7 天" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "更早" })).toBeTruthy();

  // Live filter narrows visible threads
  fireEvent.change(screen.getByLabelText("筛选对话"), { target: { value: "ConPTY" } });
  expect(screen.getByRole("button", { name: "Fix ConPTY race" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Audit diff view" })).toBeNull();

  // Clear filter restores all groups
  fireEvent.click(screen.getByLabelText("清空筛选"));
  expect(screen.getByRole("button", { name: "Audit diff view" })).toBeTruthy();
});

it("restores persisted Workbench sidebar width and supports collapse + WelcomeEmptyState actions", () => {
  const storage = new Map<string, string>([[SIDEBAR_WIDTH_KEY, "312"]]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
  });
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));

  const onAction = vi.fn();
  render(
    <Workbench
      rail={<div>rail</div>}
      sidebar={<div>sidebar-body</div>}
      topbar={<div>topbar</div>}
      inspector={<div>inspector</div>}
      inspectorOpen={false}
      onInspectorChange={vi.fn()}
    >
      <WelcomeEmptyState
        deviceName="Local-Dev"
        actions={[
          { id: "chat", title: "发起编码对话", description: "开始新任务", icon: "chat", onClick: onAction },
        ]}
      />
    </Workbench>,
  );

  const separator = screen.getByRole("separator", { name: "调整侧栏宽度" });
  expect(separator.getAttribute("aria-valuenow")).toBe("312");
  expect(screen.getByText("sidebar-body")).toBeTruthy();

  // Collapse sidebar via topbar toggle
  fireEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
  expect(screen.queryByText("sidebar-body")).toBeNull();

  // WelcomeEmptyState action fires callback
  fireEvent.click(screen.getByRole("button", { name: /发起编码对话/ }));
  expect(onAction).toHaveBeenCalledTimes(1);
});
