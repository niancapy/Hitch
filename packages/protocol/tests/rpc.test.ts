import type {
  BoardColumn, BoardIssueMoveResult, BotCapabilityToken, JsonRpcResponse,
  MeshResourceDashboard, MountStrategy, NodeSelfUpgradeResult, NodeSettingsSnapshot,
  RpcClient, RpcMethod, RpcMethods, TakeoverAutonomyMode, TraceWaterfall,
} from "../src";

const success = { jsonrpc: "2.0", id: 1, result: null } satisfies JsonRpcResponse;
const failure = {
  jsonrpc: "2.0",
  id: 1,
  error: { code: -32600, message: "Invalid Request" },
} satisfies JsonRpcResponse;
// @ts-expect-error A response must contain exactly one of result and error.
const mixed: JsonRpcResponse = { ...success, ...failure };

declare const client: RpcClient;
declare const method: RpcMethod;
const mapped: keyof RpcMethods = method;
const snapshot: Promise<NodeSettingsSnapshot> = client.call("node.settings_patch", {
  target_node_id: "remote",
  expected_revision: 3,
  patch: { enable_os_sandbox: false },
});

const col: BoardColumn = "in_review";
const strategy: MountStrategy = "in_place_exclusive";
const mode: TakeoverAutonomyMode = "autonomous";
const moved: Promise<BoardIssueMoveResult> = client.call("board.issue_move", {
  issue_id: "i-1",
  target_column: col,
  bypass_gate_by_human: false,
});
const _token: BotCapabilityToken = {
  token_id: "t",
  bot_id: "b",
  issuer_node_id: "n",
  visible_nodes: ["n"],
  allowed_profiles: ["p"],
  issued_at_ms: 1,
  expires_at_ms: 2,
  signature_hex: "ab",
};
void strategy;
void mode;
void moved;
void _token;

// @ts-expect-error A write requires the revision observed by the caller.
client.call("node.settings_patch", { target_node_id: "remote", patch: {} });
// @ts-expect-error Subscription cursors are JSON numbers.
client.call("thread.subscribe", { thread_id: "t", after_seq: "1" });
// @ts-expect-error Discovery takes an empty object.
client.call("hosts.ssh_scan_config", { target_node_id: "remote" });
// @ts-expect-error Mount lease epoch must be a JSON number.
client.call("mount.lease_verify", { mount_id: "m", run_id: "r", lease_epoch: "1" });

const upgrade: Promise<NodeSelfUpgradeResult> = client.call("node.self_upgrade", {
  source: "/tmp/hitchd-next",
  observation_window_ms: 30_000,
});
const waterfall: Promise<TraceWaterfall> = client.call("observability.trace_waterfall", {
  trace_id: "tr-1",
  include_remote_nodes: true,
});
const dashboard: Promise<MeshResourceDashboard> = client.call("observability.mesh_dashboard", {});
void upgrade;
void waterfall;
void dashboard;

// @ts-expect-error observation_window_ms must be a JSON number.
client.call("node.self_upgrade", { source: "/tmp/hitchd", observation_window_ms: "30000" });
// @ts-expect-error include_remote_nodes must be a boolean.
client.call("observability.trace_waterfall", { trace_id: "tr-1", include_remote_nodes: "yes" });
