import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { Ban, Check, CircleAlert, Clock, MessageCircleQuestion, Play, RefreshCw } from "lucide-react";
import { adapterDisplayName, Button, Input } from "@hitch/ui-core";
import type { BotDetails, BotWorkerRunItem } from "@hitch/protocol";
import type { Gateway } from "./Bots";

const icons = { queued: Clock, running: Play, waiting_reply: MessageCircleQuestion, completed: Check, failed: CircleAlert, cancelled: Ban };

function duration(row: BotWorkerRunItem) {
  const seconds = Math.max(0, Math.round(((row.finished_at_ms ?? row.updated_at_ms) - row.created_at_ms) / 1000));
  return (seconds >= 60 ? Math.floor(seconds / 60) + " 分 " : "") + seconds % 60 + " 秒";
}

export function BotWorkers({ gateway, bot, online, setWorker, onSelect }: {
  setWorker: Dispatch<SetStateAction<BotWorkerRunItem | undefined>>;
  gateway: Gateway; bot: BotDetails; online: boolean; onSelect: () => void;
}) {
  const [rows, setRows] = useState<BotWorkerRunItem[]>([]);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  const { client, reconnectEpoch } = gateway;
  useEffect(() => {
    if (!online) return;
    let live = true;
    setError("");
    client.botWorkerRunsList({ bot_id: bot.bot_id, limit: 200 }).then(result => {
      if (result.bot_id !== bot.bot_id || result.host_node_id !== bot.host_node_id) throw new Error("任务宿主不匹配");
      if (!live) return;
      setRows(result.runs);
      setWorker(current => current && (result.runs.find(run => run.run_id === current.run_id) ?? current));
    }).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [bot.bot_id, bot.host_node_id, client, online, reconnectEpoch, version, setWorker]);
  function select(run?: BotWorkerRunItem) {
    setWorker(run);
    onSelect();
  }
  return <div className="inspector-group">
    <div className="row">
      <Input type="search" aria-label="搜索聊天和工作者" placeholder="搜索聊天和工作者" value={query} onChange={e => setQuery(e.target.value)} />
      <Button aria-label="刷新任务会话" disabled={!online} onClick={() => setVersion(n => n + 1)}><RefreshCw size={14} /></Button>
    </div>
    {!online ? <p>宿主离线</p> : error && <p role="alert">{error}</p>}
    <details open>
      <summary>Home Chat · {rows.length}</summary>
      <div className="inspector-list">
        <Button onClick={() => select()}>返回主聊天</Button>
        {rows.filter(row => [row.title, row.node_id, row.report?.summary].join(" ").toLowerCase().includes(query.trim().toLowerCase())).map(row => {
          const Status = icons[row.status];
          return <button className="worker-link" type="button" key={row.run_id} onClick={() => select(row)} disabled={!online}>
            <Status size={14} aria-label={row.status} />
            <span className="truncate">{row.title || row.thread_id}</span><small>{duration(row)}</small>
            <small className="truncate">{row.node_id} · {row.pending_question?.prompt || row.report?.summary || row.status}</small>
          </button>;
        })}
        {rows.length === 200 && <small>仅显示最近 200 条任务</small>}
      </div>
    </details>
  </div>;
}

export function WorkerReport({ run }: { run: BotWorkerRunItem }) {
  const { report, pending_question } = run;
  return <section className="worker-report" aria-label="交付报告">
    <h2>交付报告 · {run.title}</h2>
    <p>{run.status} · {run.node_id} · {adapterDisplayName(run.adapter)} · {duration(run)}</p>
    <p>{run.workspace_path}</p>
    {pending_question && <p>{pending_question.prompt}</p>}
    {report ? <>
      <p>{report.executed_node_id} · {adapterDisplayName(report.executed_adapter)}
        {report.fallback_used && " · 已回退"} · {report.status}</p>
      <p>{report.summary}</p>
      {report.truncated && <p>报告已截断</p>}
      {report.pending_question && <p>{report.pending_question.prompt}</p>}
      {report.error_summary && <p>{report.error_summary}</p>}
      <p>{report.diff_stats}</p>
      {report.changed_files.map(file => <div key={file}>{file}</div>)}
    </> : <p>暂无交付报告</p>}
  </section>;
}
