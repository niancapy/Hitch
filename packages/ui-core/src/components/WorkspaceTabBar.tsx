import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import {
  IconAdapterMark,
  IconChat,
  IconClose,
  IconHandoff,
  IconLayoutSingle,
  IconLayoutSplitDown,
  IconLayoutSplitRight,
  IconPin,
  IconPlus,
  IconTerminal,
} from "../icons";
import { Button } from "../primitives";
import type { Layout } from "../Workbench";
import { ChatPaneActions, type ChatDisplayPreferences } from "./ChatPaneActions";
import { ContextMenu, type ContextMenuEntry, type ContextMenuItemEntry, resolveTabColorHex } from "./ContextMenu";

export type WorkspaceTabItem = {
  id: string;
  kind: "chat" | "terminal";
  nodeId?: string;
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
  launchTui?: () => void;
};

export type WorkspaceRecentThreadOption = {
  threadId: string;
  title: string;
  adapterSlot: string;
  updatedAtMs: number;
};

export type WorkspaceCreateProps = {
  engines?: WorkspaceEngineOption[];
  engineHint?: string;
  onRetryEngines?: () => void;
  offline?: boolean;
  busy?: boolean;
  onNewChat: (adapterSlot?: string) => void;
  onNewTerminal: () => void;
  onNewTui?: () => void;
};

export function workspaceCreateGroups({ engines = [], busy, offline, onNewChat, onNewTerminal, onNewTui }: WorkspaceCreateProps) {
  const chat: ContextMenuItemEntry[] = [
    { type: "item", id: "chat", label: "新建 Agent 对话", icon: <IconChat size={15} />, disabled: offline, onSelect: () => onNewChat() },
  ];
  const terminal: ContextMenuItemEntry[] = [
    { type: "item", id: "shell", label: "新建终端", icon: <IconTerminal size={15} />, disabled: busy, onSelect: onNewTerminal },
  ];
  for (const { slotKey, label, launchTui } of engines) {
    const icon = <IconAdapterMark slot={slotKey} size={15} />;
    chat.push({ type: "item", id: "chat/" + slotKey, label: label + " 对话", icon, disabled: busy, onSelect: () => onNewChat(slotKey) });
    if (launchTui) {
      terminal.push({ type: "item", id: "tui/" + slotKey, label: label + " TUI", icon, disabled: busy, onSelect: launchTui });
    }
  }
  if (onNewTui) {
    terminal.push({ type: "item", id: "tui", label: "新建 TUI Worker", icon: <IconTerminal size={15} />, disabled: busy, onSelect: onNewTui });
  }
  return [{ label: "对话型（ACP）", items: chat }, { label: "终端型（PTY）", items: terminal }];
}

export function workspaceCreateMenu(props: WorkspaceCreateProps): ContextMenuEntry[] {
  const entries: ContextMenuEntry[] = workspaceCreateGroups(props).flatMap(({ label, items }) => [
    { type: "heading" as const, label }, ...items,
  ]);
  if (props.engineHint) entries.push({ type: "item", id: "hint", label: props.engineHint, disabled: true });
  return entries;
}

export type WorkspaceTabBarProps = WorkspaceCreateProps & {
  workspaceName: string;
  tabs: WorkspaceTabItem[];
  activeTabId: string | null;
  engines: WorkspaceEngineOption[];
  recentThreads: WorkspaceRecentThreadOption[];
  layout?: Layout;
  onHandoff?: () => void;
  compactActions?: boolean;
  chatPreferences?: ChatDisplayPreferences;
  onChatPreferencesChange?: (preferences: ChatDisplayPreferences) => void;
  onLayout?: (layout: Layout) => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onTabContextMenu?: (tab: WorkspaceTabItem, event: MouseEvent) => void;
  onOpenRecentThread: (threadId: string) => void;
  onCreateMenuOpenChange?: (open: boolean) => void;
};

export function WorkspaceTabBar({
  workspaceName,
  tabs,
  activeTabId,
  recentThreads,
  layout = "single",
  onLayout,
  onHandoff,
  compactActions,
  chatPreferences,
  onChatPreferencesChange,
  onSelectTab,
  onCloseTab,
  onTabContextMenu,
  onOpenRecentThread,
  onCreateMenuOpenChange,
  onRetryEngines,
  engines, engineHint, offline, busy, onNewChat, onNewTerminal, onNewTui,
}: WorkspaceTabBarProps) {
  const activeRef = useRef<HTMLDivElement>(null);
  const [trigger, setTrigger] = useState<HTMLButtonElement>();
  const anchor = trigger?.getBoundingClientRect();
  const closeMenu = useCallback(() => setTrigger(undefined), []);
  useEffect(() => {
    if (!trigger) return;
    onCreateMenuOpenChange?.(true);
    return () => onCreateMenuOpenChange?.(false);
  }, [trigger, onCreateMenuOpenChange]);

  const menu = useMemo(() => {
    if (!trigger) return [];
    const items = workspaceCreateMenu({ engines, engineHint, offline, busy, onNewChat, onNewTerminal, onNewTui });
    if (recentThreads.length) items.push({ type: "heading", label: "打开最近对话" });
    for (const recent of recentThreads.slice(0, 5)) {
      items.push({ type: "item", id: "recent/" + recent.threadId, label: recent.title,
        icon: <IconAdapterMark slot={recent.adapterSlot} size={14} />,
        onSelect: () => onOpenRecentThread(recent.threadId) });
    }
    return items;
  }, [trigger, engines, engineHint, offline, busy, onNewChat, onNewTerminal, onNewTui, recentThreads, onOpenRecentThread]);

  useEffect(() => {
    const reveal = () => activeRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [activeTabId]);

  function renderStatusDot(tab: WorkspaceTabItem) {
    if (tab.kind === "terminal") {
      if (!tab.status) return null;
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
                title={tab.kind === "terminal" && tab.status === "running" ? "停止终端并关闭标签" : "关闭标签页"}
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
          type="button"
          className={`ws-tab-add-btn${trigger ? " is-open" : ""}`}
          aria-label="新建标签页"
          title="新建 Agent 对话或终端"
          aria-haspopup="menu"
          aria-expanded={!!trigger}
          onClick={event => {
            if (trigger) return closeMenu();
            onRetryEngines?.();
            setTrigger(event.currentTarget);
          }}
        >
          <IconPlus size={14} />
        </button>
      </nav>

      {compactActions && <ChatPaneActions busy={busy} onHandoff={onHandoff} layout={layout}
        onLayout={tabs.length > 1 ? onLayout : undefined}
        preferences={chatPreferences} onPreferencesChange={onChatPreferencesChange} />}
      {!compactActions && onHandoff && <Button className="ws-handoff" aria-label="交接" title="交接" onClick={onHandoff} disabled={busy}>
        <IconHandoff size={15} /><span>交接</span>
      </Button>}
      {!compactActions && onLayout && tabs.length > 1 && (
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

      {anchor && <ContextMenu open trigger={trigger} x={anchor.left} y={anchor.bottom + 6}
        ariaLabel="新建标签页菜单" items={menu} onClose={closeMenu} />}
    </div>
  );
}
