import { useEffect, useState } from "react";
import type { AdapterKind, MeshResourceDashboard } from "@hitch/protocol";
import { adapterDisplayName, adapterKey, adapterSlotDisplayName } from "../adapter";
import {
  IconAlertTriangle, IconCheckCircle, IconClock, IconCoins, IconRefresh, IconServer,
  IconSettings, IconShieldAlert,
} from "../icons";
import { Badge, Button, Input } from "../primitives";

export type ResourceDashboardPanelProps = {
  dashboard?: MeshResourceDashboard;
  loading: boolean;
  busy?: boolean;
  error?: string;
  onLoad: (utcDate?: string) => Promise<void> | void;
  onClearCooldown?: (nodeId: string, adapter: AdapterKind) => Promise<void> | void;
  onManageNode?: (nodeId: string) => void;
};

function formatUsd(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "0.00";
  if (value > 0 && value < 0.01) return value.toFixed(4);
  return value.toFixed(2);
}

function formatCooldownMs(ms: number | null | undefined) {
  if (ms === null || ms === undefined || ms <= 0) return "即将恢复";
  const totalSec = Math.ceil(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export function ResourceDashboardPanel({
  dashboard, loading, busy = false, error, onLoad, onClearCooldown, onManageNode,
}: ResourceDashboardPanelProps) {
  const [utcDate, setUtcDate] = useState(dashboard?.utc_date ?? "");
  const disabled = loading || busy;

  useEffect(() => {
    if (dashboard?.utc_date && !utcDate) setUtcDate(dashboard.utc_date);
  }, [dashboard?.utc_date]);

  const totalThreads = dashboard?.nodes.reduce((sum, node) => sum + node.workload.active_threads, 0) ?? 0;
  const totalWorkers = dashboard?.nodes.reduce((sum, node) => sum + node.workload.running_workers, 0) ?? 0;
  const totalOpenIssues = dashboard?.nodes.reduce((sum, node) => sum + node.workload.open_issues, 0) ?? 0;

  return <section className="stack" aria-label="全网资源与配额仪表盘">
    <div className="wb-panel">
      <form className="row flex-wrap" onSubmit={event => {
        event.preventDefault();
        if (disabled) return;
        void onLoad(utcDate.trim() || undefined);
      }}>
        <div className="row grow flex-wrap">
          <span className="wb-header-icon" aria-hidden="true"><IconCoins size={16} /></span>
          <h2>全网每日资源与配额仪表盘</h2>
          {dashboard && <Badge>{dashboard.utc_date} UTC</Badge>}
        </div>
        <label className="obs-date-label">UTC 日期
          <Input type="date" aria-label="UTC 日期" value={utcDate} disabled={disabled}
            onChange={e => setUtcDate(e.target.value)} />
        </label>
        <Button type="submit" className="primary" disabled={disabled}>查询日期</Button>
        <Button className="subtle-outline" disabled={disabled} onClick={() => void onLoad(utcDate.trim() || undefined)}>
          <IconRefresh size={14} />刷新
        </Button>
      </form>
    </div>

    {error && <div role="alert">{error}</div>}
    {loading && !dashboard && <p className="meta" role="status">正在汇总全网节点资源与配额…</p>}

    {dashboard && <>
      <div className="obs-kpi-strip" role="region" aria-label="全网概览指标">
        <article className="obs-kpi-cell">
          <span className="meta">全网当日总花费</span>
          <strong className="obs-kpi-value accent tabular">${formatUsd(dashboard.total_spent_usd)}</strong>
          <span className="meta tabular">{dashboard.utc_date} UTC</span>
        </article>
        <article className="obs-kpi-cell">
          <span className="meta">在线 / 总节点</span>
          <strong className={"obs-kpi-value tabular " + (dashboard.online_nodes === dashboard.total_nodes ? "success" : "")}>
            {dashboard.online_nodes} / {dashboard.total_nodes}
          </strong>
          <span className="meta">Mesh 节点状态</span>
        </article>
        <article className="obs-kpi-cell">
          <span className="meta">告警槽位</span>
          <strong className={"obs-kpi-value tabular " + (dashboard.alert_slots.length > 0 ? "danger" : "success")}>
            {dashboard.alert_slots.length}
          </strong>
          <span className="meta">冷却 / 预算超限汇总</span>
        </article>
        <article className="obs-kpi-cell">
          <span className="meta">全网实时负载</span>
          <strong className="obs-kpi-value tabular">{totalWorkers} Worker</strong>
          <span className="meta tabular">活跃线程 {totalThreads} · 开放卡片 {totalOpenIssues}</span>
        </article>
      </div>

      <section className="wb-panel stack" aria-label="告警槽位汇总">
        <div className="row flex-wrap">
          <IconShieldAlert size={15} />
          <h3 className="grow tabular">告警槽位汇总（{dashboard.alert_slots.length}）</h3>
        </div>
        {!dashboard.alert_slots.length ? (
          <p className="meta row"><IconCheckCircle size={14} />全网所有槽位健康，暂无冷却或日预算超限告警。</p>
        ) : <div className="obs-alert-list">
          {dashboard.alert_slots.map((slot, idx) => {
            const isCooldown = slot.kind === "cooldown";
            const slotAdapter = adapterKey(slot.adapter);
            return <article className="obs-alert-item" data-kind={slot.kind}
              key={`${slot.node_id}:${slotAdapter}:${slot.kind}:${idx}`}>
              <div className="stack grow" style={{ gap: "4px", minWidth: 0 }}>
                <div className="row flex-wrap">
                  <span className={"status-dot " + (isCooldown ? "warn" : "danger")} aria-hidden="true" />
                  {isCooldown ? (
                    <span className="badge badge-warn"><IconClock size={12} /> 冷却中 · Cooldown</span>
                  ) : (
                    <span className="badge badge-danger"><IconAlertTriangle size={12} /> 预算超限 · Daily Budget Reached</span>
                  )}
                  <strong>{slot.node_name}</strong>
                  <Badge>{adapterDisplayName(slot.adapter)}</Badge>
                  {isCooldown && <Badge>剩余冷却 {formatCooldownMs(slot.remaining_cooldown_ms)}</Badge>}
                  {!isCooldown && slot.spent_usd !== null && slot.cap_usd !== null && (
                    <span className="badge badge-danger">
                      ${formatUsd(slot.spent_usd)} / ${formatUsd(slot.cap_usd)}
                    </span>
                  )}
                </div>
                <p className="meta">{slot.reason}</p>
              </div>
              <div className="row flex-wrap">
                {isCooldown && onClearCooldown && (
                  <Button className="subtle-outline" disabled={disabled} onClick={() => void onClearCooldown(slot.node_id, slot.adapter)}>
                    解除冷却
                  </Button>
                )}
                {onManageNode && (
                  <Button className="subtle-outline" disabled={disabled} onClick={() => onManageNode(slot.node_id)}>
                    <IconSettings size={13.5} />设备设置
                  </Button>
                )}
              </div>
            </article>;
          })}
        </div>}
      </section>

      <section className="stack" aria-label="节点资源与费用明细">
        <div className="row flex-wrap">
          <IconServer size={15} />
          <h3 className="grow tabular">节点预算进度与工作负载（{dashboard.nodes.length}）</h3>
        </div>
        {!dashboard.nodes.length ? <div className="wb-empty">
          <p className="meta">暂无节点资源快照。</p>
        </div> : <div className="obs-node-grid">
          {dashboard.nodes.map(node => {
            const hasCap = node.daily_cap_usd > 0;
            const pct = hasCap ? Math.min(100, Math.round((node.today_spent_usd / node.daily_cap_usd) * 100)) : 0;
            const isNearBudget = hasCap && !node.budget_reached && pct >= 80;
            const progressClass = "obs-progress"
              + (node.budget_reached || pct >= 100 ? " over-budget" : isNearBudget ? " near-budget" : "");
            return <article className="obs-node-card" key={node.node_id} data-budget-reached={node.budget_reached}>
              <div className="row flex-wrap">
                <span className={"status-dot " + (node.online ? "success" : "")} aria-hidden="true" />
                <strong className="grow">{node.display_name}</strong>
                <Badge>{node.node_id}</Badge>
                <span className={"connection" + (node.online ? " connected" : "")}>
                  {node.online ? "在线" : "离线"}
                </span>
                {node.budget_reached && <span className="badge badge-danger">预算超限</span>}
                {isNearBudget && <span className="badge badge-warn">预算预警 {pct}%</span>}
                {onManageNode && <Button className="subtle-outline" disabled={disabled} onClick={() => onManageNode(node.node_id)}>设置</Button>}
              </div>

              <div className="stack" style={{ gap: "5px" }}>
                <div className="row flex-wrap">
                  <span className="meta grow">日预算进度</span>
                  <strong className="tabular">
                    ${formatUsd(node.today_spent_usd)} / {hasCap ? `$${formatUsd(node.daily_cap_usd)}` : "未设硬顶"}
                    {hasCap ? ` (${pct}%)` : ""}
                  </strong>
                </div>
                {hasCap && <progress
                  className={progressClass}
                  aria-label={`${node.display_name} 日预算进度`}
                  max={node.daily_cap_usd}
                  value={Math.min(node.daily_cap_usd, node.today_spent_usd)}
                />}
              </div>

              <div className="obs-workload-strip" aria-label={`${node.display_name} 工作负载`}>
                <div className="obs-workload-cell">
                  <span className="meta">活跃线程</span>
                  <strong className="tabular">{node.workload.active_threads}</strong>
                </div>
                <div className="obs-workload-cell">
                  <span className="meta">运行中 Worker</span>
                  <strong className="tabular">{node.workload.running_workers}</strong>
                </div>
                <div className="obs-workload-cell">
                  <span className="meta">未关闭卡片</span>
                  <strong className="tabular">{node.workload.open_issues}</strong>
                </div>
              </div>

              <div className="obs-cost-list">
                <span className="meta tabular">Provider 费用明细（{node.cost_entries.length}）</span>
                {!node.cost_entries.length ? (
                  <p className="meta">当日暂无 Provider 费用记录</p>
                ) : node.cost_entries.map(entry => (
                  <div className="obs-cost-row" key={`${entry.adapter_slot}:${entry.provider_name}`}>
                    <span className="grow"><strong>{adapterSlotDisplayName(entry.adapter_slot)}</strong> · {entry.provider_name}</span>
                    <span className="meta tabular">
                      输入 {entry.input_tokens.toLocaleString()} · 输出 {entry.output_tokens.toLocaleString()} Tokens
                    </span>
                    <strong className="tabular">${formatUsd(entry.est_cost_usd)}</strong>
                  </div>
                ))}
              </div>

              {!!node.cooldowns.length && <div className="obs-cost-list">
                <span className="meta tabular">节点冷却记录（{node.cooldowns.length}）</span>
                {node.cooldowns.map(cd => (
                  <div className="obs-cost-row" key={adapterKey(cd.adapter)}>
                    <span className="badge badge-warn">{adapterDisplayName(cd.adapter)}</span>
                    <span className="grow meta">{cd.reason}</span>
                    <span className="meta tabular">恢复 {new Date(cd.reset_at_ms).toLocaleTimeString()}</span>
                  </div>
                ))}
              </div>}
            </article>;
          })}
        </div>}
      </section>
    </>}
  </section>;
}
