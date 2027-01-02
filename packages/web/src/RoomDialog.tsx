import { useState } from "react";
import type { GroupReplyMode, RoomRecord } from "@hitch/protocol";
import { Button, Dialog, Input, Textarea } from "@hitch/ui-core";
import { useEditorMounted } from "./useChatInspector";
import { hostIdentity, type Gateway } from "./Bots";

export type RoomAction = "create" | "edit" | "delete" | "members";

export function roomMembers(gateway: Gateway, room?: RoomRecord) {
  const candidates = new Map(gateway.bots.map(bot => [bot.bot_id, bot]));
  const members = (room?.members ?? []).filter(m => !m.deleted).map(m => {
    const human = m.member_kind === "human";
    const id = m.member_id;
    const host = m.bot_host_node_id ?? "";
    const bot = candidates.get(id);
    const match = bot?.host_node_id === host ? bot : undefined;
    if (!human) candidates.delete(id);
    return { id, host, human, name: human ? "主人" : match?.name || m.slug || id, slug: m.slug || match?.slug || null,
      muted: m.muted, ...hostIdentity(gateway, host) };
  });
  const available = Array.from(candidates.values(), bot => ({
    id: bot.bot_id, host: bot.host_node_id, name: bot.name, slug: bot.slug, ...hostIdentity(gateway, bot.host_node_id),
  }));
  return { members, available };
}

type Choice = ReturnType<typeof roomMembers>["available"][number];

function identity(bot: Choice) {
  return <span className="room-identity">{bot.name} {bot.slug && "@" + bot.slug}
    <small className="bot-host" data-online={bot.online}>{bot.hostLabel}</small>
  </span>;
}

export function RoomDialog({ kind, room, gateway, write, close, open }: {
  kind: RoomAction; room?: RoomRecord; gateway: Gateway; write: (request: Promise<RoomRecord>) => Promise<RoomRecord>;
  close: () => void; open: (id: string) => void;
}) {
  const { client, botsReady } = gateway;
  const mounted = useEditorMounted();
  const [initial] = useState(room);
  const [mode, setMode] = useState<GroupReplyMode>(room?.reply_mode ?? "mentions");
  const [defaultId, setDefaultId] = useState(room?.default_bot_id ?? "");
  const [name, setName] = useState(room?.name ?? "");
  const [changes, setChanges] = useState(new Map<string, boolean>());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const disabled = saving || !botsReady;
  const dismiss = () => { if (!saving) close(); };
  const { members, available } = roomMembers(gateway, room);
  const group_id = room?.group_id ?? "";
  const add = (bot: Choice) => write(client.groupAddMember({ group_id, bot_id: bot.id, bot_host_node_id: bot.host }));
  const remove = (bot_id: string) => write(client.groupRemoveMember({ group_id, bot_id }));
  const alert = error && <p role="alert">{error}</p>;
  async function submit(action: () => Promise<unknown>) {
    if (disabled) return;
    setSaving(true);
    setError("");
    try {
      await action();
      if (mounted.current && kind !== "members") close();
    } catch (cause) {
      if (!mounted.current || kind === "delete") gateway.setError(String(cause));
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }

  if (kind === "members" && room) return (
    <div className="room-drawer">
      <h3>群成员 · {members.length}</h3>
      <div className="room-members">
        {members.map(bot => <div key={bot.id}>
          {bot.human ? bot.name : <>
            {identity(bot)}
            <Button disabled={disabled} aria-label={(bot.muted ? "取消静音 " : "静音 ") + bot.name}
              onClick={() => submit(() => write(client.groupSetMemberMuted({ group_id, bot_id: bot.id, muted: !bot.muted })))}>
              {bot.muted ? "取消静音" : "静音"}
            </Button>
            <Button disabled={disabled} aria-label={"移除 " + bot.name} onClick={() => submit(() => remove(bot.id))}>移除</Button>
          </>}
        </div>)}
      </div>
      {alert}
      <h3>添加 Bot</h3>
      <div className="room-members">
        {available.map(bot => <div key={bot.id}>{identity(bot)}
          <Button disabled={disabled || !bot.online} aria-label={"添加 " + bot.name} onClick={() => submit(() => add(bot))}>添加</Button>
        </div>)}
        {!available.length && <p>暂无可添加的 Bot</p>}
      </div>
    </div>
  );

  const actions = (label: string, invalid = false) => <div className="row justify-end">
    <Button disabled={saving} onClick={close}>取消</Button>
    <Button className={kind === "delete" ? "danger" : "primary"} type="submit" disabled={disabled || invalid}>{label}</Button>
  </div>;

  if (kind === "delete" && initial) return <Dialog title={"删除群组「" + initial.name + "」？"} open onOpenChange={dismiss}>
    <form className="bot-form" onSubmit={e => {
      e.preventDefault();
      void submit(async () => {
        const result = await write(client.groupDelete({ group_id, expected_last_hlc_key: initial.last_hlc_key }));
        if (!result.deleted) throw new Error("删除未生效，请刷新后重试。");
      });
    }}>
      <p>将停止群内进行中的轮次，并在所有设备上软删除此群组。历史消息会保留，成员 Bot 不受影响。</p>
      {alert}
      {actions("确认删除")}
    </form>
  </Dialog>;

  const bots = members.filter(bot => !bot.human);
  const choices = [...bots, ...available];
  const joined = new Set(bots.map(bot => bot.id));
  const checked = (id: string) => changes.get(id) ?? joined.has(id);
  const selected = choices.filter(bot => checked(bot.id));
  const needsDefault = mode === "default_bot";
  const invalid = !name.trim() || (needsDefault && !selected.some(bot => bot.id === defaultId)) ||
    available.some(bot => changes.get(bot.id) && !bot.online);
  async function save(data: FormData) {
    const fields = { name: name.trim(), description: String(data.get("description")).trim(), reply_mode: mode,
      max_root_turns: Number(data.get("turns")), default_bot_id: needsDefault ? defaultId : undefined };
    if (!initial) {
      const created = await write(client.groupCreate({ ...fields, members: selected.map(bot => bot.id) }));
      open(created.group_id);
      return;
    }
    if (room?.last_hlc_key !== initial.last_hlc_key) throw new Error("群设置已变更，请重新打开后编辑。");
    // Membership RPCs commit separately. Add before selecting a new default, remove after switching it.
    for (const bot of available) if (changes.get(bot.id)) await add(bot);
    await write(client.groupUpdate({ ...fields, group_id, expected_last_hlc_key: initial.last_hlc_key,
      default_bot_id: fields.default_bot_id ?? "" }));
    for (const bot of bots) if (changes.get(bot.id) === false) await remove(bot.id);
  }
  const form = (
    <form className="bot-form room-form" onSubmit={e => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      if (!invalid) void submit(() => save(data));
    }}>
      <fieldset disabled={saving}>
        <label className="col-span-full">群名<Input required value={name} onChange={e => setName(e.target.value)} /></label>
        <label className="col-span-full">简介<Textarea name="description" rows={2} defaultValue={initial?.description} /></label>
        <label>回复模式<select value={mode} onChange={e => setMode(e.target.value as GroupReplyMode)}>
          <option value="mentions">仅 @ 提及</option>
          <option value="all">全部成员回复</option>
          <option value="default_bot">指定默认 Bot</option>
        </select></label>
        <label>单根最大轮次<Input type="number" required name="turns" min={1} max={4294967295}
          defaultValue={initial?.max_root_turns ?? 12} /></label>
        {needsDefault && <label className="col-span-full">默认 Bot<select required value={defaultId}
          onChange={e => setDefaultId(e.target.value)}>
          <option value="">从已选成员中选择</option>
          {selected.map(bot => <option key={bot.id} value={bot.id}>{bot.name} · {bot.hostLabel}</option>)}
        </select></label>}
        <div className="col-span-full">
          <h3>Bot 成员 · 已选 {selected.length}</h3>
          <div className="room-members">
            {choices.map(bot => <label key={bot.id}>
              <input type="checkbox" checked={checked(bot.id)} disabled={!joined.has(bot.id) && !bot.online && !checked(bot.id)}
                onChange={e => setChanges(new Map(changes).set(bot.id, e.target.checked))} />
              {identity(bot)}
            </label>)}
            {!choices.length && <p>暂无 Bot，建群后也可添加成员。</p>}
          </div>
        </div>
      </fieldset>
      {alert}
      {actions(initial ? "保存设置" : "创建群组", invalid)}
    </form>
  );
  return room ? form : <Dialog title="新建群组" open onOpenChange={dismiss}>{form}</Dialog>;
}
