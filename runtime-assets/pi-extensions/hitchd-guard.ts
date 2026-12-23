import { lstatSync, realpathSync } from "node:fs";
import * as path from "node:path";

type ToolCall = { toolName: string; input: Record<string, unknown> };
type GuardResult = { block: true; reason: string } | undefined;
type Pi = { on(event: "tool_call", handler: (event: ToolCall) => Promise<GuardResult>): void };

const exploration = new Set(["read", "grep", "find", "ls"]);

function contains(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

// Pi 1.11 varies only the supplied spelling, never the workspace prefix.
function readSpellings(target: string): Set<string> {
  const spellings = new Set<string>();
  for (const name of [target, target.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ")]) {
    const nfd = name.normalize("NFD");
    spellings.add(name);
    spellings.add(name.replace(/ (AM|PM)\./gi, "\u202f$1."));
    spellings.add(nfd);
    spellings.add(name.replaceAll("'", "\u2019"));
    spellings.add(nfd.replaceAll("'", "\u2019"));
    spellings.add(name.normalize("NFC"));
  }
  return spellings;
}

function inside(root: string, target: unknown): boolean {
  // Only literal local paths qualify. Pi can expand prefixes and decode file URLs.
  if (typeof target !== "string" || !target || /^[@~]|^\/[a-z]\/|\0/i.test(target)) return false;
  if (process.platform === "win32") {
    // Reject drive-relative, root-relative, device, and alternate stream names.
    if (/^[\\/]/.test(target) && !/^[\\/]{2}[^\\/.?]/.test(target)) return false;
    const local = target.replace(/^[a-z]:(?=[\\/](?![\\/]))/i, "");
    if (local.includes(":")) return false;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return false;
  try {
    const realRoot = realpathSync.native(root);
    let found = false;
    for (const spelling of readSpellings(target)) {
      const candidate = path.resolve(root, spelling);
      if (!contains(root, candidate)) return false;
      // Stop at dangling links so they cannot inherit a parent's approval.
      let existing = candidate;
      while (!lstatSync(existing, { throwIfNoEntry: false })) {
        const parent = path.dirname(existing);
        if (parent === existing) return false;
        existing = parent;
      }
      if (!contains(realRoot, realpathSync.native(existing))) return false;
      if (existing === candidate) {
        if (spelling === target) return true;
        if (found) return false;
        found = true;
      }
    }
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error) return false;
    throw error;
  }
}

export default function hitchdGuard(pi: Pi) {
  const {
    HITCH_WORKSPACE_ROOT: workspace,
    HITCH_PERM_MODE: mode,
    HITCH_BROKER_HTTP_URL: url,
    HITCH_BROKER_TOKEN: token,
    HITCH_PI_VARIANT: piVariant,
  } = process.env;
  const workspaceRoot = workspace && path.resolve(workspace);
  const block = (reason: string): GuardResult => ({
    block: true,
    reason: `[hitchd:${piVariant}] ${reason}`,
  });

  pi.on("tool_call", async ({ toolName, input }) => {
    if (!workspaceRoot || !input) return block("Missing workspace or tool input.");
    if (exploration.has(toolName) && inside(workspaceRoot, input.path ?? ".")) return;
    if (mode === "read_only") return block(`Read-only worker cannot use ${toolName} here.`);
    if (mode === "auto_in_worktree" && (toolName === "write" || toolName === "edit")) {
      if (inside(workspaceRoot, input.path)) return;
    }

    if (!token || !url || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) {
      return block("Permission broker is not configured.");
    }
    try {
      const response = await fetch(`${url}/internal/pi-permission-request`, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ piVariant, toolName, input, workspaceRoot }),
      });
      if (!response.ok) return block(`Permission broker returned HTTP ${response.status}.`);
      const decision = await response.json();
      if (decision?.approved === true) return;
      return block(typeof decision?.reason === "string" ? decision.reason : "Permission denied.");
    } catch {
      return block("Permission broker unavailable or invalid response.");
    }
  });
}
