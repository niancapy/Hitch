import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { ThreadSummary } from "@hitch/protocol";
import { DesktopTitleBar } from "./components/DesktopTitleBar";
import { resolveTabColorHex } from "./components/ContextMenu";
import { useDesktopWindowState, type DesktopWindowController } from "./desktopWindow";
import { readDisplayPreference, writeDisplayPreference } from "./displayPreferences";
import {
  IconChat,
  IconClose,
  IconLayoutSingle,
  IconLayoutSplitDown,
  IconLayoutSplitRight,
  IconPin,
  IconSearch,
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
export const INSPECTOR_WIDTH_KEY = "hitch.inspector.width";
const INSPECTOR_MIN_WIDTH = 260;
const INSPECTOR_MAX_WIDTH = 900;
const INSPECTOR_DEFAULT_WIDTH = 360;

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

function readStoredWidth(key: string, min: number, max: number, fallback: number): number {
  const width = readDisplayPreference(key);
  return typeof width === "number" && Number.isFinite(width)
    ? Math.min(max, Math.max(min, Math.round(width))) : fallback;
}

type WorkbenchProps = {
  rail: ReactNode;
  sidebar: ReactNode;
  topbar: ReactNode;
  tabs?: ReactNode;
  history?: ReactNode;
  drawer?: ReactNode;
  sidebarTitle?: string;
  zen?: boolean;
  onReturnToWorkspace?: () => void;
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
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readStoredWidth(SIDEBAR_WIDTH_KEY, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH, SIDEBAR_DEFAULT_WIDTH));
  const [inspectorWidth, setInspectorWidth] = useState(() =>
    readStoredWidth(INSPECTOR_WIDTH_KEY, INSPECTOR_MIN_WIDTH, INSPECTOR_MAX_WIDTH, INSPECTOR_DEFAULT_WIDTH));
  const [drawerHeight, setDrawerHeight] = useState(260);
  const [resizing, setResizing] = useState("");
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

  useEffect(() => () => cleanupResizeRef.current?.(), [
    compact, collapsed, props.sidebarVisible, props.inspectorOpen, Boolean(props.drawer), props.zen,
  ]);

  function separator(
    label: string, value: number, update: (n: number) => void,
    min: number, max: number, initial: number, side: "left" | "right" | "bottom",
  ) {
    const vertical = side !== "bottom";
    const direction = side === "left" ? 1 : -1;
    function resize(next: number, persist = true) {
      const size = Math.max(min, Math.min(max, Math.round(next)));
      update(size);
      if (vertical && persist) {
        writeDisplayPreference(side === "left" ? SIDEBAR_WIDTH_KEY : INSPECTOR_WIDTH_KEY, size);
      }
    }
    return <div
      className={side === "left" ? "sidebar-resizer" : "stage-resizer"}
      role="separator" tabIndex={0} aria-label={label}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-valuemin={min} aria-valuemax={max} aria-valuenow={value}
      onDoubleClick={() => resize(initial)}
      onKeyDown={e => {
        const step = e.key === (vertical ? "ArrowLeft" : "ArrowUp") ? -1
          : e.key === (vertical ? "ArrowRight" : "ArrowDown") ? 1 : 0;
        if (step) {
          e.preventDefault();
          resize(value + direction * step * 12);
        }
      }}
      onPointerDown={e => {
        e.preventDefault();
        cleanupResizeRef.current?.();
        setResizing(side);
        const axis = vertical ? "clientX" : "clientY";
        const start = e[axis];
        let startSize = value;
        let dragMax = max;
        if (side === "right") {
          // The stage caps the visible inspector at 55% even when a wider preference was saved.
          const stageWidth = e.currentTarget.parentElement?.getBoundingClientRect().width;
          const actualWidth = e.currentTarget.nextElementSibling?.getBoundingClientRect().width;
          if (stageWidth) dragMax = Math.max(min, Math.min(max, Math.floor(stageWidth * 0.55)));
          startSize = Math.min(value, actualWidth || value, dragMax);
        }
        let latest = startSize;
        function move(event: PointerEvent) {
          latest = Math.min(dragMax, startSize + direction * (event[axis] - start));
          resize(latest, false);
        }
        function finish() {
          resize(latest);
          cancel();
        }
        function cancel() {
          setResizing("");
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", finish);
          window.removeEventListener("pointercancel", cancel);
          cleanupResizeRef.current = null;
        }
        cleanupResizeRef.current = cancel;
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", finish);
        window.addEventListener("pointercancel", cancel);
      }}
    />;
  }

  const isScrolled = props.scrolled ?? autoScrolled;
  const sidebarVisible = props.sidebarVisible ?? true;
  const sidebarOpen = sidebarVisible && !collapsed && !props.zen;
  const toggleSidebar = () => setCollapsed(!collapsed);

  const bodyContent = (
    <>
      <nav className="rail" aria-label="工作台">
        {props.rail}
      </nav>
      {sidebarVisible && (
        compact ? (
          <Sheet side="left" title={props.sidebarTitle ?? "工作区列表"} open={sidebarOpen} onOpenChange={open => setCollapsed(!open)}>
            <nav
              onClick={event => {
                const target = event.target as Element;
                if (target.closest(".thread, [data-close-sidebar]")) setCollapsed(true);
              }}
            >
              {props.sidebar}
            </nav>
          </Sheet>
        ) : (
          sidebarOpen && (
            <div
              className="sidebar-shell"
              data-resizing={resizing === "left" ? "true" : "false"}
              style={{ width: `${sidebarWidth}px` }}
            >
              <aside className="sidebar">{props.sidebar}</aside>
              {separator("调整侧栏宽度", sidebarWidth, setSidebarWidth,
                SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH, SIDEBAR_DEFAULT_WIDTH, "left")}
            </div>
          )
        )
      )}
      <div className="orca-stage" data-inset={!sidebarOpen || compact} data-resizing={resizing}>
        <div className="stage-center">
          <main
            onScrollCapture={event => {
              const target = event.target as HTMLElement | null;
              if (target && typeof target.scrollTop === "number") {
                setAutoScrolled(target.scrollTop > 4);
              }
            }}
          >
            {props.children}
          </main>
          {props.drawer && <>
            {separator("调整终端高度", drawerHeight, setDrawerHeight, 130, 720, 260, "bottom")}
            <div className="stage-drawer" style={{ height: drawerHeight }}>{props.drawer}</div>
          </>}
        </div>
        {compact ? (
          <Sheet side="right" title="检查器" open={props.inspectorOpen} onOpenChange={props.onInspectorChange}>
            {props.inspector}
          </Sheet>
        ) : props.inspectorOpen && <>
          {separator("调整检查器宽度", inspectorWidth, setInspectorWidth,
            INSPECTOR_MIN_WIDTH, INSPECTOR_MAX_WIDTH, INSPECTOR_DEFAULT_WIDTH, "right")}
          <aside className="inspector" style={{ width: inspectorWidth }}>{props.inspector}</aside>
        </>}
      </div>
    </>
  );

  return (
    <div
      className={desktop.isDesktop ? "workbench workbench-desktop" : "workbench"}
      data-zen={Boolean(props.zen)}
      data-desktop-platform={desktop.isDesktop ? desktop.platform : undefined}
    >
      <DesktopTitleBar
        controller={desktop.controller}
        platform={desktop.platform}
        isMaximized={desktop.isMaximized}
        isFullscreen={desktop.isFullscreen}
        onMinimize={desktop.minimize}
        onToggleMaximize={desktop.toggleMaximize}
        onClose={desktop.close}
        title={props.title}
        tabs={props.tabs}
        history={props.history}
        sidebarOpen={sidebarVisible ? sidebarOpen : undefined}
        sidebarColumnWidth={sidebarOpen && !compact ? 44 + sidebarWidth : undefined}
        onToggleSidebar={sidebarVisible ? toggleSidebar : props.onReturnToWorkspace}
        inspectorOpen={props.inspectorOpen}
        onToggleInspector={sidebarVisible && props.inspector !== null && !props.zen ? () => props.onInspectorChange(!props.inspectorOpen) : undefined}
        onOpenCommandPalette={props.onOpenCommandPalette}
        commandPaletteVisible={props.commandPaletteVisible}
        actions={props.topbar}
        scrolled={isScrolled}
      />
      <div className="workbench-body">{bodyContent}</div>
    </div>
  );
}
