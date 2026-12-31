import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { Star } from "lucide-react";
import type { AdapterKind, CachedAgentCapability, NodeSettingsSnapshot } from "@hitch/protocol";
import { adapterDisplayName, adapterKey, adapterSlotDisplayName } from "../adapter";
import { IconAdapterMark, IconCheck, IconChevronDown, IconClose, IconRefresh, IconSearch } from "../icons";
import { Button, Input } from "../primitives";

export type RichModelCandidate = {
  id: string;
  displayName: string;
  description?: string;
  contextWindow?: number;
  reasoningEfforts?: string[];
  defaultEffort?: string | null;
};

export type EngineOption = {
  slotKey: string;
  adapter?: AdapterKind;
  label: string;
  defaultModel: string;
  defaultEffort: string;
  models: RichModelCandidate[];
  reasoningEfforts: string[];
  explicitReasoningEfforts?: string[];
  staleReason?: string | null;
  ready: boolean;
};

const EFFORT_ORDER = [["off", "none"], ["minimal", "xlow"], ["low"], ["medium", "med"], ["high"], ["xhigh", "max"]];

function effortRank(value: string) {
  const normalized = value.trim().toLowerCase();
  return EFFORT_ORDER.findIndex(aliases => aliases.includes(normalized));
}

export function resolveEffectiveReasoningEffort(
  currentEffort: string | null | undefined,
  explicitSupportedEfforts: readonly string[] | undefined,
  fallbackEffort?: string | null,
): string {
  const trimmedCurrent = (currentEffort ?? "").trim();
  if (explicitSupportedEfforts === undefined) return trimmedCurrent;
  if (!trimmedCurrent || !explicitSupportedEfforts.length) return "";

  const match = (value: string) => {
    const rank = effortRank(value);
    const normalized = value.toLowerCase();
    return explicitSupportedEfforts.find(item => item.toLowerCase() === normalized) ??
      (rank >= 0 ? explicitSupportedEfforts.find(item => effortRank(item) === rank) : undefined);
  };
  const supported = match(trimmedCurrent);
  if (supported) return supported;

  const rank = effortRank(trimmedCurrent);
  if (rank > 0) {
    const levels = explicitSupportedEfforts.filter(item => effortRank(item) >= 0)
      .sort((a, b) => effortRank(a) - effortRank(b));
    if (levels.length) return levels.find(item => effortRank(item) > rank) ?? levels.at(-1)!;
  }
  return match(fallbackEffort?.trim() ?? "") ?? "";
}

const DEFAULT_EFFORT_LEVELS = ["low", "medium", "high", "xhigh"] as const;

const EFFORT_LABELS: Record<string, string> = {
  off: "关闭",
  none: "关闭",
  minimal: "极低",
  xlow: "极低",
  low: "低",
  medium: "中",
  med: "中",
  high: "高",
  xhigh: "超高",
  max: "超高",
};

export function formatReasoningEffortLabel(effort?: string | null): string {
  const normalized = (effort ?? "").trim().toLowerCase();
  if (!normalized) return "";
  return EFFORT_LABELS[normalized] ?? effort!.trim();
}

function formatContextWindow(tokens?: number): string {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

function parseEffortList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map(item => item.trim());
}

function parseRichModelEntry(raw: unknown): RichModelCandidate | null {
  if (typeof raw === "string") {
    const id = raw.trim();
    return id ? { id, displayName: id } : null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const idRaw = typeof rec.id === "string" ? rec.id : typeof rec.model_id === "string" ? rec.model_id : "";
  const id = idRaw.trim();
  if (!id) return null;
  const displayNameRaw =
    (typeof rec.label === "string" && rec.label.trim()) ||
    (typeof rec.display_name === "string" && rec.display_name.trim()) ||
    (typeof rec.name === "string" && rec.name.trim()) ||
    id;
  const description =
    typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
  const contextWindow =
    typeof rec.context_window === "number" && Number.isFinite(rec.context_window) && rec.context_window > 0
      ? rec.context_window
      : undefined;
  const reasoningEfforts = parseEffortList(rec.reasoning_efforts);
  const defaultEffort =
    typeof rec.default_effort === "string" && rec.default_effort.trim() ? rec.default_effort.trim() : null;
  return {
    id,
    displayName: displayNameRaw,
    description,
    contextWindow,
    reasoningEfforts,
    defaultEffort,
  };
}

export function extractEngineModels(
  slotKey: string,
  snapshot: Pick<NodeSettingsSnapshot, "builtin_pi_providers">,
  capability?: CachedAgentCapability,
): { models: RichModelCandidate[]; slotEfforts: string[]; explicitSlotEfforts: string[] | undefined } {
  const byId = new Map<string, RichModelCandidate>();

  const addCandidate = (candidate: RichModelCandidate | null) => {
    if (!candidate) return;
    const prev = byId.get(candidate.id);
    if (!prev) {
      byId.set(candidate.id, candidate);
      return;
    }
    byId.set(candidate.id, {
      id: candidate.id,
      displayName: candidate.displayName !== candidate.id ? candidate.displayName : prev.displayName,
      description: candidate.description ?? prev.description,
      contextWindow: candidate.contextWindow ?? prev.contextWindow,
      reasoningEfforts: candidate.reasoningEfforts ?? prev.reasoningEfforts,
      defaultEffort: candidate.defaultEffort ?? prev.defaultEffort,
    });
  };

  if (slotKey === "builtin_pi") {
    for (const provider of snapshot.builtin_pi_providers) {
      for (const model of provider.models) {
        const id = model.startsWith(provider.name + "/") ? model : `${provider.name}/${model}`;
        addCandidate({ id, displayName: id });
      }
    }
  }

  const capAny = capability as (CachedAgentCapability & Record<string, unknown>) | undefined;
  if (capAny) {
    // 78-A canonical structured metadata (`model_info`), plus legacy fallback keys
    if (Array.isArray(capAny.model_info)) {
      for (const item of capAny.model_info) addCandidate(parseRichModelEntry(item));
    }
    for (const field of ["model_entries", "model_details", "catalog", "rich_models"] as const) {
      const list = capAny[field];
      if (Array.isArray(list)) {
        for (const item of list) addCandidate(parseRichModelEntry(item));
      }
    }
    if (Array.isArray(capAny.models)) {
      for (const item of capAny.models) addCandidate(parseRichModelEntry(item));
    }
  }

  const explicitSlotEfforts = capAny ? parseEffortList(capAny.reasoning_efforts) : undefined;
  const slotEfforts = explicitSlotEfforts !== undefined ? explicitSlotEfforts : [...DEFAULT_EFFORT_LEVELS];
  return { models: Array.from(byId.values()), slotEfforts, explicitSlotEfforts };
}

export type ModelPickerPopoverProps = {
  snapshot: NodeSettingsSnapshot;
  capabilities?: readonly CachedAgentCapability[];
  activeSlotKey?: string;
  unlistedSlotKey?: string;
  modelValue: string;
  effortValue: string;
  disabled?: boolean;
  visible?: boolean;
  refreshing?: boolean;
  onRefreshCapabilities?: () => void | Promise<void>;
  onSelectEngine: (slotKey: string) => void;
  onSelectModel: (slotKey: string, modelId: string) => void;
  onEffortChange: (effort: string) => void;
};

const FAVORITES_KEY = "hitch.favoriteModels.v1";

function readFavorites(): Set<string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? "[]");
    if (Array.isArray(raw)) return new Set(raw.filter(item => typeof item === "string"));
  } catch {
    // Storage can be blocked or contain a malformed previous value.
  }
  return new Set();
}

const separators = /[\s_./:-]+/;
const squash = (value: string) => value.split(separators).join("");

function matchScore(engine: EngineOption, model: RichModelCandidate, compact: string, terms: string[]) {
  const fields = [model.displayName, model.id, engine.label, engine.slotKey].map(value => value.toLowerCase());
  const normalized = fields.map(squash);
  if (normalized.includes(compact)) return 4;
  if (normalized.some(field => field.startsWith(compact))) return 3;
  const words = fields.flatMap(field => field.split(separators));
  if (terms.every(term => words.some(word => word.startsWith(term)))) return 2;
  normalized.push(squash(model.description?.toLowerCase() ?? ""));
  return terms.every(term => normalized.some(field => field.includes(term))) ? 1 : 0;
}

type FlattenedSearchRow = {
  key: string;
  favorite: boolean;
  score: number;
  slotKey: string;
  engineLabel: string;
  model: RichModelCandidate;
};

function computePopoverRect(triggerRect: DOMRect, popoverWidth: number, popoverHeight: number) {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const margin = 8;
  const maxHeight = Math.max(160, Math.min(440, vh - margin * 2));
  const w = Math.max(0, Math.min(popoverWidth > 0 ? popoverWidth : 380, vw - margin * 2));
  const effectiveHeight = Math.min(popoverHeight > 0 ? popoverHeight : 340, maxHeight);

  // Prefer right-aligned above the trigger (Orca style), clamped strictly within [8, vw - w - 8]
  let left = triggerRect.right - w;
  if (left < margin) left = triggerRect.left;
  const maxLeft = Math.max(margin, vw - w - margin);
  left = Math.max(margin, Math.min(left, maxLeft));

  const spaceAbove = triggerRect.top - margin;
  const spaceBelow = vh - triggerRect.bottom - margin;
  let top = triggerRect.top - effectiveHeight - margin;
  if (spaceAbove < effectiveHeight + margin && spaceBelow > spaceAbove) {
    top = triggerRect.bottom + margin;
  }
  const maxTop = Math.max(margin, vh - effectiveHeight - margin);
  top = Math.max(margin, Math.min(top, maxTop));
  return { left, top, width: w, maxHeight };
}

export function ModelPickerPopover({
  snapshot,
  capabilities,
  activeSlotKey,
  unlistedSlotKey,
  modelValue,
  effortValue,
  disabled,
  visible = true,
  refreshing,
  onRefreshCapabilities,
  onSelectEngine,
  onSelectModel,
  onEffortChange,
}: ModelPickerPopoverProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [favorites, setFavorites] = useState(readFavorites);
  const [previewEffort, setPreviewEffort] = useState<string>();
  const [browsingSlot, setBrowsingSlot] = useState<string>(activeSlotKey ?? "");
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualDraft, setManualDraft] = useState("");
  const [localRefreshing, setLocalRefreshing] = useState(false);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const sliderTrackRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; width: number; maxHeight: number }>({
    left: 24,
    top: 24,
    width: 380,
    maxHeight: 440,
  });

  const isOpen = open && visible;

  useEffect(() => {
    if (!visible && open) {
      setOpen(false);
    }
  }, [visible, open]);

  const engineOptions = useMemo<EngineOption[]>(() => {
    const capBySlot = new Map((capabilities ?? []).map(c => [c.adapter_slot, c]));
    const probeBySlot = new Map(snapshot.agent_probes.map(p => [adapterKey(p.adapter), p]));
    const list: EngineOption[] = [];

    if (unlistedSlotKey) {
      const cap = capBySlot.get(unlistedSlotKey);
      const { models, slotEfforts, explicitSlotEfforts } = extractEngineModels(unlistedSlotKey, snapshot, cap);
      list.push({
        slotKey: unlistedSlotKey,
        label: adapterSlotDisplayName(unlistedSlotKey, true),
        defaultModel: cap?.default_model ?? "",
        defaultEffort: cap?.default_effort ?? "",
        models,
        reasoningEfforts: slotEfforts,
        explicitReasoningEfforts: explicitSlotEfforts,
        staleReason: cap?.stale_reason ?? null,
        ready: true,
      });
    }

    for (const cfg of snapshot.agent_configs) {
      if (cfg.enabled !== true) continue;
      const slotKey = adapterKey(cfg.adapter);
      if (list.some(item => item.slotKey === slotKey)) continue;
      const cap = capBySlot.get(slotKey);
      const probe = probeBySlot.get(slotKey);
      const { models, slotEfforts, explicitSlotEfforts } = extractEngineModels(slotKey, snapshot, cap);
      list.push({
        slotKey,
        adapter: cfg.adapter,
        label: adapterDisplayName(cfg.adapter, { compact: true, fallbackLabel: cfg.label }),
        defaultModel: cfg.default_model ?? cap?.default_model ?? "",
        defaultEffort: cfg.default_effort ?? cap?.default_effort ?? "",
        models,
        reasoningEfforts: slotEfforts,
        explicitReasoningEfforts: explicitSlotEfforts,
        staleReason: cap?.stale_reason ?? null,
        ready: probe ? Boolean(probe.binary_found) : true,
      });
    }
    return list;
  }, [snapshot, capabilities, unlistedSlotKey]);

  const activeEngine = engineOptions.find(e => e.slotKey === activeSlotKey);
  const viewedEngine = engineOptions.find(e => e.slotKey === browsingSlot) ?? activeEngine ?? engineOptions[0];

  useEffect(() => {
    if (isOpen) {
      setBrowsingSlot(activeSlotKey ?? engineOptions[0]?.slotKey ?? "");
      setSearch("");
      setHighlightIdx(0);
      setManualOpen(false);
      setPreviewEffort(undefined);
    }
  }, [isOpen, activeSlotKey]);

  useEffect(() => {
    if (!isOpen) return;
    searchInputRef.current?.focus({ preventScroll: true });

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [isOpen]);

  const query = search.trim().toLowerCase();
  const visibleRows = useMemo(() => {
    const rows: FlattenedSearchRow[] = [];
    if (!isOpen) return rows;
    const terms = query.split(/\s+/).map(squash).filter(Boolean);
    const compact = terms.join("");
    if (query && !compact) return rows;
    for (const engine of engineOptions) {
      if (!query && !favorites.size && engine !== viewedEngine) continue;
      for (const model of engine.models) {
        const key = JSON.stringify([snapshot.node_id, engine.slotKey, model.id]);
        const favorite = Boolean(engine.adapter && favorites.has(key));
        if (!query && !favorite && engine !== viewedEngine) continue;
        const score = query ? matchScore(engine, model, compact, terms) : Number(favorite);
        if (query && !score) continue;
        rows.push({ key, slotKey: engine.slotKey, engineLabel: engine.label, model, favorite, score });
      }
    }
    return rows.sort((a, b) => b.score - a.score);
  }, [isOpen, query, engineOptions, viewedEngine, snapshot.node_id, favorites]);

  function toggleFavorite(row: FlattenedSearchRow) {
    const next = new Set(favorites);
    if (row.favorite) next.delete(row.key);
    else next.add(row.key);
    setFavorites(next);
    try {
      localStorage.setItem(FAVORITES_KEY, JSON.stringify([...next]));
    } catch {
      // Keep the in-memory choice when storage is restricted.
    }
  }

  useEffect(() => {
    if (highlightIdx >= visibleRows.length) {
      setHighlightIdx(Math.max(0, visibleRows.length - 1));
    }
  }, [visibleRows.length, highlightIdx]);

  // Resolve active model candidate for trigger label & reasoning efforts
  const activeModelId = modelValue.trim();
  const resolvedActiveModelId = activeModelId || activeEngine?.defaultModel || "";
  const activeModelMeta = activeEngine?.models.find(m => m.id === resolvedActiveModelId);
  const triggerModelLabel =
    activeModelMeta?.displayName ||
    activeModelId ||
    activeEngine?.defaultModel ||
    (activeEngine ? `${activeEngine.label} 默认` : engineOptions.length ? "选择模型" : "未启用引擎");
  const activeExplicitEfforts =
    activeModelMeta?.reasoningEfforts !== undefined
      ? activeModelMeta.reasoningEfforts
      : activeEngine?.explicitReasoningEfforts;
  const effectiveEffort = resolveEffectiveReasoningEffort(
    effortValue,
    activeExplicitEfforts,
    activeModelMeta?.defaultEffort ?? activeEngine?.defaultEffort,
  );
  const triggerEffortLabel = formatReasoningEffortLabel(effectiveEffort);
  const triggerLabel = triggerEffortLabel ? `${triggerModelLabel} ${triggerEffortLabel}` : triggerModelLabel;

  // Determine supported reasoning efforts for the currently viewed / active model
  const sliderEngine = viewedEngine ?? activeEngine;
  const sliderModelMeta =
    sliderEngine?.slotKey === activeEngine?.slotKey
      ? sliderEngine?.models.find(m => m.id === resolvedActiveModelId)
      : sliderEngine?.models.find(m => m.id === sliderEngine.defaultModel) ?? sliderEngine?.models[0];
  const sliderExplicitEfforts =
    sliderModelMeta?.reasoningEfforts !== undefined
      ? sliderModelMeta.reasoningEfforts
      : sliderEngine?.explicitReasoningEfforts;
  const previewing = viewedEngine !== activeEngine;
  const changeEffort = previewing ? setPreviewEffort : onEffortChange;
  const sliderEffectiveEffort = resolveEffectiveReasoningEffort(
    previewing ? previewEffort ?? sliderEngine?.defaultEffort : effortValue,
    sliderExplicitEfforts,
    sliderModelMeta?.defaultEffort ?? sliderEngine?.defaultEffort,
  );
  const effortOptions = useMemo(() => {
    const base = sliderModelMeta?.reasoningEfforts ?? sliderEngine?.reasoningEfforts ?? [];
    if (base.length === 0) return [];
    if (sliderEffectiveEffort && !base.includes(sliderEffectiveEffort)) {
      return [...base, sliderEffectiveEffort];
    }
    return base;
  }, [sliderModelMeta, sliderEngine, sliderEffectiveEffort]);

  const activeEffortIdx = useMemo(() => {
    if (effortOptions.length === 0) return -1;
    const cur = sliderEffectiveEffort || sliderModelMeta?.defaultEffort || sliderEngine?.defaultEffort || "";
    const exact = effortOptions.indexOf(cur);
    if (exact >= 0) return exact;
    const medIdx = effortOptions.indexOf("medium");
    return medIdx >= 0 ? medIdx : 0;
  }, [effortOptions, sliderEffectiveEffort, sliderModelMeta, sliderEngine]);

  const isSpinning = Boolean(refreshing || localRefreshing);
  const viewedModelsCount = viewedEngine?.models.length ?? 0;
  const totalModelsCount = useMemo(
    () => engineOptions.reduce((sum, engine) => sum + engine.models.length, 0),
    [engineOptions],
  );

  useLayoutEffect(() => {
    if (!isOpen || !triggerRef.current) return;
    const updatePosition = (observedWidth = 0, observedHeight = 0) => {
      if (!triggerRef.current) return;
      const tRect = triggerRef.current.getBoundingClientRect();
      const pRect = popoverRef.current?.getBoundingClientRect();
      const width = pRect && pRect.width > 0 ? pRect.width : observedWidth > 0 ? observedWidth : 380;
      const height = pRect && pRect.height > 0 ? pRect.height : observedHeight > 0 ? observedHeight : 340;
      const next = computePopoverRect(tRect, width, height);
      setPos(prev =>
        prev.left === next.left &&
        prev.top === next.top &&
        prev.width === next.width &&
        prev.maxHeight === next.maxHeight
          ? prev
          : next,
      );
    };
    updatePosition();
    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined" && popoverRef.current) {
      resizeObserver = new ResizeObserver(entries => {
        const latest = entries[entries.length - 1];
        const rect = latest?.contentRect;
        updatePosition(rect?.width ?? 0, rect?.height ?? 0);
      });
      resizeObserver.observe(popoverRef.current);
    }
    const onViewportChange = () => updatePosition();
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [
    isOpen,
    search,
    browsingSlot,
    manualOpen,
    engineOptions.length,
    visibleRows.length,
    viewedModelsCount,
    totalModelsCount,
    effortOptions.length,
    isSpinning,
  ]);

  const effortFraction =
    effortOptions.length > 1 && activeEffortIdx >= 0 ? activeEffortIdx / (effortOptions.length - 1) : 1;

  function applySliderPointer(clientX: number) {
    const track = sliderTrackRef.current;
    if (!track || effortOptions.length === 0) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const idx = Math.round(ratio * (effortOptions.length - 1));
    const chosen = effortOptions[idx];
    if (chosen) changeEffort(chosen);
  }

  function handleSliderPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (disabled || effortOptions.length === 0) return;
    // Allow clicking discrete dot buttons cleanly as well as dragging track
    const target = event.target as HTMLElement;
    if (target.closest("button[data-effort-dot]")) return;
    event.preventDefault();
    applySliderPointer(event.clientX);
    const onMove = (moveEv: PointerEvent) => applySliderPointer(moveEv.clientX);
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function handleSliderKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (effortOptions.length === 0) return;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = Math.min(effortOptions.length - 1, Math.max(0, activeEffortIdx) + 1);
      changeEffort(effortOptions[next]!);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      event.preventDefault();
      const prev = Math.max(0, Math.max(0, activeEffortIdx) - 1);
      changeEffort(effortOptions[prev]!);
    } else if (event.key === "Home") {
      event.preventDefault();
      changeEffort(effortOptions[0]!);
    } else if (event.key === "End") {
      event.preventDefault();
      changeEffort(effortOptions[effortOptions.length - 1]!);
    }
  }

  function selectModel(slotKey: string, id?: string) {
    if (id === undefined) onSelectEngine(slotKey);
    else onSelectModel(slotKey, id);
    if (previewing && slotKey === viewedEngine?.slotKey && previewEffort !== undefined) {
      onEffortChange(previewEffort);
    }
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }

  function handleSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || visibleRows.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHighlightIdx(idx => (idx + 1) % visibleRows.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlightIdx(idx => (idx - 1 + visibleRows.length) % visibleRows.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = visibleRows[highlightIdx];
      if (row) selectModel(row.slotKey, row.model.id);
    }
  }

  async function handleRefreshClick() {
    if (!onRefreshCapabilities || localRefreshing) return;
    setLocalRefreshing(true);
    try {
      await onRefreshCapabilities();
    } finally {
      setLocalRefreshing(false);
    }
  }

  useLayoutEffect(() => {
    if (isOpen) popoverRef.current?.querySelector(".is-highlighted")?.scrollIntoView?.({ block: "nearest" });
  }, [isOpen, highlightIdx, query, browsingSlot]);

  const popoverNode =
    isOpen && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="选择模型与智能体"
            className="orca-mp-popover"
            style={{
              left: `${pos.left}px`,
              top: `${pos.top}px`,
              width: `${pos.width}px`,
              maxHeight: `${pos.maxHeight}px`,
            }}
          >
            {/* Header: search input + refresh button */}
            <div className="orca-mp-header">
              <IconSearch size={15} className="orca-mp-search-icon" />
              <input
                ref={searchInputRef}
                type="text"
                className="orca-mp-search-input"
                aria-label="搜索所有模型和智能体"
                placeholder="搜索所有模型和智能体..."
                value={search}
                onChange={e => {
                  setSearch(e.target.value);
                  setHighlightIdx(0);
                }}
                onKeyDown={handleSearchKeyDown}
              />
              {onRefreshCapabilities && (
                <button
                  type="button"
                  className="orca-mp-refresh-btn"
                  aria-label="刷新模型列表"
                  title="刷新模型列表"
                  disabled={isSpinning}
                  onClick={() => void handleRefreshClick()}
                >
                  <IconRefresh size={14.5} className={isSpinning ? "is-spinning" : undefined} />
                </button>
              )}
            </div>

            {/* Body: narrow left engine icon rail + right model list */}
            <div className="orca-mp-body">
              <div className="orca-mp-rail" role="tablist" aria-label="智能体引擎">
                {engineOptions.map(engine => {
                  const isViewed = !query && viewedEngine?.slotKey === engine.slotKey;
                  const isActiveEngine = activeEngine?.slotKey === engine.slotKey;
                  return (
                    <button
                      key={engine.slotKey}
                      type="button"
                      role="tab"
                      aria-selected={isViewed}
                      aria-label={engine.label}
                      title={engine.label}
                      className={`orca-mp-rail-btn${isViewed ? " is-viewed" : ""}${isActiveEngine ? " is-selected" : ""}`}
                      onClick={() => {
                        setSearch("");
                        setBrowsingSlot(engine.slotKey);
                        setPreviewEffort(undefined);
                        setManualOpen(false);
                        setHighlightIdx(0);
                      }}
                    >
                      <IconAdapterMark slot={engine.slotKey} size={18} />
                      <span
                        className={`orca-mp-rail-dot${engine.staleReason ? " is-warn" : engine.ready ? " is-ready" : ""}`}
                        aria-hidden="true"
                      />
                    </button>
                  );
                })}
              </div>

              <div className="orca-mp-list-pane">
                <div className="orca-mp-list" role="listbox" aria-label="模型列表">
                  {!query && visibleRows[0]?.favorite && (
                    <div className="orca-mp-group-label">常用收藏</div>
                  )}
                  {visibleRows.map((row, idx) => {
                    const { model, slotKey, engineLabel, favorite } = row;
                    const selected = slotKey === activeEngine?.slotKey && model.id === activeModelId;
                    const subtitle = [
                      (query || favorite) && engineLabel,
                      model.displayName !== model.id && model.id,
                      formatContextWindow(model.contextWindow),
                    ].filter(Boolean).join(" · ");
                    return (
                      <div key={row.key}>
                        {!query && !favorite && visibleRows[idx - 1]?.favorite && (
                          <div className="orca-mp-group-label">{engineLabel}</div>
                        )}
                        <div className="orca-mp-row" onMouseEnter={() => setHighlightIdx(idx)}>
                          <button
                            type="button"
                            role="option"
                            aria-selected={selected}
                            title={model.description}
                            className={`orca-mp-option${selected ? " is-selected" : ""}${idx === highlightIdx ? " is-highlighted" : ""}`}
                            onClick={() => selectModel(slotKey, model.id)}
                          >
                            <span className="orca-mp-option-main">
                              <span className="orca-mp-option-name truncate">{model.displayName}</span>
                              {subtitle && <span className="orca-mp-option-sub truncate">{subtitle}</span>}
                            </span>
                            {selected && <IconCheck size={14} className="orca-mp-check" />}
                          </button>
                          {slotKey !== unlistedSlotKey && (
                            <button
                              type="button"
                              className="orca-mp-star"
                              aria-label={`${favorite ? "取消收藏" : "收藏"} ${engineLabel} · ${model.displayName}`}
                              aria-pressed={favorite}
                              onClick={() => toggleFavorite(row)}
                            >
                              <Star size={16} strokeWidth={1.5} fill={favorite ? "currentColor" : "none"} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {query && !visibleRows.length && (
                    <div className="orca-mp-empty">
                      <p className="orca-mp-empty-text">未找到匹配的模型或智能体</p>
                    </div>
                  )}
                  {!query && !viewedModelsCount && (
                    <div className="orca-mp-empty">
                      <p className="orca-mp-empty-title">
                        {viewedEngine ? `${viewedEngine.label} 暂无模型列表` : "暂无可用模型"}
                      </p>
                      <p className="orca-mp-empty-text">
                        {viewedEngine?.staleReason || "请确认该引擎已登录，或点击刷新重新探测可用模型。"}
                      </p>
                      {onRefreshCapabilities && (
                        <Button
                          className="subtle-outline orca-mp-empty-refresh"
                          disabled={isSpinning}
                          onClick={() => void handleRefreshClick()}
                        >
                          <IconRefresh size={13} className={isSpinning ? "is-spinning" : undefined} />
                          <span>刷新模型列表</span>
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                {/* Collapsible manual model ID fallback */}
                <div className="orca-mp-manual-wrap">
                  {!manualOpen ? (
                    <>
                      {viewedEngine && (
                        <button
                          type="button"
                          className="orca-mp-manual-toggle"
                          onClick={() => selectModel(viewedEngine.slotKey)}
                        >
                          使用该引擎默认模型
                        </button>
                      )}
                      <button
                        type="button"
                        className="orca-mp-manual-toggle"
                        onClick={() => {
                          setManualDraft(previewing ? "" : activeModelId);
                          setManualOpen(true);
                        }}
                      >
                        手动输入模型 ID…
                      </button>
                    </>
                  ) : (
                    <div className="orca-mp-manual-form">
                      <Input
                        autoFocus
                        aria-label="自定义模型 ID"
                        placeholder="输入模型 ID（留空使用默认）"
                        value={manualDraft}
                        onChange={e => setManualDraft(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing && viewedEngine) {
                            e.preventDefault();
                            e.stopPropagation();
                            selectModel(viewedEngine.slotKey, manualDraft.trim());
                          }
                        }}
                      />
                      <Button
                        className="subtle-outline orca-mp-manual-apply"
                        onClick={() => viewedEngine && selectModel(viewedEngine.slotKey, manualDraft.trim())}
                      >
                        应用
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Footer: Orca-style segmented reasoning effort slider */}
            {effortOptions.length > 0 && (
              <div className="orca-mp-effort-bar">
                <span className="orca-mp-effort-label">
                  {formatReasoningEffortLabel(effortOptions[activeEffortIdx] ?? effectiveEffort) || "默认"}
                </span>
                <div
                  ref={sliderTrackRef}
                  className="orca-mp-slider"
                  role="slider"
                  tabIndex={0}
                  aria-label="推理强度"
                  aria-valuemin={0}
                  aria-valuemax={effortOptions.length - 1}
                  aria-valuenow={Math.max(0, activeEffortIdx)}
                  aria-valuetext={formatReasoningEffortLabel(effortOptions[activeEffortIdx] ?? "")}
                  onPointerDown={handleSliderPointerDown}
                  onKeyDown={handleSliderKeyDown}
                >
                  <div className="orca-mp-slider-track">
                    <div
                      className="orca-mp-slider-fill"
                      style={{
                        width:
                          effortOptions.length <= 1
                            ? "100%"
                            : `calc(11px + (100% - 22px) * ${effortFraction})`,
                      }}
                    />
                    <div className="orca-mp-slider-dots">
                      {effortOptions.map((opt, idx) => {
                        const label = formatReasoningEffortLabel(opt);
                        const isFilled = idx <= activeEffortIdx;
                        const isCurrent = idx === activeEffortIdx;
                        return (
                          <button
                            key={opt}
                            type="button"
                            data-effort-dot={opt}
                            className={`orca-mp-slider-dot${isFilled ? " is-filled" : ""}${isCurrent ? " is-current" : ""}`}
                            aria-label={`推理强度：${label}`}
                            title={label}
                            onClick={e => {
                              e.stopPropagation();
                              changeEffort(opt);
                            }}
                          />
                        );
                      })}
                    </div>
                    <span
                      className="orca-mp-slider-thumb"
                      aria-hidden="true"
                      style={{
                        left:
                          effortOptions.length <= 1
                            ? "50%"
                            : `calc(11px + (100% - 22px) * ${effortFraction})`,
                      }}
                    />
                  </div>
                </div>
                {sliderEffectiveEffort && (
                  <button
                    type="button"
                    className="orca-mp-effort-clear"
                    aria-label="重置推理强度"
                    title="重置推理强度为默认"
                    onClick={() => changeEffort("")}
                  >
                    <IconClose size={12} />
                  </button>
                )}
              </div>
            )}
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`orca-model-trigger${isOpen ? " is-open" : ""}`}
        aria-label={`选择模型与智能体：${triggerLabel}`}
        title={triggerLabel}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        disabled={disabled || engineOptions.length === 0}
        onClick={() => setOpen(cur => !cur)}
      >
        {activeEngine && <IconAdapterMark slot={activeEngine.slotKey} size={15} className="orca-model-trigger-icon" />}
        <span className="orca-model-trigger-name truncate">{triggerModelLabel}</span>
        {triggerEffortLabel && <span className="orca-model-trigger-effort">{triggerEffortLabel}</span>}
        <IconChevronDown size={12.5} className="orca-model-trigger-caret" />
      </button>
      {popoverNode}
    </>
  );
}
