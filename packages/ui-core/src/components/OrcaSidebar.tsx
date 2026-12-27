import { useMemo, useState, type MouseEvent, type ReactNode } from "react";
import type {
  BotGroupRecord,
  BotRecord,
  ProjectMount,
  ProjectSummary,
  PtySessionSummary,
  ThreadSummary,
} from "@hitch/protocol";
import { adapterDisplayName, adapterKey } from "../adapter";
import {
  IconAdapterMark,
  IconBellOff,
  IconBots,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconEye,
  IconFolder,
  IconFolderOpen,
  IconFolderPlus,
  IconHome,
  IconMessages,
  IconMoreHorizontal,
  IconPin,
  IconPlus,
  IconSearch,
  IconTerminal,
  IconUsers,
} from "../icons";
import { Button } from "../primitives";
import type { Device } from "../Settings";
import type { SidebarThreadItem } from "../Workbench";
import { ContextMenu, resolveTabColorHex, TAB_COLOR_SWATCHES, type ContextMenuEntry } from "./ContextMenu";

export type SidebarProjectGroup = {
  id: string;
  name: string;
  isHome: boolean;
  primaryPath?: string;
  primaryNodeId?: string;
  project?: ProjectSummary;
  items: SidebarThreadItem[];
};

export type SidebarBotFolder = {
  id: string;
  name: string;
  collapsed?: boolean;
  parentFolderId?: string | null;
};

export type OrcaSidebarPreferences = {
  botsExpanded?: boolean;
  pinnedBotIds?: string[];
  pinnedGroupIds?: string[];
  unreadBotIds?: string[];
  mutedBotIds?: string[];
  botFolders?: SidebarBotFolder[];
  botFolderMap?: Record<string, string>;
  pinnedThreadIds?: string[];
  unreadThreadIds?: string[];
  collapsedProjectIds?: string[];
  hiddenProjectIds?: string[];
  pinnedTerminalIds?: string[];
  terminalCustomTitles?: Record<string, string>;
  terminalColors?: Record<string, string>;
};

export const MAX_FOLDER_DEPTH = 12;

const VALID_SWATCH_IDS = new Set(TAB_COLOR_SWATCHES.map(s => s.id));
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_BOT_FOLDER_MAP_KEY = /^(bot|group):.+$/;

function safeGroupMembers(group: BotGroupRecord) {
  if (!Array.isArray(group.members)) return [];
  return group.members.filter(
    (m): m is BotGroupRecord["members"][number] =>
      Boolean(m) &&
      typeof m === "object" &&
      !Array.isArray(m) &&
      typeof m.member_id === "string" &&
      typeof m.member_kind === "string",
  );
}

function sanitizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function sanitizeStringRecord(
  value: unknown,
  allowValue?: (entryValue: string) => boolean,
  allowKey?: (entryKey: string) => boolean,
): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (allowKey && !allowKey(key)) continue;
    if (typeof entryValue !== "string") continue;
    if (allowValue && !allowValue(entryValue)) continue;
    out[key] = entryValue;
  }
  return out;
}

function sanitizeBotFolders(value: unknown): SidebarBotFolder[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const rawList: SidebarBotFolder[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
    const rawName = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!rawId || !rawName || FORBIDDEN_KEYS.has(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);
    const parentRaw =
      typeof rec.parentFolderId === "string" && rec.parentFolderId.trim() && !FORBIDDEN_KEYS.has(rec.parentFolderId.trim())
        ? rec.parentFolderId.trim()
        : null;
    rawList.push({
      id: rawId,
      name: rawName,
      collapsed: typeof rec.collapsed === "boolean" ? rec.collapsed : false,
      parentFolderId: parentRaw,
    });
  }

  // Validate parentFolderId existence, break cycles, and enforce MAX_FOLDER_DEPTH in O(N) iteratively
  const byId = new Map(rawList.map(f => [f.id, f]));
  for (const folder of rawList) {
    if (!folder.parentFolderId || !byId.has(folder.parentFolderId) || folder.parentFolderId === folder.id) {
      folder.parentFolderId = null;
    }
  }

  // 0/undefined = unvisited, 1 = visiting on current path, 2 = resolved
  const visitState = new Map<string, 1 | 2>();
  const depthById = new Map<string, number>();

  for (const folder of rawList) {
    if (visitState.get(folder.id) === 2) continue;

    const chain: SidebarBotFolder[] = [];
    let cur: SidebarBotFolder | undefined = folder;
    while (cur && !visitState.has(cur.id)) {
      visitState.set(cur.id, 1);
      chain.push(cur);
      cur = cur.parentFolderId ? byId.get(cur.parentFolderId) : undefined;
    }

    let parentDepth = -1;
    if (cur) {
      const curState = visitState.get(cur.id);
      if (curState === 1) {
        // Cycle detected: detach the deepest ancestor in chain from the cycle
        chain[chain.length - 1]!.parentFolderId = null;
        parentDepth = -1;
      } else if (curState === 2) {
        parentDepth = depthById.get(cur.id) ?? -1;
      }
    }

    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const node = chain[i]!;
      let nextDepth = parentDepth + 1;
      if (nextDepth >= MAX_FOLDER_DEPTH) {
        // Lift over-nested folder to top-level so nesting depth never exceeds MAX_FOLDER_DEPTH
        node.parentFolderId = null;
        nextDepth = 0;
      }
      depthById.set(node.id, nextDepth);
      visitState.set(node.id, 2);
      parentDepth = nextDepth;
    }
  }
  return rawList;
}

export function isDescendantBotFolder(
  folders: readonly SidebarBotFolder[],
  candidateId: string,
  ancestorId: string,
): boolean {
  if (candidateId === ancestorId) return true;
  const byId = new Map(folders.map(f => [f.id, f]));
  const visited = new Set<string>();
  let cur: string | null | undefined = candidateId;
  while (cur) {
    if (cur === ancestorId) return true;
    if (visited.has(cur)) return false;
    visited.add(cur);
    cur = byId.get(cur)?.parentFolderId ?? null;
  }
  return false;
}

export function canMoveBotFolderToParent(
  folders: readonly SidebarBotFolder[],
  folderId: string,
  targetParentId: string | null,
): boolean {
  if (!targetParentId) return true;
  if (folderId === targetParentId) return false;
  return !isDescendantBotFolder(folders, targetParentId, folderId);
}

export function deleteBotFolderReparenting(
  prefs: OrcaSidebarPreferences,
  folderId: string,
): OrcaSidebarPreferences {
  const safe = sanitizeOrcaSidebarPreferences(prefs);
  const folders = safe.botFolders ?? [];
  const target = folders.find(f => f.id === folderId);
  if (!target) return safe;
  const fallbackParent = target.parentFolderId ?? null;

  const nextFolders = folders
    .filter(f => f.id !== folderId)
    .map(f => (f.parentFolderId === folderId ? { ...f, parentFolderId: fallbackParent } : f));

  const nextMap: Record<string, string> = {};
  for (const [key, mappedFolderId] of Object.entries(safe.botFolderMap ?? {})) {
    if (mappedFolderId === folderId) {
      if (fallbackParent) nextMap[key] = fallbackParent;
    } else {
      nextMap[key] = mappedFolderId;
    }
  }

  return sanitizeOrcaSidebarPreferences({
    ...safe,
    botFolders: nextFolders,
    botFolderMap: nextMap,
  });
}

export function sanitizeOrcaSidebarPreferences(raw: unknown): OrcaSidebarPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: OrcaSidebarPreferences = {};
  if (typeof obj.botsExpanded === "boolean") out.botsExpanded = obj.botsExpanded;
  const pinnedBotIds = sanitizeStringArray(obj.pinnedBotIds);
  if (pinnedBotIds !== undefined) out.pinnedBotIds = pinnedBotIds;
  const pinnedGroupIds = sanitizeStringArray(obj.pinnedGroupIds);
  if (pinnedGroupIds !== undefined) out.pinnedGroupIds = pinnedGroupIds;
  const unreadBotIds = sanitizeStringArray(obj.unreadBotIds);
  if (unreadBotIds !== undefined) out.unreadBotIds = unreadBotIds;
  const mutedBotIds = sanitizeStringArray(obj.mutedBotIds);
  if (mutedBotIds !== undefined) out.mutedBotIds = mutedBotIds;
  const botFolders = sanitizeBotFolders(obj.botFolders);
  if (botFolders !== undefined) out.botFolders = botFolders;
  const validFolderIds = new Set((botFolders ?? []).map(f => f.id));
  const botFolderMap = sanitizeStringRecord(
    obj.botFolderMap,
    folderId => validFolderIds.has(folderId),
    key => VALID_BOT_FOLDER_MAP_KEY.test(key),
  );
  if (botFolderMap !== undefined) out.botFolderMap = botFolderMap;
  const pinnedThreadIds = sanitizeStringArray(obj.pinnedThreadIds);
  if (pinnedThreadIds !== undefined) out.pinnedThreadIds = pinnedThreadIds;
  const unreadThreadIds = sanitizeStringArray(obj.unreadThreadIds);
  if (unreadThreadIds !== undefined) out.unreadThreadIds = unreadThreadIds;
  const collapsedProjectIds = sanitizeStringArray(obj.collapsedProjectIds);
  if (collapsedProjectIds !== undefined) out.collapsedProjectIds = collapsedProjectIds;
  const hiddenProjectIds = sanitizeStringArray(obj.hiddenProjectIds);
  if (hiddenProjectIds !== undefined) out.hiddenProjectIds = hiddenProjectIds;
  const pinnedTerminalIds = sanitizeStringArray(obj.pinnedTerminalIds);
  if (pinnedTerminalIds !== undefined) out.pinnedTerminalIds = pinnedTerminalIds;
  const terminalCustomTitles = sanitizeStringRecord(obj.terminalCustomTitles);
  if (terminalCustomTitles !== undefined) out.terminalCustomTitles = terminalCustomTitles;
  const terminalColors = sanitizeStringRecord(obj.terminalColors, v => VALID_SWATCH_IDS.has(v));
  if (terminalColors !== undefined) out.terminalColors = terminalColors;
  return out;
}

export type OrcaSidebarProps = {
  bots: BotRecord[];
  groups?: BotGroupRecord[];
  selectedGroupId?: string;
  onOpenGroup?: (id: string) => void;
  onCreateGroup?: (folderId?: string | null) => void;
  onCreateBotFolder?: (parentFolderId?: string | null) => void;
  onToggleBotFolderCollapsed?: (folderId: string) => void;
  onBotFolderContextMenu?: (folder: SidebarBotFolder, event: MouseEvent) => void;
  onGroupContextMenu?: (group: BotGroupRecord, event: MouseEvent) => void;
  projects: ProjectSummary[];
  mounts: ProjectMount[];
  threads: SidebarThreadItem[];
  terminals: PtySessionSummary[];
  onlineDevices: Device[];
  localNodeId?: string;
  selectedId: string;
  busy: boolean;
  shortcutLabel: string;
  preferences?: OrcaSidebarPreferences;
  searchQuery?: string;
  onSearchQueryChange?: (query: string) => void;
  nowMs?: number;
  onBotsExpandedChange?: (expanded: boolean) => void;
  onToggleProjectCollapsed?: (projectId: string) => void;
  onRestoreHiddenProjects?: () => void;
  onOpenCommandPalette: () => void;
  onNewChat: (project?: SidebarProjectGroup) => void;
  onNewProject?: () => void;
  onOpenBot: (bot: BotRecord) => void;
  onCreateBot: () => void;
  onSelectThread: (thread: ThreadSummary) => void;
  onSelectTerminal: (pty: PtySessionSummary) => void;
  onCloseTerminal: (pty: PtySessionSummary) => void;
  onOpenDeviceTerminal: (nodeId: string) => void;
  onBotContextMenu?: (bot: BotRecord, event: MouseEvent) => void;
  onProjectContextMenu?: (group: SidebarProjectGroup, event: MouseEvent) => void;
  onThreadContextMenu?: (item: SidebarThreadItem, event: MouseEvent) => void;
  onTerminalContextMenu?: (pty: PtySessionSummary, event: MouseEvent) => void;
};

const AVATAR_TONES = [
  "avatar-tone-cobalt",
  "avatar-tone-teal",
  "avatar-tone-amber",
  "avatar-tone-violet",
  "avatar-tone-slate",
] as const;

function itemAvatarTone(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length]!;
}

function itemInitial(name: string, fallback = "B"): string {
  const trimmed = name.trim();
  if (!trimmed) return fallback;
  return Array.from(trimmed)[0]!.toUpperCase();
}

function normalizePath(path?: string | null): string {
  if (!path) return "";
  return path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

export function formatCompactRelativeTime(timestampMs?: number, nowMs: number = Date.now()): string {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  const diff = Math.max(0, nowMs - timestampMs);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}小时`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)}天`;
  const d = new Date(timestampMs);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

type UnifiedBotItem =
  | { kind: "bot"; key: string; id: string; name: string; pinned: boolean; awake: boolean; bot: BotRecord }
  | { kind: "group"; key: string; id: string; name: string; pinned: boolean; awake: boolean; group: BotGroupRecord };

function sortUnifiedItems(list: UnifiedBotItem[]): UnifiedBotItem[] {
  return list.toSorted((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.awake !== b.awake) return a.awake ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export function OrcaSidebar({
  bots,
  groups,
  selectedGroupId,
  onOpenGroup,
  onCreateGroup,
  onCreateBotFolder,
  onToggleBotFolderCollapsed,
  onBotFolderContextMenu,
  onGroupContextMenu,
  projects,
  mounts,
  threads,
  terminals,
  onlineDevices,
  localNodeId,
  selectedId,
  busy,
  shortcutLabel,
  preferences,
  searchQuery: controlledSearchQuery,
  onSearchQueryChange,
  nowMs,
  onBotsExpandedChange,
  onToggleProjectCollapsed,
  onRestoreHiddenProjects,
  onOpenCommandPalette,
  onNewChat,
  onNewProject,
  onOpenBot,
  onCreateBot,
  onSelectThread,
  onSelectTerminal,
  onCloseTerminal,
  onOpenDeviceTerminal,
  onBotContextMenu,
  onProjectContextMenu,
  onThreadContextMenu,
  onTerminalContextMenu,
}: OrcaSidebarProps) {
  const [internalBotsExpanded, setInternalBotsExpanded] = useState(false);
  const [internalCollapsedProjects, setInternalCollapsedProjects] = useState<Record<string, boolean>>({});
  const [internalCollapsedBotFolders, setInternalCollapsedBotFolders] = useState<Record<string, boolean>>({});
  const [internalSearchQuery, setInternalSearchQuery] = useState("");
  const [addMenuPos, setAddMenuPos] = useState<{ x: number; y: number } | null>(null);
  const searchQuery = controlledSearchQuery ?? internalSearchQuery;
  function updateSearchQuery(next: string) {
    if (onSearchQueryChange) onSearchQueryChange(next);
    else setInternalSearchQuery(next);
  }

  const safePrefs = useMemo(() => sanitizeOrcaSidebarPreferences(preferences), [preferences]);
  const botsExpanded = safePrefs.botsExpanded ?? internalBotsExpanded;
  function toggleBotsExpanded() {
    const next = !botsExpanded;
    if (onBotsExpandedChange) onBotsExpandedChange(next);
    else setInternalBotsExpanded(next);
  }

  const pinnedBotSet = useMemo(() => new Set(safePrefs.pinnedBotIds ?? []), [safePrefs.pinnedBotIds]);
  const pinnedGroupSet = useMemo(() => new Set(safePrefs.pinnedGroupIds ?? []), [safePrefs.pinnedGroupIds]);
  const unreadBotSet = useMemo(() => new Set(safePrefs.unreadBotIds ?? []), [safePrefs.unreadBotIds]);
  const mutedBotSet = useMemo(() => new Set(safePrefs.mutedBotIds ?? []), [safePrefs.mutedBotIds]);
  const pinnedThreadSet = useMemo(() => new Set(safePrefs.pinnedThreadIds ?? []), [safePrefs.pinnedThreadIds]);
  const unreadThreadSet = useMemo(() => new Set(safePrefs.unreadThreadIds ?? []), [safePrefs.unreadThreadIds]);
  const hiddenProjectSet = useMemo(() => new Set(safePrefs.hiddenProjectIds ?? []), [safePrefs.hiddenProjectIds]);
  const pinnedTerminalSet = useMemo(() => new Set(safePrefs.pinnedTerminalIds ?? []), [safePrefs.pinnedTerminalIds]);
  const collapsedProjectSet = useMemo(
    () => new Set(safePrefs.collapsedProjectIds ?? []),
    [safePrefs.collapsedProjectIds],
  );
  const botFolders = safePrefs.botFolders ?? [];
  const botFolderMap = safePrefs.botFolderMap ?? {};

  function isProjectCollapsed(projectId: string): boolean {
    if (safePrefs.collapsedProjectIds) return collapsedProjectSet.has(projectId);
    return Boolean(internalCollapsedProjects[projectId]);
  }

  function handleToggleProject(projectId: string) {
    if (onToggleProjectCollapsed) onToggleProjectCollapsed(projectId);
    else setInternalCollapsedProjects(cur => ({ ...cur, [projectId]: !cur[projectId] }));
  }

  function isBotFolderCollapsed(folder: SidebarBotFolder): boolean {
    if (onToggleBotFolderCollapsed) return Boolean(folder.collapsed);
    return internalCollapsedBotFolders[folder.id] ?? Boolean(folder.collapsed);
  }

  function handleToggleBotFolder(folder: SidebarBotFolder) {
    if (onToggleBotFolderCollapsed) onToggleBotFolderCollapsed(folder.id);
    else setInternalCollapsedBotFolders(cur => ({ ...cur, [folder.id]: !isBotFolderCollapsed(folder) }));
  }

  const deviceNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of onlineDevices) map.set(d.id, d.name);
    return map;
  }, [onlineDevices]);

  const botNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of bots) map.set(b.bot_id, b.name);
    return map;
  }, [bots]);

  const unifiedBotItems = useMemo<UnifiedBotItem[]>(() => {
    const botItems: UnifiedBotItem[] = bots
      .filter(b => !b.deleted)
      .map(bot => ({
        kind: "bot",
        key: `bot:${bot.bot_id}`,
        id: bot.bot_id,
        name: bot.name,
        pinned: pinnedBotSet.has(bot.bot_id),
        awake: bot.sleep_status === "awake",
        bot,
      }));
    const groupItems: UnifiedBotItem[] = (groups ?? [])
      .filter(g => !g.deleted)
      .map(group => ({
        kind: "group",
        key: `group:${group.group_id}`,
        id: group.group_id,
        name: typeof group.name === "string" ? group.name : "",
        pinned: pinnedGroupSet.has(group.group_id),
        awake: false,
        group,
      }));
    return sortUnifiedItems([...botItems, ...groupItems]);
  }, [bots, groups, pinnedBotSet, pinnedGroupSet]);

  const { topLevelItems, itemsByFolder, childFoldersByParent, recursiveItemCountByFolder } = useMemo(() => {
    const validFolderIds = new Set(botFolders.map(f => f.id));
    const topItems: UnifiedBotItem[] = [];
    const byFolder = new Map<string, UnifiedBotItem[]>();
    const childrenByParent = new Map<string | null, SidebarBotFolder[]>();

    for (const folder of botFolders) {
      byFolder.set(folder.id, []);
      const parentKey = folder.parentFolderId && validFolderIds.has(folder.parentFolderId) ? folder.parentFolderId : null;
      const siblings = childrenByParent.get(parentKey) ?? [];
      siblings.push(folder);
      childrenByParent.set(parentKey, siblings);
    }

    for (const item of unifiedBotItems) {
      const assigned = botFolderMap[item.key];
      if (assigned && validFolderIds.has(assigned)) {
        byFolder.get(assigned)!.push(item);
      } else {
        topItems.push(item);
      }
    }

    // Iterative post-order traversal to compute descendant item counts without recursion
    const countCache = new Map<string, number>();
    const counted = new Set<string>();
    const postOrderStack: Array<{ folderId: string; expanded: boolean }> = [];
    for (const folder of botFolders) {
      if (countCache.has(folder.id)) continue;
      postOrderStack.push({ folderId: folder.id, expanded: false });
      while (postOrderStack.length > 0) {
        const frame = postOrderStack.pop()!;
        if (countCache.has(frame.folderId)) continue;
        if (!frame.expanded) {
          if (counted.has(frame.folderId)) continue;
          counted.add(frame.folderId);
          postOrderStack.push({ folderId: frame.folderId, expanded: true });
          const children = childrenByParent.get(frame.folderId) ?? [];
          for (let i = children.length - 1; i >= 0; i -= 1) {
            const child = children[i]!;
            if (!countCache.has(child.id) && !counted.has(child.id)) {
              postOrderStack.push({ folderId: child.id, expanded: false });
            }
          }
        } else {
          let total = byFolder.get(frame.folderId)?.length ?? 0;
          for (const child of childrenByParent.get(frame.folderId) ?? []) {
            total += countCache.get(child.id) ?? 0;
          }
          countCache.set(frame.folderId, total);
        }
      }
    }

    return {
      topLevelItems: topItems,
      itemsByFolder: byFolder,
      childFoldersByParent: childrenByParent,
      recursiveItemCountByFolder: countCache,
    };
  }, [botFolders, botFolderMap, unifiedBotItems]);

  const botsAddMenuItems = useMemo<ContextMenuEntry[]>(() => {
    const entries: ContextMenuEntry[] = [
      {
        type: "item",
        id: "bots-add-bot",
        label: "新建 Bot",
        icon: <IconBots size={14} />,
        onSelect: () => onCreateBot(),
      },
    ];
    if (onCreateGroup) {
      entries.push({
        type: "item",
        id: "bots-add-group",
        label: "新建群聊",
        icon: <IconMessages size={14} />,
        onSelect: () => onCreateGroup(null),
      });
    }
    if (onCreateBotFolder) {
      entries.push({
        type: "item",
        id: "bots-add-folder",
        label: "新建文件夹",
        icon: <IconFolderPlus size={14} />,
        onSelect: () => onCreateBotFolder(null),
      });
    }
    return entries;
  }, [onCreateBot, onCreateGroup, onCreateBotFolder]);

  function openBotsAddMenu(event: MouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    if (botsAddMenuItems.length === 1) {
      onCreateBot();
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    setAddMenuPos({ x: rect.left, y: rect.bottom + 4 });
  }

  function groupAvatarLabels(group: BotGroupRecord): [string, string] {
    const safeName = typeof group.name === "string" ? group.name : "";
    const memberNames = safeGroupMembers(group)
      .map(m => (m.member_kind === "bot" ? botNameMap.get(m.member_id) : undefined))
      .filter((name): name is string => Boolean(name && name.trim()));
    if (memberNames.length >= 2) {
      return [itemInitial(memberNames[0]!, "G"), itemInitial(memberNames[1]!, "B")];
    }
    if (memberNames.length === 1) {
      return [itemInitial(memberNames[0]!, "B"), itemInitial(safeName, "G")];
    }
    const chars = Array.from(safeName.trim());
    return [chars[0]?.toUpperCase() || "G", chars[1]?.toUpperCase() || "C"];
  }

  function renderGroupAvatar(group: BotGroupRecord, size: "chip" | "row") {
    const [first, second] = groupAvatarLabels(group);
    const toneA = itemAvatarTone(group.group_id);
    const toneB = itemAvatarTone(group.group_id + ":b");
    const memberCount = safeGroupMembers(group).length;
    if (size === "chip") {
      return (
        <span className="orca-group-avatar-chip-stack" aria-hidden="true">
          <span className={`orca-group-mini-badge is-back ${toneB}`}>{second}</span>
          <span className={`orca-group-mini-badge is-front ${toneA}`}>{first}</span>
        </span>
      );
    }
    return (
      <span className="orca-group-avatar-stack" aria-hidden="true">
        <span className={`orca-group-avatar-layer is-back ${toneB}`}>{second}</span>
        <span className={`orca-group-avatar-layer is-front ${toneA}`}>
          {memberCount > 0 ? first : <IconUsers size={11} />}
        </span>
      </span>
    );
  }

  function renderUnifiedItemRow(item: UnifiedBotItem, depth: number): ReactNode {
    const indentStyle = depth > 0 ? { paddingLeft: `${8 + depth * 14}px` } : undefined;
    if (item.kind === "bot") {
      const { bot } = item;
      const awake = bot.sleep_status === "awake";
      const pinned = pinnedBotSet.has(bot.bot_id);
      const unread = unreadBotSet.has(bot.bot_id);
      const muted = mutedBotSet.has(bot.bot_id);
      return (
        <button
          key={item.key}
          type="button"
          className="orca-bot-row"
          style={indentStyle}
          onClick={() => onOpenBot(bot)}
          onContextMenu={e => onBotContextMenu?.(bot, e)}
        >
          <span className={`orca-bot-avatar-lg ${itemAvatarTone(bot.bot_id)}${awake ? " is-awake" : ""}`}>
            {itemInitial(bot.name)}
            {awake && <i className="orca-bot-ring-dot" aria-hidden="true" />}
          </span>
          <span className="orca-bot-row-body">
            <span className="orca-bot-row-top">
              <span className="orca-bot-name truncate">{bot.name}</span>
              {pinned && <IconPin size={11.5} className="orca-pin-icon" />}
              {muted && <IconBellOff size={11.5} className="orca-muted-icon" />}
              {unread && <span className="orca-unread-inline" aria-label="未读" />}
            </span>
            <span className="orca-bot-status truncate">
              {awake ? "工作中" : "空闲"}
            </span>
          </span>
        </button>
      );
    }

    const { group } = item;
    const pinned = pinnedGroupSet.has(group.group_id);
    const memberCount = safeGroupMembers(group).length;
    const safeDesc = typeof group.description === "string" ? group.description.trim() : "";
    const preview = safeDesc
      ? `${memberCount} 成员 · ${safeDesc}`
      : `${memberCount} 位成员`;

    return (
      <button
        key={item.key}
        type="button"
        className="orca-bot-row orca-group-row"
        style={indentStyle}
        aria-current={selectedGroupId === group.group_id ? "page" : undefined}
        onClick={() => onOpenGroup?.(group.group_id)}
        onContextMenu={e => onGroupContextMenu?.(group, e)}
      >
        {renderGroupAvatar(group, "row")}
        <span className="orca-bot-row-body">
          <span className="orca-bot-row-top">
            <span className="orca-bot-name truncate">{group.name}</span>
            {pinned && <IconPin size={11.5} className="orca-pin-icon" />}
          </span>
          <span className="orca-bot-status truncate">{preview}</span>
        </span>
      </button>
    );
  }

  function renderBotFolderTree(roots: readonly SidebarBotFolder[]): ReactNode[] {
    type Frame = { folder: SidebarBotFolder; depth: number; expanded: boolean };
    const stack: Frame[] = [];
    const visited = new Set<string>();
    const renderedById = new Map<string, ReactNode>();

    for (let i = roots.length - 1; i >= 0; i -= 1) {
      stack.push({ folder: roots[i]!, depth: 0, expanded: false });
    }

    while (stack.length > 0) {
      const frame = stack.pop()!;
      const { folder, depth, expanded } = frame;
      if (!expanded) {
        if (visited.has(folder.id)) continue;
        visited.add(folder.id);
        const collapsed = isBotFolderCollapsed(folder);
        stack.push({ folder, depth, expanded: true });
        if (!collapsed) {
          const children = childFoldersByParent.get(folder.id) ?? [];
          for (let i = children.length - 1; i >= 0; i -= 1) {
            const child = children[i]!;
            if (!visited.has(child.id)) {
              stack.push({ folder: child, depth: depth + 1, expanded: false });
            }
          }
        }
      } else {
        const collapsed = isBotFolderCollapsed(folder);
        const childFolders = childFoldersByParent.get(folder.id) ?? [];
        const folderItems = itemsByFolder.get(folder.id) ?? [];
        const totalCount = recursiveItemCountByFolder.get(folder.id) ?? 0;
        const indentStyle = depth > 0 ? { paddingLeft: `${6 + depth * 14}px` } : undefined;
        const isEmpty = childFolders.length === 0 && folderItems.length === 0;

        renderedById.set(
          folder.id,
          <div key={folder.id} className="orca-bot-folder-node" data-folder-id={folder.id}>
            <button
              type="button"
              className="orca-bot-folder-row"
              style={indentStyle}
              aria-expanded={!collapsed}
              aria-label={collapsed ? `展开文件夹 ${folder.name}` : `折叠文件夹 ${folder.name}`}
              onClick={() => handleToggleBotFolder(folder)}
              onContextMenu={e => onBotFolderContextMenu?.(folder, e)}
            >
              <span className="orca-bot-folder-chevron">
                {collapsed ? <IconChevronRight size={12.5} /> : <IconChevronDown size={12.5} />}
              </span>
              {collapsed ? (
                <IconFolder size={14} className="orca-bot-folder-icon" />
              ) : (
                <IconFolderOpen size={14} className="orca-bot-folder-icon" />
              )}
              <span className="orca-bot-folder-name truncate">{folder.name}</span>
              <span className="orca-bot-folder-count tabular">{`${totalCount} 项`}</span>
            </button>
            {!collapsed && (
              <div className="orca-bot-folder-children">
                {childFolders.map(child => renderedById.get(child.id))}
                {folderItems.map(item => renderUnifiedItemRow(item, depth + 1))}
                {isEmpty && (
                  <p
                    className="orca-bot-folder-empty"
                    style={{ paddingLeft: `${26 + depth * 14}px` }}
                  >
                    文件夹为空
                  </p>
                )}
              </div>
            )}
          </div>,
        );
      }
    }

    return roots.map(root => renderedById.get(root.id));
  }

  const rootFolders = childFoldersByParent.get(null) ?? [];

  const { visibleGroups, hiddenCount } = useMemo(() => {
    const activeMounts = mounts.filter(m => !m.deleted);
    const mountsByProject = new Map<string, ProjectMount[]>();
    for (const m of activeMounts) {
      const list = mountsByProject.get(m.project_id) ?? [];
      list.push(m);
      mountsByProject.set(m.project_id, list);
    }

    const projectBuckets = new Map<string, SidebarThreadItem[]>();
    for (const p of projects) projectBuckets.set(p.project_id, []);
    const homeItems: SidebarThreadItem[] = [];

    const normalizedQuery = searchQuery.trim().toLowerCase();
    const filteredThreads = normalizedQuery
      ? threads.filter(
          item =>
            item.title.toLowerCase().includes(normalizedQuery) ||
            item.thread.thread_id.toLowerCase().includes(normalizedQuery) ||
            (item.thread.workspace_path?.toLowerCase().includes(normalizedQuery) ?? false),
        )
      : threads;

    for (const item of filteredThreads) {
      const explicitProjectId = item.thread.project_id;
      if (explicitProjectId && projectBuckets.has(explicitProjectId)) {
        projectBuckets.get(explicitProjectId)!.push(item);
        continue;
      }
      const threadPath = normalizePath(item.thread.workspace_path);
      let matchedProjectId: string | undefined;
      if (threadPath) {
        let bestLen = -1;
        for (const m of activeMounts) {
          const mp = normalizePath(m.local_path);
          if (!mp || !projectBuckets.has(m.project_id)) continue;
          if (threadPath === mp || threadPath.startsWith(mp + "/")) {
            if (mp.length > bestLen) {
              bestLen = mp.length;
              matchedProjectId = m.project_id;
            }
          }
        }
      }
      if (matchedProjectId) {
        projectBuckets.get(matchedProjectId)!.push(item);
      } else {
        homeItems.push(item);
      }
    }

    const sortSessions = (list: SidebarThreadItem[]) =>
      list.toSorted((a, b) => {
        const aPin = pinnedThreadSet.has(a.thread.thread_id) ? 1 : 0;
        const bPin = pinnedThreadSet.has(b.thread.thread_id) ? 1 : 0;
        if (aPin !== bPin) return bPin - aPin;
        const aTs = a.thread.updated_at_ms || a.thread.created_at_ms || 0;
        const bTs = b.thread.updated_at_ms || b.thread.created_at_ms || 0;
        return bTs - aTs;
      });

    const allGroups: SidebarProjectGroup[] = [
      {
        id: "home",
        name: "Home",
        isHome: true,
        items: sortSessions(homeItems),
      },
      ...projects.map(p => {
        const pMounts = mountsByProject.get(p.project_id) ?? [];
        const preferredMount =
          pMounts.find(m => m.node_id === localNodeId && m.role === "primary-dev") ??
          pMounts.find(m => m.node_id === localNodeId) ??
          pMounts.find(m => m.role === "primary-dev") ??
          pMounts[0];
        return {
          id: p.project_id,
          name: p.name,
          isHome: false,
          primaryPath: preferredMount?.local_path,
          primaryNodeId: preferredMount?.node_id,
          project: p,
          items: sortSessions(projectBuckets.get(p.project_id) ?? []),
        };
      }),
    ];

    const visible: SidebarProjectGroup[] = [];
    let hidden = 0;
    for (const g of allGroups) {
      if (!g.isHome && hiddenProjectSet.has(g.id)) {
        hidden += 1;
      } else {
        visible.push(g);
      }
    }
    return { visibleGroups: visible, hiddenCount: hidden };
  }, [projects, mounts, threads, localNodeId, pinnedThreadSet, hiddenProjectSet, searchQuery]);

  const sortedTerminals = useMemo(() => {
    return terminals.toSorted((a, b) => {
      const aPin = pinnedTerminalSet.has(a.pty_id) ? 1 : 0;
      const bPin = pinnedTerminalSet.has(b.pty_id) ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      if (a.running !== b.running) return a.running ? -1 : 1;
      return 0;
    });
  }, [terminals, pinnedTerminalSet]);

  return (
    <div className="orca-sidebar">
      {/* Top compact search bar + quick new chat */}
      <div className="orca-sidebar-top">
        <div className="orca-search-box">
          <IconSearch size={14} className="orca-search-icon" />
          <input
            type="text"
            className="orca-search-input"
            aria-label="筛选对话"
            placeholder="搜索"
            value={searchQuery}
            onChange={e => updateSearchQuery(e.target.value)}
          />
          {searchQuery ? (
            <button
              type="button"
              className="orca-search-clear sidebar-filter-clear"
              aria-label="清空筛选"
              onClick={() => updateSearchQuery("")}
            >
              <IconClose size={12} />
            </button>
          ) : (
            <button
              type="button"
              className="orca-search-kbd-btn"
              aria-label="打开命令面板"
              title={`打开命令面板 (${shortcutLabel})`}
              onClick={onOpenCommandPalette}
            >
              <kbd>{shortcutLabel}</kbd>
            </button>
          )}
        </div>
        <Button
          className="orca-new-chat-btn"
          aria-label="新建对话"
          title="新建对话"
          disabled={busy}
          onClick={() => onNewChat()}
        >
          <IconPlus size={15} />
        </Button>
      </div>

      {/* Layer 1: Unified Bots section (Bots + peer Group Chats + nested custom Folders) */}
      <section
        className="orca-bots-section"
        aria-label="Bots 列表"
        data-bots-expanded={botsExpanded ? "true" : "false"}
      >
        <div className="orca-bots-header">
          <button
            type="button"
            className="orca-bots-toggle"
            aria-label={botsExpanded ? "折叠 Bots" : "展开 Bots"}
            aria-expanded={botsExpanded}
            onClick={toggleBotsExpanded}
          >
            <span>Bots</span>
            {botsExpanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          </button>

          {!botsExpanded && (
            <div className="orca-bots-avatar-strip">
              {unifiedBotItems.length > 0 ? (
                unifiedBotItems.slice(0, 7).map(item => {
                  if (item.kind === "bot") {
                    const { bot } = item;
                    const awake = bot.sleep_status === "awake";
                    const unread = unreadBotSet.has(bot.bot_id);
                    return (
                      <button
                        key={item.key}
                        type="button"
                        className={`orca-bot-avatar-chip ${itemAvatarTone(bot.bot_id)}${awake ? " is-awake" : ""}`}
                        aria-label={`打开 Bot ${bot.name}`}
                        title={`${bot.name} · ${awake ? "工作中" : "空闲"}`}
                        onClick={() => onOpenBot(bot)}
                        onContextMenu={e => onBotContextMenu?.(bot, e)}
                      >
                        <span>{itemInitial(bot.name)}</span>
                        {awake && <i className="orca-bot-ring-dot" aria-hidden="true" />}
                        {unread && <i className="orca-unread-dot" aria-hidden="true" />}
                      </button>
                    );
                  }
                  const { group } = item;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={`orca-bot-avatar-chip orca-group-avatar-chip${selectedGroupId === group.group_id ? " is-selected" : ""}`}
                      aria-label={`打开群聊 ${group.name}`}
                      title={`${group.name} · ${safeGroupMembers(group).length} 位成员`}
                      onClick={() => onOpenGroup?.(group.group_id)}
                      onContextMenu={e => onGroupContextMenu?.(group, e)}
                    >
                      {renderGroupAvatar(group, "chip")}
                    </button>
                  );
                })
              ) : (
                <button
                  type="button"
                  className="orca-bots-empty-btn"
                  aria-label="新建 Bot"
                  onClick={onCreateBot}
                >
                  <IconPlus size={13} />
                  <span>创建 Bot</span>
                </button>
              )}
            </div>
          )}

          <div className="orca-bots-header-actions">
            <Button
              className="orca-icon-action orca-bots-add-btn"
              aria-label={botsAddMenuItems.length > 1 ? "新建 Bot、群聊或文件夹" : "新建 Bot"}
              title={botsAddMenuItems.length > 1 ? "新建 Bot、群聊或文件夹" : "新建 Bot"}
              aria-haspopup={botsAddMenuItems.length > 1 ? "menu" : undefined}
              aria-expanded={addMenuPos ? true : undefined}
              onClick={openBotsAddMenu}
            >
              <IconPlus size={14} />
            </Button>
          </div>
        </div>

        <ContextMenu
          open={Boolean(addMenuPos)}
          x={addMenuPos?.x ?? 0}
          y={addMenuPos?.y ?? 0}
          items={botsAddMenuItems}
          ariaLabel="Bots 新建菜单"
          onClose={() => setAddMenuPos(null)}
        />

        {botsExpanded && (
          <div className="orca-bots-list">
            {topLevelItems.length === 0 && rootFolders.length === 0 ? (
              <p className="orca-empty-hint">暂无常驻 Bot 或群聊</p>
            ) : (
              <>
                {topLevelItems.map(item => renderUnifiedItemRow(item, 0))}
                {renderBotFolderTree(rootFolders)}
              </>
            )}
          </div>
        )}
      </section>

      <div className="orca-sidebar-divider" />

      {/* Layer 2 & 3: Projects header + Project groups with nested Sessions */}
      <div className="orca-projects-scroll">
        <div className="orca-section-bar">
          <span className="orca-section-title">项目</span>
          <Button
            className="orca-icon-action"
            aria-label="新建项目"
            title="新建或管理项目"
            onClick={() => (onNewProject ? onNewProject() : onNewChat())}
          >
            <IconPlus size={14} />
          </Button>
        </div>

        <div className="orca-projects-list">
          {visibleGroups.map(group => {
            const collapsed = isProjectCollapsed(group.id);
            return (
              <section
                key={group.id}
                className="orca-project-group"
                aria-label={`项目 ${group.name}`}
              >
                <div
                  className="orca-project-header"
                  onContextMenu={e => onProjectContextMenu?.(group, e)}
                >
                  <button
                    type="button"
                    className="orca-project-toggle"
                    aria-expanded={!collapsed}
                    onClick={() => handleToggleProject(group.id)}
                  >
                    {group.isHome ? (
                      <IconHome size={15} className="orca-project-icon" />
                    ) : (
                      <IconFolder size={15} className="orca-project-icon" />
                    )}
                    <span className="orca-project-name truncate">{group.name}</span>
                  </button>
                  <div className="orca-project-actions">
                    <button
                      type="button"
                      className="orca-project-action-btn"
                      aria-label={collapsed ? `展开 ${group.name}` : `折叠 ${group.name}`}
                      title={collapsed ? "展开分组" : "折叠分组"}
                      onClick={() => handleToggleProject(group.id)}
                    >
                      {collapsed ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}
                    </button>
                    {onProjectContextMenu && (
                      <button
                        type="button"
                        className="orca-project-action-btn"
                        aria-label={`${group.name} 更多操作`}
                        title="项目菜单"
                        onClick={e => {
                          e.stopPropagation();
                          onProjectContextMenu(group, e);
                        }}
                      >
                        <IconMoreHorizontal size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="orca-project-action-btn orca-project-new-chat-btn"
                      aria-label={`在 ${group.name} 新建对话`}
                      title="在此项目新建对话"
                      disabled={busy}
                      onClick={() => {
                        onNewChat(group);
                      }}
                    >
                      <IconPlus size={13} />
                    </button>
                  </div>
                </div>

                {!collapsed && (
                  <div className="orca-project-sessions">
                    {group.items.length === 0 ? (
                      <p className="orca-project-empty">暂无对话</p>
                    ) : (
                      group.items.map(item => {
                        const { thread, title, status } = item;
                        const selected = thread.thread_id === selectedId;
                        const pinned = pinnedThreadSet.has(thread.thread_id);
                        const unread = unreadThreadSet.has(thread.thread_id);
                        const relTime = formatCompactRelativeTime(
                          thread.updated_at_ms || thread.created_at_ms,
                          nowMs,
                        );
                        const isRemote = Boolean(localNodeId && thread.origin_node_id !== localNodeId);
                        const remoteName = isRemote
                          ? deviceNameMap.get(thread.origin_node_id) ?? thread.origin_node_id
                          : undefined;
                        const dotClass =
                          status === "running"
                            ? "status-dot running"
                            : status === "awaiting_permission"
                              ? "status-dot warn"
                              : status === "failed"
                                ? "status-dot danger"
                                : "";

                        return (
                          <div
                            key={thread.thread_id}
                            className={`orca-session-row${selected ? " is-selected" : ""}`}
                            onContextMenu={e => onThreadContextMenu?.(item, e)}
                          >
                            <Button
                              className="thread orca-session-btn"
                              aria-label={title}
                              aria-pressed={selected}
                              disabled={busy}
                              onClick={() => onSelectThread(thread)}
                            >
                              <span className="orca-session-line-top">
                                <span className="orca-session-title-wrap">
                                  {dotClass && <span className={dotClass} aria-hidden="true" />}
                                  {pinned && <IconPin size={11.5} className="orca-pin-icon" />}
                                  <span className="orca-session-title truncate">{title}</span>
                                </span>
                                <span className="orca-session-time-wrap">
                                  {relTime && <span className="orca-session-time tabular">{relTime}</span>}
                                  {unread && <span className="orca-unread-inline" aria-label="未读" />}
                                </span>
                              </span>
                              <span className="orca-session-line-meta">
                                <span className="orca-session-engine" title={adapterDisplayName(thread.adapter, { compact: true })}>
                                  <IconAdapterMark slot={adapterKey(thread.adapter)} size={12.5} />
                                  <span className="truncate">{adapterDisplayName(thread.adapter, { compact: true })}</span>
                                </span>
                                {remoteName && (
                                  <span className="orca-node-pill truncate" title={remoteName}>
                                    {remoteName}
                                  </span>
                                )}
                              </span>
                            </Button>
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>

        {hiddenCount > 0 && onRestoreHiddenProjects && (
          <button
            type="button"
            className="orca-restore-hidden-btn"
            onClick={onRestoreHiddenProjects}
          >
            <IconEye size={13} />
            <span>显示隐藏项目 ({hiddenCount})</span>
          </button>
        )}
      </div>

      {/* Bottom compact section: Running terminals + Quick host shells */}
      {(sortedTerminals.length > 0 || onlineDevices.length > 0) && (
        <div className="orca-sidebar-footer">
          {sortedTerminals.length > 0 && (
            <section className="orca-terminals-section" aria-label="终端会话">
              <div className="orca-section-bar">
                <span className="orca-section-title">终端会话</span>
                <span className="orca-section-count tabular">{sortedTerminals.length}</span>
              </div>
              <div className="orca-terminals-list">
                {sortedTerminals.map(pty => {
                  const key = "pty/" + pty.pty_id;
                  const customTitle = safePrefs.terminalCustomTitles?.[pty.pty_id]?.trim();
                  const baseTitle = customTitle || pty.title;
                  const displayTitle =
                    localNodeId && pty.origin_node_id !== localNodeId
                      ? `${deviceNameMap.get(pty.origin_node_id) ?? pty.origin_node_id} · ${baseTitle}`
                      : baseTitle;
                  const colorHex = resolveTabColorHex(safePrefs.terminalColors?.[pty.pty_id]);
                  const pinned = pinnedTerminalSet.has(pty.pty_id);
                  const selected = key === selectedId;

                  return (
                    <div
                      key={pty.pty_id}
                      className={`sidebar-terminal-row${selected ? " is-selected" : ""}`}
                      onContextMenu={e => onTerminalContextMenu?.(pty, e)}
                    >
                      <Button
                        className="thread sidebar-terminal-btn"
                        aria-pressed={selected}
                        title={pty.cwd}
                        disabled={busy}
                        onClick={() => onSelectTerminal(pty)}
                      >
                        {colorHex && (
                          <span
                            className="orca-terminal-color-dot"
                            style={{ backgroundColor: colorHex }}
                            aria-hidden="true"
                          />
                        )}
                        <IconTerminal size={13.5} />
                        {pinned && <IconPin size={11} className="orca-pin-icon" />}
                        <span className="truncate grow">{displayTitle}</span>
                        <span className={pty.running ? "badge badge-success" : "badge"}>
                          {pty.running ? "运行中" : "已退出"}
                        </span>
                      </Button>
                      <Button
                        className="sidebar-terminal-close"
                        aria-label={`关闭终端 ${baseTitle}`}
                        title="关闭终端"
                        disabled={busy}
                        onClick={e => {
                          e.stopPropagation();
                          onCloseTerminal(pty);
                        }}
                      >
                        <IconClose size={12.5} />
                      </Button>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {onlineDevices.length > 0 && (
            <div className="orca-devices-strip" aria-label="设备终端">
              {onlineDevices.map(node => (
                <Button
                  key={node.id}
                  className="thread orca-device-shell-btn"
                  disabled={busy}
                  onClick={() => onOpenDeviceTerminal(node.id)}
                >
                  <IconTerminal size={13.5} />
                  <span className="truncate">{node.name} 主机终端</span>
                </Button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
