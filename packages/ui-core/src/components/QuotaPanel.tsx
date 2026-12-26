import type { AdapterKind, NodeQuotaSummary } from "@hitch/protocol";
import { adapterDisplayName, adapterKey, adapterSlotDisplayName } from "../adapter";
import { IconAlertTriangle, IconClock, IconCoins } from "../icons";
import { Badge, Button, Card } from "../primitives";

export function QuotaPanel({ quota, busy, onClear }: {
  quota: NodeQuotaSummary; busy: boolean; onClear: (adapter: AdapterKind) => void;
}) {
  const { budget, cooldowns } = quota;
  const { today_spent_usd: spent, daily_cap_usd: cap } = budget;
  const pct = cap > 0 ? Math.min(100, Math.round((spent / cap) * 100)) : 0;
  const nearBudget = cap > 0 && !budget.budget_reached && pct >= 80;
  const progressClass = budget.budget_reached || (cap > 0 && pct >= 100)
    ? "over-budget"
    : nearBudget ? "near-budget" : "";

  return <div className="quota">
    <Card>
      <div className="row flex-wrap">
        <IconCoins size={15} />
        <h2 className="grow">每日 API 花费</h2>
        {budget.budget_reached && <span className="warning"><Badge><IconAlertTriangle size={12} />已达预算上限</Badge></span>}
        {nearBudget && <span className="badge badge-warn">预警 {pct}%</span>}
        <strong className="tabular">${spent} / {cap > 0 ? "$" + cap : "未设硬顶"}</strong>
      </div>
      {cap > 0 && <progress className={progressClass} aria-label="每日 API 花费" max={cap} value={Math.min(cap, spent)} />}
      {!!budget.entries.length && <details key={String(budget.budget_reached)} open={budget.budget_reached}>
        <summary className="tabular">{budget.utc_date} UTC · 用量明细</summary>
        {budget.entries.map(entry => <div className="row flex-wrap usage" key={JSON.stringify([entry.adapter_slot, entry.provider_name])}>
          <span className="grow">{adapterSlotDisplayName(entry.adapter_slot)} · {entry.provider_name}</span>
          <span className="meta tabular">输入 {entry.input_tokens} · 输出 {entry.output_tokens} Tokens</span>
          <strong className="tabular">${entry.est_cost_usd}</strong>
        </div>)}
      </details>}
      <div className="row"><IconClock size={14} /><strong className="grow">引擎冷却</strong>
        {!cooldowns.length && <span className="meta">无活跃冷却</span>}
      </div>
      {cooldowns.map(({ adapter, reason, reset_at_ms }) => <div key={adapterKey(adapter)} className="row flex-wrap usage">
        <div className="grow">
          <span className="warning"><Badge>{adapterDisplayName(adapter)}</Badge></span> {reason}
          <p className="meta tabular">预计恢复 · {new Date(reset_at_ms).toLocaleString()}</p>
        </div>
        <Button className="subtle-outline" disabled={busy} onClick={() => onClear(adapter)}>解除冷却</Button>
      </div>)}
    </Card>
  </div>;
}
