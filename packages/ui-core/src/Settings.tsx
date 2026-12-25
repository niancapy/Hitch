import { useState } from "react";
import type {
  BuiltinPiProviderConfig, BuiltinPiProvidersPutParams, BuiltinPiProvidersSnapshot,
  NodeAgentProbeStatus, NodeAgentSlotPatch, NodeSelfUpgradeParams, NodeSelfUpgradeResult,
  NodeSettingsPatchParams, NodeSettingsSnapshot, UiSurfacePreferences,
} from "@hitch/protocol";
import { adapterKey } from "./Composer";
import {
  IconArrowUpCircle, IconKeyboard, IconMoon, IconPlus, IconRefresh, IconScanSearch, IconSun,
} from "./icons";
import { Badge, Button, Card, Input, Switch, Textarea } from "./primitives";

export type SettingsSection = "all" | "models" | "profiles" | "quota" | "upgrade" | "appearance";

const presets = {
  Anthropic: { name: "anthropic", api: "anthropic-messages", base_url: "https://api.anthropic.com" },
  OpenAI: { name: "openai", api: "openai-completions", base_url: "https://api.openai.com/v1" },
  Google: { name: "google", api: "google-generative-ai", base_url: "https://generativelanguage.googleapis.com/v1beta" },
  "Custom Base URL": { name: "", api: "openai-completions", base_url: "" },
};

type ProviderProps = {
  providers: BuiltinPiProvidersSnapshot;
  onSave: (params: BuiltinPiProvidersPutParams) => void;
  onClone?: () => Promise<BuiltinPiProvidersSnapshot | undefined>;
  busy: boolean;
};

type ProviderDraft = BuiltinPiProviderConfig & { keyAction?: "replace" | "clear" };

function endpoint(url: string) {
  return /[?#]/.test(url) ? url.trim() : url.trim().replace(/\/+$/, "");
}

export function ProviderEditor({ providers, onSave, onClone, busy }: ProviderProps) {
  const [entries, setEntries] = useState<ProviderDraft[]>(providers.providers);
  const [cloning, setCloning] = useState(false);
  const [preset, setPreset] = useState<keyof typeof presets>("Anthropic");
  function update(index: number, patch: Partial<ProviderDraft>) {
    setEntries(entries.map((entry, i) => i === index ? { ...entry, ...patch } : entry));
  }
  const originals = new Map(providers.providers.map(p => [p.name, p]));
  const rows = entries.map(entry => {
    const name = entry.name.trim();
    const original = originals.get(name);
    const changedEndpoint = original?.has_api_key && endpoint(entry.base_url) !== endpoint(original.base_url);
    return { entry, name, original, changedEndpoint };
  });
  const duplicate = new Set(rows.map(row => row.name)).size !== rows.length;
  const blocked = busy || duplicate || rows.some(({ entry, changedEndpoint }) => changedEndpoint && !entry.keyAction);
  async function clone() {
    const local = await onClone!();
    if (!local) return;
    const configs = new Map(originals);
    for (const p of local.providers) {
      const remote = configs.get(p.name);
      configs.set(p.name, { ...p, has_api_key: remote?.has_api_key ?? false });
    }
    setEntries([...configs.values()]);
    setCloning(true);
  }
  return <form key={String(cloning)} className="stack" onSubmit={e => {
    e.preventDefault();
    if (blocked || !e.currentTarget.checkValidity()) return;
    const data = new FormData(e.currentTarget);
    const api_keys: Record<string, string> = Object.create(null);
    const configs = rows.map(({ entry, name, original, changedEndpoint }, i) => {
      const secret = String(data.get("secret-" + i) ?? "").trim();
      if (entry.keyAction === "clear") api_keys[name] = "";
      else if (secret) api_keys[name] = secret;
      const models = String(data.get("models-" + i)).split(",").map(m => m.trim()).filter(Boolean);
      const base_url = original?.has_api_key && !changedEndpoint ? original.base_url : entry.base_url.trim();
      return { name, api: entry.api, base_url, models, has_api_key: entry.has_api_key };
    });
    onSave({ target_node_id: providers.node_id, expected_revision: providers.config_revision, providers: configs, api_keys });
  }}>
    <div className="row flex-wrap">
      <h2 className="grow">BuiltinPi 供应商</h2>
      <select aria-label="供应商类型" value={preset} onChange={e => setPreset(e.target.value as keyof typeof presets)}>
        {Object.keys(presets).map(name => <option key={name}>{name}</option>)}
      </select>
      <Button className="subtle-outline" disabled={busy} onClick={() => setEntries([...entries, { ...presets[preset], models: [], has_api_key: false }])}>
        <IconPlus size={14} /> 添加供应商
      </Button>
    </div>
    {onClone && !cloning && <Button className="subtle-outline self-start" disabled={busy} onClick={clone}>
      从本机克隆 Provider 配置到此设备
    </Button>}
    {cloning && <p role="status">请核对同名供应商的地址和模型。本机密钥不可读，请重新输入要同步的密钥。地址相同时留空保留远端密钥。</p>}
    {rows.map(({ entry, changedEndpoint }, i) => {
      const clear = entry.keyAction === "clear";
      return <Card key={i}>
        <fieldset className="fields" disabled={busy}>
          <label>名称<Input required readOnly={i < providers.providers.length} value={entry.name}
            onChange={e => update(i, { name: e.target.value })} /></label>
          <label>API 类型<Input required value={entry.api} onChange={e => update(i, { api: e.target.value })} /></label>
          <label className="col-span-full">Base URL<Input type="url" required value={entry.base_url}
            onChange={e => update(i, { base_url: e.target.value, keyAction: undefined })} /></label>
          <label>模型列表<Input name={"models-" + i} defaultValue={entry.models.join(", ")} placeholder="用逗号分隔" /></label>
          <label>API Key {entry.has_api_key && <Badge>已配置</Badge>}
            <Input key={clear ? "clear" : entry.base_url} name={"secret-" + i} aria-label="API Key" type="password" autoComplete="new-password"
              required={changedEndpoint && !clear} disabled={clear}
              onChange={e => update(i, { keyAction: e.target.value.trim() ? "replace" : undefined })}
              pattern={changedEndpoint ? ".*\\S.*" : undefined}
              placeholder={entry.has_api_key && !changedEndpoint ? "留空保留原密钥" : "输入密钥"} />
          </label>
          {changedEndpoint && <label className="row">
            <Switch aria-label="清空旧密钥" checked={clear}
              onCheckedChange={checked => update(i, { keyAction: checked ? "clear" : undefined })} />清空旧密钥
          </label>}
          {changedEndpoint && !entry.keyAction && <p className="col-span-full" role="alert">
            为防止旧密钥泄露到新地址，请输入新密钥或选择清空旧密钥。
          </p>}
        </fieldset>
      </Card>;
    })}
    {entries.length > providers.providers.length &&
      <Button className="self-end" disabled={busy} onClick={() => setEntries(entries.slice(0, -1))}>撤销上次添加</Button>}
    {duplicate && <p role="alert">供应商名称重复</p>}
    {!!entries.length && <Button className="primary self-end" type="submit" disabled={blocked}>
      {cloning ? "确认克隆并保存" : "保存供应商"}
    </Button>}
  </form>;
}

function Probe({ probe }: { probe?: NodeAgentProbeStatus }) {
  if (!probe) return <p className="meta">尚未探测</p>;
  const { quota_state: quota, auth_state: auth } = probe;
  return <div className="meta tabular">
    <p>{probe.resolved_path ?? (probe.binary_found ? "已找到程序" : "未找到程序")} · {probe.version ?? "版本未知"}</p>
    <p>认证 {typeof auth === "string" ? auth : auth.missing_credentials.hint} · 配额 {quota.state}
      {quota.state === "cooldown" && " · " + quota.reason + " · " + new Date(quota.reset_at_ms).toLocaleString()}
      {quota.state === "daily_budget_reached" && " · $" + quota.spent_usd + " / $" + quota.cap_usd}</p>
    {probe.detail_note && <p>{probe.detail_note}</p>}
  </div>;
}

export type Device = {
  id: string;
  name: string;
  online: boolean;
  latency?: number | null;
  version?: string | null;
  os?: string;
};

export function NodeSwitcherBar({ nodes, local, selected, onChange, busy }: {
  nodes: Device[]; local: string; selected: string; onChange: (id: string) => void; busy: boolean;
}) {
  return <nav className="node-switcher" aria-label="设置设备">
    {nodes.map(node => <Button key={node.id} aria-pressed={node.id === selected} disabled={busy}
      onClick={() => onChange(node.id)}>
      <span className="row"><strong>{node.name}</strong>{node.id === local && <Badge>本机</Badge>}</span>
      <span className={"connection tabular" + (node.online ? " connected" : "")}>
        {node.online ? "在线" : "离线"}{node.latency != null && " · " + node.latency + " ms"}
      </span>
      {(node.os || node.version) && <span className="meta">{[node.os, node.version && "hitchd " + node.version].filter(Boolean).join(" · ")}</span>}
    </Button>)}
  </nav>;
}

type SettingsProps = {
  snapshot: NodeSettingsSnapshot;
  localNodeId?: string;
  section?: SettingsSection;
  dark?: boolean;
  onToggleTheme?: () => void;
  prefs: UiSurfacePreferences;
  onSavePrefs: (prefs: UiSurfacePreferences) => void;
  onClone?: ProviderProps["onClone"];
  providers?: BuiltinPiProvidersSnapshot;
  onPatch: (params: NodeSettingsPatchParams) => void;
  onSave: ProviderProps["onSave"];
  onProbe: () => void;
  onRefresh: () => void;
  onSelfUpgrade?: (params: NodeSelfUpgradeParams) => Promise<NodeSelfUpgradeResult | undefined> | void;
  upgradeResult?: NodeSelfUpgradeResult;
  upgradeError?: string;
  upgrading?: boolean;
  busy: boolean;
};

const UPGRADE_OUTCOME_META = {
  promoted: { label: "Promoted · 热升级已生效", badge: "badge-success", isAlert: false },
  rolled_back: { label: "RolledBack · 看门狗已自动回滚", badge: "badge-danger", isAlert: true },
  rejected: { label: "Rejected · 升级已拒绝", badge: "badge-danger", isAlert: true },
} as const;

function SelfUpgradeSection({
  snapshot, isRemote, busy, upgrading = false, upgradeResult, upgradeError, onSelfUpgrade,
}: {
  snapshot: NodeSettingsSnapshot;
  isRemote: boolean;
  busy: boolean;
  upgrading?: boolean;
  upgradeResult?: NodeSelfUpgradeResult;
  upgradeError?: string;
  onSelfUpgrade: (params: NodeSelfUpgradeParams) => Promise<NodeSelfUpgradeResult | undefined> | void;
}) {
  const [source, setSource] = useState("");
  const [sha256, setSha256] = useState("");
  const [expectedVersion, setExpectedVersion] = useState("");
  const [observationWindowMs, setObservationWindowMs] = useState("");
  const [validationError, setValidationError] = useState("");
  const disabled = busy || upgrading;
  const outcomeMeta = upgradeResult ? UPGRADE_OUTCOME_META[upgradeResult.outcome] : undefined;

  return <Card>
    <div className="row flex-wrap">
      <IconArrowUpCircle size={16} />
      <h2 className="grow">{isRemote ? "一键热升级远端 Daemon" : "一键热升级 Daemon"}</h2>
      <Badge>{snapshot.display_name}</Badge>
      <Badge>当前 hitchd {snapshot.daemon_version}</Badge>
    </div>
    <p className="meta">
      仅支持受控缓存标识（cache://&lt;name&gt;）或 HTTPS Release URL，且必须提供 64 位 SHA-256 摘要；切槽后看门狗自动观察新进程健康度，异常时自动回滚至上一版本。
    </p>
    <form className="stack" noValidate onSubmit={event => {
      event.preventDefault();
      setValidationError("");
      const trimmedSource = source.trim();
      if (!trimmedSource || disabled) return;
      const trimmedSha = sha256.trim();
      if (!/^[0-9a-fA-F]{64}$/.test(trimmedSha)) {
        setValidationError("请填写合法的 64 位十六进制 SHA-256 摘要");
        return;
      }
      const trimmedVersion = expectedVersion.trim();
      const trimmedWindow = observationWindowMs.trim();
      let parsedWindow: number | undefined;
      if (trimmedWindow) {
        const value = Number(trimmedWindow);
        if (!Number.isSafeInteger(value) || value < 500 || value > 300_000) {
          setValidationError("观察窗口必须为 500 至 300000 毫秒的整数");
          return;
        }
        parsedWindow = value;
      }
      const params: NodeSelfUpgradeParams = {
        target_node_id: snapshot.node_id,
        source: trimmedSource,
        expected_sha256: trimmedSha,
        ...(trimmedVersion ? { expected_version: trimmedVersion } : {}),
        ...(parsedWindow !== undefined ? { observation_window_ms: parsedWindow } : {}),
      };
      void onSelfUpgrade(params);
    }}>
      <fieldset className="fields" disabled={disabled}>
        <label className="col-span-full">升级源（缓存标识 cache:// 或 HTTPS Release URL）
          <Input required pattern=".*\S.*" aria-label="升级源" value={source}
            onChange={e => setSource(e.target.value)}
            placeholder="例如 https://releases.example.com/hitchd-0.6.0 或 cache://hitchd-0.6.0" />
        </label>
        <label>校验 SHA-256（必填）
          <Input aria-label="校验 SHA-256" value={sha256}
            onChange={e => setSha256(e.target.value)} placeholder="必填：64 位十六进制 SHA-256" />
        </label>
        <label>期望版本（可选）
          <Input aria-label="期望版本" value={expectedVersion}
            onChange={e => setExpectedVersion(e.target.value)} placeholder="例如 0.6.0" />
        </label>
        <label>看门狗观察窗口 ms（可选）
          <Input aria-label="观察窗口 ms" type="number" min="500" max="300000" step="1" value={observationWindowMs}
            onChange={e => setObservationWindowMs(e.target.value)} placeholder="默认 30000（500 - 300000）" />
        </label>
      </fieldset>
      {validationError && <div role="alert">{validationError}</div>}
      <div className="row justify-end">
        <Button type="submit" className="primary" disabled={disabled || !source.trim()}>
          <IconArrowUpCircle size={14} />{upgrading ? "正在热升级并观察看门狗…" : (isRemote ? "一键热升级远端 Daemon" : "一键热升级 Daemon")}
        </Button>
      </div>
    </form>

    {upgradeError && <div role="alert" aria-label="热升级错误">热升级失败：{upgradeError}</div>}

    {upgradeResult && outcomeMeta && (
      <div
        className="self-upgrade-receipt"
        data-outcome={upgradeResult.outcome}
        role={outcomeMeta.isAlert ? "alert" : "status"}
        aria-label="Daemon 热升级结果"
      >
        <div className="row flex-wrap">
          <span className={"badge " + outcomeMeta.badge}>{outcomeMeta.label}</span>
          <Badge>{upgradeResult.previous_version} -&gt; {upgradeResult.active_version}</Badge>
          <Badge>看门狗观察 {upgradeResult.observed_ms} ms</Badge>
          <Badge>{upgradeResult.node_id}</Badge>
        </div>
        {upgradeResult.rollback_reason && (
          <p className="meta">回滚 / 拒绝原因：{upgradeResult.rollback_reason}</p>
        )}
      </div>
    )}
  </Card>;
}

function WorkbenchSettings({ prefs, onSavePrefs, busy, dark, onToggleTheme }: Pick<SettingsProps, "prefs" | "onSavePrefs" | "busy" | "dark" | "onToggleTheme">) {
  const [draft, setDraft] = useState(prefs);
  return <>
    <Card>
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
    </Card>

    <Card>
      <div className="row flex-wrap">
        <IconKeyboard size={15} />
        <h2 className="grow">外观与快捷键</h2>
        {onToggleTheme && <Button className="subtle-outline" onClick={onToggleTheme}>
          {dark ? <><IconSun size={14} />切换浅色主题</> : <><IconMoon size={14} />切换深色主题</>}
        </Button>}
      </div>
      <div className="shortcuts-grid">
        <div className="shortcut-row">
          <span>全局命令面板</span>
          <kbd>Ctrl K</kbd>
        </div>
        <div className="shortcut-row">
          <span>折叠 / 展开对话侧栏</span>
          <kbd>Ctrl B</kbd>
        </div>
        <div className="shortcut-row">
          <span>打开 / 折叠终端抽屉</span>
          <kbd>Ctrl `</kbd>
        </div>
        <div className="shortcut-row">
          <span>打开设备设置</span>
          <kbd>Ctrl ,</kbd>
        </div>
      </div>
    </Card>
  </>;
}

export function Settings({ snapshot, localNodeId, section = "all", dark, onToggleTheme, providers, onPatch, onSave,
  onProbe, onRefresh, busy, prefs, onSavePrefs, onClone, onSelfUpgrade, upgradeResult, upgradeError, upgrading }: SettingsProps) {
  function patch(slot: NodeAgentSlotPatch) {
    onPatch({
      target_node_id: snapshot.node_id, expected_revision: snapshot.config_revision,
      patch: { agent_configs: [slot] },
    });
  }
  const isRemote = !!localNodeId && snapshot.node_id !== localNodeId;
  const showModels = section === "all" || section === "models";
  const showQuota = section === "all" || section === "quota";
  const showUpgrade = section === "all" || section === "upgrade";
  const showAppearance = section === "all" || section === "appearance";

  return <>
    <div className="wb-header row flex-wrap">
      <div className="grow"><h1>{snapshot.display_name}</h1>
        <p className="meta tabular">{snapshot.os_arch} · hitchd {snapshot.daemon_version} · 修订 {snapshot.config_revision}</p>
      </div>
      <Button className="subtle-outline" disabled={busy} onClick={onRefresh}><IconRefresh size={14} /> 刷新</Button>
      <Button className="subtle-outline" disabled={busy} onClick={onProbe}><IconScanSearch size={14} /> 重新探测</Button>
    </div>

    {showUpgrade && onSelfUpgrade && <SelfUpgradeSection
      snapshot={snapshot}
      isRemote={isRemote}
      busy={busy}
      upgrading={upgrading}
      upgradeResult={upgradeResult}
      upgradeError={upgradeError}
      onSelfUpgrade={onSelfUpgrade}
    />}

    {showQuota && <Card>
      <h2>工作区与每日预算上限</h2>
      <form className="fields" key={JSON.stringify([snapshot.worktree_root, snapshot.daily_api_cap_usd])}
        onSubmit={event => {
          event.preventDefault();
          const values = new FormData(event.currentTarget);
          onPatch({ target_node_id: snapshot.node_id, expected_revision: snapshot.config_revision,
            patch: { worktree_root: String(values.get("root")).trim(), daily_api_cap_usd: Number(values.get("cap")) } });
        }}>
        <label>Worktree 根目录<Input required disabled={busy} name="root" defaultValue={snapshot.worktree_root} /></label>
        <label>每日 API 上限（USD）<Input required disabled={busy} type="number" min="0" step="any" name="cap"
          defaultValue={snapshot.daily_api_cap_usd} /></label>
        <Button type="submit" className="subtle-outline" disabled={busy}>保存设备设置</Button>
      </form>
    </Card>}

    {showModels && <>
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
      {providers && <ProviderEditor key={providers.config_revision} providers={providers} busy={busy} onSave={onSave} onClone={onClone} />}
    </>}

    {showAppearance && <WorkbenchSettings key={JSON.stringify(prefs)} prefs={prefs} onSavePrefs={onSavePrefs}
      busy={busy} dark={dark} onToggleTheme={onToggleTheme} />}
  </>;
}
