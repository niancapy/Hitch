import { Plus, RefreshCw, ScanSearch } from "lucide-react";
import { useState } from "react";
import type {
  BuiltinPiProviderConfig, BuiltinPiProvidersPutParams, BuiltinPiProvidersSnapshot,
  NodeAgentProbeStatus, NodeAgentSlotPatch, NodeSettingsPatchParams, NodeSettingsSnapshot, UiSurfacePreferences,
} from "@hitch/protocol";
import { adapterKey } from "./Composer";
import { Badge, Button, Card, Input, Switch, Textarea } from "./primitives";

const presets = {
  Anthropic: { name: "anthropic", api: "anthropic-messages", base_url: "https://api.anthropic.com" },
  OpenAI: { name: "openai", api: "openai-completions", base_url: "https://api.openai.com/v1" },
  Google: { name: "google", api: "google-generative-ai", base_url: "https://generativelanguage.googleapis.com/v1beta" },
  "Custom Base URL": { name: "", api: "openai-completions", base_url: "" },
};

type ProviderProps = {
  providers: BuiltinPiProvidersSnapshot;
  onSave: (params: BuiltinPiProvidersPutParams) => void;
  busy: boolean;
};

export function ProviderEditor({ providers, onSave, busy }: ProviderProps) {
  const [entries, setEntries] = useState(providers.providers);
  const [preset, setPreset] = useState<keyof typeof presets>("Anthropic");
  function update(index: number, patch: Partial<BuiltinPiProviderConfig>) {
    setEntries(entries.map((entry, i) => i === index ? { ...entry, ...patch } : entry));
  }
  const duplicate = new Set(entries.map(p => p.name.trim())).size !== entries.length;
  return <form className="stack" onSubmit={e => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const api_keys: Record<string, string> = Object.create(null);
    const configs = entries.map((entry, i) => {
      const name = entry.name.trim();
      const secret = String(data.get("secret-" + i) ?? "").trim();
      if (secret) api_keys[name] = secret;
      const models = String(data.get("models-" + i)).split(",").map(m => m.trim()).filter(Boolean);
      return { ...entry, name, models };
    });
    onSave({ target_node_id: providers.node_id, expected_revision: providers.config_revision, providers: configs, api_keys });
  }}>
    <div className="row flex-wrap">
      <h2 className="grow">BuiltinPi 供应商</h2>
      <select aria-label="供应商类型" value={preset} onChange={e => setPreset(e.target.value as keyof typeof presets)}>
        {Object.keys(presets).map(name => <option key={name}>{name}</option>)}
      </select>
      <Button disabled={busy} onClick={() => setEntries([...entries, { ...presets[preset], models: [], has_api_key: false }])}>
        <Plus /> 添加供应商
      </Button>
    </div>
    {entries.map((entry, i) => <Card key={i}>
      <fieldset className="fields" disabled={busy}>
        <label>名称<Input required readOnly={i < providers.providers.length} value={entry.name}
          onChange={e => update(i, { name: e.target.value })} /></label>
        <label>API 类型<Input required value={entry.api} onChange={e => update(i, { api: e.target.value })} /></label>
        <label className="col-span-full">Base URL<Input type="url" required value={entry.base_url}
          onChange={e => update(i, { base_url: e.target.value })} /></label>
        <label>模型列表<Input name={"models-" + i} defaultValue={entry.models.join(", ")} placeholder="用逗号分隔" /></label>
        <label>API Key {entry.has_api_key && <Badge>已配置</Badge>}
          <Input name={"secret-" + i} aria-label="API Key" type="password" autoComplete="new-password"
            placeholder={entry.has_api_key ? "留空保留原密钥" : "输入密钥"} />
        </label>
      </fieldset>
    </Card>)}
    {entries.length > providers.providers.length &&
      <Button className="self-end" disabled={busy} onClick={() => setEntries(entries.slice(0, -1))}>撤销上次添加</Button>}
    {duplicate && <p role="alert">供应商名称重复</p>}
    {!!entries.length && <Button className="primary self-end" type="submit" disabled={busy || duplicate}>保存供应商</Button>}
  </form>;
}

function Probe({ probe }: { probe?: NodeAgentProbeStatus }) {
  if (!probe) return <p className="meta">尚未探测</p>;
  const { quota_state: quota, auth_state: auth } = probe;
  return <div className="meta">
    <p>{probe.resolved_path ?? (probe.binary_found ? "已找到程序" : "未找到程序")} · {probe.version ?? "版本未知"}</p>
    <p>认证 {typeof auth === "string" ? auth : auth.missing_credentials.hint} · 配额 {quota.state}
      {quota.state === "cooldown" && " · " + quota.reason + " · " + new Date(quota.reset_at_ms).toLocaleString()}
      {quota.state === "daily_budget_reached" && " · $" + quota.spent_usd + " / $" + quota.cap_usd}</p>
    {probe.detail_note && <p>{probe.detail_note}</p>}
  </div>;
}

type SettingsProps = {
  snapshot: NodeSettingsSnapshot;
  prefs: UiSurfacePreferences;
  onSavePrefs: (prefs: UiSurfacePreferences) => void;
  nodes: { id: string; name: string }[];
  onNodeChange: (id: string) => void;
  providers?: BuiltinPiProvidersSnapshot;
  onPatch: (params: NodeSettingsPatchParams) => void;
  onSave: ProviderProps["onSave"];
  onProbe: () => void;
  onRefresh: () => void;
  busy: boolean;
};

function WorkbenchSettings({ prefs, onSavePrefs, busy }: Pick<SettingsProps, "prefs" | "onSavePrefs" | "busy">) {
  const [draft, setDraft] = useState(prefs);
  return <Card>
    <h2>工作台与终端 · Workbench &amp; Terminal</h2>
    <form className="stack" onSubmit={event => { event.preventDefault(); onSavePrefs(draft); }}>
      <fieldset className="fields" disabled={busy}>
        <label>默认 Worker 打开方式<select value={draft.default_worker_surface}
          onChange={e => setDraft({ ...draft, default_worker_surface: e.target.value as UiSurfacePreferences["default_worker_surface"] })}>
          <option value="chat">聊天 · Chat</option>
          <option value="terminal">终端 · Terminal</option>
        </select></label>
        <label>终端字体<Input required maxLength={256} value={draft.terminal_font_family}
          onChange={e => setDraft({ ...draft, terminal_font_family: e.target.value })} /></label>
        <label>字号<Input required type="number" min="6" max="72" value={draft.terminal_font_size || ""}
          onChange={e => setDraft({ ...draft, terminal_font_size: Number(e.target.value) })} /></label>
        <label>行高<Input required type="number" min="1" max="3" step="any" value={draft.terminal_line_height || ""}
          onChange={e => setDraft({ ...draft, terminal_line_height: Number(e.target.value) })} /></label>
      </fieldset>
      {([
        ["auto_open_project_shell", "进入工作区自动打开 Shell 抽屉"],
        ["remember_last_launch_choice_per_project", "记住每个工作区的手选偏好"],
        ["terminal_copy_on_select", "选中即复制"],
      ] as const).map(([field, label]) => <label className="row" key={field}>
        <Switch aria-label={label} checked={draft[field]} disabled={busy}
          onCheckedChange={value => setDraft({ ...draft, [field]: value })} />{label}
      </label>)}
      <Button type="submit" className="primary self-end" disabled={busy}>保存工作台偏好</Button>
    </form>
  </Card>;
}

export function Settings({ snapshot, providers, onPatch, onSave, onProbe, onRefresh, busy,
  prefs, onSavePrefs, nodes, onNodeChange }: SettingsProps) {
  function patch(slot: NodeAgentSlotPatch) {
    onPatch({
      target_node_id: snapshot.node_id, expected_revision: snapshot.config_revision,
      patch: { agent_configs: [slot] },
    });
  }
  return <div className="page">
    <WorkbenchSettings key={JSON.stringify(prefs)} prefs={prefs} onSavePrefs={onSavePrefs} busy={busy} />
    <div className="row flex-wrap">
      <div className="grow"><h1>{snapshot.display_name}</h1>
        <p className="meta">{snapshot.os_arch} · hitchd {snapshot.daemon_version} · 修订 {snapshot.config_revision}</p>
      </div>
      <select aria-label="设置设备" value={snapshot.node_id} disabled={busy} onChange={e => onNodeChange(e.target.value)}>
        {nodes.map(node => <option key={node.id} value={node.id}>{node.name}</option>)}
      </select>
      <Button disabled={busy} onClick={onRefresh}><RefreshCw /> 刷新</Button>
      <Button disabled={busy} onClick={onProbe}><ScanSearch /> 重新探测</Button>
    </div>
    {snapshot.agent_configs.map(slot => {
      const key = adapterKey(slot.adapter);
      const probe = snapshot.agent_probes.find(p => adapterKey(p.adapter) === key);
      return <Card key={key}>
        <div className="row">
          <h2 className="grow">{slot.label} {key === "builtin_pi" && <Badge>内置托管</Badge>}
            {key === "system_pi" && <Badge>设备原生</Badge>}
            {slot.adapter.slot === "custom_acp" && <Badge>CustomAcp · {slot.adapter.slot_id}</Badge>}</h2>
          <Switch aria-label={slot.label} checked={slot.enabled} disabled={busy}
            onCheckedChange={enabled => patch({ adapter: slot.adapter, enabled })} />
        </div>
        <Probe probe={probe} />
        <label className="row flex-wrap">默认打开方式 (Opens as)
          <select aria-label={slot.label + " 默认打开方式"} value={slot.opens_as} disabled={busy}
            onChange={e => patch({ adapter: slot.adapter, opens_as: e.target.value as NodeAgentSlotPatch["opens_as"] })}>
            <option value="follow_default">跟随全局默认</option>
            <option value="chat">聊天形式</option>
            <option value="terminal">终端形式</option>
          </select>
        </label>
        <details>
          <summary>路径与默认模型</summary>
          <form className="fields agent-options" key={JSON.stringify([slot.binary_path, slot.default_model,
            slot.default_effort, slot.default_provider, slot.tui_command, slot.tui_extra_args])}
            onSubmit={e => {
              e.preventDefault();
              const values = new FormData(e.currentTarget);
              const command = String(values.get("command")).trim() || null;
              const args = String(values.get("arguments")).split(/\r?\n/).filter(Boolean);
              patch({
                adapter: slot.adapter,
                binary_path: String(values.get("path")).trim() || null,
                default_model: String(values.get("model")).trim() || null,
                default_effort: String(values.get("effort")).trim() || null,
                ...(command !== slot.tui_command && { tui_command: command }),
                ...(JSON.stringify(args) !== JSON.stringify(slot.tui_extra_args) && { tui_extra_args: args }),
                ...(values.has("provider") && { default_provider: String(values.get("provider")).trim() || null }),
              });
            }}>
            <fieldset className="stack" disabled={busy}>
              <legend>Chat (ACP) 驱动参数</legend>
              <label>程序路径<Input name="path" required={slot.adapter.slot === "custom_acp"}
                placeholder={slot.adapter.slot === "custom_acp" ? "必填" : "自动发现"} defaultValue={slot.binary_path ?? ""} /></label>
              <label>默认模型<Input name="model" defaultValue={slot.default_model ?? ""} /></label>
              <label>默认档位<Input name="effort" defaultValue={slot.default_effort ?? ""} /></label>
              {key === "builtin_pi" && <label>默认供应商<Input name="provider" defaultValue={slot.default_provider ?? ""} /></label>}
            </fieldset>
            <fieldset className="stack" disabled={busy}>
              <legend>Terminal (TUI) 启动参数</legend>
              <label>启动命令<Input name="command" placeholder="使用默认命令" defaultValue={slot.tui_command ?? ""} /></label>
              <label>附加参数（每行一个）<Textarea name="arguments" rows={4} defaultValue={slot.tui_extra_args.join("\n")} /></label>
            </fieldset>
            <Button type="submit" className="col-span-full" disabled={busy}>保存 {slot.label}</Button>
          </form>
        </details>
      </Card>;
    })}
    {providers && <ProviderEditor key={providers.config_revision} providers={providers} busy={busy} onSave={onSave} />}
  </div>;
}
