import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, FileText, Folder, RefreshCw } from "lucide-react";
import type { HitchRpcClient, ProjectMount, ThreadSummary, WorkspaceListDirResult, WorkspaceReadFileResult } from "@hitch/protocol";
import { adapterDisplayName, Button, Input, type SidebarThreadItem } from "@hitch/ui-core";
import { HOME_WORKSPACE_ID, resolveWorkspaceForThread } from "./workspaceTabs";

function failure(error: unknown) {
  const code = (error as { code?: number }).code;
  if (code === 403) return "访问被拒绝，请检查挂载权限、路径或文件保护规则。";
  if (code === 404) return "找不到目录或文件，设备可能离线。";
  if (code === 408) return "设备离线或响应超时。";
  return String(error);
}

type TreeProps = {
  client: HitchRpcClient;
  mount: ProjectMount;
  query: string;
  select: (path: string) => void;
};

function Directory({ path, ...tree }: TreeProps & { path?: string }) {
  const { mount, client, query, select } = tree;
  const [data, setData] = useState<WorkspaceListDirResult>();
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    client.workspaceListDir({ mount_id: mount.mount_id, target_node_id: mount.node_id, relative_path: path }).then(result => {
      if (result.mount_id !== mount.mount_id || result.relative_path !== (path ?? "")) throw new Error("目录与请求不匹配");
      if (live) setData(result);
    }).catch(cause => { if (live) setError(failure(cause)); });
    return () => { live = false; };
  }, [client, mount.mount_id, mount.node_id, path]);
  if (error) return <p role="alert">{error}</p>;
  if (!data) return <p role="status">正在读取目录…</p>;
  return <ul className="file-tree">
    {data.entries.map(({ kind, name, relative_path: child, ignored }) => {
      const dir = kind === "dir";
      if (!dir && !name.toLowerCase().includes(query)) return null;
      const open = expanded.includes(child);
      return <li key={child}>
        <button type="button" title={child} disabled={kind === "symlink"} aria-expanded={dir ? open : undefined}
          onClick={() => dir ? setExpanded(open ? expanded.filter(id => id !== child) : [...expanded, child]) : select(child)}>
          {dir ? <>{open ? <ChevronDown /> : <ChevronRight />}<Folder /></> : <FileText />}
          <span className="truncate">{name}</span>{ignored && <small>已忽略</small>}
          {kind === "symlink" && <small>链接不可预览</small>}
        </button>
        {dir && open && <Directory path={child} {...tree} />}
      </li>;
    })}
    {!data.entries.length && <li>空目录</li>}
    {data.truncated && <li>目录过大，仅显示部分条目。</li>}
  </ul>;
}

function Preview({ client, mount, path }: Pick<TreeProps, "client" | "mount"> & { path: string }) {
  const [data, setData] = useState<WorkspaceReadFileResult>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    client.workspaceReadFile({ mount_id: mount.mount_id, target_node_id: mount.node_id, relative_path: path }).then(result => {
      if (result.mount_id !== mount.mount_id || result.relative_path !== path) throw new Error("文件与请求不匹配");
      if (live) setData(result);
    }).catch(cause => { if (live) setError(failure(cause)); });
    return () => { live = false; };
  }, [client, mount.mount_id, mount.node_id, path]);
  return <section aria-label="只读预览">
    <h3>{path}</h3>
    {error ? <p role="alert">{error}</p> : !data ? <p role="status">读取中…</p> :
      data.is_binary ? <p>二进制文件，无法预览。</p> : <>
        {data.truncated && <p>内容已截断 · 原文件 {data.size_bytes} B</p>}
        <pre>{data.content}</pre>
      </>}
  </section>;
}

export function WorkspaceFiles({ client, mount }: Pick<TreeProps, "client" | "mount">) {
  const [query, setQuery] = useState("");
  const [version, setVersion] = useState(0);
  const [path, select] = useState("");
  return <div className="inspector-group">
    <div className="row"><Input type="search" aria-label="筛选文件名" placeholder="筛选文件名" value={query}
      onChange={event => setQuery(event.target.value)} />
      <Button aria-label="刷新目录" title="刷新目录" onClick={() => { select(""); setVersion(v => v + 1); }}>
        <RefreshCw size={14} />
      </Button>
    </div>
    <Directory key={version} client={client} mount={mount} query={query.trim().toLowerCase()} select={select} />
    {path && <Preview key={path} client={client} mount={mount} path={path} />}
  </div>;
}

export function WorkspaceHistory({ mount, mounts, items, open }: {
  mount?: ProjectMount; mounts: ProjectMount[]; items: SidebarThreadItem[]; open: (thread: ThreadSummary) => void;
}) {
  const [scope, setScope] = useState("工作区");
  const [query, setQuery] = useState("");
  const matches = items.filter(({ title, thread }) => {
    const workspace = resolveWorkspaceForThread(thread, mounts);
    if (scope === "工作区" && workspace !== (mount?.mount_id ?? HOME_WORKSPACE_ID)) return false;
    if (scope === "项目" && (!mount || (thread.project_id ?? mounts.find(m => m.mount_id === workspace)?.project_id) !== mount.project_id)) return false;
    return [title, thread.thread_id, thread.workspace_path, thread.origin_node_id].join(" ").toLowerCase().includes(query.trim().toLowerCase());
  }).sort((a, b) => b.thread.updated_at_ms - a.thread.updated_at_ms);
  return <div className="inspector-group">
    <div className="history-scopes" role="group" aria-label="会话范围">
      {["工作区", "项目", "全部"].map(name => <button key={name} type="button" aria-pressed={name === scope}
        disabled={name === "项目" && !mount} onClick={() => setScope(name)}>{name}</button>)}
    </div>
    <Input type="search" aria-label="搜索会话" placeholder="搜索会话" value={query} onChange={e => setQuery(e.target.value)} />
    <div className="inspector-list">
      {matches.map(({ title, thread }) => <button key={thread.thread_id} type="button" className="inspector-card history-link"
        onClick={() => open(thread)}>
        <strong className="truncate">{title}</strong>
        <small>{adapterDisplayName(thread.adapter)} · {thread.origin_node_id}</small>
        <small className="truncate">{thread.workspace_path}</small>
      </button>)}
      {!matches.length && <p>暂无匹配的会话</p>}
    </div>
  </div>;
}
