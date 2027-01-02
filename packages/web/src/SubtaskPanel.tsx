import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  HitchRpcClient, OrchestratorSnapshot, WorkerDelivery, WorkerGate, WorkerGateDecision,
} from "@hitch/protocol";
import {
  adapterDisplayName, Badge, Button, type Device, IconChevronDown, IconChevronRight, IconGitBranch, Textarea,
} from "@hitch/ui-core";

function failure(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (code === 409) return "请求已过期、内容已变更或已被处理，请核对最新状态。";
  if (code === 403) return "权限不足或已撤销，请检查设备和挂载授权。";
  if (code === -32601) return "宿主不支持子任务面板，请升级后重试。";
  if (code === 404 || code === 408 || (error instanceof Error && /disconnect|timeout|offline/i.test(error.message))) {
    return "设备离线或连接超时，结果未确认。";
  }
  return "未能确认子任务状态，请重新同步。";
}

function DecisionGate({ gate, device, disabled, resolve }: {
  gate: WorkerGate;
  device: string;
  disabled: boolean;
  resolve: (decision: WorkerGateDecision, reply?: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const permission = gate.kind === "permission";
  const label = permission ? "权限审批" : "业务提问";
  const locked = disabled || submitted;
  const tooLong = new TextEncoder().encode(draft).length > 8192;
  async function submit(decision: WorkerGateDecision) {
    setSubmitted(true);
    if (!await resolve(decision, decision === "reply" ? draft : undefined)) setSubmitted(false);
  }

  return <section className="decision-gate" aria-label={label}>
    <div><strong>{label}</strong> · {device} · {adapterDisplayName(gate.adapter)}</div>
    <p>{gate.summary}</p>
    <div>动作 · {gate.action}</div>
    <div>影响范围 · {gate.impact || "未说明"}</div>
    {permission ? <>
      <details>
        <summary>理由草稿（仅本卡可见，不随审批发送）</summary>
        <Textarea aria-label="理由草稿" rows={2} value={draft} disabled={submitted} onChange={e => setDraft(e.target.value)} />
      </details>
      <div className="row flex-wrap">
        {gate.options.includes("reject_once") &&
          <Button className="subtle-outline" disabled={locked} onClick={() => submit("reject_once")}>拒绝本次</Button>}
        {gate.options.includes("allow_once") &&
          <Button className="primary" disabled={locked} onClick={() => submit("allow_once")}>允许本次</Button>}
      </div>
    </> : <>
      {gate.options.length ? gate.options.map((option, i) => <label className="row" key={i}>
        <input type="radio" name={gate.content_id} checked={draft === option} disabled={submitted}
          onChange={() => setDraft(option)} />{option}
      </label>) : <Textarea aria-label="答复" rows={2} value={draft} disabled={submitted} onChange={e => setDraft(e.target.value)} />}
      {tooLong && <span>答复不能超过 8192 字节</span>}
      <Button className="primary" disabled={locked || !draft.trim() || tooLong} onClick={() => submit("reply")}>提交答复</Button>
    </>}
    {submitted && <span role="status">等待宿主同步</span>}
  </section>;
}

function Delivery({ value, device }: { value: WorkerDelivery; device: string }) {
  const { artifact, omitted } = value;
  return <div className="subtask-delivery">
    <div>{device} · 挂载 {value.mount_id} · 分支 {value.branch}</div>
    <div>工作树 {value.worktree_path_ref} · {value.retained ? "已保留" : "未保留"}</div>
    {value.baseline_sha && <div>基线 {value.baseline_sha}</div>}
    {value.commit_sha && <div>提交 {value.commit_sha}</div>}
    {artifact && <div>产物 {artifact.file_name} · {artifact.artifact_id} · {artifact.byte_size} B</div>}
    {artifact && <div>{value.verified ? "校验通过" : "尚未通过校验"}</div>}
    {omitted.length > 0 && <details>
      <summary>未包含 {omitted.length} 个文件</summary>
      {omitted.map(({ path, reason }, i) => <div key={i}>{path} · {reason}</div>)}
    </details>}
  </div>;
}

export function SubtaskPanel({ client, parentId, host, remote, nodes, ready, epoch, onOpenDevice, onWaiting,
  onPendingChange, onWriteError, linked }: {
  client: HitchRpcClient;
  parentId: string;
  host: string;
  remote: boolean;
  nodes: Device[];
  ready: boolean;
  epoch: number;
  onOpenDevice?: (id: string) => void;
  onWaiting?: (count: number) => void;
  onPendingChange?: (pending: boolean) => void;
  onWriteError?: (message: string) => void;
  linked?: { run: string; view?: "WorkerRun" | "Delivery" | "Artifact" };
}) {
  const [snapshot, setSnapshot] = useState<OrchestratorSnapshot>();
  const [expanded, setExpanded] = useState<boolean | undefined>(linked ? true : undefined);
  const [readError, setReadError] = useState("");
  const [feedback, setFeedback] = useState<{ message: string; gate?: string }>();
  const tasks = snapshot?.tasks.filter(t => !linked || t.run_id === linked.run) ?? [];
  const pendingGate = linked && tasks[0]?.pending_gate;
  const gateKey = pendingGate ? JSON.stringify([pendingGate.run_id, pendingGate.request_id, pendingGate.content_id]) : undefined;
  const writeError = feedback?.gate === gateKey ? feedback?.message : "";
  const [synced, setSynced] = useState(false);
  const [pending, setPending] = useState<string[]>([]);
  const sequence = useRef(0);
  const connection = useRef(0);
  const panel = useRef<HTMLElement>(null);
  const retry = useRef<number>(undefined);
  const hostOnline = nodes.some(node => node.id === host && node.online);
  const device = (id: string) => nodes.find(node => node.id === id)?.name ?? id;

  useLayoutEffect(() => {
    if (panel.current && (!ready || readError || writeError)) panel.current.scrollTop = 0;
  }, [ready, readError, writeError]);

  const refresh = useCallback(async function reconcile(background = false) {
    window.clearTimeout(retry.current);
    const request = ++sequence.current;
    if (!background) setSynced(false);
    try {
      const data = await client.orchestratorTasksList({ parent_thread_id: parentId, target_node_id: host });
      if (request !== sequence.current) return;
      if (data.parent_thread_id !== parentId || data.tasks.some(task => task.parent_thread_id !== parentId) ||
          data.runs.some(run => run.parent_thread_id !== parentId)) {
        throw new Error("Parent mismatch");
      }
      setSnapshot(data);
      setReadError("");
      setSynced(true);
    } catch (error) {
      if (request !== sequence.current) return;
      setSynced(false);
      setReadError(failure(error));
      if (error instanceof Error && "code" in error && (error.code === 403 || error.code === -32601)) {
        setSnapshot(undefined);
        return;
      }
    }
    // Mesh can lose the last hint without closing the local socket. Match remote chat replay's 15 s interval.
    if (remote) retry.current = window.setTimeout(() => void reconcile(true), 15_000);
  }, [client, host, parentId, remote]);

  useEffect(() => {
    if (!ready) {
      setSynced(false);
      return;
    }
    const unsubscribe = client.onOrchestratorUpdated(event => {
      if (event.parent_thread_id === parentId && event.origin_node_id === host) void refresh();
    });
    void refresh();
    return () => {
      unsubscribe();
      window.clearTimeout(retry.current);
      sequence.current++;
      connection.current++;
    };
  }, [client, epoch, host, hostOnline, parentId, ready, refresh]);

  const hold = snapshot?.hold ?? false;
  const waiting = tasks.filter(task => task.pending_gate).length;
  useLayoutEffect(() => {
    onWaiting?.(waiting);
    return () => onWaiting?.(0);
  }, [waiting, onWaiting]);
  if (!tasks.length && !readError && !writeError && (!hold || linked)) {
    return linked?.view && linked.view !== "Artifact" ? <p>暂无关联运行记录 · {linked.run}</p> : null;
  }

  const scope = { parent_thread_id: parentId, target_node_id: host };
  const locked = !ready || !synced;
  const runs = new Map(snapshot?.runs.map(run => [run.run_id, run]));

  async function submit(key: string, action: () => Promise<boolean>) {
    if (locked || pending.includes(key)) return false;
    const current = connection.current;
    onPendingChange?.(true);
    setPending(keys => [...keys, key]);
    setFeedback(undefined);
    try {
      if (!await action()) throw new Error("Unconfirmed");
      return true;
    } catch (error) {
      if (current === connection.current) setFeedback({ message: failure(error), gate: gateKey });
      else onWriteError?.(failure(error));
      return false;
    } finally {
      onPendingChange?.(false);
      setPending(keys => keys.filter(item => item !== key));
      if (current === connection.current && client.state === "connected") void refresh();
    }
  }

  return <section ref={panel} className="subtask-panel" aria-label="子任务">
    {!linked && <div className="subtask-head row">
      <Button aria-expanded={!!expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
        子任务 {snapshot ? tasks.length : "未同步"}{hold && " · 已急停"}
        {waiting > 0 && <span aria-live="polite"><Badge>{waiting} 待决策</Badge></span>}
      </Button>
      {(tasks.length > 0 || hold) && <Button disabled={locked || pending.includes("hold")}
        onClick={() => submit("hold", async () => {
          const result = await client.orchestratorHoldSet({ ...scope, hold: !hold });
          return result.parent_thread_id === parentId && result.hold === !hold;
        })}>{hold ? "恢复" : "急停"}</Button>}
    </div>}
    {!ready && <p role="status">宿主离线或正在重连，操作已锁定。</p>}
    {(writeError || readError) && <div role="alert">
      {writeError}{readError !== writeError && readError}
      <Button disabled={!ready} onClick={() => { setFeedback(undefined); void refresh(); }}>重新同步</Button>
    </div>}
    {expanded !== undefined && <div hidden={!expanded} className="subtask-list">
      {hold && <p>已急停 · 暂停自动派发和唤醒，仍可接收回执和取消任务。</p>}
      {tasks.toSorted((a, b) => Number(!!b.pending_gate) - Number(!!a.pending_gate)).map(task => {
        const { task_id, dispatch_id, run_id, pending_gate: gate, delivery, reachability } = task;
        const run = runs.get(run_id);
        const report = run?.report;
        const summary = task.summary || report?.summary;
        const executor = nodes.find(node => node.id === task.node_id);
        // hosts.list describes the controller's links. The parent owns cancellation and execution reachability.
        const disabled = locked || pending.includes(dispatch_id) || reachability !== "reachable";
        const active = ["blocked", "ready", "dispatched"].includes(task.status) && !task.circuit_broken;
        return <article key={dispatch_id} aria-label={task_id} className="subtask-row">
          {(!linked || linked.view === "WorkerRun") && <><div className="row flex-wrap">
            <strong>{task_id}</strong>
            <span>{device(task.node_id)} · {adapterDisplayName(task.adapter)} · 模型未上报</span>
            {!linked && active && <Button aria-label={"取消 " + task_id} disabled={disabled}
              onClick={() => submit(dispatch_id, async () =>
                (await client.orchestratorTaskCancel({ ...scope, dispatch_id, run_id })).cancelled)}>取消</Button>}
          </div>
          <div>任务 {task.status}{task.circuit_broken && " · 已熔断 circuit_broken"} · Run {run?.status ?? "未上报"}
            {" · "}{reachability}</div>
          {reachability === "unverifiable" && <strong>无法核实 · 请等待原设备确认，禁止重派</strong>}
          {reachability === "unreachable" && <strong>执行设备离线，无法取消或答复</strong>}
          {task.reason && <p>{task.reason}</p>}
          <div>依赖 · {task.deps.join("、") || "无"}</div></>}
          {gate && <DecisionGate key={JSON.stringify([gate.run_id, gate.request_id, gate.content_id])}
            gate={gate} device={device(gate.node_id)}
            disabled={disabled || task.status !== "dispatched" || gate.dispatch_id !== dispatch_id ||
              gate.run_id !== run_id || gate.node_id !== task.node_id}
            resolve={(decision, reply) => submit(gateKey ?? dispatch_id, async () =>
              (await client.orchestratorGateResolve({
                ...scope, dispatch_id, run_id, request_id: gate.request_id, content_id: gate.content_id, decision, reply,
              })).resolved)} />}
          {task.last_answer && <p>上次答复 · {task.last_answer}</p>}
          {(!linked || linked.view === "Delivery") && <><div>交付 · {task.delivery_mode}</div>
          {delivery && <Delivery value={delivery} device={device(delivery.exec_node_id)} />}
          </>}
          {(!linked || linked.view === "WorkerRun") && <details open={linked ? true : undefined} className="subtask-details">
            <summary><IconGitBranch size={13} /> {device(task.node_id)} · 运行详情
              {summary && <span>{summary}</span>}
            </summary>
            <div>Run {run_id} · 第 {task.attempt} 次派发</div>
            {executor && onOpenDevice && <Button disabled={locked || !executor.online || reachability !== "reachable"}
              onClick={() => onOpenDevice(executor.id)}>查看设备 {executor.name}</Button>}
            {task.target_mount_id && <div>挂载 {task.target_mount_id}</div>}
            <p>{summary || "暂无摘要"}{report?.truncated && " · 已截断"}</p>
            {report?.error_summary && <p>{report.error_summary}</p>}
            {report?.diff_stats && <p>{report.diff_stats}</p>}
            {report?.changed_files.map(path => <div key={path}>{path}</div>)}
            {task.previous_deliveries.map(old => <div key={old.run_id}>
              <div>历史交付 · {old.run_id}</div>
              <Delivery value={old} device={device(old.exec_node_id)} />
            </div>)}
          </details>}
        </article>;
      })}
    </div>}
  </section>;
}
