import { useEffect, useMemo, useState, type ComponentType } from "react";
import type {
  BoardColumnState, BoardComment, BoardCommentAddParams, BoardIssue, BoardIssueCreateParams,
  BoardIssueMoveParams, BoardIssueMoveResult, BoardIssueUpdateParams, MountRole, MountUpsertParams,
  ProjectMount, ProjectSummary, ProjectUpsertParams, RunArtifact, VerifyGateReceipt, WorkerProfile,
  WorkspaceStrategyKind,
} from "@hitch/protocol";
import {
  IconAlertTriangle, IconCheckCircle, IconChevronDown, IconChevronUp, IconCircle, IconCircleDashed,
  IconCircleDot, IconClose, IconEye, IconFolderGit, IconGitBranch, IconLayers, IconMessagePlus,
  IconPlay, IconPlus, IconRocket, IconRollback, IconSend, IconShieldAlert, IconTrace, IconTrash,
  type IconProps,
} from "../icons";
import type { Device } from "../Settings";
import { Badge, Button, Card, Input, Textarea } from "../primitives";

export type BoardWorkbenchProps = {
  projects: ProjectSummary[];
  mounts: ProjectMount[];
  issues: BoardIssue[];
  nodes: Device[];
  profiles: WorkerProfile[];
  commentsByIssue: Record<string, BoardComment[]>;
  artifactsByIssue: Record<string, RunArtifact[]>;
  selectedProjectId: string;
  selectedIssueId: string;
  onSelectProject: (projectId: string) => void;
  onSelectIssue: (issueId: string) => void;
  busy: boolean;
  onProjectUpsert: (params: ProjectUpsertParams) => Promise<boolean>;
  onProjectDelete: (projectId: string) => Promise<boolean>;
  onMountUpsert: (params: MountUpsertParams) => Promise<boolean>;
  onMountDelete: (mountId: string) => Promise<boolean>;
  onIssueCreate: (params: BoardIssueCreateParams) => Promise<BoardIssue | undefined>;
  onIssueUpdate: (params: BoardIssueUpdateParams) => Promise<BoardIssue | undefined>;
  onIssueMove: (params: BoardIssueMoveParams) => Promise<BoardIssueMoveResult | undefined>;
  onIssueDelete: (issueId: string) => Promise<boolean>;
  onLoadComments: (issueId: string) => Promise<void>;
  onCommentAdd: (params: BoardCommentAddParams) => Promise<boolean>;
  onVerifyRun: (issueId: string) => Promise<VerifyGateReceipt | undefined>;
  onLoadArtifacts?: (issueId: string) => Promise<void>;
  onInspectTrace?: (issueId: string) => void;
  getArtifactUrl?: (artifact: RunArtifact) => string | undefined;
  authorId?: string;
};

const COLUMNS: { key: BoardColumnState; label: string; Icon: ComponentType<IconProps>; tone: string }[] = [
  { key: "backlog", label: "Backlog", Icon: IconCircleDashed, tone: "muted" },
  { key: "todo", label: "Todo", Icon: IconCircle, tone: "secondary" },
  { key: "in_progress", label: "InProgress", Icon: IconCircleDot, tone: "accent" },
  { key: "blocked", label: "Blocked", Icon: IconShieldAlert, tone: "danger" },
  { key: "in_review", label: "InReview", Icon: IconEye, tone: "warn" },
  { key: "done", label: "Done", Icon: IconCheckCircle, tone: "success" },
];

const MOUNT_ROLES: { value: MountRole; label: string }[] = [
  { value: "primary-dev", label: "primary-dev · 主开发" },
  { value: "windows-debug", label: "windows-debug · Windows 调试" },
  { value: "readonly-spec", label: "readonly-spec · 只读规范" },
];

const STRATEGIES: { value: WorkspaceStrategyKind; label: string }[] = [
  { value: "git_worktree", label: "git_worktree" },
  { value: "in_place_exclusive", label: "in_place_exclusive" },
  { value: "read_only", label: "read_only" },
];

function randomId(prefix: string) {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return prefix + "-" + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function splitLines(text: string) {
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isLoopHalted(issue: BoardIssue, maxAutoCycles = 3) {
  const limit = maxAutoCycles > 0 ? maxAutoCycles : 3;
  return issue.column_state === "blocked" && issue.auto_retry_count >= limit;
}

type CommentDraft = { body: string; isSteer: boolean; artifactIds: string[] };
type VerifyReceiptEntry = { base: VerifyGateReceipt | null; receipt: VerifyGateReceipt };
type IssueStateStamp = { column_state: BoardColumnState; last_hlc_key: string };
type MoveFeedbackEntry = {
  result: BoardIssueMoveResult;
  before: IssueStateStamp | null;
  after: IssueStateStamp;
  syncedToAfter: boolean;
};

function matchesStamp(issue: BoardIssue, stamp: IssueStateStamp) {
  return issue.column_state === stamp.column_state && issue.last_hlc_key === stamp.last_hlc_key;
}

function isMoveFeedbackValid(issue: BoardIssue, entry: MoveFeedbackEntry) {
  if (entry.syncedToAfter) return matchesStamp(issue, entry.after);
  return matchesStamp(issue, entry.after)
    || (entry.before !== null && matchesStamp(issue, entry.before));
}

function ProjectForm({ initial, busy, onSave, onCancel }: {
  initial?: ProjectSummary;
  busy: boolean;
  onSave: (params: ProjectUpsertParams) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [projectId] = useState(() => initial?.project_id ?? randomId("proj"));
  const [name, setName] = useState(initial?.name ?? "");
  const [conventionsPath, setConventionsPath] = useState(initial?.conventions_path ?? "");
  const [maxCycles, setMaxCycles] = useState(String(initial?.max_auto_cycles ?? 3));
  const [verifyCommands, setVerifyCommands] = useState((initial?.verify_commands ?? []).join("\n"));
  const parsedCycles = Number(maxCycles);
  const invalidCycles = !Number.isInteger(parsedCycles) || parsedCycles < 1 || parsedCycles > 20;

  return <Card>
    <form className="stack" onSubmit={async event => {
      event.preventDefault();
      if (busy || !name.trim() || invalidCycles) return;
      const ok = await onSave({
        project_id: projectId,
        name: name.trim(),
        conventions_path: conventionsPath.trim() || null,
        max_auto_cycles: parsedCycles,
        verify_commands: splitLines(verifyCommands),
      });
      if (ok) onCancel();
    }}>
      <div className="row">
        <h2 className="grow">{initial ? "编辑工程" : "新建工程"}</h2>
        <Button aria-label="取消工程表单" onClick={onCancel}><IconClose size={15} /></Button>
      </div>
      <fieldset className="stack" disabled={busy}>
        <div className="fields">
          <label>工程名称<Input required pattern=".*\S.*" value={name}
            onChange={e => setName(e.target.value)} placeholder="例如 Hitch v2" /></label>
          <label>规范文件路径<Input value={conventionsPath}
            onChange={e => setConventionsPath(e.target.value)} placeholder="AGENTS.md（可选）" /></label>
          <label>最大自动返工轮次<Input type="number" min={1} max={20} step={1} value={maxCycles}
            aria-invalid={invalidCycles} onChange={e => setMaxCycles(e.target.value)} /></label>
        </div>
        {invalidCycles && <p role="alert">最大自动返工轮次必须为 1–20 的整数</p>}
        <label>默认验证命令（每行一条）
          <Textarea rows={3} value={verifyCommands} onChange={e => setVerifyCommands(e.target.value)}
            placeholder={"cargo test --workspace\npnpm -r typecheck"} />
        </label>
        <div className="row justify-end">
          <Button onClick={onCancel}>取消</Button>
          <Button type="submit" className="primary" disabled={!name.trim() || invalidCycles}>保存工程</Button>
        </div>
      </fieldset>
    </form>
  </Card>;
}

function MountForm({ projectId, initial, nodes, busy, onSave, onCancel }: {
  projectId: string;
  initial?: ProjectMount;
  nodes: Device[];
  busy: boolean;
  onSave: (params: MountUpsertParams) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [mountId] = useState(() => initial?.mount_id ?? randomId("mnt"));
  const [nodeId, setNodeId] = useState(initial?.node_id ?? nodes[0]?.id ?? "");
  const [role, setRole] = useState<MountRole>(initial?.role ?? "primary-dev");
  const [strategy, setStrategy] = useState<WorkspaceStrategyKind>(initial?.strategy_kind ?? "git_worktree");
  const [localPath, setLocalPath] = useState(initial?.local_path ?? "");
  const [verifyCommands, setVerifyCommands] = useState((initial?.verify_commands ?? []).join("\n"));
  const [setupCommands, setSetupCommands] = useState((initial?.setup_commands ?? []).join("\n"));
  const [worktreeInclude, setWorktreeInclude] = useState((initial?.worktree_include ?? []).join("\n"));

  const nodeOptions = useMemo(() => {
    if (!nodeId || nodes.some(n => n.id === nodeId)) return nodes;
    return [{ id: nodeId, name: nodeId, online: false }, ...nodes];
  }, [nodes, nodeId]);

  return <div className="wb-inline-form">
    <form className="stack" onSubmit={async event => {
      event.preventDefault();
      if (busy || !nodeId.trim() || !localPath.trim()) return;
      const ok = await onSave({
        mount_id: mountId,
        project_id: projectId,
        node_id: nodeId.trim(),
        role,
        local_path: localPath.trim(),
        strategy_kind: strategy,
        worktree_include: splitLines(worktreeInclude),
        setup_commands: splitLines(setupCommands),
        verify_commands: splitLines(verifyCommands),
      });
      if (ok) onCancel();
    }}>
      <div className="row">
        <h2 className="grow">{initial ? "编辑挂载点" : "添加挂载点"}</h2>
        <Button aria-label="取消挂载表单" onClick={onCancel}><IconClose size={15} /></Button>
      </div>
      <fieldset className="stack" disabled={busy}>
        <div className="fields">
          <label>所属设备
            {nodeOptions.length ? <select aria-label="所属设备" value={nodeId} onChange={e => setNodeId(e.target.value)}>
              {nodeOptions.map(n => <option key={n.id} value={n.id}>{n.name} ({n.id})</option>)}
            </select> : <Input required value={nodeId} onChange={e => setNodeId(e.target.value)} placeholder="node_id" />}
          </label>
          <label>挂载角色
            <select aria-label="挂载角色" value={role} onChange={e => setRole(e.target.value as MountRole)}>
              {MOUNT_ROLES.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
            </select>
          </label>
          <label>工作区策略
            <select aria-label="工作区策略" value={strategy}
              onChange={e => setStrategy(e.target.value as WorkspaceStrategyKind)}>
              {STRATEGIES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </label>
        </div>
        <label>本机路径<Input required pattern=".*\S.*" value={localPath}
          onChange={e => setLocalPath(e.target.value)} placeholder="例如 /srv/repos/hitch 或 E:\WorkSpace\Hitch" /></label>
        <div className="fields">
          <label>专属验证命令（每行一条）
            <Textarea rows={2} value={verifyCommands} onChange={e => setVerifyCommands(e.target.value)}
              placeholder="留空则继承工程默认" />
          </label>
          <label>初始化命令（每行一条）
            <Textarea rows={2} value={setupCommands} onChange={e => setSetupCommands(e.target.value)}
              placeholder="例如 pnpm install --frozen-lockfile" />
          </label>
          <label>Worktree 同步包含（每行一条）
            <Textarea rows={2} value={worktreeInclude} onChange={e => setWorktreeInclude(e.target.value)}
              placeholder="例如 .env.local" />
          </label>
        </div>
        <div className="row justify-end">
          <Button onClick={onCancel}>取消</Button>
          <Button type="submit" className="primary" disabled={!nodeId.trim() || !localPath.trim()}>保存挂载点</Button>
        </div>
      </fieldset>
    </form>
  </div>;
}

function IssueForm({ projectId, initial, initialColumn, mounts, issues, profiles, nodes, busy, onCreate, onUpdate, onCancel }: {
  projectId: string;
  initial?: BoardIssue;
  initialColumn?: BoardColumnState;
  mounts: ProjectMount[];
  issues: BoardIssue[];
  profiles: WorkerProfile[];
  nodes: Device[];
  busy: boolean;
  onCreate: (params: BoardIssueCreateParams) => Promise<BoardIssue | undefined>;
  onUpdate: (params: BoardIssueUpdateParams) => Promise<BoardIssue | undefined>;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [description, setDescription] = useState(initial?.description_md ?? "");
  const [columnState, setColumnState] = useState<BoardColumnState>(initial?.column_state ?? initialColumn ?? "backlog");
  const [targetMountId, setTargetMountId] = useState(initial?.target_mount_id ?? "");
  const [parentIssueId, setParentIssueId] = useState(initial?.parent_issue_id ?? "");
  const [assignedProfile, setAssignedProfile] = useState(initial?.assigned_profile ?? "");
  const [blockedBy, setBlockedBy] = useState<string[]>(initial?.blocked_by ?? []);

  const candidateIssues = issues.filter(i => !i.deleted && i.issue_id !== initial?.issue_id);
  const nodeName = (id: string) => nodes.find(n => n.id === id)?.name ?? id;

  return <Card>
    <form className="stack" onSubmit={async event => {
      event.preventDefault();
      if (busy || !title.trim()) return;
      if (initial) {
        const updated = await onUpdate({
          issue_id: initial.issue_id,
          title: title.trim(),
          description_md: description,
          parent_issue_id: parentIssueId || null,
          target_mount_id: targetMountId || null,
          blocked_by: blockedBy,
          assigned_profile: assignedProfile || null,
        });
        if (updated) onCancel();
      } else {
        const created = await onCreate({
          project_id: projectId,
          issue_id: null,
          parent_issue_id: parentIssueId || null,
          title: title.trim(),
          description_md: description,
          column_state: columnState,
          target_mount_id: targetMountId || null,
          blocked_by: blockedBy,
          assigned_profile: assignedProfile || null,
        });
        if (created) onCancel();
      }
    }}>
      <div className="row">
        <h2 className="grow">{initial ? "编辑看板卡片" : "新建看板卡片"}</h2>
        <Button aria-label="取消卡片表单" onClick={onCancel}><IconClose size={15} /></Button>
      </div>
      <fieldset className="stack" disabled={busy}>
        <div className="fields">
          <label>卡片标题<Input required pattern=".*\S.*" value={title}
            onChange={e => setTitle(e.target.value)} placeholder="简明描述可验证的任务目标" /></label>
          {!initial && <label>初始列
            <select aria-label="初始列" value={columnState}
              onChange={e => setColumnState(e.target.value as BoardColumnState)}>
              {COLUMNS.map(col => <option key={col.key} value={col.key}>{col.label}</option>)}
            </select>
          </label>}
          <label>目标挂载点
            <select aria-label="目标挂载点" value={targetMountId} onChange={e => setTargetMountId(e.target.value)}>
              <option value="">不指定挂载点</option>
              {mounts.map(m => <option key={m.mount_id} value={m.mount_id}>
                {nodeName(m.node_id)} · {m.role} · {m.local_path}
              </option>)}
            </select>
          </label>
          <label>指派工种
            <select aria-label="指派工种" value={assignedProfile} onChange={e => setAssignedProfile(e.target.value)}>
              <option value="">未指派工种</option>
              {profiles.map(p => <option key={p.profile_id} value={p.profile_id}>{p.name}</option>)}
              {assignedProfile && !profiles.some(p => p.profile_id === assignedProfile) &&
                <option value={assignedProfile}>{assignedProfile}</option>}
            </select>
          </label>
          <label>父卡片
            <select aria-label="父卡片" value={parentIssueId} onChange={e => setParentIssueId(e.target.value)}>
              <option value="">无父卡片（顶层任务）</option>
              {candidateIssues.map(i => <option key={i.issue_id} value={i.issue_id}>{i.title}</option>)}
            </select>
          </label>
        </div>
        <label>Markdown 描述
          <Textarea rows={3} value={description} onChange={e => setDescription(e.target.value)}
            placeholder="验收标准、范围边界与上下文说明…" />
        </label>
        {!!candidateIssues.length && <fieldset className="stack">
          <legend className="meta">前置依赖（blocked_by）</legend>
          <div className="row flex-wrap">
            {candidateIssues.map(dep => <label className="row profile-choice" key={dep.issue_id}>
              <Input type="checkbox" checked={blockedBy.includes(dep.issue_id)}
                onChange={e => setBlockedBy(current => e.target.checked
                  ? [...current, dep.issue_id] : current.filter(id => id !== dep.issue_id))} />
              <span>{dep.title}</span>
              <Badge>{dep.column_state}</Badge>
            </label>)}
          </div>
        </fieldset>}
        <div className="row justify-end">
          <Button onClick={onCancel}>取消</Button>
          <Button type="submit" className="primary" disabled={!title.trim()}>
            {initial ? "保存卡片修改" : "创建卡片"}
          </Button>
        </div>
      </fieldset>
    </form>
  </Card>;
}

function ArtifactChip({ artifactId, artifact, url }: {
  artifactId: string;
  artifact?: RunArtifact;
  url?: string;
}) {
  if (!artifact) return <Badge>产物 {artifactId}</Badge>;
  const isImage = artifact.mime_type.startsWith("image/");
  return <div className="artifact-card">
    {isImage && url && <img className="artifact-thumb" src={url} alt={artifact.file_name} />}
    <div className="stack artifact-meta">
      <div className="row flex-wrap">
        <strong>{artifact.file_name}</strong>
        <Badge>{isImage ? "图片产物" : artifact.mime_type}</Badge>
      </div>
      <p className="meta tabular">
        {formatBytes(artifact.byte_size)} · {artifact.origin_node_id} · sha256:{artifact.sha256_hex.slice(0, 12)}
      </p>
    </div>
  </div>;
}

export function BoardWorkbench({
  projects, mounts, issues, nodes, profiles, commentsByIssue, artifactsByIssue,
  selectedProjectId, selectedIssueId, onSelectProject, onSelectIssue, busy,
  onProjectUpsert, onProjectDelete, onMountUpsert, onMountDelete,
  onIssueCreate, onIssueUpdate, onIssueMove, onIssueDelete,
  onLoadComments, onCommentAdd, onVerifyRun, onLoadArtifacts, onInspectTrace, getArtifactUrl, authorId = "human",
}: BoardWorkbenchProps) {
  const [projectForm, setProjectForm] = useState<"new" | "edit" | null>(null);
  const [confirmDeleteProject, setConfirmDeleteProject] = useState(false);
  const [mountsExpanded, setMountsExpanded] = useState(true);
  const [mountForm, setMountForm] = useState<"new" | ProjectMount | null>(null);
  const [deletingMountId, setDeletingMountId] = useState("");
  const [issueForm, setIssueForm] = useState<"new" | BoardIssue | null>(null);
  const [newIssueColumn, setNewIssueColumn] = useState<BoardColumnState>("backlog");
  const [confirmDeleteIssue, setConfirmDeleteIssue] = useState(false);
  const [moveFeedbackByIssue, setMoveFeedbackByIssue] = useState<Record<string, MoveFeedbackEntry>>({});
  const [verifyReceiptByIssue, setVerifyReceiptByIssue] = useState<Record<string, VerifyReceiptEntry>>({});
  const [reasonDrafts, setReasonDrafts] = useState<Record<string, string>>({});
  const [commentDrafts, setCommentDrafts] = useState<Record<string, CommentDraft>>({});

  const selectedProject = projects.find(p => p.project_id === selectedProjectId) ?? projects[0];
  const activeProjectId = selectedProject?.project_id ?? "";
  const projectMounts = useMemo(
    () => mounts.filter(m => !m.deleted && m.project_id === activeProjectId),
    [mounts, activeProjectId],
  );
  const projectIssues = useMemo(
    () => issues.filter(i => !i.deleted && i.project_id === activeProjectId),
    [issues, activeProjectId],
  );
  const issueById = useMemo(
    () => new Map(projectIssues.map(i => [i.issue_id, i])),
    [projectIssues],
  );
  const childrenCountByParent = useMemo(() => {
    const counts = new Map<string, number>();
    for (const issue of projectIssues) {
      if (issue.parent_issue_id) counts.set(issue.parent_issue_id, (counts.get(issue.parent_issue_id) ?? 0) + 1);
    }
    return counts;
  }, [projectIssues]);

  const selectedIssue = projectIssues.find(i => i.issue_id === selectedIssueId);

  useEffect(() => {
    if (!selectedIssue) return;
    void onLoadComments(selectedIssue.issue_id);
    void onLoadArtifacts?.(selectedIssue.issue_id);
  }, [selectedIssue?.issue_id]);

  useEffect(() => {
    setVerifyReceiptByIssue(current => {
      let changed = false;
      const next: Record<string, VerifyReceiptEntry> = {};
      for (const [id, entry] of Object.entries(current)) {
        const issue = issueById.get(id);
        if (issue && issue.verify_receipt === entry.base) {
          next[id] = entry;
        } else {
          changed = true;
        }
      }
      return changed ? next : current;
    });
    setMoveFeedbackByIssue(current => {
      let changed = false;
      const next: Record<string, MoveFeedbackEntry> = {};
      for (const [id, entry] of Object.entries(current)) {
        const issue = issueById.get(id);
        if (!issue || !isMoveFeedbackValid(issue, entry)) {
          changed = true;
          continue;
        }
        if (!entry.syncedToAfter && matchesStamp(issue, entry.after)
          && (!entry.before || !matchesStamp(issue, entry.before))) {
          next[id] = { ...entry, syncedToAfter: true };
          changed = true;
        } else {
          next[id] = entry;
        }
      }
      return changed ? next : current;
    });
  }, [issueById]);

  function nodeName(id: string) { return nodes.find(n => n.id === id)?.name ?? id; }
  function profileName(id: string) { return profiles.find(p => p.profile_id === id)?.name ?? id; }
  function mountLabel(id: string) {
    const mount = projectMounts.find(m => m.mount_id === id);
    return mount ? `${nodeName(mount.node_id)} · ${mount.role}` : id;
  }

  async function handleMove(params: BoardIssueMoveParams) {
    const currentIssue = issueById.get(params.issue_id);
    const beforeStamp: IssueStateStamp | null = currentIssue
      ? { column_state: currentIssue.column_state, last_hlc_key: currentIssue.last_hlc_key }
      : null;
    const baseReceipt = currentIssue?.verify_receipt ?? null;
    const result = await onIssueMove(params);
    if (!result) return;
    const afterStamp: IssueStateStamp = {
      column_state: result.issue.column_state,
      last_hlc_key: result.issue.last_hlc_key,
    };
    setMoveFeedbackByIssue(current => ({
      ...current,
      [params.issue_id]: { result, before: beforeStamp, after: afterStamp, syncedToAfter: false },
    }));
    if (result.receipt) {
      const receipt = result.receipt;
      setVerifyReceiptByIssue(current => ({ ...current, [params.issue_id]: { base: baseReceipt, receipt } }));
    }
    if (params.reason) {
      setReasonDrafts(current => ({ ...current, [params.issue_id]: "" }));
    }
  }

  async function handleVerify(issueId: string) {
    const baseReceipt = issueById.get(issueId)?.verify_receipt ?? null;
    const receipt = await onVerifyRun(issueId);
    if (receipt) setVerifyReceiptByIssue(current => ({ ...current, [issueId]: { base: baseReceipt, receipt } }));
  }

  const issueDraft = selectedIssue
    ? (commentDrafts[selectedIssue.issue_id] ?? { body: "", isSteer: false, artifactIds: [] })
    : { body: "", isSteer: false, artifactIds: [] };
  const updateIssueDraft = (issueId: string, patch: Partial<CommentDraft>) => {
    setCommentDrafts(current => ({
      ...current,
      [issueId]: { ...(current[issueId] ?? { body: "", isSteer: false, artifactIds: [] }), ...patch },
    }));
  };

  const selectedComments = selectedIssue ? (commentsByIssue[selectedIssue.issue_id] ?? []) : [];
  const selectedArtifacts = selectedIssue ? (artifactsByIssue[selectedIssue.issue_id] ?? []) : [];
  const artifactMap = useMemo(
    () => new Map(selectedArtifacts.map(a => [a.artifact_id, a])),
    [selectedArtifacts],
  );
  const selectedMoveEntry = selectedIssue ? moveFeedbackByIssue[selectedIssue.issue_id] : undefined;
  const selectedMoveFeedback = selectedIssue && selectedMoveEntry && isMoveFeedbackValid(selectedIssue, selectedMoveEntry)
    ? selectedMoveEntry.result
    : undefined;
  const selectedVerifyEntry = selectedIssue ? verifyReceiptByIssue[selectedIssue.issue_id] : undefined;
  const activeReceipt = selectedIssue
    ? (selectedVerifyEntry && selectedIssue.verify_receipt === selectedVerifyEntry.base
      ? selectedVerifyEntry.receipt
      : selectedIssue.verify_receipt)
    : null;
  const selectedChildren = selectedIssue
    ? projectIssues.filter(i => i.parent_issue_id === selectedIssue.issue_id)
    : [];

  return <div className="page board">
    <header className="wb-header board-toolbar row flex-wrap">
      <div className="row grow flex-wrap">
        <span className="wb-header-icon" aria-hidden="true"><IconFolderGit size={18} /></span>
        <h1>工程与看板</h1>
        {!!projects.length && <select aria-label="当前工程" value={activeProjectId} disabled={busy}
          onChange={e => {
            onSelectProject(e.target.value);
            onSelectIssue("");
            setProjectForm(null);
            setMountForm(null);
            setIssueForm(null);
            setConfirmDeleteProject(false);
          }}>
          {projects.map(p => <option key={p.project_id} value={p.project_id}>
            {p.name} ({p.mount_count} 挂载 · {p.active_issue_count} 活跃)
          </option>)}
        </select>}
      </div>
      <div className="row flex-wrap">
        <Button className="subtle-outline" disabled={busy} onClick={() => { setProjectForm("new"); setConfirmDeleteProject(false); }}>
          <IconPlus size={14} />新建工程
        </Button>
        {selectedProject && <>
          <Button disabled={busy} onClick={() => { setProjectForm("edit"); setConfirmDeleteProject(false); }}>编辑工程</Button>
          {confirmDeleteProject ? <>
            <Button disabled={busy} onClick={() => setConfirmDeleteProject(false)}>取消</Button>
            <Button className="danger danger-outline" disabled={busy} onClick={async () => {
              if (await onProjectDelete(selectedProject.project_id)) {
                setConfirmDeleteProject(false);
                onSelectIssue("");
              }
            }}>确认删除工程</Button>
          </> : <Button disabled={busy} onClick={() => setConfirmDeleteProject(true)}>删除工程</Button>}
          <Button className="primary" disabled={busy} onClick={() => { setNewIssueColumn("backlog"); setIssueForm("new"); }}>
            <IconPlus size={14} />新建卡片
          </Button>
        </>}
      </div>
    </header>

    {projectForm && <ProjectForm
      key={projectForm === "edit" ? selectedProject?.project_id : "new"}
      initial={projectForm === "edit" ? selectedProject : undefined}
      busy={busy}
      onSave={async params => {
        const ok = await onProjectUpsert(params);
        if (ok) onSelectProject(params.project_id);
        return ok;
      }}
      onCancel={() => setProjectForm(null)}
    />}

    {!selectedProject ? <div className="wb-empty">
      <IconFolderGit size={24} />
      <p className="meta">暂无工程。点击“新建工程”创建跨设备多挂载点项目与看板。</p>
    </div> : <>
      <section className="wb-panel mounts-section stack" aria-label="工程与跨设备挂载矩阵">
        <div className="row flex-wrap">
          <div className="grow stack" style={{ gap: "4px" }}>
            <div className="row flex-wrap">
              <h2>{selectedProject.name} · 跨设备挂载矩阵</h2>
              <Badge>{projectMounts.length} 挂载点</Badge>
              <Badge>自动返工上限 {selectedProject.max_auto_cycles} 次</Badge>
              {selectedProject.conventions_path && <Badge>{selectedProject.conventions_path}</Badge>}
            </div>
            {!!selectedProject.verify_commands.length && <p className="meta">
              工程默认门禁：<code>{selectedProject.verify_commands.join(" && ")}</code>
            </p>}
          </div>
          <div className="row flex-wrap">
            <Button className="subtle-outline" disabled={busy} onClick={() => { setMountsExpanded(true); setMountForm("new"); }}>
              <IconPlus size={14} />添加挂载点
            </Button>
            <Button aria-expanded={mountsExpanded} onClick={() => setMountsExpanded(v => !v)}>
              {mountsExpanded ? <><IconChevronUp size={14} />收起挂载</> : <><IconChevronDown size={14} />展开挂载</>}
            </Button>
          </div>
        </div>

        {mountForm && <MountForm
          key={mountForm === "new" ? "new" : mountForm.mount_id}
          projectId={selectedProject.project_id}
          initial={mountForm === "new" ? undefined : mountForm}
          nodes={nodes}
          busy={busy}
          onSave={onMountUpsert}
          onCancel={() => setMountForm(null)}
        />}

        {mountsExpanded && (projectMounts.length === 0
          ? <p className="meta">该工程尚未配置设备挂载点，请点击“添加挂载点”绑定各机器本地目录与策略。</p>
          : <div className="mount-grid">
            {projectMounts.map(mount => <article className="mount-card" key={mount.mount_id}>
              <div className="row flex-wrap">
                <strong className="grow">{nodeName(mount.node_id)}</strong>
                <Badge>{mount.role}</Badge>
                <Badge>{mount.strategy_kind}</Badge>
              </div>
              <code className="mount-path">{mount.local_path}</code>
              <p className="meta">
                专属门禁：{mount.verify_commands.length ? mount.verify_commands.join(" ; ") : "继承工程默认"}
              </p>
              {!!mount.setup_commands.length && <p className="meta">初始化：{mount.setup_commands.join(" ; ")}</p>}
              <div className="row justify-end">
                {deletingMountId === mount.mount_id ? <>
                  <Button disabled={busy} onClick={() => setDeletingMountId("")}>取消</Button>
                  <Button className="danger danger-outline" disabled={busy} onClick={async () => {
                    if (await onMountDelete(mount.mount_id)) setDeletingMountId("");
                  }}>确认删除</Button>
                </> : <>
                  <Button disabled={busy} onClick={() => setMountForm(mount)}>编辑</Button>
                  <Button disabled={busy} onClick={() => setDeletingMountId(mount.mount_id)}>删除</Button>
                </>}
              </div>
            </article>)}
          </div>)}
      </section>

      {issueForm && <IssueForm
        key={issueForm === "new" ? `new-issue-${newIssueColumn}` : issueForm.issue_id}
        projectId={selectedProject.project_id}
        initial={issueForm === "new" ? undefined : issueForm}
        initialColumn={issueForm === "new" ? newIssueColumn : undefined}
        mounts={projectMounts}
        issues={projectIssues}
        profiles={profiles}
        nodes={nodes}
        busy={busy}
        onCreate={async params => {
          const created = await onIssueCreate(params);
          if (created) onSelectIssue(created.issue_id);
          return created;
        }}
        onUpdate={onIssueUpdate}
        onCancel={() => setIssueForm(null)}
      />}

      <section className="kanban-board" aria-label="Kanban 看板">
        {COLUMNS.map(col => {
          const colIssues = projectIssues.filter(i => i.column_state === col.key);
          const ColIcon = col.Icon;
          return <div className="kanban-col" key={col.key} data-column={col.key} aria-label={col.label}>
            <header className="kanban-col-header row">
              <span className={"kanban-col-icon tone-" + col.tone} aria-hidden="true">
                <ColIcon size={14} />
              </span>
              <strong className="kanban-col-title grow">{col.label}</strong>
              <span className="kanban-col-count tabular">{colIssues.length}</span>
              <Button
                className="kanban-col-add"
                aria-label={`在 ${col.label} 新建卡片`}
                title={`在 ${col.label} 新建卡片`}
                disabled={busy}
                onClick={() => { setNewIssueColumn(col.key); setIssueForm("new"); }}
              >
                <IconPlus size={13} />
              </Button>
            </header>
            <div className="kanban-col-body stack">
              {!colIssues.length && <p className="meta kanban-empty">空</p>}
              {colIssues.map(issue => {
                const halted = isLoopHalted(issue, selectedProject.max_auto_cycles);
                const parent = issue.parent_issue_id ? issueById.get(issue.parent_issue_id) : undefined;
                const childCount = childrenCountByParent.get(issue.issue_id) ?? 0;
                return <article key={issue.issue_id}
                  className={"kanban-card" + (halted ? " halted" : "")}
                  data-selected={selectedIssue?.issue_id === issue.issue_id}
                  data-halted={halted}>
                  <div className="kanban-card-top">
                    <button type="button" className="kanban-card-title"
                      aria-pressed={selectedIssue?.issue_id === issue.issue_id}
                      onClick={() => { onSelectIssue(issue.issue_id); setConfirmDeleteIssue(false); }}>
                      {issue.title}
                    </button>
                    {(halted || issue.verify_receipt) && <div className="row flex-wrap kanban-status-row">
                      {halted && <span className="badge badge-danger"><IconAlertTriangle size={12} /> Loop Halted（已熔断）</span>}
                      {issue.verify_receipt && <span className={"badge " + (issue.verify_receipt.exit_code === 0 ? "badge-success" : "badge-danger")}>
                        {issue.verify_receipt.exit_code === 0
                          ? <><IconCheckCircle size={12} /> 门禁通过</>
                          : <><IconAlertTriangle size={12} /> 门禁失败 ({issue.verify_receipt.exit_code})</>}
                      </span>}
                    </div>}
                  </div>
                  {(issue.parent_issue_id || childCount > 0 || issue.assigned_profile || issue.target_mount_id || issue.auto_retry_count > 0) && (
                    <div className="row flex-wrap kanban-badges">
                      {issue.assigned_profile && <Badge>工种: {profileName(issue.assigned_profile)}</Badge>}
                      {issue.target_mount_id && <Badge>挂载: {mountLabel(issue.target_mount_id)}</Badge>}
                      {issue.parent_issue_id && <Badge>
                        <IconGitBranch size={11} /> 父卡: {parent?.title ?? issue.parent_issue_id.slice(0, 8)}
                      </Badge>}
                      {childCount > 0 && <Badge><IconLayers size={11} /> 子卡 {childCount}</Badge>}
                      {issue.auto_retry_count > 0 && <span className={"badge" + (halted ? " badge-danger" : "")}>
                        返工 {issue.auto_retry_count}/{selectedProject.max_auto_cycles}
                      </span>}
                    </div>
                  )}
                  {!!issue.blocked_by.length && <div className="row flex-wrap kanban-deps">
                    {issue.blocked_by.map(depId => {
                      const dep = issueById.get(depId);
                      const resolved = dep?.column_state === "done";
                      return <span key={depId} className={"badge " + (resolved ? "badge-success" : "badge-warn")}>
                        {resolved ? "依赖已解" : "前置阻断"}: {dep?.title ?? depId}
                      </span>;
                    })}
                  </div>}
                </article>;
              })}
            </div>
          </div>;
        })}
      </section>

      {selectedIssue && <section className="wb-panel board-detail stack" aria-label="卡片详情">
        <header className="board-detail-header row flex-wrap">
          <div className="grow stack" style={{ gap: "4px" }}>
            <div className="row flex-wrap">
              <h2>{selectedIssue.title}</h2>
              <Badge>{selectedIssue.column_state}</Badge>
              <Badge>{selectedIssue.issue_id}</Badge>
              {isLoopHalted(selectedIssue, selectedProject.max_auto_cycles) && <span className="badge badge-danger">
                <IconAlertTriangle size={12} /> Loop Halted（已熔断 · 返工 {selectedIssue.auto_retry_count} 次）
              </span>}
            </div>
            <p className="meta tabular">
              {selectedIssue.target_mount_id ? `挂载点：${mountLabel(selectedIssue.target_mount_id)}` : "未指定挂载点"}
              {" · "}
              {selectedIssue.assigned_profile ? `工种：${profileName(selectedIssue.assigned_profile)}` : "未指派工种"}
              {" · "}返工计数：{selectedIssue.auto_retry_count}
            </p>
          </div>
          <div className="row flex-wrap">
            {onInspectTrace && <Button className="primary" disabled={busy}
              onClick={() => onInspectTrace(selectedIssue.issue_id)}>
              <IconTrace size={14} />展开执行追踪瀑布流（Trace）
            </Button>}
            <Button className="subtle-outline" disabled={busy} onClick={() => setIssueForm(selectedIssue)}>编辑卡片</Button>
            {confirmDeleteIssue ? <>
              <Button disabled={busy} onClick={() => setConfirmDeleteIssue(false)}>取消</Button>
              <Button className="danger danger-outline" disabled={busy} onClick={async () => {
                if (await onIssueDelete(selectedIssue.issue_id)) {
                  setConfirmDeleteIssue(false);
                  onSelectIssue("");
                }
              }}>确认删除</Button>
            </> : <Button disabled={busy} onClick={() => setConfirmDeleteIssue(true)}><IconTrash size={14} />删除</Button>}
            <Button aria-label="关闭卡片详情" onClick={() => onSelectIssue("")}><IconClose size={15} /></Button>
          </div>
        </header>

        {selectedIssue.description_md && <pre className="issue-desc">{selectedIssue.description_md}</pre>}

        {(selectedIssue.parent_issue_id || selectedChildren.length > 0 || selectedIssue.blocked_by.length > 0) && (
          <div className="row flex-wrap detail-relations">
            {selectedIssue.parent_issue_id && <Button onClick={() => onSelectIssue(selectedIssue.parent_issue_id!)}>
              <IconGitBranch size={13} />父卡片：{issueById.get(selectedIssue.parent_issue_id)?.title ?? selectedIssue.parent_issue_id}
            </Button>}
            {selectedChildren.map(child => <Button key={child.issue_id} onClick={() => onSelectIssue(child.issue_id)}>
              <IconLayers size={13} />子卡片：{child.title} <Badge>{child.column_state}</Badge>
            </Button>)}
            {selectedIssue.blocked_by.map(depId => {
              const dep = issueById.get(depId);
              const done = dep?.column_state === "done";
              return <Button key={depId} onClick={() => dep && onSelectIssue(dep.issue_id)}>
                {done ? <IconCheckCircle size={13} /> : <IconShieldAlert size={13} />}
                依赖：{dep?.title ?? depId} <Badge>{done ? "已完成" : dep?.column_state ?? "未知"}</Badge>
              </Button>;
            })}
          </div>
        )}

        <div className="detail-actions stack">
          <div className="row flex-wrap">
            <label className="grow">流转备注 / 人工介入理由
              <Input value={reasonDrafts[selectedIssue.issue_id] ?? ""}
                onChange={e => setReasonDrafts(c => ({ ...c, [selectedIssue.issue_id]: e.target.value }))}
                placeholder="可选，记录门禁豁免或打回原因" />
            </label>
          </div>
          <div className="row flex-wrap">
            {selectedIssue.column_state === "backlog" && <Button className="primary" disabled={busy}
              onClick={() => handleMove({ issue_id: selectedIssue.issue_id, target_column: "todo",
                reason: reasonDrafts[selectedIssue.issue_id]?.trim() || undefined })}>
              移至 Todo
            </Button>}
            {selectedIssue.column_state === "todo" && <>
              <Button className="primary" disabled={busy}
                onClick={() => handleMove({ issue_id: selectedIssue.issue_id, target_column: "in_progress",
                  reason: reasonDrafts[selectedIssue.issue_id]?.trim() || undefined })}>
                开始执行 (InProgress)
              </Button>
              <Button disabled={busy}
                onClick={() => handleMove({ issue_id: selectedIssue.issue_id, target_column: "backlog" })}>
                退回 Backlog
              </Button>
            </>}
            {selectedIssue.column_state === "in_progress" && <>
              <Button className="primary" disabled={busy}
                onClick={() => handleMove({ issue_id: selectedIssue.issue_id, target_column: "in_review",
                  reason: reasonDrafts[selectedIssue.issue_id]?.trim() || undefined })}>
                提交审阅 (InReview)
              </Button>
              <Button disabled={busy}
                onClick={() => handleMove({ issue_id: selectedIssue.issue_id, target_column: "blocked",
                  reason: reasonDrafts[selectedIssue.issue_id]?.trim() || undefined })}>
                标记阻断 (Blocked)
              </Button>
              <Button disabled={busy}
                onClick={() => handleMove({ issue_id: selectedIssue.issue_id, target_column: "todo" })}>
                退回 Todo
              </Button>
            </>}
            {selectedIssue.column_state === "blocked" && (isLoopHalted(selectedIssue, selectedProject.max_auto_cycles) ? <>
              <Button className="primary" disabled={busy}
                onClick={() => handleMove({
                  issue_id: selectedIssue.issue_id,
                  target_column: "todo",
                  bypass_gate_by_human: true,
                  reason: reasonDrafts[selectedIssue.issue_id]?.trim() || "人工介入重置熔断",
                })}>
                <IconRollback size={14} />人工介入重置（解除熔断）
              </Button>
              <Button className="subtle-outline" disabled={busy}
                onClick={() => handleMove({
                  issue_id: selectedIssue.issue_id,
                  target_column: "in_review",
                  bypass_gate_by_human: true,
                  reason: reasonDrafts[selectedIssue.issue_id]?.trim() || "人工豁免门禁放行审阅",
                })}>
                人工放行至 InReview
              </Button>
            </> : <>
              <Button className="primary" disabled={busy}
                onClick={() => handleMove({ issue_id: selectedIssue.issue_id, target_column: "todo",
                  reason: reasonDrafts[selectedIssue.issue_id]?.trim() || undefined })}>
                移至 Todo
              </Button>
              <Button disabled={busy}
                onClick={() => handleMove({ issue_id: selectedIssue.issue_id, target_column: "in_progress",
                  reason: reasonDrafts[selectedIssue.issue_id]?.trim() || undefined })}>
                继续执行 (InProgress)
              </Button>
            </>)}
            {selectedIssue.column_state === "in_review" && <>
              <Button className="primary ship-btn" disabled={busy}
                onClick={() => handleMove({ issue_id: selectedIssue.issue_id, target_column: "done",
                  reason: reasonDrafts[selectedIssue.issue_id]?.trim() || undefined })}>
                <IconRocket size={14} />Ship &amp; Done
              </Button>
              <Button className="subtle-outline" disabled={busy}
                onClick={() => handleMove({ issue_id: selectedIssue.issue_id, target_column: "in_progress",
                  reason: reasonDrafts[selectedIssue.issue_id]?.trim() || undefined })}>
                打回修改 (InProgress)
              </Button>
            </>}
            {selectedIssue.column_state === "done" && <Button className="subtle-outline" disabled={busy}
              onClick={() => handleMove({ issue_id: selectedIssue.issue_id, target_column: "todo",
                reason: reasonDrafts[selectedIssue.issue_id]?.trim() || undefined })}>
              重新打开 (Todo)
            </Button>}
          </div>

          {selectedMoveFeedback?.gate_passed === false && <div role="alert" className="stack">
            <strong className="row">
              <IconAlertTriangle size={15} />
              <span>确定性门禁未通过{selectedMoveFeedback.loop_halted ? ` · 已触发 ${selectedProject.max_auto_cycles || 3} 次返工熔断（Loop Halted）` : ""}</span>
            </strong>
            {selectedMoveFeedback.receipt?.stderr_tail && <pre>{selectedMoveFeedback.receipt.stderr_tail}</pre>}
          </div>}

          {!!selectedMoveFeedback?.unlocked_issue_ids.length && <div role="status" className="cleanup stack">
            <strong>已自动解锁下游卡片（{selectedMoveFeedback.unlocked_issue_ids.length}）</strong>
            <div className="row flex-wrap">
              {selectedMoveFeedback.unlocked_issue_ids.map(uid => <Button key={uid} onClick={() => onSelectIssue(uid)}>
                {issueById.get(uid)?.title ?? uid}
              </Button>)}
            </div>
          </div>}
        </div>

        <section className="receipt-panel stack" aria-label="确定性门禁回执">
          <div className="row flex-wrap">
            <h3 className="grow">确定性门禁回执（VerifyGateReceipt）</h3>
            <Button className="subtle-outline" disabled={busy} onClick={() => handleVerify(selectedIssue.issue_id)}>
              <IconPlay size={13} />手动运行验证
            </Button>
          </div>
          {activeReceipt ? <div className={"verify-banner stack " + (activeReceipt.exit_code === 0 ? "pass" : "fail")}>
            <div className="row flex-wrap">
              <span className={"badge " + (activeReceipt.exit_code === 0 ? "badge-success" : "badge-danger")}>
                {activeReceipt.exit_code === 0
                  ? <><IconCheckCircle size={12} /> 通过 · exit 0</>
                  : <><IconAlertTriangle size={12} /> 失败 · exit {activeReceipt.exit_code}</>}
              </span>
              <Badge>执行节点: {nodeName(activeReceipt.executed_on_node)}</Badge>
              <span className="badge" title={activeReceipt.git_tree_oid}>
                tree: {activeReceipt.git_tree_oid.slice(0, 10)}
              </span>
              <Badge>耗时 {activeReceipt.duration_ms} ms</Badge>
            </div>
            {!!activeReceipt.commands_run.length && <div className="meta">
              命令：<code>{activeReceipt.commands_run.join(" && ")}</code>
            </div>}
            {activeReceipt.stderr_tail && <pre aria-label="门禁错误输出">{activeReceipt.stderr_tail}</pre>}
          </div> : <p className="meta">暂无门禁回执，可点击“手动运行验证”或提交审阅触发确定性验证。</p>}
        </section>

        {!!selectedArtifacts.length && <section className="detail-subpanel stack" aria-label="卡片产物">
          <h3>关联产物（{selectedArtifacts.length}）</h3>
          <div className="artifact-grid">
            {selectedArtifacts.map(art => <ArtifactChip key={art.artifact_id} artifactId={art.artifact_id}
              artifact={art} url={getArtifactUrl?.(art)} />)}
          </div>
        </section>}

        <section className="comments-panel stack" aria-label="评论与纠偏流">
          <h3>评论与 Steer 纠偏（{selectedComments.length}）</h3>
          {!selectedComments.length ? <p className="meta">暂无评论记录</p>
            : <div className="stack">
              {selectedComments.map(comment => <article key={comment.comment_id}
                className={"comment-item" + (comment.is_steer ? " steer" : "")}>
                <div className="row flex-wrap">
                  <Badge>{comment.author_kind}</Badge>
                  <strong>{comment.author_id}</strong>
                  {comment.is_steer && <span className="badge badge-accent">Steer 纠偏</span>}
                  <span className="meta grow tabular">{new Date(comment.created_at_ms).toLocaleString()}</span>
                </div>
                <p className="comment-body">{comment.body_md}</p>
                {!!comment.artifact_ids.length && <div className="artifact-grid">
                  {comment.artifact_ids.map(aid => {
                    const art = artifactMap.get(aid);
                    return <ArtifactChip key={aid} artifactId={aid} artifact={art} url={art ? getArtifactUrl?.(art) : undefined} />;
                  })}
                </div>}
              </article>)}
            </div>}

          <form className="stack comment-form" onSubmit={async event => {
            event.preventDefault();
            const text = issueDraft.body.trim();
            if (busy || !text) return;
            const ok = await onCommentAdd({
              issue_id: selectedIssue.issue_id,
              author_kind: "human",
              author_id: authorId,
              is_steer: issueDraft.isSteer,
              body_md: text,
              artifact_ids: issueDraft.artifactIds,
            });
            if (ok) {
              updateIssueDraft(selectedIssue.issue_id, { body: "", isSteer: false, artifactIds: [] });
            }
          }}>
            <Textarea aria-label="评论或纠偏内容" rows={2}
              placeholder="输入评论内容，勾选下方 Steer 可向运行中的 Worker 注入纠偏…"
              value={issueDraft.body}
              onChange={e => updateIssueDraft(selectedIssue.issue_id, { body: e.target.value })} />
            {!!selectedArtifacts.length && <div className="row flex-wrap">
              <span className="meta">附带产物：</span>
              {selectedArtifacts.map(art => <label className="row profile-choice" key={art.artifact_id}>
                <Input type="checkbox" checked={issueDraft.artifactIds.includes(art.artifact_id)}
                  onChange={e => updateIssueDraft(selectedIssue.issue_id, {
                    artifactIds: e.target.checked
                      ? [...issueDraft.artifactIds, art.artifact_id]
                      : issueDraft.artifactIds.filter(id => id !== art.artifact_id),
                  })} />
                <span>{art.file_name}</span>
              </label>)}
            </div>}
            <div className="row flex-wrap">
              <label className="row profile-choice grow">
                <Input type="checkbox" checked={issueDraft.isSteer}
                  onChange={e => updateIssueDraft(selectedIssue.issue_id, { isSteer: e.target.checked })} />
                <span>Steer（运行中纠偏注入）</span>
              </label>
              <Button type="submit" className="primary" disabled={busy || !issueDraft.body.trim()}>
                {issueDraft.isSteer ? <><IconSend size={14} />发送 Steer 纠偏</> : <><IconMessagePlus size={14} />发表评论</>}
              </Button>
            </div>
          </form>
        </section>
      </section>}
    </>}
  </div>;
}
