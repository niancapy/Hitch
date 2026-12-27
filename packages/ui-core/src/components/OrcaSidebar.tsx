import { useMemo, useState, type MouseEvent } from "react";
import type {
  BotRecord,
  BotGroupRecord,
  ProjectMount,
  ProjectSummary,
  PtySessionSummary,
  ThreadSummary,
} from "@hitch/protocol";
import { adapterDisplayName, adapterKey } from "../adapter";
import {
  IconAdapterMark,
  IconBellOff,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconEye,
  IconFolder,
  IconHome,
  IconMoreHorizontal,
  IconMessages,
  IconPin,
  IconPlus,
  IconSearch,
  IconTerminal,
} from "../icons";
import { Button } from "../primitives";
import type { Device } from "../Settings";
import type { SidebarThreadItem } from "../Workbench";
import { resolveTabColorHex, TAB_COLOR_SWATCHES } from "./ContextMenu";

export type SidebarProjectGroup = {
  id: string;
  name: string;
  isHome: boolean;
  primaryPath?: string;
  primaryNodeId?: string;
  project?: ProjectSummary;
  items: SidebarThreadItem[];
};

export type OrcaSidebarPreferences = {
  botsExpanded?: boolean;
  pinnedBotIds?: string[];
  unreadBotIds?: string[];
  mutedBotIds?: string[];
  pinnedThreadIds?: string[];
  unreadThreadIds?: string[];
  collapsedProjectIds?: string[];
  hiddenProjectIds?: string[];
  pinnedTerminalIds?: string[];
  terminalCustomTitles?: Record<string, string>;
  terminalColors?: Record<string, string>;
};

const VALID_SWATCH_IDS = new Set(TAB_COLOR_SWATCHES.map(s => s.id));

function sanitizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function sanitizeStringRecord(
  value: unknown,
  allowValue?: (entryValue: string) => boolean,
): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (typeof entryValue !== "string") continue;
    if (allowValue && !allowValue(entryValue)) continue;
    out[key] = entryValue;
  }
  return out;
}

export function sanitizeOrcaSidebarPreferences(raw: unknown): OrcaSidebarPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: OrcaSidebarPreferences = {};
  if (typeof obj.botsExpanded === "boolean") out.botsExpanded = obj.botsExpanded;
  const pinnedBotIds = sanitizeStringArray(obj.pinnedBotIds);
  if (pinnedBotIds !== undefined) out.pinnedBotIds = pinnedBotIds;
  const unreadBotIds = sanitizeStringArray(obj.unreadBotIds);
  if (unreadBotIds !== undefined) out.unreadBotIds = unreadBotIds;
  const mutedBotIds = sanitizeStringArray(obj.mutedBotIds);
  if (mutedBotIds !== undefined) out.mutedBotIds = mutedBotIds;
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
  onCreateGroup?: () => void;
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

function botAvatarTone(botId: string): string {
  let hash = 0;
  for (let i = 0; i < botId.length; i += 1) {
    hash = (hash * 31 + botId.charCodeAt(i)) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length]!;
}

function botInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "B";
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

export function OrcaSidebar({
  bots,
  groups,
  selectedGroupId,
  onOpenGroup,
  onCreateGroup,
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
  const [groupsExpanded, setGroupsExpanded] = useState(true);
  const [internalCollapsedProjects, setInternalCollapsedProjects] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState("");

  const safePrefs = useMemo(() => sanitizeOrcaSidebarPreferences(preferences), [preferences]);
  const botsExpanded = safePrefs.botsExpanded ?? internalBotsExpanded;
  function toggleBotsExpanded() {
    const next = !botsExpanded;
    if (onBotsExpandedChange) onBotsExpandedChange(next);
    else setInternalBotsExpanded(next);
  }

  const pinnedBotSet = useMemo(() => new Set(safePrefs.pinnedBotIds ?? []), [safePrefs.pinnedBotIds]);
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

  function isProjectCollapsed(projectId: string): boolean {
    if (safePrefs.collapsedProjectIds) return collapsedProjectSet.has(projectId);
    return Boolean(internalCollapsedProjects[projectId]);
  }

  function handleToggleProject(projectId: string) {
    if (onToggleProjectCollapsed) onToggleProjectCollapsed(projectId);
    else setInternalCollapsedProjects(cur => ({ ...cur, [projectId]: !cur[projectId] }));
  }

  const deviceNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of onlineDevices) map.set(d.id, d.name);
    return map;
  }, [onlineDevices]);

  const activeBots = useMemo(() => {
    return bots
      .filter(b => !b.deleted)
      .toSorted((a, b) => {
        const aPin = pinnedBotSet.has(a.bot_id) ? 1 : 0;
        const bPin = pinnedBotSet.has(b.bot_id) ? 1 : 0;
        if (aPin !== bPin) return bPin - aPin;
        const aAwake = a.sleep_status === "awake" ? 1 : 0;
        const bAwake = b.sleep_status === "awake" ? 1 : 0;
        if (aAwake !== bAwake) return bAwake - aAwake;
        return a.name.localeCompare(b.name);
      });
  }, [bots, pinnedBotSet]);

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
            onChange={e => setSearchQuery(e.target.value)}
          />
          {searchQuery ? (
            <button
              type="button"
              className="orca-search-clear sidebar-filter-clear"
              aria-label="清空筛选"
              onClick={() => setSearchQuery("")}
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

      {/* Layer 1: Collapsible dual-mode Bots section */}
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

          {!botsExpanded ? (
            <div className="orca-bots-avatar-strip">
              {activeBots.length > 0 ? (
                activeBots.slice(0, 7).map(bot => {
                  const awake = bot.sleep_status === "awake";
                  const unread = unreadBotSet.has(bot.bot_id);
                  return (
                    <button
                      key={bot.bot_id}
                      type="button"
                      className={`orca-bot-avatar-chip ${botAvatarTone(bot.bot_id)}${awake ? " is-awake" : ""}`}
                      aria-label={`打开 Bot ${bot.name}`}
                      title={`${bot.name} · ${awake ? "工作中" : "空闲"}`}
                      onClick={() => onOpenBot(bot)}
                      onContextMenu={e => onBotContextMenu?.(bot, e)}
                    >
                      <span>{botInitial(bot.name)}</span>
                      {awake && <i className="orca-bot-ring-dot" aria-hidden="true" />}
                      {unread && <i className="orca-unread-dot" aria-hidden="true" />}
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
          ) : (
            <div className="orca-bots-header-actions">
              <Button
                className="orca-icon-action"
                aria-label="新建 Bot"
                title="新建 Bot"
                onClick={onCreateBot}
              >
                <IconPlus size={14} />
              </Button>
            </div>
          )}
        </div>

        {botsExpanded && (
          <div className="orca-bots-list">
            {activeBots.length === 0 ? (
              <p className="orca-empty-hint">暂无常驻 Bot</p>
            ) : (
              activeBots.map(bot => {
                const awake = bot.sleep_status === "awake";
                const pinned = pinnedBotSet.has(bot.bot_id);
                const unread = unreadBotSet.has(bot.bot_id);
                const muted = mutedBotSet.has(bot.bot_id);
                return (
                  <button
                    key={bot.bot_id}
                    type="button"
                    className="orca-bot-row"
                    onClick={() => onOpenBot(bot)}
                    onContextMenu={e => onBotContextMenu?.(bot, e)}
                  >
                    <span className={`orca-bot-avatar-lg ${botAvatarTone(bot.bot_id)}${awake ? " is-awake" : ""}`}>
                      {botInitial(bot.name)}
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
              })
            )}
          </div>
        )}
      </section>

      <div className="orca-sidebar-divider" />

      {groups && <section className="orca-bots-section" aria-label="群聊列表">
        <div className="orca-bots-header">
          <button type="button" className="orca-bots-toggle" aria-expanded={groupsExpanded}
            onClick={() => setGroupsExpanded(value => !value)}>
            群聊 {groupsExpanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          </button>
          <Button className="orca-icon-action" aria-label="新建群聊" title="新建群聊"
            onClick={() => { setGroupsExpanded(true); onCreateGroup?.(); }}>
            <IconPlus size={14} />
          </Button>
        </div>
        {groupsExpanded && groups.length > 0 && <div className="orca-bots-list">
          {groups.map(group => <button type="button" key={group.group_id}
            className="orca-bot-row" aria-current={selectedGroupId === group.group_id ? "page" : undefined}
            onClick={() => onOpenGroup?.(group.group_id)}>
            <IconMessages size={14} />
            <span className="orca-bot-name truncate">{group.name}</span>
          </button>)}
        </div>}
      </section>}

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
