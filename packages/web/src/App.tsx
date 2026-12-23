import { useEffect, useRef, useState } from "react";
import {
  FileDiff, Inbox as InboxIcon, MessageSquare, MessagesSquare, Moon, Plus, Settings2, Sun, X,
} from "lucide-react";
import type {
  ClientOptions, DiffFile, HitchRpcClient, PermissionRequest, ReviewBatchSubmission, ThreadSummary, ThreadTurnParams,
} from "@hitch/protocol";
import {
  adapterKey, AnnotateDiffView, Badge, Button, Composer, eventText, Inbox, type Message, type ReviewDraft,
  Settings, Tabs, Timeline, Workbench,
} from "@hitch/ui-core";
import { useGateway } from "./useGateway";
import { useTheme } from "./theme";

const navigation = [
  ["studio", "对话", MessagesSquare], ["inbox", "审批", InboxIcon],
  ["diff", "变更", FileDiff], ["settings", "设备设置", Settings2],
] as const;
const status = { connected: "已连接", connecting: "连接中", reconnecting: "重新连接中", disconnected: "已断开" };

type ReviewProps = ThreadTurnParams & {
  client: HitchRpcClient;
  draft: ReviewDraft;
  busy: boolean;
  onDraft: (draft: ReviewDraft) => void;
  onSubmitReviewBatch: (batch: ReviewBatchSubmission) => void;
};

function WorkspaceReview({ client, thread_id, turn_id, ...props }: ReviewProps) {
  const [files, setFiles] = useState<DiffFile[]>();
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let current = true;
    setError("");
    setFiles(undefined);
    client.workspaceDiff({ thread_id, turn_id }).then(
      result => { if (current) setFiles(result); },
      cause => { if (current) setError(cause.message); },
    );
    return () => { current = false; };
  }, [client, thread_id, turn_id, refresh]);
  const reload = () => setRefresh(value => value + 1);
  if (error) return <div role="alert">{error}<Button onClick={reload}>刷新变更</Button></div>;
  if (!files) return <div className="page" role="status">正在读取变更…</div>;
  // workspace.diff compares with HEAD and exposes no checkpoint OID.
  return <AnnotateDiffView {...props} files={files} onRefresh={reload} target={{ thread_id, turn_id, git_tree_oid: "HEAD" }} />;
}

export function App({ socketFactory, onBackgroundPermission }: {
  socketFactory?: ClientOptions["socketFactory"];
  onBackgroundPermission?: (request: PermissionRequest) => void;
}) {
  const gateway = useGateway(socketFactory, onBackgroundPermission);
  const { client, run, snapshot, providers, requests, threads, busy, state, nodes } = gateway;
  const { dark, toggleTheme } = useTheme();
  const [page, setPage] = useState("studio");
  const [inspector, setInspector] = useState(() => !window.matchMedia("(max-width: 1000px)").matches);
  const [tab, setTab] = useState("thread");
  const [id, setId] = useState("");
  const unsubscribe = useRef<() => Promise<void>>(undefined);
  const [message, setMessage] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [reviews, setReviews] = useState<Record<string, ReviewDraft>>({});
  const [sent, setSent] = useState("");
  const review = reviews[id] ?? { annotations: [], summary: "" };
  const thread = threads.find(t => t.thread_id === id);
  const events = gateway.events[id] ?? [];
  const last = events.at(-1);
  const turn = events.findLast(event => event.event_kind !== "model_changed" && event.event_kind !== "rolled_back");
  const active = last && !["turn_cancelled", "turn_failed", "turn_completed", "rolled_back", "model_changed"].includes(last.event_kind);
  const scroll = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useEffect(() => {
    if (pinned.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [last, page]);

  function title(t: ThreadSummary) {
    const prompt = gateway.events[t.thread_id]?.find(event => event.event_kind === "user_message");
    return prompt ? eventText(prompt) : adapterKey(t.adapter) + " · " + t.thread_id.slice(0, 8);
  }

  function openThread(next?: ThreadSummary, keepMessage = false, release?: () => Promise<void>) {
    unsubscribe.current?.().catch(error => gateway.setError(error.message));
    unsubscribe.current = release;
    pinned.current = true;
    if (!keepMessage) setMessage("");
    setPage("studio");
    setId(next?.thread_id ?? "");
  }

  async function selectThread(next: ThreadSummary, keepMessage = false) {
    if (next.origin_node_id !== snapshot?.node_id) await gateway.loadNode(next.origin_node_id);
    const subscription = client.threadSubscribe({ thread_id: next.thread_id, after_seq: 0 });
    try {
      await subscription;
    } catch (error) {
      await subscription.unsubscribe();
      throw error;
    }
    openThread(next, keepMessage, subscription.unsubscribe);
  }

  function send({ adapter, text, model, effort }: Message) {
    return run(async () => {
      pinned.current = true;
      if (active) {
        await client.threadSteer({ thread_id: id, text });
        return;
      }
      let current = thread;
      if (!current || adapterKey(current.adapter) !== adapterKey(adapter)) {
        current = await client.threadCreate({
          target_node_id: snapshot!.node_id, adapter, thread_kind: "direct", permission_mode: "ask",
          mount_id: null, project_id: null, issue_id: null, bot_id: null,
        });
        const created = current;
        gateway.setThreads(rows => [created, ...rows]);
        await selectThread(created, true);
      }
      const thread_id = current.thread_id;
      if (model) await client.threadSetModel({ thread_id, adapter, model, effort });
      await client.threadPrompt({ thread_id, text });
    });
  }

  function cancel(params: ThreadTurnParams) {
    void run(async () => {
      await client.threadCancel(params);
      await gateway.refreshInbox();
    });
  }

  function rollback(turn_id: string) {
    void run(async () => {
      await client.threadRollback({ thread_id: id, turn_id });
      await gateway.refreshInbox();
    });
  }

  function showDiff() {
    setPage("diff");
    setInspector(false);
    setTab("thread");
  }

  function submitReview(batch: ReviewBatchSubmission) {
    void run(async () => {
      await client.workspaceSubmitReviewBatch(batch);
      setReviews(current => {
        const next = { ...current };
        delete next[batch.thread_id];
        return next;
      });
      setSent(batch.thread_id);
    });
  }

  const diff = !thread ? <p className="page meta">选择对话以查看变更</p>
    : !turn ? <p className="page meta">此对话暂无可审阅的轮次</p>
    : <WorkspaceReview key={id + "/" + turn.turn_id} client={client} thread_id={id}
        turn_id={turn.turn_id} busy={busy} draft={review}
        onDraft={next => {
          setSent("");
          setReviews(current => ({ ...current, [id]: next }));
        }} onSubmitReviewBatch={submitReview} />;

  const feedback = sent && sent === id && <div className="row review-sent" role="status">
    <span className="grow">已打回原会话</span>
    <Button onClick={() => {
      pinned.current = true;
      setSent("");
      setPage("studio");
      setInspector(false);
      setTab("thread");
    }}>查看对话</Button>
  </div>;

  const error = gateway.error && <div role="alert" className="row">
    <span className="grow">{gateway.error}</span>
    <Button aria-label="关闭错误" onClick={() => gateway.setError("")}><X /></Button>
  </div>;
  const reviewingInInspector = inspector && tab === "diff" && page !== "diff";

  const rail = <>
    <img src={"/icons/icon-" + (dark ? "dark" : "light") + "-64x64.png"} width="30" height="30" alt="Hitch" />
    {navigation.map(([key, label, Icon]) => <Button key={key} aria-label={label} title={label}
      aria-pressed={page === key || (key === "diff" && inspector && tab === "diff")}
      onClick={() => {
        if (key === "diff" && thread) {
          showDiff();
        } else if (key === "diff") {
          setInspector(true);
          setTab("diff");
        } else {
          setPage(key);
          setTab("thread");
        }
      }}>
      <Icon />
      {key === "inbox" && requests.length > 0 && <span className="count">{requests.length}</span>}
    </Button>)}
    <Button aria-label={dark ? "切换浅色" : "切换深色"} onClick={toggleTheme}>{dark ? <Sun /> : <Moon />}</Button>
  </>;

  const sidebar = <>
    <div className="row brand">Hitch</div>
    <Button className="new" onClick={() => openThread()} disabled={busy}><Plus /> 新建对话</Button>
    <h2 className="meta">最近对话</h2>
    {threads.map(t => <Button key={t.thread_id} className="thread" aria-pressed={t.thread_id === id}
      disabled={busy} onClick={() => run(() => selectThread(t))}>
      <MessageSquare /><span className="truncate">{title(t)}</span>
    </Button>)}
    {!threads.length && <p className="meta">暂无对话</p>}
  </>;

  const details = <Tabs.Root value={tab} onValueChange={setTab}>
    <Tabs.List className="row" aria-label="检查器">
      <Tabs.Trigger value="thread">对话信息</Tabs.Trigger>
      <Tabs.Trigger value="diff">Diff{review.annotations.length ? " · " + review.annotations.length : ""}</Tabs.Trigger>
    </Tabs.List>
    <Tabs.Content value="thread">
      {snapshot && <><h2>目标设备</h2><p>{snapshot.display_name} · {snapshot.os_arch}</p></>}
      {thread && <>
        <h2>线程</h2><p>{thread.thread_id}</p>
        <h2>引擎</h2><p>{adapterKey(thread.adapter)}</p>
        <h2>工作区</h2><p>{thread.workspace_path ?? "未挂载"}</p>
      </>}
    </Tabs.Content>
    <Tabs.Content value="diff" className="review-inspector">
      {thread && <Button onClick={showDiff}><FileDiff />展开审阅</Button>}
      {reviewingInInspector && <>{diff}{error}{feedback}</>}
    </Tabs.Content>
  </Tabs.Root>;

  return <Workbench rail={rail} sidebar={sidebar} inspector={details} inspectorOpen={inspector}
    onInspectorChange={setInspector}
    topbar={<>
      <h2 className="grow truncate">{page === "studio" && thread ? title(thread) : navigation.find(([key]) => key === page)?.[1]}</h2>
      <span className={"connection " + state}>{status[state]}</span>
    </>}>
    {!reviewingInInspector && error}
    {page === "diff" && <>{feedback}{diff}</>}
    {page === "inbox" && <Inbox requests={requests} threads={threads} busy={busy}
      drafts={drafts} onDraft={(key, value) => setDrafts({ ...drafts, [key]: value })}
      onCancel={cancel} onResolve={params => run(async () => {
        await client.inboxResolvePermission(params);
        setDrafts(previous => {
          const next = { ...previous };
          delete next[params.request_id];
          return next;
        });
        await gateway.refreshInbox();
      })} />}
    {page === "settings" && snapshot && <Settings key={snapshot.node_id} snapshot={snapshot} providers={providers}
      busy={busy} onRefresh={() => run(() => gateway.loadNode(snapshot.node_id))}
      onPatch={params => run(async () => {
        gateway.setSnapshot(await client.nodeSettingsPatch(params));
        gateway.setProviders(await client.builtinPiProvidersGet({ target_node_id: snapshot.node_id }));
      })}
      onProbe={() => run(async () => {
        const agent_probes = await client.nodeAgentsProbe({ target_node_id: snapshot.node_id });
        gateway.setSnapshot({ ...snapshot, agent_probes });
      })}
      onSave={params => run(async () => {
        const updated = await client.builtinPiProvidersPut(params);
        gateway.setProviders(updated);
        gateway.setSnapshot({ ...snapshot, builtin_pi_providers: updated.providers });
      })} />}
    <div className="studio" hidden={page !== "studio"}>
      {thread ? <div className="history" ref={scroll} onScroll={e => {
        const view = e.currentTarget;
        pinned.current = view.scrollHeight - view.scrollTop - view.clientHeight < 48;
      }}>
        <Timeline key={id} events={events} onRollback={rollback} busy={busy || !!active} />
      </div> : <div className="welcome">
        <img src="/icon.svg" width="44" height="44" alt="" />
        <h1>新建对话</h1>
        {snapshot && <Badge>{snapshot.display_name}</Badge>}
      </div>}
      {snapshot && <Composer key={snapshot.node_id + "/" + id} snapshot={snapshot} nodes={nodes}
        modelEvent={events.findLast(event => event.event_kind === "model_changed")}
        adapter={thread?.adapter} text={message} onTextChange={setMessage} busy={busy} onNodeChange={node => run(async () => {
          await gateway.loadNode(node);
          openThread(undefined, true);
        })} onSend={send} onCancel={active ? () => cancel({ thread_id: id, turn_id: last.turn_id }) : undefined} />}
    </div>
  </Workbench>;
}
