import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import type { RoomRecord, TicketRecord } from "@hitch/protocol";
import { ListChecks, Settings, Users, UsersRound } from "lucide-react";
import { RoomGoals } from "./RoomGoals";
import { useChatInspector } from "./useChatInspector";
import { ContextInspector, Button, type ContextMenuEntry, IconMoreHorizontal, IconPlus, IconRefresh } from "@hitch/ui-core";
import type { Gateway } from "./Bots";
import { RoomChat, type RoomDraft } from "./RoomChat";
import { RoomDialog, type RoomAction } from "./RoomDialog";

function useRooms({ client, botsEnabled, botsReady, roomEvents, reconnectEpoch, setError }: Gateway, id: string) {
  const [rooms, setRooms] = useState(new Map<string, RoomRecord>());
  const [sync, setSync] = useState(0);
  const [listError, setListError] = useState("");
  const refresh = () => setSync(n => n + 1);

  const latest = useRef(rooms);
  function publish(next: Map<string, RoomRecord>) {
    latest.current = next;
    setRooms(next);
  }

  function apply(room: RoomRecord, snapshot = latest.current) {
    const old = latest.current.get(room.group_id);
    if (old?.deleted) return;
    if (old && !room.deleted) {
      if (room.last_hlc_key < old.last_hlc_key) return;
      // Member changes can share the group's HLC. Discard responses overtaken by a push.
      if (room.last_hlc_key === old.last_hlc_key && old !== snapshot.get(room.group_id)) return;
    }
    publish(new Map(latest.current).set(room.group_id, room));
  }

  useEffect(() => {
    if (!botsEnabled) {
      publish(new Map());
      setListError("");
    }
    if (!botsReady) return;
    let live = true;
    const snapshot = latest.current;
    roomEvents.current.onGroupUpdated = apply;
    roomEvents.current.onGroupResync = refresh;
    client.groupList().then(rows => {
      if (!live) return;
      const next = new Map(rows.map(row => [row.group_id, row]));
      for (const [key, old] of latest.current) {
        const row = next.get(key);
        if (!old.deleted && row && row.last_hlc_key > old.last_hlc_key) continue;
        if (old.deleted || old !== snapshot.get(key) || (row && old.last_hlc_key > row.last_hlc_key)) next.set(key, old);
        else if (!row) next.set(key, { ...old, deleted: true });
      }
      publish(next);
      setListError("");
    }, cause => { if (live) setListError(String(cause)); });
    return () => {
      live = false;
      delete roomEvents.current.onGroupUpdated;
      delete roomEvents.current.onGroupResync;
    };
  }, [client, botsEnabled, botsReady, sync, reconnectEpoch]);

  useEffect(() => {
    if (!id || !botsReady) return;
    let live = true;
    const snapshot = latest.current;
    client.groupGet({ group_id: id }).then(row => {
      if (live && row.group_id === id) apply(row, snapshot);
    }, cause => {
      if (!live) return;
      const room = snapshot.get(id);
      if (room && cause.code === 404) apply({ ...room, deleted: true });
      else setError(String(cause));
    });
    return () => { live = false; };
  }, [client, botsReady, id, sync, reconnectEpoch]);

  async function write(request: Promise<RoomRecord>) {
    const snapshot = latest.current;
    try {
      const result = await request;
      apply(result, snapshot);
      return result;
    } catch (cause) {
      // Stop confirmation can fail after the pause or tombstone was committed.
      refresh();
      throw cause;
    }
  }
  return { rooms, listError, refresh, write, sync };
}

export function useRoomViews(gateway: Gateway, active: boolean, navigate: (open: boolean) => void,
  openMenu: (event: MouseEvent | KeyboardEvent, items: ContextMenuEntry[], label: string, target: { roomId: string }) => void,
  onOpenTicket: (ticket: TicketRecord) => void) {
  const [selected, setSelected] = useState("");
  const panel = useChatInspector(active, "goals");
  const [dialog, setDialog] = useState<{ kind: RoomAction; id?: string }>();
  const [drafts, setDrafts] = useState(new Map<string, RoomDraft>());
  const { botsEnabled, botsReady, client } = gateway;
  const { rooms, listError, refresh, write, sync } = useRooms(gateway, active ? selected : "");
  const current = rooms.get(selected);
  const target = dialog?.id ? rooms.get(dialog.id) : undefined;
  const close = () => setDialog(undefined);
  function inspect(id: string, tab: string) {
    if (!active || id !== selected) open(id);
    panel.show(tab);
  }
  function open(id: string) {
    if (id !== selected) panel.setTab("goals");
    setSelected(id);
    navigate(true);
  }
  useEffect(() => {
    if (active && botsEnabled && current?.deleted) gateway.setError("群组已删除，无法继续操作。");
    if (active && (!botsEnabled || !current || current.deleted)) navigate(false);
    if (!botsEnabled || (dialog?.id && (!target || target.deleted))) close();
    setDrafts(previous => {
      const keep = Array.from(previous).filter(([id]) => botsEnabled && rooms.has(id) && !rooms.get(id)?.deleted);
      return keep.length === previous.size ? previous : new Map(keep);
    });
  }, [active, botsEnabled, rooms, current, dialog, target]);

  function toggle(room: RoomRecord) {
    void gateway.run(() => write(client.groupUpdate({ group_id: room.group_id, paused: !room.paused,
      expected_last_hlc_key: room.last_hlc_key })));
  }
  function menuItems(id: string, onAction: () => void): ContextMenuEntry[] {
    const room = rooms.get(id);
    if (!room || room.deleted) return [];
    const select = (action: () => void) => () => { onAction(); action(); };
    return [
      { type: "item", id: "open", label: "打开群聊", onSelect: select(() => open(id)) },
      { type: "item", id: "pause", label: room.paused ? "恢复" : "暂停", disabled: !botsReady || gateway.busy,
        onSelect: select(() => toggle(room)) },
      { type: "item", id: "edit", label: "编辑群设置", onSelect: select(() => inspect(id, "edit")) },
      { type: "item", id: "members", label: "成员管理", onSelect: select(() => inspect(id, "members")) },
      { type: "separator" },
      { type: "item", id: "delete", label: "删除群组", danger: true, disabled: !botsReady,
        onSelect: select(() => setDialog({ kind: "delete", id })) },
    ];
  }

  if (!botsEnabled) return null;
  const groups = Array.from(rooms.values()).filter(row => !row.deleted);
  const actions = <button type="button" data-close-sidebar aria-label="新建群组" title="新建群组" disabled={!botsReady}
    onClick={() => setDialog({ kind: "create" })}><UsersRound size={14} /><IconPlus size={10} /></button>;
  const preview = groups.map(group => <button type="button" key={group.group_id} title={group.name} data-close-sidebar
    aria-label={"打开群聊 " + group.name} aria-current={active && selected === group.group_id}
    onClick={() => open(group.group_id)}><Users size={14} /></button>);
  const sidebar = <section className="bot-list room-list" aria-label="群组">
    <div className="orca-section-bar">
      <strong>群组</strong>
      <button type="button" className="ml-auto" disabled={!botsReady} aria-label="刷新群组" title="刷新群组"
        onClick={refresh}><IconRefresh size={13} /></button>
    </div>
    {listError && <p role="alert">{listError}</p>}
    {groups.map(room => {
      const id = room.group_id;
      const menu = (event: MouseEvent | KeyboardEvent) => openMenu(event, [], "群组 · " + room.name + " 菜单", { roomId: id });
      return <div className="bot-row" key={id} data-active={active && selected === id} onContextMenu={menu}
        onKeyDown={e => { if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) menu(e); }}>
        <button type="button" className="bot-link" aria-label={"打开群聊 " + room.name} data-close-sidebar
          aria-current={active && selected === id} onClick={() => open(id)}>
          <strong>{room.name}</strong>
          <small>{room.members.filter(m => !m.deleted).length} 位成员 {room.paused && <span>已暂停</span>}</small>
        </button>
        <Button aria-label={room.name + " 菜单"} aria-haspopup="menu" onClick={menu}><IconMoreHorizontal size={15} /></Button>
      </div>;
    })}
  </section>;
  const modal = dialog && (!dialog.id || (target && !target.deleted)) &&
    <RoomDialog key={dialog.kind + "/" + dialog.id} kind={dialog.kind} room={target} gateway={gateway} write={write} close={close} open={open} />;
  const chat = active && current && !current.deleted && <RoomChat key={"room/" + selected} room={current} gateway={gateway}
    sync={sync} refresh={refresh} toggle={() => toggle(current)} show={panel.show}
    draft={drafts.get(selected)} update={(draft, settled) => setDrafts(previous => {
      if (settled && previous.get(selected)?.attempt?.request_id !== settled) return previous;
      const next = new Map(previous);
      if (draft) next.set(selected, draft);
      else next.delete(selected);
      return next;
    })} />;
  const inspector = current && !current.deleted ? <div className="bot-context" onKeyDown={panel.onKeyDown}>
    <ContextInspector key={selected} tabs={[
      { id: "goals", label: "目标与任务", icon: <ListChecks size={15} /> },
      { id: "members", label: "成员", icon: <Users size={15} /> },
      { id: "edit", label: "群设置", icon: <Settings size={15} /> },
    ]} activeTab={panel.tab} onSelectTab={panel.setTab} onClose={panel.close}>
      <div className="inspector-group">
        {panel.tab === "goals" ? <div className="room-drawer planning"><RoomGoals room={current} gateway={gateway} onOpenTicket={onOpenTicket} /></div> :
          <RoomDialog key={panel.tab} kind={panel.tab === "members" ? "members" : "edit"} room={current}
            gateway={gateway} write={write} close={panel.close} open={open} />}
      </div>
    </ContextInspector>
  </div> : null;
  return { groups, sidebar, actions, preview, modal, chat, menuItems, inspector, ...panel };
}
