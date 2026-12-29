import { useId, useMemo, useState } from "react";
import type { QueuedMessage, QueuedMessageConfig } from "@hitch/protocol";
import { adapterSlotDisplayName } from "../adapter";
import { IconChevronDown, IconChevronRight, IconListQueue, IconPencil, IconTrash } from "../icons";
import { Button } from "../primitives";

export type QueueConfigDiffTag = {
  key: "agent_slot" | "model" | "effort" | "permission_mode";
  label: string;
  value: string;
};

const PERMISSION_LABELS: Record<string, string> = {
  ask: "请求批准",
  auto: "帮我批准",
  full_access: "完全访问",
  read_only: "请求批准",
};

function norm(value?: string | null): string {
  return (value ?? "").trim();
}

function normalizePermissionModeValue(value?: string | null): string {
  const trimmed = norm(value);
  if (trimmed === "read_only") return "ask";
  return trimmed;
}

export function computeQueueConfigDiffs(
  frozen: QueuedMessageConfig,
  current?: QueuedMessageConfig,
): QueueConfigDiffTag[] {
  const diffs: QueueConfigDiffTag[] = [];
  const fields: {
    key: QueueConfigDiffTag["key"];
    prefix: string;
    normalize?: (val?: string | null) => string;
    format?: (val: string) => string;
  }[] = [
    { key: "agent_slot", prefix: "引擎", format: adapterSlotDisplayName },
    { key: "model", prefix: "模型" },
    { key: "effort", prefix: "档位" },
    {
      key: "permission_mode",
      prefix: "权限",
      normalize: normalizePermissionModeValue,
      format: v => PERMISSION_LABELS[v] ?? v,
    },
  ];

  for (const field of fields) {
    const normalize = field.normalize ?? norm;
    const frozenVal = normalize(frozen[field.key]);
    if (!frozenVal) continue;
    const currentVal = normalize(current?.[field.key]);
    if (frozenVal !== currentVal) {
      const display = field.format ? field.format(frozenVal) : frozenVal;
      diffs.push({
        key: field.key,
        label: `${field.prefix}: ${display}`,
        value: frozenVal,
      });
    }
  }

  return diffs;
}

export type MessageQueueTrayProps = {
  items: QueuedMessage[];
  currentConfig?: QueuedMessageConfig;
  editingQueueId?: string | null;
  busy?: boolean;
  onEdit: (item: QueuedMessage, index: number) => void;
  onRemove: (queueId: string) => void;
};

export function MessageQueueTray({
  items,
  currentConfig,
  editingQueueId,
  busy = false,
  onEdit,
  onRemove,
}: MessageQueueTrayProps) {
  const [expanded, setExpanded] = useState(true);
  const listId = useId();

  const queued = useMemo(
    () =>
      items
        .filter(item => item.status === "queued")
        .toSorted((a, b) => a.position - b.position || a.created_at_ms - b.created_at_ms),
    [items],
  );

  if (queued.length === 0) return null;

  return (
    <section className="queue-tray" aria-label="待发送排队消息">
      <button
        type="button"
        className="btn queue-tray-toggle"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded(current => !current)}
      >
        {expanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
        <IconListQueue size={14} />
        <span className="queue-tray-title">待发送队列</span>
        <span className="badge badge-accent tabular queue-tray-count">{queued.length}</span>
        <span className="meta queue-tray-hint grow">
          {expanded ? "当前轮次结束后按序自动发送" : "已折叠 · 新增仅更新数量"}
        </span>
      </button>

      {expanded && (
        <ol id={listId} className="queue-tray-list">
          {queued.map((item, index) => {
            const isEditing = editingQueueId === item.queue_id;
            const diffs = computeQueueConfigDiffs(item.frozen_config, currentConfig);
            return (
              <li
                key={item.queue_id}
                className="queue-row"
                data-editing={isEditing ? "true" : undefined}
              >
                <span className="queue-row-index tabular">#{index + 1}</span>
                <div className="queue-row-main">
                  <span className="queue-row-text" title={item.text}>
                    {item.text}
                  </span>
                  {item.attachments.length > 0 && (
                    <span className="badge tabular queue-attachment-count" title={item.attachments.join(", ")}>
                      {`附件 ${item.attachments.length}`}
                    </span>
                  )}
                  {isEditing && <span className="badge badge-accent">编辑中</span>}
                  {diffs.length > 0 && (
                    <div className="queue-diff-tags" aria-label="冻结配置差异">
                      {diffs.map(diff => (
                        <span key={diff.key} className="badge queue-diff-tag" title={diff.label}>
                          {diff.label}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="queue-row-actions">
                  <Button
                    className="queue-row-btn"
                    disabled={busy}
                    aria-label={`编辑第 ${index + 1} 条排队消息`}
                    title="原位编辑"
                    onClick={() => onEdit(item, index)}
                  >
                    <IconPencil size={13.5} />
                  </Button>
                  <Button
                    className="queue-row-btn danger"
                    disabled={busy}
                    aria-label={`移除第 ${index + 1} 条排队消息`}
                    title="移出队列"
                    onClick={() => onRemove(item.queue_id)}
                  >
                    <IconTrash size={13.5} />
                  </Button>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
