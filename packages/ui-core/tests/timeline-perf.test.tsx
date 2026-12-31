import { cleanup, render, screen } from "@testing-library/react";
import type { ThreadEvent } from "@hitch/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { Timeline } from "../src";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function ev(
  seq: number,
  turn_id: string,
  event_kind: ThreadEvent["event_kind"],
  payload: ThreadEvent["payload"],
  thread_id = "th-perf",
): ThreadEvent {
  return {
    thread_id,
    turn_id,
    item_id: null,
    seq,
    event_kind,
    payload,
    created_at_ms: 1_700_000_000_000 + seq * 10,
  };
}

it("Wave1A-4: keeps IntersectionObserver alive incrementally across active-turn streaming deltas without disconnecting", () => {
  let constructCount = 0;
  let disconnectCount = 0;
  const observed = new Set<Element>();
  const observeCalls: string[] = [];
  const unobserveCalls: string[] = [];

  class SpyIntersectionObserver implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin = "";
    readonly thresholds = [0.15, 0.5];
    constructor(_cb: IntersectionObserverCallback) {
      constructCount += 1;
    }
    observe(target: Element) {
      observed.add(target);
      observeCalls.push(target.getAttribute("data-turn-id") ?? "unknown");
    }
    unobserve(target: Element) {
      observed.delete(target);
      unobserveCalls.push(target.getAttribute("data-turn-id") ?? "unknown");
    }
    disconnect() {
      disconnectCount += 1;
      observed.clear();
    }
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }

  vi.stubGlobal("IntersectionObserver", SpyIntersectionObserver);

  const baseEvents: ThreadEvent[] = [
    ev(1, "turn-1", "user_message", { text: "First prompt" }),
    ev(2, "turn-1", "turn_completed", { final_text: "First answer" }),
    ev(3, "turn-2", "user_message", { text: "Second prompt" }),
    ev(4, "turn-2", "assistant_delta", { text: "Hel" }),
  ];

  const { rerender } = render(
    <Timeline events={baseEvents} busy onRollback={vi.fn()} />,
  );

  expect(constructCount).toBe(1);
  expect(disconnectCount).toBe(0);
  expect(observeCalls).toEqual(["turn-1", "turn-2"]);

  // Stream 5 sequential deltas into active turn-2 -> MUST NOT reconstruct or disconnect observer
  let current = baseEvents;
  for (let i = 0; i < 5; i += 1) {
    current = [
      ...current,
      ev(5 + i, "turn-2", "assistant_delta", { text: `-${i}` }),
    ];
    rerender(<Timeline events={current} busy onRollback={vi.fn()} />);
  }

  expect(constructCount).toBe(1);
  expect(disconnectCount).toBe(0);
  expect(observeCalls).toEqual(["turn-1", "turn-2"]);
  expect(unobserveCalls).toEqual([]);
  expect(screen.getByText("Hel-0-1-2-3-4")).toBeTruthy();

  // Adding a 3rd turn incrementally observes ONLY turn-3 without disconnecting
  const withTurn3: ThreadEvent[] = [
    ...current,
    ev(10, "turn-2", "turn_completed", {}),
    ev(11, "turn-3", "user_message", { text: "Third prompt" }),
  ];
  rerender(<Timeline events={withTurn3} busy onRollback={vi.fn()} />);
  expect(constructCount).toBe(1);
  expect(disconnectCount).toBe(0);
  expect(observeCalls).toEqual(["turn-1", "turn-2", "turn-3"]);

  // Rolling back turn-3 unobserves ONLY turn-3 without disconnecting the observer
  const rolledBack: ThreadEvent[] = [
    ...withTurn3,
    ev(12, "marker", "rolled_back", {
      kind: "rolled_back",
      rolled_back_to_turn_id: "turn-3",
      seq_before_turn: 10,
    }),
  ];
  rerender(<Timeline events={rolledBack} busy={false} onRollback={vi.fn()} />);
  expect(constructCount).toBe(1);
  expect(disconnectCount).toBe(0);
  expect(unobserveCalls).toEqual(["turn-3"]);
  expect(screen.queryByText("Third prompt")).toBeNull();
});

it("Wave1A-4: caches closed history turns by reference during sequential streaming and falls back on rollback, out-of-order, or thread switch", async () => {
  const mod = await import("../src/Timeline") as Record<string, unknown>;
  expect(typeof mod.projectTimelineIncremental).toBe("function");

  const projectTimelineIncremental = mod.projectTimelineIncremental as (
    prev: unknown,
    events: readonly ThreadEvent[],
  ) => {
    turns: Array<{ id: string; blocks: unknown[]; touchedFiles: string[]; live: boolean }>;
    visible: ThreadEvent[];
  };

  const initial: ThreadEvent[] = [
    ev(1, "turn-1", "user_message", { text: "Closed Q1" }),
    ev(2, "turn-1", "tool_call", { path: "src/a.ts" }),
    ev(3, "turn-1", "turn_completed", { final_text: "Closed A1" }),
    ev(4, "turn-2", "user_message", { text: "Live Q2" }),
    ev(5, "turn-2", "assistant_delta", { text: "chunk-0" }),
  ];

  const state1 = projectTimelineIncremental(null, initial);
  expect(state1.turns).toHaveLength(2);
  const closedTurnRef = state1.turns[0]!;
  const closedBlocksRef = closedTurnRef.blocks;
  const closedFilesRef = closedTurnRef.touchedFiles;

  // Sequential append to active turn-2 reuses closed turn-1 by exact object identity
  const nextEvents = [...initial, ev(6, "turn-2", "assistant_delta", { text: "+chunk-1" })];
  const state2 = projectTimelineIncremental(state1, nextEvents);
  expect(state2.turns).toHaveLength(2);
  expect(state2.turns[0]).toBe(closedTurnRef);
  expect(state2.turns[0]!.blocks).toBe(closedBlocksRef);
  expect(state2.turns[0]!.touchedFiles).toBe(closedFilesRef);
  expect(state2.turns[1]).not.toBe(state1.turns[1]);

  // Out-of-order insertion falls back to full re-projection and keeps sequence order accurate
  const outOfOrder = [...nextEvents, ev(2, "turn-1", "assistant_delta", { text: "late-reorder" })];
  const state3 = projectTimelineIncremental(state2, outOfOrder);
  expect(state3.turns[0]).not.toBe(closedTurnRef);

  // Rollback falls back to full re-projection
  const withRollback = [
    ...nextEvents,
    ev(7, "marker", "rolled_back", { kind: "rolled_back", seq_before_turn: 3 }),
  ];
  const state4 = projectTimelineIncremental(state2, withRollback);
  expect(state4.turns.map(t => t.id)).toEqual(["turn-1"]);

  // Thread switch falls back to full re-projection
  const otherThread = [
    ev(1, "turn-other", "user_message", { text: "Other thread" }, "th-other"),
  ];
  const state5 = projectTimelineIncremental(state2, otherThread);
  expect(state5.turns.map(t => t.id)).toEqual(["turn-other"]);
});

it("Wave1A-4: memoizes closed history turns in Timeline so streaming deltas into the last turn do not re-render closed turns", () => {
  const onTurnRender = vi.fn();
  const baseEvents: ThreadEvent[] = [
    ev(1, "turn-1", "user_message", { text: "History 1" }),
    ev(2, "turn-1", "turn_completed", { final_text: "Done 1" }),
    ev(3, "turn-2", "user_message", { text: "Active 2" }),
    ev(4, "turn-2", "assistant_delta", { text: "A" }),
  ];

  // Pass fresh inline callbacks on every render (just like App.tsx does!)
  const { rerender } = render(
    <Timeline
      events={baseEvents}
      busy
      onRollback={() => {}}
      onOpenDiff={() => {}}
      onHandoff={() => {}}
      {...({ __onTurnRenderForTest: onTurnRender } as Record<string, unknown>)}
    />,
  );

  expect(onTurnRender).toHaveBeenCalledWith("turn-1");
  expect(onTurnRender).toHaveBeenCalledWith("turn-2");
  onTurnRender.mockClear();

  rerender(
    <Timeline
      events={[...baseEvents, ev(5, "turn-2", "assistant_delta", { text: "B" })]}
      busy
      onRollback={() => {}}
      onOpenDiff={() => {}}
      onHandoff={() => {}}
      {...({ __onTurnRenderForTest: onTurnRender } as Record<string, unknown>)}
    />,
  );

  expect(screen.getByText("AB")).toBeTruthy();
  expect(onTurnRender).toHaveBeenCalledWith("turn-2");
  expect(onTurnRender).not.toHaveBeenCalledWith("turn-1");
});

it("Wave1A-1: Timeline renders optimistic user bubbles immediately without fake rollback buttons", () => {
  const baseEvents: ThreadEvent[] = [
    ev(1, "turn-1", "turn_started", { has_checkpoint: true }),
    ev(2, "turn-1", "user_message", { text: "Saved prompt" }),
    ev(3, "turn-1", "turn_completed", { final_text: "Saved answer" }),
  ];

  render(
    <Timeline
      events={baseEvents}
      busy
      onRollback={vi.fn()}
      {...({
        optimisticMessages: [
          { id: "opt-1", text: "Optimistic prompt", createdAtMs: 1_700_000_005_000 },
        ],
      } as Record<string, unknown>)}
    />,
  );

  expect(screen.getByText("Optimistic prompt")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: /回滚到此轮前/ })).toHaveLength(1);
});

it("keeps one collapsible user bubble across optimistic, inline and acknowledged states", () => {
  const text = "prompt".repeat(101);
  const optimisticMessages = [{ id: "opt", text, createdAtMs: 1000, turnId: "turn-1" }];
  const props = { busy: true, onRollback: vi.fn(), optimisticMessages };
  const { container, rerender } = render(<Timeline events={[]} {...props} />);
  expect(container.querySelector("[data-optimistic-id=opt] .is-collapsible > p.message.user")?.textContent).toBe(text);
  expect(container.querySelector(".turn-meta")).toBeNull();
  const started = ev(1, "turn-1", "turn_started", {});
  rerender(<Timeline events={[started]} {...props} />);
  expect(container.querySelectorAll(".timeline-stream p.message.user")).toHaveLength(1);
  expect(container.querySelector(".turn .is-collapsible > p.message.user")?.textContent).toBe(text);
  rerender(<Timeline events={[started, ev(2, "turn-1", "user_message", { text })]} {...props} />);
  expect(container.querySelectorAll(".timeline-stream p.message.user")).toHaveLength(1);
  expect(container.querySelector(".timeline-stream [data-optimistic-id]")).toBeNull();
  expect(container.querySelector("p.message.user")?.className).toBe("message user");
  expect(screen.getByRole("button", { name: "展开全部" })).toBeTruthy();
});

it("Fix-8 [P1]: out-of-order input watermark uses sorted max seq so subsequent appends never misorder text or resurrect rolled-back content", async () => {
  const mod = await import("../src/Timeline") as Record<string, unknown>;
  const projectTimelineIncremental = mod.projectTimelineIncremental as (
    prev: unknown,
    events: readonly ThreadEvent[],
  ) => {
    turns: Array<{ id: string; markdown: string }>;
    visible: ThreadEvent[];
  };

  // Case A: Out-of-order [1, 5, 2] then append 3 -> must produce "1235" (matching full baseline), never "1253"
  const oooInitial: ThreadEvent[] = [
    ev(1, "turn-1", "assistant_delta", { text: "1" }),
    ev(5, "turn-1", "assistant_delta", { text: "5" }),
    ev(2, "turn-1", "assistant_delta", { text: "2" }),
  ];
  const oooNext: ThreadEvent[] = [
    ...oooInitial,
    ev(3, "turn-1", "assistant_delta", { text: "3" }),
  ];

  const baselineA = projectTimelineIncremental(null, oooNext);
  const incA1 = projectTimelineIncremental(null, oooInitial);
  const incA2 = projectTimelineIncremental(incA1, oooNext);

  expect(baselineA.turns[0]?.markdown).toBe("1235");
  expect(incA2.turns[0]?.markdown).toBe("1235");

  // Also verify DOM rendering via Timeline rerender
  const { rerender, unmount } = render(
    <Timeline events={oooInitial} busy={false} onRollback={vi.fn()} />,
  );
  rerender(<Timeline events={oooNext} busy={false} onRollback={vi.fn()} />);
  expect(screen.getByText("1235")).toBeTruthy();
  unmount();

  // Case B: Out-of-order [1, rollback(seq=5, before=1), 2] then append 3 -> must produce "1", never resurrect "13"
  const rbInitial: ThreadEvent[] = [
    ev(1, "turn-1", "assistant_delta", { text: "1" }),
    ev(5, "marker", "rolled_back", { kind: "rolled_back", seq_before_turn: 1 }),
    ev(2, "turn-1", "assistant_delta", { text: "2" }),
  ];
  const rbNext: ThreadEvent[] = [
    ...rbInitial,
    ev(3, "turn-1", "assistant_delta", { text: "3" }),
  ];

  const baselineB = projectTimelineIncremental(null, rbNext);
  const incB1 = projectTimelineIncremental(null, rbInitial);
  const incB2 = projectTimelineIncremental(incB1, rbNext);

  expect(baselineB.turns[0]?.markdown).toBe("1");
  expect(incB2.turns[0]?.markdown).toBe("1");

  const r2 = render(<Timeline events={rbInitial} busy={false} onRollback={vi.fn()} />);
  r2.rerender(<Timeline events={rbNext} busy={false} onRollback={vi.fn()} />);
  expect(screen.getByText("1")).toBeTruthy();
  expect(screen.queryByText("13")).toBeNull();
});
