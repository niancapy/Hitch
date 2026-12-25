import { Bot, Moon, Plus, Save, ShieldCheck, Sun, Trash2, Unlink, UserCheck, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type {
  AutonomyMode, BotMindDocuments, BotMindUpdateParams, BotRecord, BotUpsertParams,
  ProjectSummary, ProjectTakeover, TakeoverBindParams, WorkerProfile,
} from "@hitch/protocol";
import type { Device } from "../Settings";
import { Badge, Button, Card, Input, Textarea } from "../primitives";

export type BotStudioPanelProps = {
  bots: BotRecord[];
  nodes: Device[];
  profiles: WorkerProfile[];
  projects: ProjectSummary[];
  takeovers: ProjectTakeover[];
  busy: boolean;
  onBotUpsert: (params: BotUpsertParams) => Promise<BotRecord | undefined>;
  onBotDelete: (botId: string) => Promise<boolean>;
  onBotWake: (botId: string) => Promise<boolean>;
  onBotSleep: (botId: string) => Promise<boolean>;
  onMindGet: (botId: string) => Promise<BotMindDocuments | undefined>;
  onMindPut: (params: BotMindUpdateParams) => Promise<BotMindDocuments | undefined>;
  onTakeoverBind: (params: TakeoverBindParams) => Promise<boolean>;
  onTakeoverUnbind: (takeoverId: string) => Promise<boolean>;
};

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
        <Button aria-label="取消 Bot 表单" onClick={onCancel}><X /></Button>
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
            <legend className="meta grow">
              <ShieldCheck /> 可见设备围栏（visible_nodes · 已选 {visibleNodes.length} 台）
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
  bots, nodes, profiles, projects, takeovers, busy,
  onBotUpsert, onBotDelete, onBotWake, onBotSleep, onMindGet, onMindPut, onTakeoverBind, onTakeoverUnbind,
}: BotStudioPanelProps) {
  const activeBots = useMemo(() => bots.filter(b => !b.deleted), [bots]);
  const [selectedBotId, setSelectedBotId] = useState("");
  const [editing, setEditing] = useState<"new" | BotRecord | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [mindByBot, setMindByBot] = useState<Record<string, BotMindDocuments>>({});
  const [mindDrafts, setMindDrafts] = useState<Record<string, MindDraft>>({});
  const [mindStatus, setMindStatus] = useState("");
  const [mindError, setMindError] = useState("");
  const [mindLoading, setMindLoading] = useState(false);

  const [bindProjectId, setBindProjectId] = useState("");
  const [bindRole, setBindRole] = useState("lead");
  const [bindAutonomy, setBindAutonomy] = useState<AutonomyMode>("supervised");
  const [bindAllowedProfiles, setBindAllowedProfiles] = useState<string[]>([]);

  const selectedBot = activeBots.find(b => b.bot_id === selectedBotId) ?? activeBots[0];
  const activeBotId = selectedBot?.bot_id ?? "";
  const effectiveBindProjectId = projects.some(p => p.project_id === bindProjectId)
    ? bindProjectId : (projects[0]?.project_id ?? "");

  useEffect(() => {
    if (!activeBotId) return;
    let current = true;
    setMindStatus("");
    setMindError("");
    setMindLoading(true);
    void onMindGet(activeBotId).then(docs => {
      if (!current || !docs) return;
      setMindByBot(prev => ({ ...prev, [activeBotId]: docs }));
      setMindDrafts(prev => {
        if (prev[activeBotId]?.dirty) return prev;
        return { ...prev, [activeBotId]: { soul_md: docs.soul_md, memory_md: docs.memory_md, dirty: false } };
      });
    }).catch(error => {
      if (current) setMindError((error as Error).message);
    }).finally(() => {
      if (current) setMindLoading(false);
    });
    return () => { current = false; };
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
  const currentDraft = activeBotId
    ? (mindDrafts[activeBotId] ?? { soul_md: currentMind?.soul_md ?? "", memory_md: currentMind?.memory_md ?? "", dirty: false })
    : { soul_md: "", memory_md: "", dirty: false };

  const soulHash = currentMind?.soul_sha256 || selectedBot?.soul_sha256 || "";
  const memoryHash = currentMind?.memory_sha256 || selectedBot?.memory_sha256 || "";

  async function saveMind() {
    if (!selectedBot || busy) return;
    setMindStatus("");
    setMindError("");
    try {
      const updated = await onMindPut({
        bot_id: selectedBot.bot_id,
        soul_md: currentDraft.soul_md,
        memory_md: currentDraft.memory_md,
      });
      if (!updated) {
        setMindError("保存 SOUL.md / MEMORY.md 失败，当前编辑内容已保留。");
        return;
      }
      setMindByBot(prev => ({ ...prev, [selectedBot.bot_id]: updated }));
      setMindDrafts(prev => ({
        ...prev,
        [selectedBot.bot_id]: { soul_md: updated.soul_md, memory_md: updated.memory_md, dirty: false },
      }));
      setMindStatus("已保存 SOUL.md 与 MEMORY.md");
    } catch (error) {
      setMindError("保存失败，编辑内容已保留 · " + (error as Error).message);
    }
  }

  return <div className="page bot-studio">
    <header className="row flex-wrap">
      <div className="row grow">
        <Bot />
        <h1>Bot Studio · 常驻智能体舰队</h1>
        <Badge>{activeBots.length} Bot</Badge>
      </div>
      <Button className="primary" disabled={busy} onClick={() => { setEditing("new"); setConfirmDelete(false); }}>
        <Plus />新建 Bot
      </Button>
    </header>

    <div className="bot-studio-layout">
      <aside className="card bot-fleet-list" aria-label="常驻 Bot 列表">
        <h2>舰队成员</h2>
        {!activeBots.length ? <p className="meta">暂无常驻 Bot，请点击“新建 Bot”创建。</p>
          : <div className="stack bot-items">
            {activeBots.map(bot => <button key={bot.bot_id} type="button"
              className="btn bot-item"
              aria-pressed={bot.bot_id === activeBotId}
              onClick={() => { setSelectedBotId(bot.bot_id); setEditing(null); setConfirmDelete(false); }}>
              <div className="row">
                <strong className="grow truncate">{bot.name}</strong>
                <span className={"badge " + (bot.sleep_status === "awake" ? "badge-success" : "")}>
                  {bot.sleep_status === "awake" ? "Awake" : "Sleeping"}
                </span>
              </div>
              <span className="meta truncate">
                {nodeName(bot.host_node_id)} · {profileName(bot.default_profile)} · 可见节点 {bot.visible_nodes.length}
              </span>
            </button>)}
          </div>}
      </aside>

      <section className="stack bot-detail-pane">
        {editing && <BotForm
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

        {!selectedBot ? (!editing && <Card>
          <p className="meta">选择左侧常驻 Bot 或新建 Bot，以配置设备围栏、编辑 SOUL/MEMORY 并接管工程。</p>
        </Card>) : <>
          <Card>
            <div className="row flex-wrap">
              <div className="grow">
                <div className="row flex-wrap">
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
                  <Sun />唤醒 (Wake)
                </Button>
                <Button disabled={busy || selectedBot.sleep_status === "sleeping"}
                  onClick={() => onBotSleep(selectedBot.bot_id)}>
                  <Moon />休眠 (Sleep)
                </Button>
                <Button disabled={busy} onClick={() => setEditing(selectedBot)}>编辑 Bot</Button>
                {confirmDelete ? <>
                  <Button disabled={busy} onClick={() => setConfirmDelete(false)}>取消</Button>
                  <Button className="danger" disabled={busy} onClick={async () => {
                    if (await onBotDelete(selectedBot.bot_id)) {
                      setConfirmDelete(false);
                      setSelectedBotId("");
                    }
                  }}>确认删除</Button>
                </> : <Button disabled={busy} onClick={() => setConfirmDelete(true)}><Trash2 />删除</Button>}
              </div>
            </div>
            <div className="row flex-wrap">
              <span className="meta">可见设备围栏（{selectedBot.visible_nodes.length}）：</span>
              {selectedBot.visible_nodes.length === 0 ? <Badge>未授权任何设备</Badge>
                : selectedBot.visible_nodes.map(nid => <Badge key={nid}>{nodeName(nid)}</Badge>)}
            </div>
          </Card>

          <Card>
            <div className="row flex-wrap">
              <h2 className="grow">人格与记忆（SOUL.md &amp; MEMORY.md）</h2>
              {mindLoading && <span className="meta">正在读取…</span>}
              <Button className="primary" disabled={busy} onClick={saveMind}>
                <Save />保存 SOUL &amp; MEMORY
              </Button>
            </div>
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
                <Textarea aria-label="SOUL.md" rows={8} value={currentDraft.soul_md}
                  onChange={e => setMindDrafts(prev => ({
                    ...prev,
                    [selectedBot.bot_id]: { ...currentDraft, soul_md: e.target.value, dirty: true },
                  }))}
                  placeholder="# SOUL\n定义该常驻 Bot 的职责、决策边界与沟通风格…" />
              </label>
              <label className="stack">
                <span>MEMORY.md</span>
                <Textarea aria-label="MEMORY.md" rows={8} value={currentDraft.memory_md}
                  onChange={e => setMindDrafts(prev => ({
                    ...prev,
                    [selectedBot.bot_id]: { ...currentDraft, memory_md: e.target.value, dirty: true },
                  }))}
                  placeholder="# MEMORY\n记录跨会话长期记忆、工程偏好与避坑摘要…" />
              </label>
            </div>
          </Card>

          <Card>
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
                  <Button className="danger" disabled={busy} onClick={() => onTakeoverUnbind(t.takeover_id)}>
                    <Unlink />解除接管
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
                      <UserCheck />接管工程 / 换帅绑定
                    </Button>
                  </div>
                </fieldset>
              </>}
            </form>
          </Card>
        </>}
      </section>
    </div>
  </div>;
}
