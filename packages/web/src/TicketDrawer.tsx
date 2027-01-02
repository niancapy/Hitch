import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RoomRecord, RpcContract, RunArtifact, TicketEventRecord, TicketGetResult, TicketRecord } from "@hitch/protocol";
import { Button, Input, ProposalCard, Sheet, Textarea } from "@hitch/ui-core";
import type { Gateway } from "./Bots";
import { SubtaskPanel } from "./SubtaskPanel";
import {
  inTicketInbox, readActor, statusNames, TicketActor, TicketFields, ticketFields, ticketScope,
} from "./Tickets";
import { ticketPage } from "./useGateway";
import { requestId } from "./uuid";

type Context = { ticket: TicketRecord; gateway: Gateway };
type Write = Extract<RpcContract, { result: TicketRecord; params: { expected_revision: number } }>;
type Mutation<T extends Write = Write> = T extends Write ?
  { method: T["method"]; fields: Omit<T["params"], "request_id" | keyof ReturnType<typeof ticketScope>> } : never;
const forms = { 编辑工单: "保存修改", 评论: "发送评论", 标记阻塞: "确认阻塞", 打回返工: "确认打回", 指派: "确认指派", 转单: "确认转单", 提交验收: "确认提交" };
type Action = keyof typeof forms;

function TicketTimeline({ ticket, gateway }: Context) {
  const { ticket_id, host_node_id } = ticket;
  const { client, ticketsReady, ticketSync, reconnectEpoch } = gateway;
  const [events, setEvents] = useState<TicketEventRecord[]>([]);
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const version = useRef(0);
  async function load(after_seq: number) {
    const request = ++version.current;
    setLoading(true);
    try {
      const page = await client.ticketEvents({ host_node_id, ticket_id, after_seq, limit: ticketPage });
      if (request !== version.current) return;
      if (page.some(e => e.ticket_id !== ticket_id || e.host_node_id !== host_node_id || e.seq <= after_seq))
        throw new Error("事件与工单不匹配");
      setEvents(old => after_seq ? [...old, ...page] : page);
      // The host may stop early on the response byte limit.
      setMore(page.length > 0);
      setError("");
    } catch (cause) {
      if (request === version.current) setError(String(cause));
    } finally {
      if (request === version.current) setLoading(false);
    }
  }
  useEffect(() => {
    if (ticketsReady) void load(0);
    else setLoading(false);
    return () => { version.current++; };
  }, [client, ticket.revision, ticketSync, reconnectEpoch, ticketsReady]);
  return <section aria-label="事件时间线" className="ticket-events" aria-busy={loading}>
    <h3>事件时间线</h3>
    {events.map(e => {
      const payload = e.payload;
      const body = payload && typeof payload === "object" && !Array.isArray(payload) ? payload.body_md ?? payload.reason : null;
      return <article key={e.seq}>
        <small>{new Date(e.created_at_ms).toLocaleString()} · {e.actor_id}</small>
        <div>{e.event_kind} · {statusNames[e.to_status]}</div>
        {typeof body === "string" && <p>{body}</p>}
      </article>;
    })}
    {error && <p role="alert">{error}</p>}
    {(more || error) && <Button disabled={loading || !ticketsReady} onClick={() => load(events.at(-1)?.seq ?? 0)}>加载更多事件</Button>}
  </section>;
}

function TicketLinks({ ticket, gateway, onPendingChange }: Context & { onPendingChange: (pending: boolean) => void }) {
  const { linked_run_id, linked_parent_thread_id, latest_artifact_id, host_node_id, ticket_id } = ticket;
  const [view, setView] = useState<"WorkerRun" | "Delivery" | "Artifact">();
  const [artifact, setArtifact] = useState<RunArtifact>();
  const [error, setError] = useState("");
  const { client, reconnectEpoch, nodes } = gateway;
  const online = gateway.ticketOnline(host_node_id);
  useEffect(() => {
    if (view !== "Artifact" || !latest_artifact_id || !online) return;
    let current = true;
    setError("");
    setArtifact(undefined);
    void client.meshListArtifacts({ target_node_id: host_node_id, issue_id: ticket_id,
      thread_id: linked_parent_thread_id ?? undefined }).then(rows => {
      if (!current) return;
      const match = rows.find(row => row.artifact_id === latest_artifact_id && row.issue_id === ticket_id &&
        (!linked_parent_thread_id || row.thread_id === linked_parent_thread_id));
      if (!match) throw new Error("宿主未返回关联产物。");
      setArtifact(match);
    }).catch(cause => { if (current) setError(String(cause)); });
    return () => { current = false; };
  }, [client, reconnectEpoch, online, view, latest_artifact_id, ticket_id, host_node_id, linked_parent_thread_id]);
  const run = linked_run_id && linked_parent_thread_id;
  if (!linked_run_id && !latest_artifact_id) return null;
  return <section>
    <div className="row flex-wrap">
      {run && <>
        <Button aria-pressed={view === "WorkerRun"} onClick={() => setView("WorkerRun")}>WorkerRun</Button>
        <Button aria-pressed={view === "Delivery"} onClick={() => setView("Delivery")}>Delivery</Button>
      </>}
      {latest_artifact_id && <Button aria-pressed={view === "Artifact"} onClick={() => setView("Artifact")}>Artifact</Button>}
    </div>
    {linked_run_id && <small>{ticket.linked_orch_task_id} · {linked_run_id}</small>}
    {linked_run_id && linked_parent_thread_id && <SubtaskPanel key={linked_run_id}
      client={client} parentId={linked_parent_thread_id} host={host_node_id} remote={host_node_id !== gateway.local?.node_id}
      onPendingChange={onPendingChange} onWriteError={message => gateway.setError("#" + ticket.display_seq + " 子任务审批 · " + message)}
      nodes={nodes} ready={online} epoch={reconnectEpoch} linked={{ run: linked_run_id, view }} />}
    {view === "Artifact" && latest_artifact_id && <p>{latest_artifact_id} · {!online ? "宿主离线，暂时无法查看产物。" :
      error || (artifact && (artifact.file_name + " · " + artifact.byte_size + " B"))}</p>}
  </section>;
}

export function TicketDrawer({ gateway, ticket, rooms, onClose }: Context & { rooms: RoomRecord[]; onClose: () => void }) {
  const { client, ticketsReady, ticketSync, reconnectEpoch, local } = gateway;
  const { ticket_id, host_node_id, status, active_proposal_id, linked_run_id, block_kind } = ticket;
  const [trigger] = useState(() => document.activeElement as HTMLElement);
  const [detail, setDetail] = useState<TicketGetResult>();
  const [draft, setDraft] = useState<{ action: Action; original: TicketRecord; revision: number; reviewId?: string }>();
  const unconfirmed = useRef<{ intent: string; expected_revision: number; request_id: string }>(undefined);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [pendingWrites, setPendingWrites] = useState(0);
  const saving = pendingWrites > 0;
  const [loading, setLoading] = useState(true);
  const version = useRef(0);
  const online = gateway.ticketOnline(host_node_id);
  const root = gateway.tickets.find(t => t.ticket_id === ticket.root_ticket_id);
  const room = rooms.find(r => r.group_id === ticket.group_id);
  const roomHold = !!room && (room.paused || (!!ticket.origin_hold_id && ticket.origin_hold_id !== room.hold_id));
  const budget = detail?.budget;
  const paused = budget?.paused;
  const held = paused || roomHold;
  const receipt = ticket.latest_verify_receipt;
  const proposal = host_node_id === local?.node_id ?
    gateway.ticketProposals.find(p => p.kind === "decision_gate" && p.proposal_id === active_proposal_id) : undefined;
  const visibleProposal = useRef<string>(undefined);
  useLayoutEffect(() => {
    visibleProposal.current = proposal?.proposal_id;
    return () => { visibleProposal.current = undefined; };
  }, [proposal?.proposal_id]);
  const reviewId = detail?.reviews.find(r => r.verdict === "pending")?.review_id;
  const differentReview = draft?.action === "打回返工" &&
    (reviewId !== draft.reviewId || !inTicketInbox(ticket, local?.node_id) || status !== "in_review" ||
     ticket.rework_count !== draft.original.rework_count);
  const canAssign = status === "blocked" && !ticket.claimed_by_id && block_kind !== "rework_exhausted" && !active_proposal_id;
  const assignmentChanged = draft?.action === "指派" && !canAssign;
  const stale = conflict || differentReview || assignmentChanged || (draft && draft.revision !== ticket.revision);
  const locked = !online || loading || saving || !!readError || !!stale;
  const ended = status === "done" || status === "cancelled";
  const executor = ticket.assignee_kind === "human" && ticket.assignee_id === local?.node_id && ticket.assignee_node_id === local.node_id;
  const canWork = !ended && !active_proposal_id && !linked_run_id && status !== "in_review";

  async function refresh(rebase = false) {
    const current = ++version.current;
    setLoading(true);
    try {
      if (rebase && local?.node_id !== host_node_id) {
        await gateway.refreshHosts();
        if (current !== version.current) return;
      }
      const next = await client.ticketGet({ ticket_id, host_node_id });
      if (current !== version.current) return;
      if (next.ticket.ticket_id !== ticket_id || next.ticket.host_node_id !== host_node_id ||
          next.ticket.revision < ticket.revision || next.budget.root_ticket_id !== next.ticket.root_ticket_id ||
          next.budget.host_node_id !== host_node_id) throw new Error("详情版本或宿主不匹配，请刷新。");
      setDetail(next);
      gateway.applyTicket(next.ticket);
      setReadError("");
      if (rebase) {
        setDraft(old => old && { ...old, revision: next.ticket.revision });
        setConflict(false);
        setError("");
      }
    } catch (cause) {
      if (current === version.current) setReadError(String(cause));
    } finally {
      if (current === version.current) setLoading(false);
    }
  }
  useEffect(() => {
    if (ticketsReady) void refresh();
    else setLoading(false);
    return () => { version.current++; };
  }, [client, ticketsReady, ticketSync, ticket.revision, root?.revision, reconnectEpoch, online]);

  function onPendingChange(pending: boolean) {
    setPendingWrites(count => pending ? count + 1 : count - 1);
  }

  async function write({ method, fields }: Mutation) {
    if (locked || client.state !== "connected" ||
      (held && method !== "ticket.cancel" && (method !== "ticket.hold_set" || roomHold))) return;
    const intent = JSON.stringify([method, fields, method === "ticket.review" && [reviewId, ticket.rework_count]]);
    // A push may have advanced the revision before a lost RPC receipt. Replay the original CAS.
    const attempt = unconfirmed.current?.intent === intent ? unconfirmed.current :
      { intent, expected_revision: ticket.revision, request_id: requestId() };
    onPendingChange(true);
    setError("");
    try {
      await gateway.requireTicketHost(host_node_id);
      unconfirmed.current = attempt;
      const next = await client.call(method, { host_node_id, ticket_id, ...fields,
        expected_revision: attempt.expected_revision, request_id: attempt.request_id });
      if (next.ticket_id !== ticket_id || next.host_node_id !== host_node_id) throw new Error("工单回执归属不匹配");
      unconfirmed.current = undefined;
      gateway.applyTicket(next);
      setDraft(undefined);
    } catch (cause) {
      if ((cause as { code?: number }).code === 409) {
        unconfirmed.current = undefined;
        setConflict(true);
      }
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      onPendingChange(false);
    }
  }

  function submit(data: FormData) {
    if (locked || !draft) return;
    const note = String(data.get("note") ?? "").trim();
    switch (draft.action) {
      case "编辑工单": {
        const original = draft.original;
        const values = ticketFields(data, original);
        // A conflict refresh must not overwrite concurrent changes to untouched fields.
        const fields = Object.fromEntries(Object.entries(values).filter(([key, value]) =>
          JSON.stringify(original[key as keyof typeof values]) !== JSON.stringify(value)));
        if (!Object.keys(fields).length) return setError("请先修改工单。");
        return write({ method: "ticket.update", fields });
      }
      case "评论":
        if (note) return write({ method: "ticket.comment", fields: { body_md: note } });
        break;
      case "标记阻塞":
        if (note) return write({ method: "ticket.block", fields: { reason: data.has("gate") ? "decision_gate:" + note : note } });
        break;
      case "打回返工":
        if (note) return write({ method: "ticket.review", fields: { verdict: "rejected", findings_md: note,
          p0_count: Number(data.get("p0")), p1_count: Number(data.get("p1")) } });
        break;
      case "指派":
      case "转单":
      case "提交验收": {
        try {
          const target = readActor(data, gateway, room);
          if (!target) break;
          if (draft.action === "提交验收") return write({ method: "ticket.submit_review",
            fields: { reviewer_kind: target.kind, reviewer_id: target.id, reviewer_node_id: target.node } });
          return write({ method: draft.action === "指派" ? "ticket.assign" : "ticket.transfer",
            fields: { assignee_kind: target.kind, assignee_id: target.id, assignee_node_id: target.node } });
        } catch (cause) { return setError(String(cause)); }
      }
    }
    setError("请填写必要内容。");
  }

  function begin(action: Action) {
    return <Button disabled={locked || held} onClick={() => {
      setError("");
      setDraft({ action, original: ticket, revision: ticket.revision, reviewId });
    }}>{action}</Button>;
  }

  return <Sheet side="right" title="工单详情" open returnFocus={trigger} onOpenChange={() => { if (!saving) onClose(); }}>
    <div className="ticket-ui ticket-detail" aria-busy={loading || saving}>
      <section>
        <div className="row flex-wrap">
          <small>#{ticket.display_seq} · rev {ticket.revision} · {ticket.priority.toUpperCase()}</small>
          <span className="ticket-badge">{statusNames[status]}</span>
        </div>
        <h2>{ticket.title}</h2>
        <small>{host_node_id} · {online ? "宿主在线" : <span className="ticket-badge">宿主离线 · 只读镜像</span>}</small>
        <p>{ticket.description_md}</p>
        <small>{[room?.name ?? ticket.group_id, gateway.projects.find(p => p.project_id === ticket.project_id)?.name ?? ticket.project_id,
          ticket.mount_id].filter(Boolean).join(" · ")}</small>
        <small>执行者 · {ticket.assignee_id ?? "未指派"}　验收人 · {ticket.reviewer_id ?? "未指定"}</small>
        {ticket.blocked_reason && <p>阻塞 · {ticket.blocked_reason}</p>}
      </section>
      {budget && <section>
        <div>深度 {ticket.ticket_depth}/{budget.max_depth} · 返工 {ticket.rework_count}/{ticket.max_reworks} · 跳数 {budget.hops_used}/{budget.max_total_hops}</div>
        <small>子单 {budget.created_subtickets}/{budget.max_total_subtickets} · 指派链 {ticket.delegation_chain.length} · Hold {roomHold ? "群组急停" : paused ? "已暂停" : "未暂停"}</small>
      </section>}
      <section>
        <h3>验收标准</h3>
        <p>{ticket.acceptance_md || "未填写"}</p>
        <small>{ticket.require_heterogeneous_review ? "异构盲审" : "允许同类引擎审阅"}</small>
        {ticket.verify_commands.map((command, i) => <code key={i}>{command}</code>)}
        {receipt && <div>
          <span className="ticket-badge">验证回执 · {receipt.commands_run.length} 条命令 · 退出码 {receipt.exit_code} · {receipt.duration_ms} ms</span>
          <code>{receipt.git_tree_oid}</code>
          <small>执行节点 · {receipt.executed_on_node}</small>
        </div>}
        {detail?.reviews.map(r => <div key={r.review_id}>第 {r.round} 轮 · {r.verdict} · P0 {r.p0_count} / P1 {r.p1_count}
          {r.findings_md && <p>{r.findings_md}</p>}</div>)}
      </section>
      {active_proposal_id && (proposal ?
        <ProposalCard key={proposal.proposal_id} item={proposal} busy={locked || held} onResolve={async params => {
          onPendingChange(true);
          try {
            await gateway.resolveProposal(params);
          } catch (cause) {
            if (visibleProposal.current !== params.proposal_id) {
              gateway.setError("#" + ticket.display_seq + " 工单审批 · " + (cause instanceof Error ? cause.message : String(cause)));
            }
            throw cause;
          } finally {
            onPendingChange(false);
          }
        }} /> :
        <p>等待宿主审批 · {active_proposal_id}</p>)}
      <TicketLinks gateway={gateway} ticket={ticket} onPendingChange={onPendingChange} />
      {saving && <small role="status">等待宿主确认…</small>}
      {!online && ticketsReady && !error && !readError && !stale &&
        <Button disabled={loading} onClick={() => refresh(true)}>刷新同步</Button>}
      {(readError || error || stale) && <div role="alert" className="row flex-wrap">
        {assignmentChanged ? "工单状态已变化，无法继续指派。请返回查看最新状态。" :
          differentReview ? "验收轮次或验收人已变化。请保留需要的意见，返回后重新审阅。" :
          stale && (draft ? "版本冲突或宿主未放行，草稿已保留。请刷新后核对修改。" : "版本冲突或宿主未放行，请刷新后重试。")}
        {readError || error}
        <Button disabled={saving || loading || !ticketsReady} onClick={() => refresh(true)}>刷新同步</Button>
      </div>}
      {draft ? <form className="ticket-form" onSubmit={e => { e.preventDefault(); void submit(new FormData(e.currentTarget)); }}>
        <h3>{draft.action}</h3>
        <fieldset disabled={saving || !online}>
          {draft.action === "编辑工单" ? <TicketFields ticket={draft.original} /> :
            draft.action === "指派" || draft.action === "转单" || draft.action === "提交验收" ?
              <TicketActor gateway={gateway} room={room} reviewer={draft.action === "提交验收"} exclude={ticket.assignee_id} /> :
              <label>{draft.action === "评论" ? "评论内容" : draft.action === "标记阻塞" ? "阻塞原因" : "返工意见"}
                <Textarea required name="note" rows={3} />
              </label>}
          {draft.action === "标记阻塞" && <label className="row"><input type="checkbox" name="gate" />发起 DecisionGate</label>}
          {draft.action === "打回返工" && <div className="row">
            <label>P0 数量<Input type="number" min="0" defaultValue="0" name="p0" /></label>
            <label>P1 数量<Input type="number" min="0" defaultValue="0" name="p1" /></label>
          </div>}
        </fieldset>
        <div className="row">
          <Button disabled={saving} onClick={() => { setDraft(undefined); setError(""); }}>返回</Button>
          <Button className="primary" type="submit" disabled={locked || held}>{forms[draft.action]}</Button>
        </div>
      </form> : <fieldset disabled={locked} className="ticket-actions">
        <fieldset disabled={held} className="row flex-wrap">
          {status === "open" && !linked_run_id && (executor || ticket.assignee_kind === "unassigned") &&
            <Button className="primary" onClick={() => write({ method: "ticket.claim", fields: {} })}>认领</Button>}
          {executor && canWork && (status === "claimed" || status === "rework" || (ticket.claimed_by_id && (block_kind === "manual" || block_kind === "failure"))) &&
            <Button className="primary" onClick={() => write({ method: "ticket.start", fields: {} })}>开始</Button>}
          {!ended && begin("评论")}
          {canWork && begin("标记阻塞")}
          {canWork && executor && (status === "in_progress" || status === "rework") && begin("提交验收")}
          {status === "in_review" && inTicketInbox(ticket, local?.node_id) && <>
            <Button className="primary" onClick={() => write({ method: "ticket.review", fields: { verdict: "approved" } })}>验收通过</Button>
            {begin("打回返工")}
          </>}
          {canAssign && begin("指派")}
          {canWork && status !== "blocked" && begin("转单")}
          {!ended && status !== "in_review" && !active_proposal_id && begin("编辑工单")}
          {canWork && !executor && block_kind !== "deps" && <Button onClick={() => write({ method: "ticket.close", fields: {} })}>关闭工单</Button>}
          {!linked_run_id && (status === "done" || block_kind === "manual") &&
            <Button onClick={() => write({ method: "ticket.reopen", fields: {} })}>重开</Button>}
        </fieldset>
        <div className="row flex-wrap">
          {ticket.ticket_depth === 0 && <Button disabled={locked || roomHold || !budget}
            onClick={() => write({ method: "ticket.hold_set", fields: { paused: !paused } })}>{paused ? "恢复" : "暂停"}自动流转</Button>}
          {!ended && <Button className="danger" onClick={() => write({ method: "ticket.cancel", fields: {} })}>取消工单</Button>}
        </div>
      </fieldset>}
      <TicketTimeline ticket={ticket} gateway={gateway} />
    </div>
  </Sheet>;
}
