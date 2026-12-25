import { useState } from "react";
import type {
  AccessLinkResult, HitchRpcClient, HostsListResult, SshBootstrapStage, SshHostTarget,
} from "@hitch/protocol";
import { adapterKey } from "./Composer";
import {
  IconCheck, IconCopy, IconLink, IconPlus, IconRefresh, IconScanSearch, IconServer, IconSettings,
  IconTerminal,
} from "./icons";
import { Badge, Button, Card, Dialog, Input, Switch } from "./primitives";

const stages = [
  ["verifying_ssh_and_host_key", "核验 SSH"],
  ["probing_remote_platform", "探测平台"],
  ["deploying_hitchd_binary", "部署二进制"],
  ["promoting_with_self_test", "自检切换"],
  ["exchanging_mesh_trust_keys", "公钥互信"],
  ["starting_service_and_probing_agents", "启动服务与探针"],
] as const satisfies readonly [SshBootstrapStage, string][];

export type SshBootstrapByTarget = Record<string, {
  inFlight: boolean;
  stage?: SshBootstrapStage;
  detail?: string;
  error?: string;
}>;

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

export function RemoteHosts({ hosts, client, busy, run, refresh, bootstrap, connect, onManage, onTerminal }: Props) {
  const [link, setLink] = useState<AccessLinkResult>();
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const [adding, setAdding] = useState(false);
  // hosts.list omits dismissed config entries. Keep aliases only, never connection details.
  const storageKey = "hitch.dismissed." + hosts.local_node_id;
  const [ignored, setIgnored] = useState<string[]>(() => JSON.parse(sessionStorage.getItem(storageKey) ?? "[]"));
  const [hidden, setHidden] = useState<string[]>(() => JSON.parse(sessionStorage.getItem(storageKey + ".manual") ?? "[]"));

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
      await refresh();
    });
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
        <h1>Remote Hosts</h1>
      </div>
      <Button className="subtle-outline" disabled={busy} onClick={() => run(refresh)}><IconRefresh size={14} />刷新主机列表</Button>
    </header>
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
          await refresh();
        });
      }}>
        <label>服务器别名<Input name="alias" required /></label>
        <label>远端配对链接<Input name="link" required placeholder="hitch://pair?…" autoComplete="off" /></label>
        <Button type="submit" className="primary" disabled={busy}>配对</Button>
      </form>
    </Card>
    {hosts.servers.map(server => <Card key={server.node_id}>
      <div className="row flex-wrap">
        <div className="grow">
          <div className="row flex-wrap">
            <strong>{server.alias}</strong>
            <span className={server.online ? "connection connected" : "connection"}>{server.online ? "在线" : "离线"}</span>
            {server.latency_ms != null && <span className="meta tabular">{server.latency_ms} ms</span>}
            {server.daemon_version && <span className="meta tabular">hitchd {server.daemon_version}</span>}
          </div>
          <code className="meta">{server.endpoint_url}</code>
        </div>
        {actions(server.node_id, server.online)}
      </div>
      {!!server.enabled_agents.length && <div className="row flex-wrap">
        {server.enabled_agents.map(agent => <Badge key={adapterKey(agent)}>{adapterKey(agent)}</Badge>)}
      </div>}
    </Card>)}
    <div className="row flex-wrap ssh-tools">
      <h2 className="grow">SSH 远程主机</h2>
      <Button className="subtle-outline" disabled={busy} onClick={() => run(async () => {
        await client.hostsSshScanConfig();
        await refresh();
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
          await run(refresh);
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
      const current = attempt ?? (state.status === "bootstrapping" ? state : undefined);
      const error = attempt ? attempt.error : state.status === "error" && state.message;
      return <Card key={id}>
        <div className="row flex-wrap">
          <div className="grow">
            <div className="row flex-wrap">
              <strong>{target.label}</strong>
              <Badge>{source.kind === "manual" ? "手动" : ".ssh/config"}</Badge>
              <span className={connected ? "connection connected" : "connection"}>
                {connected ? "已连接 · hitchd " + state.daemon_version : connecting ? "连接中" : "未连接"}
              </span>
            </div>
            <code className="meta">{target.username}@{target.hostname}:{target.port}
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
