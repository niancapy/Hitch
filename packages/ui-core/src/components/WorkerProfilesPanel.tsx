import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import type { ProfileFallbackStep, WorkerProfile } from "@hitch/protocol";
import type { Device } from "../Settings";
import { adapterKey } from "../Composer";
import { Badge, Button, Card, Input, Textarea } from "../primitives";
import { field, readTarget, TargetFields } from "./TargetFields";

type Props = {
  profiles: WorkerProfile[];
  nodes: Device[];
  busy: boolean;
  onSave: (profile: WorkerProfile) => Promise<boolean>;
  onDelete: (id: string) => Promise<boolean>;
};

function primary(profile: WorkerProfile): ProfileFallbackStep {
  return { adapter: profile.primary_adapter, node_id: profile.default_node_id,
    model: profile.default_model, effort: profile.default_effort };
}

function ProfileEditor({ profile, nodes, busy, onSave, close }: Pick<Props, "nodes" | "busy" | "onSave"> & {
  profile?: WorkerProfile; close: () => void;
}) {
  const [steps, setSteps] = useState<{ key: number; initial?: ProfileFallbackStep }[]>(
    () => (profile?.fallback_chain ?? []).map((initial, key) => ({ key, initial })));
  const nextKey = useRef(steps.length);
  const [budget, setBudget] = useState(String(profile?.max_turn_budget_usd ?? ""));
  const invalid = budget !== "" && !(Number(budget) > 0 && Number.isFinite(Number(budget)));
  // LAN HTTP pages can use getRandomValues even without a secure context.
  const [id] = useState(() => profile?.profile_id ?? Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, "0")).join(""));

  function move(from: number, to: number) {
    const next = [...steps];
    next.splice(to, 0, ...next.splice(from, 1));
    setSteps(next);
  }

  return <form onSubmit={async event => {
    event.preventDefault();
    if (invalid || busy || !event.currentTarget.checkValidity()) return;
    const data = new FormData(event.currentTarget);
    const target = readTarget(data, "primary");
    if (await onSave({
      profile_id: id, name: field(data, "name"), description: field(data, "description"),
      primary_adapter: target.adapter, default_node_id: target.node_id, default_model: target.model,
      default_effort: target.effort, system_prompt_prefix: String(data.get("prompt")) || null,
      max_turn_budget_usd: budget ? Number(budget) : null, updated_at_ms: Date.now(),
      fallback_chain: steps.map(step => readTarget(data, "step" + step.key)),
    })) close();
  }}>
    <fieldset className="stack" disabled={busy}>
      <div className="fields">
        <label>工种名称<Input required pattern=".*\S.*" name="name" defaultValue={profile?.name} /></label>
        <label>单轮预算上限（USD）<Input type="number" step="any" value={budget} aria-invalid={invalid}
          onChange={e => setBudget(e.target.value)} placeholder="不限" /></label>
      </div>
      {invalid && <p role="alert">单轮预算必须为正数</p>}
      <label>描述<Input name="description" defaultValue={profile?.description} /></label>
      <TargetFields nodes={nodes} prefix="primary" initial={profile && primary(profile)} />
      <label>系统提示词前缀<Textarea name="prompt" defaultValue={profile?.system_prompt_prefix ?? ""} /></label>
      <div className="row"><strong className="grow">降级链</strong>
        <Button onClick={() => setSteps([...steps, { key: nextKey.current++ }])}><Plus />添加备选</Button>
      </div>
      {steps.map(({ key, initial }, i) => <fieldset className="profile-step" key={key} aria-label={"备选 " + (i + 1)}>
        <div className="row">
          <strong className="grow">备选 {i + 1}</strong>
          <Button aria-label="上移" disabled={!i} onClick={() => move(i, i - 1)}><ArrowUp /></Button>
          <Button aria-label="下移" disabled={i === steps.length - 1} onClick={() => move(i, i + 1)}><ArrowDown /></Button>
          <Button aria-label="删除备选" onClick={() => setSteps(steps.filter(step => step.key !== key))}><Trash2 /></Button>
        </div>
        <TargetFields nodes={nodes} prefix={"step" + key} initial={initial} />
      </fieldset>)}
      <div className="row justify-end">
        <Button onClick={close}>取消</Button>
        <Button type="submit" className="primary" disabled={invalid}>保存工种</Button>
      </div>
    </fieldset>
  </form>;
}

export function WorkerProfilesPanel({ profiles, nodes, busy, onSave, onDelete }: Props) {
  const [editing, setEditing] = useState<WorkerProfile | "new">();
  const [deleting, setDeleting] = useState<string>();
  function describe(step: ProfileFallbackStep) {
    const device = nodes.find(n => n.id === step.node_id)?.name ?? step.node_id ?? "跟随当前设备";
    return [adapterKey(step.adapter), device, step.model || "默认模型", step.effort || "默认档位"].join(" · ");
  }
  return <section className="profiles stack">
    <div className="row">
      <h2 className="grow">工种画像</h2>
      <Button disabled={busy || !!editing} onClick={() => { setEditing("new"); setDeleting(undefined); }}>
        <Plus />新建工种
      </Button>
    </div>
    {editing && <Card><ProfileEditor profile={editing === "new" ? undefined : editing}
      nodes={nodes} busy={busy} onSave={onSave} close={() => setEditing(undefined)} /></Card>}
    {!editing && profiles.map(profile => <Card key={profile.profile_id}>
      <div className="row flex-wrap">
        <strong className="grow">{profile.name}</strong>
        <Badge>{profile.max_turn_budget_usd === null ? "单轮不限" : "$" + profile.max_turn_budget_usd + " / 轮"}</Badge>
        {deleting === profile.profile_id ? <>
          <Button disabled={busy} onClick={() => setDeleting(undefined)}>取消</Button>
          <Button className="danger" disabled={busy} onClick={async () => {
            if (await onDelete(profile.profile_id)) setDeleting(undefined);
          }}>确认删除</Button>
        </> : <>
          <Button disabled={busy} onClick={() => { setEditing(profile); setDeleting(undefined); }}>编辑</Button>
          <Button disabled={busy} onClick={() => setDeleting(profile.profile_id)}>删除</Button>
        </>}
      </div>
      {profile.description && <p>{profile.description}</p>}
      <p>{describe(primary(profile))}</p>
      <p className="meta">降级链 · {profile.fallback_chain.map(describe).join(" → ") || "未设置"}</p>
    </Card>)}
  </section>;
}
