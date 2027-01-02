import { useEffect, useRef, useState } from "react";
import type { RoomRecord, TicketPriority, TicketRecord, TicketStatus } from "@hitch/protocol";
import { Button, IconPlus, Input, Sheet, Textarea } from "@hitch/ui-core";
import type { Gateway } from "./Bots";
import { ticketPage } from "./useGateway";
import { requestId } from "./uuid";

export const statusNames = {
  open: "待处理", blocked: "阻塞", claimed: "已认领", in_progress: "执行中", rework: "返工",
  in_review: "待验收", done: "已完成", cancelled: "已取消",
};
const lanes: [string, TicketStatus[]][] = [
  ["待处理", ["open", "blocked"]], ["执行中", ["claimed", "in_progress", "rework"]],
  ["待验收", ["in_review"]], ["已结束", ["done", "cancelled"]],
];

export function inTicketInbox(t: TicketRecord, local?: string) {
  if (t.status === "blocked") return !!t.active_proposal_id && t.host_node_id === local;
  return t.status === "in_review" && t.reviewer_kind === "human" && t.reviewer_id === local && t.reviewer_node_id === local;
}

export function needsOwner(t: TicketRecord, local?: string) {
  if (inTicketInbox(t, local)) return true;
  return !["in_review", "done", "cancelled"].includes(t.status) && t.assignee_kind === "human" &&
    t.assignee_id === local && t.assignee_node_id === local;
}

type Props = { gateway: Gateway; rooms: RoomRecord[]; onOpen: (ticket: TicketRecord) => void };

function actors(gateway: Gateway, room?: RoomRecord) {
  const people = gateway.nodes.map(n => ({ kind: "human" as const, id: n.id, node: n.id,
    label: n.id === gateway.local?.node_id ? "我" : "主人 · " + n.name }));
  const bots = gateway.botsEnabled ? gateway.bots.filter(b => !room || room.members.some(m =>
    !m.deleted && m.member_kind === "bot" && m.member_id === b.bot_id && m.bot_host_node_id === b.host_node_id)) : [];
  return [...people, ...bots.map(b => ({ kind: "bot" as const, id: b.bot_id, node: b.host_node_id, label: b.name }))];
}

export function TicketActor({ gateway, room, reviewer, exclude, optional }: {
  gateway: Gateway; room?: RoomRecord; reviewer?: boolean; exclude?: string | null; optional?: boolean;
}) {
  return <label>{reviewer ? "验收人" : "指派对象"}
    <select name="actor" required={!optional} defaultValue="">
      <option value="">{optional ? "未指派" : "请选择"}</option>
      {actors(gateway, room).filter(a => a.id !== exclude).map(a =>
        <option key={a.kind + a.id} value={a.kind + ":" + a.id}>{a.label}</option>)}
    </select>
  </label>;
}

export function readActor(values: FormData, gateway: Gateway, room?: RoomRecord) {
  const key = values.get("actor");
  const actor = actors(gateway, room).find(a => a.kind + ":" + a.id === key);
  if (key && !actor) throw new Error("指派对象已变化，请重新选择。");
  return actor;
}

export function TicketFields({ ticket }: { ticket?: TicketRecord }) {
  const [count, setCount] = useState(ticket?.verify_commands.length ?? 0);
  return <>
    <label>标题<Input name="title" required pattern=".*\S.*" defaultValue={ticket?.title} /></label>
    <label>说明<Textarea rows={3} name="description" defaultValue={ticket?.description_md} /></label>
    <label>验收标准<Textarea rows={3} name="acceptance" defaultValue={ticket?.acceptance_md} /></label>
    <label>优先级<select name="priority" defaultValue={ticket?.priority ?? "p2"}>
      {["p0", "p1", "p2", "p3"].map(p => <option key={p} value={p}>{p.toUpperCase()}</option>)}
    </select></label>
    {ticket ? <>
      {Array.from({ length: count }, (_, i) => <label key={i}>验证命令 {i + 1}
        <Textarea rows={2} name="verify" placeholder="清空可移除此命令" defaultValue={ticket.verify_commands[i]} />
      </label>)}
      <Button onClick={() => setCount(count + 1)}>添加验证命令</Button>
    </> : <label>验证命令<Textarea rows={2} name="verify" placeholder="每行一条命令" /></label>}
    <label className="row"><input type="checkbox" name="heterogeneous"
      defaultChecked={ticket?.require_heterogeneous_review ?? true} />异构盲审</label>
  </>;
}

export function ticketFields(values: FormData, original?: TicketRecord) {
  // Textareas normalize CRLF, and a single shell command can span multiple lines.
  const unchanged = (value: string, before?: string) => before?.replace(/\r\n?/g, "\n") === value ? before : value;
  const title = String(values.get("title"));
  return {
    title: title === original?.title.replace(/[\r\n]/g, "") ? original.title : title.trim(),
    description_md: unchanged(String(values.get("description")), original?.description_md),
    acceptance_md: unchanged(String(values.get("acceptance")), original?.acceptance_md),
    priority: values.get("priority") as TicketPriority,
    verify_commands: original ? values.getAll("verify")
      .map((v, i) => unchanged(String(v), original.verify_commands[i]))
      .filter((v, i) => v === original.verify_commands[i] || v.trim())
      : String(values.get("verify")).split("\n").map(c => c.trim()).filter(Boolean),
    require_heterogeneous_review: values.has("heterogeneous"),
  };
}

function useTicketRequest() {
  const last = useRef<{ key: string; id: string }>(undefined);
  return (method: string, params: object) => {
    const key = JSON.stringify([method, params]);
    if (last.current?.key !== key) last.current = { key, id: requestId() };
    return last.current.id;
  };
}

export function ticketScope(row: TicketRecord) {
  return { host_node_id: row.host_node_id, ticket_id: row.ticket_id, expected_revision: row.revision };
}

function CreateTicket({ gateway, rooms, onOpen, close }: Props & { close: () => void }) {
  const { client, local, tickets, ticketOnline } = gateway;
  const [trigger] = useState(() => document.activeElement as HTMLElement);
  const [project, setProject] = useState("");
  const [group, setGroup] = useState("");
  const [created, setCreated] = useState<TicketRecord>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const idFor = useTicketRequest();
  const room = rooms.find(r => r.group_id === group);
  const roomHost = group ? tickets.find(t => t.group_id === group)?.host_node_id : undefined;
  const host = created?.host_node_id ?? roomHost ?? local?.node_id;
  const offline = !host || !ticketOnline(host);
  async function submit(values: FormData) {
    if (offline || saving) return;
    setSaving(true);
    setError("");
    try {
      const actor = readActor(values, gateway, room);
      const params = { ...ticketFields(values), project_id: project || undefined, group_id: group || undefined,
        mount_id: String(values.get("mount") ?? "") || undefined };
      await gateway.requireTicketHost(host);
      let row = created;
      if (!row) {
        // RoomRecord omits the owner. A goal read reaches the same authority before the first ticket.
        if (group && !roomHost) await client.groupGoalGet({ group_id: group });
        row = await client.ticketCreate({ ...params, request_id: idFor("create", params) });
        gateway.applyTicket(row);
        setCreated(row);
      }
      if (actor) {
        const assign = { ...ticketScope(row), assignee_kind: actor.kind, assignee_id: actor.id, assignee_node_id: actor.node };
        await gateway.requireTicketHost(row.host_node_id);
        row = await client.ticketAssign({ ...assign, request_id: idFor("assign", assign) });
        gateway.applyTicket(row);
      }
      close();
      onOpen(row);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }
  return <Sheet title="新建工单" side="right" open returnFocus={trigger} onOpenChange={() => { if (!saving) close(); }}>
    <form className="ticket-ui ticket-form" onSubmit={e => { e.preventDefault(); void submit(new FormData(e.currentTarget)); }}>
      <fieldset disabled={saving || !!created}>
        <TicketFields />
        <label>关联 Room<select value={group} onChange={e => setGroup(e.target.value)}>
          <option value="">无</option>
          {rooms.map(r => <option key={r.group_id} value={r.group_id}>{r.name}</option>)}
        </select></label>
        <label>关联项目<select value={project} onChange={e => setProject(e.target.value)}>
          <option value="">无</option>
          {gateway.projects.map(p => <option key={p.project_id} value={p.project_id}>{p.name}</option>)}
        </select></label>
        <label>关联挂载<select name="mount" key={project} disabled={!project}>
          <option value="">无</option>
          {gateway.mounts.filter(m => !m.deleted && m.project_id === project).map(m =>
            <option value={m.mount_id} key={m.mount_id}>{m.label || m.local_path} · {m.node_id}</option>)}
        </select></label>
      </fieldset>
      <TicketActor key={group} gateway={gateway} room={room} optional={!created} />
      {offline && <span className="ticket-badge">宿主离线 · 只读镜像</span>}
      {error && <p role="alert">{created && "工单已创建，指派未确认 · "}{error}</p>}
      <div className="row">
        {created && <Button disabled={saving} onClick={() => { close(); onOpen(created); }}>查看工单</Button>}
        <Button className="primary" type="submit" disabled={saving || offline}>{created ? "重试指派" : "创建工单"}</Button>
      </div>
    </form>
  </Sheet>;
}

function TicketRows({ rows, gateway, onOpen, rooms, name, active = true, more }: Props & {
  rows: TicketRecord[]; name?: string; active?: boolean; more: boolean;
}) {
  const [limit, setLimit] = useState(ticketPage);
  const choices = actors(gateway);
  return <section className={name ? "ticket-lane" : "ticket-list"} aria-label={name ?? "工单列表"} data-active={active}>
    {name && <h2>{name} <span className="ticket-badge">{rows.length}{more && "+"}</span></h2>}
    {rows.slice(0, limit).map(row => {
      const owner = choices.find(a => a.kind === row.assignee_kind && a.id === row.assignee_id);
      const room = rooms.find(r => r.group_id === row.group_id);
      return <button className="ticket-row" key={row.ticket_id} aria-label={"#" + row.display_seq + " " + row.title}
        onClick={() => onOpen(row)}>
        <small>#{row.display_seq} · {row.priority.toUpperCase()} · {statusNames[row.status]}</small>
        <strong>{row.title}</strong>
        <small>{owner?.label ?? row.assignee_id ?? "未指派"}{room && " · " + room.name}</small>
        {!gateway.ticketOnline(row.host_node_id) && <span className="ticket-badge">宿主离线 · 只读镜像</span>}
      </button>;
    })}
    {!rows.length && !more && <p className="meta">暂无工单</p>}
    {(limit < rows.length || more) && <Button disabled={gateway.loadingTickets} onClick={() => {
      if (more && limit >= rows.length) void gateway.loadMoreTickets();
      setLimit(limit + ticketPage);
    }}>加载更多</Button>}
  </section>;
}

export function Tickets(props: Props) {
  const { gateway, rooms } = props;
  const { tickets, projects, ticketError, refreshTickets, local } = gateway;
  const [mine, setMine] = useState(false);
  const [board, setBoard] = useState(true);
  const [lane, setLane] = useState(0);
  const [creating, setCreating] = useState(false);
  const [state, setState] = useState("");
  const [group, setGroup] = useState("");
  const [project, setProject] = useState("");
  const [actor, setActor] = useState("");
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const rows = tickets.filter(t => (!mine || needsOwner(t, local?.node_id)) &&
    (!state || state === t.status) && (!group || group === t.group_id) && (!project || project === t.project_id) &&
    (!actor || actor === t.assignee_kind + ":" + t.assignee_id) &&
    (!query || [t.title, t.description_md, t.acceptance_md, "#" + t.display_seq].some(v => v.toLowerCase().includes(query))));
  const filtered = !!(state || group || project || actor || query);
  const more = !mine && !filtered && !!gateway.ticketOffset;
  useEffect(() => {
    if (filtered && !mine && !ticketError) void gateway.loadMoreTickets(true);
  }, [filtered, mine, gateway.ticketOffset, gateway.loadingTickets, ticketError]);
  const filters = JSON.stringify([mine, state, group, project, actor, query]);
  const groups = new Map(rooms.map(r => [r.group_id, r.name]));
  const projectNames = new Map(projects.map(p => [p.project_id, p.name]));
  const owners = new Map(actors(gateway).map(a => [a.kind + ":" + a.id, a.label]));
  for (const t of tickets) {
    if (t.group_id && !groups.has(t.group_id)) groups.set(t.group_id, t.group_id);
    if (t.project_id && !projectNames.has(t.project_id)) projectNames.set(t.project_id, t.project_id);
    const key = t.assignee_kind + ":" + t.assignee_id;
    if (!owners.has(key)) owners.set(key, t.assignee_id ?? "未指派");
  }
  const options = (map: Map<string, string>) => Array.from(map, ([id, name]) => <option key={id} value={id}>{name}</option>);
  return <section className="ticket-ui tickets" aria-label="工单" aria-busy={gateway.loadingTickets}>
    <header className="ticket-toolbar row">
      <div className="row" role="group" aria-label="工单范围">
        <Button aria-pressed={mine} onClick={() => setMine(true)}>待我处理</Button>
        <Button aria-pressed={!mine} onClick={() => setMine(false)}>全部</Button>
      </div>
      <div className="ticket-filters row">
        <select aria-label="筛选状态" value={state} onChange={e => {
          setState(e.target.value);
          const index = lanes.findIndex(([, states]) => states.some(s => s === e.target.value));
          if (index >= 0) setLane(index);
        }}>
          <option value="">状态</option>{Object.entries(statusNames).map(([id, text]) => <option value={id} key={id}>{text}</option>)}
        </select>
        <select aria-label="筛选 Room" value={group} onChange={e => setGroup(e.target.value)}>
          <option value="">Room</option>{options(groups)}
        </select>
        <select aria-label="筛选项目" value={project} onChange={e => setProject(e.target.value)}>
          <option value="">项目</option>{options(projectNames)}
        </select>
        <select aria-label="筛选执行者" value={actor} onChange={e => setActor(e.target.value)}>
          <option value="">执行者</option>{options(owners)}
        </select>
        <Input type="search" aria-label="搜索工单" placeholder="搜索工单" value={search} onChange={e => setSearch(e.target.value)} />
      </div>
      <div className="row" role="group" aria-label="工单视图">
        <Button aria-pressed={board} onClick={() => setBoard(true)}>看板</Button>
        <Button aria-pressed={!board} onClick={() => setBoard(false)}>列表</Button>
      </div>
      <Button className="primary" disabled={!gateway.ticketsReady} onClick={() => setCreating(true)}>
        <IconPlus size={14} />新建工单
      </Button>
    </header>
    {gateway.loadingTickets && <small role="status">同步工单中…</small>}
    {ticketError && <div className="row" role="alert">{ticketError}<Button onClick={refreshTickets}>重新加载</Button></div>}
    {board ? <>
      <div role="tablist" aria-label="工单状态" className="ticket-tabs">
        {lanes.map(([name], i) => <Button key={name} role="tab" aria-selected={i === lane} onClick={() => setLane(i)}>{name}</Button>)}
      </div>
      <div key={filters} className="ticket-board">
        {lanes.map(([name, statuses], i) => <TicketRows {...props} key={name} name={name} active={i === lane} more={more && i !== 2}
          rows={rows.filter(t => statuses.includes(t.status))} />)}
      </div>
    </> : <TicketRows {...props} more={more} key={filters} rows={rows} />}
    {creating && <CreateTicket {...props} close={() => setCreating(false)} />}
  </section>;
}
