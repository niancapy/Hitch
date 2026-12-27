import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { ThreadSummary } from "@hitch/protocol";
import { DesktopTitleBar } from "./components/DesktopTitleBar";
import { resolveTabColorHex } from "./components/ContextMenu";
import { useDesktopWindowState, type DesktopWindowController } from "./desktopWindow";
import {
  IconChat,
  IconClose,
  IconInspectorToggle,
  IconLayoutSingle,
  IconLayoutSplitDown,
  IconLayoutSplitRight,
  IconPin,
  IconSearch,
  IconSidebarToggle,
  IconTerminal,
} from "./icons";
import { Badge, Button, Sheet } from "./primitives";

export type Layout = "single" | "right" | "down";
export type SessionTab = {
  id: string;
  label: string;
  status: string;
  kind?: "chat" | "terminal";
  color?: string | null;
  pinned?: boolean;
};

export const SIDEBAR_WIDTH_KEY = "hitch.sidebar.width";
export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 360;
export const SIDEBAR_DEFAULT_WIDTH = 256;

export type TimeBucket = "今天" | "昨天" | "近 7 天" | "更早";
export type ThreadTimeGroup<T> = { label: TimeBucket; items: T[] };

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function groupThreadsByTime<T extends Pick<ThreadSummary, "updated_at_ms" | "created_at_ms">>(
  threads: readonly T[],
  nowMs: number = Date.now(),
): ThreadTimeGroup<T>[] {
  const todayStart = startOfLocalDay(nowMs);
  const yesterdayStart = todayStart - 86_400_000;
  const weekStart = todayStart - 7 * 86_400_000;
  const buckets: Record<TimeBucket, T[]> = {
    今天: [],
    昨天: [],
    "近 7 天": [],
    更早: [],
  };
  for (const thread of threads) {
    const ts = thread.updated_at_ms || thread.created_at_ms;
    if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) {
      buckets["今天"].push(thread);
    } else if (ts >= todayStart) {
      buckets["今天"].push(thread);
    } else if (ts >= yesterdayStart) {
      buckets["昨天"].push(thread);
    } else if (ts >= weekStart) {
      buckets["近 7 天"].push(thread);
    } else {
      buckets["更早"].push(thread);
    }
  }
  const order: TimeBucket[] = ["今天", "昨天", "近 7 天", "更早"];
  return order.filter(label => buckets[label].length > 0).map(label => ({ label, items: buckets[label] }));
}

export type SidebarThreadItem = {
  thread: ThreadSummary;
  title: string;
  status: "idle" | "running" | "awaiting_permission" | "failed";
};

export function SidebarThreadList({
  items,
  selectedId,
  busy,
  onSelect,
  onInspectDiff,
  nowMs,
}: {
  items: SidebarThreadItem[];
  selectedId: string;
  busy: boolean;
  onSelect: (thread: ThreadSummary) => void;
  onInspectDiff?: (thread: ThreadSummary) => void;
  nowMs?: number;
}) {
  const [filter, setFilter] = useState("");
  const filterInputRef = useRef<HTMLInputElement>(null);
  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      item =>
        item.title.toLowerCase().includes(q) ||
        item.thread.thread_id.toLowerCase().includes(q) ||
        (item.thread.workspace_path?.toLowerCase().includes(q) ?? false),
    );
  }, [items, filter]);

  const groups = useMemo(() => {
    const grouped = groupThreadsByTime(
      filtered.map(item => ({ ...item.thread, _item: item })),
      nowMs,
    );
    return grouped.map(group => ({
      label: group.label,
      items: group.items.map(entry => entry._item),
    }));
  }, [filtered, nowMs]);

  return (
    <>
      <div className="sidebar-filter">
        <IconSearch className="sidebar-filter-icon" size={14} />
        <input
          ref={filterInputRef}
          type="text"
          aria-label="筛选对话"
          placeholder="筛选对话…"
          value={filter}
          onChange={e => setFilter(e.target.value)}
        />
        {filter && (
          <Button
            className="sidebar-filter-clear"
            aria-label="清空筛选"
            onClick={event => {
              event.stopPropagation();
              setFilter("");
              filterInputRef.current?.focus();
            }}
          >
            <IconClose size={12} />
          </Button>
        )}
      </div>

      {!items.length && <p className="meta">暂无对话</p>}
      {!!items.length && !groups.length && <p className="meta">无匹配对话</p>}

      {groups.map(group => (
        <section key={group.label} className="sidebar-group" aria-label={group.label}>
          <div className="sidebar-group-header">
            <span>{group.label}</span>
            <span className="sidebar-group-count">{group.items.length}</span>
          </div>
          {group.items.map(({ thread, title, status }) => {
            const dotClass =
              status === "running"
                ? "status-dot running"
                : status === "awaiting_permission"
                  ? "status-dot warn"
                  : status === "failed"
                    ? "status-dot danger"
                    : "";
            return (
              <div key={thread.thread_id} className="thread-row">
                <Button
                  className="thread"
                  aria-pressed={thread.thread_id === selectedId}
                  disabled={busy}
                  onClick={() => onSelect(thread)}
                >
                  {dotClass ? <span className={dotClass} aria-hidden="true" /> : <IconChat size={14} />}
                  <span className="truncate">{title}</span>
                </Button>
                {onInspectDiff && (
                  <div className="thread-row-actions">
                    <Button
                      aria-label={"查看变更 " + title}
                      title="查看工作区变更"
                      disabled={busy}
                      onClick={() => onInspectDiff(thread)}
                    >
                      <IconSearch size={13} />
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </section>
      ))}
    </>
  );
}

export function SessionTabs({
  tabs,
  selected,
  layout,
  onLayout,
  onSelect,
  onClose,
  onTabContextMenu,
}: {
  tabs: SessionTab[];
  selected: string;
  layout: Layout;
  onLayout: (layout: Layout) => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onTabContextMenu?: (id: string, event: MouseEvent) => void;
}) {
  const active = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const reveal = () => active.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [selected]);
  return (
    <div className="row session-tabs">
      <nav className="row grow" aria-label="会话标签">
        {tabs.map(({ id, label, status, kind, color, pinned }) => {
          const colorHex = resolveTabColorHex(color);
          return (
            <div
              className="row session-tab"
              key={id}
              ref={selected === id ? active : null}
              onContextMenu={event => onTabContextMenu?.(id, event)}
            >
              <Button title={label} aria-pressed={selected === id} onClick={() => onSelect(id)}>
                {colorHex && (
                  <span
                    className="session-tab-color-dot"
                    style={{ backgroundColor: colorHex }}
                    aria-hidden="true"
                  />
                )}
                {pinned && <IconPin size={11.5} className="orca-pin-icon" />}
                {kind === "terminal" ? <IconTerminal size={13} /> : kind === "chat" ? <IconChat size={13} /> : null}
                <span className="truncate">{label}</span>
                <Badge>{status}</Badge>
              </Button>
              <Button aria-label={"关闭 " + label} onClick={() => onClose(id)}>
                <IconClose size={13} />
              </Button>
            </div>
          );
        })}
      </nav>
      {(
        [
          ["single", "Single", IconLayoutSingle],
          ["right", "Split Right", IconLayoutSplitRight],
          ["down", "Split Down", IconLayoutSplitDown],
        ] as const
      ).map(([mode, label, Icon]) => (
        <Button
          key={mode}
          title={label}
          aria-label={label}
          aria-pressed={layout === mode}
          onClick={() => onLayout(mode)}
        >
          <Icon size={15} />
        </Button>
      ))}
    </div>
  );
}

function readStoredSidebarWidth(): number {
  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY);
    if (!raw) return SIDEBAR_DEFAULT_WIDTH;
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(parsed)));
    }
  } catch {
    // Ignore storage access errors in restricted environments.
  }
  return SIDEBAR_DEFAULT_WIDTH;
}

type WorkbenchProps = {
  rail: ReactNode;
  sidebar: ReactNode;
  topbar: ReactNode;
  title?: ReactNode;
  children: ReactNode;
  inspector: ReactNode;
  inspectorOpen: boolean;
  onInspectorChange: (open: boolean) => void;
  sidebarCollapsed?: boolean;
  onSidebarCollapsedChange?: (collapsed: boolean) => void;
  sidebarVisible?: boolean;
  scrolled?: boolean;
  desktopController?: DesktopWindowController;
  onOpenCommandPalette?: () => void;
  commandPaletteVisible?: boolean;
};

export function Workbench(props: WorkbenchProps) {
  const desktop = useDesktopWindowState(props.desktopController);
  const [compact, setCompact] = useState(() => window.matchMedia("(max-width: 1000px)").matches);
  const [internalCollapsed, setInternalCollapsed] = useState(
    () => window.matchMedia("(max-width: 1000px)").matches,
  );
  const [sidebarWidth, setSidebarWidth] = useState(readStoredSidebarWidth);
  const [resizing, setResizing] = useState(false);
  const [autoScrolled, setAutoScrolled] = useState(false);
  const cleanupResizeRef = useRef<(() => void) | null>(null);
  const onSidebarCollapsedChangeRef = useRef(props.onSidebarCollapsedChange);
  onSidebarCollapsedChangeRef.current = props.onSidebarCollapsedChange;

  const collapsed = props.sidebarCollapsed ?? internalCollapsed;
  function setCollapsed(next: boolean) {
    if (props.onSidebarCollapsedChange) props.onSidebarCollapsedChange(next);
    else setInternalCollapsed(next);
  }

  useEffect(() => {
    const media = window.matchMedia("(max-width: 1000px)");
    function resize() {
      setCompact(media.matches);
      if (onSidebarCollapsedChangeRef.current) onSidebarCollapsedChangeRef.current(media.matches);
      else setInternalCollapsed(media.matches);
      props.onInspectorChange(false);
    }
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, [props.onInspectorChange]);

  useEffect(() => {
    if (compact || collapsed) {
      cleanupResizeRef.current?.();
    }
  }, [compact, collapsed]);

  useEffect(() => {
    return () => {
      cleanupResizeRef.current?.();
    };
  }, []);

  function startResize(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    cleanupResizeRef.current?.();
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    setResizing(true);
    let latest = startWidth;

    function onMove(moveEvent: PointerEvent) {
      const next = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(startWidth + (moveEvent.clientX - startX))));
      latest = next;
      setSidebarWidth(next);
    }

    function teardown(persist: boolean) {
      setResizing(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      if (cleanupResizeRef.current === cancelCleanup) {
        cleanupResizeRef.current = null;
      }
      if (persist) {
        try {
          localStorage.setItem(SIDEBAR_WIDTH_KEY, String(latest));
        } catch {
          // Ignore storage errors.
        }
      }
    }

    function onUp() {
      teardown(true);
    }

    function onCancel() {
      teardown(false);
    }

    function cancelCleanup() {
      teardown(false);
    }

    cleanupResizeRef.current = cancelCleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  }

  const isScrolled = props.scrolled ?? autoScrolled;
  const sidebarVisible = props.sidebarVisible ?? true;
  const sidebarOpen = sidebarVisible && !collapsed;
  const toggleSidebar = () => setCollapsed(!collapsed);

  const bodyContent = (
    <>
      <nav className="rail" aria-label="工作台">
        {props.rail}
      </nav>
      {sidebarVisible && (
        compact ? (
          <Sheet side="left" title="工作区列表" open={sidebarOpen} onOpenChange={open => setCollapsed(!open)}>
            <nav
              onClick={event => {
                const target = event.target as Element;
                if (
                  target.closest(
                    ".sidebar-filter-clear, .orca-bots-toggle, .orca-bots-add-btn, .orca-bot-folder-row, .orca-project-toggle, .orca-project-action-btn:not(.orca-project-new-chat-btn), .sidebar-terminal-close, .orca-restore-hidden-btn",
                  )
                ) {
                  return;
                }
                if (target.closest("button")) setCollapsed(true);
              }}
            >
              {props.sidebar}
            </nav>
          </Sheet>
        ) : (
          !collapsed && (
            <div
              className="sidebar-shell"
              data-resizing={resizing ? "true" : "false"}
              style={{ width: `${sidebarWidth}px` }}
            >
              <aside className="sidebar">{props.sidebar}</aside>
              <div
                className="sidebar-resizer"
                role="separator"
                aria-orientation="vertical"
                aria-label="调整侧栏宽度"
                aria-valuemin={SIDEBAR_MIN_WIDTH}
                aria-valuemax={SIDEBAR_MAX_WIDTH}
                aria-valuenow={sidebarWidth}
                onPointerDown={startResize}
                onDoubleClick={() => {
                  setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
                  try {
                    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(SIDEBAR_DEFAULT_WIDTH));
                  } catch {
                    // Ignore storage errors.
                  }
                }}
              />
            </div>
          )
        )
      )}
      <main
        onScrollCapture={event => {
          const target = event.target as HTMLElement | null;
          if (target && typeof target.scrollTop === "number") {
            setAutoScrolled(target.scrollTop > 4);
          }
        }}
      >
        {!desktop.isDesktop && (
          <header className="topbar" data-scrolled={isScrolled ? "true" : "false"}>
            {sidebarVisible && (
              <Button
                aria-label="切换侧栏"
                title="切换侧栏 (Ctrl+B)"
                aria-expanded={sidebarOpen}
                onClick={toggleSidebar}
              >
                <IconSidebarToggle size={16} />
              </Button>
            )}
            {props.title && <h2 className="grow truncate">{props.title}</h2>}
            {props.topbar}
            <Button
              aria-label="切换检查器"
              title="切换检查器"
              aria-expanded={props.inspectorOpen}
              onClick={() => props.onInspectorChange(!props.inspectorOpen)}
            >
              <IconInspectorToggle size={16} />
            </Button>
          </header>
        )}
        {props.children}
      </main>
      {compact ? (
        <Sheet side="right" title="检查器" open={props.inspectorOpen} onOpenChange={props.onInspectorChange}>
          {props.inspector}
        </Sheet>
      ) : (
        props.inspectorOpen && <aside className="inspector">{props.inspector}</aside>
      )}
    </>
  );

  return (
    <div
      className={desktop.isDesktop ? "workbench workbench-desktop" : "workbench"}
      data-desktop-platform={desktop.isDesktop ? desktop.platform : undefined}
    >
      {desktop.isDesktop && (
        <DesktopTitleBar
          controller={desktop.controller}
          platform={desktop.platform}
          isMaximized={desktop.isMaximized}
          isFullscreen={desktop.isFullscreen}
          onMinimize={desktop.minimize}
          onToggleMaximize={desktop.toggleMaximize}
          onClose={desktop.close}
          title={props.title}
          sidebarOpen={sidebarOpen}
          sidebarColumnWidth={sidebarVisible && !compact && !collapsed ? 48 + sidebarWidth : undefined}
          onToggleSidebar={sidebarVisible ? toggleSidebar : undefined}
          inspectorOpen={props.inspectorOpen}
          onToggleInspector={() => props.onInspectorChange(!props.inspectorOpen)}
          onOpenCommandPalette={props.onOpenCommandPalette}
          commandPaletteVisible={props.commandPaletteVisible}
          actions={props.topbar}
          scrolled={isScrolled}
        />
      )}
      <div className="workbench-body">{bodyContent}</div>
    </div>
  );
}
