import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AccessLinkResult, ActivePath, HitchRpcClient, HostsListResult, RelayConfigureParams,
  RelayInvitation, RelayInviteResult, RelayPairParams, RelayRevokeParams, RelayState,
  RelayStatus, RemoteDaemonServerEntry, SshBootstrapStage, SshHostTarget,
  SshTransportSetParams, TransportMode,
} from "@hitch/protocol";
import { adapterDisplayName, adapterKey } from "./adapter";
import {
  IconCheck, IconClock, IconCopy, IconLink, IconLock, IconPlus, IconRefresh,
  IconScanSearch, IconServer, IconSettings, IconShieldAlert, IconShieldCheck,
  IconTerminal, IconUnlink,
} from "./icons";
import { Badge, Button, Card, Dialog, Input, Switch, Textarea } from "./primitives";

const stages = [
  ["verifying_ssh_and_host_key", "核验 SSH"],
  ["probing_remote_platform", "探测平台"],
  ["deploying_hitchd_binary", "部署二进制"],
  ["promoting_with_self_test", "自检切换"],
  ["exchanging_mesh_trust_keys", "公钥互信"],
  ["starting_service_and_probing_agents", "启动服务与探针"],
] as const satisfies readonly [SshBootstrapStage, string][];

const TRANSPORT_MODE_OPTIONS: ReadonlyArray<readonly [TransportMode, string]> = [
  ["auto", "自动"],
  ["ssh_forward", "SSH 隧道 (-L)"],
  ["ssh_stdio", "SSH Stdio"],
  ["blind_relay", "自托管盲中继"],
];

const ACTIVE_PATH_META: Record<ActivePath, { label: string; tone: string }> = {
  direct_ws: { label: "直连 Mesh", tone: "badge-success" },
  ssh_forward: { label: "SSH -L 隧道", tone: "badge-accent" },
  ssh_stdio: { label: "SSH Stdio", tone: "" },
  blind_relay: { label: "自托管盲中继", tone: "badge-accent" },
  via: { label: "中转路由", tone: "badge-warn" },
};

const RELAY_STATUS_META: Record<RelayStatus, { label: string; tone: string; summary: string }> = {
  disabled: {
    label: "未配置",
    tone: "",
    summary: "尚未启用自托管盲中继。配置后凭据仅驻留本机内存，不会写入持久化存储。",
  },
  registered: {
    label: "已连接注册",
    tone: "badge-success",
    summary: "已注册到自托管盲中继，可签发 5 分钟一次性配对邀请并建立端到端加密通道。",
  },
  credentials_required: {
    label: "需要重新提供凭据",
    tone: "badge-warn",
    summary: "守护进程重启后不会持久化中继凭据，请重新输入注册密钥或签发令牌恢复连接。",
  },
  reconnecting: {
    label: "重连中",
    tone: "badge-warn",
    summary: "正在重新连接自托管盲中继服务器，现有对端会话将在恢复后自动续连。",
  },
  rejected: {
    label: "凭据被拒绝",
    tone: "badge-danger",
    summary: "中继服务器拒绝了当前凭据，请核对注册密钥或签发令牌后重新提交。",
  },
};

type RelayAuthMode = "static_key" | "signed_token";

type HostActionKind =
  | "ssh_transport"
  | "relay_configure"
  | "relay_disable"
  | "relay_invite"
  | "relay_pair"
  | "relay_revoke"
  | "relay_copy";

const HOSTS_REFRESH_FAILED_NOTICE = "操作已生效，列表刷新失败（请重试刷新）";
const HOSTS_REFRESH_STALE_NOTICE = "主机列表刷新失败，当前列表可能已过期（请手动刷新）";

export type SshBootstrapByTarget = Record<string, {
  inFlight: boolean;
  stage?: SshBootstrapStage;
  detail?: string;
  error?: string;
}>;

function ActivePathBadge({ path }: { path: ActivePath }) {
  const meta = ACTIVE_PATH_META[path];
  return <span
    className={meta.tone ? `badge ${meta.tone}` : "badge"}
    title={path === "blind_relay" ? "端到端 Noise 加密，中继服务器不可见明文" : undefined}
  >
    {path === "blind_relay" && <IconLock size={11} />}
    {meta.label}
  </span>;
}

function isBlindRelayServer(server: RemoteDaemonServerEntry) {
  return server.active_path === "blind_relay" || server.endpoint_url.startsWith("relay://");
}

function canRevokeRelayServer(
  server: RemoteDaemonServerEntry,
  sshTargets: readonly SshHostTarget[],
) {
  if (isBlindRelayServer(server)) return true;
  if (sshTargets.some(target => target.bound_node_id === server.node_id && target.transport_mode === "blind_relay")) {
    return true;
  }
  return !server.active_path && server.endpoint_url.trim() === "";
}

function formatErrorMessage(error: unknown, fallback: string, action: HostActionKind) {
  const err = error as { code?: number; message?: string } | null | undefined;
  const rawMessage = typeof err?.message === "string" ? err.message.trim() : "";
  const lower = rawMessage.toLowerCase();

  if (err?.code === 409 || /revision conflict|target or revision changed|ssh target changed/i.test(rawMessage)) {
    if (lower.includes("relay is disabled")) {
      return "自托管盲中继尚未启用，请先保存并连接中继。";
    }
    if (lower.includes("relay unavailable")) {
      return "自托管盲中继当前未就绪，请等待连接恢复或重新提供凭据后再试。";
    }
    if (lower.includes("relay already connected")) {
      return "该对端节点已通过盲中继连接，无需重复配对。";
    }
    if (lower.includes("relay active")) {
      return action === "ssh_transport"
        ? "当前节点正在通过盲中继连接，请先撤销中继访问后再切换传输模式。"
        : "该对端节点当前已有活跃的盲中继连接，请先撤销中继访问后再试。";
    }
    if (lower.includes("pair blind relay first")) {
      return "请先通过自托管盲中继完成配对，再使用盲中继连接。";
    }
    if (lower.includes("upgrade remote hitchd")) {
      return "远端 hitchd 版本不支持 SSH 隧道，请升级远端 hitchd 或改选 SSH Stdio。";
    }
    if (lower.includes("select ssh_stdio")) {
      return "当前 SSH 配置已变更或不支持隧道模式，请刷新主机列表或改选 SSH Stdio。";
    }
    if (lower.includes("connection cancelled")) {
      return "连接过程已取消，请稍后重试。";
    }
    if (
      lower.includes("revision conflict")
      || lower.includes("target or revision changed")
      || lower.includes("ssh target changed")
    ) {
      return "配置版本冲突，请刷新主机列表后重试。";
    }
    switch (action) {
      case "ssh_transport":
        return "传输模式状态冲突，请刷新主机列表后重试。";
      case "relay_invite":
        return "当前中继状态不允许签发配对邀请，请确认中继已连接后重试。";
      case "relay_pair":
        return "对端连接状态冲突，请刷新主机列表后重试。";
      case "relay_configure":
      case "relay_disable":
        return "中继配置状态发生冲突，请刷新主机列表后重试。";
      case "relay_revoke":
        return "撤销中继访问时状态已变更，请刷新主机列表后重试。";
      default:
        return fallback;
    }
  }

  if (err?.code === 429 && lower.includes("invitation limit")) {
    return "有效配对邀请数量已达上限，请稍后再试或撤销旧访问。";
  }

  return rawMessage || fallback;
}

function formatCountdown(expiresAtMs: number, nowMs: number) {
  const remainingSec = Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000));
  if (remainingSec <= 0) return "已过期，请重新生成";
  const minutes = Math.floor(remainingSec / 60);
  const seconds = remainingSec % 60;
  return `剩余 ${minutes}:${String(seconds).padStart(2, "0")}`;
}

function parseRelayInvitation(raw: string): { ok: true; invitation: RelayInvitation } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "请粘贴对端生成的配对邀请 JSON。" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "邀请格式无效，请输入合法的 JSON 内容。" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "邀请格式无效，必须为 JSON 对象。" };
  }
  const outer = parsed as Record<string, unknown>;
  const candidate = (
    outer.invitation && typeof outer.invitation === "object" && !Array.isArray(outer.invitation)
      ? outer.invitation
      : outer
  ) as Record<string, unknown>;

  const requiredStrings = [
    "role", "origin", "routing_token", "kid", "psk", "node_id", "public_key_hex", "nonce", "signature",
  ] as const;
  const missing: string[] = [];
  if (
    typeof candidate.v !== "number"
    || !Number.isInteger(candidate.v)
    || candidate.v < 0
    || candidate.v > 255
  ) {
    missing.push("v");
  }
  for (const key of requiredStrings) {
    if (typeof candidate[key] !== "string" || !(candidate[key] as string).trim()) missing.push(key);
  }
  if (
    typeof candidate.expires_at_ms !== "number"
    || !Number.isSafeInteger(candidate.expires_at_ms)
    || candidate.expires_at_ms <= 0
  ) {
    missing.push("expires_at_ms");
  }
  if (missing.length > 0) {
    return { ok: false, error: `邀请缺少必填字段或格式错误：${missing.join("、")}` };
  }
  const origin = String(candidate.origin).trim();
  if (!origin.startsWith("wss://") && !origin.startsWith("ws://")) {
    return { ok: false, error: "邀请中的中继地址格式无效，须以 wss:// 或 ws:// 开头。" };
  }
  return {
    ok: true,
    invitation: {
      v: candidate.v as number,
      role: String(candidate.role),
      origin,
      routing_token: String(candidate.routing_token),
      kid: String(candidate.kid),
      psk: String(candidate.psk),
      node_id: String(candidate.node_id),
      public_key_hex: String(candidate.public_key_hex),
      nonce: String(candidate.nonce),
      expires_at_ms: candidate.expires_at_ms as number,
      signature: String(candidate.signature),
    },
  };
}

function BootstrapProgress({ stage, detail }: { stage: SshBootstrapStage; detail?: string }) {
  const step = stages.findIndex(([key]) => key === stage) + 1;
  return <div className="bootstrap" role="status">
    <progress value={step} max={stages.length} aria-label="SSH 自举进度" />
    <p className="tabular">{step} / {stages.length} · {stages[step - 1]![1]} <span className="meta">{detail}</span></p>
  </div>;
}

type Props = {
  hosts: HostsListResult;
  client: HitchRpcClient;
  busy: boolean;
  run: (action: () => Promise<void>) => Promise<boolean>;
  refresh: () => Promise<void>;
  bootstrap: SshBootstrapByTarget;
  connect: (id: string) => void;
  onManage: (id: string) => void;
  onTerminal: (id: string) => void;
  onSetSshTransport?: (params: SshTransportSetParams) => Promise<SshHostTarget | void>;
  onConfigureRelay?: (params: RelayConfigureParams) => Promise<RelayState | void>;
  onInviteRelay?: () => Promise<RelayInviteResult>;
  onPairRelay?: (params: RelayPairParams) => Promise<RemoteDaemonServerEntry | void>;
  onRevokeRelay?: (params: RelayRevokeParams) => Promise<void>;
};

function ManualHost({ onAdd, busy }: {
  onAdd: (target: SshHostTarget) => Promise<void>; busy: boolean;
}) {
  const [error, setError] = useState("");
  return <form className="stack" onSubmit={async event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name)).trim();
    setError("");
    try {
      await onAdd({
        target_id: "", label: field("label"), source: { kind: "manual" }, hostname: field("hostname"),
        port: Number(data.get("port")), username: field("username"), identity_file: field("identity") || null,
        proxy_jump: field("jump") || null, use_multiplexing: data.has("master"), reconnect_on_launch: data.has("reconnect"),
        bound_node_id: null, connection_state: { status: "disconnected" },
      });
    } catch (error) { setError((error as Error).message); }
  }}>
    <fieldset disabled={busy} className="stack">
      <label>别名<Input required name="label" /></label>
      <div className="row">
        <label className="grow">Host<Input required name="hostname" /></label>
        <label className="ssh-port">端口<Input name="port" type="number" required min="1" max="65535" defaultValue="22" /></label>
      </div>
      <label>用户名<Input required name="username" /></label>
      <label>私钥路径<Input name="identity" autoComplete="off" /></label>
      <label>ProxyJump<Input name="jump" placeholder="user@bastion" /></label>
      <label className="row"><Switch name="master" />ControlMaster</label>
      <label className="row"><Switch name="reconnect" />启动时重连</label>
      {error && <p role="alert">{error}</p>}
      <Button type="submit" className="primary">添加主机</Button>
    </fieldset>
  </form>;
}

export function RemoteHosts({
  hosts, client, busy, run, refresh, bootstrap, connect, onManage, onTerminal,
  onSetSshTransport, onConfigureRelay, onInviteRelay, onPairRelay, onRevokeRelay,
}: Props) {
  const [link, setLink] = useState<AccessLinkResult>();
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const [adding, setAdding] = useState(false);

  // Per-target SSH transport switching state (in-memory only).
  const [pendingTransport, setPendingTransport] = useState<Record<string, TransportMode>>({});
  const [transportError, setTransportError] = useState<Record<string, string>>({});

  // Blind relay state (strictly in-memory: never written to localStorage or sessionStorage).
  const [relayOriginInput, setRelayOriginInput] = useState("");
  const [activeRelayOrigin, setActiveRelayOrigin] = useState("");
  const [relayAuthMode, setRelayAuthMode] = useState<RelayAuthMode>("static_key");
  const [relayCredential, setRelayCredential] = useState("");
  const [relayRoutingToken, setRelayRoutingToken] = useState("");
  const [relaySaving, setRelaySaving] = useState(false);
  const [relayConfigError, setRelayConfigError] = useState("");

  const [relayInvite, setRelayInvite] = useState<RelayInviteResult>();
  const [relayInviting, setRelayInviting] = useState(false);
  const [relayInviteCopied, setRelayInviteCopied] = useState(false);
  const [relayInviteError, setRelayInviteError] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const inviteEpochRef = useRef(0);
  const displayedInviteEpochRef = useRef<number | null>(null);

  const [pairInput, setPairInput] = useState("");
  const [relayPairing, setRelayPairing] = useState(false);
  const [relayPairError, setRelayPairError] = useState("");

  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const revokingIdsRef = useRef<Set<string>>(new Set());
  const [revokingIds, setRevokingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [revokeErrorByNode, setRevokeErrorByNode] = useState<Record<string, string>>({});
  const [confirmDisableRelay, setConfirmDisableRelay] = useState(false);
  const [refreshWarning, setRefreshWarning] = useState("");
  const refreshSeqRef = useRef(0);

  // hosts.list omits dismissed config entries. Keep aliases only, never connection details.
  const storageKey = "hitch.dismissed." + hosts.local_node_id;
  const [ignored, setIgnored] = useState<string[]>(() => JSON.parse(sessionStorage.getItem(storageKey) ?? "[]"));
  const [hidden, setHidden] = useState<string[]>(() => JSON.parse(sessionStorage.getItem(storageKey + ".manual") ?? "[]"));

  const relayStatus: RelayStatus = hosts.relay_status ?? "disabled";
  const relayStatusMeta = RELAY_STATUS_META[relayStatus];
  const displayRelayOrigin = relayInvite?.invitation.origin || activeRelayOrigin;
  const serverByNodeId = useMemo(
    () => new Map(hosts.servers.map(server => [server.node_id, server])),
    [hosts.servers],
  );
  const inviteJson = useMemo(
    () => (relayInvite ? JSON.stringify(relayInvite.invitation) : ""),
    [relayInvite],
  );

  useEffect(() => {
    if (!relayInvite) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [relayInvite]);

  useEffect(() => () => {
    inviteEpochRef.current += 1;
    displayedInviteEpochRef.current = null;
  }, []);

  function clearRelaySensitiveInputs() {
    setRelayCredential("");
    setRelayRoutingToken("");
  }

  function clearRelayInvite() {
    inviteEpochRef.current += 1;
    displayedInviteEpochRef.current = null;
    setRelayInvite(undefined);
    setRelayInviting(false);
    setRelayInviteCopied(false);
    setRelayInviteError("");
  }

  function handleRelayOriginChange(nextOrigin: string) {
    setRelayOriginInput(nextOrigin);
    clearRelaySensitiveInputs();
    setRelayConfigError("");
    setConfirmDisableRelay(false);
  }

  function handleRelayAuthModeChange(nextMode: RelayAuthMode) {
    setRelayAuthMode(nextMode);
    clearRelaySensitiveInputs();
    setRelayConfigError("");
    setConfirmDisableRelay(false);
  }

  async function runTrackedRefresh() {
    const seq = ++refreshSeqRef.current;
    try {
      await refresh();
      if (refreshSeqRef.current === seq) setRefreshWarning("");
    } catch (error) {
      if (refreshSeqRef.current !== seq) return;
      throw error;
    }
  }

  async function refreshAfterFallbackWrite(notice = HOSTS_REFRESH_FAILED_NOTICE) {
    const seq = ++refreshSeqRef.current;
    try {
      await refresh();
      if (refreshSeqRef.current === seq) setRefreshWarning("");
    } catch {
      if (refreshSeqRef.current === seq) setRefreshWarning(notice);
    }
  }

  // Manual targets have no SSH config alias, so hiding them is a tab preference.
  function hideManual(ids: string[]) {
    setHidden(ids);
    sessionStorage.setItem(storageKey + ".manual", JSON.stringify(ids));
  }

  function toggleAlias(ssh_alias: string, restore: boolean) {
    void run(async () => {
      if (restore) await client.hostsSshTargetRestore({ ssh_alias });
      else await client.hostsSshTargetDismiss({ ssh_alias });
      const next = restore ? ignored.filter(name => name !== ssh_alias) : [...ignored, ssh_alias];
      setIgnored(next);
      sessionStorage.setItem(storageKey, JSON.stringify(next));
      await runTrackedRefresh();
    });
  }

  async function handleTransportChange(target: SshHostTarget, mode: TransportMode) {
    const id = target.target_id;
    const expected_revision = target.transport_revision ?? 0;
    setPendingTransport(current => ({ ...current, [id]: mode }));
    setTransportError(current => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    try {
      if (onSetSshTransport) {
        await onSetSshTransport({ target_id: id, mode, expected_revision });
      } else {
        try {
          await client.hostsSshTransportSet({ target_id: id, mode, expected_revision });
        } catch (error) {
          await refreshAfterFallbackWrite(HOSTS_REFRESH_STALE_NOTICE);
          throw error;
        }
        await refreshAfterFallbackWrite();
      }
    } catch (error) {
      setTransportError(current => ({
        ...current,
        [id]: formatErrorMessage(error, "切换传输模式失败", "ssh_transport"),
      }));
    } finally {
      setPendingTransport(current => {
        const next = { ...current };
        delete next[id];
        return next;
      });
    }
  }

  async function handleConfigureRelaySubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const origin = relayOriginInput.trim();
    const mode = relayAuthMode;
    const credential = relayCredential.trim();
    const routing_token = mode === "signed_token" ? relayRoutingToken.trim() : "";
    setRelayConfigError("");

    if (!origin || (!origin.startsWith("wss://") && !origin.startsWith("ws://"))) {
      setRelayConfigError("请输入有效的中继地址（须以 wss:// 或 ws:// 开头）。");
      return;
    }
    if (!credential) {
      setRelayConfigError("请输入中继注册密钥或签发令牌。");
      return;
    }
    if (mode === "signed_token" && !routing_token) {
      setRelayConfigError("签发令牌模式需要同时填写对应的路由令牌 (Routing Token)。");
      return;
    }

    const params: RelayConfigureParams = mode === "signed_token"
      ? { enabled: true, origin, credential, routing_token }
      : { enabled: true, origin, credential };

    // Immediately zero sensitive inputs and invalidate stale invitation before awaiting RPC.
    clearRelaySensitiveInputs();
    clearRelayInvite();
    setRelaySaving(true);
    try {
      if (onConfigureRelay) {
        await onConfigureRelay(params);
      } else {
        await client.hostsRelayConfigure(params);
        await refreshAfterFallbackWrite();
      }
      setActiveRelayOrigin(origin);
      setConfirmDisableRelay(false);
    } catch (error) {
      setRelayConfigError(formatErrorMessage(error, "配置自托管盲中继失败", "relay_configure"));
    } finally {
      setRelaySaving(false);
    }
  }

  async function handleDisableRelay() {
    setRelayConfigError("");
    clearRelaySensitiveInputs();
    clearRelayInvite();
    setRelaySaving(true);
    try {
      if (onConfigureRelay) {
        await onConfigureRelay({ enabled: false });
      } else {
        await client.hostsRelayConfigure({ enabled: false });
        await refreshAfterFallbackWrite();
      }
      setActiveRelayOrigin("");
      setConfirmDisableRelay(false);
    } catch (error) {
      setRelayConfigError(formatErrorMessage(error, "停用自托管盲中继失败", "relay_disable"));
    } finally {
      setRelaySaving(false);
    }
  }

  async function handleInviteRelay() {
    clearRelayInvite();
    const epoch = inviteEpochRef.current;
    setRelayInviting(true);
    try {
      const result = onInviteRelay ? await onInviteRelay() : await client.hostsRelayInvite();
      if (inviteEpochRef.current !== epoch) return;
      displayedInviteEpochRef.current = epoch;
      setRelayInvite(result);
      if (result.invitation.origin) setActiveRelayOrigin(result.invitation.origin);
    } catch (error) {
      if (inviteEpochRef.current !== epoch) return;
      setRelayInviteError(formatErrorMessage(error, "签发配对邀请失败", "relay_invite"));
    } finally {
      if (inviteEpochRef.current === epoch) setRelayInviting(false);
    }
  }

  async function handleCopyInvite() {
    const displayedEpoch = displayedInviteEpochRef.current;
    if (!inviteJson || displayedEpoch === null || inviteEpochRef.current !== displayedEpoch) return;
    setRelayInviteError("");
    try {
      await navigator.clipboard.writeText(inviteJson);
      if (inviteEpochRef.current !== displayedEpoch || displayedInviteEpochRef.current !== displayedEpoch) return;
      setRelayInviteCopied(true);
    } catch (error) {
      if (inviteEpochRef.current !== displayedEpoch || displayedInviteEpochRef.current !== displayedEpoch) return;
      setRelayInviteError(formatErrorMessage(error, "复制邀请失败，请手动全选复制。", "relay_copy"));
    }
  }

  async function handlePairRelaySubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRelayPairError("");
    const parsed = parseRelayInvitation(pairInput);
    if (!parsed.ok) {
      setRelayPairError(parsed.error);
      return;
    }
    setRelayPairing(true);
    try {
      if (onPairRelay) {
        await onPairRelay({ invitation: parsed.invitation });
      } else {
        await client.hostsRelayPair({ invitation: parsed.invitation });
        await refreshAfterFallbackWrite();
      }
      setPairInput("");
    } catch (error) {
      setRelayPairError(formatErrorMessage(error, "盲中继配对连接失败", "relay_pair"));
    } finally {
      setRelayPairing(false);
    }
  }

  async function handleRevokePeer(nodeId: string) {
    if (revokingIdsRef.current.has(nodeId)) return;
    revokingIdsRef.current.add(nodeId);
    setRevokingIds(new Set(revokingIdsRef.current));
    setRevokeErrorByNode(current => {
      if (!(nodeId in current)) return current;
      const next = { ...current };
      delete next[nodeId];
      return next;
    });
    try {
      if (onRevokeRelay) {
        await onRevokeRelay({ node_id: nodeId });
      } else {
        await client.hostsRelayRevoke({ node_id: nodeId });
        await refreshAfterFallbackWrite();
      }
      setConfirmRevokeId(current => (current === nodeId ? null : current));
    } catch (error) {
      setRevokeErrorByNode(current => ({
        ...current,
        [nodeId]: formatErrorMessage(error, "撤销中继访问失败", "relay_revoke"),
      }));
    } finally {
      revokingIdsRef.current.delete(nodeId);
      setRevokingIds(new Set(revokingIdsRef.current));
    }
  }

  function actions(id: string, online: boolean) {
    return <div className="row flex-wrap">
      <Button className="subtle-outline" disabled={busy} onClick={() => onManage(id)}><IconSettings size={14} />管理设置</Button>
      <Button className="subtle-outline" disabled={busy || !online} onClick={() => onTerminal(id)}><IconTerminal size={14} />远程终端</Button>
    </div>;
  }

  return <div className="page hosts">
    <header className="wb-header row flex-wrap">
      <div className="row grow">
        <span className="wb-header-icon" aria-hidden="true"><IconServer size={18} /></span>
        <h1>网格主机</h1>
      </div>
      <Button className="subtle-outline" disabled={busy} onClick={() => run(runTrackedRefresh)}><IconRefresh size={14} />刷新主机列表</Button>
    </header>
    {refreshWarning && <p role="alert">{refreshWarning}</p>}
    <h2>常驻节点服务器</h2>
    <Card>
      <div className="row flex-wrap">
        <strong className="grow">{hosts.local_display_name} <Badge>本机</Badge></strong>
        <form className="row flex-wrap" onSubmit={event => {
          event.preventDefault();
          const bind_addr = String(new FormData(event.currentTarget).get("bind")).trim();
          void run(async () => {
            setCopied(false);
            setLink(await client.hostsAdvertiseLinkCreate({ bind_addr }));
          });
        }}>
          <Input aria-label="发布地址" name="bind" placeholder="自动选择地址" />
          <Button type="submit" className="subtle-outline" disabled={busy}><IconLink size={14} />生成配对链接</Button>
        </form>
      </div>
      {link && <>
        <div className="row">
          <Input aria-label="本机配对链接" readOnly value={link.access_link} onFocus={e => e.target.select()} />
          <Button className="subtle-outline" disabled={busy} onClick={() => run(async () => {
            await navigator.clipboard.writeText(link.access_link);
            setCopied(true);
          })}>{copied ? <IconCheck size={14} /> : <IconCopy size={14} />}{copied ? "已复制" : "复制"}</Button>
        </div>
        <p className="meta tabular">{link.payload.endpoint_url} · {new Date(link.payload.expires_at_ms).toLocaleString()} 过期</p>
      </>}
      <form className="pair-form" onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        void run(async () => {
          await client.hostsServerPairAdd({ alias: String(data.get("alias")).trim(), access_link: String(data.get("link")).trim() });
          form.reset();
          await runTrackedRefresh();
        });
      }}>
        <label>服务器别名<Input name="alias" required /></label>
        <label>远端配对链接<Input name="link" required placeholder="hitch://pair?…" autoComplete="off" /></label>
        <Button type="submit" className="primary" disabled={busy}>配对</Button>
      </form>
    </Card>
    {hosts.servers.map(server => {
      const blindPeer = isBlindRelayServer(server);
      const canRevoke = canRevokeRelayServer(server, hosts.ssh_targets);
      const confirmingRevoke = confirmRevokeId === server.node_id;
      const revoking = revokingIds.has(server.node_id);
      const revokeError = revokeErrorByNode[server.node_id];
      return <Card key={server.node_id}>
        <div className="row flex-wrap">
          <div className="grow">
            <div className="row flex-wrap">
              <strong>{server.alias}</strong>
              <span className={server.online ? "connection connected" : "connection"}>{server.online ? "在线" : "离线"}</span>
              {server.active_path && <ActivePathBadge path={server.active_path} />}
            </div>
            <div className="row flex-wrap">
              <code className="meta host-endpoint">{server.endpoint_url}</code>
              {(server.latency_ms != null || server.daemon_version) && (
                <span className="meta tabular">
                  {[
                    server.latency_ms != null ? `${server.latency_ms} ms` : null,
                    server.daemon_version ? `hitchd ${server.daemon_version}` : null,
                  ].filter(Boolean).join(" · ")}
                </span>
              )}
            </div>
            {blindPeer && <p className="relay-e2ee-inline meta">
              <IconLock size={12} />
              <span>端到端 Noise 加密 · 中继服务器不可见明文</span>
            </p>}
          </div>
          <div className="row flex-wrap">
            {actions(server.node_id, server.online)}
            {canRevoke && (confirmingRevoke
              ? <>
                <Button className="danger danger-outline" disabled={busy || revoking} onClick={() => void handleRevokePeer(server.node_id)}>
                  <IconUnlink size={14} />{revoking ? "撤销中…" : "确认撤销"}
                </Button>
                <Button disabled={revoking} onClick={() => setConfirmRevokeId(current => (current === server.node_id ? null : current))}>取消</Button>
              </>
              : <Button className="danger danger-outline" disabled={busy || revoking} onClick={() => setConfirmRevokeId(server.node_id)}>
                <IconUnlink size={14} />{revoking ? "撤销中…" : "撤销中继访问"}
              </Button>)}
          </div>
        </div>
        {revokeError && <p role="alert">{revokeError}</p>}
        {!!server.enabled_agents.length && <div className="row flex-wrap">
          {server.enabled_agents.map(agent => <Badge key={adapterKey(agent)}>{adapterDisplayName(agent)}</Badge>)}
        </div>}
      </Card>;
    })}

    <h2>自托管盲中继</h2>
    <Card>
      <div className="relay-status-bar row flex-wrap">
        <div className="grow stack relay-status-copy">
          <div className="row flex-wrap">
            {relayStatus === "registered"
              ? <IconShieldCheck size={16} className="relay-icon-ok" />
              : relayStatus === "credentials_required" || relayStatus === "rejected"
                ? <IconShieldAlert size={16} className="relay-icon-warn" />
                : <IconLock size={16} />}
            <strong>盲中继状态</strong>
            <span className={relayStatusMeta.tone ? `badge ${relayStatusMeta.tone}` : "badge"}>
              {relayStatusMeta.label}
            </span>
            {displayRelayOrigin && <code className="meta relay-origin-code">{displayRelayOrigin}</code>}
          </div>
          <p className="meta">{relayStatusMeta.summary}</p>
        </div>
        {relayStatus !== "disabled" && <div className="row flex-wrap">
          {confirmDisableRelay
            ? <>
              <Button className="danger danger-outline" disabled={busy || relaySaving} onClick={() => void handleDisableRelay()}>
                确认停用
              </Button>
              <Button disabled={relaySaving} onClick={() => setConfirmDisableRelay(false)}>取消</Button>
            </>
            : <Button className="danger danger-outline" disabled={busy || relaySaving} onClick={() => setConfirmDisableRelay(true)}>
              停用中继
            </Button>}
        </div>}
      </div>

      <div className="relay-security-note row">
        <IconLock size={14} />
        <span className="meta">端到端 Noise 加密保护：中继服务器仅转发密文帧，无法读取明文内容；凭据与一次性邀请仅保留在当前会话内存中，绝不写入浏览器存储。</span>
      </div>

      <form className="relay-section stack" onSubmit={e => void handleConfigureRelaySubmit(e)}>
        <div className="relay-config-grid">
          <label>
            中继地址
            <Input
              name="relay-origin"
              placeholder="wss://relay.example.com"
              value={relayOriginInput}
              onChange={e => handleRelayOriginChange(e.target.value)}
              autoComplete="off"
              disabled={busy || relaySaving}
            />
          </label>
          <label>
            凭据模式
            <select
              name="relay-auth-mode"
              value={relayAuthMode}
              onChange={e => handleRelayAuthModeChange(e.target.value as RelayAuthMode)}
              disabled={busy || relaySaving}
            >
              <option value="static_key">静态注册密钥</option>
              <option value="signed_token">签发令牌 (JWT)</option>
            </select>
          </label>
          <label>
            中继凭据
            <Input
              type="password"
              name="relay-credential"
              placeholder={relayAuthMode === "signed_token" ? "粘贴签名 JWT 令牌" : "输入注册密钥"}
              value={relayCredential}
              onChange={e => setRelayCredential(e.target.value)}
              autoComplete="new-password"
              disabled={busy || relaySaving}
            />
          </label>
          {relayAuthMode === "signed_token" && <label>
            路由令牌 (Routing Token)
            <Input
              type="password"
              name="relay-routing-token"
              placeholder="输入与签发令牌绑定的路由令牌"
              value={relayRoutingToken}
              onChange={e => setRelayRoutingToken(e.target.value)}
              autoComplete="new-password"
              disabled={busy || relaySaving}
            />
          </label>}
        </div>
        {relayConfigError && <p role="alert">{relayConfigError}</p>}
        <div className="row flex-wrap">
          <Button type="submit" className={relayStatus === "registered" ? "subtle-outline" : "primary"} disabled={busy || relaySaving}>
            {relaySaving ? "连接中…" : "保存并连接中继"}
          </Button>
          <span className="meta">提交后自动清空输入框，服务端永不回显密钥。</span>
        </div>
      </form>

      <div className="relay-section stack">
        <div className="row flex-wrap">
          <div className="grow">
            <strong>一次性配对邀请</strong>
            <p className="meta">中继就绪后可签发 5 分钟有效的一次性配对邀请，关闭或刷新页面后自动清空。</p>
          </div>
          <Button
            className="subtle-outline"
            disabled={busy || relayInviting || relayStatus !== "registered"}
            onClick={() => void handleInviteRelay()}
          >
            <IconLink size={14} />{relayInviting ? "生成中…" : "生成配对邀请"}
          </Button>
        </div>
        {relayInviteError && <p role="alert">{relayInviteError}</p>}
        {relayInvite && <div className="relay-invite-box stack">
          <label>
            一次性配对邀请
            <Textarea
              readOnly
              rows={3}
              className="relay-mono-field"
              value={inviteJson}
              onFocus={e => e.target.select()}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <div className="row flex-wrap">
            <span className="meta row tabular grow">
              <IconClock size={13} />
              <span>{formatCountdown(relayInvite.invitation.expires_at_ms, nowMs)} · {new Date(relayInvite.invitation.expires_at_ms).toLocaleTimeString()} 过期</span>
            </span>
            <Button className="subtle-outline" disabled={relayInviting} onClick={() => void handleCopyInvite()}>
              {relayInviteCopied ? <IconCheck size={14} /> : <IconCopy size={14} />}
              {relayInviteCopied ? "已复制" : "复制邀请"}
            </Button>
            <Button onClick={clearRelayInvite}>
              清空显示
            </Button>
          </div>
        </div>}
      </div>

      <form className="relay-section stack" onSubmit={e => void handlePairRelaySubmit(e)}>
        <label>
          粘贴对端配对邀请
          <Textarea
            rows={3}
            className="relay-mono-field"
            placeholder='{"v":1,"role":"mesh","origin":"wss://relay.example.com",...}'
            value={pairInput}
            onChange={e => setPairInput(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            disabled={busy || relayPairing}
          />
        </label>
        {relayPairError && <p role="alert">{relayPairError}</p>}
        <div className="row flex-wrap">
          <Button type="submit" className={relayStatus === "registered" ? "primary" : "subtle-outline"} disabled={busy || relayPairing}>
            {relayPairing ? "配对中…" : "配对连接"}
          </Button>
          <span className="meta">验证签名与有效期后通过端到端 Noise 通道接入对端节点。</span>
        </div>
      </form>
    </Card>

    <div className="row flex-wrap ssh-tools">
      <h2 className="grow">SSH 远程主机</h2>
      <Button className="subtle-outline" disabled={busy} onClick={() => run(async () => {
        await client.hostsSshScanConfig();
        await runTrackedRefresh();
      })}><IconScanSearch size={14} />扫描 ~/.ssh/config</Button>
      <Button className="subtle-outline" disabled={busy} onClick={() => setManual(true)}><IconPlus size={14} />手动添加 SSH 主机</Button>
    </div>
    <Dialog open={manual} title="手动添加 SSH 主机" onOpenChange={setManual}>
      <ManualHost busy={adding} onAdd={async target => {
        setAdding(true);
        try {
          const added = await client.hostsSshTargetUpsert({ target });
          if (hidden.includes(added.target_id)) hideManual(hidden.filter(id => id !== added.target_id));
          setManual(false);
          await run(runTrackedRefresh);
        } finally { setAdding(false); }
      }} />
    </Dialog>
    {hosts.ssh_targets.map(target => {
      const { source, connection_state: state, target_id: id } = target;
      if (hidden.includes(id)) return null;
      const attempt = bootstrap[id];
      const connecting = attempt?.inFlight ?? state.status === "bootstrapping";
      const connected = state.status === "connected" && !connecting;
      const nodeId = connected && target.bound_node_id;
      const boundServer = target.bound_node_id ? serverByNodeId.get(target.bound_node_id) : undefined;
      const current = attempt ?? (state.status === "bootstrapping" ? state : undefined);
      const error = attempt ? attempt.error : state.status === "error" && state.message;
      const transportUpdating = id in pendingTransport;
      const effectiveMode: TransportMode = pendingTransport[id] ?? target.transport_mode ?? "auto";
      const modeError = transportError[id];
      return <Card key={id}>
        <div className="row flex-wrap">
          <div className="grow">
            <div className="row flex-wrap">
              <strong>{target.label}</strong>
              <span className={connected ? "connection connected" : "connection"}>
                {connected ? "已连接 · hitchd " + state.daemon_version : connecting ? "连接中" : "未连接"}
              </span>
              {boundServer?.active_path && <ActivePathBadge path={boundServer.active_path} />}
              <span className="meta tabular">{source.kind === "manual" ? "手动" : ".ssh/config"}</span>
            </div>
            <code className="meta host-endpoint">{target.username}@{target.hostname}:{target.port}
              {target.proxy_jump && " · 经 " + target.proxy_jump}</code>
          </div>
          <div className="row flex-wrap">
            {nodeId && actions(nodeId, true)}
            {(!nodeId || error) && <Button className="primary" disabled={busy || connecting}
              onClick={() => connect(id)}>{error ? "重试" : "Connect"}</Button>}
            {source.kind === "ssh_config"
              ? <Button disabled={busy || connecting} onClick={() => toggleAlias(source.alias, false)}>忽略</Button>
              : <Button disabled={busy || connecting} onClick={() => hideManual([...hidden, id])}>隐藏</Button>}
          </div>
        </div>
        <div className="ssh-transport-row row flex-wrap">
          <label className="ssh-transport-control">
            <span>传输模式</span>
            <select
              value={effectiveMode}
              disabled={busy || connecting || transportUpdating}
              onChange={event => void handleTransportChange(target, event.target.value as TransportMode)}
            >
              {TRANSPORT_MODE_OPTIONS.map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </label>
          {transportUpdating && <span className="meta">正在更新传输模式…</span>}
        </div>
        {modeError && <p role="alert">{modeError}</p>}
        {current?.stage ? <BootstrapProgress stage={current.stage} detail={current.detail} />
          : error && <p role="alert">{error}</p>}
      </Card>;
    })}
    <details className="hosts-dismissed">
      <summary>已忽略别名（可恢复）</summary>
      {hosts.ssh_targets.filter(t => hidden.includes(t.target_id)).map(t => <div className="row" key={t.target_id}>
        <span className="grow">{t.label} <Badge>本标签页隐藏</Badge></span>
        <Button onClick={() => hideManual(hidden.filter(id => id !== t.target_id))}>恢复</Button>
      </div>)}
      {ignored.map(alias => <div className="row" key={alias}>
        <span className="grow">{alias}</span>
        <Button disabled={busy} onClick={() => toggleAlias(alias, true)}>恢复</Button>
      </div>)}
      <form className="row" onSubmit={event => {
        event.preventDefault();
        toggleAlias(String(new FormData(event.currentTarget).get("alias")).trim(), true);
      }}>
        <Input required aria-label="已忽略的 SSH 别名" name="alias" placeholder="输入之前忽略的别名" />
        <Button className="subtle-outline" disabled={busy} type="submit">按别名恢复</Button>
      </form>
    </details>
  </div>;
}
