import { useEffect, useRef, useState } from "react";
import type { BotDetails, BotMemoryHit, BotMindDocuments, BotMindHistoryResult } from "@hitch/protocol";
import { Button, Input, Sheet, Tabs, Textarea } from "@hitch/ui-core";
import type { Gateway } from "./Bots";

const tabs = { soul_md: "SOUL.md", memory_md: "MEMORY.md", search: "检索与遗忘", history: "修订历史" };
type DocumentKey = "soul_md" | "memory_md";

export function BotMind({ bot, gateway, online, close }: {
  bot: BotDetails; gateway: Gateway; online: boolean; close: () => void;
}) {
  const { client } = gateway;
  const { bot_id } = bot;
  const [docs, setDocs] = useState<BotMindDocuments>();
  const [history, setHistory] = useState<BotMindHistoryResult>();
  const [draft, setDraft] = useState<Partial<Record<DocumentKey, string>>>({});
  const dirty = Object.keys(draft).length > 0;
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<BotMemoryHit[]>();
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const version = useRef(0);
  const disabled = !online || loading || busy;

  async function refresh(done = "") {
    const current = ++version.current;
    setLoading(true);
    setError("");
    setNotice(done);
    const [files, revisions] = await Promise.allSettled([
      client.botMindGet({ bot_id }), client.botMindHistory({ bot_id }),
    ]);
    if (current !== version.current) return;
    setLoading(false);
    if (files.status === "fulfilled") setDocs(files.value);
    else setDocs(undefined);
    if (revisions.status === "fulfilled") setHistory(revisions.value);
    else setHistory(undefined);
    const failure = [files, revisions].find(result => result.status === "rejected");
    if (failure) setError("刷新失败，请重试 · " + failure.reason);
  }

  useEffect(() => {
    if (online) void refresh();
    return () => { version.current++; };
  }, [online]);

  async function run(action: () => Promise<void>) {
    if (disabled) return;
    setError("");
    setNotice("");
    setBusy(true);
    try {
      await gateway.requireHost(bot.host_node_id);
      await action();
      setConfirm("");
    } catch (cause) {
      setError(/secret|redact/i.test(String(cause)) ? "检测到密钥或敏感信息，请脱敏后重试。" : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function save(key: DocumentKey) {
    const value = draft[key];
    if (value === undefined) return;
    const saved = await client.botMindPut({ bot_id, [key]: value });
    setDocs(saved);
    setDraft(current => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    await refresh(saved[key] === value ? "已保存" : "宿主已处理或脱敏内容，请核对保存结果。");
  }

  const topic = query.trim();
  const blocked = disabled || dirty;
  return <Sheet title={"SOUL 与记忆 · " + bot.name} side="right" open onOpenChange={() => {
    if (busy && online) return;
    if (dirty) setConfirm("discard");
    else close();
  }}>
    <Tabs.Root className="bot-mind" defaultValue="soul_md" onValueChange={() => { setConfirm(""); setNotice(""); }}>
      <Tabs.List aria-label="SOUL 与记忆">
        {Object.entries(tabs).map(([key, name]) => <Tabs.Trigger key={key} value={key}>{name}</Tabs.Trigger>)}
      </Tabs.List>
      {!online && <p role="alert">宿主设备离线或状态未确认，暂时无法读写。<Button onClick={() => gateway.refreshBots(true)}>刷新设备</Button></p>}
      {online && loading && <p role="status">读取中…</p>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error} <Button disabled={disabled} onClick={() => refresh()}>刷新</Button></p>}
      {confirm === "discard" && <div className="row flex-wrap">放弃未保存的修改？
        <Button onClick={() => setConfirm("")}>继续编辑</Button>
        <Button className="danger" onClick={close}>放弃修改</Button>
      </div>}
      {(["soul_md", "memory_md"] as const).map(key => <Tabs.Content key={key} value={key}>
        <Textarea rows={16} aria-label={tabs[key] + " 正文"} value={draft[key] ?? docs?.[key] ?? ""}
          disabled={disabled || !docs} onChange={e => {
            const next = { ...draft };
            if (e.target.value === docs?.[key]) delete next[key];
            else next[key] = e.target.value;
            setDraft(next);
            setNotice("");
          }} />
        <div className="row justify-end">
          <Button disabled={disabled || dirty} onClick={() => refresh()}>重新读取</Button>
          <Button className="primary" disabled={disabled || !docs || draft[key] === undefined}
            onClick={() => run(() => save(key))}>保存</Button>
        </div>
      </Tabs.Content>)}
      <Tabs.Content value="search">
        <form className="row flex-wrap" onSubmit={event => {
          event.preventDefault();
          if (topic) void run(async () => setHits(await client.botMemorySearch({ bot: bot_id, query: topic })));
        }}>
          <Input aria-label="事实或主题" placeholder="事实、主题或错题 ID" disabled={disabled} value={query}
            onChange={e => { setQuery(e.target.value); setHits(undefined); setConfirm(""); }} />
          <Button type="submit" disabled={disabled || !topic}>检索</Button>
          <Button disabled={blocked || !topic} onClick={() => setConfirm("forget")}>遗忘</Button>
        </form>
        {confirm === "forget" && <div>遗忘「{topic}」？修订历史仍会保留。
          <Button onClick={() => setConfirm("")}>取消</Button>
          <Button className="danger" disabled={blocked} onClick={() => run(async () => {
            const result = await client.botMemoryForget({ bot: bot_id, fact_or_topic: topic });
            if (!result.forgotten) throw new Error("未能遗忘，请核对事实或主题。");
            setHits(undefined);
            await refresh("已遗忘");
          })}>确认遗忘</Button>
        </div>}
        {hits?.length === 0 && <p>未找到匹配记忆</p>}
        {hits?.map((hit, i) => <article key={i}><small>{hit.path}</small><p>{hit.snippet}</p></article>)}
      </Tabs.Content>
      <Tabs.Content value="history">
        {history?.session_frozen && <p>当前会话已冻结，修改将在会话重建后生效。</p>}
        <Button disabled={disabled} onClick={() => refresh()}>刷新历史</Button>
        {history?.commits.length === 0 && <p>暂无修订</p>}
        {history?.commits.map(commit => <article key={commit.commit_oid}>
          <strong>{commit.message}</strong>
          <small>{new Date(commit.timestamp_ms).toLocaleString()} · {commit.commit_oid.slice(0, 8)}</small>
          <p>{commit.changed_paths.join(" · ")}</p>
          {confirm === commit.commit_oid ? <>
            <p>还原此版本的文档和遗忘记录？这会新增一条修订。</p>
            <Button onClick={() => setConfirm("")}>取消</Button>
            <Button className="danger" disabled={blocked} onClick={() => run(async () => {
              const result = await client.botMindRollback({ bot_id, commit_oid: commit.commit_oid });
              setHits(undefined);
              await refresh(result.session_frozen ? "已回滚，当前会话仍处于冻结状态。" : "已回滚");
            })}>确认回滚</Button>
          </> : <Button disabled={blocked} onClick={() => setConfirm(commit.commit_oid)}>回滚</Button>}
        </article>)}
      </Tabs.Content>
      {dirty && <small>有未保存的修改。遗忘或回滚前请先保存。</small>}
    </Tabs.Root>
  </Sheet>;
}
