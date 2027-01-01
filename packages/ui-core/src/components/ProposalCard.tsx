import { useRef, useState } from "react";
import type { BotDraftOverrides, InboxItem, InboxResolveProposalParams } from "@hitch/protocol";
import { adapterDisplayName } from "../adapter";
import { IconCheck, IconClose } from "../icons";
import { Button, Card, Input, Textarea } from "../primitives";

export type ProposalItem = Extract<InboxItem, { proposal_id: string }>;
export type ResolveProposal = (params: InboxResolveProposalParams) => void | Promise<unknown>;

type Props = {
  item: ProposalItem;
  onResolve?: ResolveProposal;
  busy?: boolean;
};

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

function strings(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  return Array.isArray(value) && value.every(entry => typeof entry === "string") ? value : undefined;
}

export function ProposalCard({ item, onResolve, busy }: Props) {
  const draft = item.kind === "bot_draft_confirm" ? item.draft : undefined;
  const bindings = Array.isArray(draft?.bindings) ? draft.bindings : [];
  const plan = item.kind === "takeover_confirm" ? item.plan : undefined;
  const mounts = Array.isArray(plan?.mounts) ? plan.mounts : [];
  const options = item.kind === "decision_gate" ? strings(item.options) ?? [] : [];
  const memory = strings(draft?.memory_seed);
  const visible = strings(draft?.visible_nodes);
  const [name, setName] = useState(text(draft?.name));
  const [soul, setSoul] = useState(text(draft?.soul_md));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const disabled = busy || saving || !onResolve || !text(item.proposal_id).trim();
  const complete = item.kind === "bot_draft_confirm"
    ? text(draft?.name).trim() && text(draft?.soul_md).trim() && text(draft?.host_node_id).trim()
      && text(draft?.default_profile).trim() && memory && visible && bindings.length > 0
      && bindings.every(row => text(row?.node_id).trim() && text(row?.local_path).trim())
    : item.kind === "takeover_confirm"
      ? text(plan?.project_id).trim() && text(item.bot_id).trim() && mounts.length > 0
        && mounts.every(row => text(row?.node_id).trim() && text(row?.local_path).trim()
          && text(row?.strategy_kind).trim() && strings(row?.verify_commands))
      : text(item.title).trim() && options[0]?.trim() && options[1]?.trim();
  const approveLabel = item.kind === "bot_draft_confirm" ? "确认创建"
    : item.kind === "takeover_confirm" ? "确认接管" : options[0] || "确认";

  async function submit(action: "approve" | "reject") {
    if (disabled || submitting.current) return;
    const params: InboxResolveProposalParams = { proposal_id: item.proposal_id, action };
    if (options.length >= 2) params.option = options[action === "approve" ? 0 : 1];
    if (draft && action === "approve") {
      const overrides: BotDraftOverrides = {};
      if (name !== draft.name) overrides.name = name;
      if (soul !== draft.soul_md) overrides.soul_md = soul;
      if (Object.keys(overrides).length) params.overrides = overrides;
    }
    submitting.current = true;
    setSaving(true);
    setError("");
    try {
      await onResolve(params);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  return <Card>
    <div aria-busy={saving} style={{ overflowWrap: "anywhere" }}>
      {!complete && <p role="alert">提案信息不完整，请重新发起提案。</p>}
      {complete && draft && <>
        <h2>创建 Bot · {name}</h2>
        <p className="meta">主机 {draft.host_node_id} · 项目 {text(draft.project_id) || text(draft.project_name) || name}</p>
        {visible?.length ? <p>可见设备 · {visible.join("、")}</p> : null}
        {bindings.map(binding => <p key={JSON.stringify([binding.node_id, binding.local_path])}>
          {binding.node_id} · <code>{binding.local_path}</code> · {text(binding.workspace_strategy) || "git_worktree"}
        </p>)}
        <p>默认引擎 {draft.default_adapter ? text(adapterDisplayName(draft.default_adapter)) : draft.default_profile}</p>
        {text(draft.default_model) && <p>模型 · {text(draft.default_model)}</p>}
        {text(draft.default_effort) && <p>推理档位 · {text(draft.default_effort)}</p>}
        <p style={{ whiteSpace: "pre-wrap" }}>{soul.length > 240 ? soul.slice(0, 240) + "…" : soul}</p>
        <details>
          <summary>微调</summary>
          <label>名称<Input value={name} disabled={disabled} onChange={e => setName(e.target.value)} /></label>
          <label>SOUL<Textarea rows={5} value={soul} disabled={disabled} onChange={e => setSoul(e.target.value)} /></label>
          {memory?.map((fact, index) => <p key={index} className="meta">{fact}</p>)}
        </details>
      </>}
      {complete && plan && item.kind === "takeover_confirm" && <>
        <h2>{text(item.proposal_id).startsWith("mount:")
          ? <>设备 {item.bot_id} 请求挂载到 {plan.project_id}</>
          : <>{item.bot_id} 接管 {plan.project_id}</>}</h2>
        {text(plan.git_remote_normalized) && <p className="meta">{plan.git_remote_normalized}</p>}
        {mounts.map(mount => <div key={JSON.stringify([mount.node_id, mount.local_path])}>
          <p>{mount.node_id} · {mount.local_path} · {mount.strategy_kind}</p>
          {strings(mount.verify_commands)?.map(command => <code key={command}>{command}</code>)}
        </div>)}
      </>}
      {complete && item.kind === "decision_gate" && <>
        <h2>{item.title}</h2>
        <p className="meta">{text(item.bot_id)}{text(item.project_id) && " · " + item.project_id}</p>
        {text(item.summary_md) && <p style={{ whiteSpace: "pre-wrap" }}>{item.summary_md}</p>}
      </>}
      {error && <p role="alert">{error}</p>}
      <div className="row flex-wrap">
        <Button className="primary" disabled={disabled || !complete || !!draft && (!name.trim() || !soul.trim())}
          onClick={() => submit("approve")}>
          <IconCheck size={15} />{saving ? "处理中…" : approveLabel}
        </Button>
        <Button className="subtle-outline" disabled={disabled} onClick={() => submit("reject")}>
          <IconClose size={15} />{options[1] || "拒绝"}
        </Button>
      </div>
    </div>
  </Card>;
}
