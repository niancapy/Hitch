import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import type { BotDetails, BotRoutineActionParams, BotWorkerRunItem } from "@hitch/protocol";
import {
  adapterDisplayName, adapterKey, Button, type ContextMenuEntry, Dialog, IconMoreHorizontal, IconPlus,
  ContextInspector, Input, ModelEffortFields, Textarea, IconRefresh, Switch, ProposalCard, ThreadApprovalBar, type ThreadApprovalBarProps,
} from "@hitch/ui-core";
import type { useGateway } from "./useGateway";
import { BotChat, type BotConversation } from "./BotChat";
import { BotMind, type MindDraft } from "./BotMind";
import { Files, House, MessagesSquare, Settings, Trash2 } from "lucide-react";
import { useChatInspector, useEditorMounted } from "./useChatInspector";
import { BotRoutines } from "./BotRoutines";
import { BotBindings } from "./BotBindings";
import { BotWorkers } from "./BotWorkers";

export type Gateway = ReturnType<typeof useGateway>;
type MenuEvent = MouseEvent | KeyboardEvent;
type BotDialog = { kind: "create" } | { kind: "delete"; id: string };

export function hostIdentity(gateway: Gateway, hostId: string) {
  const host = gateway.nodes.find(node => node.id === hostId);
  const local = hostId === gateway.local?.node_id;
  const reachable = gateway.botsReady && !!host?.online;
  const online = reachable && !gateway.unconfirmed.has(hostId);
  const label = local ? "本机" : "远端 " + (host?.name || hostId);
  return { online, hostLabel: label + (online ? " · 在线" : reachable ? " · 未确认" : " · 离线") };
}

export function useBotViews(gateway: Gateway,
  approvals: Pick<ThreadApprovalBarProps, "drafts" | "onDraft" | "onResolve" | "pendingRequestIds">, active: boolean, navigate: (open: boolean) => void,
  openMenu: (e: MenuEvent, items: ContextMenuEntry[], label: string, target: { botId: string }) => void) {
  const [conversations, setConversations] = useState(new Map<string, BotConversation>());
  const [selected, setSelected] = useState("");
  const panel = useChatInspector(active, "home");
  const [worker, setWorker] = useState<BotWorkerRunItem>();
  const [file, setFile] = useState("soul_md");
  const mindDrafts = useRef(new Map<string, MindDraft>());
  const [dialog, setDialog] = useState<BotDialog>();
  const { bots, botsEnabled, botsReady, client, busy, applyBot, requireHost } = gateway;
  const current = bots.find(bot => bot.bot_id === selected);
  const target = dialog && "id" in dialog ? bots.find(bot => bot.bot_id === dialog.id) : undefined;
  const close = () => setDialog(undefined);
  const open = (id: string) => {
    if (id !== selected) {
      panel.setTab("home");
      setFile("soul_md");
    }
    setWorker(undefined);
    setSelected(id);
    navigate(true);
  };
  useEffect(() => {
    if (active && botsEnabled && !current) gateway.setError("Bot 已删除或不可用，无法继续操作。");
    if (active && (!botsEnabled || !current)) navigate(false);
    if (!botsEnabled || (dialog && "id" in dialog && !target)) close();
  }, [active, botsEnabled, current, target, dialog]);

  const liveBotIds = useRef(new Set<string>());
  const routineRuns = useRef(new Map<string, BotRoutineActionParams>());
  useLayoutEffect(() => {
    const live = new Set(botsEnabled ? bots.map(row => row.bot_id) : []);
    liveBotIds.current = live;
    for (const id of mindDrafts.current.keys()) if (!live.has(id)) mindDrafts.current.delete(id);
    for (const [id, run] of routineRuns.current) if (!live.has(run.bot)) routineRuns.current.delete(id);
    setConversations(previous => {
      if (Array.from(previous.keys()).every(id => live.has(id))) return previous;
      return new Map(Array.from(previous).filter(([id]) => live.has(id)));
    });
  }, [bots, botsEnabled]);

  function toggle(bot: BotDetails) {
    void gateway.run(async () => {
      await requireHost(bot.host_node_id);
      const params = { bot_id: bot.bot_id };
      applyBot(await (bot.sleep_status === "awake" ? client.botSleep(params) : client.botWake(params)));
    });
  }

  function inspect(id: string, tab: string) {
    if (!active || id !== selected) open(id);
    panel.show(tab);
  }

  function menu(event: MenuEvent, bot: BotDetails) {
    openMenu(event, [], "Bot · " + bot.name + " 菜单", { botId: bot.bot_id });
  }

  function menuItems(id: string, onAction: () => void): ContextMenuEntry[] {
    const bot = bots.find(row => row.bot_id === id);
    if (!bot) return [];
    const disabled = busy || !hostIdentity(gateway, bot.host_node_id).online;
    const select = (action: () => void) => () => { onAction(); action(); };
    return [
      { type: "item", id: "dm", label: "打开对话", onSelect: select(() => open(id)) },
      { type: "item", id: "wake", label: bot.sleep_status === "awake" ? "休眠" : "唤醒", disabled, onSelect: select(() => toggle(bot)) },
      { type: "item", id: "edit", label: "编辑设置", onSelect: select(() => inspect(id, "settings")) },
      { type: "item", id: "mind", label: "SOUL 与记忆", onSelect: select(() => inspect(id, "files")) },
      { type: "separator" },
      { type: "item", id: "delete", label: "删除 Bot", disabled, danger: true, onSelect: select(() => setDialog({ kind: "delete", id })) },
    ];
  }

  if (!botsEnabled) return null;
  const actions = <>
    <button type="button" aria-label="刷新 Bots" title="刷新 Bots"
      disabled={!botsReady} onClick={() => gateway.refreshBots(true)}><IconRefresh size={13} /></button>
    <button type="button" data-close-sidebar disabled={!botsReady} aria-label="新建 Bot" title="新建 Bot"
      onClick={() => setDialog({ kind: "create" })}><IconPlus size={15} /></button>
  </>;
  const preview = bots.map(bot => <button type="button" key={bot.bot_id} title={bot.name} data-close-sidebar
    aria-label={"打开对话 " + bot.name} aria-current={active && selected === bot.bot_id}
    onClick={() => open(bot.bot_id)}>{Array.from(bot.name)[0]}</button>);
  const sidebar = <section className="bot-list" aria-label="Bots 列表">
    {gateway.botsError && <p role="alert">{gateway.botsError}</p>}
    {bots.map(bot => {
      const { hostLabel, online } = hostIdentity(gateway, bot.host_node_id);
      return <div key={bot.bot_id} className="bot-row" data-active={active && selected === bot.bot_id}
        onContextMenu={event => menu(event, bot)}
        onKeyDown={event => {
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) menu(event, bot);
        }}>
        <button type="button" className="bot-link" data-close-sidebar aria-label={"打开对话 " + bot.name}
          aria-current={active && selected === bot.bot_id} onClick={() => open(bot.bot_id)}>
          <span><strong>{bot.name}</strong> <small>@{bot.slug || bot.bot_id}</small></span>
          <small><span className="bot-host" data-online={online}>{hostLabel}</span> · {bot.sleep_status === "awake" ? "活跃" : "休眠"}</small>
        </button>
        <Button aria-label={bot.name + " 菜单"} aria-haspopup="menu" onClick={event => menu(event, bot)}>
          <IconMoreHorizontal size={15} />
        </Button>
      </div>;
    })}
  </section>;

  const modal = dialog?.kind === "delete" && target
    ? <DeleteBot bot={target} gateway={gateway} online={hostIdentity(gateway, target.host_node_id).online} close={close} />
    : dialog?.kind === "create" && <BotForm gateway={gateway} close={close} open={open} />;
  const chat = active && current && <BotChat key={"chat/" + current.bot_id} bot={current} gateway={gateway}
    worker={worker} back={() => setWorker(undefined)} show={panel.show}
    conversation={conversations.get(selected)} update={(patch, settledId) => {
      if (!liveBotIds.current.has(selected)) return;
      setConversations(previous => {
        const chat = previous.get(selected);
        if (settledId && chat?.pendingId !== settledId) return previous;
        return new Map(previous).set(selected, { ...chat, ...patch });
      });
    }}
    {...hostIdentity(gateway, current.host_node_id)} onToggle={() => toggle(current)}
    />;
  if (!current || !active) return { sidebar, actions, preview, modal, chat, menuItems, ...panel, inspector: null };
  const { online, hostLabel } = hostIdentity(gateway, current.host_node_id);
  const settings = panel.tab === "settings";
  const proposals = gateway.inboxAlerts.filter(item =>
    (item.kind === "bot_draft_confirm" ? item.proposer_bot_id : item.bot_id) === selected);
  const requests = gateway.requests.filter(row => row.thread_id === current.home_thread_id && row.node_id === current.host_node_id);
  const pending = requests.length + proposals.length;
  const content = <ContextInspector key={selected} tabs={[
    { id: "home", label: "主页", icon: <House size={15} />, badge: pending || undefined },
    { id: "chat", label: "聊天", icon: <MessagesSquare size={15} /> },
    { id: "files", label: "文件", icon: <Files size={15} /> },
  ]} activeTab={settings ? "home" : panel.tab} onSelectTab={panel.setTab} onClose={panel.close}
    subHeader={settings ? { parentLabel: current.name, title: "设置", onBack: () => panel.setTab("home") } : undefined}>
    <div className="bot-inspector">
      {(settings || panel.tab === "home") && <>
        <div className="inspector-group"><div className="inspector-card">
          <div className="inspector-row">
            <span className="bot-avatar">{Array.from(current.name)[0]}</span>
            <div className="grow"><strong>{current.name}</strong><small>@{current.slug || current.bot_id}</small>
              <p>{settings ? current.description : hostLabel}</p></div>
          </div>
        </div></div>
        {settings ? <>
          <section className="inspector-group"><h2>智能体</h2>
            <BotForm bot={current} gateway={gateway} close={() => panel.setTab("home")} open={open} />
            <div className="inspector-card"><label className="inspector-row">运行状态
              <Switch aria-label="运行状态" disabled={busy || !online} checked={current.sleep_status === "awake"} onCheckedChange={() => toggle(current)} />
            </label></div>
          </section>
          <BotBindings gateway={gateway} bot={current} online={online} />
        </> : <section className="inspector-group"><h2>待处理 · {pending}</h2>
          {!pending && <p>暂无事项需要你</p>}
          {!!requests.length && <ThreadApprovalBar requests={requests} adapter={current.default_adapter ?? undefined}
            busy={!online || busy} {...approvals} />}
          {proposals.map(item => <ProposalCard key={item.proposal_id} item={item} onResolve={gateway.resolveProposal} busy={busy} />)}
        </section>}
        <section className="inspector-group"><h2>计划</h2>
          <div className="room-drawer planning"><BotRoutines bot={current} gateway={gateway} online={online}
            runs={routineRuns.current} onManage={settings ? () => panel.setTab("home") : undefined} /></div>
        </section>
        {settings && <>
          <section className="inspector-group"><h2>灵魂与记忆</h2>
            <div className="inspector-card">
              {Object.entries({ soul_md: "SOUL.md", memory_md: "MEMORY.md", search: "检索与遗忘", history: "修订历史" })
                .map(([key, name]) => <button key={key} type="button" className="inspector-row"
                  onClick={() => { setFile(key); panel.setTab("files"); }}>{name}<span>›</span></button>)}
            </div>
          </section>
          <button type="button" className="inspector-danger-btn" disabled={!online || busy}
            onClick={() => setDialog({ kind: "delete", id: selected })}><Trash2 size={15} />删除 Bot…</button>
        </>}
      </>}
      {panel.tab === "chat" && <BotWorkers bot={current} gateway={gateway} online={online} setWorker={setWorker} onSelect={() => {
        if (window.matchMedia("(max-width: 1000px)").matches) panel.close();
      }} />}
      {panel.tab === "files" && <BotMind bot={current} gateway={gateway} online={online} file={file}
        drafts={mindDrafts.current} close={panel.close} />}
    </div>
  </ContextInspector>;
  const inspector = <div className="bot-context" onKeyDown={panel.onKeyDown}>
    {content}
    {!settings && <button type="button" className="bot-settings-button" aria-label="Bot 设置" title="Bot 设置"
      onClick={() => panel.setTab("settings")}><Settings size={15} /></button>}
  </div>;
  return { sidebar, actions, preview, modal, chat, menuItems, ...panel, inspector };
}

function DeleteBot({ bot, gateway, online, close }: {
  bot: BotDetails; gateway: Gateway; online: boolean; close: () => void;
}) {
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  async function remove() {
    setSaving(true);
    try {
      await gateway.requireHost(bot.host_node_id);
      const result = await gateway.client.botDelete({ bot_id: bot.bot_id });
      if (!result.deleted) throw new Error("删除未生效，请刷新后重试。");
      gateway.applyBot({ ...bot, deleted: true });
      close();
    } catch (cause) {
      setError(String(cause));
      setSaving(false);
    }
  }
  return <Dialog title={"删除 " + bot.name + "？"} open onOpenChange={() => { if (!saving) close(); }}>
    <p className="bot-notice">将停止运行并软删除此 Bot。历史对话和知识会保留，不影响工作区文件和 Git 记录。</p>
    {error && <p role="alert">{error}</p>}
    <div className="row justify-end">
      <Button disabled={saving} onClick={close}>取消</Button>
      <Button className="danger" disabled={!online || saving} onClick={remove}>确认删除</Button>
    </div>
  </Dialog>;
}

function BotForm({ bot: initial, gateway, close, open }: {
  bot?: BotDetails; gateway: Gateway; close: () => void; open: (id: string) => void;
}) {
  const [bot] = useState(initial);
  const [host, setHost] = useState(bot?.host_node_id ?? gateway.local!.node_id);
  const [name, setName] = useState(bot?.name ?? "");
  const [slug, setSlug] = useState(bot ? bot.slug ?? bot.bot_id : undefined);
  const [fallback] = useState(() => "bot-" + crypto.getRandomValues(new Uint32Array(1))[0]!.toString(36));
  const handle = slug ?? (name.toLowerCase().match(/[a-z0-9]+/g)?.join("-").slice(0, 64) || (name.trim() ? fallback : ""));
  const originalSlot = bot?.default_adapter ? adapterKey(bot.default_adapter) : "";
  const [slot, setSlot] = useState(originalSlot);
  const mounted = useEditorMounted();
  const [initialVisible] = useState(() => bot ? Array.from(new Set([host, ...bot.visible_nodes])) : []);
  const [visible, setVisible] = useState(initialVisible);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const online = gateway.botsReady && !gateway.unconfirmed.has(host) && gateway.nodes.some(n => n.id === host && n.online);
  const snapshot = Object.hasOwn(gateway.snapshotsByNode, host) ? gateway.snapshotsByNode[host] : undefined;
  useEffect(() => { if (online) void gateway.loadProfileNode(host); }, [host, online]);
  const engines = snapshot?.agent_configs.filter(row => row.enabled) ?? [];
  const engine = bot || slot ? engines.find(row => adapterKey(row.adapter) === slot) : engines[0];
  const key = engine ? adapterKey(engine.adapter) : "";
  const validSlug = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(handle);
  const disabled = saving || !online || !name.trim() || (!bot && (!engine || !validSlug));

  async function save(form: HTMLFormElement) {
    if (disabled) return;
    const data = new FormData(form);
    const description = String(data.get("description") ?? "").trim();
    const model = String(data.get("model") ?? "").trim();
    const effort = String(data.get("effort") ?? "").trim();
    const soul = String(data.get("soul") ?? "");
    const adapter = engine?.adapter;
    setError("");
    setSaving(true);
    try {
      await gateway.requireHost(host);
      const result = bot
        ? await gateway.client.botUpdate({
          bot: bot.bot_id,
          visible_nodes: visible.length === initialVisible.length && visible.every(id => initialVisible.includes(id)) ? undefined : visible,
          name: name.trim() === bot.name ? undefined : name.trim(),
          description: description === bot.description ? undefined : description,
          adapter: key === originalSlot ? undefined : adapter,
          model: engine && model !== (bot.default_model ?? "") ? model : undefined,
          effort: engine && effort !== (bot.default_effort ?? "") ? effort : undefined,
        })
        : await gateway.client.botCreate({ name: name.trim(), description, adapter, target_node_id: host, slug: handle,
          model: model || undefined, effort: effort || undefined, soul: soul.trim() ? soul : undefined });
      if ("proposal_id" in result) throw new Error("创建已转为提案，请在审批中处理。");
      gateway.applyBot(result);
      if (!mounted.current) return;
      close();
      if (!bot) open(result.bot_id);
    } catch (cause) {
      const message = /secret/i.test(String(cause)) ? "检测到敏感信息，请移除密钥再提交。" : String(cause);
      if (!mounted.current) return gateway.setError(message);
      setError(message);
      setSaving(false);
    }
  }

  const form = (
    <form className="bot-form" onSubmit={e => { e.preventDefault(); void save(e.currentTarget); }}>
      <fieldset className={bot ? "inspector-card" : undefined} disabled={saving}>
        <label>名称<Input required value={name} onChange={e => setName(e.target.value)} /></label>
        <label>@slug<Input disabled={!!bot} maxLength={64} value={handle}
          onChange={e => setSlug(e.target.value.toLowerCase().replace(/^@/, ""))} /></label>
        {!bot && slug === "" && <p role="alert">请输入 @slug。</p>}
        {!bot && handle && !validSlug && <p role="alert">请以小写字母或数字开头，仅可再使用短横线和下划线。</p>}
        <label className="col-span-full">专长简介<Input name="description" defaultValue={bot?.description} /></label>
        <label>宿主设备<select value={host} disabled={!!bot} onChange={e => { setHost(e.target.value); setSlot(""); }}>
          {gateway.nodes.map(n => <option key={n.id} value={n.id} disabled={!n.online || gateway.unconfirmed.has(n.id)}>
            {n.id === gateway.local?.node_id ? "本机" : "远端"} · {n.name}{(!n.online || gateway.unconfirmed.has(n.id)) && "（离线）"}
          </option>)}
          {!gateway.nodes.some(n => n.id === host) && <option disabled value={host}>{host}（离线）</option>}
        </select></label>
        <label>引擎<select value={key} disabled={!online || !engines.length} onChange={e => setSlot(e.target.value)}>
          {bot && !originalSlot ? <option value="">沿用现有引擎</option> :
            !engine && <option value="">{snapshot ? "请选择已启用引擎" : "等待设备配置"}</option>}
          {engines.map(row => <option key={adapterKey(row.adapter)} value={adapterKey(row.adapter)}>
            {row.label || adapterDisplayName(row.adapter)}
          </option>)}
        </select></label>
        {engine && <ModelEffortFields key={host + "/" + key} nodeId={host} slotKey={key} snapshot={snapshot}
          initial={bot && originalSlot === key
            ? { model: bot.default_model, effort: bot.default_effort } : undefined}
          online={online} capabilitiesByNode={gateway.capabilitiesByNode}
          degradedCapabilitiesByNode={gateway.degradedCapabilitiesByNode} loadingCapabilities={gateway.loadingCapabilities}
          onLoadCapabilities={gateway.loadNodeCapabilities} onRefreshCapabilities={id => gateway.loadNodeCapabilities(id, true)} />}
        {bot && <div>可见设备范围
          {Array.from(new Set([...gateway.nodes.map(node => node.id), ...initialVisible])).map(id => <label className="row" key={id}>
            <input type="checkbox" disabled={id === host} checked={visible.includes(id)} onChange={e =>
              setVisible(e.target.checked ? [...visible, id] : visible.filter(value => value !== id))} />
            {gateway.nodes.find(node => node.id === id)?.name ?? id}
          </label>)}
        </div>}
        {!bot && <label className="col-span-full">初始 SOUL.md<Textarea name="soul" rows={4} placeholder="可选，描述角色和工作习惯" /></label>}
      </fieldset>
      {!online ? <p role="alert">宿主设备离线或状态未确认，暂时无法提交。<Button onClick={() => gateway.refreshBots(true)}>刷新设备</Button></p> : !snapshot
        ? <Button onClick={() => gateway.loadProfileNode(host)}>重新加载引擎</Button>
        : !engines.length && <p role="alert">请先在宿主设备启用引擎。</p>}
      {error && <p role="alert">{error}</p>}
      <div className="row justify-end">
        <Button disabled={saving} onClick={close}>取消</Button>
        <Button type="submit" className="primary" disabled={disabled}>{bot ? "保存设置" : "创建 Bot"}</Button>
      </div>
    </form>
  );
  return bot ? form : <Dialog title="新建 Bot" open onOpenChange={() => { if (!saving) close(); }}>{form}</Dialog>;
}
