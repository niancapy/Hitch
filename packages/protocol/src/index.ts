import type { ProjectId, ResolvePermissionParams, RpcContract, ThreadSummary } from "./generated";

export type * from "./generated";
export * from "./client";

type GeneratedMethods = {
  [Entry in RpcContract as Entry["method"]]: Pick<Entry, "params" | "result">;
};

// M2 gateway extensions pending inclusion in the Rust method table.
export type RpcMethods = GeneratedMethods & {
  "thread.list": { params: { project_id?: ProjectId }; result: ThreadSummary[] };
  "inbox.resolve_permission": { params: ResolvePermissionParams & { reason?: string } };
};

export interface RpcClient {
  call<M extends keyof RpcMethods>(
    method: M,
    params: RpcMethods[NoInfer<M>]["params"],
  ): Promise<RpcMethods[M]["result"]>;
}
