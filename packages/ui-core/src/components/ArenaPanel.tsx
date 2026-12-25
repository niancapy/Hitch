import { useRef, useState, type ReactNode } from "react";
import type {
  ArenaAdoptParams, ArenaAdoptResult, ArenaCandidate, ArenaCandidateSpec, ArenaCreateParams,
  ArenaDiscardResult, ArenaSession, WorkerProfile,
} from "@hitch/protocol";
import { adapterKey } from "../Composer";
import { IconArena, IconCheck, IconPlus, IconRefresh, IconTrash } from "../icons";
import type { Device } from "../Settings";
import { Badge, Button, Card, Input, Textarea } from "../primitives";
import { field, readTarget, TargetFields } from "./TargetFields";

type Props = {
  nodes: Device[];
  profiles: WorkerProfile[];
  arenas: ArenaSession[];
  busy: boolean;
  onCreate: (params: ArenaCreateParams) => Promise<ArenaSession | undefined>;
  onAdopt: (params: ArenaAdoptParams) => void;
  onDiscard: (id: string) => void;
  results?: Record<string, ArenaAdoptResult | ArenaDiscardResult>;
  renderDiff: (candidate: ArenaCandidate) => ReactNode;
};

function statusBadgeClass(status: string) {
  if (status === "adopted" || status === "completed") return "badge badge-success";
  if (status === "running" || status === "preparing") return "badge badge-accent";
  if (status === "failed") return "badge badge-danger";
  return "badge";
}

function ArenaForm({ nodes, profiles, busy, onCreate, close }: Pick<Props, "nodes" | "profiles" | "busy" | "onCreate"> & {
  close: () => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [manual, setManual] = useState<number[]>([]);
  const next = useRef(0);
  const checked = profiles.filter(p => selected.includes(p.profile_id));
  const count = checked.length + manual.length;
  return <Card>
    <form onSubmit={event => {
      event.preventDefault();
      if (busy || count < 2 || !event.currentTarget.checkValidity()) return;
      const data = new FormData(event.currentTarget);
      const candidates: ArenaCandidateSpec[] = checked.map(({ profile_id }) => ({ profile_id }));
      for (const key of manual) {
        const { adapter, node_id, model, effort } = readTarget(data, "candidate" + key);
        candidates.push({ label: field(data, "label" + key), adapter, node_id: node_id!,
          model: model ?? undefined, effort: effort ?? undefined });
      }
      void onCreate({ title: field(data, "title"), prompt: field(data, "prompt"),
        source_repo_path: field(data, "repo"), base_ref: field(data, "base"), candidates });
    }}>
      <fieldset className="stack" disabled={busy}>
        <div className="fields">
          <label>标题<Input required pattern=".*\S.*" name="title" /></label>
          <label>源仓库路径<Input required pattern=".*\S.*" name="repo" /></label>
          <label>基准引用<Input required pattern=".*\S.*" name="base" defaultValue="HEAD" /></label>
        </div>
        <label>任务提示词<Textarea required rows={3} name="prompt" onChange={event => {
          event.target.setCustomValidity(event.target.value.trim() ? "" : "请填写任务提示词");
        }} /></label>
        <div className="row flex-wrap">
          <h2 className="grow tabular">候选方案 · {count}</h2>
          <Button className="subtle-outline" disabled={!nodes.length} onClick={() => setManual([...manual, next.current++])}>
            <IconPlus size={14} />添加候选
          </Button>
        </div>
        {!!profiles.length && <div className="row flex-wrap">
          {profiles.map(p => <label className="row profile-choice" key={p.profile_id}>
            <Input type="checkbox" checked={selected.includes(p.profile_id)} onChange={e => setSelected(e.target.checked
              ? [...selected, p.profile_id] : selected.filter(id => id !== p.profile_id))} />
            {p.name} · {adapterKey(p.primary_adapter)}
          </label>)}
        </div>}
        {manual.map(key => <div className="arena-manual-entry stack" key={key}>
          <div className="row">
            <label className="grow">候选名称<Input name={"label" + key} required pattern=".*\S.*" /></label>
            <Button aria-label="移除候选" onClick={() => setManual(manual.filter(id => id !== key))}>
              <IconTrash size={14} />
            </Button>
          </div>
          <TargetFields manual nodes={nodes} prefix={"candidate" + key} />
        </div>)}
        <div className="row flex-wrap justify-end">
          {count < 2 && <p className="meta grow">至少选择 2 个候选</p>}
          <Button onClick={close}>取消</Button>
          <Button type="submit" className="primary" disabled={count < 2}>发起比选</Button>
        </div>
      </fieldset>
    </form>
  </Card>;
}

function Comparison({ candidates, renderDiff }: Pick<Props, "renderDiff"> & { candidates: ArenaCandidate[] }) {
  const [pair, setPair] = useState(() => candidates.slice(0, 2).map(c => c.candidate_id));
  const [active, setActive] = useState(0);
  function change(side: number, value: string) {
    setPair(pair.map((id, index) => index === side ? value : id === value ? pair[side]! : id));
    setActive(side);
  }
  return <>
    <div className="compare-controls" data-pair-only={candidates.length === 2}>
      {pair.map((id, side) => <select key={side} aria-label={side ? "右侧候选" : "左侧候选"} value={id}
        onChange={event => change(side, event.target.value)}>
        {candidates.map(c => <option key={c.candidate_id} value={c.candidate_id}>{c.label}</option>)}
      </select>)}
    </div>
    <div className="compare-tabs surface-choice">
      {pair.map((id, side) => <Button key={id} aria-pressed={active === side} onClick={() => setActive(side)}>
        <span className="truncate">{candidates.find(c => c.candidate_id === id)?.label}</span>
      </Button>)}
    </div>
    <div className="comparison">
      {pair.map((id, side) => {
        const candidate = candidates.find(c => c.candidate_id === id)!;
        return <section key={id} aria-label={candidate.label + " Diff"} data-active={side === active}>
          {candidate.status === "preparing" ? <p className="meta">正在准备工作区…</p>
            : candidate.status === "discarded" ? <p className="meta">已放弃</p> : renderDiff(candidate)}
        </section>;
      })}
    </div>
  </>;
}

export function ArenaPanel({ nodes, profiles, arenas, busy, onCreate, onDiscard, onAdopt, renderDiff, results }: Props) {
  const [creating, setCreating] = useState(false);
  const [id, setId] = useState("");
  const arena = arenas.find(a => a.arena_id === id) ?? arenas[0];
  const result = arena && results?.[arena.arena_id];
  const winner = arena?.adopted_candidate_id;
  const remaining = arena?.candidates.flatMap(c => c.worktree_path ? [c.worktree_path] : []) ?? [];
  const discarded = result && "discarded" in result && result.discarded;
  const closed = result || arena?.adopted_candidate_id || arena?.candidates.every(c => c.status === "discarded");

  return <div className="page arena">
    <header className="wb-header row flex-wrap">
      <div className="row grow flex-wrap">
        <span className="wb-header-icon" aria-hidden="true"><IconArena size={18} /></span>
        <h1>多引擎竞技场</h1>
        {arena && <select className="arena-selector" aria-label="竞技场列表" disabled={busy || creating} value={arena.arena_id}
          onChange={e => setId(e.target.value)}>
          {arenas.map(a => <option key={a.arena_id} value={a.arena_id}>{a.title}</option>)}
        </select>}
      </div>
      {!creating && <Button className="primary" disabled={busy} onClick={() => setCreating(true)}>
        <IconPlus size={14} />新建竞技场
      </Button>}
    </header>

    {creating ? <ArenaForm nodes={nodes} profiles={profiles} busy={busy} close={() => setCreating(false)}
      onCreate={async params => {
        const created = await onCreate(params);
        if (created) { setId(created.arena_id); setCreating(false); }
        return created;
      }} /> : !arena ? <div className="wb-empty">
        <IconArena size={24} />
        <p className="meta">暂无竞技场</p>
      </div> : <>
      <div className="arena-summary row flex-wrap">
        <div className="grow stack" style={{ gap: "4px" }}>
          <h2>{arena.prompt}</h2>
          <p className="meta tabular">
            {arena.source_repo_path} · {arena.base_ref} · {arena.candidates.length} 候选方案
          </p>
        </div>
        {!closed && <Button className="danger danger-outline" disabled={busy} onClick={() => onDiscard(arena.arena_id)}>
          <IconTrash size={14} />放弃并清理 Worktree
        </Button>}
      </div>

      {winner && remaining.length > 0 && <div className="cleanup stack">
        <p className="tabular">待清理 Worktree · {remaining.length}</p>
        {remaining.map(path => <code className="block" key={path}>{path}</code>)}
        <Button className="subtle-outline self-start" disabled={busy}
          onClick={() => onAdopt({ arena_id: arena.arena_id, candidate_id: winner })}>
          <IconRefresh size={14} />重试清理剩余 Worktree
        </Button>
      </div>}

      {result && <div role="status" className="cleanup stack">
        <strong className="tabular">
          {"applied_files" in result ? "已采纳 · 已应用 " + result.applied_files.length + " 个文件" : "已放弃"}
        </strong>
        <p className="tabular">已清理 Worktree · {result.cleaned_worktrees.length}</p>
        {result.cleaned_worktrees.map(path => <code className="block" key={path}>{path}</code>)}
      </div>}

      <div className="candidate-grid">
        {arena.candidates.map(c => {
          const status = discarded || (arena.adopted_candidate_id && arena.adopted_candidate_id !== c.candidate_id)
            ? "discarded" : c.status;
          const isRunning = status === "running" || status === "preparing";
          return <article className={"candidate-card" + (status === "adopted" ? " adopted" : "")} key={c.candidate_id}>
            <div className="row flex-wrap">
              {isRunning && <span className="status-dot running" aria-hidden="true" />}
              <strong className="grow">{c.label}</strong>
              <span className={statusBadgeClass(status)}>{status[0]!.toUpperCase() + status.slice(1)}</span>
            </div>
            <p className="meta tabular">
              {nodes.find(n => n.id === c.node_id)?.name ?? c.node_id} · {adapterKey(c.adapter)}
              {c.model && " · " + c.model}{c.effort && " · " + c.effort}
            </p>
            {c.summary && <p className="candidate-summary">{c.summary}</p>}
            {c.error && <p role="alert">{c.error}</p>}
            {!closed && c.status === "completed" && <Button className="primary mt-auto" disabled={busy}
              aria-label={"采纳此方案 " + c.label} onClick={() => onAdopt({ arena_id: arena.arena_id, candidate_id: c.candidate_id })}>
              <IconCheck size={14} />采纳此方案
            </Button>}
          </article>;
        })}
      </div>

      {!closed && arena.candidates.length >= 2 && <Comparison
        key={JSON.stringify([arena.arena_id, ...arena.candidates.map(c => c.candidate_id)])}
        candidates={arena.candidates}
        renderDiff={renderDiff}
      />}
    </>}
  </div>;
}
