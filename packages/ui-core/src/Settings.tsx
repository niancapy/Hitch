import { useState } from "react";
import type {
  BuiltinPiProviderConfig, BuiltinPiProvidersPutParams, BuiltinPiProvidersSnapshot,
  NodeAgentProbeStatus, NodeAgentSlotPatch, NodeSelfUpgradeParams, NodeSelfUpgradeResult,
  ExternalSkillTarget, ExternalSkillState, NodeSkillsResult, NodeSettingsPatchParams, NodeSettingsSnapshot, UiSurfacePreferences,
} from "@hitch/protocol";
import { adapterDisplayName, adapterKey } from "./Composer";
import { ModelEffortFields, type ModelSources } from "./components/ModelEffortFields";
import {
  detectDesktopPlatform, formatControlShortcut, formatShortcut, type DesktopPlatform,
} from "./desktopWindow";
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
      <h2 className="grow">Hitch Agent 模型供应商</h2>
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

type ProbeHintItem = {
  text: string;
  command?: string;
};

function localizeProbeNote(raw: string): ProbeHintItem {
  const text = raw.trim();
  if (/^Run codex login$/i.test(text)) {
    return { text: "尚未完成登录，请运行登录命令：", command: "codex login" };
  }
  if (/^Run claude auth login$/i.test(text)) {
    return { text: "尚未完成登录，请运行登录命令：", command: "claude auth login" };
  }
  if (/^Run agy to sign in$/i.test(text)) {
    return { text: "尚未完成登录，请运行命令完成账号登录：", command: "agy" };
  }
  if (/^Configure (?:the )?(?:Hitch Agent|BuiltinPi) provider in Settings$/i.test(text) || /^Configure credentials on the target node$/i.test(text)) {
    return { text: "请在下方「Hitch Agent 模型供应商」配置模型地址与 API Key。" };
  }
  if (/^Run pi to configure a provider$/i.test(text)) {
    return { text: "请先运行 Pi 命令配置模型供应商：", command: "pi" };
  }
  if (/^Run omp login$/i.test(text) || /^请运行 omp login 或配置模型供应商凭据$/i.test(text)) {
    return { text: "尚未完成登录，请配置模型供应商凭据或运行登录命令：", command: "omp login" };
  }
  if (/未发现 OMP 登录凭据/i.test(text)) {
    return { text: "未发现 OMP 登录凭据，请运行登录命令：", command: "omp login" };
  }
  if (/未检测到可用 OMP CLI|Install (?:oh-my-pi|OMP CLI)/i.test(text)) {
    return { text: "未检测到可用 OMP CLI，请先安装 oh-my-pi 后运行登录命令：", command: "omp login" };
  }
  if (/OMP 登录状态未确认|OMP sign-in not verified/i.test(text)) {
    return { text: "OMP 登录状态待确认，可运行命令核实当前账号：", command: "omp login" };
  }
  if (/Install Codex CLI/i.test(text)) {
    return { text: "请先安装 Codex CLI 并登录：", command: "npm i -g @openai/codex && codex login" };
  }
  if (/Install Claude Code/i.test(text)) {
    return { text: "请先安装 Claude Code 后执行登录：", command: "claude auth login" };
  }
  if (/Install Antigravity CLI/i.test(text)) {
    return { text: "请先安装 Antigravity CLI 后执行登录：", command: "agy" };
  }
  if (/Install Hitch Agent/i.test(text)) {
    return { text: "请确保 Hitch Agent 运行时已就绪，并在下方配置模型供应商。" };
  }
  if (/Install Pi CLI/i.test(text)) {
    return { text: "请将 Pi CLI 安装到 PATH，然后运行命令配置供应商：", command: "pi" };
  }
  if (/Sign-in not verified|Run agy to check your account/i.test(text)) {
    return { text: "登录态待确认，可运行命令检查当前账号：", command: "agy" };
  }
  if (/Install Node\.js with working npx/i.test(text)) {
    return { text: "需安装可用的 Node.js（含 npx）以自动启动 ACP 桥接适配器。" };
  }
  const wrongBridge = text.match(/binary_path requires ([\w-]+), not ([\w-]+)/i);
  if (wrongBridge) {
    return {
      text: `高级 ACP 适配器路径需指向 ${wrongBridge[1]}，请勿填写普通 ${wrongBridge[2]} CLI；留空即可自动使用 npx ACP 桥接。`,
    };
  }
  const skills = text.match(/Detected (\d+) local skills in (.+)/i);
  if (skills) {
    return { text: `已检测到本机 ${skills[1]} 项 Skills` };
  }
  if (/Cannot read local Pi skills/i.test(text)) {
    return { text: "无法读取本机技能目录。" };
  }
  if (/Cannot read Hitch Agent models\.json/i.test(text)) {
    return { text: "无法读取 Hitch Agent 的模型配置文件 models.json。" };
  }
  if (/CLI probe timed out/i.test(text)) {
    return { text: "引擎探测超时，请检查本机环境或稍后点击「重新探测」。" };
  }
  const exitCode = text.match(/CLI probe exited with code (-?\d+)/i);
  if (exitCode) {
    return { text: `引擎探测异常退出（退出码 ${exitCode[1]}），请检查本机安装与登录状态。` };
  }
  if (/Check the custom ACP command/i.test(text)) {
    return { text: "请检查下方自定义 ACP 适配器路径与启动参数。" };
  }
  return { text };
}

function Probe({ probe, probing }: { probe?: NodeAgentProbeStatus; probing?: boolean }) {
  if (!probe) {
    return <p className="meta">{probing ? "正在探测本机引擎状态…" : "等待探测"}</p>;
  }
  const { quota_state: quota, auth_state: auth } = probe;
  const authMeta =
    auth === "ready"
      ? { label: "就绪", badge: "badge-success", hint: null as string | null }
      : auth === "unknown"
        ? { label: "待确认", badge: "", hint: null as string | null }
        : { label: "缺少认证", badge: "badge-warn", hint: auth.missing_credentials.hint };
  const quotaMeta =
    quota.state === "healthy"
      ? { label: "健康", detail: "" }
      : quota.state === "cooldown"
        ? { label: "冷却中", detail: ` · ${quota.reason} · ${new Date(quota.reset_at_ms).toLocaleString()}` }
        : { label: "已达每日预算上限", detail: ` · $${quota.spent_usd} / $${quota.cap_usd}` };

  const noteItems: ProbeHintItem[] = [];
  if (probe.detail_note) {
    for (const part of probe.detail_note.split(/\.\s+|；/)) {
      const trimmed = part.trim().replace(/\.$/, "");
      if (!trimmed) continue;
      const localized = localizeProbeNote(trimmed);
      if (!noteItems.some(item => item.text === localized.text && item.command === localized.command)) {
        noteItems.push(localized);
      }
    }
  }
  if (authMeta.hint) {
    const localized = localizeProbeNote(authMeta.hint);
    const alreadyCovered = noteItems.some(
      item =>
        (item.text === localized.text && item.command === localized.command) ||
        (localized.command && item.command === localized.command),
    );
    if (!alreadyCovered) {
      noteItems.unshift(localized);
    }
  }

  return <div className="probe-panel meta tabular">
    <p>{probe.resolved_path ?? (probe.binary_found ? "已找到程序" : "未检测到本机程序")} · {probe.version ?? "版本待确认"}</p>
    <div className="probe-status-row">
      <span>认证</span>
      <span className={"badge " + authMeta.badge}>{authMeta.label}</span>
      <span>配额</span>
      <span className={"badge " + (quota.state === "healthy" ? "badge-success" : "badge-warn")}>
        {quotaMeta.label}{quotaMeta.detail}
      </span>
    </div>
    {noteItems.length > 0 && (
      <div className="probe-hint-list">
        {noteItems.map((item, idx) => (
          <p key={idx} className="probe-hint-item">
            <span>{item.text}</span>
            {item.command && <code className="probe-code">{item.command}</code>}
          </p>
        ))}
      </div>
    )}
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

type SettingsProps = ModelSources & {
  snapshot: NodeSettingsSnapshot;
  localNodeId?: string;
  platform?: DesktopPlatform;
  section?: SettingsSection;
  dark?: boolean;
  onToggleTheme?: () => void;
  prefs: UiSurfacePreferences;
  onSavePrefs: (prefs: UiSurfacePreferences) => void;
  onClone?: ProviderProps["onClone"];
  providers?: BuiltinPiProvidersSnapshot;
  onPatch: (params: NodeSettingsPatchParams) => void;
  onSkills?: (action: "status" | "install" | "uninstall") => Promise<NodeSkillsResult>;
  onSave: ProviderProps["onSave"];
  onProbe: () => void;
  onRefresh: () => void;
  onSelfUpgrade?: (params: NodeSelfUpgradeParams) => Promise<NodeSelfUpgradeResult | undefined> | void;
  upgradeResult?: NodeSelfUpgradeResult;
  upgradeError?: string;
  upgrading?: boolean;
  probing?: boolean;
  busy: boolean;
};

const UPGRADE_OUTCOME_META = {
  promoted: { label: "热升级已生效", badge: "badge-success", isAlert: false },
  rolled_back: { label: "看门狗已自动回滚", badge: "badge-danger", isAlert: true },
  rejected: { label: "升级已拒绝", badge: "badge-danger", isAlert: true },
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
      <span className="meta tabular">{snapshot.display_name} · 当前 hitchd {snapshot.daemon_version}</span>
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
          <span className="meta tabular">
            {upgradeResult.previous_version} -&gt; {upgradeResult.active_version} · 看门狗观察 {upgradeResult.observed_ms} ms · {upgradeResult.node_id}
          </span>
        </div>
        {upgradeResult.rollback_reason && (
          <p className="meta">回滚 / 拒绝原因：{upgradeResult.rollback_reason}</p>
        )}
      </div>
    )}
  </Card>;
}

const TERMINAL_APPEARANCE_STORAGE_KEY = "hitch.terminal.appearance";
const TERMINAL_APPEARANCE_EVENT = "hitch:terminal-appearance-changed";

const TERMINAL_FONT_PRESETS = [
  {
    label: "自动 Nerd Font 栈（推荐）",
    value: '"MesloLGS NF", "JetBrainsMono Nerd Font", "Symbols Nerd Font Mono", "PingFang SC", "Microsoft YaHei Mono", monospace',
  },
  { label: "MesloLGS NF", value: '"MesloLGS NF"' },
  { label: "JetBrainsMono Nerd Font", value: '"JetBrainsMono Nerd Font"' },
  { label: "FiraCode Nerd Font", value: '"FiraCode Nerd Font"' },
  { label: "CaskaydiaCove Nerd Font", value: '"CaskaydiaCove Nerd Font"' },
];

function writeLocalTerminalAppearance(next: { fontFamily?: string; fontSize?: number; lineHeight?: number }) {
  try {
    const payload: Record<string, string | number> = {};
    if (next.fontFamily?.trim()) payload.fontFamily = next.fontFamily.trim();
    if (typeof next.fontSize === "number" && Number.isFinite(next.fontSize) && next.fontSize >= 6 && next.fontSize <= 72) {
      payload.fontSize = next.fontSize;
    }
    if (typeof next.lineHeight === "number" && Number.isFinite(next.lineHeight) && next.lineHeight >= 1 && next.lineHeight <= 3) {
      payload.lineHeight = next.lineHeight;
    }
    localStorage.setItem(TERMINAL_APPEARANCE_STORAGE_KEY, JSON.stringify(payload));
    window.dispatchEvent(new CustomEvent(TERMINAL_APPEARANCE_EVENT));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function WorkbenchSettings({
  prefs, onSavePrefs, busy, dark, onToggleTheme, platform,
}: Pick<SettingsProps, "prefs" | "onSavePrefs" | "busy" | "dark" | "onToggleTheme"> & { platform: DesktopPlatform }) {
  const [draft, setDraft] = useState(prefs);

  function updateTerminalField(patch: Partial<UiSurfacePreferences>) {
    setDraft(current => {
      const next = { ...current, ...patch };
      writeLocalTerminalAppearance({
        fontFamily: next.terminal_font_family,
        fontSize: next.terminal_font_size,
        lineHeight: next.terminal_line_height,
      });
      return next;
    });
  }

  return <>
    <Card>
      <h2>工作台与终端</h2>
      <form className="stack" onSubmit={event => {
        event.preventDefault();
        writeLocalTerminalAppearance({
          fontFamily: draft.terminal_font_family,
          fontSize: draft.terminal_font_size,
          lineHeight: draft.terminal_line_height,
        });
        onSavePrefs(draft);
      }}>
        <fieldset className="fields" disabled={busy}>
          <label>默认 Worker 打开方式<select value={draft.default_worker_surface}
            onChange={e => setDraft({ ...draft, default_worker_surface: e.target.value as UiSurfacePreferences["default_worker_surface"] })}>
            <option value="chat">聊天</option>
            <option value="terminal">终端</option>
          </select></label>
          <label>终端字体<Input required maxLength={256} list="hitch-terminal-font-presets" value={draft.terminal_font_family}
            placeholder="MesloLGS NF / JetBrainsMono Nerd Font"
            onChange={e => updateTerminalField({ terminal_font_family: e.target.value })} /></label>
          <datalist id="hitch-terminal-font-presets">
            {TERMINAL_FONT_PRESETS.map(item => <option key={item.label} value={item.value}>{item.label}</option>)}
          </datalist>
          <label>字号<Input required type="number" min="6" max="72" value={draft.terminal_font_size || ""}
            onChange={e => updateTerminalField({ terminal_font_size: Number(e.target.value) })} /></label>
          <label>行高<Input required type="number" min="1" max="3" step="any" value={draft.terminal_line_height || ""}
            onChange={e => updateTerminalField({ terminal_line_height: Number(e.target.value) })} /></label>
        </fieldset>
        <p className="meta">支持 Nerd Font / Powerline 符号自动回退（MesloLGS NF、JetBrainsMono Nerd Font、Symbols Nerd Font Mono 等），修改字体与字号即时生效于已打开终端。</p>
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
          <kbd>{formatShortcut("K", platform)}</kbd>
        </div>
        <div className="shortcut-row">
          <span>折叠 / 展开对话侧栏</span>
          <kbd>{formatShortcut("B", platform)}</kbd>
        </div>
        <div className="shortcut-row">
          <span>打开 / 折叠终端抽屉</span>
          <kbd>{formatControlShortcut("`", platform)}</kbd>
        </div>
        <div className="shortcut-row">
          <span>打开设备设置</span>
          <kbd>{formatShortcut(",", platform)}</kbd>
        </div>
      </div>
    </Card>
  </>;
}

const skillTargets: Record<ExternalSkillTarget, string> = {
  shared: "共享目录 (~/.agents/skills)", codex: "Codex", claude: "Claude", omp: "OMP", antigravity: "Antigravity",
};
const skillLabels: Record<ExternalSkillState, string> = {
  absent: "未安装", installed: "已同步", outdated: "待更新", modified: "已修改", conflict: "冲突", error: "错误", unsupported: "不支持",
};

function ExternalSkills({ snapshot, busy, onPatch, onSkills }: Pick<SettingsProps, "snapshot" | "busy" | "onPatch" | "onSkills">) {
  const { node_id, config_revision, external_skill_sync: { enabled, targets } } = snapshot;
  const [pending, setPending] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState("");
  const [rows, setRows] = useState<NodeSkillsResult["targets"]>([]);
  const disabled = busy || pending;

  function patch(nextEnabled: boolean, selected = targets) {
    onPatch({ target_node_id: node_id, expected_revision: config_revision,
      patch: { external_skill_sync: { enabled: nextEnabled, targets: selected } } });
  }

  async function check(action: "status" | "install" | "uninstall") {
    if (!onSkills || disabled) return;
    setPending(true);
    setExpanded(true);
    setError("");
    try {
      const result = await onSkills(action);
      if (result.node_id !== node_id) throw new Error("技能状态与目标设备不匹配");
      setRows(previous => action === "status" ? result.targets :
        [...result.targets, ...previous.filter(row => !result.targets.some(next => next.target === row.target))]);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setPending(false);
    }
  }

  return <Card>
    <div className="row"><h2 className="grow">外部终端技能持久化</h2>
      <Switch aria-label="启用外部终端技能持久化" checked={enabled} disabled={disabled} onCheckedChange={value => patch(value)} />
    </div>
    <p className="meta">Hitch 内启动的对话与终端默认按会话自动注入协作技能；此设置仅接管你在 Hitch 外部单独启动的终端工具技能目录（按当前所选设备生效）。</p>
    <div className="skill-targets">
      {(Object.keys(skillTargets) as ExternalSkillTarget[]).map(target => {
        const row = expanded && rows.find(item => item.target === target);
        return <div className="row flex-wrap" key={target}>
          <label className="row grow"><input type="checkbox" checked={targets.includes(target)} disabled={disabled}
            onChange={event => patch(enabled, event.target.checked ? [...targets, target] : targets.filter(id => id !== target))} />
            {skillTargets[target]}</label>
          {row && <small className="row">{row.path}<Badge>{skillLabels[row.status]}</Badge></small>}
        </div>;
      })}
    </div>
    <div className="row flex-wrap">
      <Button disabled={disabled || !onSkills} aria-expanded={expanded}
        onClick={() => expanded ? setExpanded(false) : check("status")}>{expanded ? "收起状态" : "展开状态"}</Button>
      <Button disabled={disabled || !onSkills} onClick={() => check("status")}>检查状态</Button>
      <Button disabled={disabled || !onSkills || !targets.length} onClick={() => check("install")}>安装或更新</Button>
      <Button disabled={disabled || !onSkills || !targets.length} onClick={() => check("uninstall")}>卸载托管技能</Button>
    </div>
    {pending && <p role="status">正在处理技能目录…</p>}
    {error && <p role="alert">{error}</p>}
  </Card>;
}

export function Settings({ snapshot, onSkills, localNodeId, platform, section = "all", dark, onToggleTheme, providers, onPatch, onSave,
  onProbe, onRefresh, busy, probing, prefs, onSavePrefs, onClone, onSelfUpgrade, upgradeResult, upgradeError, upgrading,
  ...models }: SettingsProps) {
  const resolvedPlatform = platform ?? detectDesktopPlatform();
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
        const displayName = adapterDisplayName(slot.adapter, { compact: true, fallbackLabel: slot.label });
        const probe = snapshot.agent_probes.find(p => adapterKey(p.adapter) === key);
        const isAcpBridgeSlot = slot.adapter.slot === "codex" || slot.adapter.slot === "claude";
        const bridgeName = slot.adapter.slot === "codex" ? "codex-acp" : "claude-agent-acp";
        const cliName = slot.adapter.slot === "codex" ? "codex" : "claude";
        return <Card key={key}>
          <div className="row">
            <h2 className="grow">{displayName}
              {slot.adapter.slot === "custom_acp" && <> <span className="meta tabular">自定义 ACP · {slot.adapter.slot_id}</span></>}
            </h2>
            <Switch aria-label={displayName} checked={slot.enabled} disabled={busy}
              onCheckedChange={enabled => patch({ adapter: slot.adapter, enabled })} />
          </div>
          <Probe probe={probe} probing={probing} />
          <label className="row flex-wrap">默认打开方式
            <select aria-label={displayName + " 默认打开方式"} value={slot.opens_as} disabled={busy}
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
                <label>
                  {isAcpBridgeSlot
                    ? "高级 ACP 适配器路径（非普通 CLI）"
                    : slot.adapter.slot === "custom_acp"
                      ? "ACP 适配器路径"
                      : "CLI / 适配器路径"}
                  <Input name="path" required={slot.adapter.slot === "custom_acp"}
                    placeholder={
                      slot.adapter.slot === "custom_acp"
                        ? "必填"
                        : isAcpBridgeSlot
                          ? `留空自动通过 npx 桥接（勿填普通 ${cliName} CLI）`
                          : "自动发现"
                    }
                    defaultValue={slot.binary_path ?? ""} />
                </label>
                {isAcpBridgeSlot && (
                  <p className="meta">
                    仅用于覆盖 ACP 协议适配器（如 <code>{bridgeName}</code>），切勿填入普通 <code>{cliName}</code> CLI 以免握手失败；如需自定义普通 CLI 路径，请填写右侧「启动命令」。
                  </p>
                )}
                <ModelEffortFields {...models} defaults nodeId={snapshot.node_id} slotKey={key} snapshot={snapshot} />
              </fieldset>
              <fieldset className="stack" disabled={busy}>
                <legend>Terminal (TUI) 启动参数</legend>
                <label>启动命令<Input name="command" placeholder="使用默认 CLI 命令" defaultValue={slot.tui_command ?? ""} /></label>
                <p className="meta">用于交互终端（TUI）的普通 CLI 命令或完整路径。</p>
                <label>附加参数（每行一个）<Textarea name="arguments" rows={4} defaultValue={slot.tui_extra_args.join("\n")} /></label>
              </fieldset>
              <Button type="submit" className="col-span-full" disabled={busy}>保存 {displayName}</Button>
            </form>
          </details>
        </Card>;
      })}
      {snapshot.external_skill_sync
        ? <ExternalSkills key={snapshot.node_id} snapshot={snapshot} onSkills={onSkills} onPatch={onPatch} busy={busy} />
        : <Card><h2>外部终端技能持久化</h2><p>请升级所选设备的 Hitch 以管理外部技能。</p></Card>}
      {providers && providers.node_id === snapshot.node_id && (
        <ProviderEditor
          key={`${providers.node_id}:${providers.config_revision}`}
          providers={providers}
          busy={busy}
          onSave={onSave}
          onClone={onClone}
        />
      )}
    </>}

    {showAppearance && <WorkbenchSettings key={JSON.stringify(prefs)} prefs={prefs} onSavePrefs={onSavePrefs}
      busy={busy} dark={dark} onToggleTheme={onToggleTheme} platform={resolvedPlatform} />}
  </>;
}
