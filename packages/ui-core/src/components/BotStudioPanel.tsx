import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AutonomyMode, BotDeviceBinding, BotMindDocuments, BotMindHistoryResult, BotMindRollbackParams, BotMindRollbackResult,
  BotMindUpdateParams, BotRecord, BotUpsertParams, ProjectSummary, ProjectTakeover, TakeoverBindParams,
  WorkerProfile,
} from "@hitch/protocol";
import {
  IconBots, IconClock, IconClose, IconGitBranch, IconLock, IconMoon, IconPlus, IconRefresh,
  IconRollback, IconSave, IconShieldCheck, IconSun, IconTrash, IconUnlink, IconUserCheck,
} from "../icons";
import type { Device } from "../Settings";
import { Badge, Button, Card, Input, Textarea } from "../primitives";

export type BotStudioPanelProps = {
  bots: BotRecord[];
  nodes: Device[];
  profiles: WorkerProfile[];
  projects: ProjectSummary[];
  takeovers: ProjectTakeover[];
  busy: boolean;
  bindingRevisions?: Record<string, number>;
  onBindingList?: (botId: string) => Promise<BotDeviceBinding[]>;
  onBindingDelete?: (bindingId: string) => Promise<void>;
  initialBotId?: string;
  onBotUpsert: (params: BotUpsertParams) => Promise<BotRecord | undefined>;
  onBotDelete: (botId: string) => Promise<boolean>;
  onBotWake: (botId: string) => Promise<boolean>;
  onBotSleep: (botId: string) => Promise<boolean>;
  onMindGet: (botId: string) => Promise<BotMindDocuments | undefined>;
  onMindPut: (params: BotMindUpdateParams) => Promise<BotMindDocuments | undefined>;
  onMindHistory?: (botId: string, limit?: number) => Promise<BotMindHistoryResult | undefined>;
  onMindRollback?: (params: BotMindRollbackParams) => Promise<BotMindRollbackResult | undefined>;
  onTakeoverBind: (params: TakeoverBindParams) => Promise<boolean>;
  onTakeoverUnbind: (takeoverId: string) => Promise<boolean>;
};

export function formatRelativeTime(timestampMs: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "未知时间";
  const diff = Math.max(0, nowMs - timestampMs);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const d = new Date(timestampMs);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

type BotDetailTab = "all" | "overview" | "mind" | "permissions";

const DETAIL_TABS: { key: BotDetailTab; label: string }[] = [
  { key: "all", label: "全部视图" },
  { key: "overview", label: "概览与接管" },
  { key: "mind", label: "SOUL / MEMORY 记忆编辑" },
  { key: "permissions", label: "可见节点与 Profile 权限" },
];

const AUTONOMY_MODES: { value: AutonomyMode; label: string }[] = [
  { value: "manual", label: "manual · 手动确认" },
  { value: "supervised", label: "supervised · 受控监督" },
  { value: "autonomous", label: "autonomous · 全自动自治" },
];

function randomId(prefix: string) {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return prefix + "-" + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function BotForm({ initial, nodes, profiles, busy, onSave, onCancel }: {
  initial?: BotRecord;
  nodes: Device[];
  profiles: WorkerProfile[];
  busy: boolean;
  onSave: (params: BotUpsertParams) => Promise<BotRecord | undefined>;
  onCancel: () => void;
}) {
  const [botId] = useState(() => initial?.bot_id ?? randomId("bot"));
  const [name, setName] = useState(initial?.name ?? "");
  const [hostNodeId, setHostNodeId] = useState(initial?.host_node_id ?? nodes[0]?.id ?? "");
  const [defaultProfile, setDefaultProfile] = useState(initial?.default_profile ?? profiles[0]?.profile_id ?? "default");
  const [visibleNodes, setVisibleNodes] = useState<string[]>(
    () => initial?.visible_nodes ?? (nodes[0] ? [nodes[0].id] : []),
  );

  const hostOptions = useMemo(() => {
    if (!hostNodeId || nodes.some(n => n.id === hostNodeId)) return nodes;
    return [{ id: hostNodeId, name: hostNodeId, online: false }, ...nodes];
  }, [nodes, hostNodeId]);

  const fenceNodes = useMemo(() => {
    const known = new Map(nodes.map(n => [n.id, n]));
    for (const id of visibleNodes) {
      if (!known.has(id)) known.set(id, { id, name: id, online: false });
    }
    return Array.from(known.values());
  }, [nodes, visibleNodes]);

  function toggleVisible(nodeId: string, checked: boolean) {
    setVisibleNodes(current => checked
      ? (current.includes(nodeId) ? current : [...current, nodeId])
      : current.filter(id => id !== nodeId));
  }

  return <Card>
    <form className="stack" onSubmit={async event => {
      event.preventDefault();
      if (busy || !name.trim() || !hostNodeId.trim() || !defaultProfile.trim()) return;
      const saved = await onSave({
        bot_id: botId,
        name: name.trim(),
        host_node_id: hostNodeId.trim(),
        visible_nodes: visibleNodes,
        default_profile: defaultProfile.trim(),
        home_thread_id: initial?.home_thread_id ?? null,
      });
      if (saved) onCancel();
    }}>
      <div className="row">
        <h2 className="grow">{initial ? "编辑常驻 Bot" : "新建常驻 Bot"}</h2>
        <Button aria-label="取消 Bot 表单" onClick={onCancel}><IconClose size={15} /></Button>
      </div>
      <fieldset className="stack" disabled={busy}>
        <div className="fields">
          <label>Bot 名称<Input required pattern=".*\S.*" value={name}
            onChange={e => setName(e.target.value)} placeholder="例如 Lead-Arch-Bot" /></label>
          <label>宿主节点
            {hostOptions.length ? <select aria-label="宿主节点" value={hostNodeId}
              onChange={e => setHostNodeId(e.target.value)}>
              {hostOptions.map(n => <option key={n.id} value={n.id}>{n.name} ({n.id})</option>)}
            </select> : <Input required value={hostNodeId} onChange={e => setHostNodeId(e.target.value)} />}
          </label>
          <label>默认工种
            {profiles.length ? <select aria-label="默认工种" value={defaultProfile}
              onChange={e => setDefaultProfile(e.target.value)}>
              {profiles.map(p => <option key={p.profile_id} value={p.profile_id}>{p.name}</option>)}
              {defaultProfile && !profiles.some(p => p.profile_id === defaultProfile) &&
                <option value={defaultProfile}>{defaultProfile}</option>}
            </select> : <Input required value={defaultProfile}
              onChange={e => setDefaultProfile(e.target.value)} placeholder="profile_id" />}
          </label>
        </div>

        <fieldset className="stack" aria-label="可见设备围栏">
          <div className="row flex-wrap">
            <legend className="meta grow row">
              <IconShieldCheck size={14} />
              <span>可见设备围栏（visible_nodes · 已选 {visibleNodes.length} 台）</span>
            </legend>
            <Button onClick={() => setVisibleNodes(fenceNodes.map(n => n.id))}>全选设备</Button>
            <Button onClick={() => setVisibleNodes(hostNodeId ? [hostNodeId] : [])}>仅宿主节点</Button>
          </div>
          {!fenceNodes.length ? <p className="meta">当前无可选设备</p> : <div className="row flex-wrap">
            {fenceNodes.map(node => <label className="row profile-choice" key={node.id}>
              <Input type="checkbox" checked={visibleNodes.includes(node.id)}
                onChange={e => toggleVisible(node.id, e.target.checked)} />
              <span>{node.name}</span>
              <Badge>{node.online ? "在线" : "离线"}</Badge>
            </label>)}
          </div>}
        </fieldset>

        <div className="row justify-end">
          <Button onClick={onCancel}>取消</Button>
          <Button type="submit" className="primary"
            disabled={!name.trim() || !hostNodeId.trim() || !defaultProfile.trim()}>
            保存 Bot
          </Button>
        </div>
      </fieldset>
    </form>
  </Card>;
}

type MindDraft = { soul_md: string; memory_md: string; dirty: boolean };

export function BotStudioPanel({
  bots, nodes, profiles, projects, takeovers, busy, initialBotId,
  onBotUpsert, onBotDelete, onBotWake, onBotSleep, onMindGet, onMindPut,
  onMindHistory, onMindRollback, onTakeoverBind, onTakeoverUnbind, onBindingList, onBindingDelete, bindingRevisions,
}: BotStudioPanelProps) {
  const activeBots = useMemo(() => bots.filter(b => !b.deleted), [bots]);
  const [selectedBotId, setSelectedBotId] = useState(initialBotId ?? "");
  const [detailTab, setDetailTab] = useState<BotDetailTab>("all");
  const [editing, setEditing] = useState<"new" | BotRecord | null>(null);
  const [confirmDeleteBotId, setConfirmDeleteBotId] = useState<string | null>(null);
  useEffect(() => {
    if (initialBotId) {
      setSelectedBotId(initialBotId);
      setEditing(null);
      setConfirmDeleteBotId(null);
    }
  }, [initialBotId]);

  const [bindings, setBindings] = useState<BotDeviceBinding[]>([]);
  const [bindingError, setBindingError] = useState("");
  const [removingByBot, setRemovingByBot] = useState<Record<string, boolean>>({});
  const [mindByBot, setMindByBot] = useState<Record<string, BotMindDocuments>>({});
  const [mindDrafts, setMindDrafts] = useState<Record<string, MindDraft>>({});
  const [mindStatus, setMindStatus] = useState("");
  const [mindError, setMindError] = useState("");
  const [mindLoading, setMindLoading] = useState(false);

  const [historyByBot, setHistoryByBot] = useState<Record<string, BotMindHistoryResult>>({});
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [confirmRollbackOid, setConfirmRollbackOid] = useState("");
  const [rollingBackOid, setRollingBackOid] = useState("");

  const [bindProjectId, setBindProjectId] = useState("");
  const [bindRole, setBindRole] = useState("lead");
  const [bindAutonomy, setBindAutonomy] = useState<AutonomyMode>("supervised");
  const [bindAllowedProfiles, setBindAllowedProfiles] = useState<string[]>([]);

  const selectedBot = activeBots.find(b => b.bot_id === selectedBotId) ?? activeBots[0];
  const activeBotId = selectedBot?.bot_id ?? "";
  const selectedBotIdRef = useRef(activeBotId);
  selectedBotIdRef.current = activeBotId;
  const mindLoadSeqRef = useRef(0);
  const historyReqSeqRef = useRef(0);
  const rollbackReqSeqRef = useRef(0);

  const effectiveBindProjectId = projects.some(p => p.project_id === bindProjectId)
    ? bindProjectId : (projects[0]?.project_id ?? "");

  useEffect(() => {
    setBindings([]);
    setBindingError("");
    if (!activeBotId || !onBindingList) return;
    let current = true;
    void onBindingList(activeBotId).then(rows => {
      if (current) setBindings(rows);
    }, cause => {
      if (current) setBindingError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { current = false; };
  }, [activeBotId, bindingRevisions?.[activeBotId]]);

  async function removeBinding(id: string) {
    if (!onBindingDelete || removingByBot[activeBotId]) return;
    setRemovingByBot(current => ({ ...current, [activeBotId]: true }));
    setBindingError("");
    try {
      await onBindingDelete(id);
      setBindings(rows => rows.filter(row => row.bot_id !== activeBotId || row.binding_id !== id));
    } catch (cause) {
      if (selectedBotIdRef.current === activeBotId) {
        setBindingError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      setRemovingByBot(current => ({ ...current, [activeBotId]: false }));
    }
  }

  const takeoversByBot = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of takeovers) {
      if (t.active) counts.set(t.bot_id, (counts.get(t.bot_id) ?? 0) + 1);
    }
    return counts;
  }, [takeovers]);

  useEffect(() => {
    const mindSeq = ++mindLoadSeqRef.current;
    const historySeq = ++historyReqSeqRef.current;
    rollbackReqSeqRef.current++;

    setMindStatus("");
    setMindError("");
    setHistoryError("");
    setConfirmRollbackOid("");
    setRollingBackOid("");
    setMindLoading(false);
    setHistoryLoading(false);
    setConfirmDeleteBotId(null);
    setEditing(current => (current && current !== "new" && current.bot_id !== activeBotId ? null : current));

    if (!activeBotId) return;

    const targetBotId = activeBotId;
    setMindLoading(true);
    void onMindGet(targetBotId).then(docs => {
      if (selectedBotIdRef.current !== targetBotId || mindLoadSeqRef.current !== mindSeq || !docs) return;
      setMindByBot(prev => ({ ...prev, [targetBotId]: docs }));
      setMindDrafts(prev => {
        if (prev[targetBotId]?.dirty) return prev;
        return { ...prev, [targetBotId]: { soul_md: docs.soul_md, memory_md: docs.memory_md, dirty: false } };
      });
    }).catch(error => {
      if (selectedBotIdRef.current === targetBotId && mindLoadSeqRef.current === mindSeq) {
        setMindError((error as Error).message);
      }
    }).finally(() => {
      if (selectedBotIdRef.current === targetBotId && mindLoadSeqRef.current === mindSeq) {
        setMindLoading(false);
      }
    });

    if (onMindHistory) {
      setHistoryLoading(true);
      void onMindHistory(targetBotId).then(history => {
        if (selectedBotIdRef.current !== targetBotId || historyReqSeqRef.current !== historySeq || !history) return;
        setHistoryByBot(prev => ({ ...prev, [targetBotId]: history }));
      }).catch(error => {
        if (selectedBotIdRef.current === targetBotId && historyReqSeqRef.current === historySeq) {
          setHistoryError("版本历史读取失败 · " + (error as Error).message);
        }
      }).finally(() => {
        if (selectedBotIdRef.current === targetBotId && historyReqSeqRef.current === historySeq) {
          setHistoryLoading(false);
        }
      });
    }
  }, [activeBotId]);

  function nodeName(id: string) { return nodes.find(n => n.id === id)?.name ?? id; }
  function profileName(id: string) { return profiles.find(p => p.profile_id === id)?.name ?? id; }
  function projectName(id: string) { return projects.find(p => p.project_id === id)?.name ?? id; }
  function botName(id: string) { return activeBots.find(b => b.bot_id === id)?.name ?? id; }

  const activeTakeovers = useMemo(
    () => takeovers.filter(t => t.active && t.bot_id === activeBotId),
    [takeovers, activeBotId],
  );
  const currentMind = activeBotId ? mindByBot[activeBotId] : undefined;
  const currentHistory = activeBotId ? historyByBot[activeBotId] : undefined;
  const currentDraft = activeBotId
    ? (mindDrafts[activeBotId] ?? { soul_md: currentMind?.soul_md ?? "", memory_md: currentMind?.memory_md ?? "", dirty: false })
    : { soul_md: "", memory_md: "", dirty: false };

  const soulHash = currentMind?.soul_sha256 || selectedBot?.soul_sha256 || "";
  const memoryHash = currentMind?.memory_sha256 || selectedBot?.memory_sha256 || "";

  async function refreshMindHistory(botId: string) {
    if (!onMindHistory) return;
    const historySeq = ++historyReqSeqRef.current;
    setHistoryError("");
    setHistoryLoading(true);
    try {
      const history = await onMindHistory(botId);
      if (selectedBotIdRef.current !== botId || historyReqSeqRef.current !== historySeq) return;
      if (history) {
        setHistoryByBot(prev => ({ ...prev, [botId]: history }));
      }
    } catch (error) {
      if (selectedBotIdRef.current !== botId || historyReqSeqRef.current !== historySeq) return;
      setHistoryError("版本历史读取失败 · " + (error as Error).message);
    } finally {
      if (selectedBotIdRef.current === botId && historyReqSeqRef.current === historySeq) {
        setHistoryLoading(false);
      }
    }
  }

  async function saveMind() {
    if (!selectedBot || busy) return;
    const targetBotId = selectedBot.bot_id;
    setMindStatus("");
    setMindError("");
    try {
      const updated = await onMindPut({
        bot_id: targetBotId,
        soul_md: currentDraft.soul_md,
        memory_md: currentDraft.memory_md,
      });
      if (selectedBotIdRef.current !== targetBotId) return;
      if (!updated) {
        setMindError("保存 SOUL.md / MEMORY.md 失败，当前编辑内容已保留。");
        return;
      }
      setMindByBot(prev => ({ ...prev, [targetBotId]: updated }));
      setMindDrafts(prev => ({
        ...prev,
        [targetBotId]: { soul_md: updated.soul_md, memory_md: updated.memory_md, dirty: false },
      }));
      setMindStatus("已保存 SOUL.md 与 MEMORY.md");
      if (onMindHistory) void refreshMindHistory(targetBotId);
    } catch (error) {
      if (selectedBotIdRef.current !== targetBotId) return;
      setMindError("保存失败，编辑内容已保留 · " + (error as Error).message);
    }
  }

  async function handleMindRollback(commitOid: string) {
    if (!selectedBot || !onMindRollback || busy || rollingBackOid) return;
    const targetBotId = selectedBot.bot_id;
    const rollbackSeq = ++rollbackReqSeqRef.current;
    setHistoryError("");
    setMindStatus("");
    setRollingBackOid(commitOid);
    try {
      let result: BotMindRollbackResult | undefined;
      try {
        result = await onMindRollback({ bot_id: targetBotId, commit_oid: commitOid });
      } catch (error) {
        if (selectedBotIdRef.current !== targetBotId || rollbackReqSeqRef.current !== rollbackSeq) return;
        setHistoryError("回滚失败 · " + (error as Error).message);
        return;
      }

      if (selectedBotIdRef.current !== targetBotId || rollbackReqSeqRef.current !== rollbackSeq) return;
      if (!result) {
        setHistoryError("回滚失败，未收到服务端确认。");
        return;
      }
      setConfirmRollbackOid("");

      const shortOid = result.rolled_back_to.slice(0, 7);
      const newShortOid = result.new_commit_oid.slice(0, 7);
      const mindSeq = ++mindLoadSeqRef.current;
      const historySeq = ++historyReqSeqRef.current;

      const [docsRes, historyRes] = await Promise.allSettled([
        onMindGet(targetBotId),
        onMindHistory ? onMindHistory(targetBotId) : Promise.resolve(undefined),
      ]);

      if (selectedBotIdRef.current !== targetBotId || rollbackReqSeqRef.current !== rollbackSeq) return;

      const refreshErrors: string[] = [];
      if (docsRes.status === "fulfilled") {
        if (docsRes.value && mindLoadSeqRef.current === mindSeq) {
          setMindByBot(prev => ({ ...prev, [targetBotId]: docsRes.value! }));
          setMindDrafts(prev => ({
            ...prev,
            [targetBotId]: { soul_md: docsRes.value!.soul_md, memory_md: docsRes.value!.memory_md, dirty: false },
          }));
        }
      } else {
        refreshErrors.push((docsRes.reason as Error)?.message ?? String(docsRes.reason));
      }

      if (historyRes.status === "fulfilled") {
        if (historyRes.value && historyReqSeqRef.current === historySeq) {
          setHistoryByBot(prev => ({ ...prev, [targetBotId]: historyRes.value! }));
        } else {
          setHistoryByBot(prev => {
            const existing = prev[targetBotId];
            return existing
              ? { ...prev, [targetBotId]: { ...existing, session_frozen: result!.session_frozen } }
              : prev;
          });
        }
      } else {
        setHistoryByBot(prev => {
          const existing = prev[targetBotId];
          return existing
            ? { ...prev, [targetBotId]: { ...existing, session_frozen: result!.session_frozen } }
            : prev;
        });
        refreshErrors.push((historyRes.reason as Error)?.message ?? String(historyRes.reason));
      }

      if (refreshErrors.length > 0) {
        setMindStatus(`已回滚至 ${shortOid}（新提交 ${newShortOid}），但刷新视图失败，请手动刷新`);
        setHistoryError(`已回滚至 ${shortOid}，但刷新视图失败，请手动刷新 · ${refreshErrors.join("；")}`);
      } else {
        setMindStatus(`已回滚至 ${shortOid}（新提交 ${newShortOid}）`);
      }
    } finally {
      if (selectedBotIdRef.current === targetBotId && rollbackReqSeqRef.current === rollbackSeq) {
        setRollingBackOid("");
      }
    }
  }

  const showOverview = detailTab === "all" || detailTab === "overview";
  const showMind = detailTab === "all" || detailTab === "mind";
  const showPermissions = detailTab === "all" || detailTab === "permissions";

  return <div className="page bot-studio">
    <header className="wb-header row flex-wrap">
      <div className="row grow">
        <span className="wb-header-icon" aria-hidden="true"><IconBots size={18} /></span>
        <h1>Bot Studio · 常驻智能体舰队</h1>
        <Badge>{activeBots.length} Bot</Badge>
      </div>
      <Button className="primary" disabled={busy} onClick={() => { setEditing("new"); setConfirmDeleteBotId(null); }}>
        <IconPlus size={14} />新建 Bot
      </Button>
    </header>

    <div className="bot-studio-layout">
      <aside className="wb-panel bot-fleet-list stack" aria-label="常驻 Bot 列表">
        <div className="row">
          <h2 className="grow">舰队成员</h2>
          <span className="meta tabular">{activeBots.length}</span>
        </div>
        {!activeBots.length ? <p className="meta">暂无常驻 Bot，请点击“新建 Bot”创建。</p>
          : <div className="stack bot-items">
            {activeBots.map(bot => {
              const awake = bot.sleep_status === "awake";
              const tkCount = takeoversByBot.get(bot.bot_id) ?? 0;
              return <button key={bot.bot_id} type="button"
                className="btn bot-item"
                aria-pressed={bot.bot_id === activeBotId}
                onClick={() => { setSelectedBotId(bot.bot_id); setEditing(null); setConfirmDeleteBotId(null); }}>
                <div className="row">
                  <span className={"status-dot " + (awake ? "success" : "")} aria-hidden="true" />
                  <strong className="grow truncate">{bot.name}</strong>
                  {tkCount > 0 && <span className="badge badge-accent">接管 {tkCount}</span>}
                  <span className={"badge " + (awake ? "badge-success" : "")}>
                    {awake ? "Awake" : "Sleeping"}
                  </span>
                </div>
                <span className="meta truncate tabular">
                  {nodeName(bot.host_node_id)} · {profileName(bot.default_profile)} · 可见节点 {bot.visible_nodes.length}
                </span>
              </button>;
            })}
          </div>}
      </aside>

      <section className="stack bot-detail-pane">
        {editing && (editing === "new" || editing.bot_id === activeBotId) && <BotForm
          key={editing === "new" ? "new-bot" : editing.bot_id}
          initial={editing === "new" ? undefined : editing}
          nodes={nodes}
          profiles={profiles}
          busy={busy}
          onSave={async params => {
            const saved = await onBotUpsert(params);
            if (saved) setSelectedBotId(saved.bot_id);
            return saved;
          }}
          onCancel={() => setEditing(null)}
        />}

        {!selectedBot ? (!editing && <div className="wb-empty">
          <IconBots size={24} />
          <p className="meta">选择左侧常驻 Bot 或新建 Bot，以配置设备围栏、编辑 SOUL/MEMORY 并接管工程。</p>
        </div>) : <>
          <div className="wb-panel stack">
            <div className="row flex-wrap">
              <div className="grow stack" style={{ gap: "4px" }}>
                <div className="row flex-wrap">
                  <span className={"status-dot " + (selectedBot.sleep_status === "awake" ? "success" : "")} aria-hidden="true" />
                  <h2>{selectedBot.name}</h2>
                  <span className={"badge " + (selectedBot.sleep_status === "awake" ? "badge-success" : "")}>
                    {selectedBot.sleep_status === "awake" ? "Awake" : "Sleeping"}
                  </span>
                  <Badge>{selectedBot.bot_id}</Badge>
                </div>
                <p className="meta">
                  宿主节点：{nodeName(selectedBot.host_node_id)} · 默认工种：{profileName(selectedBot.default_profile)}
                </p>
              </div>
              <div className="row flex-wrap">
                <Button className="primary" disabled={busy || selectedBot.sleep_status === "awake"}
                  onClick={() => onBotWake(selectedBot.bot_id)}>
                  <IconSun size={14} />唤醒 (Wake)
                </Button>
                <Button className="subtle-outline" disabled={busy || selectedBot.sleep_status === "sleeping"}
                  onClick={() => onBotSleep(selectedBot.bot_id)}>
                  <IconMoon size={14} />休眠 (Sleep)
                </Button>
                <Button className="subtle-outline" disabled={busy} onClick={() => { setConfirmDeleteBotId(null); setEditing(selectedBot); }}>编辑 Bot</Button>
                {confirmDeleteBotId === selectedBot.bot_id ? <>
                  <Button disabled={busy} onClick={() => setConfirmDeleteBotId(null)}>取消</Button>
                  <Button className="danger danger-outline" disabled={busy} onClick={async () => {
                    const targetId = selectedBot.bot_id;
                    if (confirmDeleteBotId !== targetId) return;
                    if (await onBotDelete(targetId)) {
                      setConfirmDeleteBotId(null);
                      setSelectedBotId("");
                    }
                  }}>确认删除</Button>
                </> : <Button disabled={busy} onClick={() => setConfirmDeleteBotId(selectedBot.bot_id)}><IconTrash size={14} />删除</Button>}
              </div>
            </div>

            <nav className="wb-subtabs" aria-label="Bot 工作区导航">
              {DETAIL_TABS.map(tab => (
                <Button
                  key={tab.key}
                  className="wb-subtab"
                  aria-pressed={detailTab === tab.key}
                  onClick={() => setDetailTab(tab.key)}
                >
                  {tab.label}
                  {tab.key === "mind" && currentDraft.dirty && <span className="status-dot warn" aria-label="未保存" />}
                </Button>
              ))}
            </nav>

            {showOverview && onBindingList && <section className="wb-subsection stack" aria-label="设备绑定">
              <h3>设备绑定</h3>
              {bindingError && <p role="alert">{bindingError}</p>}
              {bindings.filter(row => row.bot_id === activeBotId && !row.deleted).map(row =>
                <div key={row.binding_id} className="row flex-wrap">
                  <div className="grow" style={{ overflowWrap: "anywhere" }}>
                    <strong>{nodeName(row.node_id)}</strong>
                    <div className="meta">{row.local_path}</div>
                  </div>
                  {row.is_primary && <Badge>主设备</Badge>}
                  <Badge>{row.role_label}</Badge>
                  <Badge>{row.workspace_strategy}</Badge>
                  <Button className="subtle-outline" aria-label={"移除绑定 " + row.local_path}
                    disabled={busy || removingByBot[activeBotId] || !onBindingDelete} onClick={() => removeBinding(row.binding_id)}>
                    <IconUnlink size={14} />移除绑定
                  </Button>
                </div>)}
            </section>}

            {showPermissions && (
              <section className="wb-subsection stack" aria-label="可见节点与 Profile 权限">
                <div className="row flex-wrap">
                  <IconShieldCheck size={15} />
                  <h3 className="grow">可见设备围栏与默认权限</h3>
                  <Badge>可见节点 {selectedBot.visible_nodes.length}</Badge>
                </div>
                <div className="row flex-wrap">
                  <span className="meta">可见设备围栏（{selectedBot.visible_nodes.length}）：</span>
                  {selectedBot.visible_nodes.length === 0 ? <Badge>未授权任何设备</Badge>
                    : selectedBot.visible_nodes.map(nid => <Badge key={nid}>{nodeName(nid)}</Badge>)}
                </div>
                <p className="meta">
                  默认派发工种：<strong>{profileName(selectedBot.default_profile)}</strong> · 宿主节点：<strong>{nodeName(selectedBot.host_node_id)}</strong>
                </p>
              </section>
            )}

            {showMind && (
              <section className="wb-subsection stack" aria-label="SOUL 与 MEMORY 记忆编辑">
                <div className="row flex-wrap">
                  <h2 className="grow">人格与记忆（SOUL.md &amp; MEMORY.md）</h2>
                  {currentDraft.dirty && <span className="badge badge-warn">未保存更改</span>}
                  {mindLoading && <span className="meta">正在读取…</span>}
                  <Button className="primary" disabled={busy} onClick={saveMind}>
                    <IconSave size={14} />保存 SOUL &amp; MEMORY
                  </Button>
                </div>
                {currentHistory?.session_frozen && (
                  <div className="mind-frozen-badge" role="status">
                    <IconLock size={13.5} />
                    <span>当前常驻会话已冻结记忆快照（保护 Prompt 缓存，新会话或重连生效）</span>
                  </div>
                )}
                <div className="row flex-wrap">
                  <span className="badge" title={soulHash || "未写入"}>
                    SOUL SHA-256: {soulHash ? soulHash.slice(0, 12) : "未写入"}
                  </span>
                  <span className="badge" title={memoryHash || "未写入"}>
                    MEMORY SHA-256: {memoryHash ? memoryHash.slice(0, 12) : "未写入"}
                  </span>
                </div>
                {mindError && <div role="alert">{mindError}</div>}
                {mindStatus && <div role="status" className="cleanup">{mindStatus}</div>}
                <div className="mind-editors">
                  <label className="stack">
                    <span>SOUL.md</span>
                    <Textarea aria-label="SOUL.md" rows={detailTab === "mind" ? 14 : 8} value={currentDraft.soul_md}
                      onChange={e => setMindDrafts(prev => ({
                        ...prev,
                        [selectedBot.bot_id]: { ...currentDraft, soul_md: e.target.value, dirty: true },
                      }))}
                      placeholder="# SOUL\n定义该常驻 Bot 的职责、决策边界与沟通风格…" />
                  </label>
                  <label className="stack">
                    <span>MEMORY.md</span>
                    <Textarea aria-label="MEMORY.md" rows={detailTab === "mind" ? 14 : 8} value={currentDraft.memory_md}
                      onChange={e => setMindDrafts(prev => ({
                        ...prev,
                        [selectedBot.bot_id]: { ...currentDraft, memory_md: e.target.value, dirty: true },
                      }))}
                      placeholder="# MEMORY\n记录跨会话长期记忆、工程偏好与避坑摘要…" />
                  </label>
                </div>

                {(onMindHistory || onMindRollback) && (
                  <div className="mind-history-panel stack" aria-label="记忆版本历史">
                    <div className="row flex-wrap">
                      <IconGitBranch size={14} />
                      <h3 className="grow">版本历史（Git）</h3>
                      <span className="badge tabular">{currentHistory?.commits.length ?? 0} 条提交</span>
                      {onMindHistory && (
                        <Button
                          className="subtle-outline mind-history-refresh"
                          disabled={busy || historyLoading}
                          onClick={() => void refreshMindHistory(selectedBot.bot_id)}
                        >
                          <IconRefresh size={13} />
                          <span>刷新历史</span>
                        </Button>
                      )}
                    </div>
                    {historyError && <div role="alert">{historyError}</div>}
                    {historyLoading && !(currentHistory?.commits.length) ? (
                      <p className="meta">正在读取版本历史…</p>
                    ) : !(currentHistory?.commits.length) ? (
                      <p className="meta">暂无提交历史，保存 SOUL.md 或 MEMORY.md 后将自动记录 Git 版本。</p>
                    ) : (
                      <ol className="mind-history-list">
                        {currentHistory.commits.map(commit => {
                          const shortSha = commit.commit_oid.slice(0, 7);
                          const confirming = confirmRollbackOid === commit.commit_oid;
                          const rolling = rollingBackOid === commit.commit_oid;
                          return (
                            <li key={commit.commit_oid} className="mind-commit-row">
                              <div className="mind-commit-main">
                                <div className="row flex-wrap mind-commit-head">
                                  <code className="mind-commit-sha tabular" title={commit.commit_oid}>
                                    {shortSha}
                                  </code>
                                  <span className="mind-commit-msg">{commit.message}</span>
                                  <span className="meta mind-commit-time tabular" title={new Date(commit.timestamp_ms).toLocaleString()}>
                                    <IconClock size={12} />
                                    <time dateTime={new Date(commit.timestamp_ms).toISOString()}>
                                      {formatRelativeTime(commit.timestamp_ms)}
                                    </time>
                                  </span>
                                </div>
                                {commit.changed_paths.length > 0 && (
                                  <div className="row flex-wrap mind-commit-paths">
                                    {commit.changed_paths.map(path => (
                                      <span key={path} className="badge mind-commit-path">{path}</span>
                                    ))}
                                  </div>
                                )}
                              </div>
                              {onMindRollback && (
                                <div className="row mind-commit-actions">
                                  {confirming ? (
                                    <>
                                      <Button
                                        className="subtle-outline mind-rollback-cancel"
                                        disabled={rolling}
                                        onClick={() => setConfirmRollbackOid("")}
                                      >
                                        取消
                                      </Button>
                                      <Button
                                        className="danger danger-outline mind-rollback-confirm"
                                        disabled={busy || Boolean(rollingBackOid)}
                                        aria-label={`确认回滚至 ${shortSha}`}
                                        onClick={() => void handleMindRollback(commit.commit_oid)}
                                      >
                                        <IconRollback size={13} />
                                        <span>{rolling ? "回滚中…" : "确认回滚"}</span>
                                      </Button>
                                    </>
                                  ) : (
                                    <Button
                                      className="subtle-outline mind-rollback-btn"
                                      disabled={busy || Boolean(rollingBackOid)}
                                      aria-label={`回滚至 ${shortSha}`}
                                      onClick={() => {
                                        setHistoryError("");
                                        setConfirmRollbackOid(commit.commit_oid);
                                      }}
                                    >
                                      <IconRollback size={13} />
                                      <span>回滚至此版本</span>
                                    </Button>
                                  )}
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ol>
                    )}
                  </div>
                )}
              </section>
            )}

            {showOverview && (
              <section className="wb-subsection stack" aria-label="工程接管">
                <div className="row flex-wrap">
                  <h2 className="grow">工程接管（Project Takeovers）</h2>
                  <Badge>{activeTakeovers.length} 活跃接管</Badge>
                </div>

                {!activeTakeovers.length ? <p className="meta">该 Bot 尚未接管任何工程。</p>
                  : <div className="stack">
                    {activeTakeovers.map(t => <article key={t.takeover_id} className="takeover-row row flex-wrap">
                      <div className="grow">
                        <div className="row flex-wrap">
                          <strong>{projectName(t.project_id)}</strong>
                          <Badge>角色: {t.role}</Badge>
                          <Badge>{t.autonomy_mode}</Badge>
                        </div>
                        <p className="meta">
                          允许派发工种：{t.allowed_profiles.length
                            ? t.allowed_profiles.map(profileName).join("、")
                            : "未限制（全部可用工种）"}
                        </p>
                      </div>
                      <Button className="danger danger-outline" disabled={busy} onClick={() => onTakeoverUnbind(t.takeover_id)}>
                        <IconUnlink size={14} />解除接管
                      </Button>
                    </article>)}
                  </div>}

                <form className="stack takeover-form" onSubmit={async event => {
                  event.preventDefault();
                  if (busy || !effectiveBindProjectId || !bindRole.trim()) return;
                  const ok = await onTakeoverBind({
                    takeover_id: null,
                    project_id: effectiveBindProjectId,
                    bot_id: selectedBot.bot_id,
                    role: bindRole.trim(),
                    autonomy_mode: bindAutonomy,
                    allowed_profiles: bindAllowedProfiles,
                  });
                  if (ok) setBindAllowedProfiles([]);
                }}>
                  <h3>接管工程 / 换帅绑定</h3>
                  {!projects.length ? <p className="meta">请先在“工程与看板”创建至少一个工程后再绑定接管。</p> : <>
                    <fieldset className="stack" disabled={busy}>
                      <div className="fields">
                        <label>目标工程
                          <select aria-label="目标工程" value={effectiveBindProjectId}
                            onChange={e => setBindProjectId(e.target.value)}>
                            {projects.map(p => {
                              const existing = takeovers.find(t =>
                                t.active && t.project_id === p.project_id && t.role === bindRole.trim(),
                              );
                              const suffix = existing && existing.bot_id !== selectedBot.bot_id
                                ? `（当前由 ${botName(existing.bot_id)} 接管 · 绑定将换帅）`
                                : existing ? "（当前已由本 Bot 接管）" : "";
                              return <option key={p.project_id} value={p.project_id}>{p.name}{suffix}</option>;
                            })}
                          </select>
                        </label>
                        <label>接管角色<Input required pattern=".*\S.*" value={bindRole}
                          onChange={e => setBindRole(e.target.value)} placeholder="lead" /></label>
                        <label>自治模式
                          <select aria-label="自治模式" value={bindAutonomy}
                            onChange={e => setBindAutonomy(e.target.value as AutonomyMode)}>
                            {AUTONOMY_MODES.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                          </select>
                        </label>
                      </div>
                      {!!profiles.length && <fieldset className="stack" aria-label="允许工种白名单">
                        <legend className="meta">允许派发的工种白名单（allowed_profiles）</legend>
                        <div className="row flex-wrap">
                          {profiles.map(p => <label className="row profile-choice" key={p.profile_id}>
                            <Input type="checkbox" checked={bindAllowedProfiles.includes(p.profile_id)}
                              onChange={e => setBindAllowedProfiles(current => e.target.checked
                                ? [...current, p.profile_id]
                                : current.filter(id => id !== p.profile_id))} />
                            <span>{p.name}</span>
                          </label>)}
                        </div>
                      </fieldset>}
                      <div className="row justify-end">
                        <Button type="submit" className="primary" disabled={!effectiveBindProjectId || !bindRole.trim()}>
                          <IconUserCheck size={14} />接管工程 / 换帅绑定
                        </Button>
                      </div>
                    </fieldset>
                  </>}
                </form>
              </section>
            )}
          </div>
        </>}
      </section>
    </div>
  </div>;
}
