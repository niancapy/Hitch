import type { NodeSettingsSnapshot, RpcClient, RpcMethod, RpcMethods } from "../src";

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
