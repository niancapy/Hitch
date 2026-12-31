import { useRef, useState } from "react";
import type { ProfileFallbackStep, WorkerProfile } from "@hitch/protocol";
import { adapterDisplayName } from "../adapter";
import { IconArrowDown, IconArrowUp, IconLayers, IconPlus, IconTrash } from "../icons";
import type { Device } from "../Settings";
import { Badge, Button, Card, Input, Textarea } from "../primitives";
import { field, readTarget, TargetFields, type TargetSources } from "./TargetFields";

type Props = TargetSources & {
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

function ProfileEditor({ profile, nodes, busy, onSave, close, ...models }: TargetSources & Pick<Props, "nodes" | "busy" | "onSave"> & {
  profile?: WorkerProfile; close: () => void;
}) {
  const [steps, setSteps] = useState<{ key: number; initial?: ProfileFallbackStep }[]>(
    () => (profile?.fallback_chain ?? []).map((initial, key) => ({ key, initial })));
  const nextKey = useRef(steps.length);
  const [primaryNode, setPrimaryNode] = useState(profile?.default_node_id ?? "");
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
      <TargetFields {...models} nodes={nodes} prefix="primary" initial={profile && primary(profile)} onNodeChange={setPrimaryNode} />
      <label>系统提示词前缀<Textarea name="prompt" defaultValue={profile?.system_prompt_prefix ?? ""} /></label>
      <div className="row"><strong className="grow">降级链</strong>
        <Button className="subtle-outline" onClick={() => setSteps([...steps, { key: nextKey.current++ }])}>
          <IconPlus size={14} />添加备选
        </Button>
      </div>
      {steps.map(({ key, initial }, i) => <fieldset className="profile-step" key={key} aria-label={"备选 " + (i + 1)}>
        <div className="row">
          <strong className="grow tabular">备选 {i + 1}</strong>
          <Button aria-label="上移" disabled={!i} onClick={() => move(i, i - 1)}><IconArrowUp size={13.5} /></Button>
          <Button aria-label="下移" disabled={i === steps.length - 1} onClick={() => move(i, i + 1)}><IconArrowDown size={13.5} /></Button>
          <Button aria-label="删除备选" onClick={() => setSteps(steps.filter(step => step.key !== key))}><IconTrash size={13.5} /></Button>
        </div>
        <TargetFields {...models} currentNodeId={primaryNode || models.currentNodeId}
          nodes={nodes} prefix={"step" + key} initial={initial} />
      </fieldset>)}
      <div className="row justify-end">
        <Button onClick={close}>取消</Button>
        <Button type="submit" className="primary" disabled={invalid}>保存工种</Button>
      </div>
    </fieldset>
  </form>;
}

export function WorkerProfilesPanel({ profiles, nodes, busy, onSave, onDelete, ...models }: Props) {
  const [editing, setEditing] = useState<WorkerProfile | "new">();
  const [deleting, setDeleting] = useState<string>();
  function describe(step: ProfileFallbackStep) {
    const device = nodes.find(n => n.id === step.node_id)?.name ?? step.node_id ?? "跟随当前设备";
    return [adapterDisplayName(step.adapter), device, step.model || "默认模型", step.effort || "默认档位"].join(" · ");
  }
  return <section className="profiles stack">
    <div className="row flex-wrap">
      <IconLayers size={16} />
      <h2 className="grow">工种画像</h2>
      <Button className="subtle-outline" disabled={busy || !!editing} onClick={() => { setEditing("new"); setDeleting(undefined); }}>
        <IconPlus size={14} />新建工种
      </Button>
    </div>
    {editing && <Card><ProfileEditor {...models} profile={editing === "new" ? undefined : editing}
      nodes={nodes} busy={busy} onSave={onSave} close={() => setEditing(undefined)} /></Card>}
    {!editing && !profiles.length && <p className="meta">暂无工种画像，可点击“新建工种”配置模型与降级链。</p>}
    {!editing && profiles.map(profile => <Card key={profile.profile_id}>
      <div className="row flex-wrap">
        <strong className="grow">{profile.name}</strong>
        <Badge>{profile.max_turn_budget_usd === null ? "单轮不限" : "$" + profile.max_turn_budget_usd + " / 轮"}</Badge>
        {deleting === profile.profile_id ? <>
          <Button disabled={busy} onClick={() => setDeleting(undefined)}>取消</Button>
          <Button className="danger danger-outline" disabled={busy} onClick={async () => {
            if (await onDelete(profile.profile_id)) setDeleting(undefined);
          }}>确认删除</Button>
        </> : <>
          <Button className="subtle-outline" disabled={busy} onClick={() => { setEditing(profile); setDeleting(undefined); }}>编辑</Button>
          <Button disabled={busy} onClick={() => setDeleting(profile.profile_id)}>删除</Button>
        </>}
      </div>
      {profile.description && <p className="meta">{profile.description}</p>}
      <p className="tabular">{describe(primary(profile))}</p>
      <p className="meta tabular">降级链 · {profile.fallback_chain.map(describe).join(" → ") || "未设置"}</p>
    </Card>)}
  </section>;
}
