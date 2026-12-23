export type { RpcClient, RemoteDaemonServerEntry } from "@hitch/protocol";

export interface DaemonStatusSnapshot {
  address: string;
  healthy: boolean;
}

interface DesktopBridge {
  invoke(command: "notify_inbox", args: { title: string; body: string }): Promise<void>;
  invoke(command: "get_daemon_status"): Promise<DaemonStatusSnapshot>;
}

function bridge(): DesktopBridge | undefined {
  return (globalThis as { __TAURI__?: { core?: DesktopBridge } }).__TAURI__?.core;
}

export function isTauriDesktop(): boolean {
  return typeof bridge()?.invoke === "function";
}

export async function notifyInbox(title: string, body: string): Promise<void> {
  const core = bridge();
  if (!core) throw new Error("Hitch desktop is unavailable");
  await core.invoke("notify_inbox", { title, body });
}

export async function getDaemonStatus(): Promise<DaemonStatusSnapshot> {
  const core = bridge();
  if (!core) throw new Error("Hitch desktop is unavailable");
  return core.invoke("get_daemon_status");
}
