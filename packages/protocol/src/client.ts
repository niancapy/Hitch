import type {
  JsonRpcNotification, JsonRpcResponse, PermissionRequest, ThreadEvent, ThreadSubscribeParams,
} from "./generated";
import type { RpcClient, RpcMethods } from "./index";

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected";

export interface ClientOptions {
  socketFactory?: (url: string) => Pick<WebSocket, "onopen" | "onmessage" | "onclose" | "close" | "send">;
  timeoutMs?: number;
  onStateChange?: (state: ConnectionState) => void;
  onThreadEvent?: (event: ThreadEvent) => void;
  onInboxUpdated?: (pending: PermissionRequest[]) => void;
  onPermissionRequested?: (request: PermissionRequest) => void;
  onError?: (error: Error) => void;
}

type Params<M extends keyof RpcMethods> = RpcMethods[M]["params"];
type Subscription = { listeners: number; lastSeq: number; buffer?: ThreadEvent[]; replay?: Promise<ThreadEvent[]> };
type Pending = {
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: JsonRpcResponse["result"]) => void;
  reject: (error: Error) => void;
};

export class HitchRpcClient implements RpcClient {
  private socket?: ReturnType<NonNullable<ClientOptions["socketFactory"]>>;
  private retry?: ReturnType<typeof setTimeout>;
  private delay = 500;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private subscriptions = new Map<string, Subscription>();
  private lastSeqByThread = new Map<string, number>();
  private status: ConnectionState = "disconnected";

  constructor(private readonly url: string, private readonly options: ClientOptions = {}) {}

  get state() { return this.status; }

  private setState(state: ConnectionState) {
    this.status = state;
    this.options.onStateChange?.(state);
  }

  connect() {
    if (this.socket) return;
    clearTimeout(this.retry);
    if (this.status === "disconnected") this.setState("connecting");
    const socket = this.options.socketFactory?.(this.url) ?? new WebSocket(this.url);
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.delay = 500;
      this.setState("connected");
      for (const [thread_id, sub] of this.subscriptions) {
        if (sub.replay) continue;
        this.replay(thread_id, sub).catch(error => {
          if (this.socket === socket) this.options.onError?.(error);
        });
      }
    };
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket) return;
      try {
        this.receive(JSON.parse(data));
      } catch (error) {
        this.options.onError?.(error as Error);
        socket.close();
      }
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.detach();
      this.setState("reconnecting");
      this.retry = setTimeout(() => this.connect(), this.delay);
      this.delay = Math.min(this.delay * 2, 30_000);
    };
  }

  private detach() {
    this.socket = undefined;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("WebSocket disconnected"));
    }
    this.pending.clear();
    for (const sub of this.subscriptions.values()) {
      sub.replay = undefined;
      sub.buffer = undefined;
    }
  }

  disconnect() {
    clearTimeout(this.retry);
    const socket = this.socket;
    this.detach();
    this.subscriptions.clear();
    this.lastSeqByThread.clear();
    socket?.close();
    this.setState("disconnected");
  }

  private receive(frame: JsonRpcResponse | JsonRpcNotification) {
    if (frame.jsonrpc !== "2.0") throw new Error("Invalid JSON-RPC version");
    if ("method" in frame) {
      switch (frame.method) {
        case "event.thread_event": return this.deliver(frame.params.event);
        case "event.thread": return this.deliver(frame.params);
        case "event.inbox_updated": return this.options.onInboxUpdated?.(frame.params.pending);
        case "event.permission_requested": return this.options.onPermissionRequested?.(frame.params);
      }
      return;
    }
    if (typeof frame.id !== "number") return;
    const request = this.pending.get(frame.id);
    if (!request) return;
    this.pending.delete(frame.id);
    clearTimeout(request.timer);
    if (("result" in frame) === ("error" in frame) ||
        ("error" in frame && (!Number.isSafeInteger(frame.error?.code) || typeof frame.error?.message !== "string"))) {
      request.reject(new Error("Invalid JSON-RPC response"));
    } else if (frame.error) {
      request.reject(Object.assign(new Error(frame.error.message), { code: frame.error.code, data: frame.error.data }));
    } else {
      request.resolve(frame.result);
    }
  }

  call<M extends keyof RpcMethods>(method: M, params: Params<NoInfer<M>>): Promise<RpcMethods[M]["result"]> {
    return this.request(method, params) as Promise<RpcMethods[M]["result"]>;
  }

  private async request(method: keyof RpcMethods | "thread.unsubscribe", params: unknown): Promise<JsonRpcResponse["result"]> {
    const socket = this.socket;
    if (!socket || this.status !== "connected") throw new Error("WebSocket disconnected");
    if (!Number.isSafeInteger(this.nextId)) throw new RangeError("JSON-RPC id exhausted");
    const id = this.nextId++;
    const data = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(method + " timeout"));
      }, this.options.timeoutMs ?? 30_000);
      this.pending.set(id, {
        timer, reject,
        resolve,
      });
      try {
        socket.send(data);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private deliver(event: ThreadEvent) {
    if (!Number.isSafeInteger(event.seq)) throw new Error("Invalid thread sequence");
    const sub = this.subscriptions.get(event.thread_id);
    if (!sub || event.seq <= sub.lastSeq) return;
    if (sub.buffer) {
      sub.buffer.push(event);
      return;
    }
    sub.lastSeq = event.seq;
    this.options.onThreadEvent?.(event);
  }

  threadSubscribe({ thread_id, after_seq }: ThreadSubscribeParams) {
    let sub: Subscription | undefined;
    // Give each caller its own release handle while sharing the in-flight replay.
    const acquire = async () => {
      if (!Number.isSafeInteger(after_seq) || after_seq < 0) throw new RangeError("Invalid after_seq");
      sub = this.subscriptions.get(thread_id);
      if (sub) {
        sub.listeners++;
        return sub.replay ?? [];
      }
      sub = { listeners: 1, lastSeq: this.lastSeqByThread.get(thread_id) ?? after_seq };
      this.subscriptions.set(thread_id, sub);
      return this.replay(thread_id, sub);
    };
    const unsubscribe = async () => {
      if (!sub || this.subscriptions.get(thread_id) !== sub) return;
      sub = undefined;
      await this.threadUnsubscribe(thread_id);
    };
    return Object.assign(acquire(), { unsubscribe });
  }

  async threadUnsubscribe(threadId: string) {
    const sub = this.subscriptions.get(threadId);
    if (!sub) return;
    sub.listeners--;
    if (sub.listeners > 0) return;
    this.subscriptions.delete(threadId);
    this.lastSeqByThread.set(threadId, sub.lastSeq);
    sub.buffer = undefined;
    if (this.status === "connected") {
      const result = await this.request("thread.unsubscribe", { thread_id: threadId });
      if (!result || typeof result !== "object" || Array.isArray(result) || result.unsubscribed !== true) {
        throw new Error("Invalid thread.unsubscribe response");
      }
    }
  }

  private replay(thread_id: string, sub: Subscription) {
    // Live pushes may arrive before the replay response on the same socket.
    const buffer: ThreadEvent[] = [];
    sub.buffer = buffer;
    sub.replay = this.call("thread.subscribe", { thread_id, after_seq: sub.lastSeq }).then(events => {
      if (sub.buffer !== buffer) return [];
      if (!Array.isArray(events) || events.some(e => e.thread_id !== thread_id || !Number.isSafeInteger(e.seq))) {
        throw new Error("Invalid thread replay");
      }
      sub.buffer = undefined;
      sub.replay = undefined;
      const received: ThreadEvent[] = [];
      for (const event of events.concat(buffer).sort((a, b) => a.seq - b.seq)) {
        if (event.seq <= sub.lastSeq) continue;
        this.deliver(event);
        received.push(event);
      }
      return received;
    }).catch(error => {
      if (sub.buffer === buffer) {
        sub.replay = undefined;
        if (typeof error.code === "number") {
          this.subscriptions.delete(thread_id);
        } else {
          this.socket?.close();
        }
      }
      throw error;
    });
    return sub.replay;
  }

  nodeSettingsGet(params: Params<"node.settings_get">) {
    return this.call("node.settings_get", params);
  }

  nodeSettingsPatch(params: Params<"node.settings_patch">) {
    return this.call("node.settings_patch", params);
  }

  nodeAgentsProbe(params: Params<"node.agents_probe">) {
    return this.call("node.agents_probe", params);
  }

  builtinPiProvidersGet(params: Params<"node.builtin_pi_providers_get">) {
    return this.call("node.builtin_pi_providers_get", params);
  }

  builtinPiProvidersPut(params: Params<"node.builtin_pi_providers_put">) {
    return this.call("node.builtin_pi_providers_put", params);
  }

  threadCreate(params: Params<"thread.create">) {
    return this.call("thread.create", params);
  }

  threadList(params: Params<"thread.list"> = {}) {
    return this.call("thread.list", params);
  }

  threadPrompt(params: Params<"thread.prompt">) {
    return this.call("thread.prompt", params);
  }

  threadSteer(params: Params<"thread.steer">) {
    return this.call("thread.steer", params);
  }

  threadSetModel(params: Params<"thread.set_model">) {
    return this.call("thread.set_model", params);
  }

  threadCancel(params: Params<"thread.cancel">) {
    return this.call("thread.cancel", params);
  }

  threadRollback(params: Params<"thread.rollback">) {
    return this.call("thread.rollback", params);
  }

  inboxList(params: Params<"inbox.list"> = {}) {
    return this.call("inbox.list", params);
  }

  inboxResolvePermission(params: Params<"inbox.resolve_permission">) {
    return this.call("inbox.resolve_permission", params);
  }

  workspaceDiff(params: Params<"workspace.diff">) {
    return this.call("workspace.diff", params);
  }

  workspaceSubmitReviewBatch(params: Params<"workspace.submit_review_batch">) {
    return this.call("workspace.submit_review_batch", params);
  }
}
