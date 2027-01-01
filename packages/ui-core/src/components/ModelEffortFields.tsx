import { useEffect, useState } from "react";
import type { CachedAgentCapability, NodeSettingsSnapshot } from "@hitch/protocol";
import { adapterKey } from "../adapter";
import { IconClose, IconPencil, IconRefresh } from "../icons";
import { Button, Input } from "../primitives";
import { extractEngineModels, formatReasoningEffortLabel, resolveEffectiveReasoningEffort } from "./ModelPickerPopover";

export type ModelSources = {
  connected?: boolean;
  capabilitiesByNode?: Record<string, readonly CachedAgentCapability[]>;
  degradedCapabilitiesByNode?: Record<string, readonly string[]>;
  loadingCapabilities?: ReadonlyMap<string, number>;
  onLoadCapabilities?: (nodeId: string) => void;
  onRefreshCapabilities?: (nodeId: string) => void;
};

export type ModelSnapshot = Pick<NodeSettingsSnapshot, "node_id" | "agent_configs"> &
  Partial<Pick<NodeSettingsSnapshot, "builtin_pi_providers">>;

export function nodeEntry<T>(entries: Record<string, T> | undefined, id: string) {
  return entries && Object.hasOwn(entries, id) ? entries[id] : undefined;
}

function Choice({ label, name, value, options, placeholder, custom, disabled, onChange, onSelect, onCustomRevert }: {
  label: string; name: string; value: string; options: Map<string, string>; placeholder: string;
  onCustomRevert?: () => void;
  custom?: string; disabled?: boolean; onChange: (value: string) => void; onSelect?: (value: string) => void;
}) {
  const [previous, setPrevious] = useState<string>();
  const manual = custom && previous !== undefined;
  const action = manual ? "取消" + custom : custom;
  return <div className="flex gap-2 min-w-0 items-end">
    <label className="grow">{label}
      {manual
        ? <Input name={name} autoFocus value={value} onChange={e => onChange(e.target.value)} />
        : <select name={name} value={value} disabled={disabled} onChange={e => (onSelect ?? onChange)(e.target.value)}>
          <option value="">{placeholder}</option>
          {Array.from(options, ([id, text]) => <option key={id} value={id}>{text}</option>)}
          {value && !options.has(value) && <option value={value}>{value}（当前值）</option>}
        </select>}
    </label>
    {disabled && <input type="hidden" name={name} value={value} />}
    {custom && <Button aria-label={action} title={action} onClick={() => {
      if (previous !== undefined) {
        onChange(previous);
        if (previous.trim() !== value.trim()) onCustomRevert?.();
      }
      setPrevious(previous === undefined ? value : undefined);
    }}>{manual ? <IconClose size={14} /> : <IconPencil size={14} />}</Button>}
  </div>;
}

type Props = ModelSources & {
  nodeId: string;
  slotKey: string;
  snapshot?: ModelSnapshot;
  online?: boolean;
  prefix?: string;
  defaults?: boolean;
  onCustomRevert?: () => void;
  initial?: { model: string | null; effort: string | null };
};

export function ModelEffortFields({ nodeId, slotKey, snapshot, connected = true, online = true, prefix = "", defaults, initial, onCustomRevert,
  capabilitiesByNode, degradedCapabilitiesByNode, loadingCapabilities, onLoadCapabilities, onRefreshCapabilities }: Props) {
  const slot = snapshot?.agent_configs.find(s => adapterKey(s.adapter) === slotKey);
  const capability = nodeEntry(capabilitiesByNode, nodeId)?.find(c => c.adapter_slot === slotKey);
  const providers = snapshot?.builtin_pi_providers ?? [];
  const { models, slotEfforts, explicitSlotEfforts } = extractEngineModels(slotKey, { builtin_pi_providers: providers }, capability);
  const savedModel = (defaults ? slot?.default_model : initial?.model) ?? "";
  const savedEffort = (defaults ? slot?.default_effort : initial?.effort) ?? "";
  const savedProvider = defaults ? slot?.default_provider ?? "" : "";
  const [provider, setProvider] = useState(savedProvider);
  const [selection, setSelection] = useState({ model: savedModel, provider: savedProvider });
  const [effort, setEffort] = useState<string>();
  const defaultModel = (!defaults && slot?.default_model) || capability?.default_model || "";
  const pi = slotKey === "builtin_pi";
  const providerName = (defaults ? provider : slot?.default_provider)?.trim();
  const providerPrefix = pi && providerName ? providerName + "/" : "";
  // An explicit provider/model overrides the provider field at launch. Keep it available on cancel.
  const conflict = provider !== selection.provider && providerPrefix && selection.model.includes("/") &&
    !selection.model.startsWith(providerPrefix);
  const model = conflict ? "" : selection.model;
  const setModel = (value: string) => setSelection({ model: value, provider });
  const choices = new Map<string, string>();
  for (const { id, displayName } of models) {
    if (defaults && providerPrefix && id.includes("/") && !id.startsWith(providerPrefix)) continue;
    const short = id.slice(providerPrefix.length);
    // Pi qualifies bare IDs at launch. Preserve an already qualified setting verbatim.
    const value = defaults && providerPrefix && id.startsWith(providerPrefix) && !short.includes("/") && id !== model ? short : id;
    choices.set(value, displayName === id ? id : `${displayName}（${id}）`);
  }

  const id = model.trim() || defaultModel;
  const qualified = providerPrefix && !id.includes("/") ? providerPrefix + id : id;
  const active = models.find(m => m.id === qualified);
  const explicit = active?.reasoningEfforts ?? models.find(m => m.id === id)?.reasoningEfforts ?? explicitSlotEfforts;
  const fallback = active?.defaultEffort ?? (defaults ? undefined : slot?.default_effort) ?? capability?.default_effort;
  // A late probe must not silently rewrite an untouched historical configuration.
  const untouched = effort === undefined && model === savedModel && provider === savedProvider;
  const current = untouched ? savedEffort : resolveEffectiveReasoningEffort(effort ?? savedEffort, explicit, fallback);
  const levels = new Map((explicit ?? slotEfforts).map(id => {
    const label = formatReasoningEffortLabel(id);
    return [id, label === id ? id : `${label} (${id})`];
  }));
  const unsupported = explicit?.length === 0;
  const disabled = slot?.enabled === false;
  const loading = loadingCapabilities?.has(nodeId);
  const stale = capability?.stale_reason || capability?.authority === "degraded" || nodeEntry(degradedCapabilitiesByNode, nodeId)?.includes(slotKey);
  const available = connected && online;
  const canRefresh = available && !disabled && onRefreshCapabilities;
  const hint = disabled ? "请先启用该引擎以探测模型" : !available ? "设备离线，可手动输入"
    : loading ? "正在读取模型列表…" : !choices.size ? "暂无探测结果，可手动输入" : stale ? "模型列表可能已过期" : "";

  useEffect(() => {
    if (available && nodeId && !disabled) onLoadCapabilities?.(nodeId);
  }, [nodeId, available, disabled]);

  return <>
    {defaults && pi && <Choice name="provider" label="默认供应商" placeholder="跟随默认" custom="自定义供应商"
      options={new Map(providers.map(p => [p.name, p.name]))} value={provider} onChange={setProvider}
      onSelect={value => {
        setProvider(value);
        setEffort(current);
      }} />}
    <Choice key={provider} name={prefix + "model"} label={defaults ? "默认模型" : "模型"} options={choices}
      placeholder={defaultModel ? `跟随引擎默认（${defaultModel}）` : "跟随引擎默认"}
      value={model} custom="自定义模型 ID" onCustomRevert={onCustomRevert} onChange={setModel} onSelect={value => {
        setModel(value);
        setEffort(current);
      }} />
    <Choice name={prefix + "effort"} label={defaults ? "默认档位" : "推理档位"} options={levels}
      disabled={unsupported && !current} placeholder={unsupported && !current ? "该模型不支持推理档位" : "跟随默认"}
      value={current} onCustomRevert={onCustomRevert} onChange={setEffort} custom={explicit ? undefined : "自定义推理档位"} />
    {unsupported && current && <p className="meta">该模型不支持推理档位，已保留原值，可选择跟随默认清除。</p>}
    {hint && <div className="row flex-wrap col-span-full">
      <span className="meta" aria-live="polite">{hint}</span>
      {canRefresh && <Button disabled={loading} onClick={() => onRefreshCapabilities(nodeId)}>
        <IconRefresh size={14} />刷新模型
      </Button>}
    </div>}
  </>;
}
