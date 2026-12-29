import type { ProjectMount, PtySessionSummary, ThreadSummary } from "@hitch/protocol";

export const HOME_WORKSPACE_ID = "__home__";
export const WORKSPACE_TABS_STORAGE_KEY = "hitch.workspace.tabs.v1";
export const ACTIVE_WORKSPACE_STORAGE_KEY = "hitch.active.workspace.v1";

export type WorkspaceChatTab = {
  id: string;
  kind: "chat";
  threadId: string | null;
  draftKey?: string;
  title?: string;
  preferredAdapter?: string;
};

export type WorkspaceTerminalTab = {
  id: string;
  kind: "terminal";
  ptyId: string;
  title?: string;
};

export type WorkspaceTab = WorkspaceChatTab | WorkspaceTerminalTab;

export type WorkspaceTabState = {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
};

export type WorkspaceTabsStore = Record<string, WorkspaceTabState>;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function emptyWorkspaceTabState(): WorkspaceTabState {
  return { tabs: [], activeTabId: null };
}

export function normalizeFsPath(path?: string | null): string {
  if (!path) return "";
  return path.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

export function pathBasename(path?: string | null): string {
  if (!path) return "";
  const cleaned = path.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || cleaned;
}

export function formatWorkspaceShortPath(path?: string | null): string {
  if (!path) return "";
  const cleaned = path.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return cleaned;
  return parts.slice(-2).join("/");
}

export function getWorkspaceDisplayName(mount: Pick<ProjectMount, "mount_id" | "label" | "local_path">): string {
  const custom = mount.label?.trim();
  if (custom) return custom;
  return pathBasename(mount.local_path) || mount.mount_id;
}

export function resolveWorkspaceForThread(
  thread: Pick<ThreadSummary, "mount_id" | "origin_node_id" | "workspace_path" | "project_id">,
  mounts: readonly ProjectMount[],
): string {
  const activeMounts = mounts.filter(m => !m.deleted);
  if (thread.mount_id && activeMounts.some(m => m.mount_id === thread.mount_id)) {
    return thread.mount_id;
  }
  const threadPath = normalizeFsPath(thread.workspace_path);
  if (threadPath) {
    let bestMount: ProjectMount | undefined;
    let bestLen = -1;
    for (const m of activeMounts) {
      if (m.node_id !== thread.origin_node_id) continue;
      const mp = normalizeFsPath(m.local_path);
      if (!mp) continue;
      if (threadPath === mp || threadPath.startsWith(mp + "/")) {
        if (mp.length > bestLen) {
          bestLen = mp.length;
          bestMount = m;
        }
      }
    }
    if (bestMount) return bestMount.mount_id;
  }
  return HOME_WORKSPACE_ID;
}

export function resolveWorkspaceForTerminal(
  pty: Pick<PtySessionSummary, "mount_id" | "origin_node_id" | "cwd" | "project_id">,
  mounts: readonly ProjectMount[],
): string {
  const activeMounts = mounts.filter(m => !m.deleted);
  if (pty.mount_id && activeMounts.some(m => m.mount_id === pty.mount_id)) {
    return pty.mount_id;
  }
  const ptyPath = normalizeFsPath(pty.cwd);
  if (ptyPath) {
    let bestMount: ProjectMount | undefined;
    let bestLen = -1;
    for (const m of activeMounts) {
      if (m.node_id !== pty.origin_node_id) continue;
      const mp = normalizeFsPath(m.local_path);
      if (!mp) continue;
      if (ptyPath === mp || ptyPath.startsWith(mp + "/")) {
        if (mp.length > bestLen) {
          bestLen = mp.length;
          bestMount = m;
        }
      }
    }
    if (bestMount) return bestMount.mount_id;
  }
  return HOME_WORKSPACE_ID;
}

function sanitizeTab(raw: unknown): WorkspaceTab | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" && obj.id.trim() ? obj.id : null;
  if (!id) return null;
  if (obj.kind === "chat") {
    const threadId =
      typeof obj.threadId === "string" && obj.threadId.trim()
        ? obj.threadId
        : obj.threadId === null
          ? null
          : undefined;
    if (threadId === undefined) return null;
    const draftKey = typeof obj.draftKey === "string" && obj.draftKey.trim() ? obj.draftKey : undefined;
    if (threadId === null && !draftKey) return null;
    const title = typeof obj.title === "string" && obj.title.trim() ? obj.title : undefined;
    const preferredAdapter =
      typeof obj.preferredAdapter === "string" && obj.preferredAdapter.trim()
        ? obj.preferredAdapter
        : undefined;
    return {
      id,
      kind: "chat",
      threadId,
      ...(draftKey ? { draftKey } : {}),
      ...(title ? { title } : {}),
      ...(preferredAdapter ? { preferredAdapter } : {}),
    };
  }
  if (obj.kind === "terminal") {
    const ptyId = typeof obj.ptyId === "string" && obj.ptyId.trim() ? obj.ptyId : null;
    if (!ptyId) return null;
    const title = typeof obj.title === "string" && obj.title.trim() ? obj.title : undefined;
    return {
      id,
      kind: "terminal",
      ptyId,
      ...(title ? { title } : {}),
    };
  }
  return null;
}

export function sanitizeWorkspaceTabsStore(raw: unknown): WorkspaceTabsStore {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: WorkspaceTabsStore = {};
  for (const [workspaceId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(workspaceId) || !workspaceId.trim()) continue;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const stateObj = value as Record<string, unknown>;
    const rawTabs = Array.isArray(stateObj.tabs) ? stateObj.tabs : [];
    const seen = new Set<string>();
    const tabs: WorkspaceTab[] = [];
    for (const item of rawTabs) {
      const sanitized = sanitizeTab(item);
      if (!sanitized || seen.has(sanitized.id)) continue;
      seen.add(sanitized.id);
      tabs.push(sanitized);
    }
    const rawActive = typeof stateObj.activeTabId === "string" ? stateObj.activeTabId : null;
    const activeTabId = rawActive && seen.has(rawActive) ? rawActive : (tabs.at(-1)?.id ?? null);
    out[workspaceId] = { tabs, activeTabId };
  }
  return out;
}

export function readWorkspaceTabsStore(storage?: Pick<Storage, "getItem"> | null): WorkspaceTabsStore {
  try {
    const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!target) return {};
    const raw = target.getItem(WORKSPACE_TABS_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeWorkspaceTabsStore(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writeWorkspaceTabsStore(
  store: WorkspaceTabsStore,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!target) return;
    target.setItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota or restricted environment errors.
  }
}

export function readActiveWorkspaceId(storage?: Pick<Storage, "getItem"> | null): string | null {
  try {
    const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!target) return null;
    const raw = target.getItem(ACTIVE_WORKSPACE_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function writeActiveWorkspaceId(
  workspaceId: string,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!target) return;
    target.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, workspaceId);
  } catch {
    // Ignore storage errors.
  }
}

export function getWorkspaceTabState(store: WorkspaceTabsStore, workspaceId: string): WorkspaceTabState {
  return store[workspaceId] ?? emptyWorkspaceTabState();
}

export function reconcileWorkspaceTabsStore(
  store: WorkspaceTabsStore,
  validThreadIds: ReadonlySet<string>,
  validPtyIds: ReadonlySet<string>,
  validWorkspaceIds?: ReadonlySet<string>,
): WorkspaceTabsStore {
  let changed = false;
  const next: WorkspaceTabsStore = {};

  for (const [workspaceId, state] of Object.entries(store)) {
    if (
      validWorkspaceIds &&
      workspaceId !== HOME_WORKSPACE_ID &&
      !validWorkspaceIds.has(workspaceId)
    ) {
      changed = true;
      continue;
    }

    const filteredTabs = state.tabs.filter(tab => {
      if (tab.kind === "chat") {
        // Keep draft tabs (threadId === null); drop persisted threads no longer returned by backend.
        return tab.threadId === null || validThreadIds.has(tab.threadId);
      }
      return validPtyIds.has(tab.ptyId);
    });

    if (filteredTabs.length !== state.tabs.length) {
      changed = true;
    }

    let nextActive = state.activeTabId;
    if (nextActive && !filteredTabs.some(t => t.id === nextActive)) {
      changed = true;
      const oldIdx = state.tabs.findIndex(t => t.id === nextActive);
      const fallback =
        oldIdx >= 0 && filteredTabs.length > 0
          ? (filteredTabs[Math.min(oldIdx, filteredTabs.length - 1)] ?? filteredTabs.at(-1))
          : filteredTabs.at(-1);
      nextActive = fallback?.id ?? null;
    } else if (!nextActive && filteredTabs.length > 0) {
      // Keep null if user explicitly had no active tab, unless tabs were just reconciled.
      nextActive = state.activeTabId;
    }

    next[workspaceId] =
      filteredTabs.length === state.tabs.length && nextActive === state.activeTabId
        ? state
        : { tabs: filteredTabs, activeTabId: nextActive };
  }

  return changed ? next : store;
}

export function openChatTab(
  store: WorkspaceTabsStore,
  workspaceId: string,
  threadId: string,
  title?: string,
): WorkspaceTabsStore {
  const current = getWorkspaceTabState(store, workspaceId);
  const existing = current.tabs.find(t => t.kind === "chat" && t.threadId === threadId);
  if (existing) {
    if (current.activeTabId === existing.id && (!title || existing.title === title)) return store;
    const nextTabs =
      title && existing.title !== title
        ? current.tabs.map(t => (t.id === existing.id ? { ...t, title } : t))
        : current.tabs;
    return {
      ...store,
      [workspaceId]: { tabs: nextTabs, activeTabId: existing.id },
    };
  }
  const tab: WorkspaceChatTab = {
    id: threadId,
    kind: "chat",
    threadId,
    ...(title ? { title } : {}),
  };
  return {
    ...store,
    [workspaceId]: {
      tabs: [...current.tabs, tab],
      activeTabId: tab.id,
    },
  };
}

export function openDraftChatTab(
  store: WorkspaceTabsStore,
  workspaceId: string,
  draftKey: string,
  opts?: { title?: string; preferredAdapter?: string },
): WorkspaceTabsStore {
  const current = getWorkspaceTabState(store, workspaceId);
  const existing = current.tabs.find(t => t.id === draftKey);
  if (existing && existing.kind === "chat") {
    const nextTabs =
      opts?.preferredAdapter && existing.preferredAdapter !== opts.preferredAdapter
        ? current.tabs.map(t =>
            t.id === existing.id && t.kind === "chat"
              ? { ...t, preferredAdapter: opts.preferredAdapter }
              : t,
          )
        : current.tabs;
    return {
      ...store,
      [workspaceId]: { tabs: nextTabs, activeTabId: existing.id },
    };
  }
  const tab: WorkspaceChatTab = {
    id: draftKey,
    kind: "chat",
    threadId: null,
    draftKey,
    ...(opts?.title ? { title: opts.title } : {}),
    ...(opts?.preferredAdapter ? { preferredAdapter: opts.preferredAdapter } : {}),
  };
  return {
    ...store,
    [workspaceId]: {
      tabs: [...current.tabs, tab],
      activeTabId: tab.id,
    },
  };
}

export function promoteDraftTabToThread(
  store: WorkspaceTabsStore,
  workspaceId: string,
  draftKey: string,
  threadId: string,
  title?: string,
): WorkspaceTabsStore {
  const current = getWorkspaceTabState(store, workspaceId);
  const draftIdx = current.tabs.findIndex(
    t => t.kind === "chat" && (t.id === draftKey || t.draftKey === draftKey),
  );
  const alreadyHasThread = current.tabs.some(t => t.kind === "chat" && t.threadId === threadId);

  if (draftIdx === -1) {
    return openChatTab(store, workspaceId, threadId, title);
  }

  let nextTabs: WorkspaceTab[];
  if (alreadyHasThread) {
    const existingThread = current.tabs.find(t => t.kind === "chat" && t.threadId === threadId);
    const mergedTitle = title || existingThread?.title;
    nextTabs = current.tabs
      .filter(t => !(t.kind === "chat" && t.threadId === threadId))
      .map(tab =>
        tab.kind === "chat" && (tab.id === draftKey || tab.draftKey === draftKey)
          ? {
              id: threadId,
              kind: "chat" as const,
              threadId,
              ...(mergedTitle ? { title: mergedTitle } : {}),
            }
          : tab,
      );
  } else {
    nextTabs = current.tabs.map((tab, idx) =>
      idx === draftIdx
        ? {
            id: threadId,
            kind: "chat" as const,
            threadId,
            ...(title ? { title } : tab.title ? { title: tab.title } : {}),
          }
        : tab,
    );
  }

  const nextActive = current.activeTabId === draftKey ? threadId : current.activeTabId;
  return {
    ...store,
    [workspaceId]: {
      tabs: nextTabs,
      activeTabId: nextActive,
    },
  };
}

export function openTerminalTab(
  store: WorkspaceTabsStore,
  workspaceId: string,
  ptyId: string,
  title?: string,
  replaceTabId?: string,
): WorkspaceTabsStore {
  const tabId = `pty/${ptyId}`;
  const current = getWorkspaceTabState(store, workspaceId);
  const existing = current.tabs.find(t => t.kind === "terminal" && t.ptyId === ptyId);
  if (existing) {
    const filtered = replaceTabId && replaceTabId !== existing.id
      ? current.tabs.filter(t => t.id !== replaceTabId)
      : current.tabs;
    return {
      ...store,
      [workspaceId]: { tabs: filtered, activeTabId: existing.id },
    };
  }
  const newTab: WorkspaceTerminalTab = {
    id: tabId,
    kind: "terminal",
    ptyId,
    ...(title ? { title } : {}),
  };
  let nextTabs: WorkspaceTab[];
  if (replaceTabId) {
    const replaceIdx = current.tabs.findIndex(t => t.id === replaceTabId);
    if (replaceIdx >= 0) {
      nextTabs = current.tabs.map((t, idx) => (idx === replaceIdx ? newTab : t));
    } else {
      nextTabs = [...current.tabs, newTab];
    }
  } else {
    nextTabs = [...current.tabs, newTab];
  }
  return {
    ...store,
    [workspaceId]: {
      tabs: nextTabs,
      activeTabId: newTab.id,
    },
  };
}

export function activateWorkspaceTab(
  store: WorkspaceTabsStore,
  workspaceId: string,
  tabId: string | null,
): WorkspaceTabsStore {
  const current = getWorkspaceTabState(store, workspaceId);
  if (tabId !== null && !current.tabs.some(t => t.id === tabId)) return store;
  if (current.activeTabId === tabId) return store;
  return {
    ...store,
    [workspaceId]: { ...current, activeTabId: tabId },
  };
}

export function closeWorkspaceTab(
  store: WorkspaceTabsStore,
  workspaceId: string,
  tabId: string,
): WorkspaceTabsStore {
  const current = getWorkspaceTabState(store, workspaceId);
  const idx = current.tabs.findIndex(t => t.id === tabId);
  if (idx === -1) return store;
  const remaining = current.tabs.filter(t => t.id !== tabId);
  let nextActive = current.activeTabId;
  if (current.activeTabId === tabId) {
    const fallback = remaining[Math.min(idx, remaining.length - 1)] ?? remaining.at(-1) ?? null;
    nextActive = fallback?.id ?? null;
  }
  return {
    ...store,
    [workspaceId]: {
      tabs: remaining,
      activeTabId: nextActive,
    },
  };
}

export function closeOtherWorkspaceTabs(
  store: WorkspaceTabsStore,
  workspaceId: string,
  keepTabId: string,
): WorkspaceTabsStore {
  const current = getWorkspaceTabState(store, workspaceId);
  const kept = current.tabs.find(t => t.id === keepTabId);
  if (!kept) return store;
  if (current.tabs.length === 1 && current.activeTabId === keepTabId) return store;
  return {
    ...store,
    [workspaceId]: {
      tabs: [kept],
      activeTabId: keepTabId,
    },
  };
}

export function renameWorkspaceTab(
  store: WorkspaceTabsStore,
  workspaceId: string,
  tabId: string,
  title: string,
): WorkspaceTabsStore {
  const current = getWorkspaceTabState(store, workspaceId);
  if (!current.tabs.some(t => t.id === tabId)) return store;
  const trimmed = title.trim();
  return {
    ...store,
    [workspaceId]: {
      ...current,
      tabs: current.tabs.map(t =>
        t.id === tabId
          ? trimmed
            ? { ...t, title: trimmed }
            : (() => {
                const { title: _ignored, ...rest } = t;
                return rest as WorkspaceTab;
              })()
          : t,
      ),
    },
  };
}

export function removePtysFromAllWorkspaces(
  store: WorkspaceTabsStore,
  ptyIds: ReadonlySet<string>,
): WorkspaceTabsStore {
  if (ptyIds.size === 0) return store;
  let changed = false;
  const next: WorkspaceTabsStore = {};
  for (const [workspaceId, state] of Object.entries(store)) {
    const remaining = state.tabs.filter(t => !(t.kind === "terminal" && ptyIds.has(t.ptyId)));
    if (remaining.length === state.tabs.length) {
      next[workspaceId] = state;
      continue;
    }
    changed = true;
    let nextActive = state.activeTabId;
    if (nextActive && !remaining.some(t => t.id === nextActive)) {
      const oldIdx = state.tabs.findIndex(t => t.id === nextActive);
      const fallback = remaining[Math.min(oldIdx, remaining.length - 1)] ?? remaining.at(-1) ?? null;
      nextActive = fallback?.id ?? null;
    }
    next[workspaceId] = { tabs: remaining, activeTabId: nextActive };
  }
  return changed ? next : store;
}
