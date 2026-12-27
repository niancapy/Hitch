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

export function ProposalCard({ item, onResolve, busy }: Props) {
  const draft = item.kind === "bot_draft_confirm" ? item.draft : undefined;
  const [name, setName] = useState(draft?.name ?? "");
  const [soul, setSoul] = useState(draft?.soul_md ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const disabled = busy || saving || !onResolve;
  const options = item.kind === "decision_gate" ? item.options : undefined;

  async function submit(action: "approve" | "reject") {
    if (disabled || submitting.current) return;
    const params: InboxResolveProposalParams = { proposal_id: item.proposal_id, action };
    if (options) params.option = options[action === "approve" ? 0 : 1];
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
      {draft && <>
        <h2>创建 Bot · {name}</h2>
        <p className="meta">主机 {draft.host_node_id} · 项目 {draft.project_id ?? draft.project_name ?? name}</p>
        {draft.bindings.map(binding => <p key={JSON.stringify([binding.node_id, binding.local_path])}>
          {binding.node_id} · <code>{binding.local_path}</code> · {binding.workspace_strategy ?? "git_worktree"}
        </p>)}
        <p>默认引擎 {draft.default_adapter ? adapterDisplayName(draft.default_adapter) : draft.default_profile}</p>
        <p style={{ whiteSpace: "pre-wrap" }}>{soul.length > 240 ? soul.slice(0, 240) + "…" : soul}</p>
        <details>
          <summary>微调</summary>
          <label>名称<Input value={name} disabled={disabled} onChange={e => setName(e.target.value)} /></label>
          <label>SOUL<Textarea rows={5} value={soul} disabled={disabled} onChange={e => setSoul(e.target.value)} /></label>
          {draft.memory_seed.map((fact, index) => <p key={index} className="meta">{fact}</p>)}
        </details>
      </>}
      {item.kind === "takeover_confirm" && <>
        <h2>{item.bot_id} 接管 {item.plan.project_id}</h2>
        {item.plan.git_remote_normalized && <p className="meta">{item.plan.git_remote_normalized}</p>}
        {item.plan.mounts.map(mount => <div key={JSON.stringify([mount.node_id, mount.local_path])}>
          <p>{mount.node_id} · {mount.local_path} · {mount.strategy_kind}</p>
          {mount.verify_commands.map(command => <code key={command}>{command}</code>)}
        </div>)}
      </>}
      {item.kind === "decision_gate" && <>
        <h2>{item.title}</h2>
        <p className="meta">{item.bot_id}{item.project_id && " · " + item.project_id}</p>
        {item.summary_md && <p style={{ whiteSpace: "pre-wrap" }}>{item.summary_md}</p>}
      </>}
      {error && <p role="alert">{error}</p>}
      <div className="row flex-wrap">
        <Button className="primary" disabled={disabled || !!draft && (!name.trim() || !soul.trim())}
          onClick={() => submit("approve")}>
          <IconCheck size={15} />{saving ? "处理中…" : options?.[0] ?? (draft ? "确认创建" : "确认接管")}
        </Button>
        <Button className="subtle-outline" disabled={disabled} onClick={() => submit("reject")}>
          <IconClose size={15} />{options?.[1] ?? "拒绝"}
        </Button>
      </div>
    </div>
  </Card>;
}
