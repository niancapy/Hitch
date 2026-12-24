import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HitchRpcClient, type SshHostTarget } from "@hitch/protocol";
import { RemoteHosts } from "../src";

afterEach(cleanup);

it("isolates SSH progress, retry and connected actions by target", () => {
  const ssh_targets: SshHostTarget[] = ["host-a", "host-b"].map(target_id => ({
    target_id, label: target_id, hostname: target_id, port: 22, username: "user", source: { kind: "manual" },
    identity_file: null, proxy_jump: null, use_multiplexing: false, reconnect_on_launch: false,
    bound_node_id: null, connection_state: { status: "disconnected" },
  }));
  const hosts = { local_node_id: "local", local_display_name: "Local", servers: [], ssh_targets };
  const connect = vi.fn();
  const props = { client: new HitchRpcClient("ws://test"), hosts, busy: false, connect,
    run: vi.fn(), refresh: vi.fn(), onManage: vi.fn(), onTerminal: vi.fn() };
  const { rerender } = render(<RemoteHosts {...props} bootstrap={{}} />);
  const a = within(screen.getByText("host-a").closest("section")!);
  const b = within(screen.getByText("host-b").closest("section")!);
  fireEvent.click(a.getByText("Connect"));
  const first = { inFlight: true, stage: "probing_remote_platform", detail: "probe A" } as const;
  rerender(<RemoteHosts {...props} bootstrap={{ "host-a": first }} />);
  fireEvent.click(a.getByText("Connect"));
  fireEvent.click(b.getByText("Connect"));
  expect(connect.mock.calls).toEqual([["host-a"], ["host-b"]]);
  rerender(<RemoteHosts {...props} bootstrap={{ "host-a": first,
    "host-b": { inFlight: true, stage: "promoting_with_self_test", detail: "test B" } }} />);
  expect(a.getByRole("progressbar").getAttribute("value")).toBe("2");
  expect(b.getByRole("progressbar").getAttribute("value")).toBe("4");
  const connected: SshHostTarget = { ...ssh_targets[1]!, bound_node_id: "b",
    connection_state: { status: "connected", daemon_version: "3" } };
  const bound: SshHostTarget = { ...ssh_targets[0]!, bound_node_id: "a", connection_state: connected.connection_state };
  rerender(<RemoteHosts {...props} hosts={{ ...hosts, ssh_targets: [connected, bound] }}
    bootstrap={{ "host-a": { inFlight: false, error: "A failed" } }} />);
  expect(a.getByRole("alert").textContent).toBe("A failed");
  expect(a.getByText("管理设置")).toBeTruthy();
  expect(b.getByText(/已连接 · hitchd 3/)).toBeTruthy();
  expect(b.queryByRole("alert")).toBeNull();
  fireEvent.click(a.getByText("重试"));
  expect(connect).toHaveBeenLastCalledWith("host-a");
});
