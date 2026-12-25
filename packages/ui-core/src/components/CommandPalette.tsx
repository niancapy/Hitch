import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { IconClose, IconSearch } from "../icons";
import { Button } from "../primitives";

export type CommandItem = {
  id: string;
  label: string;
  group: string;
  description?: string;
  keywords?: string[];
  shortcut?: string;
  icon?: ReactNode;
  onSelect: () => void;
};

export type CommandPaletteProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: CommandItem[];
  placeholder?: string;
};

function fuzzyMatch(query: string, candidate: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = candidate.toLowerCase();
  if (hay.includes(q)) return true;
  let qi = 0;
  for (let i = 0; i < hay.length && qi < q.length; i++) {
    if (hay[i] === q[qi]) qi++;
  }
  return qi === q.length;
}

export function CommandPalette({
  open,
  onOpenChange,
  items,
  placeholder = "输入命令、页面或会话名…",
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousActiveElementRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    previousActiveElementRef.current = document.activeElement as HTMLElement | null;
    setQuery("");
    setActiveIndex(0);
    queueMicrotask(() => inputRef.current?.focus());
    return () => {
      const previous = previousActiveElementRef.current;
      previousActiveElementRef.current = null;
      if (previous?.isConnected) {
        previous.focus();
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onWindowKeyDown(e: globalThis.KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
      }
    }
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [open, onOpenChange]);

  const filtered = useMemo(() => {
    const q = query.trim();
    if (!q) return items;
    return items.filter(item => {
      const haystack = [item.label, item.group, item.description ?? "", ...(item.keywords ?? [])].join(" ");
      return fuzzyMatch(q, haystack);
    });
  }, [items, query]);

  const grouped = useMemo(() => {
    const map = new Map<string, { item: CommandItem; index: number }[]>();
    filtered.forEach((item, index) => {
      const bucket = map.get(item.group) ?? [];
      bucket.push({ item, index });
      map.set(item.group, bucket);
    });
    return Array.from(map.entries());
  }, [filtered]);

  const safeIndex = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : -1;

  useEffect(() => {
    if (!open || safeIndex < 0) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-cmd-index="${safeIndex}"]`);
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [open, safeIndex]);

  if (!open) return null;

  function execute(item: CommandItem) {
    onOpenChange(false);
    item.onSelect();
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") return;
    if (!filtered.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex(prev => (prev + 1) % filtered.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex(prev => (prev - 1 + filtered.length) % filtered.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = filtered[safeIndex];
      if (target) execute(target);
    }
  }

  return (
    <div
      className="cmdk-overlay"
      role="presentation"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onOpenChange(false);
      }}
    >
      <div
        className="cmdk-panel"
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        onKeyDown={onKeyDown}
      >
        <div className="cmdk-input-row">
          <IconSearch size={16} />
          <input
            ref={inputRef}
            className="cmdk-input"
            type="text"
            aria-label="搜索命令"
            value={query}
            placeholder={placeholder}
            onChange={e => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
          />
          {query && (
            <Button
              aria-label="清空搜索"
              onClick={() => {
                setQuery("");
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
            >
              <IconClose size={14} />
            </Button>
          )}
          <kbd>Esc</kbd>
        </div>

        <div className="cmdk-list" ref={listRef} role="listbox" aria-label="命令结果">
          {grouped.length === 0 ? (
            <div className="cmdk-empty">未找到匹配「{query}」的命令或会话</div>
          ) : (
            grouped.map(([group, entries]) => (
              <div key={group} className="cmdk-group" role="group" aria-label={group}>
                <div className="cmdk-group-title">{group}</div>
                {entries.map(({ item, index }) => {
                  const active = index === safeIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-active={active ? "true" : "false"}
                      data-cmd-index={index}
                      className="btn cmdk-item"
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => execute(item)}
                    >
                      {item.icon}
                      <span className="cmdk-item-copy">
                        <span className="cmdk-item-label">{item.label}</span>
                        {item.description && <span className="cmdk-item-desc">{item.description}</span>}
                      </span>
                      {item.shortcut && <kbd>{item.shortcut}</kbd>}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="cmdk-footer">
          <span>↑↓ 选择 · Enter 执行 · Esc 关闭</span>
          <span className="tabular">{filtered.length} 项</span>
        </div>
      </div>
    </div>
  );
}
