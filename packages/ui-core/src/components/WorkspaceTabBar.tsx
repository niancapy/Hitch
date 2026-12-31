import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  IconAdapterMark,
  IconChat,
  IconClock,
  IconClose,
  IconLayoutSingle,
  IconLayoutSplitDown,
  IconLayoutSplitRight,
  IconPin,
  IconPlus,
  IconTerminal,
} from "../icons";
import { Button } from "../primitives";
import type { Layout } from "../Workbench";
import { resolveTabColorHex } from "./ContextMenu";

export type WorkspaceTabItem = {
  id: string;
  kind: "chat" | "terminal";
  label: string;
  adapterSlot?: string;
  status?: "idle" | "running" | "awaiting_permission" | "failed" | "exited";
  isDraft?: boolean;
  color?: string | null;
  pinned?: boolean;
};

export type WorkspaceEngineOption = {
  slotKey: string;
  label: string;
};

export type WorkspaceRecentThreadOption = {
  threadId: string;
  title: string;
  adapterSlot: string;
  updatedAtMs: number;
};

export type WorkspaceTabBarProps = {
  workspaceName: string;
  tabs: WorkspaceTabItem[];
  activeTabId: string | null;
  engines: WorkspaceEngineOption[];
  recentThreads: WorkspaceRecentThreadOption[];
  layout?: Layout;
  busy?: boolean;
  onLayout?: (layout: Layout) => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onTabContextMenu?: (tab: WorkspaceTabItem, event: MouseEvent) => void;
  onNewChat: (adapterSlot?: string) => void;
  onNewTerminal: () => void;
  onNewTui?: () => void;
  onOpenRecentThread: (threadId: string) => void;
};

export function WorkspaceTabBar({
  workspaceName,
  tabs,
  activeTabId,
  engines,
  recentThreads,
  layout = "single",
  busy = false,
  onLayout,
  onSelectTab,
  onCloseTab,
  onTabContextMenu,
  onNewChat,
  onNewTerminal,
  onNewTui,
  onOpenRecentThread,
}: WorkspaceTabBarProps) {
  const activeRef = useRef<HTMLDivElement>(null);
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number }>({ left: 16, top: 44 });

  useEffect(() => {
    const reveal = () => activeRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [activeTabId]);

  useLayoutEffect(() => {
    if (!menuOpen || !plusBtnRef.current) return;
    const updatePos = () => {
      if (!plusBtnRef.current) return;
      const rect = plusBtnRef.current.getBoundingClientRect();
      const menuWidth = menuRef.current?.getBoundingClientRect().width || 256;
      const vw = window.innerWidth || 1280;
      const pad = 10;
      let left = rect.left;
      if (left + menuWidth > vw - pad) {
        left = Math.max(pad, rect.right - menuWidth);
      }
      setMenuPos({ left, top: rect.bottom + 6 });
    };
    updatePos();
    window.addEventListener("resize", updatePos);
    window.addEventListener("scroll", updatePos, true);
    return () => {
      window.removeEventListener("resize", updatePos);
      window.removeEventListener("scroll", updatePos, true);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || plusBtnRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen]);

  function renderStatusDot(tab: WorkspaceTabItem) {
    if (tab.kind === "terminal") {
      return (
        <span
          className={`ws-tab-dot ${tab.status === "exited" ? "is-exited" : "is-terminal-running"}`}
          aria-hidden="true"
        />
      );
    }
    if (tab.status === "running") {
      return <span className="status-dot running" aria-hidden="true" />;
    }
    if (tab.status === "awaiting_permission") {
      return <span className="status-dot warn" aria-hidden="true" />;
    }
    if (tab.status === "failed") {
      return <span className="status-dot danger" aria-hidden="true" />;
    }
    return null;
  }

  return (
    <div className="ws-tabbar" role="region" aria-label={`${workspaceName} 标签页栏`}>
      <nav className="ws-tabbar-list" aria-label="会话标签">
        {tabs.map(tab => {
          const selected = tab.id === activeTabId;
          const colorHex = resolveTabColorHex(tab.color);
          return (
            <div
              key={tab.id}
              ref={selected ? activeRef : null}
              className={`ws-tab${selected ? " is-active" : ""}${tab.isDraft ? " is-draft" : ""}`}
              onContextMenu={e => onTabContextMenu?.(tab, e)}
              onAuxClick={e => {
                if (e.button === 1) {
                  e.preventDefault();
                  e.stopPropagation();
                  onCloseTab(tab.id);
                }
              }}
            >
              <button
                type="button"
                className="ws-tab-trigger"
                title={tab.label}
                aria-pressed={selected}
                onClick={() => onSelectTab(tab.id)}
              >
                {colorHex && (
                  <span
                    className="ws-tab-color-dot"
                    style={{ backgroundColor: colorHex }}
                    aria-hidden="true"
                  />
                )}
                {tab.pinned && <IconPin size={11} className="ws-tab-pin" />}
                <span className="ws-tab-icon" aria-hidden="true">
                  {tab.kind === "terminal" ? (
                    <IconTerminal size={13.5} />
                  ) : tab.adapterSlot ? (
                    <IconAdapterMark slot={tab.adapterSlot} size={13.5} />
                  ) : (
                    <IconChat size={13.5} />
                  )}
                </span>
                {renderStatusDot(tab)}
                <span className="ws-tab-label truncate">{tab.label}</span>
              </button>
              <button
                type="button"
                className="ws-tab-close"
                aria-label={`关闭 ${tab.label}`}
                title="关闭标签页"
                onClick={e => {
                  e.stopPropagation();
                  onCloseTab(tab.id);
                }}
              >
                <IconClose size={12} />
              </button>
            </div>
          );
        })}

        {/* Orca-style inline '+' New Tab button right after the last tab */}
        <button
          ref={plusBtnRef}
          type="button"
          className={`ws-tab-add-btn${menuOpen ? " is-open" : ""}`}
          aria-label="新建标签页"
          title="新建 Agent 对话或终端"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen(open => !open)}
        >
          <IconPlus size={14} />
        </button>
      </nav>

      {onLayout && tabs.length > 1 && (
        <div className="ws-tabbar-layout" aria-label="分屏布局">
          {(
            [
              ["single", "Single", IconLayoutSingle],
              ["right", "Split Right", IconLayoutSplitRight],
              ["down", "Split Down", IconLayoutSplitDown],
            ] as const
          ).map(([mode, label, Icon]) => (
            <Button
              key={mode}
              className="ws-layout-btn"
              title={label}
              aria-label={label}
              aria-pressed={layout === mode}
              onClick={() => onLayout(mode)}
            >
              <Icon size={14} />
            </Button>
          ))}
        </div>
      )}

      {menuOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="新建标签页菜单"
            className="ws-newtab-menu"
            style={{ left: `${menuPos.left}px`, top: `${menuPos.top}px` }}
          >
            <button
              type="button"
              role="menuitem"
              className="ws-newtab-item"
              onClick={() => {
                setMenuOpen(false);
                onNewChat();
              }}
            >
              <IconChat size={14.5} />
              <span className="ws-newtab-item-copy">
                <span className="ws-newtab-item-title">新建 Agent 对话</span>
                <span className="ws-newtab-item-desc">在当前工作区开启新会话</span>
              </span>
            </button>

            {engines.length > 1 && (
              <div className="ws-newtab-engines" role="group" aria-label="选择引擎快速新建">
                {engines.map(engine => (
                  <button
                    key={engine.slotKey}
                    type="button"
                    role="menuitem"
                    className="ws-newtab-engine-chip"
                    disabled={busy}
                    onClick={() => {
                      setMenuOpen(false);
                      onNewChat(engine.slotKey);
                    }}
                  >
                    <IconAdapterMark slot={engine.slotKey} size={13} />
                    <span className="truncate">{engine.label}</span>
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              role="menuitem"
              className="ws-newtab-item"
              disabled={busy}
              onClick={() => {
                setMenuOpen(false);
                onNewTerminal();
              }}
            >
              <IconTerminal size={14.5} />
              <span className="ws-newtab-item-copy">
                <span className="ws-newtab-item-title">新建终端</span>
                <span className="ws-newtab-item-desc">在工作区目录打开交互 Shell</span>
              </span>
            </button>

            {onNewTui && <button
              type="button" role="menuitem" className="ws-newtab-item" disabled={busy}
              onClick={() => { setMenuOpen(false); onNewTui(); }}
            >
              <IconTerminal size={14.5} />新建 TUI Worker
            </button>}

            {recentThreads.length > 0 && (
              <>
                <div className="ws-newtab-divider" />
                <div className="ws-newtab-section-label">
                  <IconClock size={12} />
                  <span>打开最近对话</span>
                </div>
                {recentThreads.slice(0, 5).map(recent => (
                  <button
                    key={recent.threadId}
                    type="button"
                    role="menuitem"
                    className="ws-newtab-recent-item"
                    onClick={() => {
                      setMenuOpen(false);
                      onOpenRecentThread(recent.threadId);
                    }}
                  >
                    <IconAdapterMark slot={recent.adapterSlot} size={13} />
                    <span className="truncate">{recent.title}</span>
                  </button>
                ))}
              </>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
