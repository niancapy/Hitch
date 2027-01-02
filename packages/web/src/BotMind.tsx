import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BotDetails, BotMindFileEntry, BotMindTopicGetResult, BotMemoryHit, BotMindDocuments, BotMindHistoryResult } from "@hitch/protocol";
import { Button, Input, Tabs, Textarea } from "@hitch/ui-core";
import type { Gateway } from "./Bots";
import { useEditorMounted } from "./useChatInspector";

const tabs = { soul_md: "SOUL.md", memory_md: "MEMORY.md", search: "检索与遗忘", history: "修订历史" };
type DocumentKey = "soul_md" | "memory_md";

type DraftFields = Partial<Record<DocumentKey, string>>;
export type MindDraft = { fields: DraftFields; onSaved?: (key: DocumentKey, value: string) => void };

export function BotMind({ bot, gateway, online, close, drafts, file }: {
  drafts: Map<string, MindDraft>; file: string;
  bot: BotDetails; gateway: Gateway; online: boolean; close: () => void;
}) {
  const { client } = gateway;
  const { bot_id } = bot;
  const mounted = useEditorMounted();
  const [docs, setDocs] = useState<BotMindDocuments>();
  const [history, setHistory] = useState<BotMindHistoryResult>();
  const [draft, setDraft] = useState<DraftFields>(() => drafts.get(bot_id)?.fields ?? {});
  const [active, setActive] = useState(file);
  const [entries, setEntries] = useState<BotMindFileEntry[]>([]);
  const [preview, setPreview] = useState<BotMindTopicGetResult>();
  const [previewError, setPreviewError] = useState("");
  useEffect(() => {
    setPreviewError("");
    if (!online || !entries.some(row => row.path === active)) return;
    let live = true;
    setPreview(undefined);
    client.botMindTopicGet({ bot_id, path: active }).then(result => {
      if (result.bot_id !== bot_id || result.host_node_id !== bot.host_node_id || result.path !== active)
        throw new Error("文件归属不匹配");
      if (live) setPreview(result);
    }).catch(cause => { if (live) setPreviewError(String(cause)); });
    return () => { live = false; };
  }, [active, entries, online, client, bot_id, bot.host_node_id]);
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
    const [files, revisions, list] = await Promise.allSettled([
      client.botMindGet({ bot_id }), client.botMindHistory({ bot_id }),
      client.botMindListFiles({ bot_id }).then(result => {
        if (result.bot_id !== bot_id || result.host_node_id !== bot.host_node_id) throw new Error("文件归属不匹配");
        return result.files;
      }),
    ]);
    if (current !== version.current) return;
    setLoading(false);
    if (files.status === "fulfilled") setDocs(files.value);
    else setDocs(undefined);
    if (revisions.status === "fulfilled") setHistory(revisions.value);
    else setHistory(undefined);
    setEntries(list.status === "fulfilled" ? list.value : []);
    const failure = [files, revisions, list].find(result => result.status === "rejected");
    if (failure) setError("刷新失败，请重试 · " + failure.reason);
  }

  useLayoutEffect(() => {
    if (online) void refresh();
    return () => { version.current++; };
  }, [online]);

  // A save can finish after the same Bot has reopened in a new editor.
  useLayoutEffect(() => {
    const entry: MindDraft = {
      fields: draft,
      onSaved(key, value) {
        setDraft(entry.fields);
        if (loading && online) void refresh();
        else setDocs(prev => prev && { ...prev, [key]: value });
      },
    };
    drafts.set(bot_id, entry);
    return () => { delete entry.onSaved; };
  }, [bot_id, drafts, draft, loading, online]);

  async function run(action: () => Promise<void>) {
    if (disabled) return;
    setError("");
    setNotice("");
    setBusy(true);
    const current = version.current;
    try {
      await gateway.requireHost(bot.host_node_id);
      if (current !== version.current) return;
      await action();
      setConfirm("");
    } catch (cause) {
      const message = /secret|redact/i.test(String(cause)) ? "检测到密钥或敏感信息，请脱敏后重试。" : String(cause);
      if (mounted.current) setError(message);
      else gateway.setError(message);
    } finally {
      setBusy(false);
    }
  }

  async function save(key: DocumentKey) {
    const value = draft[key];
    if (value === undefined) return;
    const current = version.current;
    const saved = await client.botMindPut({ bot_id, [key]: value });
    if (saved.bot_id !== bot_id) throw new Error("文件归属不匹配");
    const latest = drafts.get(bot_id);
    const next = { ...latest?.fields };
    delete next[key];
    if (current !== version.current) {
      if (saved[key] === value && latest?.fields[key] === value) {
        latest.fields = next;
        latest.onSaved?.(key, value);
      }
      return;
    }
    setDocs(saved);
    setDraft(next);
    await refresh(saved[key] === value ? "已保存" : "宿主已处理或脱敏内容，请核对保存结果。");
  }

  const alert = error || previewError;
  const topic = query.trim();
  const blocked = disabled || dirty;
  const topics = entries.filter(entry => entry.kind === "topic");
  function entryButton(row: BotMindFileEntry) {
    const key = row.kind === "soul" ? "soul_md" : row.kind === "memory" ? "memory_md" : row.path;
    return <button type="button" className="inspector-row" key={row.path} aria-pressed={active === key}
      onClick={() => { setActive(key); setConfirm(""); }}>{row.path}<small>{row.size_bytes} B</small></button>;
  }
  return <Tabs.Root className="bot-mind" value={active} onValueChange={value => { setActive(value); setConfirm(""); setNotice(""); }}>
      <div className="inspector-list">
        {entries.filter(row => row.kind !== "topic").map(entryButton)}
        {!!topics.length && <details open><summary>memory</summary>{topics.map(entryButton)}</details>}
      </div>
      {entries.some(row => row.path === active) && <section aria-label="只读预览">
        <h3>{active} · 只读</h3>
        {preview?.path === active && <>
          {preview.truncated && <p>内容已截断</p>}
          <pre>{preview.content}</pre>
        </>}
      </section>}
      <Tabs.List aria-label="SOUL 与记忆">
        {Object.entries(tabs).map(([key, name]) => <Tabs.Trigger key={key} value={key}>{name}</Tabs.Trigger>)}
      </Tabs.List>
      {!online && <p role="alert">宿主设备离线或状态未确认，暂时无法读写。<Button onClick={() => gateway.refreshBots(true)}>刷新设备</Button></p>}
      {online && loading && <p role="status">读取中…</p>}
      {notice && <p role="status">{notice}</p>}
      {alert && <p role="alert">{alert} <Button disabled={disabled} onClick={() => refresh()}>刷新</Button></p>}
      {confirm === "discard" && <div className="row flex-wrap">放弃未保存的修改？
        <Button onClick={() => setConfirm("")}>继续编辑</Button>
        <Button className="danger" onClick={() => { drafts.delete(bot_id); close(); }}>放弃修改</Button>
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
      {dirty && <div>有未保存的修改。遗忘或回滚前请先保存。
        <Button disabled={busy} onClick={() => setConfirm("discard")}>放弃草稿…</Button>
      </div>}
    </Tabs.Root>;
}
