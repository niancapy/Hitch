import { useRef, useState } from "react";
import type {
  HandoffSource, HandoffTargetKind, ProjectMount, PtyExportExcerptParams, PtyExportExcerptResult,
  ThreadHandoffParams, ThreadHandoffResult, WorkerProfile, WorkspaceHandoffParams,
} from "@hitch/protocol";
import { adapterDisplayName, adapterKey } from "../Composer";
import { supportsTui } from "../WorkerLauncher";
import { IconHandoff } from "../icons";
import type { Device } from "../Settings";
import { Button, Dialog, Textarea } from "../primitives";
import { ModelEffortFields, type ModelSnapshot, type ModelSources } from "./ModelEffortFields";
import { field } from "./TargetFields";

type EngineHandoffProps = ModelSources & {
  profiles: WorkerProfile[];
  nodes: Device[];
  current: ModelSnapshot;
  busy: boolean;
  error: string;
  submitDisabled?: boolean;
  statusMessage?: string;
  onLoadNode: (id: string) => Promise<ModelSnapshot | undefined>;
  onClose: () => void;
  onSubmit: (params: Omit<ThreadHandoffParams, "thread_id">) => void;
  onResume?: () => void;
};

type WorkspaceHandoffProps = ModelSources & {
  source: HandoffSource;
  sourceActive: boolean;
  origin: string;
  title: string;
  nodes: Device[];
  mounts: ProjectMount[];
  sourceMount?: string | null;
  targetId: string;
  preview: { node?: ModelSnapshot; error?: string; retry?: () => void };
  onTarget: (id: string) => void;
  onExcerpt: (params: PtyExportExcerptParams) => Promise<PtyExportExcerptResult>;
  onTransfer: (params: WorkspaceHandoffParams) => Promise<void>;
  onResume?: () => Promise<void>;
  onClose: () => void;
};

export function HandoffDialog(props: EngineHandoffProps | WorkspaceHandoffProps) {
  return "source" in props ? <WorkspaceHandoff {...props} /> : <EngineHandoff {...props} />;
}

function EngineHandoff({ profiles, nodes, current, busy, error, submitDisabled = false, statusMessage,
  onLoadNode, onClose, onSubmit, onResume, ...models }: EngineHandoffProps) {
  const [manual, setManual] = useState(!profiles.length);
  const [target, setTarget] = useState(current);
  const request = useRef(0);
  const [selected, setSelected] = useState("");
  const enabled = target.agent_configs.filter(config => config.enabled);
  const engineKey = selected || (enabled[0] && adapterKey(enabled[0].adapter));
  const blocked = busy || submitDisabled;
  return <Dialog open title="换引擎接力" onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      if (blocked) return;
      if (onResume) return onResume();
      const data = new FormData(event.currentTarget);
      const extra_instruction = field(data, "instruction") || undefined;
      if (manual) {
        const engine = enabled.find(config => adapterKey(config.adapter) === field(data, "engine"));
        if (engine) onSubmit({ target_node_id: target.node_id, target_adapter: engine.adapter,
          model: field(data, "model") || undefined, effort: field(data, "effort") || undefined, extra_instruction });
      } else {
        onSubmit({ target_profile_id: field(data, "profile"), extra_instruction });
      }
    }}>
      <fieldset disabled={blocked || !!onResume} className="stack">
        <div className="surface-choice">
          <Button aria-pressed={!manual} disabled={!profiles.length} onClick={() => setManual(false)}>使用工种</Button>
          <Button aria-pressed={manual} onClick={() => setManual(true)}>手动指定</Button>
        </div>
        <div className="fields" hidden={manual}>
          <label>目标工种<select name="profile" required={!manual}>
            {profiles.map(p => <option key={p.profile_id} value={p.profile_id}>{p.name} · {adapterDisplayName(p.primary_adapter, { compact: true })}</option>)}
          </select></label>
        </div>
        <div className="fields" hidden={!manual}>
          <label>目标设备<select value={target.node_id} onChange={async e => {
            const id = e.target.value;
            const version = ++request.current;
            const next = await onLoadNode(id);
            if (version === request.current && next?.node_id === id) {
              setTarget(next);
              setSelected("");
            }
          }}>
            {nodes.map(node => <option key={node.id} value={node.id}>{node.name}</option>)}
          </select></label>
          <label>目标引擎<select name="engine" value={engineKey ?? ""} onChange={e => setSelected(e.target.value)} required={manual}>
            {enabled.map(({ adapter, label }) => <option key={adapterKey(adapter)} value={adapterKey(adapter)}>{adapterDisplayName(adapter, { compact: true, fallbackLabel: label })}</option>)}
          </select></label>
          {manual && !enabled.length && <p role="alert">此设备没有已启用的引擎</p>}
          {engineKey && <ModelEffortFields {...models} key={JSON.stringify([target.node_id, engineKey])}
            online={nodes.some(n => n.id === target.node_id && n.online)}
            nodeId={target.node_id} snapshot={target} slotKey={engineKey} />}
        </div>
        <label>交接补充指令<Textarea name="instruction" rows={3} /></label>
      </fieldset>
      {statusMessage && <p role="status">{statusMessage}</p>}
      {error && <p role="alert">{error}</p>}
      <Button className="primary" type="submit" disabled={blocked || (!onResume && !(manual ? enabled : profiles).length)}>
        <IconHandoff size={14} />{onResume ? "打开已创建的接力会话" : "开始接力"}
      </Button>
    </form>
  </Dialog>;
}

function readOnly(mount: ProjectMount) {
  return mount.role === "readonly-spec" || mount.strategy_kind === "read_only";
}

function handoffError(error: unknown) {
  const { code, message = "" } = error as { code?: number; message?: string };
  if (code === 409) {
    if (/pending|handoff id|conflict.*link/i.test(message)) return "交接结果待核实，请保留原参数重试，避免重复启动。";
    if (/handoff target changed/i.test(message)) return "交接目标已变更，请先核实上次交接结果，再重新选择目标。";
    if (/mount changed/i.test(message)) return "挂载已变更，请重新确认目标目录。";
    if (/turn|session|thread/i.test(message) && !/workspace/i.test(message)) return "来源有活跃任务，请先停止任务再交接。";
    return "目标工作区写锁被占用，请等待任务结束或选择其他目录。";
  }
  if (code === 403 && /agent disabled/i.test(message)) return "目标引擎已停用，请选择其他引擎。";
  if (code === 403 && /mount/i.test(message)) return "挂载已变更、只读或不属于当前项目，请检查目录权限。";
  if (code === 403) return "没有交接权限，请检查来源会话、设备授权和挂载读写权限。";
  if (code === 404 && /mount/i.test(message)) return "挂载目录不可用，请检查设备连接和目录。";
  if (code === -32601) return "设备尚不支持交接，请先升级。";
  if (/timeout|disconnected|offline/i.test(message) || code === 408) return "连接中断或超时，请在设备上线后用原参数重试。";
  return message || "交接失败，请检查目标引擎和设备状态。";
}

function WorkspaceHandoff({ source, sourceActive, origin, title, nodes, mounts, sourceMount, targetId, preview,
  onTarget, onExcerpt, onTransfer, onResume, onClose, ...models }: WorkspaceHandoffProps) {
  const [kind, setKind] = useState<HandoffTargetKind>("chat");
  const [mountId, setMountId] = useState<string>();
  const [selected, setSelected] = useState("");
  const [brief, setBrief] = useState("");
  const [notice, setNotice] = useState("");
  const [reading, setReading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<{ params: string; id: string } | null>(null);
  const terminal = source.kind === "terminal";
  const device = nodes.find(n => n.id === origin);
  const online = models.connected && device?.online && nodes.some(n => n.id === targetId && n.online);
  const options = mounts.filter(m => m.node_id === targetId && !m.deleted);
  const writable = options.filter(m => !readOnly(m));
  const mount = mountId === undefined
    ? writable.find(m => m.mount_id === sourceMount) ?? (writable.length === 1 ? writable[0] : undefined)
    : writable.find(m => m.mount_id === mountId);
  // Keep model controls mounted through a reconnect, but only a fresh snapshot can authorize submission.
  const [previous, setPrevious] = useState<ModelSnapshot>();
  if (preview.node && previous !== preview.node) setPrevious(preview.node);
  const target = preview.node ?? (previous?.node_id === targetId ? previous : undefined);
  const enabled = target?.agent_configs.filter(s => s.enabled && (kind === "chat" || supportsTui(s))) ?? [];
  const engine = selected ? enabled.find(s => adapterKey(s.adapter) === selected) : enabled[0];
  const slotKey = engine && adapterKey(engine.adapter);
  const blocked = sourceActive || !online || !preview.node || !mount || !engine || reading || (terminal && !brief.trim());

  function changed() {
    attempt.current = null;
    setError("");
  }

  async function excerpt() {
    if (!terminal || reading) return;
    setReading(true);
    setNotice("");
    try {
      const result = await onExcerpt({ target_node_id: origin, pty_id: source.pty_id });
      if (result.origin_node_id !== origin || result.pty_id !== source.pty_id) throw new Error();
      if (!result.excerpt) {
        setNotice((result.truncated ? "输出已截断，" : "") + "没有可用片段，请手动填写简报。");
        return;
      }
      changed();
      setBrief(current => current ? current + "\n" + result.excerpt : result.excerpt);
      setNotice(result.truncated ? "已截断，仅含近期片段" : "已插入脱敏片段，请核对后再交接。");
    } catch (cause) {
      setNotice((cause as { code?: number }).code === 403
        ? "摘录凭据已过期，请重新连接并查看该终端，或手动填写简报。"
        : "暂时无法摘录，请检查设备连接或手动填写简报。");
    } finally {
      setReading(false);
    }
  }

  return <Dialog open title="交接" onOpenChange={open => { if (!open && !submitting) onClose(); }}>
    <form className="stack handoff-form" autoComplete="off" onChange={changed} onSubmit={async event => {
      event.preventDefault();
      if (submitting || (!onResume && blocked)) return;
      const data = new FormData(event.currentTarget);
      setSubmitting(true);
      setError("");
      try {
        if (onResume) return await onResume();
        if (!mount || !engine) return;
        const params: WorkspaceHandoffParams = {
          source, target_kind: kind, target_node_id: targetId, target_mount_id: mount.mount_id,
          target_adapter: engine.adapter, model: field(data, "model") || undefined,
          effort: field(data, "effort") || undefined, confirmed_brief: brief.trim() ? brief : undefined,
          extra_instruction: field(data, "instruction") || undefined,
        };
        const serialized = JSON.stringify(params);
        if (attempt.current && attempt.current.params !== serialized) {
          throw new Error("设备能力已变更，请核对上次交接结果并重新选择参数。");
        }
        if (!attempt.current) {
          // A reconnect must never turn a lost acknowledgement into a new launch on different defaults.
          setSelected(adapterKey(engine.adapter));
          setMountId(mount.mount_id);
          const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
          attempt.current = { params: serialized, id };
        }
        await onTransfer({ ...params, handoff_id: attempt.current.id });
      } catch (cause) {
        setError(handoffError(cause));
      } finally {
        setSubmitting(false);
      }
    }}>
      <p className="handoff-source truncate" title={title}>{terminal ? "终端" : "对话"} · {device?.name ?? origin} · {title}</p>
      <fieldset disabled={submitting || !!onResume} className="stack">
        <div className="fields">
          <label>目标设备<select value={targetId} onChange={e => {
            setPrevious(undefined);
            setMountId(undefined);
            setSelected("");
            onTarget(e.target.value);
          }}>
            {nodes.map(n => <option key={n.id} value={n.id} disabled={!n.online}>{n.name}{!n.online && "（离线）"}</option>)}
          </select></label>
          <label>目标挂载目录<select value={mount?.mount_id ?? ""} disabled={!writable.length}
            onChange={e => setMountId(e.target.value)}>
            {!mount && <option value="" disabled>{!options.length ? "无可用挂载" : writable.length ? "请选择目录" : "挂载只读"}</option>}
            {options.map(m => <option key={m.mount_id} value={m.mount_id} disabled={readOnly(m)}>
              {m.label && m.label + " · "}{m.local_path}{readOnly(m) && "（只读）"}
            </option>)}
          </select></label>
        </div>
        {!mount && <p role="status">{!options.length ? "请先在目标设备挂载项目目录。" : "请选择可写挂载目录。"}</p>}
        <div role="group" aria-label="目标形态" className="surface-choice">
          {(["chat", "tui"] as const).map(mode =>
            <Button key={mode} aria-pressed={mode === kind} onClick={() => {
              if (kind !== mode) {
                changed();
                if (mode === "tui" && engine && !supportsTui(engine)) setSelected("");
                setKind(mode);
              }
            }}>{mode === "chat" ? "对话（Chat / ACP）" : "终端（TUI）"}</Button>)}
        </div>
        {!online ? <p role="status">来源或目标设备离线，请检查连接。</p>
          : !preview.node ? <div role="status">{preview.error ?? "正在加载目标引擎…"}
            {preview.retry && <Button onClick={preview.retry}>重试加载引擎</Button>}</div>
          : !enabled.length ? <p role="status">{kind === "tui" ? "没有已启用且支持 TUI 的引擎" : "没有已启用的引擎"}</p>
          : null}
        {!!enabled.length && <div className="fields" hidden={!online || !preview.node}>
          <label className="col-span-full">目标引擎<select value={slotKey ?? ""} onChange={e => setSelected(e.target.value)}>
            {!slotKey && <option disabled value="">原引擎不可用，请重新选择</option>}
            {enabled.map(({ adapter, label }) => <option key={adapterKey(adapter)} value={adapterKey(adapter)}>
              {adapterDisplayName(adapter, { fallbackLabel: label })}</option>)}
          </select></label>
          {slotKey && <ModelEffortFields {...models} key={JSON.stringify([targetId, slotKey])}
            onCustomRevert={changed} online={!!online && !!preview.node} nodeId={targetId} snapshot={target} slotKey={slotKey} />}
        </div>}
        <label>交接简报<Textarea rows={4} value={brief} onChange={e => setBrief(e.target.value)}
          placeholder={terminal ? "填写要交接的内容，确认后发送" : "可选，补充到对话摘要之前"} /></label>
        {terminal && <div className="row flex-wrap">
          <Button disabled={reading || !device?.online || !models.connected} onClick={excerpt}>
            {reading ? "正在摘录…" : "从终端摘录近期输出"}
          </Button>
          {notice && <span role="status">{notice}</span>}
        </div>}
        <label>交接补充指令<Textarea rows={2} name="instruction" placeholder="下一步（可选）" /></label>
      </fieldset>
      {sourceActive && !onResume && <p role="status">来源对话有活跃任务或待审批项，请先停止任务再交接。</p>}
      {error && <p role="alert">{error}</p>}
      <div className="row justify-end">
        <Button disabled={submitting} onClick={onClose}>取消</Button>
        <Button className="primary" type="submit" disabled={submitting || (!onResume && blocked)}>
          {onResume ? "打开已创建的会话" : "确认交接"}
        </Button>
      </div>
    </form>
  </Dialog>;
}

type LegacySummary = { result: ThreadHandoffResult; deviceName: (id: string) => string };
type LinkedSummary = {
  direction: "from" | "to";
  peer: HandoffSource;
  device: string;
  title: string;
  reason?: string;
  onOpen: () => void;
};

export function HandoffSummary(props: LegacySummary | LinkedSummary) {
  if ("peer" in props) {
    const { direction, peer, device, title, reason, onOpen } = props;
    const label = (direction === "from" ? "交接自 " : "已交接至 ") + device + " · " + title;
    return <button type="button" className="handoff-link" disabled={!!reason} onClick={onOpen}
      title={label + (reason ? " · " + reason : "")}>
      <IconHandoff size={14} />
      <span className="truncate">{label}</span>
      {reason && <span>{reason}</span>}
      <span aria-hidden="true">{peer.kind === "chat" ? "对话" : "终端"}</span>
    </button>;
  }
  const { result, deviceName } = props;
  const { handoff_context: context, to_node_id, to_adapter } = result;
  return <details open className="handoff-summary">
    <summary className="row">
      <IconHandoff size={14} />
      <span>
        接力上下文 · {deviceName(context.from_node_id)} / {adapterDisplayName(context.from_adapter, { compact: true })}
        {" → "}{deviceName(to_node_id)} / {adapterDisplayName(to_adapter, { compact: true })}
      </span>
    </summary>
    <div className="handoff-rows">
      <p><strong>目标</strong><span>{context.goal_summary}</span></p>
      <p><strong>已完成</strong><span>{context.completed_steps.join(" · ") || "暂无"}</span></p>
      <p><strong>触达文件</strong><span>{context.touched_files.join(" · ") || "暂无"}</span></p>
      {context.next_instruction && <p><strong>下一步</strong><span>{context.next_instruction}</span></p>}
    </div>
  </details>;
}
