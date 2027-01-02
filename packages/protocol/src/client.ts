import type {
  TicketChangedNotification, BotRoutineChanged, GroupGetParams, AgentCapabilitiesRefreshResult, RoomMessage, RoomRecord, BotRecord, InboxItem, JsonRpcNotification, JsonRpcResponse, NeedsYouProposal,
  NodeQuotaSummary, OrchestratorUpdatedNotification, PermissionRequest, ProjectTakeover, PtyAttachResult, PtyDetachParams,
  PtyExitedNotification, PtyRemovedNotification, ThreadDeletedNotification, PtySessionId, PtyWriteInputResult, QueueUpdatedNotification,
  SshBootstrapProgressEvent, ThreadEvent, ThreadSubscribeParams, TurnContinuationUpdatedNotification,
} from "./generated";
import { decodePtyOutputFrame, encodePtyInputFrame } from "./binary";
import type { RpcClient, RpcMethods } from "./index";

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected";

export interface ClientOptions {
  socketFactory?: (url: string) => Pick<WebSocket, "onopen" | "onmessage" | "onclose" | "close" | "send">
    & Partial<Pick<WebSocket, "binaryType" | "readyState">>;
  timeoutMs?: number;
  onStateChange?: (state: ConnectionState) => void;
  onThreadEvent?: (event: ThreadEvent) => void;
  onInboxUpdated?: (pending: PermissionRequest[]) => void;
  onInboxItem?: (item: InboxItem) => void;
  onProposalUpdated?: (proposal: NeedsYouProposal) => void;
  onPermissionRequested?: (request: PermissionRequest) => void;
  onSshBootstrapProgress?: (event: SshBootstrapProgressEvent) => void;
  onOrchestratorUpdated?: (orchestrator: OrchestratorUpdatedNotification) => void;
  onQuotaUpdated?: (quota: NodeQuotaSummary) => void;
  onTicketUpdated?: (change: TicketChangedNotification) => void;
  onTicketResync?: () => void;
  onGroupGoalUpdated?: (change: GroupGetParams) => void;
  onBotRoutineUpdated?: (change: BotRoutineChanged) => void;
  onGroupResync?: () => void;
  onGroupUpdated?: (group: RoomRecord) => void;
  onGroupMessageReceived?: (message: RoomMessage) => void;
  onBotUpdated?: (bot: BotRecord) => void;
  onTakeoverUpdated?: (takeover: ProjectTakeover) => void;
  onQueueUpdated?: (event: QueueUpdatedNotification) => void;
  onTurnContinuationUpdated?: (event: TurnContinuationUpdatedNotification) => void;
  onCapabilitiesUpdated?: (event: AgentCapabilitiesRefreshResult) => void;
  onError?: (error: Error) => void;
}

type Params<M extends keyof RpcMethods> = RpcMethods[M]["params"];
type PtyFrame = ReturnType<typeof decodePtyOutputFrame>;
type PtyListener = { write: (data: Uint8Array) => void; attached?: (result: PtyAttachResult) => void };
type PtySubscription = {
  params: PtyDetachParams;
  listeners: Set<PtyListener>;
  offset: number;
  running?: boolean;
  buffer?: PtyFrame[];
};
type Subscription = { listeners: number; lastSeq: number; buffer?: ThreadEvent[]; replay?: Promise<ThreadEvent[]> };
type Pending = {
  replayThread?: string;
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
  private terminals = new Map<string, PtySubscription>();
  private pendingDetaches = new Map<string, Promise<void>>();
  private offsets = new Map<string, { target_node_id: string; offset: number }>();
  private removedListeners = new Set<(event: PtyRemovedNotification) => void>();
  private deletedListeners = new Set<(event: ThreadDeletedNotification) => void>();
  private exitListeners = new Set<(event: PtyExitedNotification) => void>();
  private orchestratorListeners = new Set<(orchestrator: OrchestratorUpdatedNotification) => void>();
  private quotaListeners = new Set<(quota: NodeQuotaSummary) => void>();
  private inboxItemListeners = new Set<(item: InboxItem) => void>();
  private botListeners = new Set<(bot: BotRecord) => void>();
  private takeoverListeners = new Set<(takeover: ProjectTakeover) => void>();
  private queueListeners = new Set<(event: QueueUpdatedNotification) => void>();
  private turnContinuationListeners = new Set<(event: TurnContinuationUpdatedNotification) => void>();
  private capabilitiesListeners = new Set<(event: AgentCapabilitiesRefreshResult) => void>();
  private inputErrorListeners = new Set<(ptyId: string, error: Error) => void>();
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
    socket.binaryType = "arraybuffer";
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.delay = 500;
      this.setState("connected");
      for (const sub of this.terminals.values()) {
        if (!sub.buffer) this.attachTerminal(sub);
      }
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
        if (typeof data === "string") this.receive(JSON.parse(data));
        else this.receiveOutput(decodePtyOutputFrame(data));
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
    this.pendingDetaches.clear();
    for (const sub of this.terminals.values()) {
      sub.buffer = undefined;
      sub.running = undefined;
    }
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
    this.terminals.clear();
    this.offsets.clear();
    this.exitListeners.clear();
    this.removedListeners.clear();
    this.deletedListeners.clear();
    this.orchestratorListeners.clear();
    this.quotaListeners.clear();
    this.inboxItemListeners.clear();
    this.botListeners.clear();
    this.takeoverListeners.clear();
    this.queueListeners.clear();
    this.turnContinuationListeners.clear();
    this.capabilitiesListeners.clear();
    this.inputErrorListeners.clear();
    socket?.close();
    this.setState("disconnected");
  }

  private receive(frame: JsonRpcResponse | JsonRpcNotification) {
    if (frame.jsonrpc !== "2.0") throw new Error("Invalid JSON-RPC version");
    if ("method" in frame) {
      switch (frame.method) {
        case "event.pty_exited": {
          const sub = this.terminals.get(frame.params.pty_id);
          if (frame.params.reason === "disconnected") {
            if (sub?.params.target_node_id === frame.params.origin_node_id) {
              sub.buffer = undefined;
              if (sub.running !== false) sub.running = undefined;
            }
            return;
          }
          if (sub && sub.params.target_node_id === frame.params.origin_node_id) {
            sub.running = false;
          }
          for (const notify of this.exitListeners) notify(frame.params);
          return;
        }
        case "event.pty_removed": {
          const { pty_id, origin_node_id } = frame.params;
          const sub = this.terminals.get(pty_id);
          if (sub?.params.target_node_id === origin_node_id) {
            sub.buffer = undefined;
            this.terminals.delete(pty_id);
          }
          if (this.offsets.get(pty_id)?.target_node_id === origin_node_id) this.offsets.delete(pty_id);
          for (const notify of this.removedListeners) notify(frame.params);
          return;
        }
        case "event.thread_deleted": {
          const { thread_id } = frame.params;
          if (typeof thread_id !== "string") throw new Error("Invalid deleted thread ID");
          const sub = this.subscriptions.get(thread_id);
          if (sub) sub.buffer = undefined;
          this.subscriptions.delete(thread_id);
          this.lastSeqByThread.delete(thread_id);
          // The gateway aborts the subscription even if its first page is still pending.
          for (const [id, request] of this.pending) {
            if (request.replayThread !== thread_id) continue;
            clearTimeout(request.timer);
            this.pending.delete(id);
            request.resolve([]);
          }
          for (const notify of this.deletedListeners) notify(frame.params);
          return;
        }
        case "event.thread_event": return this.deliver(frame.params.event);
        case "event.thread": return this.deliver(frame.params);
        case "event.inbox_updated": return this.options.onInboxUpdated?.(frame.params.pending);
        case "event.proposal_updated": return this.options.onProposalUpdated?.(frame.params);
        case "event.inbox_item":
          this.options.onInboxItem?.(frame.params);
          for (const notify of this.inboxItemListeners) notify(frame.params);
          return;
        case "event.permission_requested": return this.options.onPermissionRequested?.(frame.params);
        case "event.ssh_bootstrap_progress": return this.options.onSshBootstrapProgress?.(frame.params);
        case "event.orchestrator_updated":
          this.options.onOrchestratorUpdated?.(frame.params);
          for (const notify of this.orchestratorListeners) notify(frame.params);
          return;
        case "event.quota_updated":
          this.options.onQuotaUpdated?.(frame.params);
          for (const notify of this.quotaListeners) notify(frame.params);
          return;
        case "event.ticket_updated":
          this.options.onTicketUpdated?.(frame.params);
          return;
        case "event.ticket_resync":
          this.options.onTicketResync?.();
          return;
        case "event.group_goal_updated":
          this.options.onGroupGoalUpdated?.(frame.params);
          return;
        case "event.bot_routine_updated":
          this.options.onBotRoutineUpdated?.(frame.params);
          return;
        case "event.group_resync":
          this.options.onGroupResync?.();
          return;
        case "event.group_updated":
          this.options.onGroupUpdated?.(frame.params);
          return;
        case "event.group_message_received":
          this.options.onGroupMessageReceived?.(frame.params);
          return;
        case "event.bot_updated":
          this.options.onBotUpdated?.(frame.params);
          for (const notify of this.botListeners) notify(frame.params);
          return;
        case "event.takeover_updated":
          this.options.onTakeoverUpdated?.(frame.params);
          for (const notify of this.takeoverListeners) notify(frame.params);
          return;
        case "event.queue_updated":
          this.options.onQueueUpdated?.(frame.params);
          for (const notify of this.queueListeners) notify(frame.params);
          return;
        case "event.turn_continuation_updated":
          this.options.onTurnContinuationUpdated?.(frame.params);
          for (const notify of this.turnContinuationListeners) notify(frame.params);
          return;
        case "event.capabilities_updated":
          this.options.onCapabilitiesUpdated?.(frame.params);
          for (const notify of this.capabilitiesListeners) notify(frame.params);
          return;
      }
      return;
    }
    let error: Error | undefined;
    if (("result" in frame) === ("error" in frame) ||
        ("error" in frame && (!Number.isSafeInteger(frame.error?.code) || typeof frame.error?.message !== "string"))) {
      error = new Error("Invalid JSON-RPC response");
    } else if (frame.error) {
      error = Object.assign(new Error(frame.error.message), { code: frame.error.code, data: frame.error.data });
    }
    if (frame.id === null && error) {
      const data = frame.error?.data;
      if (data && typeof data === "object" && !Array.isArray(data) && data.kind === "pty_input_failed"
        && typeof data.pty_id === "string" && this.inputErrorListeners.size) {
        for (const notify of this.inputErrorListeners) notify(data.pty_id, error);
      } else {
        this.options.onError?.(error);
      }
      return;
    }
    if (typeof frame.id !== "number") return;
    const request = this.pending.get(frame.id);
    if (!request) return;
    this.pending.delete(frame.id);
    clearTimeout(request.timer);
    if (error) request.reject(error);
    else request.resolve(frame.result);
  }

  call<M extends keyof RpcMethods>(method: M, params: Params<NoInfer<M>>): Promise<RpcMethods[M]["result"]> {
    return this.request(method, params) as Promise<RpcMethods[M]["result"]>;
  }

  private async request(method: keyof RpcMethods | "thread.unsubscribe", params: unknown,
    onSuccess?: () => void): Promise<JsonRpcResponse["result"]> {
    const socket = this.socket;
    if (!socket || this.status !== "connected") throw new Error("WebSocket disconnected");
    if (!Number.isSafeInteger(this.nextId)) throw new RangeError("JSON-RPC id exhausted");
    const id = this.nextId++;
    const data = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      const defaultTimeoutMs = method === "hosts.ssh_connect_bootstrap" || method === "node.self_upgrade"
        ? 300_000
        : 30_000;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(method + " timeout"));
      }, this.options.timeoutMs ?? defaultTimeoutMs);
      this.pending.set(id, {
        timer, reject,
        replayThread: method === "thread.subscribe" ? (params as ThreadSubscribeParams).thread_id : undefined,
        resolve(value) {
          onSuccess?.();
          resolve(value);
        },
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

  ptySpawn(params: Params<"pty.spawn">) { return this.call("pty.spawn", params); }
  ptyList(params: Params<"pty.list">) { return this.call("pty.list", params); }
  ptyResize(params: Params<"pty.resize">) { return this.call("pty.resize", params); }
  ptyRemove(params: Params<"pty.remove">) { return this.call("pty.remove", params); }
  ptyKill(params: Params<"pty.kill">) { return this.call("pty.kill", params); }
  prefsUiSurfaceGet() { return this.call("prefs.ui_surface_get", {}); }
  prefsUiSurfacePut(params: Params<"prefs.ui_surface_put">) { return this.call("prefs.ui_surface_put", params); }

  async ptyWriteInputConfirmed(ptyId: PtySessionId, data: string): Promise<PtyWriteInputResult> {
    const target_node_id = this.terminals.get(ptyId)?.params.target_node_id;
    const result = await this.call("pty.write_input", { pty_id: ptyId, target_node_id, data });
    if (result?.written_bytes !== new TextEncoder().encode(data).byteLength) {
      throw new Error("Invalid PTY write acknowledgement");
    }
    return result;
  }

  ptyWriteInput(ptyId: string, data: string | Uint8Array) {
    const socket = this.socket;
    if (!socket || this.status !== "connected" || (socket.readyState !== undefined && socket.readyState !== 1)) {
      throw new Error("WebSocket disconnected");
    }
    if (!this.terminals.get(ptyId)?.running) throw new Error("PTY is not attached or has exited");
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    // The gateway accepts at most 256 KiB of PTY input per frame.
    const limit = 256 * 1024;
    for (let start = 0; start < bytes.length; start += limit) {
      socket.send(encodePtyInputFrame(ptyId, bytes.subarray(start, start + limit)));
    }
  }

  onPtyInputError(listener: (ptyId: string, error: Error) => void) {
    this.inputErrorListeners.add(listener);
    return () => { this.inputErrorListeners.delete(listener); };
  }

  onPtyRemoved(listener: (event: PtyRemovedNotification) => void) {
    this.removedListeners.add(listener);
    return () => { this.removedListeners.delete(listener); };
  }

  onThreadDeleted(listener: (event: ThreadDeletedNotification) => void) {
    this.deletedListeners.add(listener);
    return () => { this.deletedListeners.delete(listener); };
  }

  onPtyExited(listener: (event: PtyExitedNotification) => void) {
    this.exitListeners.add(listener);
    return () => { this.exitListeners.delete(listener); };
  }

  // A new screen requests 0, a retained screen resumes from the last delivered byte.
  ptyAttach({ target_node_id, pty_id, last_byte_offset }: PtyDetachParams & { last_byte_offset?: number },
    write: PtyListener["write"], attached?: PtyListener["attached"]) {
    const listener = { write, attached };
    let sub = this.terminals.get(pty_id);
    if (sub) {
      if (sub.params.target_node_id !== target_node_id) throw new Error("Conflicting PTY target");
      sub.listeners.add(listener);
      if (sub.running === undefined && !sub.buffer && this.status === "connected" && !this.pendingDetaches.has(pty_id)) {
        this.attachTerminal(sub);
      }
    } else {
      const cursor = this.offsets.get(pty_id);
      const offset = last_byte_offset ?? (cursor?.target_node_id === target_node_id ? cursor.offset : 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("Invalid PTY offset");
      sub = { params: { target_node_id, pty_id }, offset, listeners: new Set([listener]) };
      this.terminals.set(pty_id, sub);
      if (this.status === "connected" && !this.pendingDetaches.has(pty_id)) this.attachTerminal(sub);
    }
    return async () => {
      if (this.terminals.get(pty_id) !== sub || !sub.listeners.delete(listener)) return;
      if (!sub.listeners.size) await this.ptyDetach(sub.params);
    };
  }

  async ptyDetach(params: PtyDetachParams) {
    const sub = this.terminals.get(params.pty_id);
    if (sub) {
      if (sub.params.target_node_id !== params.target_node_id) throw new Error("Conflicting PTY target");
      sub.buffer = undefined;
      this.offsets.set(params.pty_id, { target_node_id: params.target_node_id, offset: sub.offset });
      this.terminals.delete(params.pty_id);
    }
    const pending = this.pendingDetaches.get(params.pty_id);
    if (pending) return pending;
    if (this.status !== "connected") return;
    const socket = this.socket;
    const detach = this.call("pty.detach", params).then(() => {
      if (this.pendingDetaches.get(params.pty_id) !== detach) return;
      this.pendingDetaches.delete(params.pty_id);
      const next = this.terminals.get(params.pty_id);
      if (next) this.attachTerminal(next);
    }, error => {
      // Without a detach acknowledgement only a fresh socket can isolate the old stream.
      if (this.socket === socket) socket?.close();
      throw error;
    });
    this.pendingDetaches.set(params.pty_id, detach);
    return detach;
  }

  private receiveOutput(frame: PtyFrame) {
    const sub = this.terminals.get(frame.ptyId);
    if (!sub || frame.endByteOffset <= sub.offset) return;
    if (sub.buffer) {
      sub.buffer.push(frame);
      return;
    }
    if (sub.running === undefined) return;
    const start = frame.endByteOffset - frame.data.length;
    const bytes = frame.data.subarray(Math.max(0, sub.offset - start));
    for (const listener of sub.listeners) listener.write(bytes);
    sub.offset = frame.endByteOffset;
  }

  private attachTerminal(sub: PtySubscription) {
    // The live stream may overlap the ring buffer snapshot on the same socket.
    const buffer: PtyFrame[] = [];
    sub.buffer = buffer;
    const { pty_id, target_node_id } = sub.params;
    const remount = this.offsets.has(pty_id);
    const request = this.request("pty.attach", { ...sub.params, last_byte_offset: sub.offset }, () => {
      // Discard old tails at the wire boundary, before binary replay can follow the reply.
      if (remount) buffer.length = 0;
    }) as Promise<PtyAttachResult>;
    request.then(result => {
      if (sub.buffer !== buffer) return;
      const endByteOffset = result.current_byte_offset;
      const data = Uint8Array.from(atob(result.snapshot_base64), c => c.charCodeAt(0));
      if (result.pty_id !== pty_id || !Number.isSafeInteger(endByteOffset) || endByteOffset < data.length) {
        throw new Error("Invalid PTY snapshot");
      }
      sub.running ??= result.running;
      for (const listener of sub.listeners) listener.attached?.(result);
      sub.buffer = undefined;
      // An empty JSON snapshot announces the offset of subsequent binary replay frames.
      if (data.length) this.receiveOutput({ ptyId: pty_id, endByteOffset, data });
      for (const frame of buffer) this.receiveOutput(frame);
      if (!result.running) {
        for (const notify of this.exitListeners) notify({ pty_id, origin_node_id: target_node_id, exit_code: result.exit_code });
      }
    }).catch(error => {
      if (sub.buffer !== buffer) return;
      sub.buffer = undefined;
      this.options.onError?.(error);
      if (typeof error.code !== "number") this.socket?.close();
    });
  }

  hostsList() { return this.call("hosts.list", {}); }
  hostsAdvertiseLinkCreate(params: Params<"hosts.advertise_link_create">) {
    return this.call("hosts.advertise_link_create", params);
  }
  hostsServerPairAdd(params: Params<"hosts.server_pair_add">) {
    return this.call("hosts.server_pair_add", params);
  }
  hostsSshScanConfig() { return this.call("hosts.ssh_scan_config", {}); }
  hostsSshTargetUpsert(params: Params<"hosts.ssh_target_upsert">) {
    return this.call("hosts.ssh_target_upsert", params);
  }
  hostsSshTargetDismiss(params: Params<"hosts.ssh_target_dismiss">) {
    return this.call("hosts.ssh_target_dismiss", params);
  }
  hostsSshTargetRestore(params: Params<"hosts.ssh_target_restore">) {
    return this.call("hosts.ssh_target_restore", params);
  }
  hostsSshTransportSet(params: Params<"hosts.ssh_transport_set">) {
    return this.call("hosts.ssh_transport_set", params);
  }
  hostsRelayConfigure(params: Params<"hosts.relay_configure">) {
    return this.call("hosts.relay_configure", params);
  }
  hostsRelayInvite() { return this.call("hosts.relay_invite", {}); }
  hostsRelayPair(params: Params<"hosts.relay_pair">) {
    return this.call("hosts.relay_pair", params);
  }
  hostsRelayRevoke(params: Params<"hosts.relay_revoke">) {
    return this.call("hosts.relay_revoke", params);
  }
  hostsSshConnectBootstrap(params: Params<"hosts.ssh_connect_bootstrap">) {
    return this.call("hosts.ssh_connect_bootstrap", params);
  }
  meshSyncWorkspace(params: Params<"mesh.sync_workspace">) {
    return this.call("mesh.sync_workspace", params);
  }
  meshPushArtifact(params: Params<"mesh.push_artifact">) { return this.call("mesh.push_artifact", params); }
  meshListArtifacts(params: Params<"mesh.list_artifacts">) { return this.call("mesh.list_artifacts", params); }

  nodeSkillsStatus(params: Params<"node.skills_status"> = {}) {
    return this.call("node.skills_status", params);
  }

  nodeSkillsInstall(params: Params<"node.skills_install"> = {}) {
    return this.call("node.skills_install", params);
  }

  nodeSkillsUninstall(params: Params<"node.skills_uninstall"> = {}) {
    return this.call("node.skills_uninstall", params);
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

  nodeSelfUpgrade(params: Params<"node.self_upgrade">) {
    return this.call("node.self_upgrade", params);
  }

  observabilityTraceWaterfall(params: Params<"observability.trace_waterfall">) {
    return this.call("observability.trace_waterfall", params);
  }

  observabilityMeshDashboard(params: Params<"observability.mesh_dashboard"> = {}) {
    return this.call("observability.mesh_dashboard", params);
  }

  onOrchestratorUpdated(listener: (orchestrator: OrchestratorUpdatedNotification) => void) {
    this.orchestratorListeners.add(listener);
    return () => { this.orchestratorListeners.delete(listener); };
  }
  onQuotaUpdated(listener: (quota: NodeQuotaSummary) => void) {
    this.quotaListeners.add(listener);
    return () => { this.quotaListeners.delete(listener); };
  }

  onInboxItem(listener: (item: InboxItem) => void) {
    this.inboxItemListeners.add(listener);
    return () => { this.inboxItemListeners.delete(listener); };
  }

  onBotUpdated(listener: (bot: BotRecord) => void) {
    this.botListeners.add(listener);
    return () => { this.botListeners.delete(listener); };
  }

  onTakeoverUpdated(listener: (takeover: ProjectTakeover) => void) {
    this.takeoverListeners.add(listener);
    return () => { this.takeoverListeners.delete(listener); };
  }

  onQueueUpdated(listener: (event: QueueUpdatedNotification) => void) {
    this.queueListeners.add(listener);
    return () => { this.queueListeners.delete(listener); };
  }

  onTurnContinuationUpdated(listener: (event: TurnContinuationUpdatedNotification) => void) {
    this.turnContinuationListeners.add(listener);
    return () => { this.turnContinuationListeners.delete(listener); };
  }

  onCapabilitiesUpdated(listener: (event: AgentCapabilitiesRefreshResult) => void) {
    this.capabilitiesListeners.add(listener);
    return () => { this.capabilitiesListeners.delete(listener); };
  }

  projectList(params: Params<"project.list"> = {}) {
    return this.call("project.list", params);
  }

  projectGet(params: Params<"project.get">) {
    return this.call("project.get", params);
  }

  projectUpsert(params: Params<"project.upsert">) {
    return this.call("project.upsert", params);
  }

  projectDelete(params: Params<"project.delete">) {
    return this.call("project.delete", params);
  }

  mountList(params: Params<"mount.list"> = {}) {
    return this.call("mount.list", params);
  }

  mountUpsert(params: Params<"mount.upsert">) {
    return this.call("mount.upsert", params);
  }

  mountDelete(params: Params<"mount.delete">) {
    return this.call("mount.delete", params);
  }

  mountLeaseAcquire(params: Params<"mount.lease_acquire">) {
    return this.call("mount.lease_acquire", params);
  }

  mountLeaseRenew(params: Params<"mount.lease_renew">) {
    return this.call("mount.lease_renew", params);
  }

  mountLeaseRelease(params: Params<"mount.lease_release">) {
    return this.call("mount.lease_release", params);
  }

  mountLeaseVerify(params: Params<"mount.lease_verify">) {
    return this.call("mount.lease_verify", params);
  }

  groupList(params: Params<"group.list"> = {}) {
    return this.call("group.list", params);
  }

  ticketList(params: Params<"ticket.list">) {
    return this.call("ticket.list", params);
  }

  ticketGet(params: Params<"ticket.get">) {
    return this.call("ticket.get", params);
  }

  ticketEvents(params: Params<"ticket.events">) {
    return this.call("ticket.events", params);
  }

  ticketSyncSince(params: Params<"ticket.sync_since">) {
    return this.call("ticket.sync_since", params);
  }

  ticketCreate(params: Params<"ticket.create">) {
    return this.call("ticket.create", params);
  }

  ticketUpdate(params: Params<"ticket.update">) {
    return this.call("ticket.update", params);
  }

  ticketAssign(params: Params<"ticket.assign">) {
    return this.call("ticket.assign", params);
  }

  ticketClaim(params: Params<"ticket.claim">) {
    return this.call("ticket.claim", params);
  }

  ticketStart(params: Params<"ticket.start">) {
    return this.call("ticket.start", params);
  }

  ticketComment(params: Params<"ticket.comment">) {
    return this.call("ticket.comment", params);
  }

  ticketBlock(params: Params<"ticket.block">) {
    return this.call("ticket.block", params);
  }

  ticketSubmitReview(params: Params<"ticket.submit_review">) {
    return this.call("ticket.submit_review", params);
  }

  ticketReview(params: Params<"ticket.review">) {
    return this.call("ticket.review", params);
  }

  ticketTransfer(params: Params<"ticket.transfer">) {
    return this.call("ticket.transfer", params);
  }

  ticketClose(params: Params<"ticket.close">) {
    return this.call("ticket.close", params);
  }

  ticketReopen(params: Params<"ticket.reopen">) {
    return this.call("ticket.reopen", params);
  }

  ticketCancel(params: Params<"ticket.cancel">) {
    return this.call("ticket.cancel", params);
  }

  ticketHoldSet(params: Params<"ticket.hold_set">) {
    return this.call("ticket.hold_set", params);
  }

  groupGoalGet(params: Params<"group.goal_get">) {
    return this.call("group.goal_get", params);
  }

  groupGoalSet(params: Params<"group.goal_set">) {
    return this.call("group.goal_set", params);
  }

  groupGoalClear(params: Params<"group.goal_clear">) {
    return this.call("group.goal_clear", params);
  }

  groupTaskList(params: Params<"group.task_list">) {
    return this.call("group.task_list", params);
  }

  groupTaskAdd(params: Params<"group.task_add">) {
    return this.call("group.task_add", params);
  }

  groupTaskAssign(params: Params<"group.task_assign">) {
    return this.call("group.task_assign", params);
  }

  groupTaskUpdate(params: Params<"group.task_update">) {
    return this.call("group.task_update", params);
  }

  groupTaskCancel(params: Params<"group.task_cancel">) {
    return this.call("group.task_cancel", params);
  }

  botRoutineList(params: Params<"bot.routine_list">) {
    return this.call("bot.routine_list", params);
  }

  botRoutineGet(params: Params<"bot.routine_get">) {
    return this.call("bot.routine_get", params);
  }

  botRoutineCreate(params: Params<"bot.routine_create">) {
    return this.call("bot.routine_create", params);
  }

  botRoutineUpdate(params: Params<"bot.routine_update">) {
    return this.call("bot.routine_update", params);
  }

  botRoutinePause(params: Params<"bot.routine_pause">) {
    return this.call("bot.routine_pause", params);
  }

  botRoutineResume(params: Params<"bot.routine_resume">) {
    return this.call("bot.routine_resume", params);
  }

  botRoutineRun(params: Params<"bot.routine_run">) {
    return this.call("bot.routine_run", params);
  }

  botRoutineDelete(params: Params<"bot.routine_delete">) {
    return this.call("bot.routine_delete", params);
  }

  groupGet(params: Params<"group.get">) {
    return this.call("group.get", params);
  }

  groupCreate(params: Params<"group.create">) {
    return this.call("group.create", params);
  }

  groupUpdate(params: Params<"group.update">) {
    return this.call("group.update", params);
  }

  groupDelete(params: Params<"group.delete">) {
    return this.call("group.delete", params);
  }

  groupAddMember(params: Params<"group.add_member">) {
    return this.call("group.add_member", params);
  }

  groupRemoveMember(params: Params<"group.remove_member">) {
    return this.call("group.remove_member", params);
  }

  groupSetMemberMuted(params: Params<"group.set_member_muted">) {
    return this.call("group.set_member_muted", params);
  }

  groupPostMessage(params: Params<"group.post_message">) {
    return this.call("group.post_message", params);
  }

  groupListMessages(params: Params<"group.list_messages">) {
    return this.call("group.list_messages", params);
  }

  groupSyncSince(params: Params<"group.sync_since">) {
    return this.call("group.sync_since", params);
  }

  botCreate(params: Params<"bot.create">) {
    return this.call("bot.create", params);
  }

  botUpdate(params: Params<"bot.update">) {
    return this.call("bot.update", params);
  }

  botSend(params: Params<"bot.send">) {
    return this.call("bot.send", params);
  }

  botMemorySearch(params: Params<"bot.memory_search">) {
    return this.call("bot.memory_search", params);
  }

  botMemoryForget(params: Params<"bot.memory_forget">) {
    return this.call("bot.memory_forget", params);
  }

  botList(params: Params<"bot.list"> = {}) {
    return this.call("bot.list", params);
  }

  botGet(params: Params<"bot.get">) {
    return this.call("bot.get", params);
  }

  botUpsert(params: Params<"bot.upsert">) {
    return this.call("bot.upsert", params);
  }

  botDelete(params: Params<"bot.delete">) {
    return this.call("bot.delete", params);
  }

  botWorkerRunsList(params: Params<"bot.worker_runs_list">) {
    return this.call("bot.worker_runs_list", params);
  }

  botMindListFiles(params: Params<"bot.mind_list_files">) {
    return this.call("bot.mind_list_files", params);
  }

  botMindTopicGet(params: Params<"bot.mind_topic_get">) {
    return this.call("bot.mind_topic_get", params);
  }

  botMindGet(params: Params<"bot.mind_get">) {
    return this.call("bot.mind_get", params);
  }

  botMindPut(params: Params<"bot.mind_put">) {
    return this.call("bot.mind_put", params);
  }

  botWake(params: Params<"bot.wake">) {
    return this.call("bot.wake", params);
  }

  botSleep(params: Params<"bot.sleep">) {
    return this.call("bot.sleep", params);
  }

  botBindingList(params: Params<"bot.binding_list">) {
    return this.call("bot.binding_list", params);
  }

  botBindingUpsert(params: Params<"bot.binding_upsert">) {
    return this.call("bot.binding_upsert", params);
  }

  botBindingDelete(params: Params<"bot.binding_delete">) {
    return this.call("bot.binding_delete", params);
  }

  takeoverList(params: Params<"takeover.list"> = {}) {
    return this.call("takeover.list", params);
  }

  takeoverBind(params: Params<"takeover.bind">) {
    return this.call("takeover.bind", params);
  }

  takeoverUnbind(params: Params<"takeover.unbind">) {
    return this.call("takeover.unbind", params);
  }

  profileList(params: Params<"profile.list"> = {}) {
    return this.call("profile.list", params);
  }

  profileUpsert(params: Params<"profile.upsert">) {
    return this.call("profile.upsert", params);
  }

  profileDelete(params: Params<"profile.delete">) {
    return this.call("profile.delete", params);
  }

  quotaStatusGet(params: Params<"quota.status_get"> = {}) {
    return this.call("quota.status_get", params);
  }

  quotaCooldownClear(params: Params<"quota.cooldown_clear">) {
    return this.call("quota.cooldown_clear", params);
  }

  ptyExportExcerpt(params: Params<"pty.export_excerpt">) {
    return this.call("pty.export_excerpt", params);
  }

  workspaceHandoff(params: Params<"workspace.handoff">) {
    return this.call("workspace.handoff", params);
  }

  orchestratorGateResolve(params: Params<"orchestrator.gate_resolve">) {
    return this.call("orchestrator.gate_resolve", params);
  }

  orchestratorTaskCancel(params: Params<"orchestrator.task_cancel">) {
    return this.call("orchestrator.task_cancel", params);
  }

  orchestratorHoldSet(params: Params<"orchestrator.hold_set">) {
    return this.call("orchestrator.hold_set", params);
  }

  orchestratorTasksList(params: Params<"orchestrator.tasks_list">) {
    return this.call("orchestrator.tasks_list", params);
  }

  threadHandoff(params: Params<"thread.handoff">) {
    return this.call("thread.handoff", params);
  }

  threadCreate(params: Params<"thread.create"> & { workspace_path?: string }) {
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

  threadDelete(params: Params<"thread.delete">) { return this.call("thread.delete", params); }
  threadCancel(params: Params<"thread.cancel">) {
    return this.call("thread.cancel", params);
  }

  threadRollback(params: Params<"thread.rollback">) {
    return this.call("thread.rollback", params);
  }

  inboxList(params: Params<"inbox.list"> = {}) {
    return this.call("inbox.list", params);
  }

  inboxListProposals(params: Params<"inbox.list_proposals"> = {}) {
    return this.call("inbox.list_proposals", params);
  }

  inboxResolveProposal(params: Params<"inbox.resolve_proposal">) {
    return this.call("inbox.resolve_proposal", params);
  }

  inboxResolvePermission(params: Params<"inbox.resolve_permission">) {
    return this.call("inbox.resolve_permission", params);
  }

  workspaceInspectCandidate(params: Params<"workspace.inspect_candidate">) {
    return this.call("workspace.inspect_candidate", params);
  }

  workspaceListDir(params: Params<"workspace.list_dir">) {
    return this.call("workspace.list_dir", params);
  }

  workspaceReadFile(params: Params<"workspace.read_file">) {
    return this.call("workspace.read_file", params);
  }

  workspaceDiff(params: Params<"workspace.diff">) {
    return this.call("workspace.diff", params);
  }

  workspaceSubmitReviewBatch(params: Params<"workspace.submit_review_batch">) {
    return this.call("workspace.submit_review_batch", params);
  }

  threadQueueList(params: Params<"thread.queue_list">) {
    return this.call("thread.queue_list", params);
  }

  threadQueueEnqueue(params: Params<"thread.queue_enqueue">) {
    return this.call("thread.queue_enqueue", params);
  }

  threadQueueEdit(params: Params<"thread.queue_edit">) {
    return this.call("thread.queue_edit", params);
  }

  threadQueueRemove(params: Params<"thread.queue_remove">) {
    return this.call("thread.queue_remove", params);
  }

  turnContinuationList(params: Params<"turn.continuation_list"> = {}) {
    return this.call("turn.continuation_list", params);
  }

  turnContinuationCancel(params: Params<"turn.continuation_cancel">) {
    return this.call("turn.continuation_cancel", params);
  }

  agentCapabilitiesRefresh(params: Params<"agent.capabilities_refresh"> = { force: false }) {
    return this.call("agent.capabilities_refresh", params);
  }

  botMindHistory(params: Params<"bot.mind_history">) {
    return this.call("bot.mind_history", params);
  }

  botMindRollback(params: Params<"bot.mind_rollback">) {
    return this.call("bot.mind_rollback", params);
  }
}
