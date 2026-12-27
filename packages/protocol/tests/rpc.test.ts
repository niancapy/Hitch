import type {
  AgentCapabilitiesRefreshResult, BoardColumn, BoardIssueMoveResult, BotCapabilityToken,
  BotMindAccessMode, BotMindHistoryResult, BotMindRollbackResult, JsonRpcResponse,
  MeshResourceDashboard, MountStrategy, NodeSelfUpgradeResult, NodeSettingsSnapshot,
  QueueUpdatedNotification, RpcClient, RpcMethod, RpcMethods, TakeoverAutonomyMode,
  ThreadQueueEditResult, ThreadQueueEnqueueResult, ThreadQueueListResult,
  ThreadQueueRemoveResult, TraceWaterfall, TurnContinuationCancelResult,
  TurnContinuationListResult, TurnContinuationUpdatedNotification,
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
const _scopedToken: BotCapabilityToken = {
  ..._token,
  allowed_mount_ids: ["m-1"],
};
const _botKind: import("../src").BotKind = "project_owner";
const _bindingList: Promise<import("../src").BotDeviceBinding[]> = client.call("bot.binding_list", {
  bot_id: "b",
});
const _bindingUpsert: Promise<import("../src").BotDeviceBinding> = client.call("bot.binding_upsert", {
  bot_id: "b",
  mount_id: "m-1",
  workspace_strategy: "read_only",
});
const _bindingDelete: Promise<import("../src").BotBindingDeleteResult> = client.call("bot.binding_delete", {
  binding_id: "bind-1",
});
void strategy;
void mode;
void moved;
void _token;
void _scopedToken;
void _botKind;
void _bindingList;
void _bindingUpsert;
void _bindingDelete;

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

const mindMode: BotMindAccessMode = "read_only";
const queueList: Promise<ThreadQueueListResult> = client.call("thread.queue_list", { thread_id: "th-1" });
const queueEnqueue: Promise<ThreadQueueEnqueueResult> = client.call("thread.queue_enqueue", {
  thread_id: "th-1",
  text: "next",
  frozen_config: { model: "gpt-5" },
  attachments: [],
});
const queueEdit: Promise<ThreadQueueEditResult> = client.call("thread.queue_edit", {
  thread_id: "th-1",
  queue_id: "q-1",
  text: "edited",
  frozen_config: {},
  attachments: [],
});
const queueRemove: Promise<ThreadQueueRemoveResult> = client.call("thread.queue_remove", {
  thread_id: "th-1",
  queue_id: "q-1",
});
const contList: Promise<TurnContinuationListResult> = client.call("turn.continuation_list", {});
const contCancel: Promise<TurnContinuationCancelResult> = client.call("turn.continuation_cancel", {
  thread_id: "th-1",
});
const capRefresh: Promise<AgentCapabilitiesRefreshResult> = client.call("agent.capabilities_refresh", {
  force: true,
});
const mindHistory: Promise<BotMindHistoryResult> = client.call("bot.mind_history", {
  bot_id: "bot-1",
  limit: 20,
});
const mindRollback: Promise<BotMindRollbackResult> = client.call("bot.mind_rollback", {
  bot_id: "bot-1",
  commit_oid: "abc",
});
const _queueEvent: QueueUpdatedNotification = { thread_id: "th-1", reason: "snapshot", items: [] };
const _contEvent: TurnContinuationUpdatedNotification = {
  record: {
    thread_id: "th-1",
    interrupted_turn_id: "t-1",
    continuation_turn_id: null,
    attempt_count: 0,
    status: "pending",
    cancel_reason: null,
    created_at_ms: 1,
    updated_at_ms: 1,
  },
  reason: "scheduled",
};
void mindMode;
void queueList;
void queueEnqueue;
void queueEdit;
void queueRemove;
void contList;
void contCancel;
void capRefresh;
void mindHistory;
void mindRollback;
void _queueEvent;
void _contEvent;

// @ts-expect-error force must be a boolean.
client.call("agent.capabilities_refresh", { force: "true" });
// @ts-expect-error limit must be a number.
client.call("bot.mind_history", { bot_id: "bot-1", limit: "10" });
