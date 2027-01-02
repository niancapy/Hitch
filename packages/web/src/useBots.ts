import { useEffect, useRef, useState } from "react";
import type { BotDetails, BotRecord, HitchRpcClient, HostsListResult } from "@hitch/protocol";

export function hostOnline(hosts: HostsListResult | undefined, id: string) {
  return hosts?.local_node_id === id || !!hosts?.servers.some(s => s.node_id === id && s.online)
    || !!hosts?.ssh_targets.some(t => t.bound_node_id === id && t.connection_state.status === "connected");
}

export function useBots(client: HitchRpcClient, enabled: boolean, ready: boolean,
  refreshHosts: () => Promise<HostsListResult | null>, latestHosts: () => HostsListResult | undefined) {
  const [bots, setBots] = useState<BotDetails[]>([]);
  const [unconfirmed, setUnconfirmed] = useState(new Set<string>());
  const current = useRef({ bots, ready, unconfirmed });
  current.current = { bots, ready, unconfirmed };
  const [botsError, setBotsError] = useState("");
  const version = useRef(0);
  const deleted = useRef(new Set<string>());

  function applyBot(bot: BotDetails | BotRecord) {
    if (bot.deleted) deleted.current.add(bot.bot_id);
    else if (deleted.current.has(bot.bot_id)) return;
    version.current++;
    setBots(rows => {
      const old = rows.find(row => row.bot_id === bot.bot_id);
      if (bot.deleted) return rows.filter(row => row.bot_id !== bot.bot_id);
      if (old && old.last_hlc_key > bot.last_hlc_key) return rows;
      if (!old) return "slug" in bot ? [...rows, bot] : rows;
      return rows.map(row => row === old ? { ...old, ...bot } : row);
    });
  }

  async function refreshBots(checkHosts = false) {
    if (!ready || client.state !== "connected") return;
    const ticket = ++version.current;
    try {
      const [rows] = await Promise.all([client.botList(), checkHosts && refreshHosts()]);
      if (ticket !== version.current) return;
      const hosts = latestHosts();
      // A timed-out peer is omitted from the aggregate even when hosts.list still says online.
      const known = new Set(rows.map(row => row.host_node_id));
      const missing = new Set(current.current.bots.map(bot => bot.host_node_id)
        .filter(id => id !== hosts?.local_node_id && !known.has(id)));
      const unavailable = new Set<string>();
      const confirmed = await Promise.all(Array.from(missing, async id => {
        if (hostOnline(hosts, id)) {
          try {
            return await client.botList({ target_node_id: id });
          } catch {
            // Keep local drafts until the owner confirms whether the Bot was removed.
          }
        }
        unavailable.add(id);
        return [];
      }));
      if (ticket !== version.current) return;
      setUnconfirmed(unavailable);
      const visible = rows.concat(...confirmed).filter(bot => !bot.deleted && !deleted.current.has(bot.bot_id));
      setBots(previous => {
        const merged = new Map(visible.map(bot => [bot.bot_id, bot]));
        for (const bot of previous) {
          const row = merged.get(bot.bot_id);
          if (row ? row.last_hlc_key < bot.last_hlc_key : unavailable.has(bot.host_node_id)) {
            merged.set(bot.bot_id, bot);
          }
        }
        return Array.from(merged.values());
      });
      setBotsError("");
    } catch (error) {
      if (ticket === version.current) setBotsError(String(error));
    }
  }

  useEffect(() => {
    if (!enabled) {
      deleted.current.clear();
      setUnconfirmed(new Set());
      setBots([]);
      setBotsError("");
    }
    if (!ready) return;
    void refreshBots();
    const unsubscribe = client.onBotUpdated(bot => {
      applyBot(bot);
      // Pushes omit slug, description and engine defaults.
      void refreshBots();
    });
    const refresh = () => { if (!document.hidden) void refreshBots(true); };
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    return () => {
      version.current++;
      unsubscribe();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [client, enabled, ready]);

  async function requireHost(id: string) {
    const available = () => current.current.ready && client.state === "connected" && !current.current.unconfirmed.has(id);
    if (!available()) throw new Error("宿主状态未确认，请刷新 Bots 后重试。");
    if (id === latestHosts()?.local_node_id) return;
    const confirmed = await refreshHosts();
    if (!available() || !confirmed || !hostOnline(confirmed, id)) throw new Error("宿主设备离线或状态未确认，请刷新后重试。");
  }

  return { bots, botsError, unconfirmed, botsEnabled: enabled, botsReady: ready, applyBot, refreshBots, requireHost };
}
