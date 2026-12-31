import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PermissionRequest, ThreadEvent } from "@hitch/protocol";
import {
  extractLatestTokenCount,
  formatApproxTokens,
  formatSilentDuration,
  ThreadApprovalBar,
  Timeline,
} from "../src";

const EMOJI_OR_SYMBOL_ICON_RE =
  /[\u{2300}-\u{23FF}\u{25A0}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeEvent(
  seq: number,
  event_kind: ThreadEvent["event_kind"],
  payload: ThreadEvent["payload"],
  overrides: Partial<ThreadEvent> = {},
): ThreadEvent {
  return {
    thread_id: "th-alma",
    turn_id: "turn-1",
    item_id: null,
    seq,
    event_kind,
    payload,
    created_at_ms: 1_700_000_000_000 + seq * 100,
    ...overrides,
  };
}

function makePermission(overrides: Partial<PermissionRequest> & { request_id: string }): PermissionRequest {
  return {
    node_id: "local",
    thread_id: "th-alma",
    turn_id: "turn-1",
    tool_name: "bash.exec",
    summary: "pnpm test --filter @hitch/web",
    options: ["allow_once", "allow_always", "reject_once"],
    created_at_ms: 1_700_000_000_000,
    ...overrides,
  };
}

function assertCleanSvgAndNoEmoji(root: HTMLElement) {
  expect(EMOJI_OR_SYMBOL_ICON_RE.test(root.textContent ?? "")).toBe(false);
  const svgs = Array.from(root.querySelectorAll("svg"));
  for (const svg of svgs) {
    if (svg.classList.contains("hitch-logo")) continue;
    expect(svg.classList.contains("hitch-icon")).toBe(true);
    expect(svg.getAttribute("stroke-width")).toBe("1.5");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
  }
}

it("PM-512: stays quiet under 10s, reveals tabular-nums stopwatch and token estimate past 10s, and disappears on first token", () => {
  vi.useFakeTimers();
  const t0 = 1_700_000_100_000;
  vi.setSystemTime(t0);

  const priorEvents: ThreadEvent[] = [
    makeEvent(1, "user_message", { text: "Audit the scheduler" }, { turn_id: "turn-0", created_at_ms: t0 - 5000 }),
    makeEvent(
      2,
      "turn_completed",
      { final_text: "Audit done", usage: { input_tokens: 18_300, output_tokens: 3_500 } },
      { turn_id: "turn-0", created_at_ms: t0 - 2000 },
    ),
    makeEvent(3, "user_message", { text: "Now refactor gracefully" }, { turn_id: "turn-1", created_at_ms: t0 }),
  ];

  const { rerender, container } = render(
    <Timeline events={priorEvents} turnStartedAtMs={t0} busy onRollback={vi.fn()} />,
  );

  // 0s..9s: quiet "思考中…" with NO seconds shown
  const status = screen.getByRole("status");
  expect(status.textContent?.trim()).toBe("思考中…");
  expect(status.textContent).not.toMatch(/\d+s/);
  assertCleanSvgAndNoEmoji(container);

  act(() => {
    vi.advanceTimersByTime(9_000);
  });
  expect(screen.getByRole("status").textContent?.trim()).toBe("思考中…");
  expect(screen.getByRole("status").textContent).not.toMatch(/\d+s/);

  // Past 10s (14s): tabular-nums stopwatch + approximate tokens from recent usage
  act(() => {
    vi.advanceTimersByTime(5_000);
  });
  const after14s = screen.getByRole("status");
  expect(after14s.textContent).toContain("思考中…");
  expect(after14s.textContent).toContain("14s");
  expect(after14s.textContent).toContain("~21.8K tokens");
  const metrics = after14s.querySelector(".silent-thinking-metrics");
  expect(metrics).toBeTruthy();
  expect(metrics!.classList.contains("tabular")).toBe(true);
  assertCleanSvgAndNoEmoji(container);

  // First streaming assistant delta arrives -> silent stopwatch immediately disappears
  rerender(
    <Timeline
      events={[
        ...priorEvents,
        makeEvent(4, "assistant_delta", { text: "Starting refactor..." }, { turn_id: "turn-1", created_at_ms: t0 + 14_200 }),
      ]}
      turnStartedAtMs={t0}
      busy
      onRollback={vi.fn()}
    />,
  );
  expect(screen.queryByText(/思考中…/)).toBeNull();
  expect(screen.getByText("Starting refactor...")).toBeTruthy();
});

it("PM-512: hides silent stopwatch on first thought_delta and formats duration & token helpers cleanly", () => {
  vi.useFakeTimers();
  const t0 = 1_700_000_200_000;
  vi.setSystemTime(t0 + 12_000);

  const userOnly = [makeEvent(1, "user_message", { text: "Deep reasoning" }, { created_at_ms: t0 })];
  const { rerender } = render(
    <Timeline events={userOnly} turnStartedAtMs={t0} estimatedContextTokens={64_200} busy onRollback={vi.fn()} />,
  );

  expect(screen.getByRole("status").textContent).toContain("12s");
  expect(screen.getByRole("status").textContent).toContain("~64.2K tokens");

  // First thought_delta arrives -> transitions smoothly to normal activity stream
  rerender(
    <Timeline
      events={[
        ...userOnly,
        makeEvent(2, "thought_delta", { text: "Checking invariants" }, { created_at_ms: t0 + 12_100 }),
      ]}
      turnStartedAtMs={t0}
      estimatedContextTokens={64_200}
      busy
      onRollback={vi.fn()}
    />,
  );
  expect(screen.queryByText(/12s/)).toBeNull();
  expect(screen.getByText("正在思考…")).toBeTruthy();

  expect(formatSilentDuration(14)).toBe("14s");
  expect(formatSilentDuration(65)).toBe("1m 05s");
  expect(formatApproxTokens(850)).toBe("~850 tokens");
  expect(formatApproxTokens(21_800)).toBe("~21.8K tokens");
  expect(formatApproxTokens(1_450_000)).toBe("~1.5M tokens");
  expect(extractLatestTokenCount(userOnly, null)).toBeNull();
});

it("PM-540: ThreadApprovalBar renders pending tool/ACP/script approvals, multi-item count, allow_once/allow_always/reject_once and zero Emoji", () => {
  const onDraft = vi.fn();
  const onResolve = vi.fn();
  const req1 = makePermission({
    request_id: "perm-1",
    tool_name: "acp.shell_exec",
    summary: "git status --short && pnpm --filter @hitch/web test",
    options: ["allow_once", "allow_always", "reject_once"],
  });
  const req2 = makePermission({
    request_id: "perm-2",
    tool_name: "script.deploy",
    summary: "./scripts/release-check.sh --dry-run",
    options: ["allow_once", "reject_once"],
  });

  const { rerender, container } = render(
    <ThreadApprovalBar
      requests={[req1, req2]}
      drafts={{ "perm-1": "Need narrower scope" }}
      onDraft={onDraft}
      onResolve={onResolve}
      busy={false}
    />,
  );

  const region = screen.getByRole("region", { name: "当前会话待审批" });
  expect(within(region).getByText("acp.shell_exec")).toBeTruthy();
  expect(within(region).getByText("git status --short && pnpm --filter @hitch/web test")).toBeTruthy();
  const countBadge = within(region).getByText("1 / 2 待审批");
  expect(countBadge.classList.contains("tabular")).toBe(true);
  expect(region.querySelector(".status-dot, .badge-warn")).toBeNull();
  assertCleanSvgAndNoEmoji(container);

  // Allow once
  fireEvent.click(within(region).getByRole("button", { name: "允许一次" }));
  expect(onResolve).toHaveBeenLastCalledWith({
    target_node_id: "local",
    request_id: "perm-1",
    decision: "allow_once",
  });

  // Allow always
  fireEvent.click(within(region).getByRole("button", { name: "始终允许" }));
  expect(onResolve).toHaveBeenLastCalledWith({
    target_node_id: "local",
    request_id: "perm-1",
    decision: "allow_always",
  });

  // Reject sends reject_once (Redline #6: never cancelled) with trimmed draft reason
  fireEvent.click(within(region).getByRole("button", { name: "拒绝" }));
  expect(onResolve).toHaveBeenLastCalledWith({
    target_node_id: "local",
    request_id: "perm-1",
    decision: "reject_once",
    reason: "Need narrower scope",
  });

  // Navigate to second item and verify allow_always disabled when unsupported by options
  fireEvent.click(within(region).getByRole("button", { name: "下一条待审批" }));
  expect(within(region).getByText("2 / 2 待审批")).toBeTruthy();
  expect(within(region).getByText("script.deploy")).toBeTruthy();
  expect((within(region).getByRole("button", { name: "始终允许" }) as HTMLButtonElement).disabled).toBe(true);

  // Edit rejection reason invokes onDraft keyed by request_id
  const reason = within(region).getByLabelText("审批拒绝理由 perm-2");
  expect(reason.matches("input.approval-reason-input")).toBe(true);
  reason.focus();
  fireEvent.change(reason, { target: { value: "Wait for review" } });
  expect(onDraft).toHaveBeenCalledWith("perm-2", "Wait for review");

  // Once req1 is resolved, rerendering with only req2 updates count to "1 项待审批"
  rerender(
    <ThreadApprovalBar
      requests={[req2]}
      drafts={{ "perm-2": "Wait for review" }}
      onDraft={onDraft}
      onResolve={onResolve}
      busy={false}
    />,
  );
  expect(within(region).getByText("1 项待审批")).toBeTruthy();
  expect(document.activeElement).toBe(reason);
  assertCleanSvgAndNoEmoji(container);

  // Empty requests renders nothing
  rerender(
    <ThreadApprovalBar requests={[]} drafts={{}} onDraft={onDraft} onResolve={onResolve} busy={false} />,
  );
  expect(screen.queryByRole("region", { name: "当前会话待审批" })).toBeNull();
});

it("closes raw details on paging and never substitutes persistent rejection for reject_once", () => {
  const summary = JSON.stringify({ command: "git status", path: "src", description: "检查状态" });
  const requests = [
    makePermission({ request_id: "first", summary }),
    makePermission({ request_id: "next", summary, options: ["allow_once", "reject_always"] }),
  ];
  const onResolve = vi.fn();
  render(<ThreadApprovalBar requests={requests} drafts={{}} onDraft={vi.fn()} onResolve={onResolve} />);
  const bar = screen.getByRole("region", { name: "当前会话待审批" });
  const details = () => within(bar).getByText("查看原始参数").closest("details")!;
  expect(details().open).toBe(false);
  fireEvent.click(within(bar).getByText("查看原始参数"));
  expect(details().open).toBe(true);
  fireEvent.click(within(bar).getByRole("button", { name: "下一条待审批" }));
  expect(bar.dataset.requestId).toBe("next");
  expect(details().open).toBe(false);
  const reject = within(bar).getByRole("button", { name: "拒绝" });
  expect(reject.matches(":disabled")).toBe(true);
  fireEvent.click(reject);
  expect(onResolve).not.toHaveBeenCalled();
});

it("protects new ThreadApprovalBar CSS button selectors against .btn cascade", async () => {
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

  expect(stylesCss).toMatch(/\.btn\.approval-bar-nav\s*\{/);
  expect(stylesCss).toMatch(/\.btn\.approval-action-btn\s*\{/);
  expect(stylesCss).toMatch(/\.silent-thinking-metrics[\s\S]*?font-variant-numeric:\s*tabular-nums/);
});

it("P0-1: ThreadApprovalBar unmounts previous button DOM on card switch and blocks double-click/pointer-across-card misfire onto next request", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_500_000);
  const onResolve = vi.fn();
  const r1 = makePermission({
    request_id: "r1",
    tool_name: "bash.exec",
    summary: "echo safe",
    options: ["allow_once", "allow_always", "reject_once"],
  });
  const r2 = makePermission({
    request_id: "r2",
    tool_name: "bash.exec",
    summary: "rm -rf /dangerous",
    options: ["allow_once", "allow_always", "reject_once"],
  });

  const { rerender } = render(
    <ThreadApprovalBar requests={[r1, r2]} drafts={{}} onDraft={vi.fn()} onResolve={onResolve} busy={false} />,
  );

  const region = screen.getByRole("region", { name: "当前会话待审批" });
  const r1AllowBtn = within(region).getByRole("button", { name: "允许一次" });

  // Pointer presses down on r1, then r1 resolves/disappears and auto-switches to r2 before click lands
  fireEvent.pointerDown(r1AllowBtn);
  rerender(
    <ThreadApprovalBar requests={[r2]} drafts={{}} onDraft={vi.fn()} onResolve={onResolve} busy={false} />,
  );

  // Old button DOM node MUST be unmounted (keyed by request_id)
  expect(r1AllowBtn.isConnected).toBe(false);
  const r2AllowBtn = within(region).getByRole("button", { name: "允许一次" });
  expect(r2AllowBtn).not.toBe(r1AllowBtn);

  // Stale click on detached r1 button MUST NOT resolve r2
  fireEvent.click(r1AllowBtn);
  // Rapid second click / immediate click on newly revealed r2 button MUST be blocked by switch guard
  fireEvent.click(r2AllowBtn);
  expect(onResolve).not.toHaveBeenCalled();

  // After switch guard window passes, a fresh intentional click on r2 succeeds
  act(() => {
    vi.advanceTimersByTime(450);
  });
  fireEvent.pointerDown(r2AllowBtn);
  fireEvent.click(r2AllowBtn);
  expect(onResolve).toHaveBeenCalledTimes(1);
  expect(onResolve).toHaveBeenCalledWith({
    target_node_id: "local",
    request_id: "r2",
    decision: "allow_once",
  });
});

it("R2-P0-1 (unit): ThreadApprovalBar honors external switchGuard across unmount/remount gap and unlocks after window or reason input", () => {
  vi.useFakeTimers();
  const t0 = 1_700_000_550_000;
  vi.setSystemTime(t0);
  const onResolve = vi.fn();
  const onClearSwitchGuard = vi.fn();
  const r2 = makePermission({
    request_id: "r2",
    tool_name: "bash.exec",
    summary: "rm -rf /dangerous",
    options: ["allow_once", "reject_once"],
  });

  // Fresh mount with external switchGuard (simulating r1 -> [] unmount -> 50ms -> r2 remount)
  const { unmount } = render(
    <ThreadApprovalBar
      requests={[r2]}
      drafts={{}}
      onDraft={vi.fn()}
      onResolve={onResolve}
      busy={false}
      switchGuard={{ requestId: "r2", untilMs: t0 + 350 }}
      onClearSwitchGuard={onClearSwitchGuard}
    />,
  );

  const region = screen.getByRole("region", { name: "当前会话待审批" });
  const r2AllowBtn = within(region).getByRole("button", { name: "允许一次" }) as HTMLButtonElement;
  expect(r2AllowBtn.disabled).toBe(true);
  fireEvent.pointerDown(r2AllowBtn);
  fireEvent.click(r2AllowBtn);
  expect(onResolve).not.toHaveBeenCalled();

  // After remaining 350ms passes, button unlocks and deliberate click resolves r2
  act(() => {
    vi.advanceTimersByTime(360);
  });
  expect(r2AllowBtn.disabled).toBe(false);
  fireEvent.pointerDown(r2AllowBtn);
  fireEvent.click(r2AllowBtn);
  expect(onResolve).toHaveBeenCalledTimes(1);
  expect(onResolve).toHaveBeenCalledWith({
    target_node_id: "local",
    request_id: "r2",
    decision: "allow_once",
  });

  // Typing a rejection reason deliberately clears external guard immediately
  unmount();
  const onResolve2 = vi.fn();
  render(
    <ThreadApprovalBar
      requests={[r2]}
      drafts={{}}
      onDraft={vi.fn()}
      onResolve={onResolve2}
      busy={false}
      switchGuard={{ requestId: "r2", untilMs: Date.now() + 350 }}
      onClearSwitchGuard={onClearSwitchGuard}
    />,
  );
  const region2 = screen.getByRole("region", { name: "当前会话待审批" });
  fireEvent.change(within(region2).getByLabelText("审批拒绝理由 r2"), { target: { value: "Not safe" } });
  expect(onClearSwitchGuard).toHaveBeenCalledWith("r2");
  fireEvent.click(within(region2).getByRole("button", { name: "拒绝" }));
  expect(onResolve2).toHaveBeenCalledTimes(1);
});

it("P1-8: Timeline ignores stderr-only diagnostic tool_result and keeps silent stopwatch running until meaningful output", () => {
  vi.useFakeTimers();
  const t0 = 1_700_000_600_000;
  vi.setSystemTime(t0 + 12_000);

  const eventsWithStderr: ThreadEvent[] = [
    makeEvent(1, "turn_started", { started_at_ms: t0 }, { turn_id: "turn-1", created_at_ms: t0 }),
    makeEvent(2, "user_message", { text: "Check ACP startup" }, { turn_id: "turn-1", created_at_ms: t0 + 10 }),
    makeEvent(3, "tool_result", { stderr: "Starting MCP server..." }, { turn_id: "turn-1", created_at_ms: t0 + 1_000 }),
  ];

  const { rerender } = render(
    <Timeline events={eventsWithStderr} turnStartedAtMs={t0} busy onRollback={vi.fn()} />,
  );

  // Stderr-only diagnostic line MUST NOT dismiss silent stopwatch
  expect(screen.getByRole("status").textContent).toContain("思考中…");
  expect(screen.getByRole("status").textContent).toContain("12s");

  // Real tool_result (with call_id/output) DOES dismiss silent stopwatch
  rerender(
    <Timeline
      events={[
        ...eventsWithStderr,
        makeEvent(
          4,
          "tool_result",
          { call_id: "call-1", output: "ok", is_error: false },
          { turn_id: "turn-1", created_at_ms: t0 + 12_100 },
        ),
      ]}
      turnStartedAtMs={t0}
      busy
      onRollback={vi.fn()}
    />,
  );
  expect(screen.queryByText(/思考中…/)).toBeNull();
});

it("P1-9: Timeline keeps silent stopwatch visible despite server clock skew ahead of client by 60s", () => {
  vi.useFakeTimers();
  const clientNow = 1_700_000_700_000;
  vi.setSystemTime(clientNow);

  const skewedPriorEvents: ThreadEvent[] = [
    makeEvent(1, "user_message", { text: "Prior turn" }, { turn_id: "turn-0", created_at_ms: clientNow + 55_000 }),
    makeEvent(
      2,
      "turn_completed",
      { final_text: "Prior answer" },
      { turn_id: "turn-0", created_at_ms: clientNow + 60_000 },
    ),
  ];

  render(
    <Timeline
      events={skewedPriorEvents}
      turnStartedAtMs={clientNow}
      turnWaitState={{
        startedAtMs: clientNow,
        provisional: false,
        pendingLocal: true,
        turnSeqWatermark: 2,
      }}
      busy
      onRollback={vi.fn()}
    />,
  );

  expect(screen.getByRole("status").textContent?.trim()).toBe("思考中…");
  act(() => {
    vi.advanceTimersByTime(11_000);
  });
  expect(screen.getByRole("status").textContent).toContain("11s");
});
