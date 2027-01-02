import { afterEach, expect, it, vi } from "vitest";
import { decodePtyOutputFrame, encodePtyInputFrame, HitchRpcClient, resolveWorkerSurfaceMode, type ThreadEvent } from "../src";

class Socket {
  readyState = 1;
  sent: { id: number; method: string; params: unknown }[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: (() => void) | null = null;
  close() { this.onclose?.(); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  receive(body: object) { this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", ...body }) }); }
}

function event(seq: number, thread_id = "a"): ThreadEvent {
  return { thread_id, seq, turn_id: "t", item_id: null, event_kind: "assistant_delta", payload: "x", created_at_ms: 0 };
}

function setup() {
  vi.useFakeTimers();
  const first = new Socket();
  const second = new Socket();
  const events: number[] = [];
  const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
  const client = new HitchRpcClient("ws://test/ws", {
    socketFactory: factory,
    onThreadEvent: e => events.push(e.seq),
    timeoutMs: 1000,
  });
  client.connect();
  first.onopen!();
  return { client, first, second, events, factory };
}

afterEach(() => { vi.useRealTimers(); });

it("sends the M4 methods and resolves the matching typed results", async () => {
  const { client, first } = setup();
  const profile = {
    profile_id: "p", name: "Reviewer", description: "", primary_adapter: { slot: "codex" },
    default_node_id: null, default_model: null, default_effort: null, system_prompt_prefix: null,
    fallback_chain: [{ adapter: { slot: "claude" }, node_id: null, model: null, effort: null }],
    max_turn_budget_usd: 1, updated_at_ms: Number.MAX_SAFE_INTEGER,
  } satisfies import("../src").WorkerProfile;
  const quota = {
    node_id: "n", cooldowns: [], budget: { node_id: "n", utc_date: "2026-12-24", daily_cap_usd: 10,
      today_spent_usd: 0, budget_reached: false, entries: [] },
  };
  const clear = { target_node_id: "n", adapter: { slot: "codex" } } as const;
  const handoff = { thread_id: "t", target_profile_id: "p", extra_instruction: "continue" };
  const requests = [
    client.profileList(), client.profileUpsert(profile), client.profileDelete({ profile_id: "p" }),
    client.quotaStatusGet(), client.quotaCooldownClear(clear),
    client.threadHandoff(handoff),
  ];
  expect(first.sent.map(({ method, params }) => [method, params])).toEqual([
    ["profile.list", {}], ["profile.upsert", profile], ["profile.delete", { profile_id: "p" }],
    ["quota.status_get", {}], ["quota.cooldown_clear", clear],
    ["thread.handoff", handoff],
  ]);
  const results = [
    [profile], profile, { deleted: true }, quota, quota,
    { from_thread_id: "t", to_thread_id: "u", to_node_id: "n", to_adapter: { slot: "codex" },
      handoff_context: { from_thread_id: "t", from_node_id: "n", from_adapter: { slot: "claude" },
        goal_summary: "fix", completed_steps: [], touched_files: [], diff_excerpt: null, next_instruction: "continue" } },
  ];
  for (const [i, { id }] of Array.from(first.sent.entries()).reverse()) {
    first.receive({ id, result: results[i] });
  }
  await expect(Promise.all(requests)).resolves.toEqual(results);
});

it("routes quota updates and releases listeners", () => {
  const { client, first } = setup();
  const quota = vi.fn();
  const offQuota = client.onQuotaUpdated(quota);
  first.receive({ method: "event.quota_updated", params: { node_id: "n" } });
  offQuota();
  first.receive({ method: "event.quota_updated", params: { node_id: "other" } });
  expect(quota.mock.calls).toEqual([[{ node_id: "n" }]]);
});

it("routes event.capabilities_updated to option and listener callbacks and releases listeners", () => {
  vi.useFakeTimers();
  const socket = new Socket();
  const fromOption = vi.fn();
  const client = new HitchRpcClient("ws://test/ws", {
    socketFactory: () => socket,
    onCapabilitiesUpdated: fromOption,
    timeoutMs: 1000,
  });
  client.connect();
  socket.onopen!();
  const fromListener = vi.fn();
  const off = client.onCapabilitiesUpdated(fromListener);
  const payload = {
    entries: [{
      adapter_slot: "codex",
      capability_source_version: "0.104.0",
      models: ["gpt-5.4"],
      model_info: [{
        id: "gpt-5.4",
        label: "GPT-5.4",
        source: "codex_cache",
        reasoning_efforts: ["low", "medium", "high"],
        default_effort: "high",
        context_window: 1_000_000,
      }],
      reasoning_efforts: ["low", "medium", "high"],
      default_model: "gpt-5.4",
      default_effort: "high",
      modes: ["ask", "auto", "full_access"],
      has_model_select: true,
      authority: "authoritative",
      stale_reason: null,
      probed_at_ms: 100,
    }],
    degraded_slots: [],
  };
  socket.receive({ method: "event.capabilities_updated", params: payload });
  off();
  socket.receive({ method: "event.capabilities_updated", params: { entries: [], degraded_slots: [] } });
  expect(fromOption.mock.calls).toEqual([[payload], [{ entries: [], degraded_slots: [] }]]);
  expect(fromListener.mock.calls).toEqual([[payload]]);
});

it("sends each thread permission mode unchanged", async () => {
  const { client, first } = setup();
  for (const permission_mode of ["ask", "auto", "full_access"] as const) {
    const params = { thread_id: "a", text: "hello", permission_mode };
    const pending = client.threadPrompt(params);
    const request = first.sent.at(-1)!;
    expect(request).toMatchObject({ method: "thread.prompt", params });
    first.receive({ id: request.id, result: "turn" });
    await expect(pending).resolves.toBe("turn");
  }
});

it("sends all M5 project, mount, lease, bot and takeover methods", async () => {
  const { client, first } = setup();
  const project = {
    project_id: "p", name: "Hitch", conventions_path: "AGENTS.md", max_auto_cycles: 3,
    verify_commands: ["cargo test"], last_hlc_key: "1", deleted: false,
  } satisfies import("../src").Project;
  const mount = {
    mount_id: "m", project_id: "p", node_id: "n", role: "primary-dev", local_path: "/repo",
    strategy_kind: "git_worktree", worktree_include: [".env"], setup_commands: [], verify_commands: [],
    last_hlc_key: "2", deleted: false,
  } satisfies import("../src").ProjectMount;
  const lease = {
    mount_id: "m", holder_run_id: "r", holder_node_id: "n", lease_epoch: 1, expires_at_ms: 9999,
  } satisfies import("../src").MountLease;
  const bot = {
    bot_id: "b", name: "Keeper", host_node_id: "n", visible_nodes: ["n"], default_profile: "prof",
    soul_sha256: null, memory_sha256: null, home_thread_id: null, sleep_status: "awake",
    last_active_at_ms: 10, last_hlc_key: "4", deleted: false,
  } satisfies import("../src").BotRecord;
  const mind = {
    bot_id: "b", soul_md: "# Soul", memory_md: "# Mem",
    soul_sha256: "1".repeat(64), memory_sha256: "2".repeat(64),
  } satisfies import("../src").BotMindDocuments;
  const takeover = {
    takeover_id: "tk", project_id: "p", bot_id: "b", role: "maintainer",
    autonomy_mode: "supervised", allowed_profiles: ["prof"], active: true, last_hlc_key: "5",
  } satisfies import("../src").ProjectTakeover;

  const calls = [
    client.projectList(),
    client.projectGet({ project_id: "p" }),
    client.projectUpsert({ project_id: "p", name: "Hitch", conventions_path: "AGENTS.md", max_auto_cycles: 3, verify_commands: ["cargo test"] }),
    client.projectDelete({ project_id: "p" }),
    client.mountList({ project_id: "p" }),
    client.mountUpsert({ mount_id: "m", project_id: "p", node_id: "n", role: "primary-dev", local_path: "/repo", strategy_kind: "git_worktree", worktree_include: [".env"], setup_commands: [], verify_commands: [] }),
    client.mountDelete({ mount_id: "m" }),
    client.mountLeaseAcquire({ target_node_id: "n", mount_id: "m", run_id: "r", holder_node_id: "n", ttl_ms: 5000 }),
    client.mountLeaseRenew({ mount_id: "m", run_id: "r", lease_epoch: 1, ttl_ms: 5000 }),
    client.mountLeaseRelease({ mount_id: "m", run_id: "r", lease_epoch: 1 }),
    client.mountLeaseVerify({ mount_id: "m", run_id: "r", lease_epoch: 1 }),
    client.botList(),
    client.botGet({ bot_id: "b" }),
    client.botUpsert({ bot_id: "b", name: "Keeper", host_node_id: "n", visible_nodes: ["n"], default_profile: "prof", home_thread_id: null }),
    client.botDelete({ bot_id: "b" }),
    client.botMindGet({ bot_id: "b" }),
    client.botMindPut({ bot_id: "b", soul_md: "# Soul" }),
    client.botWake({ bot_id: "b" }),
    client.botSleep({ bot_id: "b" }),
    client.takeoverList({ project_id: "p" }),
    client.takeoverBind({ takeover_id: "tk", project_id: "p", bot_id: "b", role: "maintainer", autonomy_mode: "supervised", allowed_profiles: ["prof"] }),
    client.takeoverUnbind({ takeover_id: "tk" }),
  ];

  expect(first.sent.map(c => c.method)).toEqual([
    "project.list", "project.get", "project.upsert", "project.delete",
    "mount.list", "mount.upsert", "mount.delete",
    "mount.lease_acquire", "mount.lease_renew", "mount.lease_release", "mount.lease_verify",
    "bot.list", "bot.get", "bot.upsert", "bot.delete", "bot.mind_get", "bot.mind_put", "bot.wake", "bot.sleep",
    "takeover.list", "takeover.bind", "takeover.unbind",
  ]);

  const results = [
    [{ ...project, mount_count: 1, active_issue_count: 0 }], project, project, { deleted: true },
    [mount], mount, { deleted: true },
    lease, lease, null, { valid: true, current_epoch: 1, holder_run_id: "r" },
    [bot], bot, bot, { deleted: true }, mind, mind, bot, bot,
    [takeover], takeover, { unbound: true },
  ];
  for (const [i, { id }] of Array.from(first.sent.entries()).reverse()) {
    first.receive({ id, result: results[i] });
  }
  await expect(Promise.all(calls)).resolves.toEqual(results);
});

it("routes bot, takeover and inbox item notifications and releases listeners", () => {
  const { client, first } = setup();
  const bot = vi.fn();
  const takeover = vi.fn();
  const inboxItem = vi.fn();
  const offBot = client.onBotUpdated(bot);
  const offTakeover = client.onTakeoverUpdated(takeover);
  const offInbox = client.onInboxItem(inboxItem);
  first.receive({ method: "event.bot_updated", params: { bot_id: "b" } });
  first.receive({ method: "event.takeover_updated", params: { takeover_id: "tk" } });
  first.receive({ method: "event.inbox_item", params: { kind: "loop_halted", issue_id: "i", project_id: "p", title: "T", auto_retry_count: 3, reason: "3x", created_at_ms: 1 } });
  offBot();
  offTakeover();
  offInbox();
  first.receive({ method: "event.bot_updated", params: { bot_id: "b2" } });
  first.receive({ method: "event.takeover_updated", params: { takeover_id: "tk2" } });
  first.receive({ method: "event.inbox_item", params: { kind: "review_ready", issue_id: "i2", project_id: "p2", title: "T2", verify_receipt: null, created_at_ms: 2 } });
  expect(bot.mock.calls).toEqual([[{ bot_id: "b" }]]);
  expect(takeover.mock.calls).toEqual([[{ takeover_id: "tk" }]]);
  expect(inboxItem.mock.calls).toEqual([[{ kind: "loop_halted", issue_id: "i", project_id: "p", title: "T", auto_retry_count: 3, reason: "3x", created_at_ms: 1 }]]);
});

const output = new Uint8Array([1, 0, 3, 0xe4, 0xb8, 0xad, 0, 0, 0, 0, 0, 0, 0, 4, 0xfe, 0x1b]);

it("frames UTF-8 input by byte count and preserves raw output and big-endian offsets", () => {
  expect(encodePtyInputFrame("中", "😀")).toEqual(new Uint8Array([1, 0, 3, 0xe4, 0xb8, 0xad, 240, 159, 152, 128]));
  expect(decodePtyOutputFrame(output.buffer)).toEqual({ ptyId: "中", endByteOffset: 4, data: new Uint8Array([254, 27]) });
  const large = output.slice();
  new DataView(large.buffer).setBigUint64(6, 9007199254740991n);
  expect(decodePtyOutputFrame(large.buffer).endByteOffset).toBe(Number.MAX_SAFE_INTEGER);
  large[6] = 1;
  expect(() => decodePtyOutputFrame(large.buffer)).toThrow();
});

it("rejects invalid frame lengths, UTF-8, tag and offsets", () => {
  for (let length = 0; length < 14; length++) expect(() => decodePtyOutputFrame(output.slice(0, length).buffer)).toThrow();
  for (const [index, byte] of [[0, 2], [2, 0], [2, 20], [3, 255], [13, 1]] as const) {
    const bad = output.slice();
    bad[index] = byte;
    expect(() => decodePtyOutputFrame(bad.buffer)).toThrow();
  }
  expect(() => encodePtyInputFrame("", "x")).toThrow();
  expect(() => encodePtyInputFrame("中".repeat(21846), "x")).toThrow();
});

it("resolves all launch override, agent and global combinations", () => {
  for (const global of ["chat", "terminal"] as const) {
    for (const agent of ["follow_default", "chat", "terminal"] as const) {
      expect(resolveWorkerSurfaceMode("chat", agent, global)).toBe("chat");
      expect(resolveWorkerSurfaceMode("terminal", agent, global)).toBe("terminal");
    }
    expect(resolveWorkerSurfaceMode(undefined, "chat", global)).toBe("chat");
    expect(resolveWorkerSurfaceMode(undefined, "terminal", global)).toBe("terminal");
    expect(resolveWorkerSurfaceMode(null, "follow_default", global)).toBe(global);
  }
});

it("merges replay with live frames once, resumes after disconnect and retains detached cursors", async () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const socket = {
    binaryType: "blob", send, close: vi.fn(), onmessage: null as null | ((event: { data: string | ArrayBuffer }) => void),
    onopen: null as null | (() => void), onclose: null as null | (() => void),
  };
  const client = new HitchRpcClient("ws://test", { socketFactory: vi.fn().mockReturnValue(socket) });
  const params = { pty_id: "中", target_node_id: "node" };
  const received: number[] = [];
  const exit = vi.fn();
  const push = (body: object) => socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", ...body }) });
  const last = () => JSON.parse(send.mock.lastCall![0]);
  const snapshot = { pty_id: "中", current_byte_offset: 3, snapshot_base64: "YWJj", running: true, cols: 80, rows: 24 };
  client.connect();
  expect(socket.binaryType).toBe("arraybuffer");
  socket.onopen!();
  const stop = client.onPtyExited(exit);
  const release = client.ptyAttach(params, bytes => received.push(...bytes));
  expect(last()).toMatchObject({ method: "pty.attach", params: { ...params, last_byte_offset: 0 } });
  socket.onmessage!({ data: output.buffer });
  push({ id: last().id, result: snapshot });
  await vi.advanceTimersByTimeAsync(0);
  expect(received).toEqual([97, 98, 99, 27]);
  push({ method: "event.pty_exited", params: { origin_node_id: "other", pty_id: "中", exit_code: 1 } });
  client.ptyWriteInput("中", "\x03");
  expect(send.mock.lastCall![0]).toEqual(new Uint8Array([1, 0, 3, 228, 184, 173, 3]));
  client.ptyWriteInput("中", "a".repeat(262144) + "中");
  expect(send.mock.calls.at(-2)![0].byteLength).toBe(262150);
  expect(send.mock.lastCall![0]).toEqual(new Uint8Array([1, 0, 3, 228, 184, 173, 228, 184, 173]));
  socket.onclose!();
  await vi.advanceTimersByTimeAsync(500);
  socket.onopen!();
  expect(last()).toMatchObject({ method: "pty.attach", params: { ...params, last_byte_offset: 4 } });
  push({ id: last().id, result: { ...snapshot, current_byte_offset: 5, snapshot_base64: "ZA==" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(received).toEqual([97, 98, 99, 27, 100]);
  const detached = release();
  expect(last()).toMatchObject({ method: "pty.detach", params });
  push({ id: last().id, result: null });
  await detached;
  client.ptyAttach(params, vi.fn());
  expect(last()).toMatchObject({ method: "pty.attach", params: { ...params, last_byte_offset: 5 } });
  const replay = vi.fn();
  client.ptyAttach(params, replay);
  push({ id: last().id, result: { ...snapshot, current_byte_offset: 7, snapshot_base64: "" } });
  await vi.advanceTimersByTimeAsync(0);
  const binary = output.slice();
  binary[13] = 7;
  socket.onmessage!({ data: binary.buffer });
  expect(replay).toHaveBeenCalledWith(new Uint8Array([254, 27]));
  const exited = { origin_node_id: "node", pty_id: "中", exit_code: 7 };
  push({ method: "event.pty_exited", params: exited });
  expect(exit).toHaveBeenCalledWith(exited);
  stop();
  client.disconnect();
});

const target = { pty_id: "p", target_node_id: "node" };
const attached = { pty_id: "p", current_byte_offset: 4, snapshot_base64: "", running: true, cols: 80, rows: 24 };

it("waits for detach and replays all of abcd from zero despite stale PTY tails", async () => {
  const { client, first } = setup();
  const old = vi.fn();
  const release = client.ptyAttach(target, old);
  first.receive({ id: 1, result: { ...attached, current_byte_offset: 2, snapshot_base64: "YWI=" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(old).toHaveBeenCalledWith(new Uint8Array([97, 98]));
  const detached = release();
  const received: string[] = [];
  client.ptyAttach({ ...target, last_byte_offset: 0 }, bytes => received.push(new TextDecoder().decode(bytes)));
  // A lone 'c' from the old stream would advance the new cursor to 3.
  const tail = new Uint8Array([1, 0, 1, 112, 0, 0, 0, 0, 0, 0, 0, 3, 99]).buffer;
  first.onmessage!({ data: tail });
  expect.soft(first.sent.map(call => call.method)).toEqual(["pty.attach", "pty.detach"]);
  first.receive({ id: 2, result: null });
  await detached;
  expect(first.sent.at(-1)).toEqual({ jsonrpc: "2.0", id: 3, method: "pty.attach", params: { ...target, last_byte_offset: 0 } });
  first.onmessage!({ data: tail });
  first.receive({ id: 3, result: attached });
  first.onmessage!({ data: new Uint8Array([1, 0, 1, 112, 0, 0, 0, 0, 0, 0, 0, 4, 97, 98, 99, 100]).buffer });
  await vi.advanceTimersByTimeAsync(0);
  expect(received).toEqual(["abcd"]);
  expect(old).toHaveBeenCalledTimes(1);
  client.disconnect();
});

it("sends hosts and mesh requests with the generated parameter shapes", async () => {
  const { client, first } = setup();
  const target = { target_id: "", label: "dev", source: { kind: "manual" }, hostname: "dev.test", port: 22,
    username: "dev", identity_file: null, proxy_jump: null, use_multiplexing: true, reconnect_on_launch: true,
    bound_node_id: null, connection_state: { status: "disconnected" } } as const;
  const artifact = { artifact_id: "a", thread_id: "t", issue_id: null, origin_node_id: "local",
    file_name: "a.txt", mime_type: "text/plain", byte_size: 1, sha256_hex: "0".repeat(64), created_at_ms: 1 };
  const invitation = { v: 1, role: "mesh", origin: "wss://relay.invalid", routing_token: "route",
    kid: "kid", psk: "psk", node_id: "dev", public_key_hex: "key", nonce: "nonce", expires_at_ms: 1, signature: "signature" };
  const requests = [
    client.hostsList(), client.hostsAdvertiseLinkCreate({ bind_addr: "127.0.0.1:9400" }),
    client.hostsServerPairAdd({ alias: "dev", access_link: "hitch://pair?test" }),
    client.hostsSshScanConfig(), client.hostsSshTargetUpsert({ target }),
    client.hostsSshTargetDismiss({ ssh_alias: "dev" }), client.hostsSshTargetRestore({ ssh_alias: "dev" }),
    client.hostsSshConnectBootstrap({ target_id: "ssh" }),
    client.hostsSshTransportSet({ target_id: "ssh", mode: "ssh_forward", expected_revision: 0 }),
    client.hostsRelayConfigure({ enabled: true, origin: "wss://relay.invalid", credential: "fixture" }),
    client.hostsRelayInvite(), client.hostsRelayPair({ invitation }), client.hostsRelayRevoke({ node_id: "dev" }),
    client.meshSyncWorkspace({ source_mount_id: "s", target_mount_id: "d", lease_epoch: 2, hashes: {} }),
    client.meshSyncWorkspace({ target_node_id: "dev", source_mount_id: "s", target_mount_id: "d", lease_epoch: 2, hashes: {} }),
    client.meshPushArtifact({ target_node_id: "dev", artifact }),
    client.meshListArtifacts({ target_node_id: "dev", thread_id: "t" }),
  ];
  expect(first.sent.map(({ method, params }) => [method, params])).toEqual([
    ["hosts.list", {}], ["hosts.advertise_link_create", { bind_addr: "127.0.0.1:9400" }],
    ["hosts.server_pair_add", { alias: "dev", access_link: "hitch://pair?test" }],
    ["hosts.ssh_scan_config", {}], ["hosts.ssh_target_upsert", { target }],
    ["hosts.ssh_target_dismiss", { ssh_alias: "dev" }], ["hosts.ssh_target_restore", { ssh_alias: "dev" }],
    ["hosts.ssh_connect_bootstrap", { target_id: "ssh" }],
    ["hosts.ssh_transport_set", { target_id: "ssh", mode: "ssh_forward", expected_revision: 0 }],
    ["hosts.relay_configure", { enabled: true, origin: "wss://relay.invalid", credential: "fixture" }],
    ["hosts.relay_invite", {}], ["hosts.relay_pair", { invitation }], ["hosts.relay_revoke", { node_id: "dev" }],
    ["mesh.sync_workspace", { source_mount_id: "s", target_mount_id: "d", lease_epoch: 2, hashes: {} }],
    ["mesh.sync_workspace", { target_node_id: "dev", source_mount_id: "s", target_mount_id: "d", lease_epoch: 2, hashes: {} }],
    ["mesh.push_artifact", { target_node_id: "dev", artifact }],
    ["mesh.list_artifacts", { target_node_id: "dev", thread_id: "t" }],
  ]);
  for (const { id } of first.sent) first.receive({ id, result: null });
  await Promise.all(requests);
});

it("resumes two remote targets independently and isolates detached offsets", async () => {
  const { client, first, second } = setup();
  client.ptyAttach({ target_node_id: "east", pty_id: "a", last_byte_offset: 12 }, vi.fn());
  client.ptyAttach({ target_node_id: "west", pty_id: "b", last_byte_offset: 6 }, vi.fn());
  first.close();
  await vi.advanceTimersByTimeAsync(500);
  second.onopen!();
  expect(second.sent.map(call => call.params)).toEqual([
    { target_node_id: "east", pty_id: "a", last_byte_offset: 12 },
    { target_node_id: "west", pty_id: "b", last_byte_offset: 6 },
  ]);
  const detach = client.ptyDetach({ target_node_id: "east", pty_id: "a" });
  second.receive({ id: second.sent.at(-1)!.id, result: null });
  await detach;
  client.ptyAttach({ target_node_id: "west", pty_id: "a" }, vi.fn());
  expect(second.sent.at(-1)).toMatchObject({ method: "pty.attach",
    params: { target_node_id: "west", pty_id: "a", last_byte_offset: 0 } });
  client.disconnect();
});

it("delivers SSH bootstrap progress to the requesting client", () => {
  const socket = new Socket();
  const onSshBootstrapProgress = vi.fn();
  const client = new HitchRpcClient("ws://test", { socketFactory: vi.fn().mockReturnValue(socket), onSshBootstrapProgress });
  client.connect();
  socket.onopen!();
  const params = { target_id: "box", stage: "deploying_hitchd_binary", detail: "copy" };
  socket.receive({ method: "event.ssh_bootstrap_progress", params });
  expect(onSshBootstrapProgress).toHaveBeenCalledExactlyOnceWith(params);
  client.disconnect();
});

it("routes confirmed PTY input to the attached node", async () => {
  const { client, first } = setup();
  client.ptyAttach(target, vi.fn());
  first.receive({ id: 1, result: attached });
  const write = client.ptyWriteInputConfirmed("p", "x");
  expect(first.sent.at(-1)?.params).toEqual({ ...target, data: "x" });
  first.receive({ id: 2, result: { written_bytes: 1 } });
  await expect(write).resolves.toEqual({ written_bytes: 1 });
  client.disconnect();
});

it("matches confirmed PTY writes by request id despite reversed replies and keyboard errors", async () => {
  const { client, first } = setup();
  const keyboardError = vi.fn();
  client.onPtyInputError(keyboardError);
  const one = client.ptyWriteInputConfirmed("p", "一");
  const two = client.ptyWriteInputConfirmed("p", "two!");
  expect(first.sent).toEqual([
    { jsonrpc: "2.0", id: 1, method: "pty.write_input", params: { pty_id: "p", data: "一" } },
    { jsonrpc: "2.0", id: 2, method: "pty.write_input", params: { pty_id: "p", data: "two!" } },
  ]);
  first.receive({ id: 2, result: { written_bytes: 4 } });
  first.receive({ id: null, error: { code: 409, message: "keyboard", data: { pty_id: "p", kind: "pty_input_failed" } } });
  first.receive({ id: 1, error: { code: 429, message: "queue full" } });
  await expect(one).rejects.toThrow("queue full");
  await expect(two).resolves.toEqual({ written_bytes: 4 });
  expect(keyboardError).toHaveBeenCalledExactlyOnceWith("p", expect.objectContaining({ message: "keyboard" }));
  client.disconnect();
});

it("rejects an incomplete UTF-8 PTY write acknowledgement", async () => {
  const { client, first } = setup();
  const write = client.ptyWriteInputConfirmed("p", "中");
  first.receive({ id: 1, result: { written_bytes: 1 } });
  await expect(write).rejects.toThrow(/PTY/);
  client.disconnect();
});

it("routes null-id PTY input failures by id and reports other protocol errors", () => {
  const first = new Socket();
  const onError = vi.fn();
  const client = new HitchRpcClient("ws://test", { socketFactory: vi.fn().mockReturnValue(first), onError });
  client.connect();
  first.onopen!();
  const listener = vi.fn();
  const stop = client.onPtyInputError(listener);
  const data = { pty_id: "p", kind: "pty_input_failed" };
  first.receive({ id: null, error: { code: -32000, message: "closed", data } });
  expect(listener).toHaveBeenCalledWith("p", expect.objectContaining({ code: -32000, message: "closed", data }));
  first.receive({ id: null, error: { code: -32600, message: "bad frame" } });
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: -32600, message: "bad frame" }));
  stop();
  first.receive({ id: null, error: { code: -32000, message: "other", data } });
  expect(listener).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: "other" }));
  expect(client.state).toBe("connected");
  client.disconnect();
});

it("cancels a queued remount and recovers a failed detach on a fresh socket", async () => {
  const { client, first, second } = setup();
  const release = client.ptyAttach(target, vi.fn());
  first.receive({ id: 1, result: attached });
  await vi.advanceTimersByTimeAsync(0);
  const detached = release();
  const cancelled = client.ptyAttach(target, vi.fn())();
  first.receive({ id: 2, result: null });
  await Promise.all([detached, cancelled]);
  expect(first.sent.map(call => call.method)).toEqual(["pty.attach", "pty.detach"]);

  const stop = client.ptyAttach(target, vi.fn());
  first.receive({ id: 3, result: attached });
  await vi.advanceTimersByTimeAsync(0);
  const failed = stop();
  client.ptyAttach({ ...target, last_byte_offset: 1 }, vi.fn());
  first.receive({ id: 4, error: { code: -32000, message: "detach failed" } });
  await expect(failed).rejects.toThrow("detach failed");
  expect(client.state).toBe("reconnecting");
  await vi.advanceTimersByTimeAsync(500);
  second.onopen!();
  expect(second.sent).toEqual([{ jsonrpc: "2.0", id: 5, method: "pty.attach",
    params: { ...target, last_byte_offset: 1 } }]);
  client.disconnect();
});

it("rejects PTY input before attach, during socket closure, after exit and after detach", async () => {
  const { client, first } = setup();
  const send = vi.spyOn(first, "send");
  const write = () => client.ptyWriteInput("p", "x");
  const release = client.ptyAttach(target, vi.fn());
  expect(write).toThrow(/PTY/);
  first.receive({ id: 1, result: attached });
  await vi.advanceTimersByTimeAsync(0);
  first.readyState = 2;
  expect(write).toThrow(/WebSocket/);
  first.readyState = 1;
  first.receive({ method: "event.pty_exited", params: { pty_id: "p", origin_node_id: "node", exit_code: 0 } });
  expect(write).toThrow(/PTY/);
  const detached = release();
  expect(write).toThrow(/PTY/);
  expect(send.mock.calls.map(([data]) => JSON.parse(data).method)).toEqual(["pty.attach", "pty.detach"]);
  first.receive({ id: 2, result: null });
  await detached;
  client.disconnect();
});

it("switches 140 threads under a 128-slot limit and catches up from the retained cursor", async () => {
  const { client, first, events } = setup();
  const active = new Set<string>();
  const cursors: number[] = [];
  first.send = data => {
    const { id, method, params: { thread_id, after_seq } } = JSON.parse(data);
    if (method === "thread.unsubscribe") {
      first.receive({ id, result: { unsubscribed: active.delete(thread_id) } });
      return;
    }
    expect(method).toBe("thread.subscribe");
    if (!active.has(thread_id) && active.size >= 128) {
      first.receive({ id, error: { code: 429, message: "Subscription limit" } });
      return;
    }
    active.add(thread_id);
    if (thread_id === "0") cursors.push(after_seq);
    first.receive({ id, result: [event(after_seq + 1, thread_id)] });
  };
  for (let i = 0; i < 140; i++) {
    const thread_id = String(i);
    const subscription = client.threadSubscribe({ thread_id, after_seq: 0 });
    await expect(subscription).resolves.toEqual([event(1, thread_id)]);
    if (i === 0) first.receive({ method: "event.thread_event", params: { event: event(2, "0") } });
    await subscription.unsubscribe();
  }
  expect(active.size).toBe(0);
  first.receive({ method: "event.thread_event", params: { event: event(4, "0") } });
  const resumed = client.threadSubscribe({ thread_id: "0", after_seq: 0 });
  await expect(resumed).resolves.toEqual([event(3, "0")]);
  expect(cursors).toEqual([0, 2]);
  expect(events).toHaveLength(142);
  client.disconnect();
});

it("releases only the last listener and skips offline releases on reconnect", async () => {
  const { client, first, second, events } = setup();
  const a = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  const other = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  first.receive({ id: 1, result: [event(1)] });
  await Promise.all([a, other]);
  await a.unsubscribe();
  await a.unsubscribe();
  expect(first.sent.map(call => call.method)).toEqual(["thread.subscribe"]);
  first.receive({ method: "event.thread_event", params: { event: event(2) } });
  expect(events).toEqual([1, 2]);
  first.close();
  await other.unsubscribe();
  await vi.advanceTimersToNextTimerAsync();
  second.onopen!();
  expect(second.sent).toEqual([]);
  const resumed = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  expect(second.sent[0]?.params).toEqual({ thread_id: "a", after_seq: 2 });
  second.receive({ id: 2, result: [event(3)] });
  await resumed;
  const release = client.threadUnsubscribe("a");
  expect(second.sent[1]).toMatchObject({ method: "thread.unsubscribe", params: { thread_id: "a" } });
  second.receive({ id: 3, result: { unsubscribed: true } });
  await release;
  client.disconnect();
});

it("ignores a stale replay after an immediate unsubscribe and resubscribe", async () => {
  const { client, first, events } = setup();
  const old = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  const release = old.unsubscribe();
  const current = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  first.receive({ id: 2, result: { unsubscribed: true } });
  first.receive({ id: 1, result: [event(9)] });
  first.receive({ id: 3, result: [event(1)] });
  await Promise.all([old, release, current]);
  expect(events).toEqual([1]);
  client.disconnect();
});

it("resumes each thread at its own cursor and merges replay before concurrent pushes", async () => {
  const { client, first, second, events, factory } = setup();
  const a = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  const b = client.threadSubscribe({ thread_id: "b", after_seq: 9 });
  first.receive({ id: 1, result: [event(1)] });
  first.receive({ id: 2, result: [] });
  await Promise.all([a, b]);
  for (const seq of [2, 3, 3]) first.receive({ method: "event.thread_event", params: { event: event(seq) } });
  first.close();
  expect(client.state).toBe("reconnecting");
  await vi.advanceTimersToNextTimerAsync();
  second.onopen!();
  expect(second.sent).toEqual([
    { jsonrpc: "2.0", id: 3, method: "thread.subscribe", params: { thread_id: "a", after_seq: 3 } },
    { jsonrpc: "2.0", id: 4, method: "thread.subscribe", params: { thread_id: "b", after_seq: 9 } },
  ]);
  second.receive({ method: "event.thread_event", params: { event: event(5) } });
  second.receive({ id: 3, result: [event(3), event(4), event(5)] });
  second.receive({ id: 4, result: [] });
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual([1, 2, 3, 4, 5]);
  const release = a.unsubscribe();
  expect(second.sent.at(-1)).toMatchObject({ method: "thread.unsubscribe", params: { thread_id: "a" } });
  second.receive({ id: 5, result: { unsubscribed: true } });
  await release;
  client.disconnect();
  await vi.runAllTimersAsync();
  expect(factory).toHaveBeenCalledTimes(2);
});

it("keeps other subscriptions online after a server rejects a missing thread", async () => {
  const { client, first } = setup();
  const missing = client.threadSubscribe({ thread_id: "missing", after_seq: 0 });
  first.receive({ id: 1, error: { code: 404, message: "Unknown thread" } });
  await expect(missing).rejects.toMatchObject({ code: 404 });
  expect(client.state).toBe("connected");
  client.disconnect();
});

it("correlates out-of-order replies, rejects mixed envelopes, timeouts and interrupted writes", async () => {
  const { client, first } = setup();
  const list = client.threadList();
  const inbox = client.inboxList();
  first.receive({ id: 2, result: [] });
  first.receive({ id: 1, error: { code: -1, message: "conflict" } });
  await expect(inbox).resolves.toEqual([]);
  await expect(list).rejects.toMatchObject({ code: -1 });
  const mixed = client.inboxList();
  first.receive({ id: 3, result: null, error: { code: -1, message: "bad" } });
  await expect(mixed).rejects.toThrow(/JSON-RPC/);
  const timeout = expect(client.threadList()).rejects.toThrow(/timeout/);
  await vi.advanceTimersByTimeAsync(1000);
  await timeout;
  const write = client.threadPrompt({ thread_id: "a", text: "hello" });
  first.close();
  await expect(write).rejects.toThrow(/disconnect/);
  client.disconnect();
});

it("sends M6 self_upgrade, trace_waterfall and mesh_dashboard methods with typed results", async () => {
  const { client, first } = setup();
  const upgradeParams = {
    target_node_id: "node-b",
    source: "https://releases.example.com/hitchd-0.6.0",
    expected_sha256: "a".repeat(64),
    expected_version: "0.6.0",
    observation_window_ms: 30_000,
  } satisfies import("../src").NodeSelfUpgradeParams;
  const localUpgradeParams = {
    source: "/tmp/hitchd-next",
  } satisfies import("../src").NodeSelfUpgradeParams;
  const upgradeResult = {
    node_id: "node-b",
    outcome: "promoted",
    previous_version: "0.5.0",
    active_version: "0.6.0",
    observed_ms: 30_000,
    rollback_reason: null,
  } satisfies import("../src").NodeSelfUpgradeResult;
  const waterfallParams = {
    issue_id: "iss-1",
    include_remote_nodes: true,
  } satisfies import("../src").TraceWaterfallParams;
  const waterfallResult = {
    trace_id: "tr-1",
    issue_id: "iss-1",
    started_at_ms: 1_000,
    ended_at_ms: 2_500,
    total_duration_ms: 1_500,
    nodes_involved: ["node-a", "node-b"],
    spans: [
      {
        span_id: "sp-1",
        parent_span_id: null,
        node_id: "node-a",
        kind: "worker_run",
        label: "codex worker",
        adapter: { slot: "codex" },
        status: "completed",
        started_at_ms: 1_000,
        ended_at_ms: 2_500,
        duration_ms: 1_500,
        detail: "ok",
      },
    ],
  } satisfies import("../src").TraceWaterfall;
  const dashboardResult = {
    utc_date: "2026-12-25",
    total_spent_usd: 4.25,
    total_spent_micros: 4_250_000,
    online_nodes: 2,
    total_nodes: 2,
    alert_slots: [
      {
        node_id: "node-b",
        node_name: "Build Box",
        adapter: { slot: "claude" },
        kind: "cooldown",
        reason: "429 rate limited",
        remaining_cooldown_ms: 12_000,
        spent_usd: 4.25,
        cap_usd: 10.0,
      },
    ],
    nodes: [
      {
        node_id: "node-b",
        display_name: "Build Box",
        online: true,
        utc_date: "2026-12-25",
        daily_cap_usd: 10.0,
        today_spent_usd: 4.25,
        spent_micros: 4_250_000,
        cap_micros: 10_000_000,
        budget_reached: false,
        cost_entries: [],
        cooldowns: [],
        workload: {
          active_threads: 1,
          running_workers: 1,
          open_issues: 3,
        },
      },
    ],
  } satisfies import("../src").MeshResourceDashboard;

  const calls = [
    client.nodeSelfUpgrade(localUpgradeParams),
    client.nodeSelfUpgrade(upgradeParams),
    client.observabilityTraceWaterfall(waterfallParams),
    client.observabilityMeshDashboard(),
    client.observabilityMeshDashboard({ utc_date: "2026-12-25" }),
  ];

  expect(first.sent.map(({ method, params }) => [method, params])).toEqual([
    ["node.self_upgrade", localUpgradeParams],
    ["node.self_upgrade", upgradeParams],
    ["observability.trace_waterfall", waterfallParams],
    ["observability.mesh_dashboard", {}],
    ["observability.mesh_dashboard", { utc_date: "2026-12-25" }],
  ]);

  const results = [
    { ...upgradeResult, node_id: "local", outcome: "rolled_back" as const, rollback_reason: "health failed" },
    upgradeResult,
    waterfallResult,
    dashboardResult,
    dashboardResult,
  ];
  for (const [i, { id }] of Array.from(first.sent.entries()).reverse()) {
    first.receive({ id, result: results[i] });
  }
  await expect(Promise.all(calls)).resolves.toEqual(results);
  client.disconnect();
});

it("sends all Lody queue, continuation, capability cache and bot mind methods with typed results", async () => {
  const { client, first } = setup();
  const queuedItem = {
    queue_id: "q-1",
    thread_id: "th-1",
    position: 0,
    text: "follow up",
    frozen_config: { agent_slot: "codex", model: "gpt-5", effort: "high" },
    attachments: ["att-1"],
    status: "queued",
    created_at_ms: 1000,
    updated_at_ms: 1000,
  } satisfies import("../src").QueuedMessage;
  const continuation = {
    thread_id: "th-1",
    interrupted_turn_id: "turn-1",
    continuation_turn_id: null,
    attempt_count: 0,
    status: "pending",
    cancel_reason: null,
    created_at_ms: 1000,
    updated_at_ms: 1000,
  } satisfies import("../src").TurnContinuationRecord;
  const capability = {
    adapter_slot: "codex",
    capability_source_version: "1.2.3",
    models: ["gpt-5"],
    modes: ["ask", "auto"],
    has_model_select: true,
    authority: "authoritative",
    stale_reason: null,
    probed_at_ms: 2000,
  } satisfies import("../src").CachedAgentCapability;
  const commit = {
    commit_oid: "a".repeat(40),
    message: "update soul",
    timestamp_ms: 3000,
    changed_paths: ["soul.md"],
  } satisfies import("../src").BotMindCommitSummary;

  const calls = [
    client.threadQueueList({ thread_id: "th-1" }),
    client.threadQueueEnqueue({
      thread_id: "th-1",
      text: "follow up",
      frozen_config: { agent_slot: "codex", model: "gpt-5", effort: "high" },
      attachments: ["att-1"],
    }),
    client.threadQueueEdit({
      thread_id: "th-1",
      queue_id: "q-1",
      text: "follow up edited",
      frozen_config: {},
      attachments: [],
    }),
    client.threadQueueRemove({ thread_id: "th-1", queue_id: "q-1" }),
    client.turnContinuationList(),
    client.turnContinuationList({ thread_id: "th-1" }),
    client.turnContinuationCancel({ thread_id: "th-1", reason: "human_priority" }),
    client.agentCapabilitiesRefresh(),
    client.agentCapabilitiesRefresh({ node_id: "node-1", adapter_slot: "codex", force: true }),
    client.botMindHistory({ bot_id: "bot-1", limit: 10 }),
    client.botMindRollback({ bot_id: "bot-1", commit_oid: "a".repeat(40) }),
  ];

  expect(first.sent.map(({ method, params }) => [method, params])).toEqual([
    ["thread.queue_list", { thread_id: "th-1" }],
    ["thread.queue_enqueue", { thread_id: "th-1", text: "follow up", frozen_config: { agent_slot: "codex", model: "gpt-5", effort: "high" }, attachments: ["att-1"] }],
    ["thread.queue_edit", { thread_id: "th-1", queue_id: "q-1", text: "follow up edited", frozen_config: {}, attachments: [] }],
    ["thread.queue_remove", { thread_id: "th-1", queue_id: "q-1" }],
    ["turn.continuation_list", {}],
    ["turn.continuation_list", { thread_id: "th-1" }],
    ["turn.continuation_cancel", { thread_id: "th-1", reason: "human_priority" }],
    ["agent.capabilities_refresh", { force: false }],
    ["agent.capabilities_refresh", { node_id: "node-1", adapter_slot: "codex", force: true }],
    ["bot.mind_history", { bot_id: "bot-1", limit: 10 }],
    ["bot.mind_rollback", { bot_id: "bot-1", commit_oid: "a".repeat(40) }],
  ]);

  const results = [
    { thread_id: "th-1", items: [queuedItem] },
    { item: queuedItem },
    { item: { ...queuedItem, text: "follow up edited", updated_at_ms: 1500 }, changed: true },
    { removed: true },
    { continuations: [continuation] },
    { continuations: [continuation] },
    { cancelled: true },
    { entries: [capability], degraded_slots: [] },
    { entries: [capability], degraded_slots: [] },
    { bot_id: "bot-1", session_frozen: false, commits: [commit] },
    { bot_id: "bot-1", rolled_back_to: "a".repeat(40), new_commit_oid: "b".repeat(40), session_frozen: true },
  ];
  for (const [i, { id }] of Array.from(first.sent.entries()).reverse()) {
    first.receive({ id, result: results[i] });
  }
  await expect(Promise.all(calls)).resolves.toEqual(results);
  client.disconnect();
});

it("routes queue_updated and turn_continuation_updated notifications and releases listeners", () => {
  const socket = new Socket();
  const onQueueOpt = vi.fn();
  const onContOpt = vi.fn();
  const client = new HitchRpcClient("ws://test/ws", {
    socketFactory: () => socket,
    onQueueUpdated: onQueueOpt,
    onTurnContinuationUpdated: onContOpt,
  });
  client.connect();
  socket.onopen!();

  const onQueueSub = vi.fn();
  const onContSub = vi.fn();
  const offQueue = client.onQueueUpdated(onQueueSub);
  const offCont = client.onTurnContinuationUpdated(onContSub);

  const queueEvent = {
    thread_id: "th-1",
    reason: "enqueued",
    items: [],
  } satisfies import("../src").QueueUpdatedNotification;
  const contEvent = {
    record: {
      thread_id: "th-1",
      interrupted_turn_id: "turn-1",
      continuation_turn_id: null,
      attempt_count: 0,
      status: "pending",
      cancel_reason: null,
      created_at_ms: 100,
      updated_at_ms: 100,
    },
    reason: "scheduled",
  } satisfies import("../src").TurnContinuationUpdatedNotification;

  socket.receive({ method: "event.queue_updated", params: queueEvent });
  socket.receive({ method: "event.turn_continuation_updated", params: contEvent });

  offQueue();
  offCont();

  socket.receive({ method: "event.queue_updated", params: { ...queueEvent, reason: "removed" } });
  socket.receive({ method: "event.turn_continuation_updated", params: { ...contEvent, reason: "cancelled" } });

  expect(onQueueSub.mock.calls).toEqual([[queueEvent]]);
  expect(onContSub.mock.calls).toEqual([[contEvent]]);
  expect(onQueueOpt).toHaveBeenCalledTimes(2);
  expect(onContOpt).toHaveBeenCalledTimes(2);
  client.disconnect();
});

it("sends bot.binding_list, bot.binding_upsert and bot.binding_delete with typed results", async () => {
  const { client, first } = setup();
  const binding = {
    binding_id: "bind-1",
    bot_id: "bot-1",
    project_id: "proj-1",
    mount_id: "mnt-1",
    node_id: "node-b",
    local_path: "/srv/repo",
    platform_tag: "linux-x64",
    role_label: "core-dev",
    preferred_adapter: { slot: "codex" },
    workspace_strategy: "git_worktree",
    is_primary: true,
    last_hlc_key: "0000000000000001:00000000:node-a",
    deleted: false,
  } satisfies import("../src").BotDeviceBinding;

  const upsertParams = {
    binding_id: "bind-1",
    bot_id: "bot-1",
    project_id: "proj-1",
    mount_id: "mnt-1",
    node_id: "node-b",
    local_path: "/srv/repo",
    platform_tag: "linux-x64",
    role_label: "core-dev",
    preferred_adapter: { slot: "codex" },
    workspace_strategy: "git_worktree",
    is_primary: true,
  } satisfies import("../src").BotBindingUpsertParams;

  const calls = [
    client.botBindingUpsert(upsertParams),
    client.botBindingList({ bot_id: "bot-1" }),
    client.botBindingDelete({ binding_id: "bind-1" }),
  ];

  expect(first.sent.map(({ method, params }) => [method, params])).toEqual([
    ["bot.binding_upsert", upsertParams],
    ["bot.binding_list", { bot_id: "bot-1" }],
    ["bot.binding_delete", { binding_id: "bind-1" }],
  ]);

  const results = [binding, [binding], { deleted: true }];
  for (const [i, { id }] of Array.from(first.sent.entries()).reverse()) {
    first.receive({ id, result: results[i] });
  }
  await expect(Promise.all(calls)).resolves.toEqual(results);
  client.disconnect();
});

it("keeps a disconnected remote terminal killable without announcing an exit", async () => {
  const { client, first } = setup();
  const exited = vi.fn();
  client.onPtyExited(exited);
  client.ptyAttach(target, vi.fn());
  first.receive({ id: 1, result: attached });
  await vi.advanceTimersByTimeAsync(0);
  const params = { origin_node_id: "node", pty_id: "p", exit_code: null };
  first.receive({ method: "event.pty_exited", params: { ...params, reason: "disconnected" } });
  expect(exited).not.toHaveBeenCalled();
  expect(() => client.ptyWriteInput("p", "x")).toThrow(/PTY/);
  const reattached = vi.fn();
  client.ptyAttach(target, vi.fn(), reattached);
  expect(first.sent.at(-1)).toMatchObject({ method: "pty.attach", params: target });
  first.receive({ id: 2, result: attached });
  await vi.advanceTimersByTimeAsync(0);
  expect(reattached).toHaveBeenCalledWith(attached);
  const killing = client.ptyKill(target);
  expect(first.sent.at(-1)).toMatchObject({ method: "pty.kill", params: target });
  first.receive({ id: 3, result: { pty_id: "p", exit_code: 1 } });
  await killing;
  first.receive({ method: "event.pty_exited", params: { ...params, reason: "exited" } });
  expect(exited.mock.calls).toEqual([[{ ...params, reason: "exited" }]]);
  client.disconnect();
});

it("routes lifecycle calls and releases deletion listeners", async () => {
  const { client, first } = setup();
  const removed = vi.fn(), deleted = vi.fn();
  const offPty = client.onPtyRemoved(removed), offThread = client.onThreadDeleted(deleted);
  const calls = [client.ptyRemove({ ...target, force: true }), client.threadDelete({ thread_id: "t" })];
  expect(first.sent.map(({ method, params }) => [method, params])).toEqual([
    ["pty.remove", { ...target, force: true }], ["thread.delete", { thread_id: "t" }],
  ]);
  const results = [{ pty_id: "p", removed: true }, { thread_id: "t", deleted: true }];
  results.forEach((result, index) => first.receive({ id: index + 1, result }));
  await expect(Promise.all(calls)).resolves.toEqual(results);
  const pty = { origin_node_id: "node", pty_id: "p" }, thread = { origin_node_id: "local", thread_id: "t" };
  for (let i = 0; i < 2; i++) {
    first.receive({ method: "event.pty_removed", params: pty });
    first.receive({ method: "event.thread_deleted", params: thread });
    offPty();
    offThread();
  }
  expect(removed.mock.calls).toEqual([[pty]]);
  expect(deleted.mock.calls).toEqual([[thread]]);
  client.disconnect();
});

it("ignores stale attach and replay replies after deletion and does not resubscribe", async () => {
  const { client, first, second, events } = setup();
  const ready = vi.fn();
  client.ptyAttach(target, vi.fn(), ready);
  const replay = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  first.receive({ method: "event.pty_removed", params: { origin_node_id: "node", pty_id: "p" } });
  first.receive({ method: "event.thread_deleted", params: { origin_node_id: "node", thread_id: "a" } });
  first.receive({ id: 1, result: attached });
  const settled = expect(replay).resolves.toEqual([]);
  await vi.advanceTimersByTimeAsync(1001);
  await settled;
  first.receive({ id: 2, result: [event(1)] });
  expect(ready).not.toHaveBeenCalled();
  expect(events).toEqual([]);
  first.close();
  await vi.advanceTimersByTimeAsync(500);
  second.onopen!();
  expect(second.sent).toEqual([]);
  client.disconnect();
});

it("keeps a confirmed exit when a running attach snapshot arrives late", async () => {
  const { client, first } = setup();
  client.ptyAttach(target, vi.fn());
  first.receive({ method: "event.pty_exited", params: { origin_node_id: "node", pty_id: "p", exit_code: 0 } });
  first.receive({ id: 1, result: attached });
  await vi.advanceTimersByTimeAsync(0);
  expect(() => client.ptyWriteInput("p", "x")).toThrow(/PTY/);
  client.disconnect();
});

it("exports only on request and hands off the edited brief independently", async () => {
  const { client, first } = setup();
  const local = client.ptyExportExcerpt({ pty_id: "p" });
  const remote = client.ptyExportExcerpt({ target_node_id: "a", pty_id: "p", max_chars: 40 });
  const source = { kind: "terminal", origin_node_id: "a", pty_id: "p" } as const;
  const params = { source, target_kind: "chat", target_node_id: "b", target_mount_id: "m",
    target_adapter: { slot: "codex" }, confirmed_brief: "edited" } as const;
  const moved = client.workspaceHandoff(params);
  expect(first.sent.map(({method, params}) => [method, params])).toEqual([
    ["pty.export_excerpt", {pty_id:"p"}],
    ["pty.export_excerpt", {target_node_id:"a", pty_id:"p", max_chars:40}],
    ["workspace.handoff", params],
  ]);
  const preview = { origin_node_id:"a", pty_id:"p", excerpt:"preview", truncated:true,
    touched_files:[] } satisfies import("../src").PtyExportExcerptResult;
  const result = { source, from_node_id:"a", to_node_id:"b", to_adapter:{slot:"codex"},
    target_kind:"chat", to_thread_id:"t", handoff_context:{goal_summary:"edited",
      completed_steps:[], touched_files:[], source_label:"Shell"} } satisfies import("../src").WorkspaceHandoffResult;
  first.receive({id:first.sent[2]!.id,result});
  first.receive({id:first.sent[1]!.id,result:preview});
  first.receive({id:first.sent[0]!.id,result:{...preview,origin_node_id:"local"}});
  expect((await local).origin_node_id).toBe("local");
  await expect(remote).resolves.toEqual(preview);
  await expect(moved).resolves.toEqual(result);
});

it.each([
  { parent_thread_id: "local" },
  { parent_thread_id: "chat_a_b_t", target_node_id: "b" },
])("routes orchestration controls for $parent_thread_id", async (scope) => {
  const { client, first } = setup();
  const hold = { ...scope, hold: true };
  const pending = [client.orchestratorHoldSet(hold), client.orchestratorTasksList(scope)];
  expect(first.sent.map(({ method, params }) => [method, params])).toEqual([
    ["orchestrator.hold_set", hold], ["orchestrator.tasks_list", scope],
  ]);
  const result = { parent_thread_id: scope.parent_thread_id, hold: true, tasks: [], runs: [] };
  for (const { id } of first.sent) first.receive({ id, result });
  await expect(Promise.all(pending)).resolves.toEqual([result, result]);
});

it("binds decisions and cancellation to the remote parent and invalidates the panel", async () => {
  const { client, first } = setup();
  const task = { parent_thread_id: "p", target_node_id: "host", run_id: "r", dispatch_id: "d" };
  const gate = { ...task, request_id: "q", content_id: "v", decision: "reject_once" } as const;
  const pending = [client.orchestratorGateResolve(gate), client.orchestratorTaskCancel(task)];
  expect(first.sent.map(({ method, params }) => [method, params])).toEqual([
    ["orchestrator.gate_resolve", gate], ["orchestrator.task_cancel", task],
  ]);
  const update = vi.fn();
  const off = client.onOrchestratorUpdated(update);
  const params = { parent_thread_id: "p", origin_node_id: "host" };
  first.receive({ method: "event.orchestrator_updated", params });
  off();
  first.receive({ method: "event.orchestrator_updated", params });
  expect(update.mock.calls).toEqual([[params]]);
  first.receive({ id: first.sent[1]!.id, result: { cancelled: true } });
  first.receive({ id: first.sent[0]!.id, result: { resolved: true } });
  await expect(Promise.all(pending)).resolves.toEqual([{ resolved: true }, { cancelled: true }]);
});

it("routes owner bot operations with the target and request id intact", async () => {
  const { client, first } = setup();
  const create = { name: "Scout", target_node_id: "peer", offer: true };
  const patch = { bot: "@scout", description: "Reviewer" };
  const send = { bot: "scout", text: "check", mode: "ask", request_id: "01920677-aaa1-7d70-af01-001122334455" } as const;
  const search = { bot: "scout", query: "fact" };
  const forget = { bot: "scout", fact_or_topic: "fact" };
  const pending = [client.botCreate(create), client.botUpdate(patch), client.botSend(send), client.botMemorySearch(search), client.botMemoryForget(forget)];
  expect(first.sent.map(({method,params}) => [method,params])).toEqual([
    ["bot.create",create], ["bot.update",patch], ["bot.send",send], ["bot.memory_search",search], ["bot.memory_forget",forget],
  ]);
  const replies = [{ proposal_id: "p" }, { slug: "scout" }, { accepted: true }, [], { forgotten: true }];
  first.sent.forEach(({id},i) => first.receive({id,result:replies[i]}));
  await expect(Promise.all(pending)).resolves.toEqual(replies);
});

it("maps room methods to their wire names and delivers resync notifications", async () => {
  const socket = new Socket();
  const resync = vi.fn();
  const client = new HitchRpcClient("ws://test/ws", { socketFactory: () => socket, onGroupResync: resync });
  client.connect();
  socket.onopen!();
  const room = { group_id: "g" };
  const create = { name: "Review", members: ["@r"], reply_mode: "mentions" } as const;
  const add = { ...room, slug: "r" };
  const post = { ...room, body_md: "ok", message_kind: "status" } as const;
  const calls = [
    client.groupList(), client.groupGet(room), client.groupCreate({ ...create, members: ["@r"] }),
    client.groupUpdate({ ...room, paused: true }), client.groupAddMember(add),
    client.groupSetMemberMuted({ ...add, muted: true }), client.groupPostMessage(post),
    client.groupListMessages({ ...room, since: 2 }), client.groupRemoveMember(add), client.groupDelete(room),
  ];
  expect(socket.sent.map(({ method, params }) => [method, params])).toEqual([
    ["group.list", {}], ["group.get", room], ["group.create", create], ["group.update", { ...room, paused: true }],
    ["group.add_member", add], ["group.set_member_muted", { ...add, muted: true }], ["group.post_message", post],
    ["group.list_messages", { ...room, since: 2 }], ["group.remove_member", add], ["group.delete", room],
  ]);
  for (const { id } of socket.sent) socket.receive({ id, result: room });
  await Promise.all(calls);
  socket.receive({ method: "event.group_resync", params: {} });
  expect(resync).toHaveBeenCalledOnce();
  client.disconnect();
});

it("sends versioned room and routine requests and forwards update events", async () => {
  const socket = new Socket();
  const onGroupGoalUpdated = vi.fn(), onBotRoutineUpdated = vi.fn();
  const client = new HitchRpcClient("ws://test/ws", { socketFactory: () => socket, onGroupGoalUpdated, onBotRoutineUpdated });
  client.connect();
  socket.onopen!();
  const goal = { group_id: "g", goal_md: "Ship", expected_revision: 0, request_id: "id" };
  const run = { bot: "a", routine_id: "r", request_id: "run" };
  const pending = [client.groupGoalSet(goal), client.groupTaskList({ group_id: "g" }), client.botRoutineRun(run)];
  expect(socket.sent.map(({ method, params }) => [method, params])).toEqual([
    ["group.goal_set", goal], ["group.task_list", { group_id: "g" }], ["bot.routine_run", run],
  ]);
  for (const { id } of socket.sent) socket.receive({ id, result: {} });
  await Promise.all(pending);
  socket.receive({ method: "event.group_goal_updated", params: { group_id: "g" } });
  socket.receive({ method: "event.bot_routine_updated", params: { bot_id: "a", routine_id: "r" } });
  expect(onGroupGoalUpdated).toHaveBeenCalledWith({ group_id: "g" });
  expect(onBotRoutineUpdated).toHaveBeenCalledWith({ bot_id: "a", routine_id: "r" });
  client.disconnect();
});

it("routes skill operations to the owner node and preserves revisions", async () => {
  const { client, first } = setup();
  const change = { target_node_id: "lab", expected_revision: 3, targets: ["shared" as const] };
  const replies = [client.nodeSkillsStatus(), client.nodeSkillsInstall(change), client.nodeSkillsUninstall(change)];
  expect(first.sent.map(({ method, params }) => [method, params])).toEqual([
    ["node.skills_status", {}], ["node.skills_install", change], ["node.skills_uninstall", change],
  ]);
  for (const { id } of first.sent) first.receive({ id, result: { config_revision: 3, targets: [] } });
  expect((await Promise.all(replies)).map(r => r.config_revision)).toEqual([3, 3, 3]);
});

it("sends owner inspector requests with local omissions and explicit remote targets", async () => {
  const { client, first } = setup();
  const bot = { bot_id: "b" };
  const mount = { mount_id: "m" };
  const remote = { ...mount, target_node_id: "host", relative_path: "src" };
  const requests = [
    client.botWorkerRunsList({ ...bot, limit: 10 }),
    client.botMindListFiles(bot),
    client.botMindTopicGet({ ...bot, path: "memory/design.md" }),
    client.workspaceListDir(mount),
    client.workspaceListDir({ ...remote, include_ignored: true, limit: 1 }),
    client.workspaceReadFile({ ...mount, relative_path: "README" }),
    client.workspaceReadFile({ ...remote, relative_path: "src/main.rs", max_bytes: 120 }),
  ];
  expect(first.sent.map(({ method, params }) => [method, params])).toEqual([
    ["bot.worker_runs_list", { bot_id: "b", limit: 10 }],
    ["bot.mind_list_files", bot],
    ["bot.mind_topic_get", { bot_id: "b", path: "memory/design.md" }],
    ["workspace.list_dir", mount],
    ["workspace.list_dir", { ...remote, include_ignored: true, limit: 1 }],
    ["workspace.read_file", { mount_id: "m", relative_path: "README" }],
    ["workspace.read_file", { mount_id: "m", target_node_id: "host", relative_path: "src/main.rs", max_bytes: 120 }],
  ]);
  const origin = { ...bot, host_node_id: "host" };
  const directory = { ...mount, relative_path: "", entries: [], truncated: false };
  const file = { ...mount, content: "ok", size_bytes: 2, truncated: false, is_binary: false };
  const results = [
    { ...origin, runs: [] }, { ...origin, files: [] },
    { ...origin, path: "memory/design.md", content: "text", editable: false, truncated: false },
    directory, { ...directory, relative_path: "src" },
    { ...file, relative_path: "README" }, { ...file, relative_path: "src/main.rs" },
  ];
  for (const [i, { id }] of first.sent.entries()) first.receive({ id, result: results[i] });
  await expect(Promise.all(requests)).resolves.toEqual(results);
});

it("preserves ticket routing, CAS and the two ticket notifications", async () => {
  const socket = new Socket();
  const onTicketUpdated = vi.fn(), onTicketResync = vi.fn();
  const client = new HitchRpcClient("ws://test/ws", { socketFactory: () => socket, onTicketUpdated, onTicketResync });
  client.connect();
  socket.onopen!();
  const create = { request_id: "a", title: "Ship" };
  const update = {
    request_id: "u", ticket_id: "t", expected_revision: 1, mount_id: "m", verify_commands: ["check"],
  } satisfies import("../src").TicketUpdateParams;
  const claim = { request_id: "b", ticket_id: "t", expected_revision: 2, host_node_id: "lab" };
  const sync = { host_node_id: "lab", after_host_seq: 3, limit: 20 };
  const pending = [client.ticketCreate(create), client.ticketUpdate(update), client.ticketClaim(claim), client.ticketSyncSince(sync)];
  expect(socket.sent.map(({ method, params }) => [method, params])).toEqual([
    ["ticket.create", create], ["ticket.update", update], ["ticket.claim", claim], ["ticket.sync_since", sync],
  ]);
  for (const { id } of socket.sent) socket.receive({ id, result: {} });
  await Promise.all(pending);
  const change = { host_node_id: "lab", ticket_id: "t", revision: 3, host_seq: 4 };
  socket.receive({ method: "event.ticket_updated", params: change });
  socket.receive({ method: "event.ticket_resync", params: {} });
  expect(onTicketUpdated).toHaveBeenCalledWith(change);
  expect(onTicketResync).toHaveBeenCalledOnce();
  client.disconnect();
});
