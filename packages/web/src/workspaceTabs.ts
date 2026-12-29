import type { ProjectMount } from "@hitch/protocol";
import {
  HOME_WORKSPACE_ID,
  normalizeFsPath,
  resolveWorkspaceForTerminal,
  resolveWorkspaceForThread,
} from "@hitch/ui-core";

export {
  HOME_WORKSPACE_ID,
  normalizeFsPath,
  resolveWorkspaceForTerminal,
  resolveWorkspaceForThread,
};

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
  nodeId?: string;
  title?: string;
};

export type WorkspaceTab = WorkspaceChatTab | WorkspaceTerminalTab;

export type WorkspaceTabState = {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
};

export type WorkspaceTabsStore = Record<string, WorkspaceTabState>;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isSafeWorkspaceKey(key: unknown): key is string {
  if (typeof key !== "string") return false;
  const trimmed = key.trim();
  return trimmed.length > 0 && !FORBIDDEN_KEYS.has(trimmed);
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function createEmptyTabsStore(): WorkspaceTabsStore {
  return Object.create(null) as WorkspaceTabsStore;
}

function cloneTabsStore(store: WorkspaceTabsStore): WorkspaceTabsStore {
  const next = createEmptyTabsStore();
  for (const key of Object.keys(store)) {
    if (!isSafeWorkspaceKey(key)) continue;
    next[key] = store[key]!;
  }
  return next;
}

export function emptyWorkspaceTabState(): WorkspaceTabState {
  return { tabs: [], activeTabId: null };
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

function sanitizeTab(
  raw: unknown,
  onStrippedLegacyChatTitle?: () => void,
): WorkspaceTab | null {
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
    if (typeof obj.title === "string" && obj.title.length > 0) {
      onStrippedLegacyChatTitle?.();
    }
    const preferredAdapter =
      typeof obj.preferredAdapter === "string" && obj.preferredAdapter.trim()
        ? obj.preferredAdapter
        : undefined;
    // Never restore persisted chat tab titles from localStorage: derive runtime titles from redacted backend threads.
    return {
      id,
      kind: "chat",
      threadId,
      ...(draftKey ? { draftKey } : {}),
      ...(preferredAdapter ? { preferredAdapter } : {}),
    };
  }
  if (obj.kind === "terminal") {
    const ptyId = typeof obj.ptyId === "string" && obj.ptyId.trim() ? obj.ptyId : null;
    if (!ptyId) return null;
    const nodeId = typeof obj.nodeId === "string" && obj.nodeId.trim() ? obj.nodeId.trim() : undefined;
    const title = typeof obj.title === "string" && obj.title.trim() ? obj.title : undefined;
    return {
      id,
      kind: "terminal",
      ptyId,
      ...(nodeId ? { nodeId } : {}),
      ...(title ? { title } : {}),
    };
  }
  return null;
}

export function sanitizeWorkspaceTabsStore(raw: unknown): WorkspaceTabsStore {
  return sanitizeWorkspaceTabsStoreInternal(raw).store;
}

function sanitizeWorkspaceTabsStoreInternal(raw: unknown): {
  store: WorkspaceTabsStore;
  strippedLegacyData: boolean;
} {
  const out = createEmptyTabsStore();
  let strippedLegacyData = false;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { store: out, strippedLegacyData: false };
  }
  for (const [workspaceId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSafeWorkspaceKey(workspaceId)) {
      strippedLegacyData = true;
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const stateObj = value as Record<string, unknown>;
    const rawTabs = Array.isArray(stateObj.tabs) ? stateObj.tabs : [];
    const seen = new Set<string>();
    const tabs: WorkspaceTab[] = [];
    for (const item of rawTabs) {
      const sanitized = sanitizeTab(item, () => {
        strippedLegacyData = true;
      });
      if (!sanitized || seen.has(sanitized.id)) continue;
      seen.add(sanitized.id);
      tabs.push(sanitized);
    }
    const rawActive = typeof stateObj.activeTabId === "string" ? stateObj.activeTabId : null;
    const activeTabId = rawActive && seen.has(rawActive) ? rawActive : (tabs.at(-1)?.id ?? null);
    out[workspaceId] = { tabs, activeTabId };
  }
  return { store: out, strippedLegacyData };
}

function stripChatTitlesForStorage(store: WorkspaceTabsStore): WorkspaceTabsStore {
  const out = createEmptyTabsStore();
  for (const workspaceId of Object.keys(store)) {
    if (!isSafeWorkspaceKey(workspaceId)) continue;
    const state = store[workspaceId];
    if (!state) continue;
    out[workspaceId] = {
      activeTabId: state.activeTabId,
      tabs: state.tabs.map(tab => {
        if (tab.kind !== "chat") return tab;
        const { title: _stripped, ...rest } = tab;
        return rest;
      }),
    };
  }
  return out;
}

export function readWorkspaceTabsStore(
  storage?: (Pick<Storage, "getItem"> & Partial<Pick<Storage, "setItem">>) | null,
): WorkspaceTabsStore {
  try {
    const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!target) return createEmptyTabsStore();
    const raw = target.getItem(WORKSPACE_TABS_STORAGE_KEY);
    if (!raw) return createEmptyTabsStore();
    const { store, strippedLegacyData } = sanitizeWorkspaceTabsStoreInternal(JSON.parse(raw));
    if (strippedLegacyData && typeof target.setItem === "function") {
      writeWorkspaceTabsStore(store, target as Pick<Storage, "setItem">);
    }
    return store;
  } catch {
    return createEmptyTabsStore();
  }
}

export function writeWorkspaceTabsStore(
  store: WorkspaceTabsStore,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!target) return;
    target.setItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify(stripChatTitlesForStorage(store)));
  } catch {
    // Ignore storage quota or restricted environment errors.
  }
}

export function readActiveWorkspaceId(storage?: Pick<Storage, "getItem"> | null): string | null {
  try {
    const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!target) return null;
    const raw = target.getItem(ACTIVE_WORKSPACE_STORAGE_KEY);
    if (!raw) return null;
    const trimmed = raw.trim();
    return isSafeWorkspaceKey(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

export function writeActiveWorkspaceId(
  workspaceId: string,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    if (!isSafeWorkspaceKey(workspaceId)) return;
    const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!target) return;
    target.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, workspaceId);
  } catch {
    // Ignore storage errors.
  }
}

export function getWorkspaceTabState(store: WorkspaceTabsStore, workspaceId: string): WorkspaceTabState {
  if (!isSafeWorkspaceKey(workspaceId) || !hasOwn(store, workspaceId)) {
    return emptyWorkspaceTabState();
  }
  return store[workspaceId] ?? emptyWorkspaceTabState();
}

export type ReconcileWorkspaceTabsOptions = {
  threadWorkspaceById?: ReadonlyMap<string, string>;
  ptyWorkspaceById?: ReadonlyMap<string, string>;
  confirmedPtyNodes?: ReadonlySet<string>;
  workspaceNodeIdByWorkspaceId?: ReadonlyMap<string, string>;
  localNodeId?: string;
};

export function reconcileWorkspaceTabsStore(
  store: WorkspaceTabsStore,
  validThreadIds: ReadonlySet<string>,
  validPtyIds: ReadonlySet<string>,
  validWorkspaceIds?: ReadonlySet<string>,
  options?: ReconcileWorkspaceTabsOptions,
): WorkspaceTabsStore {
  let changed = false;
  const next = createEmptyTabsStore();

  for (const [workspaceId, state] of Object.entries(store)) {
    if (!isSafeWorkspaceKey(workspaceId)) {
      changed = true;
      continue;
    }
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
        // Keep draft tabs (threadId === null); drop persisted threads no longer returned by backend or belonging to another workspace.
        if (tab.threadId === null) return true;
        if (options?.threadWorkspaceById) {
          return options.threadWorkspaceById.get(tab.threadId) === workspaceId;
        }
        return validThreadIds.has(tab.threadId);
      }
      if (options?.ptyWorkspaceById) {
        if (options.ptyWorkspaceById.has(tab.ptyId)) {
          return options.ptyWorkspaceById.get(tab.ptyId) === workspaceId;
        }
        if (options.confirmedPtyNodes) {
          const tabNodeId =
            tab.nodeId ??
            options.workspaceNodeIdByWorkspaceId?.get(workspaceId) ??
            options.localNodeId;
          // Keep terminal tab when its owning node has not yet returned a confirmed pty.list snapshot.
          return !(tabNodeId && options.confirmedPtyNodes.has(tabNodeId));
        }
        return false;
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
  opts?: { activate?: boolean },
): WorkspaceTabsStore {
  if (!isSafeWorkspaceKey(workspaceId)) return store;
  const shouldActivate = opts?.activate ?? true;
  const current = getWorkspaceTabState(store, workspaceId);
  const existing = current.tabs.find(t => t.kind === "chat" && t.threadId === threadId);
  if (existing) {
    const nextActive = shouldActivate ? existing.id : current.activeTabId;
    if (current.activeTabId === nextActive && (!title || existing.title === title)) return store;
    const nextTabs =
      title && existing.title !== title
        ? current.tabs.map(t => (t.id === existing.id ? { ...t, title } : t))
        : current.tabs;
    const next = cloneTabsStore(store);
    next[workspaceId] = { tabs: nextTabs, activeTabId: nextActive };
    return next;
  }
  const tab: WorkspaceChatTab = {
    id: threadId,
    kind: "chat",
    threadId,
    ...(title ? { title } : {}),
  };
  const next = cloneTabsStore(store);
  next[workspaceId] = {
    tabs: [...current.tabs, tab],
    activeTabId: shouldActivate ? tab.id : current.activeTabId,
  };
  return next;
}

export function openDraftChatTab(
  store: WorkspaceTabsStore,
  workspaceId: string,
  draftKey: string,
  opts?: { title?: string; preferredAdapter?: string },
): WorkspaceTabsStore {
  if (!isSafeWorkspaceKey(workspaceId)) return store;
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
    const next = cloneTabsStore(store);
    next[workspaceId] = { tabs: nextTabs, activeTabId: existing.id };
    return next;
  }
  const tab: WorkspaceChatTab = {
    id: draftKey,
    kind: "chat",
    threadId: null,
    draftKey,
    ...(opts?.title ? { title: opts.title } : {}),
    ...(opts?.preferredAdapter ? { preferredAdapter: opts.preferredAdapter } : {}),
  };
  const next = cloneTabsStore(store);
  next[workspaceId] = {
    tabs: [...current.tabs, tab],
    activeTabId: tab.id,
  };
  return next;
}

export function promoteDraftTabToThread(
  store: WorkspaceTabsStore,
  workspaceId: string,
  draftKey: string,
  threadId: string,
  title?: string,
  opts?: { activate?: boolean },
): WorkspaceTabsStore {
  if (!isSafeWorkspaceKey(workspaceId)) return store;
  const current = getWorkspaceTabState(store, workspaceId);
  const draftIdx = current.tabs.findIndex(
    t => t.kind === "chat" && (t.id === draftKey || t.draftKey === draftKey),
  );
  const alreadyHasThread = current.tabs.some(t => t.kind === "chat" && t.threadId === threadId);

  if (draftIdx === -1) {
    return openChatTab(store, workspaceId, threadId, title, opts);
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
            ...(title ? { title } : {}),
          }
        : tab,
    );
  }

  const nextActive = current.activeTabId === draftKey ? threadId : current.activeTabId;
  const next = cloneTabsStore(store);
  next[workspaceId] = {
    tabs: nextTabs,
    activeTabId: nextActive,
  };
  return next;
}

export function openTerminalTab(
  store: WorkspaceTabsStore,
  workspaceId: string,
  ptyId: string,
  title?: string,
  replaceTabId?: string,
  opts?: { activate?: boolean; nodeId?: string },
): WorkspaceTabsStore {
  if (!isSafeWorkspaceKey(workspaceId)) return store;
  const shouldActivate = opts?.activate ?? true;
  const tabId = `pty/${ptyId}`;
  const current = getWorkspaceTabState(store, workspaceId);
  const existing = current.tabs.find(t => t.kind === "terminal" && t.ptyId === ptyId);
  if (existing) {
    const filtered = replaceTabId && replaceTabId !== existing.id
      ? current.tabs.filter(t => t.id !== replaceTabId)
      : current.tabs;
    const updated =
      opts?.nodeId && existing.kind === "terminal" && existing.nodeId !== opts.nodeId
        ? filtered.map(t => (t.id === existing.id && t.kind === "terminal" ? { ...t, nodeId: opts.nodeId } : t))
        : filtered;
    const nextActive = shouldActivate
      ? existing.id
      : current.activeTabId === replaceTabId
        ? existing.id
        : current.activeTabId;
    const next = cloneTabsStore(store);
    next[workspaceId] = { tabs: updated, activeTabId: nextActive };
    return next;
  }
  const newTab: WorkspaceTerminalTab = {
    id: tabId,
    kind: "terminal",
    ptyId,
    ...(opts?.nodeId ? { nodeId: opts.nodeId } : {}),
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
  const nextActive = shouldActivate
    ? newTab.id
    : replaceTabId && current.activeTabId === replaceTabId
      ? newTab.id
      : current.activeTabId;
  const next = cloneTabsStore(store);
  next[workspaceId] = {
    tabs: nextTabs,
    activeTabId: nextActive,
  };
  return next;
}

export function activateWorkspaceTab(
  store: WorkspaceTabsStore,
  workspaceId: string,
  tabId: string | null,
): WorkspaceTabsStore {
  if (!isSafeWorkspaceKey(workspaceId)) return store;
  const current = getWorkspaceTabState(store, workspaceId);
  if (tabId !== null && !current.tabs.some(t => t.id === tabId)) return store;
  if (current.activeTabId === tabId) return store;
  const next = cloneTabsStore(store);
  next[workspaceId] = { ...current, activeTabId: tabId };
  return next;
}

export function closeWorkspaceTab(
  store: WorkspaceTabsStore,
  workspaceId: string,
  tabId: string,
): WorkspaceTabsStore {
  if (!isSafeWorkspaceKey(workspaceId)) return store;
  const current = getWorkspaceTabState(store, workspaceId);
  const idx = current.tabs.findIndex(t => t.id === tabId);
  if (idx === -1) return store;
  const remaining = current.tabs.filter(t => t.id !== tabId);
  let nextActive = current.activeTabId;
  if (current.activeTabId === tabId) {
    const fallback = remaining[Math.min(idx, remaining.length - 1)] ?? remaining.at(-1) ?? null;
    nextActive = fallback?.id ?? null;
  }
  const next = cloneTabsStore(store);
  next[workspaceId] = {
    tabs: remaining,
    activeTabId: nextActive,
  };
  return next;
}

export function closeOtherWorkspaceTabs(
  store: WorkspaceTabsStore,
  workspaceId: string,
  keepTabId: string,
  preserveTabIds?: ReadonlySet<string>,
): WorkspaceTabsStore {
  if (!isSafeWorkspaceKey(workspaceId)) return store;
  const current = getWorkspaceTabState(store, workspaceId);
  const kept = current.tabs.find(t => t.id === keepTabId);
  if (!kept) return store;
  const remaining = current.tabs.filter(
    t => t.id === keepTabId || (preserveTabIds?.has(t.id) ?? false),
  );
  if (remaining.length === current.tabs.length && current.activeTabId === keepTabId) return store;
  const next = cloneTabsStore(store);
  next[workspaceId] = {
    tabs: remaining,
    activeTabId: keepTabId,
  };
  return next;
}

export function renameWorkspaceTab(
  store: WorkspaceTabsStore,
  workspaceId: string,
  tabId: string,
  title: string,
): WorkspaceTabsStore {
  if (!isSafeWorkspaceKey(workspaceId)) return store;
  const current = getWorkspaceTabState(store, workspaceId);
  if (!current.tabs.some(t => t.id === tabId)) return store;
  const trimmed = title.trim();
  const next = cloneTabsStore(store);
  next[workspaceId] = {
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
  };
  return next;
}

export function removePtysFromAllWorkspaces(
  store: WorkspaceTabsStore,
  ptyIds: ReadonlySet<string>,
): WorkspaceTabsStore {
  if (ptyIds.size === 0) return store;
  let changed = false;
  const next = createEmptyTabsStore();
  for (const [workspaceId, state] of Object.entries(store)) {
    if (!isSafeWorkspaceKey(workspaceId)) {
      changed = true;
      continue;
    }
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
