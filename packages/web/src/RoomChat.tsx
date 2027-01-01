import { useId, useLayoutEffect, useRef, useState } from "react";
import type { GroupPostMessageParams, RoomRecord } from "@hitch/protocol";
import { Button, Textarea } from "@hitch/ui-core";
import type { Gateway } from "./Bots";
import { requestId } from "./uuid";
import { roomMembers } from "./RoomDialog";
import { mentionAt, useRoomHistory } from "./roomMessages";
import { PlanningButton } from "./Planning";
import { RoomGoals } from "./RoomGoals";

const kinds = { question: "提问", handoff: "交接", status: "仅同步状态(不唤醒)" };

export type RoomDraft = {
  text: string;
  attempt?: GroupPostMessageParams;
  sending?: boolean;
  error?: string;
};

export function RoomChat({ room, gateway, sync, refresh, toggle, show, draft, update }: {
  room: RoomRecord; gateway: Gateway; sync: number; refresh: () => void; toggle: () => void;
  show: (kind: "members" | "edit") => void; draft?: RoomDraft;
  update: (draft?: RoomDraft, settled?: string) => void;
}) {
  const { group_id } = room;
  const { botsReady, client } = gateway;
  const history = useRoomHistory(gateway, group_id, sync);
  const { members } = roomMembers(gateway, room);
  const { text = "", attempt, sending, error } = draft ?? {};
  const log = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const listId = useId();
  const mention = caret === null ? null : mentionAt(text, caret);
  const matches = mention ? members.filter(bot => !bot.human && bot.slug?.toLowerCase().startsWith(mention.query)) : [];
  const options = mention && "all".startsWith(mention.query) ? [{ id: "@all", slug: "all", label: "全部成员" }] : [];
  const blocked = [];
  const counts = new Map<string, number>();
  for (const bot of matches) {
    const slug = bot.slug!.toLowerCase();
    counts.set(slug, (counts.get(slug) ?? 0) + 1);
  }
  for (const bot of matches) {
    const slug = bot.slug!.toLowerCase();
    const label = bot.name + " · " + bot.hostLabel;
    const reason = slug === "all" || slug === "everyone" ? "全员保留词" : counts.get(slug)! > 1 ? "同名" : "";
    if (reason) blocked.push({ id: bot.id, slug, label, reason });
    else options.push({ id: bot.id, slug, label });
  }
  const expanded = options.length + blocked.length > 0;
  const selected = index < options.length ? index : 0;
  const activeId = options.length ? listId + "-" + selected : undefined;
  const first = history.messages[0]?.message_id;
  const offset = useRef<{ first?: string; height: number }>({ height: 0 });

  useLayoutEffect(() => {
    const el = log.current!;
    if (pinned.current) el.scrollTop = el.scrollHeight;
    else if (offset.current.first !== first) el.scrollTop += el.scrollHeight - offset.current.height;
    offset.current = { first, height: el.scrollHeight };
  }, [history.messages, first]);

  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  function insert(slug: string) {
    if (!mention || caret === null) return;
    const prefix = text.slice(0, mention.start) + "@" + slug + " ";
    const suffix = text.slice(caret).replace(/^[a-z0-9_-]* ?/i, "");
    update({ text: prefix + suffix });
    setCaret(null);
    input.current?.focus();
    requestAnimationFrame(() => input.current?.setSelectionRange(prefix.length, prefix.length));
  }

  const disabled = sending || !botsReady || !text.trim();
  async function send() {
    if (disabled) return;
    const params: GroupPostMessageParams = attempt ?? {
      group_id, message_kind: "message", body_md: text.trim(), request_id: requestId(), message_id: requestId(7),
    };
    setCaret(null);
    pinned.current = true;
    update({ text, attempt: params, sending: true });
    try {
      const result = await client.groupPostMessage(params);
      if (result.group_id !== group_id || result.message_id !== params.message_id) throw new Error("群消息回执不匹配，请重试。");
      gateway.roomEvents.current.onGroupMessageReceived?.(result);
      update(undefined, params.request_id);
    } catch (cause) {
      update({ text, attempt: params, error: String(cause) }, params.request_id);
    }
  }

  return <section className="studio room-chat" aria-label="群聊">
    <header className="room-head">
      <h1 title={room.name}>{room.name}</h1>
      <small>{members.length} 位成员 · {members.filter(bot => bot.online || (bot.human && botsReady)).length} 在线</small>
      <Button disabled={!botsReady || gateway.busy} onClick={toggle}>{room.paused ? "恢复" : "暂停"}</Button>
      <PlanningButton label="目标" name={room.name}><RoomGoals gateway={gateway} room={room} /></PlanningButton>
      <Button onClick={() => show("members")}>成员</Button>
      <Button onClick={() => show("edit")}>编辑设置</Button>
    </header>
    {room.paused && <p className="bot-notice">已暂停自动回复，仍可收发消息。</p>}
    <div ref={log} role="log" aria-label="群消息历史" className="room-history" onScroll={e => {
      const el = e.currentTarget;
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    }}>
      {history.earlier && <Button disabled={!botsReady || history.loading} onClick={() => {
        pinned.current = false;
        void history.earlier?.();
      }}>加载更早消息</Button>}
      {!history.messages.length && <p className="bot-notice">{history.loading ? "正在加载消息…" :
        room.description || "发送消息，输入 @ 提及群成员。"}</p>}
      {history.messages.map(row => {
        const bot = members.find(m => m.id === row.sender_id && m.host === row.origin_node_id);
        const slug = bot?.slug ?? gateway.bots.find(b => b.bot_id === row.sender_id && b.host_node_id === row.origin_node_id)?.slug;
        const device = gateway.nodes.find(node => node.id === row.origin_node_id)?.name || row.origin_node_id;
        return <article key={row.message_id} data-sender={row.sender_kind} data-kind={row.message_kind}>
          <small>
            {row.sender_kind === "system" ? "系统提示" : row.sender_kind === "human" ? "我" :
              <>{row.sender_name}{slug && " @" + slug} <span>{device}</span></>}
            {row.message_kind !== "message" && row.sender_kind !== "system" && " · " + kinds[row.message_kind]}
          </small>
          <p>{row.body_md}</p>
        </article>;
      })}
    </div>
    {history.error && <div role="alert" className="row">{history.error}<Button disabled={!botsReady} onClick={refresh}>重试加载</Button></div>}
    {error && <p role="alert">发送失败 · {error}</p>}
    <div className="room-compose">
      {expanded && <div className="room-mentions" role="listbox" aria-label="提及群成员" id={listId}>
        {options.map((option, i) => <button key={option.id} type="button" role="option" aria-selected={selected === i}
          tabIndex={-1} id={listId + "-" + i} onMouseDown={e => e.preventDefault()} onClick={() => insert(option.slug)}>
          @{option.slug} <small>{option.label}</small>
        </button>)}
        {blocked.map(option => <button key={option.id} role="option" aria-selected={false} aria-disabled="true"
          type="button" disabled>
          @{option.slug} <small>{option.label} · {option.reason}，无法单独提及</small>
        </button>)}
      </div>}
      <Textarea aria-label="群消息" rows={2} value={text} placeholder="输入群消息，@ 提及成员" readOnly={sending}
        aria-autocomplete="list" aria-controls={expanded ? listId : undefined} aria-activedescendant={activeId}
        ref={input}
        onBlur={() => setCaret(null)}
        onChange={e => {
          update({ text: e.target.value });
          setCaret(e.target.selectionStart);
          setIndex(0);
        }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || sending) return;
          if (expanded && (e.key === "Enter" || e.key === "Tab") && (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey)) {
            if (e.key === "Enter" && e.shiftKey) setCaret(null);
            return;
          }
          if (expanded && (e.key === "Escape" || (!options.length && e.key === "Enter"))) {
            e.preventDefault();
            e.stopPropagation();
            setCaret(null);
          } else if (options.length && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(e.key)) {
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              setIndex((selected + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
            } else insert(options[selected]!.slug);
          } else if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            if (!e.repeat) void send();
          } else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) setCaret(null);
        }} onClick={() => setCaret(null)} />
      <Button className="primary ml-auto" disabled={disabled} onClick={send}>发送</Button>
    </div>
  </section>;
}
