import { threadStorageNodeId } from "./threadStorage";
import type { ProjectMount, PtyRemovedNotification, ThreadDeletedNotification } from "@hitch/protocol";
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
  nodeId?: string;
  title?: string;
  preferredAdapter?: string;
  instanceId?: string;
};

export type WorkspaceTerminalTab = {
  id: string;
  kind: "terminal";
  ptyId: string;
  nodeId?: string;
  title?: string;
  instanceId?: string;
};

export type WorkspaceTab = WorkspaceChatTab | WorkspaceTerminalTab;

let nextTabInstanceSeq = 0;

export function allocateWorkspaceTabInstanceId(): string {
  return `tab-inst:${++nextTabInstanceSeq}`;
}

export function getWorkspaceTabInstanceKey(tab: Pick<WorkspaceTab, "id" | "instanceId">): string {
  return tab.instanceId ? `inst:${tab.instanceId}` : `legacy:${tab.id}`;
}

export type WorkspaceTabState = {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
};

export type WorkspaceTabsStore = Record<string, WorkspaceTabState>;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isSafeKey(key: unknown): key is string {
  if (typeof key !== "string") return false;
  const trimmed = key.trim();
  if (trimmed.length === 0) return false;
  if (FORBIDDEN_KEYS.has(key) || FORBIDDEN_KEYS.has(trimmed)) return false;
  if (key in Object.prototype || trimmed in Object.prototype) return false;
  return true;
}

export const isSafeWorkspaceKey = isSafeKey;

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
  onStrippedLegacyData?: () => void,
): WorkspaceTab | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    onStrippedLegacyData?.();
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const id = isSafeKey(obj.id) ? obj.id : null;
  if (!id) {
    onStrippedLegacyData?.();
    return null;
  }
  if (obj.kind === "chat") {
    const threadId =
      obj.threadId === null
        ? null
        : isSafeKey(obj.threadId)
          ? obj.threadId
          : undefined;
    if (threadId === undefined || (threadId !== null && id !== threadId)) {
      onStrippedLegacyData?.();
      return null;
    }
    let draftKey: string | undefined;
    if (obj.draftKey !== undefined && obj.draftKey !== null) {
      if (!isSafeKey(obj.draftKey)) {
        onStrippedLegacyData?.();
        return null;
      }
      draftKey = obj.draftKey;
    }
    if (threadId === null && !draftKey) {
      onStrippedLegacyData?.();
      return null;
    }
    if (typeof obj.title === "string" && obj.title.length > 0) {
      onStrippedLegacyData?.();
    }
    const nodeId = isSafeKey(obj.nodeId) ? obj.nodeId.trim() : undefined;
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
      ...(nodeId ? { nodeId } : {}),
      ...(preferredAdapter ? { preferredAdapter } : {}),
    };
  }
  if (obj.kind === "terminal") {
    const ptyId = isSafeKey(obj.ptyId) ? obj.ptyId : null;
    if (!ptyId || id !== "pty/" + ptyId) {
      onStrippedLegacyData?.();
      return null;
    }
    const nodeId = isSafeKey(obj.nodeId) ? obj.nodeId.trim() : undefined;
    const title = typeof obj.title === "string" && obj.title.trim() ? obj.title : undefined;
    return {
      id,
      kind: "terminal",
      ptyId,
      ...(nodeId ? { nodeId } : {}),
      ...(title ? { title } : {}),
    };
  }
  onStrippedLegacyData?.();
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
        if (tab.kind === "chat") {
          const { title: _stripped, instanceId: _inst, ...rest } = tab;
          return rest;
        }
        const { instanceId: _inst, ...rest } = tab;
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
  threadNodeIdById?: ReadonlyMap<string, string>;
  ptyWorkspaceById?: ReadonlyMap<string, string>;
  ptyNodeIdById?: ReadonlyMap<string, string>;
  confirmedPtyNodes?: ReadonlySet<string>;
  allKnownPtyNodesConfirmed?: boolean;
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

    let tabsChanged = false;
    const filteredTabs: WorkspaceTab[] = [];
    for (const tab of state.tabs) {
      if (tab.kind === "chat") {
        // Always keep draft tabs (threadId === null).
        if (tab.threadId === null) {
          filteredTabs.push(tab);
          continue;
        }
        const hasThread = options?.threadWorkspaceById
          ? options.threadWorkspaceById.has(tab.threadId)
          : validThreadIds.has(tab.threadId);
        if (hasThread) {
          if (options?.threadWorkspaceById && options.threadWorkspaceById.get(tab.threadId) !== workspaceId) {
            tabsChanged = true;
            continue;
          }
          const resolvedNodeId = options?.threadNodeIdById?.get(tab.threadId);
          if (resolvedNodeId && isSafeKey(resolvedNodeId) && tab.nodeId !== resolvedNodeId) {
            tabsChanged = true;
            filteredTabs.push({ ...tab, nodeId: resolvedNodeId });
          } else {
            filteredTabs.push(tab);
          }
          continue;
        }
        // Thread absent from current thread.list snapshot:
        // Only prune when localNodeId is supplied AND the tab is confirmed to belong to the local node.
        // Never auto-prune remote chat tabs (or unattributed Home chat tabs) due to remote timeout/offline.
        if (options?.localNodeId) {
          const tabNodeId = tab.nodeId ?? options.workspaceNodeIdByWorkspaceId?.get(workspaceId);
          if (tabNodeId === options.localNodeId) {
            tabsChanged = true;
            continue;
          }
          filteredTabs.push(tab);
          continue;
        }
        tabsChanged = true;
        continue;
      }

      if (options?.ptyWorkspaceById) {
        if (options.ptyWorkspaceById.has(tab.ptyId)) {
          if (options.ptyWorkspaceById.get(tab.ptyId) !== workspaceId) {
            tabsChanged = true;
            continue;
          }
          const resolvedNodeId = options.ptyNodeIdById?.get(tab.ptyId);
          if (resolvedNodeId && isSafeKey(resolvedNodeId) && tab.nodeId !== resolvedNodeId) {
            tabsChanged = true;
            filteredTabs.push({ ...tab, nodeId: resolvedNodeId });
          } else {
            filteredTabs.push(tab);
          }
          continue;
        }
        if (options.confirmedPtyNodes) {
          const tabNodeId = tab.nodeId ?? options.workspaceNodeIdByWorkspaceId?.get(workspaceId);
          if (tabNodeId) {
            // Known owning node: prune only after that owning node has a confirmed pty.list snapshot.
            if (options.confirmedPtyNodes.has(tabNodeId)) {
              tabsChanged = true;
              continue;
            }
            filteredTabs.push(tab);
            continue;
          }
          // Legacy terminal tab without nodeId (e.g. in Home): never treat as local before ALL known nodes confirm pty.list.
          if (options.allKnownPtyNodesConfirmed === true && !validPtyIds.has(tab.ptyId)) {
            tabsChanged = true;
            continue;
          }
          filteredTabs.push(tab);
          continue;
        }
        tabsChanged = true;
        continue;
      }
      if (validPtyIds.has(tab.ptyId)) {
        filteredTabs.push(tab);
      } else {
        tabsChanged = true;
      }
    }

    if (tabsChanged) {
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
      nextActive = state.activeTabId;
    }

    next[workspaceId] =
      !tabsChanged && nextActive === state.activeTabId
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
  opts?: { activate?: boolean; nodeId?: string },
): WorkspaceTabsStore {
  if (!isSafeWorkspaceKey(workspaceId) || !isSafeKey(threadId)) return store;
  const shouldActivate = opts?.activate ?? true;
  const safeNodeId = isSafeKey(opts?.nodeId) ? opts.nodeId.trim() : undefined;
  const current = getWorkspaceTabState(store, workspaceId);
  const existing = current.tabs.find(t => t.kind === "chat" && t.threadId === threadId);
  if (existing && existing.kind === "chat") {
    const nextActive = shouldActivate ? existing.id : current.activeTabId;
    const needsTitleUpdate = Boolean(title && existing.title !== title);
    const needsNodeUpdate = Boolean(safeNodeId && existing.nodeId !== safeNodeId);
    if (current.activeTabId === nextActive && !needsTitleUpdate && !needsNodeUpdate) return store;
    const nextTabs =
      needsTitleUpdate || needsNodeUpdate
        ? current.tabs.map(t =>
            t.id === existing.id && t.kind === "chat"
              ? {
                  ...t,
                  ...(title ? { title } : {}),
                  ...(safeNodeId ? { nodeId: safeNodeId } : {}),
                }
              : t,
          )
        : current.tabs;
    const next = cloneTabsStore(store);
    next[workspaceId] = { tabs: nextTabs, activeTabId: nextActive };
    return next;
  }
  const tab: WorkspaceChatTab = {
    id: threadId,
    kind: "chat",
    threadId,
    instanceId: allocateWorkspaceTabInstanceId(),
    ...(safeNodeId ? { nodeId: safeNodeId } : {}),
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
  if (!isSafeWorkspaceKey(workspaceId) || !isSafeKey(draftKey)) return store;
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
    instanceId: allocateWorkspaceTabInstanceId(),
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
  opts?: { activate?: boolean; nodeId?: string; targetWorkspaceId?: string },
): WorkspaceTabsStore {
  const destWorkspaceId =
    opts?.targetWorkspaceId && isSafeWorkspaceKey(opts.targetWorkspaceId)
      ? opts.targetWorkspaceId
      : workspaceId;
  if (!isSafeWorkspaceKey(workspaceId) || !isSafeWorkspaceKey(destWorkspaceId) || !isSafeKey(threadId)) {
    return store;
  }
  const safeNodeId = isSafeKey(opts?.nodeId) ? opts.nodeId.trim() : undefined;
  const current = getWorkspaceTabState(store, workspaceId);
  const draftIdx = current.tabs.findIndex(
    t => t.kind === "chat" && (t.id === draftKey || t.draftKey === draftKey),
  );

  if (destWorkspaceId !== workspaceId) {
    const draftTab = draftIdx >= 0 ? current.tabs[draftIdx] : undefined;
    const wasDraftActive = Boolean(
      draftTab && (current.activeTabId === draftTab.id || current.activeTabId === draftKey),
    );
    const afterRemoval = draftTab ? closeWorkspaceTab(store, workspaceId, draftTab.id) : store;
    const shouldActivateDest = opts?.activate ?? wasDraftActive;
    return openChatTab(afterRemoval, destWorkspaceId, threadId, title, {
      activate: shouldActivateDest,
      nodeId: safeNodeId,
    });
  }

  const alreadyHasThread = current.tabs.some(t => t.kind === "chat" && t.threadId === threadId);

  if (draftIdx === -1) {
    return openChatTab(store, workspaceId, threadId, title, opts);
  }

  let nextTabs: WorkspaceTab[];
  if (alreadyHasThread) {
    const existingThread = current.tabs.find(
      (t): t is WorkspaceChatTab => t.kind === "chat" && t.threadId === threadId,
    );
    const mergedTitle = title || existingThread?.title;
    const mergedNodeId = safeNodeId || existingThread?.nodeId;
    nextTabs = current.tabs
      .filter(t => !(t.kind === "chat" && t.threadId === threadId))
      .map(tab =>
        tab.kind === "chat" && (tab.id === draftKey || tab.draftKey === draftKey)
          ? {
              id: threadId,
              kind: "chat" as const,
              threadId,
              instanceId: allocateWorkspaceTabInstanceId(),
              ...(mergedNodeId ? { nodeId: mergedNodeId } : {}),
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
            instanceId: allocateWorkspaceTabInstanceId(),
            ...(safeNodeId ? { nodeId: safeNodeId } : {}),
            ...(title ? { title } : {}),
          }
        : tab,
    );
  }

  const nextActive =
    opts?.activate === true
      ? threadId
      : current.activeTabId === draftKey
        ? threadId
        : current.activeTabId;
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
  if (!isSafeWorkspaceKey(workspaceId) || !isSafeKey(ptyId)) return store;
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
    instanceId: allocateWorkspaceTabInstanceId(),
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

export type CloseOtherWorkspaceTabsOptions = {
  /** Exact snapshot of tab IDs targeted for closure; tabs opened after snapshot are preserved. */
  targetTabIds?: ReadonlySet<string>;
  /** Exact snapshot of tab instance keys targeted for closure; reopened same-ID tabs get a new instanceId and survive. */
  targetInstanceKeys?: ReadonlySet<string>;
  /** Exact instance key of the kept tab; if the kept tab was closed/reopened, do not treat the new instance as the old keep target. */
  keepInstanceKey?: string;
  /** Whether to activate keepTabId when current active tab was NOT removed (default: true). */
  activateKeepTab?: boolean;
};

export function closeOtherWorkspaceTabs(
  store: WorkspaceTabsStore,
  workspaceId: string,
  keepTabId: string,
  preserveTabIds?: ReadonlySet<string>,
  options?: CloseOtherWorkspaceTabsOptions,
): WorkspaceTabsStore {
  if (!isSafeWorkspaceKey(workspaceId)) return store;
  const current = getWorkspaceTabState(store, workspaceId);
  const matchesKept = (t: WorkspaceTab) =>
    t.id === keepTabId &&
    (!options?.keepInstanceKey || getWorkspaceTabInstanceKey(t) === options.keepInstanceKey);
  const kept = current.tabs.find(matchesKept);
  if (!kept) return store;
  const targetInstanceKeys = options?.targetInstanceKeys;
  const targetTabIds = options?.targetTabIds;
  const remaining = current.tabs.filter(t => {
    if (matchesKept(t)) return true;
    if (preserveTabIds?.has(t.id)) return true;
    if (targetInstanceKeys) {
      if (!targetInstanceKeys.has(getWorkspaceTabInstanceKey(t))) return true;
    } else if (targetTabIds && !targetTabIds.has(t.id)) {
      return true;
    }
    return false;
  });
  const currentActiveTab = current.tabs.find(t => t.id === current.activeTabId) ?? null;
  const removedActive = Boolean(
    currentActiveTab &&
    !remaining.some(t => getWorkspaceTabInstanceKey(t) === getWorkspaceTabInstanceKey(currentActiveTab)),
  );
  const shouldActivateKeep = options?.activateKeepTab ?? true;
  const nextActive = shouldActivateKeep || removedActive ? keepTabId : current.activeTabId;
  if (remaining.length === current.tabs.length && current.activeTabId === nextActive) return store;
  const next = cloneTabsStore(store);
  next[workspaceId] = {
    tabs: remaining,
    activeTabId: nextActive,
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

export function removeSessionFromAllWorkspaces(
  store: WorkspaceTabsStore,
  session: ThreadDeletedNotification | PtyRemovedNotification,
  localNodeId?: string,
  requirePtyOwner = false,
): WorkspaceTabsStore {
  let next = store;
  for (const [workspaceId, state] of Object.entries(store)) {
    for (const tab of state.tabs) {
      if ("pty_id" in session) {
        if (tab.kind !== "terminal" || tab.ptyId !== session.pty_id) continue;
        if ((tab.nodeId || requirePtyOwner) && tab.nodeId !== session.origin_node_id) continue;
      } else {
        if (tab.kind !== "chat" || tab.threadId !== session.thread_id) continue;
        const host = threadStorageNodeId(tab.threadId, localNodeId, tab.nodeId ?? session.origin_node_id);
        if (host !== session.origin_node_id) continue;
      }
      next = closeWorkspaceTab(next, workspaceId, tab.id);
    }
  }
  return next;
}
