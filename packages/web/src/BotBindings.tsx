import { useEffect, useState } from "react";
import type { AutonomyMode, BotDetails, BotDeviceBinding, ProjectTakeover } from "@hitch/protocol";
import { Button } from "@hitch/ui-core";
import type { Gateway } from "./Bots";
import { useEditorMounted } from "./useChatInspector";

export function BotBindings({ gateway, bot, online }: { gateway: Gateway; bot: BotDetails; online: boolean }) {
  const { client, projects, mounts, reconnectEpoch } = gateway;
  const { bot_id } = bot;
  const mounted = useEditorMounted();
  const [data, setData] = useState<{ bindings: BotDeviceBinding[]; takeovers: ProjectTakeover[] }>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [version, setVersion] = useState(0);
  const [mountId, setMountId] = useState("");
  const reload = () => setVersion(n => n + 1);
  useEffect(() => {
    if (!online) return;
    let live = true;
    setData(undefined);
    setError("");
    Promise.all([client.botBindingList({ bot_id }), client.takeoverList({ bot_id })]).then(([bindings, takeovers]) => {
      if (bindings.some(row => row.bot_id !== bot_id) || takeovers.some(row => row.bot_id !== bot_id)) throw new Error("绑定归属不匹配");
      if (live) setData({ bindings: bindings.filter(row => !row.deleted), takeovers: takeovers.filter(row => row.active) });
    }).catch(cause => { if (live) setError(String(cause)); });
    const unsubscribe = client.onTakeoverUpdated(reload);
    return () => { live = false; unsubscribe(); };
  }, [client, bot_id, online, reconnectEpoch, version]);

  async function write(action: () => Promise<unknown>) {
    setSaving(true);
    setError("");
    try {
      await gateway.requireHost(bot.host_node_id);
      await action();
      setMountId("");
      reload();
    } catch (cause) {
      const message = String(cause);
      if (mounted.current) setError(message);
      else gateway.setError(message);
    } finally {
      setSaving(false);
    }
  }

  const disabled = !data || saving || !online;
  const available = mounts.filter(m => !m.deleted && !data?.bindings.some(row => row.mount_id === m.mount_id));
  const selected = available.find(m => m.mount_id === mountId);
  const projectIds = new Set(data && [...data.bindings, ...data.takeovers].map(row => row.project_id));
  return <section className="inspector-group">
    <h2>项目与目录绑定</h2>
    <div className="inspector-card">
      {data?.bindings.map(row => <div key={row.binding_id} className="inspector-row">
        <span>{row.node_id} · {row.local_path}{row.is_primary && " · 主目录"}</span>
        <Button disabled={disabled} onClick={() => write(async () => {
          if (!(await client.botBindingDelete({ binding_id: row.binding_id })).deleted) throw new Error("目录绑定未移除");
        })}>移除绑定</Button>
      </div>)}
      <div className="inspector-row">
        <select aria-label="绑定目录" disabled={disabled} value={mountId} onChange={e => setMountId(e.target.value)}>
          <option value="">选择已挂载目录</option>
          {available.map(m => <option key={m.mount_id} value={m.mount_id}>{m.node_id} · {m.local_path}</option>)}
        </select>
        <Button disabled={disabled || !selected} onClick={() => selected && write(() => client.botBindingUpsert({
          bot_id, mount_id: selected.mount_id, project_id: selected.project_id, node_id: selected.node_id, local_path: selected.local_path,
        }))}>绑定</Button>
      </div>
      {Array.from(projectIds, project_id => {
        if (!project_id) return null;
        const current = data?.takeovers.find(t => t.project_id === project_id && t.role === "owner");
        const name = projects.find(p => p.project_id === project_id)?.name ?? project_id;
        return <form className="inspector-row" key={project_id + current?.last_hlc_key} onSubmit={event => {
          event.preventDefault();
          const mode = new FormData(event.currentTarget).get("mode") as AutonomyMode;
          if (!mode && current) void write(async () => {
            if (!(await client.takeoverUnbind({ takeover_id: current.takeover_id })).unbound) throw new Error("项目接管未解除");
          });
          else if (mode) void write(() => client.takeoverBind({
            bot_id, project_id, role: "owner", takeover_id: current?.takeover_id ?? null,
            autonomy_mode: mode, allowed_profiles: current?.allowed_profiles ?? [],
          }));
        }}>
          <label>{name} · 接管模式
            <select disabled={disabled} name="mode" defaultValue={current?.autonomy_mode ?? ""}>
              <option value="">不接管</option><option value="manual">手动</option>
              <option value="supervised">受监督</option><option value="autonomous">自主</option>
            </select>
          </label>
          <Button disabled={disabled} type="submit">应用接管模式</Button>
          {!current && <small>接管会替换现有负责人</small>}
        </form>;
      })}
    </div>
    {error && <p role="alert">{error}<Button disabled={saving || !online} onClick={reload}>重新加载绑定</Button></p>}
  </section>;
}
