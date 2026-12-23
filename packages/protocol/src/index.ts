import type { RpcContract } from "./generated";

export type * from "./generated";
export type { InboxResolvePermissionParams as ResolvePermissionParams } from "./generated";
export * from "./client";

export type RpcMethods = {
  [Entry in RpcContract as Entry["method"]]: Pick<Entry, "params" | "result">;
};

export interface RpcClient {
  call<M extends keyof RpcMethods>(
    method: M,
    params: RpcMethods[NoInfer<M>]["params"],
  ): Promise<RpcMethods[M]["result"]>;
}
