import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  onSelect?: () => void;
  submenu?: ContextMenuEntry[];
};

export type ContextMenuEntry =
  | ContextMenuItemEntry
  | { type: "separator"; id?: string }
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

type SubmenuProps = {
  items: ContextMenuEntry[];
  anchorRect: DOMRect;
  onCloseAll: () => void;
  onCloseSubmenu: () => void;
};

function ContextSubmenu({ items, anchorRect, onCloseAll, onCloseSubmenu }: SubmenuProps) {
  const subRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(() => clampSubmenuPosition(anchorRect, 196, 140));
  const [activeIndex, setActiveIndex] = useState<number>(() => navigableIndices(items)[0] ?? -1);

  useLayoutEffect(() => {
    const el = subRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setPos(clampSubmenuPosition(anchorRect, rect.width, rect.height));
  }, [anchorRect, items]);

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
      setActiveIndex(indices[(posIdx + 1) % indices.length]!);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const posIdx = indices.indexOf(activeIndex);
      setActiveIndex(indices[(posIdx - 1 + indices.length) % indices.length]!);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      const entry = items[activeIndex];
      if (entry && entry.type === "item" && !entry.disabled && entry.onSelect) {
        entry.onSelect();
        onCloseAll();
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
        if (entry.type === "swatches") return null;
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
            role="menuitem"
            className={className}
            disabled={entry.disabled}
            aria-disabled={entry.disabled ? "true" : undefined}
            onMouseEnter={() => { if (!entry.disabled) setActiveIndex(idx); }}
            onClick={e => {
              e.stopPropagation();
              if (entry.disabled) return;
              entry.onSelect?.();
              onCloseAll();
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
  open: boolean;
  x: number;
  y: number;
  items: ContextMenuEntry[];
  ariaLabel?: string;
  onClose: () => void;
};

export function ContextMenu({ open, x, y, items, ariaLabel = "上下文菜单", onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(() => clampMenuPosition(x, y, 224, 240));
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const [submenuState, setSubmenuState] = useState<{ index: number; rect: DOMRect } | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    setActiveIndex(-1);
    setSubmenuState(null);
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
    menuRef.current?.focus({ preventScroll: true });
    const handlePointerDown = (e: MouseEvent | PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (menuRef.current?.contains(target) || (target instanceof Element && target.closest(".hitch-context-submenu")))) {
        return;
      }
      onClose();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const handleDismiss = () => onClose();
    const handleOtherContextMenu = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && (menuRef.current?.contains(target) || (target instanceof Element && target.closest(".hitch-context-submenu")))) {
        e.preventDefault();
        return;
      }
      onClose();
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleDismiss);
    window.addEventListener("scroll", handleDismiss, true);
    window.addEventListener("contextmenu", handleOtherContextMenu, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleDismiss);
      window.removeEventListener("scroll", handleDismiss, true);
      window.removeEventListener("contextmenu", handleOtherContextMenu, true);
    };
  }, [open, onClose]);

  if (!open || items.length === 0) return null;

  function openSubmenuFor(idx: number, target: HTMLElement) {
    const entry = items[idx];
    if (!entry || entry.type !== "item" || entry.disabled || !entry.submenu?.length) {
      setSubmenuState(null);
      return;
    }
    setSubmenuState({ index: idx, rect: target.getBoundingClientRect() });
  }

  function handleMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const indices = navigableIndices(items);
    if (!indices.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const posIdx = indices.indexOf(activeIndex);
      const next = posIdx < 0 ? indices[0]! : indices[(posIdx + 1) % indices.length]!;
      setActiveIndex(next);
      setSubmenuState(null);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const posIdx = indices.indexOf(activeIndex);
      const prev = posIdx < 0 ? indices[indices.length - 1]! : indices[(posIdx - 1 + indices.length) % indices.length]!;
      setActiveIndex(prev);
      setSubmenuState(null);
    } else if (e.key === "ArrowRight") {
      const entry = items[activeIndex];
      if (entry && entry.type === "item" && !entry.disabled && entry.submenu?.length) {
        e.preventDefault();
        const el = menuRef.current?.querySelector(`[data-menu-idx="${activeIndex}"]`) as HTMLElement | null;
        if (el) openSubmenuFor(activeIndex, el);
      }
    } else if (e.key === "ArrowLeft") {
      if (submenuState) {
        e.preventDefault();
        setSubmenuState(null);
      }
    } else if (e.key === "Enter" || e.key === " ") {
      const entry = items[activeIndex];
      if (!entry || entry.type !== "item" || entry.disabled) return;
      e.preventDefault();
      if (entry.submenu?.length) {
        const el = menuRef.current?.querySelector(`[data-menu-idx="${activeIndex}"]`) as HTMLElement | null;
        if (el) openSubmenuFor(activeIndex, el);
      } else {
        entry.onSelect?.();
        onClose();
      }
    }
  }

  const activeSubmenuEntry = submenuState ? items[submenuState.index] : undefined;

  const content = (
    <>
      <div
        ref={menuRef}
        role="menu"
        aria-label={ariaLabel}
        tabIndex={-1}
        className="hitch-context-menu"
        style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
        onKeyDown={handleMenuKeyDown}
        onContextMenu={e => e.preventDefault()}
      >
        {items.map((entry, idx) => {
          if (entry.type === "separator") {
            return <div key={entry.id ?? `sep-${idx}`} role="separator" className="hitch-context-menu-separator" />;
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
            activeIndex === idx || submenuState?.index === idx ? "is-active" : "",
          ].filter(Boolean).join(" ");

          return (
            <button
              key={entry.id}
              type="button"
              role="menuitem"
              data-menu-idx={idx}
              className={className}
              disabled={entry.disabled}
              aria-disabled={entry.disabled ? "true" : undefined}
              aria-haspopup={hasSubmenu ? "menu" : undefined}
              aria-expanded={hasSubmenu ? submenuState?.index === idx : undefined}
              onMouseEnter={e => {
                if (entry.disabled) {
                  setSubmenuState(null);
                  return;
                }
                setActiveIndex(idx);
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
                onClose();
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
          onCloseAll={onClose}
          onCloseSubmenu={() => setSubmenuState(null)}
        />
      )}
    </>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
