import type { JsonRpcResponse, NodeSettingsSnapshot, RpcClient, RpcMethod, RpcMethods } from "../src";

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

// @ts-expect-error A write requires the revision observed by the caller.
client.call("node.settings_patch", { target_node_id: "remote", patch: {} });
// @ts-expect-error Subscription cursors are JSON numbers.
client.call("thread.subscribe", { thread_id: "t", after_seq: "1" });
// @ts-expect-error Discovery takes an empty object.
client.call("hosts.ssh_scan_config", { target_node_id: "remote" });
