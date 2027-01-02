import { useState } from "react";
import type { RoomGoal, RoomGoalTask, RoomRecord, TicketRecord } from "@hitch/protocol";
import { Button, Input, Textarea } from "@hitch/ui-core";
import type { Gateway } from "./Bots";
import { roomMembers } from "./RoomDialog";
import { readTickets } from "./useGateway";
import { usePlanning } from "./Planning";
import { requestId } from "./uuid";

const status = {
  blocked: "阻塞", ready: "就绪", dispatched: "执行中", succeeded: "已完成", failed: "失败", cancelled: "已取消",
};

function asTask(t: TicketRecord, group_id: string, worker?: RoomGoalTask): RoomGoalTask {
  const state = t.status === "blocked" ? (t.block_kind === "failure" ? "failed" : "blocked") :
    t.status === "open" ? "ready" : t.status === "done" ? "succeeded" : t.status === "cancelled" ? "cancelled" : "dispatched";
  return { ...t, group_id, task_id: t.ticket_id, description: t.description_md, status: state,
    linked_task_id: t.linked_orch_task_id, artifact_id: worker?.artifact_id ?? t.latest_artifact_id,
    gate_pending: !!t.active_proposal_id || !!worker?.gate_pending,
    assignee_bot_id: t.assignee_kind === "bot" ? t.assignee_id : null };
}

export function RoomGoals({ gateway, room, onOpenTicket }: {
  gateway: Gateway; room: RoomRecord; onOpenTicket: (ticket: TicketRecord) => void;
}) {
  const { client } = gateway;
  const { group_id } = room;
  const members = roomMembers(gateway, room).members.filter(m => !m.human && m.host);
  const [draft, setDraft] = useState<RoomGoal>();
  const [clearing, setClearing] = useState<number>();
  const [editing, setEditing] = useState<RoomGoalTask | "new">();
  const [limit, setLimit] = useState(30);
  const [refreshing, setRefreshing] = useState(false);
  const roomTickets = gateway.tickets.filter(t => t.group_id === group_id);
  const revision = JSON.stringify([gateway.ticketSync, ...roomTickets.map(t => [t.ticket_id, t.revision])]);
  const { data, disabled, busy, saving, write, feedback, idFor, reload } = usePlanning(gateway, !room.deleted, room, async () => {
    const [board, page] = await Promise.allSettled([client.groupGoalGet({ group_id }), readTickets(client, { group_id })]);
    if (page.status === "rejected" && page.reason?.code !== -32601) throw page.reason;
    const rows = page.status === "fulfilled" ? page.value.rows : undefined;
    if (board.status === "rejected" && !(rows?.length && [404, 408].includes(board.reason?.code))) throw board.reason;
    const goal = board.status === "fulfilled" ? board.value : undefined;
    // Only the compatibility projection includes pending Worker questions and live deliveries.
    let projection: RoomGoalTask[] = [];
    let workerError = "";
    if (!rows || (goal && rows.some(t => t.linked_run_id))) {
      try {
        projection = await client.groupTaskList({ group_id });
      } catch (cause) {
        if (!rows) throw cause;
        workerError = "未能核对 Worker 待审批与交付状态 · " + String(cause);
      }
    }
    const workers = new Map(projection.filter(t => t.linked_run_id && t.group_id === group_id).map(t => [t.task_id, t]));
    const tasks = rows ? rows.map(row => {
      const worker = workers.get(row.ticket_id);
      return asTask(row, group_id, worker?.linked_run_id === row.linked_run_id ? worker : undefined);
    }) : projection;
    if ((goal && goal.group_id !== group_id) || tasks.some(t => t.group_id !== group_id)) throw new Error("群目标或任务归属不匹配");
    return { goal, tasks, workerError, tickets: new Map(rows?.map(t => [t.ticket_id, t])) };
  }, revision);
  const { goal, tasks = [] } = data ?? {};
  const byId = new Map(tasks.map(t => [t.task_id, t]));
  const task = editing === "new" ? undefined : editing;
  const stale = (draft && draft.revision !== goal?.revision) || (clearing !== undefined && clearing !== goal?.revision)
    || (task && task.revision !== byId.get(task.task_id)?.revision);
  const host = data?.tickets.values().next().value?.host_node_id ?? roomTickets[0]?.host_node_id;
  const offline = host !== undefined && (!goal || !gateway.ticketOnline(host));
  const locked = disabled || refreshing || !!stale || offline;
  const tasksLocked = locked || !!draft || clearing !== undefined;
  const reset = () => { setDraft(undefined); setClearing(undefined); setEditing(undefined); };

  async function refreshRoom() {
    if (busy || refreshing) return;
    setRefreshing(true);
    try {
      if (host && host !== gateway.local?.node_id) await gateway.refreshHosts();
      await reload();
    } catch (cause) {
      gateway.setError(String(cause));
    } finally {
      setRefreshing(false);
    }
  }

  function saveGoal() {
    if (!draft || locked) return;
    const params = { group_id, goal_md: draft.goal_md, expected_revision: draft.revision };
    void write(() => client.groupGoalSet({ ...params, request_id: idFor(params) }), reset);
  }

  function saveTask(form: HTMLFormElement) {
    if (locked) return;
    const values = new FormData(form);
    const title = String(values.get("title")).trim();
    if (!title) return;
    const description = String(values.get("description"));
    const deps = values.getAll("deps").map(String);
    const original = new Set(task?.deps);
    const unchanged = task && deps.length === original.size && deps.every(id => original.has(id));
    const params = {
      group_id, expected_revision: task?.revision ?? 0,
      title: task?.title === title ? undefined : title,
      description: task?.description === description ? undefined : description,
      deps: task?.linked_run_id || unchanged ? undefined : deps,
      linked_task_id: String(values.get("link") ?? "").trim() || undefined,
      linked_run_id: String(values.get("run") ?? "").trim() || undefined,
    };
    if (task) {
      const update = { ...params, task_id: task.task_id };
      void write(() => client.groupTaskUpdate({ ...update, request_id: idFor(update) }), reset);
    } else void write(() => client.groupTaskAdd({ ...params, title, request_id: idFor(params) }), reset);
  }

  return <>
    {feedback(reset, stale)}
    {(data?.workerError || offline) && <div className="row">
      {data?.workerError && <span role="status">{data.workerError}</span>}
      {offline && <small>宿主离线 · 只读镜像</small>}
      <Button disabled={busy || refreshing} onClick={refreshRoom}>刷新任务</Button>
    </div>}
    {editing ? <form className="bot-form" onSubmit={e => { e.preventDefault(); saveTask(e.currentTarget); }}>
      <h3>{task ? "更新任务" : "新建任务"}</h3>
      <fieldset disabled={saving}>
        <label className="col-span-full">任务标题<Input name="title" required pattern=".*\S.*" defaultValue={task?.title} /></label>
        <label className="col-span-full">摘要<Textarea name="description" rows={3} defaultValue={task?.description} /></label>
        {!task?.linked_run_id && <>
          <div className="col-span-full">
            <h3>前置依赖</h3>
            <div className="room-members">
              {tasks.filter(row => row.task_id !== task?.task_id).map(row =>
                <label key={row.task_id}><input type="checkbox" name="deps" value={row.task_id}
                  defaultChecked={task?.deps.includes(row.task_id)} />{row.title} · {status[row.status]}</label>)}
            </div>
            <small>前置任务全部完成后转为就绪。关联 Direct 后，状态随执行进度更新。</small>
          </div>
          <label>关联任务 ID（可选）<Input name="link" /></label>
          <label>关联运行 ID（可选）<Input name="run" /></label>
        </>}
      </fieldset>
      <div className="row justify-end">
        <Button disabled={saving} onClick={reset}>返回</Button>
        <Button type="submit" className="primary" disabled={locked}>{task ? "保存任务" : "创建任务"}</Button>
      </div>
    </form> : <>
      {goal && <section>
        <div className="row"><h3 className="grow">共享目标</h3><small>版本 {goal.revision}</small></div>
        <Textarea aria-label="共享目标" rows={4} value={draft?.goal_md ?? goal.goal_md} placeholder="写下群组要完成的目标"
          readOnly={saving || clearing !== undefined} onChange={e => {
            const goal_md = e.target.value;
            setDraft(goal_md === goal.goal_md ? undefined : { ...(draft ?? goal), goal_md });
          }} />
        <div className="row justify-end flex-wrap">
          {clearing !== undefined ? <>
            清空共享目标？任务会保留。
            <Button disabled={saving} onClick={reset}>返回</Button>
            <Button disabled={locked} className="danger" onClick={() => write(() => client.groupGoalClear({
              group_id, expected_revision: clearing, request_id: requestId(),
            }), reset)}>确认清空</Button>
          </> : <>
            {draft ? <Button disabled={saving} onClick={reset}>放弃修改</Button> :
              <Button disabled={locked || !goal.goal_md} onClick={() => setClearing(goal.revision)}>清空目标</Button>}
            <Button className="primary" disabled={locked || !draft?.goal_md.trim()} onClick={saveGoal}>保存目标</Button>
          </>}
        </div>
      </section>}
      <div className="row"><h3 className="grow">任务 · {tasks.length}</h3>
        <Button disabled={tasksLocked} onClick={() => setEditing("new")}>新建任务</Button>
      </div>
      <div className="planning-list" role="region" aria-label="群任务">
        {tasks.slice(0, limit).map(row => {
          const ticket = data?.tickets.get(row.task_id);
          const owner = members.find(m => m.id === row.assignee_bot_id && m.host === row.assignee_node_id);
          const params = { group_id, task_id: row.task_id, expected_revision: row.revision };
          return <article key={row.task_id} aria-label={row.title}>
            <div className="row"><strong className="grow">{ticket ?
              <button className="ticket-link" onClick={() => onOpenTicket(ticket)}>{row.title}</button> : row.title}</strong><small>{status[row.status]}</small></div>
            {row.description && <p>{row.description}</p>}
            <small>{ticket?.assignee_kind === "human" ? "主人 · " + ticket.assignee_id : owner ? owner.name + " · " + owner.hostLabel : row.assignee_bot_id ?
              [row.assignee_bot_id, row.assignee_node_id].join(" · ") : "未指派"}</small>
            {!!row.deps.length && <small>依赖 · {row.deps.map(id => byId.get(id)?.title ?? id).join("、")}</small>}
            {row.artifact_id && <small>产物 · {row.artifact_id}</small>}
            {row.gate_pending && <small>待审批</small>}
            {row.linked_run_id && <small>已关联 {row.linked_task_id} · {row.linked_run_id}，请在原 Worker 取消。</small>}
            {row.status !== "cancelled" && <div className="row flex-wrap">
              <select aria-label={"指派 " + row.title} value={owner?.id ?? ""} disabled={tasksLocked || !members.length}
                onChange={e => {
                  const member = members.find(m => m.id === e.target.value);
                  if (member) void write(() => client.groupTaskAssign({ ...params, assignee_bot_id: member.id,
                    assignee_node_id: member.host, request_id: requestId() }));
                }}>
                <option value="" disabled>指派成员</option>
                {members.map(m => <option value={m.id} key={m.id}>{m.name} · {m.hostLabel}</option>)}
              </select>
              <Button disabled={tasksLocked} onClick={() => setEditing(row)}>更新任务</Button>
              {!row.linked_run_id && <Button disabled={tasksLocked} onClick={() =>
                write(() => client.groupTaskCancel({ ...params, request_id: requestId() }))}>取消任务</Button>}
            </div>}
          </article>;
        })}
        {tasks.length > limit && <Button onClick={() => setLimit(limit + 30)}>加载更多任务</Button>}
        {data && !tasks.length && <small>还没有任务</small>}
      </div>
    </>}
  </>;
}
