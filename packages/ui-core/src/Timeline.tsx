import { useState } from "react";
import { Undo2 } from "lucide-react";
import type { ThreadEvent } from "@hitch/protocol";
import { Button, Dialog } from "./primitives";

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
  const turns = new Map<string, ThreadEvent[]>();
  for (const event of events) {
    if (event.event_kind === "model_changed") continue;
    if (event.event_kind === "rolled_back") {
      const ids = [...turns.keys()];
      const index = ids.indexOf(event.turn_id);
      if (index >= 0) for (const id of ids.slice(index)) turns.delete(id);
      continue;
    }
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
