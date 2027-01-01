import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { BotDetails, GroupGetParams } from "@hitch/protocol";
import { Button, Sheet } from "@hitch/ui-core";
import type { Gateway } from "./Bots";
import { requestId } from "./uuid";

export function PlanningButton({ label, name, children }: { label: string; name: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open) trigger.current?.focus();
  }, [open]);
  return <>
    <Button aria-haspopup="dialog" onClick={event => { trigger.current = event.currentTarget; setOpen(true); }}>{label}</Button>
    {open && <Sheet side="right" title={label + " · " + name} open onOpenChange={setOpen}>
      <div className="room-drawer planning">{children}</div>
    </Sheet>}
  </>;
}

function failure(cause: unknown) {
  const code = (cause as { code?: number })?.code;
  if (code === 403) return "无权访问或操作，请核对权限。";
  if (code === 404) return "记录已删除或宿主离线，请重新加载。";
  if (code === 408) return "宿主离线或响应超时，请核对当前状态 · " + String(cause);
  if (code === -32004) return "宿主已关闭 Bot 功能。";
  return String(cause);
}

export function usePlanning<T>(gateway: Gateway, online: boolean, target: GroupGetParams | BotDetails,
  read: () => Promise<T>) {
  const { client, botsReady, planningEvents, reconnectEpoch } = gateway;
  const ready = botsReady && online;
  const group = "group_id" in target ? target.group_id : undefined;
  const bot = "bot_id" in target ? target.bot_id : undefined;
  const host = "host_node_id" in target ? target.host_node_id : undefined;
  const [data, setData] = useState<T>();
  const [readError, setReadError] = useState("");
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const version = useRef(0);
  const session = useRef(0);
  const attempt = useRef<{ key: string; id: string } | undefined>(undefined);

  async function refresh() {
    const ticket = ++version.current;
    setLoading(true);
    try {
      const result = await read();
      if (ticket !== version.current) return false;
      setData(result);
      setReadError("");
      return true;
    } catch (cause) {
      if (ticket === version.current) setReadError(failure(cause));
      return false;
    } finally {
      if (ticket === version.current) setLoading(false);
    }
  }

  useLayoutEffect(() => {
    if (!ready) return;
    planningEvents.current = {
      onGroupGoalUpdated: change => { if (group && change.group_id === group) void refresh(); },
      onBotRoutineUpdated: change => { if (bot && change.bot_id === bot) void refresh(); },
      onGroupResync: refresh,
    };
    void refresh();
    return () => {
      session.current++;
      setSaving(false);
      version.current++;
      planningEvents.current = {};
    };
  }, [client, ready, reconnectEpoch, group, bot, host, planningEvents]);

  const busy = !ready || loading || saving;
  const disabled = busy || !data || !!readError || conflict;

  // An unchanged draft after a lost receipt must replay the same request, especially on create.
  function idFor(params: object) {
    const key = JSON.stringify(params);
    if (attempt.current?.key !== key) attempt.current = { key, id: requestId() };
    return attempt.current.id;
  }

  async function write(action: () => Promise<unknown>, done?: () => void, mode: "edit" | "run" | "retry" = "edit") {
    if (disabled || client.state !== "connected") return;
    const current = session.current;
    const snapshot = version.current;
    setSaving(true);
    setError("");
    try {
      if (host) await gateway.requireHost(host);
      if (current !== session.current) return;
      if (snapshot !== version.current) throw new Error("例程列表已刷新，请核对后重试。");
      await action();
      if (current !== session.current) return;
      attempt.current = undefined;
      done?.();
      await refresh();
    } catch (cause) {
      if (current !== session.current) return;
      const rpc = cause as { code?: number; data?: { recorded?: boolean } };
      const code = rpc?.code;
      if (code === 409 && mode === "edit") setConflict(true);
      else if (code === 409 && !rpc.data?.recorded) {
        setError(mode === "run" ? "例程版本已变化，请核对后再运行。" : "上次运行仍未确认，请核对执行结果。");
        await refresh();
      } else if (code === 403 || code === 404 || code === 408 || code === -32004) {
        version.current++;
        setLoading(false);
        setReadError(failure(cause));
      } else setError(failure(cause));
    } finally {
      if (current === session.current) setSaving(false);
    }
  }

  async function reload() {
    if (busy || !await refresh()) return false;
    setError("");
    return true;
  }

  function feedback(reset: () => void, stale = false) {
    const changed = conflict || stale;
    const message = !ready ? "设备离线或状态未确认，暂时无法读写。" :
      readError || (changed ? "版本冲突或请求冲突。重新加载会放弃当前修改。" : error);
    return <>
      {loading && ready && <p role="status">读取中…</p>}
      {message && <div role="alert" className="row flex-wrap">{message}
        {ready ? <Button disabled={busy} onClick={async () => {
          if (await reload() && !readError && changed) {
            reset();
            setConflict(false);
          }
        }}>重新加载</Button> : host && botsReady && <Button onClick={() => gateway.refreshBots(true)}>刷新设备</Button>}
      </div>}
    </>;
  }
  return { data, disabled, busy, saving, write, feedback, idFor, reload };
}
