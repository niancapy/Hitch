import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { DesktopPlatform } from "../desktopWindow";
import { IconCheck, IconChevronRight } from "../icons";

export type ContextMenuSwatch = {
  id: string;
  label: string;
  color: string | null;
};

export const TAB_COLOR_SWATCHES: ContextMenuSwatch[] = [
  { id: "", label: "无颜色", color: null },
  { id: "blue", label: "蓝色", color: "#2E7CF6" },
  { id: "purple", label: "紫色", color: "#A24CF7" },
  { id: "pink", label: "粉色", color: "#EC4899" },
  { id: "red", label: "红色", color: "#EF4444" },
  { id: "orange", label: "橙色", color: "#F97316" },
];

export function resolveTabColorHex(colorId?: string | null): string | null {
  if (!colorId) return null;
  return TAB_COLOR_SWATCHES.find(s => s.id === colorId)?.color ?? null;
}

export type ContextMenuItemEntry = {
  type: "item";
  id: string;
  label: string;
  icon?: ReactNode;
  shortcut?: string;
  description?: string;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  radioChecked?: boolean;
  keepOpen?: boolean;
  onSelect?: () => void;
  submenu?: ContextMenuEntry[];
};

export type ContextMenuEntry =
  | ContextMenuItemEntry
  | { type: "separator"; id?: string }
  | { type: "heading"; label: string; value?: string }
  | {
      type: "swatches";
      id: string;
      label: string;
      selectedId: string;
      options: ContextMenuSwatch[];
      onSelect: (swatchId: string) => void;
    };

export type ContextMenuState = {
  x: number;
  y: number;
  items: ContextMenuEntry[];
  ariaLabel?: string;
};

export function formatMenuShortcut(key: string, platform: DesktopPlatform): string {
  const upper = key.toUpperCase();
  return platform === "macos" ? `⌘${upper}` : `Ctrl+${upper}`;
}

export function shouldIgnoreContextMenuEvent(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea") return true;
  if (target.closest("input, textarea, [contenteditable='true']")) return true;
  return false;
}

function clampMenuPosition(x: number, y: number, width: number, height: number) {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const pad = 8;
  const w = width > 0 ? width : 220;
  const h = height > 0 ? height : 200;
  let left = x;
  let top = y;
  if (left + w > vw - pad) {
    left = Math.max(pad, x - w);
    if (left + w > vw - pad) left = Math.max(pad, vw - w - pad);
  }
  if (top + h > vh - pad) {
    top = Math.max(pad, y - h);
    if (top + h > vh - pad) top = Math.max(pad, vh - h - pad);
  }
  return { left, top };
}

function clampSubmenuPosition(anchor: DOMRect, width: number, height: number) {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const pad = 8;
  const w = width > 0 ? width : 196;
  const h = height > 0 ? height : 140;
  let left = anchor.right - 2;
  if (left + w > vw - pad) {
    left = Math.max(pad, anchor.left - w + 2);
  }
  let top = anchor.top - 4;
  if (top + h > vh - pad) {
    top = Math.max(pad, vh - h - pad);
  }
  return { left, top };
}

function navigableIndices(items: ContextMenuEntry[]): number[] {
  const out: number[] = [];
  items.forEach((entry, index) => {
    if (entry.type === "item" && !entry.disabled) out.push(index);
  });
  return out;
}

// Remote engine rows can arrive between an arrow key and Enter.
function menuIndex(items: ContextMenuEntry[], id?: string) {
  return id === undefined ? -1 : items.findIndex(item => item.type === "item" && item.id === id && !item.disabled);
}

function menuId(items: ContextMenuEntry[], index: number) {
  const entry = items[index];
  return entry?.type === "item" ? entry.id : undefined;
}

type SubmenuProps = {
  items: ContextMenuEntry[];
  anchorRect: DOMRect;
  focusOnOpen?: boolean;
  focusNonce?: number;
  onCloseAll: () => void;
  onCloseSubmenu: () => void;
};

function ContextSubmenu({ items, anchorRect, focusOnOpen, focusNonce, onCloseAll, onCloseSubmenu }: SubmenuProps) {
  const subRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(() => clampSubmenuPosition(anchorRect, 196, 140));
  const first = navigableIndices(items)[0] ?? -1;
  const [activeId, setActiveId] = useState(menuId(items, first));
  const activeIndex = menuIndex(items, activeId);

  useLayoutEffect(() => {
    const el = subRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setPos(clampSubmenuPosition(anchorRect, rect.width, rect.height));
  }, [anchorRect, items]);

  useEffect(() => {
    if (!focusOnOpen) return;
    setActiveId(menuId(items, first));
    const firstBtn = first >= 0
      ? (subRef.current?.querySelector(`[data-submenu-idx="${first}"]`) as HTMLElement | null)
      : null;
    (firstBtn ?? subRef.current)?.focus({ preventScroll: true });
  }, [focusOnOpen, focusNonce, first]);

  function moveFocusTo(index: number) {
    setActiveId(menuId(items, index));
    const btn = subRef.current?.querySelector(`[data-submenu-idx="${index}"]`) as HTMLElement | null;
    btn?.focus({ preventScroll: true });
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const indices = navigableIndices(items);
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      onCloseSubmenu();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCloseAll();
      return;
    }
    if (!indices.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      const posIdx = indices.indexOf(activeIndex);
      moveFocusTo(indices[(posIdx + 1) % indices.length]!);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const posIdx = indices.indexOf(activeIndex);
      moveFocusTo(indices[(posIdx - 1 + indices.length) % indices.length]!);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      const entry = items[activeIndex];
      if (entry && entry.type === "item" && !entry.disabled && entry.onSelect) {
        entry.onSelect();
        if (!entry.keepOpen) onCloseAll();
      }
    }
  }

  return (
    <div
      ref={subRef}
      role="menu"
      aria-label="子菜单"
      tabIndex={-1}
      className="hitch-context-menu hitch-context-submenu"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onKeyDown={handleKeyDown}
    >
      {items.map((entry, idx) => {
        if (entry.type === "separator") {
          return <div key={entry.id ?? `sep-${idx}`} role="separator" className="hitch-context-menu-separator" />;
        }
        if (entry.type === "swatches" || entry.type === "heading") return null;
        const className = [
          "hitch-context-menu-item",
          entry.danger ? "is-danger" : "",
          entry.disabled ? "is-disabled" : "",
          activeIndex === idx ? "is-active" : "",
        ].filter(Boolean).join(" ");
        return (
          <button
            key={entry.id}
            type="button"
            role={entry.radioChecked == null ? "menuitem" : "menuitemradio"}
            aria-checked={entry.radioChecked}
            data-submenu-idx={idx}
            className={className}
            disabled={entry.disabled}
            aria-disabled={entry.disabled ? "true" : undefined}
            onMouseEnter={() => { if (!entry.disabled) setActiveId(entry.id); }}
            onClick={e => {
              e.stopPropagation();
              if (entry.disabled) return;
              entry.onSelect?.();
              if (!entry.keepOpen) onCloseAll();
            }}
          >
            {entry.icon && <span className="hitch-context-menu-icon">{entry.icon}</span>}
            <span className="hitch-context-menu-label">{entry.label}</span>
            {entry.checked && <IconCheck size={13} className="hitch-context-menu-check" />}
            {entry.shortcut && <span className="hitch-context-menu-shortcut">{entry.shortcut}</span>}
          </button>
        );
      })}
    </div>
  );
}

export type ContextMenuProps = {
  className?: string;
  open: boolean;
  x: number;
  y: number;
  items: ContextMenuEntry[];
  ariaLabel?: string;
  portalContainer?: HTMLElement | null;
  trigger?: HTMLElement;
  returnFocusTo?: HTMLElement;
  compact?: boolean;
  onClose: () => void;
};

function resolveDefaultPortalContainer(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const openDialog = document.querySelector<HTMLElement>("[role='dialog'][data-state='open']");
  if (openDialog) return openDialog;
  return document.body;
}

export function ContextMenu({
  className,
  open,
  x,
  y,
  items,
  ariaLabel = "上下文菜单",
  portalContainer,
  trigger,
  returnFocusTo = trigger,
  compact,
  onClose,
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const menuIdPrefix = useId();
  const [pos, setPos] = useState(() => clampMenuPosition(x, y, 224, 240));
  const [activeId, setActiveId] = useState<string>();
  const activeIndex = menuIndex(items, activeId);
  const [submenuState, setSubmenuState] = useState<{
    id: string;
    rect: DOMRect;
    focusOnOpen?: boolean;
    focusNonce: number;
  } | null>(null);
  const submenuNonceRef = useRef(0);
  const submenuIndex = menuIndex(items, submenuState?.id);

  useLayoutEffect(() => {
    if (!open) return;
    setActiveId(undefined);
    setSubmenuState(null);
    menuRef.current?.focus({ preventScroll: true });
  }, [open, x, y]);

  useLayoutEffect(() => {
    if (!open) return;
    const el = menuRef.current;
    if (!el) {
      setPos(clampMenuPosition(x, y, 224, 240));
      return;
    }
    const rect = el.getBoundingClientRect();
    setPos(clampMenuPosition(x, y, rect.width, rect.height));
  }, [open, x, y, items]);

  useEffect(() => {
    if (!open) return;
    const isInsideMenu = (target: EventTarget | null) => {
      if (!(target instanceof Node)) return false;
      return Boolean(
        menuRef.current?.contains(target) ||
        (target instanceof Element && target.closest(".hitch-context-submenu")),
      );
    };
    const handlePointerDown = (e: MouseEvent | PointerEvent) => {
      if (isInsideMenu(e.target) || (e.target instanceof Node && trigger?.contains(e.target))) return;
      onClose();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        returnFocusTo?.focus({ preventScroll: true });
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (e.key === "," || lower === "k" || lower === "b") {
          onClose();
        }
      }
    };
    const handleDismiss = () => onClose();
    const handleScroll = (e: Event) => {
      if (isInsideMenu(e.target)) return;
      onClose();
    };
    const handleVisibility = () => {
      if (document.hidden) onClose();
    };
    const handleOtherContextMenu = (e: MouseEvent) => {
      if (isInsideMenu(e.target)) {
        e.preventDefault();
        return;
      }
      onClose();
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleDismiss);
    window.addEventListener("blur", handleDismiss);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("contextmenu", handleOtherContextMenu, true);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleDismiss);
      window.removeEventListener("blur", handleDismiss);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("contextmenu", handleOtherContextMenu, true);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [open, onClose, trigger, returnFocusTo]);

  if (!open || items.length === 0) return null;

  function openSubmenuFor(idx: number, target: HTMLElement, focusOnOpen = false) {
    const entry = items[idx];
    if (!entry || entry.type !== "item" || entry.disabled || !entry.submenu?.length) {
      setSubmenuState(null);
      return;
    }
    setSubmenuState({
      id: entry.id,
      rect: target.getBoundingClientRect(),
      focusOnOpen,
      focusNonce: ++submenuNonceRef.current,
    });
  }

  function handleMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const indices = navigableIndices(items);
    if (!indices.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const posIdx = indices.indexOf(activeIndex);
      const next = posIdx < 0 ? indices[0]! : indices[(posIdx + 1) % indices.length]!;
      menuRef.current?.querySelector(`[data-menu-idx="${next}"]`)?.scrollIntoView?.({ block: "nearest" });
      setActiveId(menuId(items, next));
      setSubmenuState(null);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const posIdx = indices.indexOf(activeIndex);
      const prev = posIdx < 0 ? indices[indices.length - 1]! : indices[(posIdx - 1 + indices.length) % indices.length]!;
      menuRef.current?.querySelector(`[data-menu-idx="${prev}"]`)?.scrollIntoView?.({ block: "nearest" });
      setActiveId(menuId(items, prev));
      setSubmenuState(null);
    } else if (e.key === "ArrowRight") {
      const entry = items[activeIndex];
      if (entry && entry.type === "item" && !entry.disabled && entry.submenu?.length) {
        e.preventDefault();
        const el = menuRef.current?.querySelector(`[data-menu-idx="${activeIndex}"]`) as HTMLElement | null;
        if (el) openSubmenuFor(activeIndex, el, true);
      }
    } else if (e.key === "ArrowLeft") {
      if (submenuState) {
        e.preventDefault();
        const prevIdx = submenuIndex;
        setSubmenuState(null);
        const parentBtn = menuRef.current?.querySelector(`[data-menu-idx="${prevIdx}"]`) as HTMLElement | null;
        (parentBtn ?? menuRef.current)?.focus({ preventScroll: true });
      }
    } else if (e.key === "Enter" || e.key === " ") {
      const entry = items[activeIndex];
      if (!entry || entry.type !== "item" || entry.disabled) return;
      e.preventDefault();
      if (entry.submenu?.length) {
        const el = menuRef.current?.querySelector(`[data-menu-idx="${activeIndex}"]`) as HTMLElement | null;
        if (el) openSubmenuFor(activeIndex, el, true);
      } else {
        entry.onSelect?.();
        if (!entry.keepOpen) onClose();
      }
    }
  }

  const activeSubmenuEntry = submenuState ? items[submenuIndex] : undefined;

  const content = (
    <>
      <div
        ref={menuRef}
        role="menu"
        aria-label={ariaLabel}
        aria-activedescendant={activeIndex >= 0 ? menuIdPrefix + activeIndex : undefined}
        tabIndex={-1}
        className={className ? "hitch-context-menu " + className : "hitch-context-menu"} data-compact={compact}
        style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
        onKeyDown={handleMenuKeyDown}
        onContextMenu={e => e.preventDefault()}
      >
        {items.map((entry, idx) => {
          if (entry.type === "separator") {
            return <div key={entry.id ?? `sep-${idx}`} role="separator" className="hitch-context-menu-separator" />;
          }
          if (entry.type === "heading") {
            return <div key={entry.label} className="hitch-context-menu-heading">
              {entry.label}{entry.value && <span className="tabular">{entry.value}</span>}
            </div>;
          }
          if (entry.type === "swatches") {
            return (
              <div key={entry.id} className="hitch-context-menu-swatches" role="group" aria-label={entry.label}>
                <div className="hitch-context-menu-swatches-label">{entry.label}</div>
                <div className="hitch-context-menu-swatches-row">
                  {entry.options.map(opt => {
                    const selected = entry.selectedId === opt.id;
                    return (
                      <button
                        key={opt.id || "none"}
                        type="button"
                        className={`hitch-context-swatch${opt.color === null ? " is-none" : ""}${selected ? " is-selected" : ""}`}
                        aria-label={opt.label}
                        aria-pressed={selected}
                        title={opt.label}
                        style={opt.color ? { backgroundColor: opt.color } : undefined}
                        onClick={e => {
                          e.stopPropagation();
                          entry.onSelect(opt.id);
                          onClose();
                        }}
                      >
                        {opt.color === null && (
                          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                            <circle cx="8" cy="8" r="6" />
                            <path d="M4 4l8 8" />
                          </svg>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          }

          const hasSubmenu = Boolean(entry.submenu?.length);
          const className = [
            "hitch-context-menu-item",
            entry.danger ? "is-danger" : "",
            entry.disabled ? "is-disabled" : "",
            activeIndex === idx || submenuIndex === idx ? "is-active" : "",
          ].filter(Boolean).join(" ");

          return (
            <button
              key={entry.id}
              type="button"
              role={entry.radioChecked == null ? "menuitem" : "menuitemradio"}
              aria-checked={entry.radioChecked}
              data-menu-idx={idx}
              id={menuIdPrefix + idx}
              title={entry.description}
              aria-description={entry.description}
              className={className}
              disabled={entry.disabled}
              aria-disabled={entry.disabled ? "true" : undefined}
              aria-haspopup={hasSubmenu ? "menu" : undefined}
              aria-expanded={hasSubmenu ? submenuIndex === idx : undefined}
              onMouseEnter={e => {
                if (entry.disabled) {
                  setSubmenuState(null);
                  return;
                }
                setActiveId(entry.id);
                if (hasSubmenu) openSubmenuFor(idx, e.currentTarget);
                else setSubmenuState(null);
              }}
              onClick={e => {
                e.stopPropagation();
                if (entry.disabled) return;
                if (hasSubmenu) {
                  openSubmenuFor(idx, e.currentTarget);
                  return;
                }
                entry.onSelect?.();
                if (entry.keepOpen) menuRef.current?.focus({ preventScroll: true });
                else onClose();
              }}
            >
              {entry.icon && <span className="hitch-context-menu-icon">{entry.icon}</span>}
              <span className="hitch-context-menu-label">{entry.label}</span>
              {entry.checked && <IconCheck size={13} className="hitch-context-menu-check" />}
              {entry.shortcut && <span className="hitch-context-menu-shortcut">{entry.shortcut}</span>}
              {hasSubmenu && <IconChevronRight size={13} className="hitch-context-menu-chevron" />}
            </button>
          );
        })}
      </div>

      {submenuState && activeSubmenuEntry?.type === "item" && activeSubmenuEntry.submenu && (
        <ContextSubmenu
          items={activeSubmenuEntry.submenu}
          anchorRect={submenuState.rect}
          focusOnOpen={submenuState.focusOnOpen}
          focusNonce={submenuState.focusNonce}
          onCloseAll={onClose}
          onCloseSubmenu={() => {
            const prevIdx = submenuIndex;
            setSubmenuState(null);
            const parentBtn = menuRef.current?.querySelector(`[data-menu-idx="${prevIdx}"]`) as HTMLElement | null;
            (parentBtn ?? menuRef.current)?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );

  const container = portalContainer ?? resolveDefaultPortalContainer();
  return container ? createPortal(content, container) : content;
}
