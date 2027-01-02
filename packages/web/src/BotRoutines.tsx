import { useId, useState } from "react";
import type { BotDetails, BotRoutine, BotRoutineActionParams, ScheduleKind } from "@hitch/protocol";
import { Button, Input, Textarea } from "@hitch/ui-core";
import type { Gateway } from "./Bots";
import { usePlanning } from "./Planning";
import { requestId } from "./uuid";

const hints = { at: "未来 UTC 毫秒时间戳", every: "间隔秒数（正整数）", cron: "五字段，如 0 9 * * MON-FRI" };
const policies = { skip: "跳过漏跑", coalesce_latest: "合并补跑最近一次" };
const results: Record<string, string> = {
  claimed: "已认领", running: "运行中", failed: "失败", completed: "已完成", cancelled: "已取消", unknown: "结果未知",
};

function scheduled(row: BotRoutine) {
  return row.enabled && !row.paused;
}

function time(ms: number | null) {
  return ms === null ? "—" : new Date(ms).toLocaleString();
}

export function BotRoutines({ gateway, bot, online, runs, onManage }: {
  onManage?: () => void;
  gateway: Gateway; bot: BotDetails; online: boolean; runs: Map<string, BotRoutineActionParams>;
}) {
  const { client } = gateway;
  const { bot_id: id, host_node_id } = bot;
  const scheduleHint = useId();
  const [editing, setEditing] = useState<BotRoutine | "new">();
  const [kind, setKind] = useState<ScheduleKind>("every");
  const [deleting, setDeleting] = useState<BotRoutine>();
  const [notice, setNotice] = useState("");
  const [limit, setLimit] = useState(30);
  const { data, disabled, busy, saving, write, feedback, idFor, reload } = usePlanning(gateway, online, bot, async () => {
    const rows = await client.botRoutineList({ bot: id });
    if (rows.some(row => row.bot_id !== id || row.host_node_id !== host_node_id)) throw new Error("例程归属不匹配");
    return rows;
  });
  if (onManage) return <div className="inspector-card">
    <button className="inspector-row" type="button" onClick={onManage}>管理例程
      <span>{data && data.filter(scheduled).length + " / " + data.length + " 已启用"} ›</span>
    </button>
    {data?.slice(0, 3).map(row => <div className="inspector-row" key={row.routine_id}>
      <span className="truncate">{row.name}</span><small>{scheduled(row) ? row.schedule_expr : "已暂停"}</small>
    </div>)}
    {feedback(() => {})}
  </div>;
  const initial = editing === "new" ? undefined : editing;
  const original = initial ?? deleting;
  const stale = original && data?.find(r => r.routine_id === original.routine_id)?.revision !== original.revision;
  const locked = disabled || !!stale;
  const reset = () => { setEditing(undefined); setDeleting(undefined); setNotice(""); };
  const params = (row: BotRoutine) => ({
    bot: id, routine_id: row.routine_id, expected_revision: row.revision, request_id: requestId(),
  });

  function save(form: HTMLFormElement) {
    if (locked) return;
    const input = new FormData(form);
    const name = String(input.get("name")).trim();
    const prompt = String(input.get("prompt"));
    const schedule_expr = String(input.get("expr")).trim();
    const timezone = String(input.get("timezone")).trim();
    const missed_policy = input.get("policy") === "skip" ? "skip" : "coalesce_latest";
    if (initial) {
      // Resubmitting an unchanged schedule resets its next occurrence on the host.
      const enabled = input.has("enabled");
      const patch = {
        bot: id, routine_id: initial.routine_id, expected_revision: initial.revision,
        name: name === initial.name ? undefined : name, prompt: prompt === initial.prompt ? undefined : prompt,
        schedule_kind: kind === initial.schedule_kind ? undefined : kind,
        schedule_expr: schedule_expr === initial.schedule_expr ? undefined : schedule_expr,
        timezone: timezone === initial.timezone ? undefined : timezone,
        missed_policy: missed_policy === initial.missed_policy ? undefined : missed_policy,
        enabled: enabled === initial.enabled ? undefined : enabled,
      } as const;
      void write(() => client.botRoutineUpdate({ ...patch, request_id: idFor(patch) }), reset);
    } else {
      const create = { bot: id, name, prompt, schedule_kind: kind, schedule_expr, timezone, missed_policy } as const;
      void write(() => client.botRoutineCreate({ ...create, request_id: idFor(create) }), reset);
    }
  }

  function run(row: BotRoutine, pending?: BotRoutineActionParams) {
    const attempt = pending ?? params(row);
    setNotice("");
    void write(async () => {
      const key = id + "/" + row.routine_id;
      runs.set(key, attempt);
      try {
        const result = await client.botRoutineRun(attempt);
        if (!result.accepted || result.bot_id !== id || result.host_node_id !== host_node_id)
          throw new Error("宿主未确认本次运行，请用原请求重试。");
        if (runs.get(key) === attempt) runs.delete(key);
      } catch (cause) {
        // A rejected replay cannot rule out execution of the original request.
        const rpc = cause as { code: number; data?: { recorded?: boolean } };
        const rejected = !pending && [409, 403, 404, -32602].includes(rpc?.code);
        if ((rpc?.data?.recorded || rejected) && runs.get(key) === attempt) runs.delete(key);
        throw cause;
      }
    }, () => setNotice(row.name + " 已受理，请查看执行结果。"), pending ? "retry" : "run");
  }

  return <>
    {feedback(reset, stale)}
    {notice && <p role="status">{notice}</p>}
    {editing ? <form className="bot-form" onSubmit={e => { e.preventDefault(); save(e.currentTarget); }}>
      <h3>{initial ? "编辑例程" : "新建例程"}</h3>
      <fieldset disabled={saving}>
        <label className="col-span-full">名称<Input name="name" required pattern=".*\S.*" defaultValue={initial?.name} /></label>
        <label>周期<select value={kind} onChange={e => setKind(e.target.value as ScheduleKind)}>
          <option value="at">指定时刻 · at</option>
          <option value="every">固定间隔 · every</option>
          <option value="cron">定时 · cron</option>
        </select></label>
        <label>表达式<Input required name="expr" defaultValue={initial?.schedule_expr} aria-describedby={scheduleHint} /></label>
        <small className="col-span-full" id={scheduleHint}>{hints[kind]}，时区支持 UTC、Z 或 ±HH:MM（最大 ±14:00）。</small>
        <label>时区<Input required name="timezone" defaultValue={initial?.timezone ?? "UTC"} /></label>
        <label>漏跑策略<select name="policy" defaultValue={initial?.missed_policy ?? "skip"}>
          {Object.entries(policies).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label className="col-span-full">提示词<Textarea required name="prompt" rows={6} defaultValue={initial?.prompt} /></label>
        {initial && <label className="row"><input type="checkbox" name="enabled" defaultChecked={initial.enabled} />启用</label>}
      </fieldset>
      <div className="row justify-end">
        <Button disabled={saving} onClick={reset}>返回</Button>
        <Button type="submit" className="primary" disabled={locked}>{initial ? "保存例程" : "创建例程"}</Button>
      </div>
    </form> : <>
      <div className="row"><small className="grow">触发时间按本机时区显示</small>
        <Button disabled={locked || !!deleting} onClick={() => { setKind("every"); setEditing("new"); setNotice(""); }}>新建例程</Button>
      </div>
      {bot.sleep_status === "sleeping" && <p>Bot 已休眠，唤醒后可运行例程。</p>}
      <div className="planning-list" role="region" aria-label="定时例程">
        {data?.slice(0, limit).map(row => {
          const blocked = locked || !!deleting;
          const key = id + "/" + row.routine_id;
          const pending = runs.get(key);
          return <article key={row.routine_id} aria-label={row.name}>
            <div className="row"><strong className="grow">{row.name}</strong>
              <small>{row.enabled ? "已启用" : "已停用"}{row.paused && " · 已暂停"}</small>
            </div>
            <p>{row.schedule_kind} · {row.schedule_expr}{row.schedule_kind === "every" && " 秒"} · {row.timezone} · {policies[row.missed_policy]}</p>
            <small>下次 · {time(row.next_run_at_utc_ms)}</small>
            <small>上次 · {time(row.last_run_at_utc_ms)} {row.last_status && (results[row.last_status] ?? row.last_status)}</small>
            {row.last_error && <p>{row.last_error}</p>}
            {pending && <small>上次请求未确认，重试将使用同一请求 ID。放弃前请核对上次执行结果。</small>}
            {deleting?.routine_id === row.routine_id ? <div className="row flex-wrap">
              删除此例程？
              <Button disabled={saving} onClick={reset}>返回</Button>
              <Button disabled={locked} className="danger" onClick={() => write(() => client.botRoutineDelete(params(deleting)),
                () => { runs.delete(key); reset(); })}>确认删除</Button>
            </div> : <div className="row flex-wrap">
              <Button disabled={blocked} onClick={() => { setKind(row.schedule_kind); setEditing(row); setNotice(""); }}>编辑例程</Button>
              <Button disabled={blocked || !row.enabled} onClick={() => write(() => row.paused
                ? client.botRoutineResume(params(row)) : client.botRoutinePause(params(row)), reset)}>{row.paused ? "恢复" : "暂停"}</Button>
              <Button disabled={blocked || !scheduled(row) || bot.sleep_status === "sleeping" || !bot.home_thread_id}
                onClick={() => run(row, pending)}>{pending ? "重试运行" : "立即运行"}</Button>
              {pending && <Button disabled={busy || !!deleting} onClick={() => {
                if (runs.get(key) === pending) runs.delete(key);
                void reload();
              }}>放弃重试</Button>}
              <Button disabled={blocked} onClick={() => { setDeleting(row); setNotice(""); }}>删除例程</Button>
            </div>}
          </article>;
        })}
        {data && data.length > limit && <Button onClick={() => setLimit(limit + 30)}>加载更多例程</Button>}
        {data?.length === 0 && <small>还没有例程</small>}
      </div>
    </>}
  </>;
}
