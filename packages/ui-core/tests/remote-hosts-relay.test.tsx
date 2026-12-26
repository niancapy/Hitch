import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  HitchRpcClient,
  type HostsListResult,
  type RelayInvitation,
  type RemoteDaemonServerEntry,
  type SshHostTarget,
} from "@hitch/protocol";
import { RemoteHosts } from "../src";

const EMOJI_RE = /[\u{2300}-\u{23FF}\u{25A0}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;

function sampleInvitation(overrides: Partial<RelayInvitation> = {}): RelayInvitation {
  return {
    v: 1,
    role: "mesh",
    origin: "wss://relay.example.test",
    routing_token: "rt_ephemeral_token_0123456789",
    kid: "kid-1",
    psk: "psk_ephemeral_secret_0123456789",
    node_id: "remote-relay-1",
    public_key_hex: "a".repeat(64),
    nonce: "nonce_ephemeral_0123456789",
    expires_at_ms: Date.now() + 300_000,
    signature: "sig_0123456789",
    ...overrides,
  };
}

function makeTarget(overrides: Partial<SshHostTarget> = {}): SshHostTarget {
  return {
    target_id: "ssh-dev",
    label: "Dev Linux",
    source: { kind: "ssh_config", alias: "dev-linux" },
    hostname: "dev.internal",
    port: 22,
    username: "ubuntu",
    identity_file: null,
    proxy_jump: null,
    use_multiplexing: true,
    reconnect_on_launch: true,
    bound_node_id: "node-ssh",
    transport_mode: "auto",
    transport_revision: 3,
    connection_state: { status: "connected", daemon_version: "0.7.0" },
    ...overrides,
  };
}

function makeServer(overrides: Partial<RemoteDaemonServerEntry> = {}): RemoteDaemonServerEntry {
  return {
    node_id: "node-direct",
    alias: "Studio Mac",
    endpoint_url: "ws://10.0.0.5:9400/mesh",
    active_path: "direct_ws",
    online: true,
    latency_ms: 8,
    daemon_version: "0.7.0",
    enabled_agents: [{ slot: "codex" }],
    reconnect_on_launch: true,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("switches SSH transport mode with expected_revision, disables in-flight selector, handles errors, and renders ActivePath badges", async () => {
  const servers: RemoteDaemonServerEntry[] = [
    makeServer({ node_id: "n-direct", alias: "Direct Box", active_path: "direct_ws" }),
    makeServer({ node_id: "n-fwd", alias: "Tunnel Box", active_path: "ssh_forward" }),
    makeServer({ node_id: "n-stdio", alias: "Stdio Box", active_path: "ssh_stdio" }),
    makeServer({ node_id: "n-relay", alias: "Relay Box", endpoint_url: "relay://n-relay", active_path: "blind_relay" }),
    makeServer({ node_id: "n-via", alias: "Via Box", active_path: "via" }),
  ];
  const target = makeTarget({ target_id: "ssh-1", label: "Build Box", bound_node_id: "n-fwd", transport_mode: "auto", transport_revision: 4 });
  const hosts: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local Workstation",
    relay_status: "disabled",
    servers,
    ssh_targets: [target],
  };

  let resolveSwitch!: () => void;
  const onSetSshTransport = vi.fn()
    .mockImplementationOnce(() => new Promise<void>(resolve => { resolveSwitch = resolve; }))
    .mockRejectedValueOnce(Object.assign(new Error("Revision conflict"), { code: 409 }));

  const { container } = render(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={hosts}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onSetSshTransport={onSetSshTransport}
    />,
  );

  // ActivePath badges on servers
  expect(within(screen.getByText("Direct Box").closest("section")!).getByText("直连 Mesh")).toBeTruthy();
  expect(within(screen.getByText("Tunnel Box").closest("section")!).getByText("SSH -L 隧道")).toBeTruthy();
  expect(within(screen.getByText("Stdio Box").closest("section")!).getByText("SSH Stdio")).toBeTruthy();
  expect(within(screen.getByText("Relay Box").closest("section")!).getByText("自托管盲中继")).toBeTruthy();
  expect(within(screen.getByText("Via Box").closest("section")!).getByText("中转路由")).toBeTruthy();
  expect(screen.getAllByText(/端到端 Noise 加密/).length).toBeGreaterThanOrEqual(1);

  const sshCard = within(screen.getByText("Build Box").closest("section")!);
  const select = sshCard.getByLabelText("传输模式") as HTMLSelectElement;
  expect(select.value).toBe("auto");

  fireEvent.change(select, { target: { value: "ssh_forward" } });
  expect(onSetSshTransport).toHaveBeenCalledWith({
    target_id: "ssh-1",
    mode: "ssh_forward",
    expected_revision: 4,
  });
  expect(select.disabled).toBe(true);

  await act(async () => { resolveSwitch(); });
  await waitFor(() => expect(select.disabled).toBe(false));

  // Trigger a 409 conflict error
  fireEvent.change(select, { target: { value: "ssh_stdio" } });
  await waitFor(() => {
    expect(sshCard.getByRole("alert").textContent).toMatch(/版本|冲突|刷新/);
  });

  // Zero emoji anywhere
  expect(container.textContent).not.toMatch(EMOJI_RE);
});

it("configures blind relay using password inputs with zero storage persistence and renders all desensitized statuses", async () => {
  const localSet = vi.spyOn(Storage.prototype, "setItem");
  const hosts: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "credentials_required",
    servers: [],
    ssh_targets: [],
  };
  const onConfigureRelay = vi.fn().mockResolvedValue({ relay_status: "registered", session_only: true });

  const { rerender } = render(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={hosts}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onConfigureRelay={onConfigureRelay}
    />,
  );

  const relayCard = within(screen.getByRole("heading", { name: "自托管盲中继" }).nextElementSibling as HTMLElement);
  expect(relayCard.getByText(/需要重新提供凭据/)).toBeTruthy();

  const originInput = relayCard.getByLabelText("中继地址") as HTMLInputElement;
  const credInput = relayCard.getByLabelText("中继凭据") as HTMLInputElement;
  expect(credInput.type).toBe("password");

  fireEvent.change(originInput, { target: { value: "wss://relay.company.internal" } });
  fireEvent.change(credInput, { target: { value: "super-secret-reg-key" } });
  fireEvent.click(relayCard.getByRole("button", { name: "保存并连接中继" }));

  await waitFor(() => {
    expect(onConfigureRelay).toHaveBeenCalledWith({
      enabled: true,
      origin: "wss://relay.company.internal",
      credential: "super-secret-reg-key",
    });
  });

  // Secret input must be cleared after submit and never written to Web Storage
  await waitFor(() => expect(credInput.value).toBe(""));
  expect(localSet).not.toHaveBeenCalled();

  // Signed token mode exposes routing_token password input
  const authMode = relayCard.getByLabelText("凭据模式") as HTMLSelectElement;
  fireEvent.change(authMode, { target: { value: "signed_token" } });
  const tokenInput = relayCard.getByLabelText("路由令牌 (Routing Token)") as HTMLInputElement;
  expect(tokenInput.type).toBe("password");

  fireEvent.change(originInput, { target: { value: "wss://relay.company.internal" } });
  fireEvent.change(credInput, { target: { value: "jwt.header.sig" } });
  fireEvent.change(tokenInput, { target: { value: "rt_bound_12345" } });
  fireEvent.click(relayCard.getByRole("button", { name: "保存并连接中继" }));

  await waitFor(() => {
    expect(onConfigureRelay).toHaveBeenLastCalledWith({
      enabled: true,
      origin: "wss://relay.company.internal",
      credential: "jwt.header.sig",
      routing_token: "rt_bound_12345",
    });
  });
  expect(localSet).not.toHaveBeenCalled();

  // Rerender across remaining RelayStatus states
  rerender(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={{ ...hosts, relay_status: "registered" }}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onConfigureRelay={onConfigureRelay}
    />,
  );
  expect(relayCard.getByText(/已连接注册/)).toBeTruthy();
  expect(relayCard.getByText("wss://relay.company.internal")).toBeTruthy();
  expect(relayCard.queryByText(/super-secret-reg-key/)).toBeNull();
  expect(relayCard.queryByText(/jwt\.header\.sig/)).toBeNull();

  rerender(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={{ ...hosts, relay_status: "reconnecting" }}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onConfigureRelay={onConfigureRelay}
    />,
  );
  expect(relayCard.getByText(/重连中/)).toBeTruthy();

  rerender(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={{ ...hosts, relay_status: "rejected" }}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onConfigureRelay={onConfigureRelay}
    />,
  );
  expect(relayCard.getByText(/凭据被拒绝|连接被拒绝/)).toBeTruthy();
});

it("issues and copies one-time relay invitation, validates and pairs invitations, and revokes blind-relay peers", async () => {
  const localSet = vi.spyOn(Storage.prototype, "setItem");
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  const invitation = sampleInvitation();
  const onInviteRelay = vi.fn().mockResolvedValue({ invitation });
  const onPairRelay = vi.fn().mockResolvedValue(
    makeServer({ node_id: invitation.node_id, alias: "Paired Peer", active_path: "blind_relay" }),
  );
  const onRevokeRelay = vi.fn().mockResolvedValue(undefined);

  const hosts: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "registered",
    servers: [
      makeServer({
        node_id: "peer-blind-1",
        alias: "Home Desktop",
        endpoint_url: "relay://peer-blind-1",
        active_path: "blind_relay",
      }),
    ],
    ssh_targets: [],
  };

  render(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={hosts}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onInviteRelay={onInviteRelay}
      onPairRelay={onPairRelay}
      onRevokeRelay={onRevokeRelay}
    />,
  );

  const relayCard = within(screen.getByRole("heading", { name: "自托管盲中继" }).nextElementSibling as HTMLElement);

  // 1. Issue invitation
  fireEvent.click(relayCard.getByRole("button", { name: "生成配对邀请" }));
  await waitFor(() => expect(onInviteRelay).toHaveBeenCalledTimes(1));

  const inviteDisplay = await relayCard.findByLabelText("一次性配对邀请") as HTMLTextAreaElement;
  expect(JSON.parse(inviteDisplay.value)).toEqual(invitation);

  // Copy invitation
  fireEvent.click(relayCard.getByRole("button", { name: /复制邀请/ }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(inviteDisplay.value));
  expect(relayCard.getByRole("button", { name: /已复制/ })).toBeTruthy();

  // Clear invitation display
  fireEvent.click(relayCard.getByRole("button", { name: "清空显示" }));
  expect(relayCard.queryByLabelText("一次性配对邀请")).toBeNull();
  expect(localSet).not.toHaveBeenCalled();

  // 2. Pair validation: invalid JSON -> alert without calling onPairRelay
  const pairInput = relayCard.getByLabelText("粘贴对端配对邀请") as HTMLTextAreaElement;
  fireEvent.change(pairInput, { target: { value: "{not-json" } });
  fireEvent.click(relayCard.getByRole("button", { name: "配对连接" }));
  expect(relayCard.getByRole("alert").textContent).toMatch(/JSON|格式/);
  expect(onPairRelay).not.toHaveBeenCalled();

  // Incomplete JSON object -> alert without calling onPairRelay
  fireEvent.change(pairInput, { target: { value: JSON.stringify({ v: 1, origin: "wss://relay.example.test" }) } });
  fireEvent.click(relayCard.getByRole("button", { name: "配对连接" }));
  expect(relayCard.getByRole("alert").textContent).toMatch(/缺少|必填|字段/);
  expect(onPairRelay).not.toHaveBeenCalled();

  // Valid invitation -> calls onPairRelay and clears textarea
  fireEvent.change(pairInput, { target: { value: JSON.stringify(invitation) } });
  fireEvent.click(relayCard.getByRole("button", { name: "配对连接" }));
  await waitFor(() => expect(onPairRelay).toHaveBeenCalledWith({ invitation }));
  await waitFor(() => expect(pairInput.value).toBe(""));
  expect(localSet).not.toHaveBeenCalled();

  // 3. Revoke blind-relay peer with inline confirmation
  const serverCard = within(screen.getByText("Home Desktop").closest("section")!);
  fireEvent.click(serverCard.getByRole("button", { name: "撤销中继访问" }));
  expect(onRevokeRelay).not.toHaveBeenCalled();
  fireEvent.click(serverCard.getByRole("button", { name: "确认撤销" }));
  await waitFor(() => expect(onRevokeRelay).toHaveBeenCalledWith({ node_id: "peer-blind-1" }));
});

it("[P0] clears relay secrets on submit failure, auth mode switch, origin change, and disable to prevent cross-relay leak", async () => {
  const onConfigureRelay = vi.fn()
    .mockRejectedValueOnce(new Error("Relay A rejected"))
    .mockResolvedValueOnce({ relay_status: "registered", session_only: true })
    .mockResolvedValueOnce({ relay_status: "disabled", session_only: true });

  const hosts: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "registered",
    servers: [],
    ssh_targets: [],
  };

  render(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={hosts}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onConfigureRelay={onConfigureRelay}
    />,
  );

  const relayCard = within(screen.getByRole("heading", { name: "自托管盲中继" }).nextElementSibling as HTMLElement);
  const originInput = relayCard.getByLabelText("中继地址") as HTMLInputElement;
  const authMode = relayCard.getByLabelText("凭据模式") as HTMLSelectElement;
  const credInput = relayCard.getByLabelText("中继凭据") as HTMLInputElement;

  // 1. Submit in signed_token mode to Relay A -> fails; secrets must be cleared immediately upon submit.
  fireEvent.change(authMode, { target: { value: "signed_token" } });
  const tokenInput = relayCard.getByLabelText("路由令牌 (Routing Token)") as HTMLInputElement;
  fireEvent.change(originInput, { target: { value: "wss://relay-a.example.test" } });
  fireEvent.change(credInput, { target: { value: "jwt-secret-for-relay-a" } });
  fireEvent.change(tokenInput, { target: { value: "rt-secret-for-relay-a" } });
  fireEvent.click(relayCard.getByRole("button", { name: "保存并连接中继" }));

  await waitFor(() => expect(relayCard.getByRole("alert").textContent).toContain("Relay A rejected"));
  expect(credInput.value).toBe("");
  expect(tokenInput.value).toBe("");

  // 2. Typing secrets and switching auth mode clears both credential and routing token.
  fireEvent.change(credInput, { target: { value: "jwt-never-leak" } });
  fireEvent.change(tokenInput, { target: { value: "rt-never-leak" } });
  fireEvent.change(authMode, { target: { value: "static_key" } });
  expect(credInput.value).toBe("");
  fireEvent.change(authMode, { target: { value: "signed_token" } });
  expect((relayCard.getByLabelText("路由令牌 (Routing Token)") as HTMLInputElement).value).toBe("");

  // 3. Switching back to static_key and changing origin to Relay B clears typed secrets and never sends routing_token.
  fireEvent.change(authMode, { target: { value: "static_key" } });
  fireEvent.change(credInput, { target: { value: "stale-key-for-a" } });
  fireEvent.change(originInput, { target: { value: "wss://relay-b.example.test" } });
  expect(credInput.value).toBe("");

  fireEvent.change(credInput, { target: { value: "static-key-for-b" } });
  fireEvent.click(relayCard.getByRole("button", { name: "保存并连接中继" }));
  await waitFor(() => expect(onConfigureRelay).toHaveBeenCalledTimes(2));
  expect(onConfigureRelay).toHaveBeenNthCalledWith(2, {
    enabled: true,
    origin: "wss://relay-b.example.test",
    credential: "static-key-for-b",
  });
  expect("routing_token" in onConfigureRelay.mock.calls[1]![0]).toBe(false);

  // 4. Disabling relay immediately clears typed secrets.
  fireEvent.change(credInput, { target: { value: "typed-before-disable" } });
  fireEvent.click(relayCard.getByRole("button", { name: "停用中继" }));
  fireEvent.click(relayCard.getByRole("button", { name: "确认停用" }));
  await waitFor(() => expect(onConfigureRelay).toHaveBeenCalledTimes(3));
  expect(credInput.value).toBe("");
});

it("[P1-1] clears stale invitation on reconfigure/disable, guards copy race with epoch, and clears timer on unmount", async () => {
  let resolveCopyA!: () => void;
  const writeText = vi.fn()
    .mockImplementationOnce(() => new Promise<void>(resolve => { resolveCopyA = resolve; }))
    .mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  const inviteA = sampleInvitation({ kid: "kid-a", psk: "psk_a" });
  const inviteB = sampleInvitation({ kid: "kid-b", psk: "psk_b" });
  const inviteC = sampleInvitation({ kid: "kid-c", psk: "psk_c" });
  const onInviteRelay = vi.fn()
    .mockResolvedValueOnce({ invitation: inviteA })
    .mockResolvedValueOnce({ invitation: inviteB })
    .mockResolvedValueOnce({ invitation: inviteC });
  const onConfigureRelay = vi.fn().mockResolvedValue({ relay_status: "registered", session_only: true });
  const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

  const hosts: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "registered",
    servers: [],
    ssh_targets: [],
  };

  const { unmount } = render(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={hosts}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onConfigureRelay={onConfigureRelay}
      onInviteRelay={onInviteRelay}
    />,
  );

  const relayCard = within(screen.getByRole("heading", { name: "自托管盲中继" }).nextElementSibling as HTMLElement);

  // Issue invite A and start slow clipboard copy
  fireEvent.click(relayCard.getByRole("button", { name: "生成配对邀请" }));
  expect(JSON.parse(((await relayCard.findByLabelText("一次性配对邀请")) as HTMLTextAreaElement).value)).toEqual(inviteA);
  fireEvent.click(relayCard.getByRole("button", { name: /复制邀请/ }));

  // Issue invite B before invite A copy resolves
  fireEvent.click(relayCard.getByRole("button", { name: "生成配对邀请" }));
  await waitFor(() => {
    expect(JSON.parse((relayCard.getByLabelText("一次性配对邀请") as HTMLTextAreaElement).value)).toEqual(inviteB);
  });

  // Late invite A copy resolution must NOT mark invite B as copied
  await act(async () => { resolveCopyA(); });
  expect(relayCard.queryByRole("button", { name: /已复制/ })).toBeNull();
  expect(relayCard.getByRole("button", { name: /复制邀请/ })).toBeTruthy();

  // Reconfiguring relay immediately clears displayed invitation B and its countdown timer
  const clearsBeforeReconfig = clearIntervalSpy.mock.calls.length;
  fireEvent.change(relayCard.getByLabelText("中继地址"), { target: { value: "wss://relay-new.example.test" } });
  fireEvent.change(relayCard.getByLabelText("中继凭据"), { target: { value: "new-key-123" } });
  fireEvent.click(relayCard.getByRole("button", { name: "保存并连接中继" }));
  await waitFor(() => expect(onConfigureRelay).toHaveBeenCalledTimes(1));
  expect(relayCard.queryByLabelText("一次性配对邀请")).toBeNull();
  expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearsBeforeReconfig);

  // Issue invite C, then unmount -> timer must be cleaned up
  fireEvent.click(relayCard.getByRole("button", { name: "生成配对邀请" }));
  await relayCard.findByLabelText("一次性配对邀请");
  const clearsBeforeUnmount = clearIntervalSpy.mock.calls.length;
  unmount();
  expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearsBeforeUnmount);
});

it("[P1-2] allows revoking offline blind-relay bound servers with empty endpoint_url and no active_path", async () => {
  const onRevokeRelay = vi.fn().mockResolvedValue(undefined);
  const hosts: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "registered",
    servers: [
      makeServer({
        node_id: "peer-offline-blind",
        alias: "Offline Blind Box",
        endpoint_url: "",
        active_path: undefined,
        online: false,
        latency_ms: null,
      }),
      makeServer({
        node_id: "peer-direct",
        alias: "Direct Online Box",
        endpoint_url: "ws://10.0.0.5:9400/mesh",
        active_path: "direct_ws",
        online: true,
      }),
    ],
    ssh_targets: [],
  };

  render(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={hosts}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onRevokeRelay={onRevokeRelay}
    />,
  );

  const offlineCard = within(screen.getByText("Offline Blind Box").closest("section")!);
  fireEvent.click(offlineCard.getByRole("button", { name: "撤销中继访问" }));
  expect(onRevokeRelay).not.toHaveBeenCalled();
  fireEvent.click(offlineCard.getByRole("button", { name: "确认撤销" }));
  await waitFor(() => expect(onRevokeRelay).toHaveBeenCalledWith({ node_id: "peer-offline-blind" }));

  const directCard = within(screen.getByText("Direct Online Box").closest("section")!);
  expect(directCard.queryByRole("button", { name: "撤销中继访问" })).toBeNull();
});

it("[P1-3] locks revocation per node with Set<string> to block A -> B -> A concurrent re-entry", async () => {
  let resolveA!: () => void;
  let resolveB!: () => void;
  const onRevokeRelay = vi.fn(({ node_id }: { node_id?: string }) => {
    if (node_id === "peer-a") return new Promise<void>(resolve => { resolveA = resolve; });
    if (node_id === "peer-b") return new Promise<void>(resolve => { resolveB = resolve; });
    return Promise.resolve();
  });

  const hosts: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "registered",
    servers: [
      makeServer({ node_id: "peer-a", alias: "Peer Alpha", endpoint_url: "", active_path: "blind_relay" }),
      makeServer({ node_id: "peer-b", alias: "Peer Beta", endpoint_url: "", active_path: "blind_relay" }),
    ],
    ssh_targets: [],
  };

  render(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={hosts}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onRevokeRelay={onRevokeRelay}
    />,
  );

  const cardA = within(screen.getByText("Peer Alpha").closest("section")!);
  const cardB = within(screen.getByText("Peer Beta").closest("section")!);

  // Start revoking A
  fireEvent.click(cardA.getByRole("button", { name: "撤销中继访问" }));
  fireEvent.click(cardA.getByRole("button", { name: "确认撤销" }));
  expect(onRevokeRelay).toHaveBeenCalledTimes(1);
  expect((cardA.getByRole("button", { name: "撤销中…" }) as HTMLButtonElement).disabled).toBe(true);

  // Start revoking B while A is still in flight
  fireEvent.click(cardB.getByRole("button", { name: "撤销中继访问" }));
  fireEvent.click(cardB.getByRole("button", { name: "确认撤销" }));
  expect(onRevokeRelay).toHaveBeenCalledTimes(2);

  // A MUST remain disabled while B is in flight (blocks A -> B -> A re-entry)
  const buttonAWhileBInFlight = cardA.getByRole("button", { name: /撤销/ }) as HTMLButtonElement;
  expect(buttonAWhileBInFlight.disabled).toBe(true);
  fireEvent.click(buttonAWhileBInFlight);
  expect(onRevokeRelay).toHaveBeenCalledTimes(2);

  // Even after B finishes, A MUST remain locked until A resolves
  await act(async () => { resolveB(); });
  await waitFor(() => expect((cardB.getByRole("button", { name: "撤销中继访问" }) as HTMLButtonElement).disabled).toBe(false));
  expect((cardA.getByRole("button", { name: /撤销/ }) as HTMLButtonElement).disabled).toBe(true);

  await act(async () => { resolveA(); });
  await waitFor(() => expect((cardA.getByRole("button", { name: "撤销中继访问" }) as HTMLButtonElement).disabled).toBe(false));
  expect(onRevokeRelay).toHaveBeenCalledTimes(2);
});

it("[P1-4] maps 409 errors accurately by action and reason instead of blanket version conflict", async () => {
  const onInviteRelay = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error("Relay is disabled"), { code: 409 }))
    .mockRejectedValueOnce(Object.assign(new Error("Relay unavailable"), { code: 409 }));
  const onPairRelay = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error("Relay already connected"), { code: 409 }));
  const onSetSshTransport = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error("SSH configuration changed or unsupported. Select ssh_stdio"), { code: 409 }))
    .mockRejectedValueOnce(Object.assign(new Error("Upgrade remote hitchd or select ssh_stdio"), { code: 409 }))
    .mockRejectedValueOnce(Object.assign(new Error("Relay active"), { code: 409 }));

  const hosts: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "registered",
    servers: [],
    ssh_targets: [makeTarget({ target_id: "ssh-409", label: "Target 409" })],
  };

  render(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={hosts}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onInviteRelay={onInviteRelay}
      onPairRelay={onPairRelay}
      onSetSshTransport={onSetSshTransport}
    />,
  );

  const relayCard = within(screen.getByRole("heading", { name: "自托管盲中继" }).nextElementSibling as HTMLElement);
  const sshCard = within(screen.getByText("Target 409").closest("section")!);

  // 1. Invite 409: Relay is disabled
  fireEvent.click(relayCard.getByRole("button", { name: "生成配对邀请" }));
  await waitFor(() => {
    const text = relayCard.getByRole("alert").textContent ?? "";
    expect(text).toMatch(/尚未启用|未启用/);
    expect(text).not.toContain("版本冲突");
  });

  // 2. Invite 409: Relay unavailable
  fireEvent.click(relayCard.getByRole("button", { name: "生成配对邀请" }));
  await waitFor(() => {
    const text = relayCard.getByRole("alert").textContent ?? "";
    expect(text).toMatch(/未就绪|凭据/);
    expect(text).not.toContain("版本冲突");
  });

  // 3. Pair 409: Relay already connected
  fireEvent.change(relayCard.getByLabelText("粘贴对端配对邀请"), {
    target: { value: JSON.stringify(sampleInvitation()) },
  });
  fireEvent.click(relayCard.getByRole("button", { name: "配对连接" }));
  await waitFor(() => {
    const alerts = relayCard.getAllByRole("alert").map(node => node.textContent ?? "");
    expect(alerts.some(text => /已通过盲中继连接|无需重复配对/.test(text) && !text.includes("版本冲突"))).toBe(true);
  });

  // 4. SSH transport 409: SSH unsupported -> mentions SSH Stdio, not version conflict
  const select = sshCard.getByLabelText("传输模式") as HTMLSelectElement;
  fireEvent.change(select, { target: { value: "ssh_forward" } });
  await waitFor(() => {
    const text = sshCard.getByRole("alert").textContent ?? "";
    expect(text).toContain("SSH Stdio");
    expect(text).not.toContain("版本冲突");
  });

  // 5. SSH transport 409: Upgrade remote hitchd -> mentions upgrading remote hitchd
  fireEvent.change(select, { target: { value: "ssh_forward" } });
  await waitFor(() => {
    const text = sshCard.getByRole("alert").textContent ?? "";
    expect(text).toMatch(/升级远端/);
    expect(text).not.toContain("版本冲突");
  });

  // 6. SSH transport 409: Relay active -> mentions revoking blind relay first
  fireEvent.change(select, { target: { value: "ssh_stdio" } });
  await waitFor(() => {
    const text = sshCard.getByRole("alert").textContent ?? "";
    expect(text).toMatch(/盲中继|撤销/);
    expect(text).not.toContain("版本冲突");
  });
});

it("[Hardening] rejects non-integer version, out-of-range version, and non-safe-integer expires_at_ms in pasted invitation JSON", () => {
  const onPairRelay = vi.fn().mockResolvedValue(undefined);
  const hosts: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "registered",
    servers: [],
    ssh_targets: [],
  };

  render(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={hosts}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onPairRelay={onPairRelay}
    />,
  );

  const relayCard = within(screen.getByRole("heading", { name: "自托管盲中继" }).nextElementSibling as HTMLElement);
  const pairInput = relayCard.getByLabelText("粘贴对端配对邀请") as HTMLTextAreaElement;
  const submitBtn = relayCard.getByRole("button", { name: "配对连接" });

  const invalidCases = [
    sampleInvitation({ v: 1.5 }),
    sampleInvitation({ v: -1 }),
    sampleInvitation({ v: 256 }),
    sampleInvitation({ expires_at_ms: Date.now() + 1000.5 }),
    sampleInvitation({ expires_at_ms: Number.MAX_SAFE_INTEGER + 1 }),
  ];

  for (const invalid of invalidCases) {
    fireEvent.change(pairInput, { target: { value: JSON.stringify(invalid) } });
    fireEvent.click(submitBtn);
    expect(relayCard.getByRole("alert").textContent).toMatch(/v|expires_at_ms|格式/);
  }
  expect(onPairRelay).not.toHaveBeenCalled();
});

it("[P1-1] immediately clears old invite A and timer when requesting invite B so copying A before B resolves cannot mark B copied", async () => {
  let resolveCopyA!: () => void;
  const writeText = vi.fn(
    () => new Promise<void>(resolve => { resolveCopyA = resolve; }),
  );
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  const inviteA = sampleInvitation({ kid: "kid-a-r2", psk: "psk_a_r2" });
  const inviteB = sampleInvitation({ kid: "kid-b-r2", psk: "psk_b_r2" });
  let resolveInviteB!: (value: { invitation: RelayInvitation }) => void;
  const onInviteRelay = vi.fn()
    .mockResolvedValueOnce({ invitation: inviteA })
    .mockImplementationOnce(() => new Promise<{ invitation: RelayInvitation }>(resolve => {
      resolveInviteB = resolve;
    }));
  const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

  const hosts: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "registered",
    servers: [],
    ssh_targets: [],
  };

  render(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={hosts}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={vi.fn(async () => {})}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
      onInviteRelay={onInviteRelay}
    />,
  );

  const relayCard = within(screen.getByRole("heading", { name: "自托管盲中继" }).nextElementSibling as HTMLElement);

  // Issue invite A and confirm it is displayed
  fireEvent.click(relayCard.getByRole("button", { name: "生成配对邀请" }));
  expect(JSON.parse(((await relayCard.findByLabelText("一次性配对邀请")) as HTMLTextAreaElement).value)).toEqual(inviteA);

  // Start slow copy on A, then immediately request invite B while B stays pending
  const copyBtnA = relayCard.getByRole("button", { name: /复制邀请/ });
  fireEvent.click(copyBtnA);
  const clearsBeforeInviteB = clearIntervalSpy.mock.calls.length;
  fireEvent.click(relayCard.getByRole("button", { name: "生成配对邀请" }));

  // Old invite A and its copy button & countdown timer MUST be cleared immediately before B resolves
  expect(relayCard.queryByLabelText("一次性配对邀请")).toBeNull();
  expect(relayCard.queryByRole("button", { name: /复制邀请|已复制/ })).toBeNull();
  expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearsBeforeInviteB);

  // Resolve invite B, then resolve late copy A -> B must NOT be marked as copied
  await act(async () => { resolveInviteB({ invitation: inviteB }); });
  expect(JSON.parse(((await relayCard.findByLabelText("一次性配对邀请")) as HTMLTextAreaElement).value)).toEqual(inviteB);
  await act(async () => { resolveCopyA(); });
  expect(relayCard.queryByRole("button", { name: /已复制/ })).toBeNull();
  expect(relayCard.getByRole("button", { name: /复制邀请/ })).toBeTruthy();
});

it("[P1-5] surfaces stale-list warning on fallback SSH dial + refresh double failure and ignores stale refresh failures", async () => {
  const client = new HitchRpcClient("ws://test");
  vi.spyOn(client, "hostsSshTransportSet")
    .mockRejectedValueOnce(Object.assign(new Error("SSH tunnel unavailable"), { code: 502 }));
  vi.spyOn(client, "hostsRelayConfigure")
    .mockResolvedValueOnce({ relay_status: "registered", session_only: true });

  let rejectStaleRefresh!: (reason?: unknown) => void;
  const refresh = vi.fn()
    .mockRejectedValueOnce(new Error("temporary list timeout"))
    .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectStaleRefresh = reject; }))
    .mockResolvedValueOnce(undefined);

  const hosts: HostsListResult = {
    local_node_id: "local",
    local_display_name: "Local",
    relay_status: "disabled",
    servers: [],
    ssh_targets: [makeTarget({ target_id: "ssh-fb", label: "Fallback Box" })],
  };

  render(
    <RemoteHosts
      client={client}
      hosts={hosts}
      busy={false}
      run={vi.fn(async fn => { await fn(); return true; })}
      refresh={refresh}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
    />,
  );

  // 1. Fallback SSH transport dial fails AND refresh fails -> both dial error and stale-list warning appear
  const sshCard = within(screen.getByText("Fallback Box").closest("section")!);
  fireEvent.change(sshCard.getByLabelText("传输模式"), { target: { value: "ssh_forward" } });
  await waitFor(() => {
    expect(sshCard.getByRole("alert").textContent).toContain("SSH tunnel unavailable");
  });
  expect(screen.getByText(/主机列表刷新失败.*可能已过期/)).toBeTruthy();

  // 2. Fallback write starts slow refresh #2 (will fail); manual refresh #3 succeeds first -> late #2 failure must not re-attach warning
  const relayCard = within(screen.getByRole("heading", { name: "自托管盲中继" }).nextElementSibling as HTMLElement);
  fireEvent.change(relayCard.getByLabelText("中继地址"), { target: { value: "wss://relay.example.test" } });
  fireEvent.change(relayCard.getByLabelText("中继凭据"), { target: { value: "reg-key-fallback" } });
  fireEvent.click(relayCard.getByRole("button", { name: "保存并连接中继" }));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));

  fireEvent.click(screen.getByRole("button", { name: "刷新主机列表" }));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(3));
  expect(screen.queryByText(/列表刷新失败/)).toBeNull();

  await act(async () => { rejectStaleRefresh(new Error("late refresh error")); });
  expect(screen.queryByText(/列表刷新失败/)).toBeNull();
});
