import { useState } from "react";
import type { HostsListResult, ProjectMount, ProjectSummary } from "@hitch/protocol";
import type { Device } from "../Settings";
import { IconFolderGit, IconPencil, IconPlus, IconServer } from "../icons";
import { Button, Dialog } from "../primitives";

type Props = {
  project: ProjectSummary;
  mounts: ProjectMount[];
  devices: Device[];
  hosts?: HostsListResult;
  hiddenIds?: string[];
  busy: boolean;
  error: string;
  onClose: () => void;
  onRename: () => void;
  onBind: () => void;
  onRenameMount: (mount: ProjectMount) => void;
  onToggleHidden: (id: string) => void;
  onEnter: (id: string) => void;
  onRemove: (id: string) => void;
};

const paths = { direct_ws: "直连", ssh_stdio: "SSH", ssh_forward: "SSH 转发", blind_relay: "中继", via: "转接" };

export function ProjectWorkspaceManagerModal({ project, mounts, devices, hosts, hiddenIds, busy,
  error, onClose, onRename, onBind, onRenameMount, onToggleHidden, onEnter, onRemove }: Props) {
  const [removing, setRemoving] = useState("");
  const list = mounts.filter(m => !m.deleted && m.project_id === project.project_id);
  const groups = new Set(list.map(m => m.node_id));
  return <Dialog title="工程工作区管理" open onOpenChange={open => { if (!open) onClose(); }}>
    <div className="project-manager">
      <div className="project-summary">
        <IconFolderGit size={20} />
        <div className="grow">
          <strong>{project.name}</strong>
          <Button aria-label="重命名工程" disabled={busy} onClick={onRename}><IconPencil size={14} /></Button>
          <small>{list.length} 个工作区 · {groups.size} 台设备</small>
        </div>
        <Button className="primary" disabled={busy} onClick={onBind}><IconPlus size={14} />绑定设备位置</Button>
      </div>
      {!list.length && <p className="meta">尚未绑定工作区</p>}
      {Array.from(groups, id => {
        const items = list.filter(m => m.node_id === id);
        const device = devices.find(d => d.id === id);
        const path = hosts?.servers.find(server => server.node_id === id)?.active_path;
        const link = hosts?.local_node_id === id ? "本机" : path ? paths[path]
          : hosts?.ssh_targets.some(target => target.bound_node_id === id) ? "SSH" : "远端";
        return <section key={id} className="mount-group">
          <div className="row"><IconServer size={16} /><strong>{device?.name ?? id}</strong>
            <small className="grow">{link}{device?.latency != null && " · " + device.latency + " ms"}</small>
            <small data-offline={!device?.online}>{device?.online ? "在线" : "离线"}</small>
          </div>
          {items.map(m => {
            const name = m.label || m.local_path.split(/[\\/]/).filter(Boolean).at(-1) || m.local_path;
            const hidden = hiddenIds?.includes(m.mount_id);
            const action = hidden ? "恢复" : "隐藏";
            return <div key={m.mount_id} className="mount-entry">
              <div className="grow">
                <strong>{name}</strong>
                <Button disabled={busy} aria-label={"重命名别名 " + name} onClick={() => onRenameMount(m)}>
                  <IconPencil size={13} />
                </Button>
                {hidden && <small>已隐藏</small>}
                <code>{m.local_path}</code>
              </div>
              {removing === m.mount_id ? <>
                <Button disabled={busy} onClick={() => setRemoving("")}>取消</Button>
                <Button disabled={busy} className="danger" onClick={() => onRemove(m.mount_id)}>确认解绑</Button>
              </> : <>
                {!hidden && device?.online && <Button disabled={busy} onClick={() => onEnter(m.mount_id)}>进入工作区</Button>}
                <Button aria-label={action + " " + name} onClick={() => onToggleHidden(m.mount_id)}>{action}</Button>
                <Button className="danger" aria-label={"解绑 " + name} disabled={busy}
                  onClick={() => setRemoving(m.mount_id)}>解绑</Button>
              </>}
            </div>;
          })}
        </section>;
      })}
      {error && <p role="alert">{error}</p>}
      <div className="row justify-end"><Button onClick={onClose}>完成</Button></div>
    </div>
  </Dialog>;
}
