import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { IconFolder, IconFolderGit, IconServer } from "../icons";
import { Badge, Button, Dialog, Input } from "../primitives";
import type { Device } from "../Settings";

export type WorkspaceDirectoryCandidate = {
  nodeId: string;
  path: string;
  label?: string;
};

export type CreateWorkspaceDialogProps = {
  open: boolean;
  projectName: string;
  onlineDevices: Device[];
  localNodeId?: string;
  initialNodeId?: string;
  candidates?: readonly WorkspaceDirectoryCandidate[];
  busy?: boolean;
  error?: string;
  onPickLocalDirectory?: () => Promise<string | null> | string | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (input: { nodeId: string; localPath: string; label?: string }) => Promise<void> | void;
};

function basenameFromPath(raw: string): string {
  const cleaned = raw.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || cleaned;
}

export function CreateWorkspaceDialog({
  open,
  projectName,
  onlineDevices,
  localNodeId,
  initialNodeId,
  candidates = [],
  busy = false,
  error,
  onPickLocalDirectory,
  onOpenChange,
  onSubmit,
}: CreateWorkspaceDialogProps) {
  const defaultNodeId = useMemo(() => {
    if (initialNodeId && onlineDevices.some(d => d.id === initialNodeId)) return initialNodeId;
    if (localNodeId && onlineDevices.some(d => d.id === localNodeId)) return localNodeId;
    return onlineDevices[0]?.id ?? "";
  }, [initialNodeId, localNodeId, onlineDevices]);

  const [nodeId, setNodeId] = useState(defaultNodeId);
  const [selectedNodeName, setSelectedNodeName] = useState("");
  const [localPath, setLocalPath] = useState("");
  const [label, setLabel] = useState("");
  const [labelTouched, setLabelTouched] = useState(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open || wasOpen) return;
    setNodeId(defaultNodeId);
    setSelectedNodeName(onlineDevices.find(d => d.id === defaultNodeId)?.name ?? defaultNodeId);
    setLocalPath("");
    setLabel("");
    setLabelTouched(false);
  }, [open, defaultNodeId, onlineDevices]);

  useEffect(() => {
    if (!open || !nodeId) return;
    const matched = onlineDevices.find(d => d.id === nodeId);
    if (matched) {
      setSelectedNodeName(matched.name);
    }
  }, [open, nodeId, onlineDevices]);

  const effectiveNodeId = nodeId || defaultNodeId;
  const selectedDeviceOnline = Boolean(effectiveNodeId && onlineDevices.some(d => d.id === effectiveNodeId));
  const isSelectedOffline = Boolean(effectiveNodeId && !selectedDeviceOnline);
  const deviceCandidates = useMemo(() => {
    if (!effectiveNodeId) return [];
    const seen = new Set<string>();
    const out: WorkspaceDirectoryCandidate[] = [];
    for (const c of candidates) {
      if (c.nodeId !== effectiveNodeId) continue;
      const trimmed = c.path.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push({ ...c, path: trimmed });
    }
    return out.slice(0, 6);
  }, [candidates, effectiveNodeId]);

  const isLocalSelected = Boolean(localNodeId && effectiveNodeId === localNodeId);

  function updatePath(nextPath: string) {
    setLocalPath(nextPath);
    if (!labelTouched) {
      setLabel(basenameFromPath(nextPath));
    }
  }

  async function handlePickDirectory() {
    if (!onPickLocalDirectory || busy) return;
    const picked = await onPickLocalDirectory();
    if (picked && picked.trim()) {
      updatePath(picked.trim());
    }
  }

  async function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmedPath = localPath.trim();
    if (!effectiveNodeId || !selectedDeviceOnline || !trimmedPath || busy) return;
    const trimmedLabel = label.trim();
    const finalLabel = labelTouched
      ? (trimmedLabel || undefined)
      : (trimmedLabel || basenameFromPath(trimmedPath) || undefined);
    await onSubmit({
      nodeId: effectiveNodeId,
      localPath: trimmedPath,
      label: finalLabel,
    });
  }

  return (
    <Dialog
      title={`在「${projectName}」新建工作区`}
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen && busy) return;
        onOpenChange(nextOpen);
      }}
    >
      <form className="stack" onSubmit={handleFormSubmit}>
        <label className="stack" style={{ gap: 6 }}>
          <span className="meta">目标设备</span>
          <div className="row" style={{ gap: 8 }}>
            <IconServer size={14} />
            <select
              aria-label="目标设备"
              value={effectiveNodeId}
              disabled={busy || (onlineDevices.length === 0 && !isSelectedOffline)}
              onChange={e => {
                const nextId = e.target.value;
                setNodeId(nextId);
                setSelectedNodeName(onlineDevices.find(d => d.id === nextId)?.name ?? nextId);
              }}
              style={{ flex: 1 }}
            >
              {isSelectedOffline && (
                <option value={effectiveNodeId}>
                  {(selectedNodeName || effectiveNodeId) + "（已离线）"}
                </option>
              )}
              {onlineDevices.length === 0 && !isSelectedOffline ? (
                <option value="">暂无在线设备</option>
              ) : (
                onlineDevices.map(device => (
                  <option key={device.id} value={device.id}>
                    {device.name}
                    {localNodeId && device.id === localNodeId ? "（本机）" : ""}
                  </option>
                ))
              )}
            </select>
          </div>
          {isSelectedOffline && (
            <p role="alert" className="meta" style={{ color: "var(--danger)" }}>
              该设备已离线，请切换至其他在线设备或等待设备恢复
            </p>
          )}
        </label>

        <label className="stack" style={{ gap: 6 }}>
          <span className="meta">目录路径</span>
          <div className="row" style={{ gap: 6 }}>
            <Input
              aria-label="工作区目录路径"
              placeholder="输入绝对路径，例如 /Users/dev/Code/Hitch 或 D:\Code\Hitch"
              value={localPath}
              disabled={busy}
              onChange={e => updatePath(e.target.value)}
              style={{ flex: 1 }}
            />
            {isLocalSelected && onPickLocalDirectory && (
              <Button
                className="subtle-outline"
                disabled={busy}
                onClick={() => {
                  void handlePickDirectory();
                }}
              >
                <IconFolder size={13.5} />
                <span>选择目录</span>
              </Button>
            )}
          </div>
          {deviceCandidates.length > 0 && (
            <div className="composer-dir-list" role="list" aria-label="建议目录">
              {deviceCandidates.map(candidate => (
                <Button
                  key={candidate.path}
                  className="composer-dir-option"
                  aria-pressed={localPath.trim() === candidate.path}
                  disabled={busy}
                  onClick={() => updatePath(candidate.path)}
                >
                  <IconFolderGit size={13} />
                  {candidate.label && <Badge>{candidate.label}</Badge>}
                  <span className="composer-dir-path truncate">{candidate.path}</span>
                </Button>
              ))}
            </div>
          )}
        </label>

        <label className="stack" style={{ gap: 6 }}>
          <span className="meta">工作区名称</span>
          <Input
            aria-label="工作区名称"
            placeholder="默认取目录末级名称，可自定义"
            value={label}
            disabled={busy}
            onChange={e => {
              const nextVal = e.target.value;
              setLabel(nextVal);
              setLabelTouched(true);
            }}
          />
        </label>

        {error && (
          <p role="alert" className="meta" style={{ color: "var(--danger)" }}>
            {error}
          </p>
        )}

        <div className="row justify-end" style={{ gap: 8, marginTop: 4 }}>
          <Button disabled={busy} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="submit"
            className="primary"
            disabled={busy || !selectedDeviceOnline || !localPath.trim()}
          >
            {busy ? "创建中…" : "创建工作区"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
