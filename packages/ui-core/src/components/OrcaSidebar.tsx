import { Children, Fragment, isValidElement, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import type {
  ProjectMount,
  ProjectSummary,
  PtySessionSummary,
} from "@hitch/protocol";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconEye,
  IconFolderGit,
  IconHome,
  IconSettings,
  IconChat,
  IconTerminal,
  IconServer,
  IconPlus,
  IconPin,
  IconTrash,
  IconSearch,
} from "../icons";
import type { WorkspaceTabItem } from "./WorkspaceTabBar";
import { Button } from "../primitives";
import { readDisplayPreference, writeDisplayPreference } from "../displayPreferences";
import type { Device } from "../Settings";
import type { SidebarThreadItem } from "../Workbench";
import { TAB_COLOR_SWATCHES } from "./ContextMenu";
import {
  HOME_WORKSPACE_ID,
  resolveWorkspaceForTerminal,
  resolveWorkspaceForThread,
} from "../workspaceResolve";

export const SIDEBAR_HOME_WORKSPACE_ID = HOME_WORKSPACE_ID;

export type SidebarWorkspaceItem = {
  id: string;
  mount: ProjectMount;
  project: ProjectSummary;
  name: string;
  shortPath: string;
  nodeName: string;
  isRemote: boolean;
  runningAgentCount: number;
  pendingApprovalCount: number;
  runningTerminalCount: number;
};

export type SidebarProjectGroup = {
  id: string;
  name: string;
  isHome: boolean;
  primaryPath?: string;
  primaryNodeId?: string;
  project?: ProjectSummary;
  workspaces: SidebarWorkspaceItem[];
  items: SidebarThreadItem[];
};

export type OrcaSidebarPreferences = {
  botsSectionCollapsed?: boolean;
  workspacesSectionCollapsed?: boolean;
  pinnedThreadIds?: string[];
  unreadThreadIds?: string[];
  collapsedProjectIds?: string[];
  hiddenProjectIds?: string[];
  hiddenWorkspaceIds?: string[];
  collapsedWorkspaceIds?: string[];
  pinnedTerminalIds?: string[];
  terminalCustomTitles?: Record<string, string>;
  terminalColors?: Record<string, string>;
};

// Web owns hitch.sidebar.prefs and may rewrite it independently.
const SECTIONS_KEY = "hitch.sidebar.sections";
const VALID_SWATCH_IDS = new Set(TAB_COLOR_SWATCHES.map(s => s.id));
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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
    if (FORBIDDEN_KEYS.has(key)) continue;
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
  if (typeof obj.botsSectionCollapsed === "boolean") out.botsSectionCollapsed = obj.botsSectionCollapsed;
  if (typeof obj.workspacesSectionCollapsed === "boolean") out.workspacesSectionCollapsed = obj.workspacesSectionCollapsed;
  const pinnedThreadIds = sanitizeStringArray(obj.pinnedThreadIds);
  if (pinnedThreadIds !== undefined) out.pinnedThreadIds = pinnedThreadIds;
  const unreadThreadIds = sanitizeStringArray(obj.unreadThreadIds);
  if (unreadThreadIds !== undefined) out.unreadThreadIds = unreadThreadIds;
  const collapsedProjectIds = sanitizeStringArray(obj.collapsedProjectIds);
  if (collapsedProjectIds !== undefined) out.collapsedProjectIds = collapsedProjectIds;
  const hiddenProjectIds = sanitizeStringArray(obj.hiddenProjectIds);
  if (hiddenProjectIds !== undefined) out.hiddenProjectIds = hiddenProjectIds;
  const hidden = sanitizeStringArray(obj.hiddenWorkspaceIds);
  if (hidden) out.hiddenWorkspaceIds = hidden;
  const collapsed = sanitizeStringArray(obj.collapsedWorkspaceIds);
  if (collapsed) out.collapsedWorkspaceIds = collapsed;
  const pinnedTerminalIds = sanitizeStringArray(obj.pinnedTerminalIds);
  if (pinnedTerminalIds !== undefined) out.pinnedTerminalIds = pinnedTerminalIds;
  const terminalCustomTitles = sanitizeStringRecord(obj.terminalCustomTitles);
  if (terminalCustomTitles !== undefined) out.terminalCustomTitles = terminalCustomTitles;
  const terminalColors = sanitizeStringRecord(obj.terminalColors, v => VALID_SWATCH_IDS.has(v));
  if (terminalColors !== undefined) out.terminalColors = terminalColors;
  return out;
}

function pathBasename(path?: string | null): string {
  if (!path) return "";
  const cleaned = path.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || cleaned;
}

function formatShortPath(path?: string | null): string {
  if (!path) return "";
  const cleaned = path.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return cleaned;
  return parts.slice(-2).join("/");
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

export type OrcaSidebarProps = {
  bots?: ReactNode;
  botsCollapsedPreview?: ReactNode;
  botsActions?: ReactNode;
  botsTitle?: string;
  projects: ProjectSummary[];
  mounts: ProjectMount[];
  threads: SidebarThreadItem[];
  terminals: PtySessionSummary[];
  onlineDevices: Device[];
  localNodeId?: string;
  activeWorkspaceId: string;
  busy: boolean;
  shortcutLabel: string;
  preferences?: OrcaSidebarPreferences;
  searchQuery?: string;
  onSearchQueryChange?: (query: string) => void;
  onToggleProjectCollapsed?: (projectId: string) => void;
  onRestoreHiddenProjects?: () => void;
  onOpenCommandPalette: () => void;
  onNewProject?: () => void;
  onCreateWorkspace?: (project: ProjectSummary) => void;
  onSelectWorkspace: (workspaceId: string) => void;
  sessions?: ReadonlyMap<string, WorkspaceTabItem[]>;
  selectedTabId?: string | null;
  onToggleWorkspace?: (id: string) => void;
  onSelectSession?: (workspaceId: string, tabId: string, nodeId?: string) => void;
  onCloseSession?: (workspaceId: string, tabId: string) => void;
  onSessionContextMenu?: (workspaceId: string, item: WorkspaceTabItem, isTab: boolean, event: MouseEvent | React.KeyboardEvent) => void;
  onRemoveTerminal?: (ptyId: string, nodeId?: string) => void;
  onQuickCreate?: (workspaceId: string, event: MouseEvent) => void;
  onManageProject?: (project: ProjectSummary) => void;
  onOpenHosts?: () => void;
  onProjectContextMenu?: (group: SidebarProjectGroup, event: MouseEvent) => void;
  onWorkspaceContextMenu?: (workspace: SidebarWorkspaceItem, event: MouseEvent) => void;
};

export function OrcaSidebar({
  bots,
  botsCollapsedPreview,
  botsActions,
  botsTitle = "Bots",
  projects,
  mounts,
  threads,
  terminals,
  onlineDevices,
  localNodeId,
  activeWorkspaceId,
  busy,
  shortcutLabel,
  preferences,
  searchQuery: controlledSearchQuery,
  onSearchQueryChange,
  onToggleProjectCollapsed,
  onRestoreHiddenProjects,
  onOpenCommandPalette,
  onNewProject,
  onCreateWorkspace,
  onSelectWorkspace,
  sessions, selectedTabId, onToggleWorkspace, onSelectSession, onCloseSession,
  onSessionContextMenu, onRemoveTerminal, onQuickCreate, onManageProject, onOpenHosts,
  onProjectContextMenu,
  onWorkspaceContextMenu,
}: OrcaSidebarProps) {
  const [internalCollapsedProjects, setInternalCollapsedProjects] = useState<Record<string, boolean>>({});
  const [internalSearchQuery, setInternalSearchQuery] = useState("");
  const searchQuery = controlledSearchQuery ?? internalSearchQuery;
  function updateSearchQuery(next: string) {
    if (onSearchQueryChange) onSearchQueryChange(next);
    else setInternalSearchQuery(next);
  }

  const safePrefs = useMemo(() => sanitizeOrcaSidebarPreferences(preferences), [preferences]);
  // Web also passes an empty fragment when Bots and rooms are disabled.
  const hasBots = Children.toArray(isValidElement<{ children?: ReactNode }>(bots) && bots.type === Fragment
    ? bots.props.children : bots).length > 0;
  const [sections, setSections] = useState(() => {
    const stored = sanitizeOrcaSidebarPreferences(readDisplayPreference(SECTIONS_KEY));
    return {
      botsSectionCollapsed: safePrefs.botsSectionCollapsed ?? stored.botsSectionCollapsed ?? false,
      workspacesSectionCollapsed: safePrefs.workspacesSectionCollapsed ?? stored.workspacesSectionCollapsed ?? false,
    };
  });
  function toggleSection(key: keyof typeof sections) {
    const next = { ...sections, [key]: !sections[key] };
    setSections(next);
    writeDisplayPreference(SECTIONS_KEY, next);
  }
  const botsClosed = sections.botsSectionCollapsed;
  const hiddenProjectSet = useMemo(() => new Set(safePrefs.hiddenProjectIds ?? []), [safePrefs.hiddenProjectIds]);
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

  const { visibleGroups, hiddenCount, homeStats, available } = useMemo(() => {
    const activeMounts = mounts.filter(m => !m.deleted);

    const available = new Map<string, WorkspaceTabItem[]>();
    const sessionKey = (item: WorkspaceTabItem) => JSON.stringify([item.kind, item.id, item.nodeId]);
    const openIds = new Set(Array.from(sessions?.values() ?? []).flatMap(items => items.map(sessionKey)));
    function addAvailable(wsId: string, item: WorkspaceTabItem) {
      if (openIds.has(sessionKey(item)) || openIds.has(sessionKey({ ...item, nodeId: undefined }))) return;
      const rows = available.get(wsId) ?? [];
      rows.push(item);
      available.set(wsId, rows);
    }
    const runningAgentsByWs = new Map<string, number>();
    const pendingApprovalsByWs = new Map<string, number>();
    const runningTerminalsByWs = new Map<string, number>();

    for (const item of threads) {
      const wsId = resolveWorkspaceForThread(item.thread, activeMounts);
      addAvailable(wsId, { kind: "chat", id: item.thread.thread_id, nodeId: item.thread.origin_node_id, label: item.title, status: item.status });
      if (item.status === "running") {
        runningAgentsByWs.set(wsId, (runningAgentsByWs.get(wsId) ?? 0) + 1);
      } else if (item.status === "awaiting_permission") {
        pendingApprovalsByWs.set(wsId, (pendingApprovalsByWs.get(wsId) ?? 0) + 1);
      }
    }

    for (const pty of terminals) {
      const wsId = resolveWorkspaceForTerminal(pty, activeMounts);
      addAvailable(wsId, { kind: "terminal", id: "pty/" + pty.pty_id, nodeId: pty.origin_node_id,
        label: safePrefs.terminalCustomTitles?.[pty.pty_id] || pty.title, status: pty.running ? "running" : "exited" });
      if (!pty.running) continue;
      runningTerminalsByWs.set(wsId, (runningTerminalsByWs.get(wsId) ?? 0) + 1);
    }

    const mountsByProject = new Map<string, ProjectMount[]>();
    for (const m of activeMounts) {
      if (safePrefs.hiddenWorkspaceIds?.includes(m.mount_id)) continue;
      const list = mountsByProject.get(m.project_id) ?? [];
      list.push(m);
      mountsByProject.set(m.project_id, list);
    }

    const normalizedQuery = searchQuery.trim().toLowerCase();
    const visible: SidebarProjectGroup[] = [];
    let hidden = 0;

    for (const project of projects) {
      if (hiddenProjectSet.has(project.project_id)) {
        hidden += 1;
        continue;
      }
      const pMounts = mountsByProject.get(project.project_id) ?? [];
      const workspaceItems: SidebarWorkspaceItem[] = pMounts.map(mount => {
        const name = mount.label?.trim() || pathBasename(mount.local_path) || mount.mount_id;
        const isRemote = Boolean(localNodeId && mount.node_id !== localNodeId);
        const nodeName = deviceNameMap.get(mount.node_id) ?? mount.node_id;
        return {
          id: mount.mount_id,
          mount,
          project,
          name,
          shortPath: formatShortPath(mount.local_path),
          nodeName,
          isRemote,
          runningAgentCount: runningAgentsByWs.get(mount.mount_id) ?? 0,
          pendingApprovalCount: pendingApprovalsByWs.get(mount.mount_id) ?? 0,
          runningTerminalCount: runningTerminalsByWs.get(mount.mount_id) ?? 0,
        };
      });

      const projectNameMatches =
        !normalizedQuery || project.name.toLowerCase().includes(normalizedQuery);
      const filteredWorkspaces = projectNameMatches
        ? workspaceItems
        : workspaceItems.filter(
            ws =>
              ws.name.toLowerCase().includes(normalizedQuery) ||
              ws.mount.local_path.toLowerCase().includes(normalizedQuery) ||
              ws.nodeName.toLowerCase().includes(normalizedQuery) ||
              available.get(ws.id)?.some(item => item.label.toLowerCase().includes(normalizedQuery)) ||
              sessions?.get(ws.id)?.some(item => item.label.toLowerCase().includes(normalizedQuery)),
          );

      if (normalizedQuery && !projectNameMatches && filteredWorkspaces.length === 0) {
        continue;
      }

      const preferredMount =
        pMounts.find(m => m.node_id === localNodeId && m.role === "primary-dev") ??
        pMounts.find(m => m.node_id === localNodeId) ??
        pMounts.find(m => m.role === "primary-dev") ??
        pMounts[0];

      visible.push({
        id: project.project_id,
        name: project.name,
        isHome: false,
        primaryPath: preferredMount?.local_path,
        primaryNodeId: preferredMount?.node_id,
        project,
        workspaces: filteredWorkspaces,
        items: [],
      });
    }

    return {
      available,
      visibleGroups: visible,
      hiddenCount: hidden,
      homeStats: {
        runningAgentCount: runningAgentsByWs.get(SIDEBAR_HOME_WORKSPACE_ID) ?? 0,
        pendingApprovalCount: pendingApprovalsByWs.get(SIDEBAR_HOME_WORKSPACE_ID) ?? 0,
        runningTerminalCount: runningTerminalsByWs.get(SIDEBAR_HOME_WORKSPACE_ID) ?? 0,
      },
    };
  }, [projects, mounts, threads, terminals, localNodeId, deviceNameMap, hiddenProjectSet, safePrefs, sessions, searchQuery]);

  const query = searchQuery.trim().toLowerCase();
  const workspacesClosed = hasBots && !query && sections.workspacesSectionCollapsed;
  function workspaceRow(ws?: SidebarWorkspaceItem) {
    const id = ws?.id ?? SIDEBAR_HOME_WORKSPACE_ID;
    const name = ws?.name ?? "Home";
    const selected = id === activeWorkspaceId;
    const offline = ws?.isRemote && !onlineDevices.some(node => node.id === ws.mount.node_id && node.online);
    const device = !ws ? "未绑定目录" : ws.isRemote ? ws.nodeName : "本机";
    const stats = ws ?? homeStats;
    const filter = query && ![name, ws?.project.name, device, ws?.nodeName, ws?.mount.local_path]
      .some(v => v?.toLowerCase().includes(query));
    const matches = (items: WorkspaceTabItem[] = []) =>
      filter ? items.filter(item => item.label.toLowerCase().includes(query)) : items;
    const pinned = (item: WorkspaceTabItem) => item.kind === "chat" && safePrefs.pinnedThreadIds?.includes(item.id);
    const pinnedFirst = (a: WorkspaceTabItem, b: WorkspaceTabItem) => Number(!!pinned(b)) - Number(!!pinned(a));
    const tabs = matches(sessions?.get(id)).toSorted(pinnedFirst);
    const others = matches(available.get(id)).toSorted(pinnedFirst);
    const open = Boolean(query || !safePrefs.collapsedWorkspaceIds?.includes(id));
    const location = ws ? name + " · " + device + " · " + ws.mount.local_path : "Home · 临时对话 · 未绑定目录";
    const description = ws ? name : "临时工作区";
    function session(item: WorkspaceTabItem, isTab: boolean) {
      const exited = item.kind === "terminal" && item.status === "exited";
      const unread = item.kind === "chat" && safePrefs.unreadThreadIds?.includes(item.id);
      return <div key={JSON.stringify([item.nodeId, item.id])} className="orca-session" data-exited={exited}
        onContextMenu={e => onSessionContextMenu?.(id, item, isTab, e)}>
        <button type="button" className="orca-session-link" data-close-sidebar
          aria-haspopup={onSessionContextMenu && "menu"}
          onKeyDown={e => {
            if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
              onSessionContextMenu?.(id, item, isTab, e);
            }
          }}
          aria-label={(isTab ? "切换到 " : "打开会话 ") + item.label}
          aria-pressed={isTab && selected && selectedTabId === item.id}
          title={item.label} onClick={() => onSelectSession?.(id, item.id, item.nodeId)}>
          {item.kind === "terminal" ? <IconTerminal size={14} />
            : item.status === "awaiting_permission" ? <span className="status-dot warn" />
            : item.status === "running" ? <span className="status-dot running" />
            : <IconChat size={14} />}
          <span className="truncate">{item.label}</span>
          {pinned(item) && <IconPin size={12} aria-label="已置顶" />}
          {unread && <span className="status-dot running" aria-label="未读" />}
          {exited && <small>已退出</small>}
        </button>
        {!isTab && exited && onRemoveTerminal && <button type="button" className="orca-reveal"
          aria-label={"彻底清除 " + item.label} title="彻底清除已退出的终端"
          onClick={() => onRemoveTerminal(item.id.slice(4), item.nodeId)}><IconTrash size={13} /></button>}
        {isTab && onCloseSession && <button type="button" className="orca-reveal"
          title={item.kind === "terminal" && item.status === "running" ? "停止终端并关闭标签" : "关闭标签"}
          aria-label={"关闭标签 " + item.label} onClick={() => onCloseSession(id, item.id)}>
          <IconClose size={13} />
        </button>}
      </div>;
    }
    return <div className="orca-branch" key={id}>
      <div className="orca-workspace-row" onContextMenu={ws ? e => onWorkspaceContextMenu?.(ws, e) : undefined}>
        {onToggleWorkspace && <button type="button" className="orca-fold" aria-expanded={open}
          aria-label={(open ? "收起 " : "展开 ") + description + " 的会话"}
          onClick={() => onToggleWorkspace(id)}>
          {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
        </button>}
        <button type="button" className="orca-workspace-btn" aria-pressed={selected}
          aria-label={ws ? "工作区 " + name : "Home"} title={location} disabled={busy} data-close-sidebar
          onClick={() => onSelectWorkspace(id)}>
          {stats.pendingApprovalCount ? <span className="status-dot warn" aria-label="待审批" />
            : stats.runningAgentCount ? <span className="status-dot running" aria-label="运行中" />
            : ws ? <IconFolderGit size={14} /> : <IconHome size={15} />}
          <span className="truncate">{name}</span>
          <small className="truncate" data-offline={offline}>{device}{offline && " 离线"}</small>
          {renderActiveSummary(stats.runningAgentCount, stats.runningTerminalCount)}
        </button>
        {onQuickCreate && !offline && <button type="button" className="orca-reveal" aria-haspopup="menu"
          aria-label={"在 " + description + " 新建会话或终端"} disabled={busy}
          onClick={e => onQuickCreate(id, e)}><IconPlus size={14} /></button>}
      </div>
      {open && sessions && <div className="orca-sessions" role="group" aria-label={name + " 下的会话"}>
        {!tabs.length && !others.length && <small>{offline ? "等待设备上线" : "暂无打开的会话"}</small>}
        {tabs.map(item => session(item, true))}
        {others.length > 0 && <div className="orca-available">
          <small>其他会话 · {others.length}</small>
          {others.map(item => session(item, false))}
        </div>}
      </div>}
    </div>;
  }

  function renderActiveSummary(agentCount: number, terminalCount: number) {
    const parts: string[] = [];
    if (agentCount > 0) parts.push(`${agentCount} Agent`);
    if (terminalCount > 0) parts.push(`${terminalCount} 终端`);
    if (parts.length === 0) return null;
    return (
      <span className="orca-ws-active-count tabular" title={parts.join(" · ")}>
        {parts.join(" · ")}
      </span>
    );
  }

  const newProject = onNewProject && <button type="button" aria-label="新建项目" title="新建项目"
    data-close-sidebar disabled={busy} onClick={onNewProject}>
    <IconPlus size={14} />{!hasBots && "新建工程"}
  </button>;

  function workspaceTree() {
    return (
      <div className="orca-section-scroll orca-projects-scroll">
        <section className="orca-home-entry" aria-label="临时工作区">{workspaceRow()}</section>
        {!hasBots && <div className="orca-section-bar"><span>工程</span>{newProject}</div>}

        {visibleGroups.length === 0 ? (
          <div className="orca-empty-projects">
            <p className="orca-project-empty">
              {searchQuery.trim() ? "无匹配项目或工作区" : "暂无工程"}
            </p>
          </div>
        ) : (
          <div className="orca-projects-list">
            {visibleGroups.map(group => {
              const collapsed = !query && isProjectCollapsed(group.id);
              const project = group.project!;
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
                      <span className="orca-project-chevron" aria-hidden="true">
                        {collapsed ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}
                      </span>
                      <span className="orca-project-name truncate">{group.name}</span>
                      <small aria-hidden="true">{group.workspaces.length}</small>
                    </button>
                    <div className="orca-project-actions">
                      {onCreateWorkspace && (
                        <button
                          type="button"
                          className="orca-project-action-btn orca-project-add-ws-btn"
                          aria-label={`在 ${group.name} 新建工作区`}
                          title="绑定设备位置" data-close-sidebar
                          disabled={busy}
                          onClick={() => {
                            onCreateWorkspace(project);
                          }}
                        >
                          <IconPlus size={13} />
                        </button>
                      )}
                      {onManageProject && (
                        <button
                          type="button"
                          className="orca-project-action-btn"
                          aria-label={`管理 ${group.name} 工程工作区`}
                          title="工程工作区管理" data-close-sidebar
                          onClick={() => onManageProject(project)}
                        >
                          <IconSettings size={14} />
                        </button>
                      )}
                    </div>
                  </div>

                  {!collapsed && (
                    <div className="orca-project-workspaces">
                      {group.workspaces.length === 0 ? (
                        <div className="orca-ws-empty-row">
                          <span className="orca-project-empty">暂无工作区</span>
                          {onCreateWorkspace && (
                            <button
                              type="button"
                              className="orca-ws-inline-add" data-close-sidebar
                              disabled={busy}
                              onClick={() => onCreateWorkspace(project)}
                            >
                              + 添加
                            </button>
                          )}
                        </div>
                      ) : (
                        group.workspaces.map(workspaceRow)
                      )}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}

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
    );
  }

  return (
    <div className="orca-sidebar">
      <div className="orca-sidebar-top">
        <div className="orca-search-box">
          <IconSearch size={14} className="orca-search-icon" />
          <input
            type="text"
            className="orca-search-input"
            aria-label="筛选项目与工作区"
            placeholder="搜索工作区或会话"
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
              className="orca-search-kbd-btn" data-close-sidebar
              aria-label="打开命令面板"
              title={`打开命令面板 (${shortcutLabel})`}
              onClick={onOpenCommandPalette}
            >
              <kbd>{shortcutLabel}</kbd>
            </button>
          )}
        </div>
        {onQuickCreate && <Button aria-haspopup="menu" aria-label="快速新建" title="快速新建" disabled={busy}
          onClick={event => onQuickCreate(activeWorkspaceId, event)}><IconPlus size={16} /></Button>}
      </div>
      <div className="orca-sections">
        {hasBots && <section className="orca-section" aria-label={botsTitle} data-collapsed={botsClosed}>
          <div className="orca-section-bar">
            <button type="button" aria-expanded={!botsClosed} aria-label={(botsClosed ? "展开 " : "收起 ") + botsTitle}
              onClick={() => toggleSection("botsSectionCollapsed")}>
              <span className="truncate">{botsTitle}</span>
              {botsClosed ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}
            </button>
            <div className="orca-section-actions">{botsClosed ? botsCollapsedPreview : botsActions}</div>
          </div>
          {!botsClosed && <div className="orca-section-scroll">{bots}</div>}
        </section>}
        <section className="orca-section" aria-label="工作区" data-collapsed={workspacesClosed}>
          {hasBots && <div className="orca-section-bar">
            <button type="button" aria-expanded={!workspacesClosed} aria-label={workspacesClosed ? "展开工作区" : "收起工作区"}
              disabled={!!query} title={query ? "清空筛选后可收起工作区" : undefined}
              onClick={() => toggleSection("workspacesSectionCollapsed")}>
              工作区{workspacesClosed ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}
            </button>
            {newProject}
          </div>}
          {!workspacesClosed && workspaceTree()}
        </section>
      </div>
      {onOpenHosts && <footer className="orca-side-foot">
        <button type="button" data-close-sidebar onClick={onOpenHosts}>
          <IconServer size={14} />{onlineDevices.filter(d => d.online).length}/{onlineDevices.length} 设备在线
          <IconChevronRight size={13} />
        </button>
        <button type="button" aria-label="创建新工程" title="新建工程" disabled={busy} data-close-sidebar
          onClick={onNewProject}><IconPlus size={15} /></button>
      </footer>}
    </div>
  );
}
