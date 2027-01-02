import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodeSettingsSnapshot, ProjectMount, PtySessionSummary, ThreadSummary } from "@hitch/protocol";
import {
  Composer,
  HOME_WORKSPACE_ID,
  resolveWorkspaceForTerminal,
  resolveWorkspaceForThread,
} from "../src";

afterEach(() => {
  cleanup();
});

function makeMount(overrides: Partial<ProjectMount> = {}): ProjectMount {
  return {
    mount_id: "mnt-1",
    project_id: "proj-1",
    node_id: "node-a",
    role: "primary-dev",
    local_path: "/srv/repo",
    strategy_kind: "in_place_exclusive",
    worktree_include: [],
    setup_commands: [],
    verify_commands: [],
    last_hlc_key: "1",
    deleted: false,
    ...overrides,
  };
}

function makeSnapshot(): NodeSettingsSnapshot {
  return {
    external_skill_sync: { enabled: false, targets: ["shared"] },
    node_id: "local",
    display_name: "LocalBox",
    os_arch: "linux x64",
    daemon_version: "2.0.0",
    config_revision: 1,
    worktree_root: "/tmp/wt",
    enable_os_sandbox: false,
    auto_allow_command_prefixes: [],
    today_api_spent_usd: 0,
    daily_api_cap_usd: 10,
    agent_configs: [
      {
        adapter: { slot: "codex" },
        enabled: true,
        label: "Codex",
        binary_path: null,
        default_provider: null,
        default_model: "gpt-5.4",
        default_effort: "high",
        args: [],
        extra_env: {},
        opens_as: "chat",
        tui_command: null,
        tui_extra_args: [],
      },
    ],
    builtin_pi_providers: [],
    agent_probes: [],
  };
}

describe("Item 83 W3-OMP-Fix ui-core regressions", () => {
  it("P1-4: mount_id match verifies origin_node_id so threads/terminals from an old node are not assigned to a migrated mount", () => {
    const migratedMount = makeMount({
      mount_id: "mnt-migrated",
      project_id: "proj-1",
      node_id: "node-new",
      local_path: "/srv/new-host/app",
    });
    const oldNodeOtherMount = makeMount({
      mount_id: "mnt-old-host",
      project_id: "proj-1",
      node_id: "node-old",
      local_path: "/srv/old-host/app",
    });

    // Thread still carries mount_id="mnt-migrated", but origin_node_id is "node-old" (mount migrated to node-new)
    const oldNodeThreadNoFallback: Pick<ThreadSummary, "mount_id" | "origin_node_id" | "workspace_path" | "project_id"> = {
      mount_id: "mnt-migrated",
      origin_node_id: "node-old",
      workspace_path: "/srv/unmapped/app",
      project_id: "proj-1",
    };
    expect(resolveWorkspaceForThread(oldNodeThreadNoFallback, [migratedMount])).toBe(HOME_WORKSPACE_ID);

    // When old node still has a path-matching mount, it falls back to that old-node mount rather than node-new's mount
    const oldNodeThreadWithPathFallback: Pick<ThreadSummary, "mount_id" | "origin_node_id" | "workspace_path" | "project_id"> = {
      mount_id: "mnt-migrated",
      origin_node_id: "node-old",
      workspace_path: "/srv/old-host/app/sub",
      project_id: "proj-1",
    };
    expect(
      resolveWorkspaceForThread(oldNodeThreadWithPathFallback, [migratedMount, oldNodeOtherMount]),
    ).toBe("mnt-old-host");

    // Thread on node-new with mount_id="mnt-migrated" matches cleanly
    const newNodeThread: Pick<ThreadSummary, "mount_id" | "origin_node_id" | "workspace_path" | "project_id"> = {
      mount_id: "mnt-migrated",
      origin_node_id: "node-new",
      workspace_path: "/srv/new-host/app",
      project_id: "proj-1",
    };
    expect(resolveWorkspaceForThread(newNodeThread, [migratedMount, oldNodeOtherMount])).toBe("mnt-migrated");

    // Same node-identity protection applies to terminals
    const oldNodePty: Pick<PtySessionSummary, "mount_id" | "origin_node_id" | "cwd" | "project_id"> = {
      mount_id: "mnt-migrated",
      origin_node_id: "node-old",
      cwd: "/srv/unmapped/app",
      project_id: "proj-1",
    };
    expect(resolveWorkspaceForTerminal(oldNodePty, [migratedMount])).toBe(HOME_WORKSPACE_ID);
  });

  it("W3-OMP-Fix2 P1-4: empty, whitespace, or missing origin_node_id never matches a mount by mount_id or path", () => {
    const mount = makeMount({
      mount_id: "mnt-strict",
      project_id: "proj-1",
      node_id: "node-a",
      local_path: "/srv/strict-app",
    });

    for (const badNodeId of ["", "   ", undefined as unknown as string, null as unknown as string]) {
      expect(
        resolveWorkspaceForThread(
          {
            mount_id: "mnt-strict",
            origin_node_id: badNodeId,
            workspace_path: "/srv/strict-app",
            project_id: "proj-1",
          },
          [mount],
        ),
      ).toBe(HOME_WORKSPACE_ID);

      expect(
        resolveWorkspaceForTerminal(
          {
            mount_id: "mnt-strict",
            origin_node_id: badNodeId,
            cwd: "/srv/strict-app",
            project_id: "proj-1",
          },
          [mount],
        ),
      ).toBe(HOME_WORKSPACE_ID);
    }

    // Exact non-empty origin_node_id still matches cleanly
    expect(
      resolveWorkspaceForThread(
        {
          mount_id: "mnt-strict",
          origin_node_id: "node-a",
          workspace_path: "/srv/other",
          project_id: "proj-1",
        },
        [mount],
      ),
    ).toBe("mnt-strict");
  });

  it("P0-3: Composer defensively guards non-string text values (e.g. Function from prototype lookup) without crashing", () => {
    const poisonedText = Object.prototype.constructor as unknown as string;
    expect(() =>
      render(
        <Composer
          nodes={[{ id: "local", name: "LocalBox" }]}
          snapshot={makeSnapshot()}
          busy={false}
          text={poisonedText}
          onTextChange={vi.fn()}
          onNodeChange={vi.fn()}
          onSend={vi.fn().mockResolvedValue(true)}
        />,
      ),
    ).not.toThrow();
    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    expect(textarea.value).toBe("");
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
