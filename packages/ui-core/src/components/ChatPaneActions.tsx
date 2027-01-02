import { useEffect, useRef, useState } from "react";
import { detectDesktopPlatform } from "../desktopWindow";
import { readDisplayPreference, writeDisplayPreference } from "../displayPreferences";
import { IconHandoff, IconLayoutSplitRight, IconMinus, IconPlus, IconRollback, IconSettings } from "../icons";
import type { Layout } from "../Workbench";
import { ContextMenu, formatMenuShortcut, type ContextMenuEntry } from "./ContextMenu";

const DISPLAY_KEY = "hitch.chat.display";
const DEFAULT_SIZE = 13;
const MIN_SIZE = 11;
const MAX_SIZE = 18;
const widths = [["comfortable", "舒适"], ["wide", "宽"], ["full", "全宽"]] as const;

export type ChatDisplayPreferences = {
  fontSizePx: number;
  readingWidth: typeof widths[number][0];
};

function clampSize(size: number) {
  return Math.max(MIN_SIZE, Math.min(MAX_SIZE, Math.round(size)));
}

function sanitizeDisplay(value: unknown): ChatDisplayPreferences {
  const raw = value as Partial<ChatDisplayPreferences> | null;
  const size = raw?.fontSizePx;
  return {
    fontSizePx: typeof size === "number" && Number.isFinite(size) ? clampSize(size) : DEFAULT_SIZE,
    readingWidth: widths.find(([id]) => id === raw?.readingWidth)?.[0] ?? "comfortable",
  };
}

export function readChatDisplayPreferences(): ChatDisplayPreferences {
  return sanitizeDisplay(readDisplayPreference(DISPLAY_KEY));
}

export function writeChatDisplayPreferences(preferences: ChatDisplayPreferences) {
  writeDisplayPreference(DISPLAY_KEY, sanitizeDisplay(preferences));
}

export function chatFontSizeForShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey"> & {
    shiftKey?: boolean;
    isComposing?: boolean;
    nativeEvent?: { isComposing?: boolean };
    target?: EventTarget | null;
  },
  size: number,
) {
  if (event.ctrlKey === event.metaKey || event.altKey || event.isComposing || event.nativeEvent?.isComposing) return;
  if (event.target instanceof Element &&
    event.target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), .xterm")) return;
  if (event.key === "=" || event.key === "+") return clampSize(size + 1);
  if (event.shiftKey) return;
  if (event.key === "-") return clampSize(size - 1);
  if (event.key === "0") return DEFAULT_SIZE;
}

export type ChatPaneActionsProps = {
  onHandoff?: () => void;
  busy?: boolean;
  layout?: Layout;
  onLayout?: (layout: Layout) => void;
  preferences?: ChatDisplayPreferences;
  onPreferencesChange?: (preferences: ChatDisplayPreferences) => void;
};

export function ChatPaneActions({
  onHandoff, busy, layout, onLayout, preferences, onPreferencesChange,
}: ChatPaneActionsProps) {
  const [local, setLocal] = useState(readChatDisplayPreferences);
  const [trigger, setTrigger] = useState<HTMLButtonElement>();
  const focusFrame = useRef<number | undefined>(undefined);
  const { fontSizePx, readingWidth } = preferences ? sanitizeDisplay(preferences) : local;
  const split = layout === "right";
  const anchor = trigger?.getBoundingClientRect();

  function change(patch: Partial<ChatDisplayPreferences>) {
    const next = { fontSizePx, readingWidth, ...patch };
    if (!preferences) {
      setLocal(next);
      writeChatDisplayPreferences(next);
    }
    onPreferencesChange?.(next);
  }

  function cancelFocusFrame() {
    if (focusFrame.current !== undefined) cancelAnimationFrame(focusFrame.current);
  }
  useEffect(() => cancelFocusFrame, []);

  function close() {
    cancelFocusFrame();
    setTrigger(undefined);
    trigger?.focus({ preventScroll: true });
    // Native mousedown can clear focus after the menu dismisses on pointerdown.
    focusFrame.current = requestAnimationFrame(() => {
      focusFrame.current = undefined;
      if (document.activeElement === document.body) trigger?.focus({ preventScroll: true });
    });
  }

  function settings(): ContextMenuEntry[] {
    const platform = /Mac|iPhone|iPad/.test(navigator.platform) ? "macos" : detectDesktopPlatform();
    return [
      { type: "heading", label: "文字大小", value: fontSizePx + " px" },
      { type: "item", id: "increase", label: "增大字体大小", icon: <IconPlus />, keepOpen: true,
        shortcut: formatMenuShortcut("=", platform), disabled: fontSizePx === MAX_SIZE,
        onSelect: () => change({ fontSizePx: fontSizePx + 1 }) },
      { type: "item", id: "decrease", label: "减小字体大小", icon: <IconMinus />, keepOpen: true,
        shortcut: formatMenuShortcut("-", platform), disabled: fontSizePx === MIN_SIZE,
        onSelect: () => change({ fontSizePx: fontSizePx - 1 }) },
      { type: "item", id: "reset", label: "重置", icon: <IconRollback />, keepOpen: true,
        shortcut: formatMenuShortcut("0", platform), disabled: fontSizePx === DEFAULT_SIZE,
        onSelect: () => change({ fontSizePx: DEFAULT_SIZE }) },
      { type: "heading", label: "宽度" },
      ...widths.map(([id, label]) => ({
        type: "item" as const, id, label, radioChecked: readingWidth === id, keepOpen: true,
        onSelect: () => change({ readingWidth: id }),
      })),
    ];
  }

  return <div className="chat-pane-actions" onKeyDown={event => {
    const size = chatFontSizeForShortcut(event, fontSizePx);
    if (size == null || event.defaultPrevented) return;
    event.preventDefault();
    if (size !== fontSizePx) change({ fontSizePx: size });
  }}>
    {onHandoff && <button type="button" aria-label="交接" title="交接" onClick={onHandoff} disabled={busy}>
      <IconHandoff />
    </button>}
    <button type="button" aria-label="向右拆分" title="向右拆分" aria-pressed={split} disabled={!onLayout}
      onClick={() => onLayout?.(split ? "single" : "right")}>
      <IconLayoutSplitRight />
    </button>
    <button type="button" aria-label="聊天设置" title="聊天设置" aria-haspopup="menu" aria-expanded={!!trigger}
      onClick={event => trigger ? close() : setTrigger(event.currentTarget)}>
      <IconSettings />
    </button>
    {anchor && <ContextMenu open compact className="chat-display-menu" ariaLabel="聊天设置"
      trigger={trigger} x={anchor.right} y={anchor.bottom + 6} items={settings()} onClose={close} />}
  </div>;
}
