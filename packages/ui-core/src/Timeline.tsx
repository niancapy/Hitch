import { useMemo, useState } from "react";
import { Undo2 } from "lucide-react";
import type { ThreadEvent } from "@hitch/protocol";
import { Button, Dialog } from "./primitives";

export function isRollback({ event_kind, payload }: ThreadEvent) {
  return event_kind === "rolled_back" || (payload !== null && typeof payload === "object"
    && !Array.isArray(payload) && payload.kind === "rolled_back");
}

export function projectVisibleEvents(events: readonly ThreadEvent[]) {
  const visible: ThreadEvent[] = [];
  for (const event of events.toSorted((a, b) => a.seq - b.seq)) {
    if (isRollback(event)) {
      const { payload } = event;
      const before = payload && typeof payload === "object" && !Array.isArray(payload)
        ? payload.seq_before_turn : undefined;
      if (typeof before === "number" && Number.isSafeInteger(before) && before >= 0) {
        while (visible.length && visible.at(-1)!.seq > before) visible.pop();
      } else if (before === undefined) {
        // Legacy markers only identified the first turn to remove.
        const start = visible.findIndex(item => item.turn_id === event.turn_id && !isRollback(item));
        if (start >= 0) visible.length = start;
      }
      visible.push(event.event_kind === "rolled_back" ? event : { ...event, event_kind: "rolled_back" });
      continue;
    }
    visible.push(event);
  }
  return visible;
}

export function eventText({ payload }: ThreadEvent) {
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const text = payload.text ?? payload.delta ?? payload.message ?? payload.error;
    if (typeof text === "string") return text;
  }
  return JSON.stringify(payload);
}

function TurnContent({ events }: { events: ThreadEvent[] }) {
  const blocks: { event: ThreadEvent; text: string }[] = [];
  for (const event of events) {
    const last = blocks.at(-1);
    const kind = event.event_kind;
    if ((kind === "assistant_delta" || kind === "thought_delta") && last?.event.event_kind === kind) {
      last.text += eventText(event);
    } else {
      blocks.push({ event, text: eventText(event) });
    }
  }
  return blocks.map(({ event, text }) => {
    const key = event.seq;
    switch (event.event_kind) {
      case "user_message": return <p key={key} className="message user">{text}</p>;
      case "assistant_delta": return <p key={key} className="message">{text}</p>;
      case "thought_delta": return <details key={key}><summary>思考过程</summary><p className="message">{text}</p></details>;
      case "tool_call":
      case "tool_result": return <details key={key} className="tool">
        <summary>{event.event_kind === "tool_call" ? "工具调用" : "工具结果"} · {text.slice(0, 72)}</summary>
        <pre>{JSON.stringify(event.payload, null, 2)}</pre>
      </details>;
      case "turn_failed": {
        const p = event.payload;
        if (p && typeof p === "object" && !Array.isArray(p) && p.stop_reason === "quota_exhausted") {
          return <p role="alert" key={key}>配额已耗尽 · {String(p.reason)}</p>;
        }
        return <p role="alert" key={key}>执行失败 · {text}</p>;
      }
      case "turn_completed": {
        const p = event.payload;
        if (!events.some(e => e.event_kind === "assistant_delta") && p && typeof p === "object"
          && !Array.isArray(p) && typeof p.final_text === "string") {
          return <p key={key} className="message">{p.final_text}</p>;
        }
        return null;
      }
      case "turn_cancelled": return <p className="meta" key={key}>本轮已中止</p>;
      case "permission_requested": return <p className="meta" key={key}>请求权限 · {text}</p>;
    }
  });
}

export function Timeline({ events, onRollback, busy }: {
  events: ThreadEvent[];
  onRollback: (turnId: string) => void;
  busy: boolean;
}) {
  const [selected, setSelected] = useState<string>();
  const visible = useMemo(() => projectVisibleEvents(events), [events]);
  const turns = new Map<string, ThreadEvent[]>();
  for (const event of visible) {
    if (event.event_kind === "model_changed" || event.event_kind === "rolled_back") continue;
    const items = turns.get(event.turn_id) ?? [];
    items.push(event);
    turns.set(event.turn_id, items);
  }
  return <>
    {[...turns].map(([id, items]) => {
      const date = new Date(items[0]!.created_at_ms);
      return <article key={id} className="turn">
        <div className="row meta">
          <time className="grow" dateTime={date.toISOString()}>{date.toLocaleString()}</time>
          <Button disabled={busy} onClick={() => setSelected(id)}><Undo2 /> 回滚到此轮前</Button>
        </div>
        <TurnContent events={items} />
      </article>;
    })}
    <Dialog title="回滚到此轮前？" open={!!selected && turns.has(selected)} onOpenChange={() => setSelected(undefined)}>
      <p>工作区将恢复到该轮开始前的快照，此轮及后续对话将从时间线移除。</p>
      <div className="row justify-end">
        <Button onClick={() => setSelected(undefined)}>取消</Button>
        <Button className="primary" disabled={busy} onClick={() => {
          onRollback(selected!);
          setSelected(undefined);
        }}>确认回滚</Button>
      </div>
    </Dialog>
  </>;
}
