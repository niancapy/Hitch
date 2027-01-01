import { describe, expect, it } from "vitest";
import type { ProjectMount, PtySessionSummary, ThreadSummary } from "@hitch/protocol";
import {
  ACTIVE_WORKSPACE_STORAGE_KEY,
  activateWorkspaceTab,
  closeOtherWorkspaceTabs,
  closeWorkspaceTab,
  formatWorkspaceShortPath,
  getWorkspaceDisplayName,
  getWorkspaceTabInstanceKey,
  getWorkspaceTabState,
  HOME_WORKSPACE_ID,
  openChatTab,
  openDraftChatTab,
  openTerminalTab,
  promoteDraftTabToThread,
  readActiveWorkspaceId,
  readWorkspaceTabsStore,
  reconcileWorkspaceTabsStore,
  removeSessionFromAllWorkspaces,
  renameWorkspaceTab,
  resolveWorkspaceForTerminal,
  resolveWorkspaceForThread,
  sanitizeWorkspaceTabsStore,
  WORKSPACE_TABS_STORAGE_KEY,
  writeWorkspaceTabsStore,
  type WorkspaceTabsStore,
} from "../src/workspaceTabs";

function makeMount(overrides: Partial<ProjectMount> = {}): ProjectMount {
  return {
    mount_id: "mnt-1",
    project_id: "proj-1",
    node_id: "node-local",
    role: "primary-dev",
    local_path: "/Users/dev/Code/Hitch",
    strategy_kind: "in_place_exclusive",
    worktree_include: [],
    setup_commands: [],
    verify_commands: [],
    last_hlc_key: "1",
    deleted: false,
    ...overrides,
  };
}

describe("workspaceTabs pure state", () => {
  it("isolates tabs per workspaceId without cross-contamination", () => {
    let store: WorkspaceTabsStore = {};
    store = openChatTab(store, "mnt-a", "thr-1", "修复登录");
    store = openTerminalTab(store, "mnt-a", "pty-1", "zsh");
    store = openChatTab(store, "mnt-b", "thr-2", "重构侧栏");

    const wsA = getWorkspaceTabState(store, "mnt-a");
    const wsB = getWorkspaceTabState(store, "mnt-b");

    expect(wsA.tabs.map(t => t.id)).toEqual(["thr-1", "pty/pty-1"]);
    expect(wsA.activeTabId).toBe("pty/pty-1");
    expect(wsB.tabs.map(t => t.id)).toEqual(["thr-2"]);
    expect(wsB.activeTabId).toBe("thr-2");
  });

  it("promotes draft chat tab in-place to real threadId without changing tab order", () => {
    let store: WorkspaceTabsStore = {};
    store = openChatTab(store, "mnt-a", "thr-old", "旧对话");
    store = openDraftChatTab(store, "mnt-a", "draft:1", { title: "新对话", preferredAdapter: "codex" });
    store = openTerminalTab(store, "mnt-a", "pty-1", "bash");
    store = activateWorkspaceTab(store, "mnt-a", "draft:1");

    store = promoteDraftTabToThread(store, "mnt-a", "draft:1", "thr-new", "首条消息");
    const wsA = getWorkspaceTabState(store, "mnt-a");

    expect(wsA.tabs.map(t => t.id)).toEqual(["thr-old", "thr-new", "pty/pty-1"]);
    expect(wsA.activeTabId).toBe("thr-new");
    expect(wsA.tabs[1]).toMatchObject({ kind: "chat", threadId: "thr-new", title: "首条消息" });
  });

  it("closes active tab and falls back to adjacent tab; supports closeOtherTabs and rename", () => {
    let store: WorkspaceTabsStore = {};
    store = openChatTab(store, "mnt-a", "thr-1");
    store = openChatTab(store, "mnt-a", "thr-2");
    store = openTerminalTab(store, "mnt-a", "pty-1");

    store = activateWorkspaceTab(store, "mnt-a", "thr-2");
    store = closeWorkspaceTab(store, "mnt-a", "thr-2");
    expect(getWorkspaceTabState(store, "mnt-a").tabs.map(t => t.id)).toEqual(["thr-1", "pty/pty-1"]);
    expect(getWorkspaceTabState(store, "mnt-a").activeTabId).toBe("pty/pty-1");

    store = renameWorkspaceTab(store, "mnt-a", "pty/pty-1", "构建日志");
    expect(getWorkspaceTabState(store, "mnt-a").tabs[1]?.title).toBe("构建日志");

    store = closeOtherWorkspaceTabs(store, "mnt-a", "thr-1");
    expect(getWorkspaceTabState(store, "mnt-a").tabs.map(t => t.id)).toEqual(["thr-1"]);
    expect(getWorkspaceTabState(store, "mnt-a").activeTabId).toBe("thr-1");
  });

  it("persists to storage, sanitizes prototype pollution, and prunes stale thread/pty/workspace IDs", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
    };

    let store: WorkspaceTabsStore = {};
    store = openChatTab(store, "mnt-1", "thr-live");
    store = openChatTab(store, "mnt-1", "thr-deleted");
    store = openDraftChatTab(store, "mnt-1", "draft:keep");
    store = openTerminalTab(store, "mnt-1", "pty-live");
    store = openTerminalTab(store, "mnt-1", "pty-dead");
    store = openChatTab(store, "mnt-removed", "thr-live");
    store = openChatTab(store, HOME_WORKSPACE_ID, "thr-home");

    writeWorkspaceTabsStore(store, storage);
    expect(map.has(WORKSPACE_TABS_STORAGE_KEY)).toBe(true);

    const restored = readWorkspaceTabsStore(storage);
    const reconciled = reconcileWorkspaceTabsStore(
      restored,
      new Set(["thr-live", "thr-home"]),
      new Set(["pty-live"]),
      new Set(["mnt-1"]),
    );

    expect(Object.keys(reconciled).sort()).toEqual([HOME_WORKSPACE_ID, "mnt-1"]);
    expect(getWorkspaceTabState(reconciled, "mnt-1").tabs.map(t => t.id)).toEqual([
      "thr-live",
      "draft:keep",
      "pty/pty-live",
    ]);
    expect(getWorkspaceTabState(reconciled, "mnt-1").activeTabId).toBe("pty/pty-live");

    const sanitized = sanitizeWorkspaceTabsStore(
      JSON.parse('{"__proto__":{"tabs":[]},"mnt-1":{"tabs":[{"id":"x","kind":"chat","threadId":null}],"activeTabId":"x"}}'),
    );
    expect(Object.prototype.hasOwnProperty.call(sanitized, "__proto__")).toBe(false);
    // Draft tab without draftKey is dropped
    expect(sanitized["mnt-1"]?.tabs).toEqual([]);
  });

  it("rejects cached tab IDs that would route menu actions to a different session", () => {
    const store = sanitizeWorkspaceTabsStore({ a: { activeTabId: "b", tabs: [
      { kind: "chat", id: "b", threadId: "a" },
      { kind: "terminal", id: "pty/b", ptyId: "a" },
      { kind: "chat", id: "draft:1", threadId: null, draftKey: "draft:1" },
    ] } });
    expect(store.a?.tabs.map(t => t.id)).toEqual(["draft:1"]);
    expect(store.a?.activeTabId).toBe("draft:1");
  });

  it("removes deleted threads across workspaces and keeps the next tab selected", () => {
    let store = openChatTab({}, "a", "gone", undefined, { nodeId: "local" });
    store = openChatTab(store, "b", "other");
    store = openChatTab(store, "b", "gone", undefined, { nodeId: "local" });
    expect(removeSessionFromAllWorkspaces(store, { thread_id: "gone", origin_node_id: "elsewhere" })).toBe(store);
    const next = removeSessionFromAllWorkspaces(store, { thread_id: "gone", origin_node_id: "local" });
    expect(next.a).toEqual({ activeTabId: null, tabs: [] });
    expect(next.b?.tabs.map(t => t.id)).toEqual(["other"]);
    expect(next.b?.activeTabId).toBe("other");
  });

  it("matches deleted handoff tabs by storage host across workspaces", () => {
    let store = openChatTab({}, "a", "gone", undefined, { nodeId: "peer" });
    store = openChatTab(store, "b", "keep");
    store = openChatTab(store, "b", "gone", undefined, { nodeId: "peer" });
    expect(removeSessionFromAllWorkspaces(store, { thread_id: "gone", origin_node_id: "peer" }, "host")).toBe(store);
    const next = removeSessionFromAllWorkspaces(store, { thread_id: "gone", origin_node_id: "host" }, "host");
    expect(next.a).toEqual({ activeTabId: null, tabs: [] });
    expect(next.b?.tabs.map(t => t.id)).toEqual(["keep"]);
    expect(next.b?.activeTabId).toBe("keep");
  });

  it.each([
    ["chat_host_peer_id", "host", "peer"],
    ["chat_~485F31_~e4b8ade69687_id", "H_1", "中文"],
    ["chat_other_peer_id", "host", "host"],
    ["chat_host_~f_id", "host", "host"],
    ["chat_host_~fg_id", "host", "host"],
    ["chat_host_~ff_id", "host", "host"],
    ["chat_host_peer_id", undefined, "executor"],
  ] as const)("uses mesh storage for %s with controller %s", (thread_id, local, owner) => {
    const store = openChatTab({}, "a", thread_id, undefined, { nodeId: "executor" });
    const event = { thread_id, origin_node_id: owner };
    expect(removeSessionFromAllWorkspaces(store, { ...event, origin_node_id: "other" }, local)).toBe(store);
    expect(removeSessionFromAllWorkspaces(store, event, local).a?.tabs).toEqual([]);
  });

  it("removes killed ptys across all workspaces", () => {
    let store: WorkspaceTabsStore = {};
    store = openTerminalTab(store, "mnt-1", "pty-1");
    store = openTerminalTab(store, "mnt-2", "pty-2");
    store = removeSessionFromAllWorkspaces(store, { origin_node_id: "local", pty_id: "pty-1" });
    expect(getWorkspaceTabState(store, "mnt-1").tabs).toEqual([]);
    expect(getWorkspaceTabState(store, "mnt-1").activeTabId).toBeNull();
    expect(getWorkspaceTabState(store, "mnt-2").tabs.map(t => t.id)).toEqual(["pty/pty-2"]);
  });

  it("resolves workspace ownership by mount_id first, then (node_id, longest matching path), else Home", () => {
    const mounts: ProjectMount[] = [
      makeMount({ mount_id: "mnt-root", node_id: "node-a", local_path: "D:\\Code" }),
      makeMount({ mount_id: "mnt-sub", node_id: "node-a", local_path: "D:\\Code\\Hitch", label: "Hitch 主仓库" }),
      makeMount({ mount_id: "mnt-mac", node_id: "node-mac", local_path: "/Users/dev/Code/Hitch" }),
      makeMount({ mount_id: "mnt-del", node_id: "node-a", local_path: "D:\\Code\\Old", deleted: true }),
    ];

    expect(getWorkspaceDisplayName(mounts[1]!)).toBe("Hitch 主仓库");
    expect(getWorkspaceDisplayName(mounts[2]!)).toBe("Hitch");
    expect(formatWorkspaceShortPath("/Users/dev/Code/Hitch")).toBe("Code/Hitch");
    expect(formatWorkspaceShortPath("D:\\WorkSpace\\orca\\Hitch")).toBe("orca/Hitch");

    const byMountId: Pick<ThreadSummary, "mount_id" | "origin_node_id" | "workspace_path" | "project_id"> = {
      mount_id: "mnt-mac",
      origin_node_id: "node-mac",
      workspace_path: "/Users/dev/Code/Hitch",
      project_id: "proj-1",
    };
    expect(resolveWorkspaceForThread(byMountId, mounts)).toBe("mnt-mac");

    const byLongestPath: Pick<ThreadSummary, "mount_id" | "origin_node_id" | "workspace_path" | "project_id"> = {
      origin_node_id: "node-a",
      workspace_path: "d:/code/hitch/packages/web",
      project_id: "proj-1",
    };
    expect(resolveWorkspaceForThread(byLongestPath, mounts)).toBe("mnt-sub");

    const unmatched: Pick<ThreadSummary, "mount_id" | "origin_node_id" | "workspace_path" | "project_id"> = {
      origin_node_id: "node-a",
      workspace_path: "E:\\Other",
      project_id: null,
    };
    expect(resolveWorkspaceForThread(unmatched, mounts)).toBe(HOME_WORKSPACE_ID);

    const ptyInSub: Pick<PtySessionSummary, "mount_id" | "origin_node_id" | "cwd" | "project_id"> = {
      mount_id: null,
      origin_node_id: "node-a",
      cwd: "D:\\Code\\Hitch",
      project_id: "proj-1",
    };
    expect(resolveWorkspaceForTerminal(ptyInSub, mounts)).toBe("mnt-sub");
  });

  it("P0-2: never persists chat tab titles to localStorage and strips legacy cached chat titles on load", () => {
    const bag = new Map<string, string>();
    const storage = {
      getItem: (k: string) => bag.get(k) ?? null,
      setItem: (k: string, v: string) => {
        bag.set(k, v);
      },
    };

    let store = openChatTab({}, "mnt-1", "thr-secret", "sk-secret-token-123");
    writeWorkspaceTabsStore(store, storage);
    expect(bag.get(WORKSPACE_TABS_STORAGE_KEY) ?? "").not.toContain("sk-secret-token-123");

    // Legacy localStorage containing an unsanitized chat title must be stripped and rewritten on read
    bag.set(
      WORKSPACE_TABS_STORAGE_KEY,
      JSON.stringify({
        "mnt-1": {
          tabs: [{ id: "thr-legacy", kind: "chat", threadId: "thr-legacy", title: "sk-legacy-secret-999" }],
          activeTabId: "thr-legacy",
        },
      }),
    );
    const loaded = readWorkspaceTabsStore(storage);
    expect(getWorkspaceTabState(loaded, "mnt-1").tabs[0]).toEqual({
      id: "thr-legacy",
      kind: "chat",
      threadId: "thr-legacy",
    });
    expect(bag.get(WORKSPACE_TABS_STORAGE_KEY) ?? "").not.toContain("sk-legacy-secret-999");
  });

  it("P0-3: safely handles prototype-chain keys like constructor, __proto__, and toString without throwing", () => {
    const bag = new Map<string, string>();
    const storage = {
      getItem: (k: string) => bag.get(k) ?? null,
      setItem: (k: string, v: string) => {
        bag.set(k, v);
      },
    };

    bag.set(ACTIVE_WORKSPACE_STORAGE_KEY, "constructor");
    expect(readActiveWorkspaceId(storage)).toBeNull();
    bag.set(ACTIVE_WORKSPACE_STORAGE_KEY, "__proto__");
    expect(readActiveWorkspaceId(storage)).toBeNull();

    bag.set(
      WORKSPACE_TABS_STORAGE_KEY,
      '{"__proto__":{"tabs":[{"id":"x","kind":"chat","threadId":"x"}],"activeTabId":"x"},"constructor":{"tabs":[]}}',
    );
    const loaded = readWorkspaceTabsStore(storage);
    expect(() => getWorkspaceTabState(loaded, "constructor")).not.toThrow();
    expect(() => getWorkspaceTabState(loaded, "__proto__")).not.toThrow();
    expect(() => getWorkspaceTabState(loaded, "toString")).not.toThrow();
    expect(getWorkspaceTabState(loaded, "constructor").tabs).toEqual([]);
    expect(getWorkspaceTabState(loaded, "toString").tabs).toEqual([]);
  });

  it("P1-7 & P1-8: reconciles tabs by workspace ownership and preserves unconfirmed remote terminals", () => {
    let store = openChatTab({}, "mnt-a", "thr-moved");
    store = openTerminalTab(store, "mnt-local", "pty-dead-local", "zsh", undefined, { nodeId: "local" });
    store = openTerminalTab(store, "mnt-remote", "pty-remote-alive", "bash", undefined, { nodeId: "remote-1" });

    // thr-moved now belongs to mnt-b (not mnt-a); local pty.list confirmed empty; remote-1 NOT confirmed yet
    const reconciled = reconcileWorkspaceTabsStore(
      store,
      new Set(["thr-moved"]),
      new Set(),
      new Set(["mnt-a", "mnt-b", "mnt-local", "mnt-remote"]),
      {
        threadWorkspaceById: new Map([["thr-moved", "mnt-b"]]),
        ptyWorkspaceById: new Map(),
        confirmedPtyNodes: new Set(["local"]),
        workspaceNodeIdByWorkspaceId: new Map([
          ["mnt-local", "local"],
          ["mnt-remote", "remote-1"],
        ]),
        localNodeId: "local",
      },
    );

    // thr-moved pruned from mnt-a because it belongs to mnt-b
    expect(getWorkspaceTabState(reconciled, "mnt-a").tabs).toEqual([]);
    // dead local terminal pruned because local node was confirmed
    expect(getWorkspaceTabState(reconciled, "mnt-local").tabs).toEqual([]);
    // remote terminal PRESERVED because remote-1 is not in confirmedPtyNodes
    expect(getWorkspaceTabState(reconciled, "mnt-remote").tabs.map(t => t.id)).toEqual(["pty/pty-remote-alive"]);
  });

  it("W3-OMP-Fix P0-3/P0-5/P1-5/P1-8: prototype draftKey sanitization, snapshot closeOther, legacy Home pty protection, and remote chat retention", () => {
    // P0-3: valid Home workspace with prototype-chain draftKey or id is rejected cleanly
    const sanitized = sanitizeWorkspaceTabsStore({
      [HOME_WORKSPACE_ID]: {
        tabs: [
          { id: "ok-id-bad-draft", kind: "chat", threadId: null, draftKey: "constructor" },
          { id: "toString", kind: "chat", threadId: null, draftKey: "draft:safe" },
          { id: "valueOf", kind: "terminal", ptyId: "valueOf" },
          { id: "draft:valid", kind: "chat", threadId: null, draftKey: "draft:valid" },
        ],
        activeTabId: "ok-id-bad-draft",
      },
    });
    expect(getWorkspaceTabState(sanitized, HOME_WORKSPACE_ID).tabs.map(t => t.id)).toEqual(["draft:valid"]);
    expect(getWorkspaceTabState(sanitized, HOME_WORKSPACE_ID).activeTabId).toBe("draft:valid");

    // P0-5: snapshot closeOtherWorkspaceTabs preserves newly opened tabs outside targetTabIds and preserves focus
    let snapStore: WorkspaceTabsStore = {};
    snapStore = openChatTab(snapStore, HOME_WORKSPACE_ID, "thr-a", undefined, { nodeId: "local" });
    snapStore = openTerminalTab(snapStore, HOME_WORKSPACE_ID, "pty-old", "old", undefined, { nodeId: "local" });
    const snapshotTargets = new Set(["pty/pty-old"]);
    // New tab B opens and becomes active while async kill is in flight
    snapStore = openDraftChatTab(snapStore, HOME_WORKSPACE_ID, "draft:new-b");
    const closedSnap = closeOtherWorkspaceTabs(snapStore, HOME_WORKSPACE_ID, "thr-a", undefined, {
      targetTabIds: snapshotTargets,
      activateKeepTab: false,
    });
    expect(getWorkspaceTabState(closedSnap, HOME_WORKSPACE_ID).tabs.map(t => t.id)).toEqual(["thr-a", "draft:new-b"]);
    expect(getWorkspaceTabState(closedSnap, HOME_WORKSPACE_ID).activeTabId).toBe("draft:new-b");

    // P1-5: legacy Home terminal without nodeId survives local pty.list returning first when remote nodes aren't all confirmed
    let legacyStore: WorkspaceTabsStore = {};
    legacyStore = openTerminalTab(legacyStore, HOME_WORKSPACE_ID, "pty-legacy-rem", "legacy");
    const keptBeforeRemote = reconcileWorkspaceTabsStore(
      legacyStore,
      new Set(),
      new Set(),
      new Set(),
      {
        ptyWorkspaceById: new Map(),
        ptyNodeIdById: new Map(),
        confirmedPtyNodes: new Set(["local"]),
        allKnownPtyNodesConfirmed: false,
        localNodeId: "local",
      },
    );
    expect(getWorkspaceTabState(keptBeforeRemote, HOME_WORKSPACE_ID).tabs.map(t => t.id)).toEqual(["pty/pty-legacy-rem"]);

    // Backfills nodeId once remote pty.list matches it
    const backfilled = reconcileWorkspaceTabsStore(
      keptBeforeRemote,
      new Set(),
      new Set(["pty-legacy-rem"]),
      new Set(),
      {
        ptyWorkspaceById: new Map([["pty-legacy-rem", HOME_WORKSPACE_ID]]),
        ptyNodeIdById: new Map([["pty-legacy-rem", "remote-1"]]),
        confirmedPtyNodes: new Set(["local", "remote-1"]),
        allKnownPtyNodesConfirmed: true,
        localNodeId: "local",
      },
    );
    const matchedTab = getWorkspaceTabState(backfilled, HOME_WORKSPACE_ID).tabs[0];
    expect(matchedTab?.kind === "terminal" ? matchedTab.nodeId : undefined).toBe("remote-1");

    // P1-8: missing remote chat tab is NEVER auto-pruned, whereas missing confirmed local chat tab IS pruned
    let chatStore: WorkspaceTabsStore = {};
    chatStore = openChatTab(chatStore, "mnt-rem", "thr-rem-offline", undefined, { nodeId: "remote-1" });
    chatStore = openChatTab(chatStore, HOME_WORKSPACE_ID, "thr-home-unknown");
    chatStore = openChatTab(chatStore, HOME_WORKSPACE_ID, "thr-local-dead", undefined, { nodeId: "local" });
    const reconciledChats = reconcileWorkspaceTabsStore(
      chatStore,
      new Set(),
      new Set(),
      new Set(["mnt-rem"]),
      {
        threadWorkspaceById: new Map(),
        threadNodeIdById: new Map(),
        workspaceNodeIdByWorkspaceId: new Map([["mnt-rem", "remote-1"]]),
        localNodeId: "local",
      },
    );
    expect(getWorkspaceTabState(reconciledChats, "mnt-rem").tabs.map(t => t.id)).toEqual(["thr-rem-offline"]);
    expect(getWorkspaceTabState(reconciledChats, HOME_WORKSPACE_ID).tabs.map(t => t.id)).toEqual(["thr-home-unknown"]);
  });

  it("W3-OMP-Fix2 P1-1: closeOtherWorkspaceTabs matches by tab instance identity so reopened same-ID tabs survive", () => {
    let store: WorkspaceTabsStore = {};
    store = openChatTab(store, HOME_WORKSPACE_ID, "thr-a", undefined, { nodeId: "local" });
    store = openChatTab(store, HOME_WORKSPACE_ID, "thr-b", undefined, { nodeId: "local" });
    store = openTerminalTab(store, HOME_WORKSPACE_ID, "pty-1", "zsh", undefined, { nodeId: "local" });

    const before = getWorkspaceTabState(store, HOME_WORKSPACE_ID);
    const keepA = before.tabs.find(t => t.id === "thr-a")!;
    const keepInstanceKey = getWorkspaceTabInstanceKey(keepA);
    const targetInstanceKeys = new Set(
      before.tabs.filter(t => t.id !== "thr-a").map(t => getWorkspaceTabInstanceKey(t)),
    );

    // During async pty.kill, user closes thr-b and reopens thr-b (gets a brand-new instanceId)
    store = closeWorkspaceTab(store, HOME_WORKSPACE_ID, "thr-b");
    store = openChatTab(store, HOME_WORKSPACE_ID, "thr-b", undefined, { nodeId: "local" });

    const closed = closeOtherWorkspaceTabs(store, HOME_WORKSPACE_ID, "thr-a", undefined, {
      targetInstanceKeys,
      keepInstanceKey,
      activateKeepTab: false,
    });
    const after = getWorkspaceTabState(closed, HOME_WORKSPACE_ID);
    expect(after.tabs.map(t => t.id)).toEqual(["thr-a", "thr-b"]);
    expect(after.activeTabId).toBe("thr-b");

    // If keepA itself was closed and reopened with a new instanceId, stale closeOther is a no-op
    let closedAStore = closeWorkspaceTab(store, HOME_WORKSPACE_ID, "thr-a");
    closedAStore = openChatTab(closedAStore, HOME_WORKSPACE_ID, "thr-a", undefined, { nodeId: "local" });
    const afterKeepReopened = closeOtherWorkspaceTabs(closedAStore, HOME_WORKSPACE_ID, "thr-a", undefined, {
      targetInstanceKeys,
      keepInstanceKey,
      activateKeepTab: false,
    });
    expect(afterKeepReopened).toBe(closedAStore);
  });

  it("P1-1: promoteDraftTabToThread migrates Home draft into targetWorkspaceId and survives reconcileWorkspaceTabsStore", () => {
    let store: WorkspaceTabsStore = {};
    store = openChatTab(store, HOME_WORKSPACE_ID, "thr-home-keep", undefined, { nodeId: "local" });
    store = openDraftChatTab(store, HOME_WORKSPACE_ID, "draft:home:1");
    store = openChatTab(store, "mnt-1", "thr-mnt-existing", undefined, { nodeId: "local" });

    // Background migration (activate: false): removes draft from Home, adds to mnt-1 without stealing mnt-1 active tab
    const bgMigrated = promoteDraftTabToThread(store, HOME_WORKSPACE_ID, "draft:home:1", "thr-new-bg", undefined, {
      activate: false,
      nodeId: "local",
      targetWorkspaceId: "mnt-1",
    });
    expect(getWorkspaceTabState(bgMigrated, HOME_WORKSPACE_ID).tabs.map(t => t.id)).toEqual(["thr-home-keep"]);
    expect(getWorkspaceTabState(bgMigrated, HOME_WORKSPACE_ID).activeTabId).toBe("thr-home-keep");
    expect(getWorkspaceTabState(bgMigrated, "mnt-1").tabs.map(t => t.id)).toEqual(["thr-mnt-existing", "thr-new-bg"]);
    expect(getWorkspaceTabState(bgMigrated, "mnt-1").activeTabId).toBe("thr-mnt-existing");

    // Active migration (activate: true): removes draft from Home, inserts and activates in mnt-1
    const activeMigrated = promoteDraftTabToThread(store, HOME_WORKSPACE_ID, "draft:home:1", "thr-new-active", undefined, {
      activate: true,
      nodeId: "local",
      targetWorkspaceId: "mnt-1",
    });
    expect(getWorkspaceTabState(activeMigrated, HOME_WORKSPACE_ID).tabs.map(t => t.id)).toEqual(["thr-home-keep"]);
    expect(getWorkspaceTabState(activeMigrated, "mnt-1").tabs.map(t => t.id)).toEqual([
      "thr-mnt-existing",
      "thr-new-active",
    ]);
    expect(getWorkspaceTabState(activeMigrated, "mnt-1").activeTabId).toBe("thr-new-active");

    // Survives reconcileWorkspaceTabsStore because threadWorkspaceById agrees it belongs to mnt-1
    const reconciled = reconcileWorkspaceTabsStore(
      activeMigrated,
      new Set(["thr-home-keep", "thr-mnt-existing", "thr-new-active"]),
      new Set(),
      new Set(["mnt-1"]),
      {
        threadWorkspaceById: new Map([
          ["thr-home-keep", HOME_WORKSPACE_ID],
          ["thr-mnt-existing", "mnt-1"],
          ["thr-new-active", "mnt-1"],
        ]),
        threadNodeIdById: new Map([
          ["thr-home-keep", "local"],
          ["thr-mnt-existing", "local"],
          ["thr-new-active", "local"],
        ]),
        localNodeId: "local",
      },
    );
    expect(getWorkspaceTabState(reconciled, "mnt-1").tabs.map(t => t.id)).toEqual([
      "thr-mnt-existing",
      "thr-new-active",
    ]);
    expect(getWorkspaceTabState(reconciled, "mnt-1").activeTabId).toBe("thr-new-active");
  });
});
