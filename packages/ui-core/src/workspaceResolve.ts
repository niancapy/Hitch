import type { ProjectMount, PtySessionSummary, ThreadSummary } from "@hitch/protocol";

export const HOME_WORKSPACE_ID = "__home__";

const WINDOWS_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/;

/**
 * OS-aware filesystem path normalization:
 * - Windows drive paths (e.g. `C:\Foo\Bar` or `D:/Code`) fold backslashes and case.
 * - POSIX paths (e.g. `/home/Dev/App`) preserve case sensitivity and keep root `/`.
 */
export function normalizeFsPath(path?: string | null): string {
  if (!path) return "";
  const trimmed = path.trim();
  if (!trimmed) return "";
  if (WINDOWS_DRIVE_PATH_RE.test(trimmed)) {
    return trimmed.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  }
  const normalized = trimmed.replace(/\/+$/, "");
  return normalized || "/";
}

function isPathWithinMount(targetPath: string, mountPath: string): boolean {
  if (!targetPath || !mountPath) return false;
  if (targetPath === mountPath) return true;
  if (mountPath === "/") return targetPath.startsWith("/");
  return targetPath.startsWith(mountPath + "/");
}

function resolveMountByIdentityAndPath(
  item: {
    mount_id?: string | null;
    origin_node_id?: string | null;
    project_id?: string | null;
  },
  rawPath: string | null | undefined,
  mounts: readonly ProjectMount[],
): string {
  const activeMounts = mounts.filter(m => !m.deleted);
  const hasOriginNodeId =
    typeof item.origin_node_id === "string" && item.origin_node_id.trim() !== "";
  if (item.mount_id && hasOriginNodeId) {
    const exact = activeMounts.find(m => m.mount_id === item.mount_id);
    if (
      exact &&
      exact.node_id === item.origin_node_id &&
      (!item.project_id || exact.project_id === item.project_id)
    ) {
      return exact.mount_id;
    }
  }

  const itemPath = normalizeFsPath(rawPath);
  if (itemPath && hasOriginNodeId) {
    let bestMount: ProjectMount | undefined;
    let bestLen = -1;
    for (const m of activeMounts) {
      if (m.node_id !== item.origin_node_id) continue;
      if (item.project_id && m.project_id !== item.project_id) continue;
      const mp = normalizeFsPath(m.local_path);
      if (!mp) continue;
      if (isPathWithinMount(itemPath, mp)) {
        if (mp.length > bestLen) {
          bestLen = mp.length;
          bestMount = m;
        }
      }
    }
    if (bestMount) return bestMount.mount_id;
  }

  return HOME_WORKSPACE_ID;
}

export function resolveWorkspaceForThread(
  thread: Pick<ThreadSummary, "mount_id" | "origin_node_id" | "workspace_path" | "project_id">,
  mounts: readonly ProjectMount[],
): string {
  return resolveMountByIdentityAndPath(thread, thread.workspace_path, mounts);
}

export function resolveWorkspaceForTerminal(
  pty: Pick<PtySessionSummary, "mount_id" | "origin_node_id" | "cwd" | "project_id">,
  mounts: readonly ProjectMount[],
): string {
  return resolveMountByIdentityAndPath(pty, pty.cwd, mounts);
}
