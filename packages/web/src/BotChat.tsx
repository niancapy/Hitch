import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BotDetails, BotWorkerRunItem } from "@hitch/protocol";
import { Button, Composer, Timeline, type OptimisticTimelineMessage } from "@hitch/ui-core";
import { requestId } from "./uuid";
import type { Gateway } from "./Bots";
import { WorkerReport } from "./BotWorkers";

type Mode = "send" | "consult";
type Receipt = { thread: string; message: OptimisticTimelineMessage };
export type BotConversation = {
  send?: Receipt;
  consult?: Receipt;
  drafts?: Record<Mode, string>;
  attempts?: Partial<Record<Mode, { id: string; text: string }>>;
  pendingId?: string;
  error?: string;
};

export function BotChat({ bot, gateway, hostLabel, online, onToggle, show, conversation, update, worker, back }: {
  worker?: BotWorkerRunItem; back: () => void;
  conversation?: BotConversation; update: (patch: BotConversation, settledId?: string) => void;
  bot: BotDetails; gateway: Gateway; hostLabel: string; online: boolean; onToggle: () => void; show: (tab: string, trigger: HTMLElement) => void;
}) {
  const { client } = gateway;
  const [mode, setMode] = useState<Mode>("send");
  const { drafts = { send: "", consult: "" }, attempts = {}, error } = conversation ?? {};
  const sending = !!conversation?.pendingId;
  const [replayError, setReplayError] = useState("");
  const [retry, setRetry] = useState(0);
  const history = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const receipt = worker ? undefined : conversation?.[mode];
  const thread = worker?.thread_id ?? receipt?.thread ?? (mode === "send" ? bot.home_thread_id : null);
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
    const attempt = attempts[mode];
    const id = attempt?.text === text ? attempt.id : requestId();
    update({ pendingId: id, error: "", attempts: { ...attempts, [mode]: { id, text } } });
    try {
      await gateway.requireHost(bot.host_node_id);
      const result = await client.botSend({ bot: bot.bot_id, text, mode, request_id: id });
      if (!result.accepted || result.bot_id !== bot.bot_id || result.host_node_id !== bot.host_node_id || !result.thread_id)
        throw new Error("宿主未确认本次发送，请重试。");
      pinned.current = true;
      update({
        [mode]: { thread: result.thread_id, message: { id, turnId: result.turn_id, text, createdAtMs: Date.now() } },
        drafts: { ...drafts, [mode]: "" }, attempts: { ...attempts, [mode]: undefined }, pendingId: undefined,
      }, id);
      if (replayError) setRetry(n => n + 1);
    } catch (cause) {
      update({ error: String(cause), pendingId: undefined }, id);
    }
  }

  return <section className="studio bot-chat" aria-label="Bot 对话">
    <header className="bot-head">
      <div className="grow">
        <h1>{bot.name}</h1>
        <small>@{bot.slug || bot.bot_id} · {hostLabel}</small>
      </div>
      {worker ? <Button onClick={back}>返回 Bot 对话</Button> : <>
        <div className="row" role="group" aria-label="对话模式">
          {(["send", "consult"] as const).map(value => <Button key={value} aria-pressed={mode === value}
            disabled={sending} onClick={() => { setMode(value); update({ error: "" }); pinned.current = true; }}>
            {value === "send" ? "私聊" : "只读咨询"}
          </Button>)}
        </div>
        <Button disabled={!online || gateway.busy || sending} onClick={onToggle}>{sleeping ? "唤醒" : "休眠"}</Button>
        <Button onClick={e => show("home", e.currentTarget)}>例程</Button>
        <Button onClick={e => show("files", e.currentTarget)}>SOUL 与记忆</Button>
        <Button onClick={e => show("settings", e.currentTarget)}>编辑设置</Button>
      </>}
    </header>
    {!worker && mode === "consult" && <p className="bot-notice">每次咨询单独运行，不写入私聊或记忆。这里只显示最近一次咨询。</p>}
    <div className="history" ref={history} onScroll={event => {
      const el = event.currentTarget;
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 56;
    }}>
      {!worker && !receipt && !events.length && bot.description && <p className="bot-notice">{bot.description}</p>}
      <Timeline key={thread} events={events} busy={sending} turnWaitState={thread ? gateway.getTurnClockSnapshot(thread) : undefined}
        optimisticMessages={receipt ? [receipt.message] : undefined} />
      {worker && <WorkerReport run={worker} />}
    </div>
    {replayError && <p role="alert">对话加载失败 · {replayError} <Button onClick={() => setRetry(n => n + 1)}>重试加载</Button></p>}
    {!online ? <p role="alert">宿主设备离线或状态未确认，请刷新后重试。<Button onClick={() => gateway.refreshBots(true)}>刷新</Button></p>
      : !bot.home_thread_id ? <p role="alert">此 Bot 尚未绑定主线程。</p>
      : sleeping && <p className="bot-notice">Bot 已休眠，唤醒后可继续发送。</p>}
    {!worker && <>
      {error && <p role="alert">{error}</p>}
      <Composer text={drafts[mode]} onTextChange={text => update({ drafts: { ...drafts, [mode]: text } })}
        onSendText={send} disabled={disabled} />
    </>}
  </section>;
}
