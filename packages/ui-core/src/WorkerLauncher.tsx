import { useState } from "react";
import { resolveWorkerSurfaceMode, type NodeAgentSlotConfig, type NodeSettingsSnapshot,
  type UiSurfacePreferences, type WorkerSurfaceMode } from "@hitch/protocol";
import { adapterDisplayName, adapterKey } from "./Composer";
import { IconChat, IconTerminal } from "./icons";
import { Button, Input } from "./primitives";

export type WorkerDirectory = { cwd: string; project_id: string | null; mount_id: string | null };
export type WorkerLaunch = WorkerDirectory & {
  slot: NodeAgentSlotConfig;
  mode: WorkerSurfaceMode;
  create_new_worktree: boolean;
};

type Props = {
  snapshot: NodeSettingsSnapshot;
  nodes: { id: string; name: string }[];
  directories: WorkerDirectory[];
  initialCwd?: string;
  prefs: UiSurfacePreferences;
  busy: boolean;
  onNodeChange: (id: string) => void;
  onLaunch: (launch: WorkerLaunch) => Promise<boolean>;
};

export function supportsTui(slot: NodeAgentSlotConfig) {
  return slot.adapter.slot !== "custom_acp" || Boolean(slot.tui_command?.trim());
}

export function WorkerLauncher({ snapshot, nodes, directories, initialCwd, prefs, busy, onNodeChange, onLaunch }: Props) {
  const enabled = snapshot.agent_configs.filter(slot => slot.enabled);
  const [agent, setAgent] = useState("");
  const [cwd, setCwd] = useState(initialCwd ?? "");
  const [isolated, setIsolated] = useState(false);
  const [choice, setChoice] = useState<WorkerSurfaceMode>();
  const slot = enabled.find(s => adapterKey(s.adapter) === agent) ?? enabled[0];
  const directory = directories.find(d => d.cwd === cwd) ?? { cwd, project_id: null, mount_id: null };
  const remember = prefs.remember_last_launch_choice_per_project;
  const key = "hitch.surface." + JSON.stringify([snapshot.node_id, directory.project_id ?? cwd]);
  const saved = remember && localStorage.getItem(key);
  const previous = saved === "chat" || saved === "terminal" ? saved : undefined;
  const canLaunchTui = slot && supportsTui(slot);
  const mode = canLaunchTui
    ? resolveWorkerSurfaceMode(choice ?? previous, slot.opens_as, prefs.default_worker_surface)
    : "chat";

  return <form className="stack launcher" onSubmit={async e => {
    e.preventDefault();
    if (!slot) return;
    const launched = await onLaunch({ ...directory, slot, mode, create_new_worktree: mode === "terminal" && isolated });
    if (launched && remember && choice) localStorage.setItem(key, choice);
  }}>
    <label>目标设备<select value={snapshot.node_id} disabled={busy} onChange={e => onNodeChange(e.target.value)}>
      {nodes.map(node => <option key={node.id} value={node.id}>{node.name}</option>)}
    </select></label>
    <label>工作目录<Input list="worker-directories" value={cwd} placeholder="设备默认目录" required={mode === "terminal" && isolated}
      onChange={e => { setCwd(e.target.value); setChoice(undefined); }} /></label>
    <datalist id="worker-directories">{directories.map(d => <option key={d.cwd} value={d.cwd} />)}</datalist>
    <label>Agent<select value={slot && adapterKey(slot.adapter)} disabled={busy || !slot}
      onChange={e => { setAgent(e.target.value); setChoice(undefined); }}>
      {enabled.map(s => <option key={adapterKey(s.adapter)} value={adapterKey(s.adapter)}>{adapterDisplayName(s.adapter, { compact: true, fallbackLabel: s.label })}</option>)}
    </select></label>
    {!slot && <span role="status">请在设备设置启用引擎</span>}
    <div className="surface-choice" role="group" aria-label="打开方式">
      <Button aria-pressed={mode === "chat"} onClick={() => setChoice("chat")}><IconChat size={14} />聊天</Button>
      <Button disabled={!canLaunchTui} aria-pressed={mode === "terminal"} onClick={() => setChoice("terminal")}><IconTerminal size={14} />终端</Button>
    </div>
    {mode === "terminal" && <label>目录策略<select value={isolated ? "new" : "current"}
      onChange={e => setIsolated(e.target.value === "new")}>
      <option value="current">当前目录</option>
      <option value="new">新建隔离 Worktree</option>
    </select></label>}
    <Button type="submit" className="primary" disabled={!slot || busy}>启动 Worker</Button>
  </form>;
}
