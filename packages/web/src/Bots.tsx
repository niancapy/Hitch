import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import type { BotDetails, BotRoutineActionParams } from "@hitch/protocol";
import {
  adapterDisplayName, adapterKey, Button, type ContextMenuEntry, Dialog, IconMoreHorizontal, IconPlus,
  IconRefresh, Input, ModelEffortFields, Textarea,
} from "@hitch/ui-core";
import type { useGateway } from "./useGateway";
import { BotChat, type BotConversation } from "./BotChat";
import { BotMind } from "./BotMind";

export type Gateway = ReturnType<typeof useGateway>;
type MenuEvent = MouseEvent | KeyboardEvent;
type BotDialog = { kind: "create" } | { kind: "edit" | "delete" | "mind"; id: string };

export function hostIdentity(gateway: Gateway, hostId: string) {
  const host = gateway.nodes.find(node => node.id === hostId);
  const local = hostId === gateway.local?.node_id;
  const reachable = gateway.botsReady && !!host?.online;
  const online = reachable && !gateway.unconfirmed.has(hostId);
  const label = local ? "本机" : "远端 " + (host?.name || hostId);
  return { online, hostLabel: label + (online ? " · 在线" : reachable ? " · 未确认" : " · 离线") };
}

export function useBotViews(gateway: Gateway, active: boolean, navigate: (open: boolean) => void,
  openMenu: (e: MenuEvent, items: ContextMenuEntry[], label: string, target: { botId: string }) => void) {
  const [conversations, setConversations] = useState(new Map<string, BotConversation>());
  const [selected, setSelected] = useState("");
  const [dialog, setDialog] = useState<BotDialog>();
  const { bots, botsEnabled, botsReady, client, busy, applyBot, requireHost } = gateway;
  const current = bots.find(bot => bot.bot_id === selected);
  const target = dialog && "id" in dialog ? bots.find(bot => bot.bot_id === dialog.id) : undefined;
  const close = () => setDialog(undefined);
  const open = (id: string) => {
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
      { type: "item", id: "edit", label: "编辑设置", onSelect: select(() => setDialog({ kind: "edit", id })) },
      { type: "item", id: "mind", label: "SOUL 与记忆", onSelect: select(() => setDialog({ kind: "mind", id })) },
      { type: "separator" },
      { type: "item", id: "delete", label: "删除 Bot", disabled, danger: true, onSelect: select(() => setDialog({ kind: "delete", id })) },
    ];
  }

  if (!botsEnabled) return {};
  const sidebar = <section className="bot-list" aria-label="Bots 列表">
    <div className="orca-section-bar">
      <strong>Bots</strong>
      <button type="button" className="ml-auto" aria-label="刷新 Bots" title="刷新 Bots"
        disabled={!botsReady} onClick={() => gateway.refreshBots(true)}><IconRefresh size={13} /></button>
      <button type="button" data-close-sidebar disabled={!botsReady} onClick={() => setDialog({ kind: "create" })}>
        <IconPlus size={13} />新建 Bot
      </button>
    </div>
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

  const online = target && hostIdentity(gateway, target.host_node_id).online;
  const modal = dialog?.kind === "mind" && target
    ? <BotMind key={target.bot_id} bot={target} gateway={gateway} online={!!online} close={close} />
    : dialog?.kind === "delete" && target
      ? <DeleteBot bot={target} gateway={gateway} online={!!online} close={close} />
      : (dialog?.kind === "create" || (dialog?.kind === "edit" && target)) &&
        <BotForm key={target?.bot_id} bot={target} gateway={gateway} close={close} open={open} />;
  const chat = active && current && <BotChat key={"chat/" + current.bot_id} bot={current} gateway={gateway}
    routineRuns={routineRuns.current}
    conversation={conversations.get(selected)} update={(patch, settledId) => {
      if (!liveBotIds.current.has(selected)) return;
      setConversations(previous => {
        const chat = previous.get(selected);
        if (settledId && chat?.pendingId !== settledId) return previous;
        return new Map(previous).set(selected, { ...chat, ...patch });
      });
    }}
    {...hostIdentity(gateway, current.host_node_id)} onToggle={() => toggle(current)}
    onMind={() => setDialog({ kind: "mind", id: current.bot_id })} />;
  return { sidebar, modal, chat, menuItems };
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
      close();
      if (!bot) open(result.bot_id);
    } catch (cause) {
      setError(/secret/i.test(String(cause)) ? "检测到敏感信息，请移除密钥再提交。" : String(cause));
      setSaving(false);
    }
  }

  return <Dialog title={bot ? "编辑 Bot" : "新建 Bot"} open onOpenChange={() => { if (!saving) close(); }}>
    <form className="bot-form" onSubmit={e => { e.preventDefault(); void save(e.currentTarget); }}>
      <fieldset disabled={saving}>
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
  </Dialog>;
}
