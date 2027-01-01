import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BotDetails } from "@hitch/protocol";
import { Button, Composer, Timeline, type OptimisticTimelineMessage } from "@hitch/ui-core";
import type { Gateway } from "./Bots";

type Mode = "send" | "consult";
type Receipt = { thread: string; message: OptimisticTimelineMessage };

function requestId() {
  // LAN HTTP may lack randomUUID. The host accepts UUID strings only.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  return Array.from(bytes, (b, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + b.toString(16).padStart(2, "0")).join("");
}

export function BotChat({ bot, gateway, hostLabel, online, onToggle, onMind }: {
  bot: BotDetails; gateway: Gateway; hostLabel: string; online: boolean; onToggle: () => void; onMind: () => void;
}) {
  const { client } = gateway;
  const [mode, setMode] = useState<Mode>("send");
  const [drafts, setDrafts] = useState({ send: "", consult: "" });
  const [receipts, setReceipts] = useState<Partial<Record<Mode, Receipt>>>({});
  const attempts = useRef<Partial<Record<Mode, { id: string; text: string }>>>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [replayError, setReplayError] = useState("");
  const [retry, setRetry] = useState(0);
  const history = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const receipt = receipts[mode];
  const thread = receipt?.thread ?? (mode === "send" ? bot.home_thread_id : null);
  const events = thread ? gateway.getThreadEventsSnapshot(thread) : [];
  const sleeping = bot.sleep_status === "sleeping";
  const disabled = !online || sending || sleeping || !bot.home_thread_id;

  useEffect(() => {
    setReplayError("");
    pinned.current = true;
    if (!thread || !online) return;
    let live = true;
    const sub = client.threadSubscribe({ thread_id: thread, after_seq: 0 });
    sub.catch(cause => { if (live) setReplayError(String(cause)); });
    return () => {
      live = false;
      sub.unsubscribe().catch(cause => { if (client.state === "connected") gateway.setError(String(cause)); });
    };
  }, [client, thread, online, retry]);

  useLayoutEffect(() => {
    if (history.current && pinned.current) history.current.scrollTop = history.current.scrollHeight;
  }, [thread, events, receipt]);

  async function send(text: string) {
    if (disabled) return;
    setError("");
    setSending(true);
    try {
      await gateway.requireHost(bot.host_node_id);
      const attempt = attempts.current[mode];
      const id = attempt?.text === text ? attempt.id : requestId();
      attempts.current[mode] = { id, text };
      const result = await client.botSend({ bot: bot.bot_id, text, mode, request_id: id });
      if (!result.accepted || result.bot_id !== bot.bot_id || result.host_node_id !== bot.host_node_id || !result.thread_id)
        throw new Error("宿主未确认本次发送，请重试。");
      delete attempts.current[mode];
      pinned.current = true;
      setReceipts(current => ({ ...current, [mode]: {
        thread: result.thread_id, message: { id, turnId: result.turn_id, text, createdAtMs: Date.now() },
      } }));
      setDrafts(current => ({ ...current, [mode]: "" }));
      if (replayError) setRetry(n => n + 1);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSending(false);
    }
  }

  return <section className="studio bot-chat" aria-label="Bot 对话">
    <header className="bot-head">
      <div className="grow">
        <h1>{bot.name}</h1>
        <small>@{bot.slug || bot.bot_id} · {hostLabel}</small>
      </div>
      <div className="row" role="group" aria-label="对话模式">
        {(["send", "consult"] as const).map(value => <Button key={value} aria-pressed={mode === value}
          disabled={sending} onClick={() => { setMode(value); setError(""); pinned.current = true; }}>
          {value === "send" ? "私聊" : "只读咨询"}
        </Button>)}
      </div>
      <Button disabled={!online || gateway.busy || sending} onClick={onToggle}>{sleeping ? "唤醒" : "休眠"}</Button>
      <Button onClick={onMind}>SOUL 与记忆</Button>
    </header>
    {mode === "consult" && <p className="bot-notice">每次咨询单独运行，不写入私聊或记忆。这里只显示最近一次咨询。</p>}
    <div className="history" ref={history} onScroll={event => {
      const el = event.currentTarget;
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 56;
    }}>
      {!receipt && !events.length && bot.description && <p className="bot-notice">{bot.description}</p>}
      <Timeline key={thread} events={events} busy={sending} turnWaitState={thread ? gateway.getTurnClockSnapshot(thread) : undefined}
        optimisticMessages={receipt ? [receipt.message] : undefined} />
    </div>
    {replayError && <p role="alert">对话加载失败 · {replayError} <Button onClick={() => setRetry(n => n + 1)}>重试加载</Button></p>}
    {!online ? <p role="alert">宿主设备离线，请在设备上线后重试。<Button onClick={() => gateway.refreshBots(true)}>刷新</Button></p>
      : !bot.home_thread_id ? <p role="alert">此 Bot 尚未绑定主线程。</p>
      : sleeping && <p className="bot-notice">Bot 已休眠，唤醒后可继续发送。</p>}
    {error && <p role="alert">{error}</p>}
    <Composer text={drafts[mode]} onTextChange={text => setDrafts(old => ({ ...old, [mode]: text }))}
      onSendText={send} disabled={disabled} />
  </section>;
}
