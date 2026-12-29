import { useMemo, useState, type MouseEvent } from "react";
import type {
  ProjectMount,
  ProjectSummary,
  PtySessionSummary,
  ThreadSummary,
} from "@hitch/protocol";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconEye,
  IconFolder,
  IconFolderGit,
  IconHome,
  IconMoreHorizontal,
  IconPlus,
  IconSearch,
} from "../icons";
import { Button } from "../primitives";
import type { Device } from "../Settings";
import type { SidebarThreadItem } from "../Workbench";
import { TAB_COLOR_SWATCHES } from "./ContextMenu";

export const SIDEBAR_HOME_WORKSPACE_ID = "__home__";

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
  pinnedThreadIds?: string[];
  unreadThreadIds?: string[];
  collapsedProjectIds?: string[];
  hiddenProjectIds?: string[];
  pinnedTerminalIds?: string[];
  terminalCustomTitles?: Record<string, string>;
  terminalColors?: Record<string, string>;
};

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

function normalizePath(path?: string | null): string {
  if (!path) return "";
  return path.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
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

function resolveMountIdForThread(
  thread: ThreadSummary,
  activeMounts: readonly ProjectMount[],
): string {
  if (thread.mount_id && activeMounts.some(m => m.mount_id === thread.mount_id)) {
    return thread.mount_id;
  }
  const threadPath = normalizePath(thread.workspace_path);
  if (threadPath) {
    let bestId: string | undefined;
    let bestLen = -1;
    for (const m of activeMounts) {
      if (m.node_id !== thread.origin_node_id) continue;
      const mp = normalizePath(m.local_path);
      if (!mp) continue;
      if (threadPath === mp || threadPath.startsWith(mp + "/")) {
        if (mp.length > bestLen) {
          bestLen = mp.length;
          bestId = m.mount_id;
        }
      }
    }
    if (bestId) return bestId;
  }
  return SIDEBAR_HOME_WORKSPACE_ID;
}

function resolveMountIdForTerminal(
  pty: PtySessionSummary,
  activeMounts: readonly ProjectMount[],
): string {
  if (pty.mount_id && activeMounts.some(m => m.mount_id === pty.mount_id)) {
    return pty.mount_id;
  }
  const ptyPath = normalizePath(pty.cwd);
  if (ptyPath) {
    let bestId: string | undefined;
    let bestLen = -1;
    for (const m of activeMounts) {
      if (m.node_id !== pty.origin_node_id) continue;
      const mp = normalizePath(m.local_path);
      if (!mp) continue;
      if (ptyPath === mp || ptyPath.startsWith(mp + "/")) {
        if (mp.length > bestLen) {
          bestLen = mp.length;
          bestId = m.mount_id;
        }
      }
    }
    if (bestId) return bestId;
  }
  return SIDEBAR_HOME_WORKSPACE_ID;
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
  onProjectContextMenu?: (group: SidebarProjectGroup, event: MouseEvent) => void;
  onWorkspaceContextMenu?: (workspace: SidebarWorkspaceItem, event: MouseEvent) => void;
};

export function OrcaSidebar({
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

  const { visibleGroups, hiddenCount, homeStats } = useMemo(() => {
    const activeMounts = mounts.filter(m => !m.deleted);

    const runningAgentsByWs = new Map<string, number>();
    const pendingApprovalsByWs = new Map<string, number>();
    const runningTerminalsByWs = new Map<string, number>();

    for (const item of threads) {
      const wsId = resolveMountIdForThread(item.thread, activeMounts);
      if (item.status === "running") {
        runningAgentsByWs.set(wsId, (runningAgentsByWs.get(wsId) ?? 0) + 1);
      } else if (item.status === "awaiting_permission") {
        pendingApprovalsByWs.set(wsId, (pendingApprovalsByWs.get(wsId) ?? 0) + 1);
      }
    }

    for (const pty of terminals) {
      if (!pty.running) continue;
      const wsId = resolveMountIdForTerminal(pty, activeMounts);
      runningTerminalsByWs.set(wsId, (runningTerminalsByWs.get(wsId) ?? 0) + 1);
    }

    const mountsByProject = new Map<string, ProjectMount[]>();
    for (const m of activeMounts) {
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
              ws.nodeName.toLowerCase().includes(normalizedQuery),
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
      visibleGroups: visible,
      hiddenCount: hidden,
      homeStats: {
        runningAgentCount: runningAgentsByWs.get(SIDEBAR_HOME_WORKSPACE_ID) ?? 0,
        pendingApprovalCount: pendingApprovalsByWs.get(SIDEBAR_HOME_WORKSPACE_ID) ?? 0,
        runningTerminalCount: runningTerminalsByWs.get(SIDEBAR_HOME_WORKSPACE_ID) ?? 0,
      },
    };
  }, [projects, mounts, threads, terminals, localNodeId, deviceNameMap, hiddenProjectSet, searchQuery]);

  const homeActive = activeWorkspaceId === SIDEBAR_HOME_WORKSPACE_ID;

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

  return (
    <div className="orca-sidebar">
      {/* Top search bar + New Project button */}
      <div className="orca-sidebar-top">
        <div className="orca-search-box">
          <IconSearch size={14} className="orca-search-icon" />
          <input
            type="text"
            className="orca-search-input"
            aria-label="筛选项目与工作区"
            placeholder="搜索项目、工作区或设备"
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
        {onNewProject && (
          <Button
            className="orca-new-project-btn"
            aria-label="新建项目"
            title="新建项目"
            disabled={busy}
            onClick={onNewProject}
          >
            <IconPlus size={15} />
          </Button>
        )}
      </div>

      {/* Scrollable Projects -> Workspaces Tree */}
      <div className="orca-projects-scroll">
        {/* Lightweight Home workspace entry */}
        <div className="orca-home-entry">
          <button
            type="button"
            className={`orca-workspace-btn orca-home-btn${homeActive ? " is-selected" : ""}`}
            aria-pressed={homeActive}
            disabled={busy}
            onClick={() => onSelectWorkspace(SIDEBAR_HOME_WORKSPACE_ID)}
          >
            <span className="orca-ws-leading">
              {homeStats.runningAgentCount > 0 ? (
                <span className="status-dot running" aria-label="运行中" />
              ) : homeStats.pendingApprovalCount > 0 ? (
                <span className="status-dot warn" aria-label="待审批" />
              ) : (
                <IconHome size={14.5} className="orca-ws-icon" />
              )}
            </span>
            <span className="orca-ws-main">
              <span className="orca-ws-top">
                <span className="orca-ws-name truncate">Home</span>
                {renderActiveSummary(homeStats.runningAgentCount, homeStats.runningTerminalCount)}
              </span>
            </span>
          </button>
        </div>

        <div className="orca-section-bar">
          <span className="orca-section-title">项目</span>
          <span className="orca-section-count tabular">{visibleGroups.length}</span>
        </div>

        {visibleGroups.length === 0 ? (
          <div className="orca-empty-projects">
            <p className="orca-project-empty">
              {searchQuery.trim() ? "无匹配项目或工作区" : "暂无项目，点击右上角 + 创建"}
            </p>
          </div>
        ) : (
          <div className="orca-projects-list">
            {visibleGroups.map(group => {
              const collapsed = isProjectCollapsed(group.id);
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
                      <IconFolder size={14.5} className="orca-project-icon" />
                      <span className="orca-project-name truncate">{group.name}</span>
                    </button>
                    <div className="orca-project-actions">
                      {onCreateWorkspace && (
                        <button
                          type="button"
                          className="orca-project-action-btn orca-project-add-ws-btn"
                          aria-label={`在 ${group.name} 新建工作区`}
                          title="新建工作区"
                          disabled={busy}
                          onClick={() => {
                            onCreateWorkspace(project);
                          }}
                        >
                          <IconPlus size={13} />
                        </button>
                      )}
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
                              className="orca-ws-inline-add"
                              disabled={busy}
                              onClick={() => onCreateWorkspace(project)}
                            >
                              + 添加
                            </button>
                          )}
                        </div>
                      ) : (
                        group.workspaces.map(ws => {
                          const selected = ws.id === activeWorkspaceId;
                          return (
                            <div
                              key={ws.id}
                              className={`orca-workspace-row${selected ? " is-selected" : ""}`}
                              onContextMenu={e => onWorkspaceContextMenu?.(ws, e)}
                            >
                              <button
                                type="button"
                                className={`orca-workspace-btn${selected ? " is-selected" : ""}`}
                                aria-label={`工作区 ${ws.name}`}
                                aria-pressed={selected}
                                title={`${ws.name} · ${ws.nodeName} · ${ws.mount.local_path}`}
                                disabled={busy}
                                onClick={() => onSelectWorkspace(ws.id)}
                              >
                                <span className="orca-ws-leading">
                                  {ws.runningAgentCount > 0 ? (
                                    <span className="status-dot running" aria-label="运行中" />
                                  ) : ws.pendingApprovalCount > 0 ? (
                                    <span className="status-dot warn" aria-label="待审批" />
                                  ) : (
                                    <IconFolderGit size={14} className="orca-ws-icon" />
                                  )}
                                </span>
                                <span className="orca-ws-main">
                                  <span className="orca-ws-top">
                                    <span className="orca-ws-name truncate">{ws.name}</span>
                                    {renderActiveSummary(ws.runningAgentCount, ws.runningTerminalCount)}
                                  </span>
                                  <span className="orca-ws-meta">
                                    {ws.isRemote && (
                                      <span className="orca-node-pill truncate" title={ws.nodeName}>
                                        {ws.nodeName}
                                      </span>
                                    )}
                                    <span className="orca-ws-path truncate" title={ws.mount.local_path}>
                                      {ws.shortPath}
                                    </span>
                                  </span>
                                </span>
                              </button>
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
    </div>
  );
}
