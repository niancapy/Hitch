import type { AgentOpensAs, RpcContract, WorkerSurfaceMode } from "./generated";

export type * from "./generated";
export type {
  AutonomyMode as TakeoverAutonomyMode,
  BoardColumnState as BoardColumn,
  InboxResolvePermissionParams as ResolvePermissionParams,
  WorkspaceStrategyKind as MountStrategy,
} from "./generated";
export * from "./client";
export * from "./binary";

export function resolveWorkerSurfaceMode(
  perLaunchOverride: WorkerSurfaceMode | null | undefined,
  agentOpensAs: AgentOpensAs,
  globalDefault: WorkerSurfaceMode,
): WorkerSurfaceMode {
  return perLaunchOverride ?? (agentOpensAs === "follow_default" ? globalDefault : agentOpensAs);
}

export type RpcMethods = {
  [Entry in RpcContract as Entry["method"]]: Pick<Entry, "params" | "result">;
};

export interface RpcClient {
  call<M extends keyof RpcMethods>(
    method: M,
    params: RpcMethods[NoInfer<M>]["params"],
  ): Promise<RpcMethods[M]["result"]>;
}
