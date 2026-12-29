import { describe, expect, it } from "vitest";
import type { ProjectMount, PtySessionSummary, ThreadSummary } from "@hitch/protocol";
import {
  ACTIVE_WORKSPACE_STORAGE_KEY,
  activateWorkspaceTab,
  closeOtherWorkspaceTabs,
  closeWorkspaceTab,
  formatWorkspaceShortPath,
  getWorkspaceDisplayName,
  getWorkspaceTabState,
  HOME_WORKSPACE_ID,
  openChatTab,
  openDraftChatTab,
  openTerminalTab,
  promoteDraftTabToThread,
  readActiveWorkspaceId,
  readWorkspaceTabsStore,
  reconcileWorkspaceTabsStore,
  removePtysFromAllWorkspaces,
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

  it("removes killed ptys across all workspaces", () => {
    let store: WorkspaceTabsStore = {};
    store = openTerminalTab(store, "mnt-1", "pty-1");
    store = openTerminalTab(store, "mnt-2", "pty-2");
    store = removePtysFromAllWorkspaces(store, new Set(["pty-1"]));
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
});
