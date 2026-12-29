import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CreateWorkspaceDialog,
  HOME_WORKSPACE_ID,
  resolveWorkspaceForThread,
  type Device,
} from "../src/index";
import type { ProjectMount } from "@hitch/protocol";

afterEach(cleanup);

describe("CreateWorkspaceDialog (P1-6 & Dialog:101)", () => {
  const localDev: Device = { id: "local", name: "MacBook", online: true };
  const remoteDev: Device = { id: "remote-1", name: "Linux-Box", online: true };

  it("P1-6: preserves selected remote device and draft when selected device goes offline, shows alert, and disables submit", () => {
    const onSubmit = vi.fn();
    const { rerender } = render(
      <CreateWorkspaceDialog
        open
        projectName="Hitch"
        onlineDevices={[localDev, remoteDev]}
        localNodeId="local"
        initialNodeId="local"
        onOpenChange={() => {}}
        onSubmit={onSubmit}
      />,
    );

    const select = screen.getByLabelText("目标设备") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "remote-1" } });
    fireEvent.change(screen.getByLabelText("工作区目录路径"), {
      target: { value: "/srv/repos/Hitch" },
    });
    fireEvent.change(screen.getByLabelText("工作区名称"), {
      target: { value: "Remote Build" },
    });

    // Remote device goes offline while dialog is open
    rerender(
      <CreateWorkspaceDialog
        open
        projectName="Hitch"
        onlineDevices={[localDev]}
        localNodeId="local"
        initialNodeId="local"
        onOpenChange={() => {}}
        onSubmit={onSubmit}
      />,
    );

    // Must NOT silently switch to local or wipe path/label draft
    expect((screen.getByLabelText("目标设备") as HTMLSelectElement).value).toBe("remote-1");
    expect((screen.getByLabelText("工作区目录路径") as HTMLInputElement).value).toBe("/srv/repos/Hitch");
    expect((screen.getByLabelText("工作区名称") as HTMLInputElement).value).toBe("Remote Build");
    expect(screen.getByRole("alert").textContent).toContain("该设备已离线");
    const submitBtn = screen.getByRole("button", { name: "创建工作区" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    fireEvent.click(submitBtn);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("Dialog:101: submits label: undefined when user explicitly clears the workspace name input", () => {
    const onSubmit = vi.fn();
    render(
      <CreateWorkspaceDialog
        open
        projectName="Hitch"
        onlineDevices={[localDev]}
        localNodeId="local"
        initialNodeId="local"
        onOpenChange={() => {}}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("工作区目录路径"), {
      target: { value: "/Users/dev/Code/Hitch" },
    });
    // Auto-suggested basename when untouched
    expect((screen.getByLabelText("工作区名称") as HTMLInputElement).value).toBe("Hitch");

    // User explicitly clears the name input
    fireEvent.change(screen.getByLabelText("工作区名称"), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建工作区" }));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({
      nodeId: "local",
      localPath: "/Users/dev/Code/Hitch",
      label: undefined,
    });
  });
});

describe("workspaceResolve (P1-7 single source of truth)", () => {
  const mkMount = (overrides: Partial<ProjectMount>): ProjectMount => ({
    mount_id: "m-1",
    project_id: "p-1",
    node_id: "linux-1",
    role: "primary-dev",
    local_path: "/srv/App",
    strategy_kind: "in_place_exclusive",
    worktree_include: [],
    setup_commands: [],
    verify_commands: [],
    deleted: false,
    last_hlc_key: "1",
    ...overrides,
  });

  it("preserves POSIX path case sensitivity and enforces project_id on legacy threads", () => {
    const mounts = [
      mkMount({ mount_id: "m-upper", project_id: "p-1", node_id: "linux-1", local_path: "/srv/App" }),
      mkMount({ mount_id: "m-other-proj", project_id: "p-2", node_id: "linux-1", local_path: "/srv/shared" }),
      mkMount({ mount_id: "m-win", project_id: "p-1", node_id: "win-1", local_path: "D:\\Repos\\Hitch" }),
    ];

    // POSIX case mismatch -> must NOT match /srv/App
    expect(
      resolveWorkspaceForThread(
        { origin_node_id: "linux-1", workspace_path: "/srv/app/sub", project_id: "p-1" },
        mounts,
      ),
    ).toBe(HOME_WORKSPACE_ID);

    // POSIX exact case -> matches
    expect(
      resolveWorkspaceForThread(
        { origin_node_id: "linux-1", workspace_path: "/srv/App/sub", project_id: "p-1" },
        mounts,
      ),
    ).toBe("m-upper");

    // Same path, different project_id -> must NOT match p-2 mount
    expect(
      resolveWorkspaceForThread(
        { origin_node_id: "linux-1", workspace_path: "/srv/shared", project_id: "p-1" },
        mounts,
      ),
    ).toBe(HOME_WORKSPACE_ID);

    // Windows drive path -> case-insensitive and backslash-normalized
    expect(
      resolveWorkspaceForThread(
        { origin_node_id: "win-1", workspace_path: "d:/repos/hitch/src", project_id: "p-1" },
        mounts,
      ),
    ).toBe("m-win");
  });
});
