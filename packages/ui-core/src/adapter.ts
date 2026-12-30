import type { AdapterKind } from "@hitch/protocol";

export function adapterKey(adapter: AdapterKind) {
  return adapter.slot === "custom_acp" ? "custom_acp:" + adapter.slot_id : adapter.slot;
}

export function adapterDisplayName(
  adapter: AdapterKind,
  options: { compact?: boolean; fallbackLabel?: string } = {},
): string {
  const { fallbackLabel } = options;
  switch (adapter.slot) {
    case "builtin_pi":
      return "Hitch Agent";
    case "system_pi":
      return "Pi";
    case "omp":
      return fallbackLabel?.trim() || "OMP";
    case "codex":
      return fallbackLabel?.trim() || "Codex";
    case "antigravity":
      return fallbackLabel?.trim() || "Antigravity";
    case "claude":
      return fallbackLabel?.trim() || "Claude";
    case "custom_acp":
      return fallbackLabel?.trim() || adapter.slot_id;
  }
}

export function adapterSlotDisplayName(slot: string, _compact = false): string {
  if (slot === "builtin_pi") return "Hitch Agent";
  if (slot === "system_pi") return "Pi";
  if (slot === "omp") return "OMP";
  if (slot === "codex") return "Codex";
  if (slot === "antigravity") return "Antigravity";
  if (slot === "claude") return "Claude";
  if (slot.startsWith("custom_acp:")) return slot.slice("custom_acp:".length) || slot;
  return slot;
}
