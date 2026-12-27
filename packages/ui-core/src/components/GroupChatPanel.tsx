import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  IconBellOff,
  IconBots,
  IconCheck,
  IconClose,
  IconLayers,
  IconMessages,
  IconPlus,
  IconSend,
  IconServer,
  IconUserCheck,
} from "../icons";
import { Button, Input, Textarea } from "../primitives";

export type GroupMemberKind = "human" | "bot";

export type GroupMember = {
  group_id?: string;
  member_kind: GroupMemberKind | string;
  member_id: string;
  display_name?: string | null;
  bot_host_node_id?: string | null;
  muted?: boolean;
  joined_at_ms?: number;
};

export type GroupSummary = {
  group_id: string;
  name: string;
  description?: string | null;
  created_at_ms?: number;
  members?: GroupMember[];
  unread_count?: number;
};

export type GroupMessageSenderKind = "human" | "bot" | "system";

export type GroupMessage = {
  message_id: string;
  group_id: string;
  sender_kind: GroupMessageSenderKind | string;
  sender_id: string;
  sender_name: string;
  body_md: string;
  mentions?: string[];
  reply_to_id?: string | null;
  chain_depth?: number;
  origin_node_id?: string | null;
  created_at_ms?: number;
};

export type GroupChatSendPayload = {
  group_id: string;
  body_md: string;
  mentions: string[];
  reply_to_id?: string;
};

export type CreateGroupPayload = {
  name: string;
  description: string;
  bot_ids: string[];
};

export type AvailableGroupBot = {
  bot_id: string;
  name: string;
  host_node_id?: string | null;
};

export type GroupChatPanelProps = {
  embedded?: boolean;
  onCancelCreate?: () => void;
  onRemoveMember?: (groupId: string, botId: string) => Promise<unknown>;
  groups?: GroupSummary[];
  activeGroupId?: string | null;
  members?: GroupMember[];
  messages?: GroupMessage[];
  availableBots?: AvailableGroupBot[];
  nodeLabels?: Record<string, string>;
  busy?: boolean;
  onSelectGroup?: (groupId: string) => void;
  onCreateGroup?: (payload: CreateGroupPayload) => void | Promise<unknown>;
  onAddMember?: (groupId: string, botId: string) => void | Promise<unknown>;
  onSendMessage?: (payload: GroupChatSendPayload) => void | Promise<unknown>;
};

type SafeGroupMember = {
  member_kind: string;
  member_id: string;
  display_name: string;
  bot_host_node_id: string;
  muted: boolean;
};

type SafeGroupSummary = {
  group_id: string;
  name: string;
  description: string;
  members: SafeGroupMember[];
  unread_count: number;
};

type SafeGroupMessage = {
  message_id: string;
  group_id: string;
  sender_kind: string;
  sender_id: string;
  sender_name: string;
  body_md: string;
  mentions: string[];
  reply_to_id: string;
  chain_depth: number;
  origin_node_id: string;
  created_at_ms: number;
};

type SafeBot = {
  bot_id: string;
  name: string;
  host_node_id: string;
};

type MentionCandidate = {
  id: string;
  label: string;
  subtitle: string;
  nodeLabel: string;
  isAll: boolean;
};

type MentionTrigger = {
  start: number;
  end: number;
  query: string;
};

function safeString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function safeNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function sanitizeBots(raw: unknown): SafeBot[] {
  if (!Array.isArray(raw)) return [];
  const out: SafeBot[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const botId = safeString(record.bot_id).trim();
    if (!botId || seen.has(botId)) continue;
    seen.add(botId);
    out.push({
      bot_id: botId,
      name: safeString(record.name).trim() || botId,
      host_node_id: safeString(record.host_node_id).trim(),
    });
  }
  return out;
}

function sanitizeMembers(
  raw: unknown,
  botLookup: Map<string, SafeBot>,
): SafeGroupMember[] {
  if (!Array.isArray(raw)) return [];
  const out: SafeGroupMember[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const memberKind = safeString(record.member_kind).trim() || "bot";
    const memberId = safeString(record.member_id).trim();
    if (!memberId) continue;
    const dedup = `${memberKind}:${memberId}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    const knownBot = memberKind === "bot" ? botLookup.get(memberId) : undefined;
    const displayName =
      safeString(record.display_name).trim() ||
      knownBot?.name ||
      (memberKind === "human" ? "主人" : memberId);
    const hostNodeId =
      safeString(record.bot_host_node_id).trim() || knownBot?.host_node_id || "";
    out.push({
      member_kind: memberKind,
      member_id: memberId,
      display_name: displayName,
      bot_host_node_id: hostNodeId,
      muted: Boolean(record.muted),
    });
  }
  return out;
}

function sanitizeGroups(
  raw: unknown,
  botLookup: Map<string, SafeBot>,
): SafeGroupSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: SafeGroupSummary[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const groupId = safeString(record.group_id).trim();
    const name = safeString(record.name).trim();
    if (!groupId || !name || seen.has(groupId)) continue;
    seen.add(groupId);
    out.push({
      group_id: groupId,
      name,
      description: safeString(record.description).trim(),
      members: sanitizeMembers(record.members, botLookup),
      unread_count: Math.max(0, Math.floor(safeNumber(record.unread_count, 0))),
    });
  }
  return out;
}

function sanitizeMessages(raw: unknown): SafeGroupMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: SafeGroupMessage[] = [];
  for (let index = 0; index < raw.length; index++) {
    const item = raw[index];
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const body = safeString(record.body_md);
    if (!body.trim()) continue;
    const messageId = safeString(record.message_id).trim() || `msg-${index}`;
    const senderKind = safeString(record.sender_kind).trim() || "bot";
    const senderId = safeString(record.sender_id).trim() || "unknown";
    const senderName =
      safeString(record.sender_name).trim() ||
      (senderKind === "human" ? "主人" : senderKind === "system" ? "系统" : senderId);
    const mentions = Array.isArray(record.mentions)
      ? record.mentions.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      : [];
    out.push({
      message_id: messageId,
      group_id: safeString(record.group_id).trim(),
      sender_kind: senderKind,
      sender_id: senderId,
      sender_name: senderName,
      body_md: body,
      mentions,
      reply_to_id: safeString(record.reply_to_id).trim(),
      chain_depth: Math.max(0, Math.floor(safeNumber(record.chain_depth, 0))),
      origin_node_id: safeString(record.origin_node_id).trim(),
      created_at_ms: safeNumber(record.created_at_ms, 0),
    });
  }
  return out;
}

function isPrecedingMentionBoundary(char: string | undefined): boolean {
  if (!char) return true;
  return !/[A-Za-z0-9._-]/.test(char);
}

function isFollowingMentionBoundary(char: string | undefined): boolean {
  if (!char) return true;
  return /[\s,.;:!?()[\]{}<>/\\，。！？、；：（）【】]/.test(char);
}

function findMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const atIndex = before.lastIndexOf("@");
  if (atIndex < 0) return null;
  if (atIndex > 0 && !isPrecedingMentionBoundary(before[atIndex - 1])) {
    return null;
  }
  const query = before.slice(atIndex + 1);
  if (/[\s\r\n]/.test(query)) return null;
  return { start: atIndex, end: safeCaret, query };
}

function extractMentionsFromText(
  text: string,
  botMembers: SafeGroupMember[],
): string[] {
  const tokens: Array<{ token: string; targetId: string }> = [
    { token: "all", targetId: "all" },
  ];
  for (const bot of botMembers) {
    if (bot.display_name) {
      tokens.push({ token: bot.display_name, targetId: bot.member_id });
    }
    if (bot.member_id && bot.member_id !== bot.display_name) {
      tokens.push({ token: bot.member_id, targetId: bot.member_id });
    }
  }
  tokens.sort((a, b) => b.token.length - a.token.length);

  const found: string[] = [];
  const seen = new Set<string>();
  const lowerText = text.toLowerCase();

  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "@") continue;
    if (i > 0 && !isPrecedingMentionBoundary(text[i - 1])) continue;
    for (const candidate of tokens) {
      const tokenLower = candidate.token.toLowerCase();
      const end = i + 1 + tokenLower.length;
      if (
        lowerText.startsWith(tokenLower, i + 1) &&
        isFollowingMentionBoundary(text[end])
      ) {
        if (!seen.has(candidate.targetId)) {
          seen.add(candidate.targetId);
          found.push(candidate.targetId);
        }
        break;
      }
    }
  }
  return found;
}

function renderHighlightedBody(
  body: string,
  botMembers: SafeGroupMember[],
): ReactNode {
  const knownLabels = new Set<string>(["all"]);
  for (const bot of botMembers) {
    if (bot.display_name) knownLabels.add(bot.display_name.toLowerCase());
    if (bot.member_id) knownLabels.add(bot.member_id.toLowerCase());
  }
  const orderedLabels = Array.from(knownLabels).sort((a, b) => b.length - a.length);
  const lower = body.toLowerCase();
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let i = 0;

  while (i < body.length) {
    if (body[i] === "@" && (i === 0 || isPrecedingMentionBoundary(body[i - 1]))) {
      let matchedLen = 0;
      for (const label of orderedLabels) {
        const end = i + 1 + label.length;
        if (lower.startsWith(label, i + 1) && isFollowingMentionBoundary(body[end])) {
          matchedLen = 1 + label.length;
          break;
        }
      }
      if (matchedLen === 0) {
        const fallback = /^@[A-Za-z0-9_.-]+/.exec(body.slice(i));
        if (fallback && isFollowingMentionBoundary(body[i + fallback[0].length])) {
          matchedLen = fallback[0].length;
        }
      }
      if (matchedLen > 0) {
        if (i > cursor) {
          nodes.push(body.slice(cursor, i));
        }
        const slice = body.slice(i, i + matchedLen);
        nodes.push(
          <span
            key={`mention-${i}`}
            data-mention="true"
            style={{
              display: "inline-block",
              padding: "0 5px",
              borderRadius: "4px",
              background: "var(--accent-soft)",
              color: "var(--accent)",
              fontWeight: 500,
            }}
          >
            {slice}
          </span>,
        );
        i += matchedLen;
        cursor = i;
        continue;
      }
    }
    i += 1;
  }

  if (cursor < body.length) {
    nodes.push(body.slice(cursor));
  }
  return nodes.length > 0 ? nodes : body;
}

function formatMessageTime(ms: number): string {
  if (!ms || ms <= 0) return "";
  try {
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return "";
    const hours = String(date.getHours()).padStart(2, "0");
    const mins = String(date.getMinutes()).padStart(2, "0");
    return `${hours}:${mins}`;
  } catch {
    return "";
  }
}

function resolveNodeLabel(
  nodeId: string,
  nodeLabels?: Record<string, string>,
): string {
  if (!nodeId) return "";
  if (nodeLabels && typeof nodeLabels[nodeId] === "string" && nodeLabels[nodeId].trim()) {
    return nodeLabels[nodeId].trim();
  }
  return nodeId;
}

export function GroupChatPanel({
  groups: rawGroups,
  embedded = false,
  onCancelCreate,
  onRemoveMember,
  activeGroupId,
  members: rawMembersOverride,
  messages: rawMessages,
  availableBots: rawAvailableBots,
  nodeLabels,
  busy = false,
  onSelectGroup,
  onCreateGroup,
  onAddMember,
  onSendMessage,
}: GroupChatPanelProps) {
  const availableBots = useMemo(() => sanitizeBots(rawAvailableBots), [rawAvailableBots]);
  const botLookup = useMemo(
    () => new Map(availableBots.map(bot => [bot.bot_id, bot])),
    [availableBots],
  );
  const groups = useMemo(
    () => sanitizeGroups(rawGroups, botLookup),
    [rawGroups, botLookup],
  );

  const activeGroup = useMemo(() => {
    if (activeGroupId) {
      const matched = groups.find(g => g.group_id === activeGroupId);
      if (matched) return matched;
    }
    return embedded ? null : groups[0] ?? null;
  }, [groups, activeGroupId, embedded]);

  const activeMembers = useMemo(() => {
    if (Array.isArray(rawMembersOverride)) {
      return sanitizeMembers(rawMembersOverride, botLookup);
    }
    return activeGroup?.members ?? [];
  }, [rawMembersOverride, activeGroup, botLookup]);

  const activeMessages = useMemo(() => {
    const all = sanitizeMessages(rawMessages);
    if (!activeGroup) return [];
    return all.filter(msg => !msg.group_id || msg.group_id === activeGroup.group_id);
  }, [rawMessages, activeGroup]);

  const activeBotMembers = useMemo(
    () => activeMembers.filter(m => m.member_kind === "bot"),
    [activeMembers],
  );

  const joinedBotIds = useMemo(
    () => new Set(activeBotMembers.map(m => m.member_id)),
    [activeBotMembers],
  );

  const unjoinedBots = useMemo(
    () => availableBots.filter(bot => !joinedBotIds.has(bot.bot_id)),
    [availableBots, joinedBotIds],
  );

  // Composer & @ mention state
  const [draft, setDraft] = useState("");
  const [caret, setCaret] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const sendingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Create group & add member inline drawers
  const [showCreateForm, setShowCreateForm] = useState(embedded && !activeGroupId);
  function cancelCreate() {
    setShowCreateForm(false);
    onCancelCreate?.();
  }
  const [newGroupName, setNewGroupName] = useState("");
  const [newGroupDesc, setNewGroupDesc] = useState("");
  const [selectedNewBotIds, setSelectedNewBotIds] = useState<string[]>([]);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [createError, setCreateError] = useState("");
  const creatingRef = useRef(false);

  const [showAddMember, setShowAddMember] = useState(false);
  const [addingBotId, setAddingBotId] = useState<string | null>(null);
  const [memberError, setMemberError] = useState("");

  // Reset transient mention/error popovers when switching active group
  useEffect(() => {
    setMentionDismissed(false);
    setMentionIndex(0);
    setSendError("");
    setShowAddMember(false);
    setMemberError("");
  }, [activeGroup?.group_id]);

  const mentionTrigger = useMemo(
    () => (mentionDismissed ? null : findMentionTrigger(draft, caret)),
    [draft, caret, mentionDismissed],
  );

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!mentionTrigger || !activeGroup) return [];
    const query = mentionTrigger.query.toLowerCase();
    const allItem: MentionCandidate = {
      id: "all",
      label: "all",
      subtitle: "全体成员",
      nodeLabel: "",
      isAll: true,
    };
    const botItems: MentionCandidate[] = activeBotMembers
      .filter(bot => !bot.muted)
      .map(bot => ({
        id: bot.member_id,
        label: bot.display_name,
        subtitle: bot.member_id,
        nodeLabel: resolveNodeLabel(bot.bot_host_node_id, nodeLabels),
        isAll: false,
      }));
    const allCandidates = [allItem, ...botItems];
    if (!query) return allCandidates;
    return allCandidates.filter(candidate =>
      candidate.label.toLowerCase().includes(query) ||
      candidate.id.toLowerCase().includes(query) ||
      candidate.subtitle.toLowerCase().includes(query) ||
      candidate.nodeLabel.toLowerCase().includes(query),
    );
  }, [mentionTrigger, activeGroup, activeBotMembers, nodeLabels]);

  const clampedMentionIndex =
    mentionCandidates.length > 0
      ? Math.min(mentionIndex, mentionCandidates.length - 1)
      : 0;

  function applyMention(candidate: MentionCandidate) {
    if (!mentionTrigger) return;
    const prefix = draft.slice(0, mentionTrigger.start);
    const suffix = draft.slice(mentionTrigger.end);
    const insertion = `@${candidate.label} `;
    const nextValue = `${prefix}${insertion}${suffix}`;
    const nextCaret = prefix.length + insertion.length;
    setDraft(nextValue);
    setCaret(nextCaret);
    setMentionDismissed(false);
    setMentionIndex(0);
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }

  async function handleSend() {
    if (!activeGroup || !onSendMessage || busy || sendingRef.current) return;
    const trimmed = draft.trim();
    if (!trimmed) return;
    const mentions = extractMentionsFromText(trimmed, activeBotMembers);
    sendingRef.current = true;
    setSending(true);
    setSendError("");
    try {
      await onSendMessage({
        group_id: activeGroup.group_id,
        body_md: trimmed,
        mentions,
      });
      setDraft("");
      setCaret(0);
      setMentionDismissed(false);
      setMentionIndex(0);
    } catch (cause) {
      setSendError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  function handleComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (mentionTrigger && mentionCandidates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex(prev => (prev + 1) % mentionCandidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex(
          prev => (prev - 1 + mentionCandidates.length) % mentionCandidates.length,
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const chosen = mentionCandidates[clampedMentionIndex];
        if (chosen) applyMention(chosen);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionDismissed(true);
        return;
      }
    }

    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !e.nativeEvent.isComposing
    ) {
      e.preventDefault();
      void handleSend();
    }
  }

  async function handleCreateGroupSubmit() {
    if (!onCreateGroup || busy || creatingRef.current) return;
    const name = newGroupName.trim();
    if (!name) return;
    creatingRef.current = true;
    setCreatingGroup(true);
    setCreateError("");
    try {
      await onCreateGroup({
        name,
        description: newGroupDesc.trim(),
        bot_ids: selectedNewBotIds,
      });
      setNewGroupName("");
      setNewGroupDesc("");
      setSelectedNewBotIds([]);
      setShowCreateForm(false);
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      creatingRef.current = false;
      setCreatingGroup(false);
    }
  }

  async function changeMember(botId: string, action: GroupChatPanelProps["onAddMember"]) {
    if (!activeGroup || !action || busy || addingBotId) return;
    setAddingBotId(botId);
    setMemberError("");
    try {
      await action(activeGroup.group_id, botId);
      setShowAddMember(false);
    } catch (cause) {
      setMemberError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setAddingBotId(null);
    }
  }

  function toggleNewGroupBot(botId: string) {
    setSelectedNewBotIds(prev =>
      prev.includes(botId) ? prev.filter(id => id !== botId) : [...prev, botId],
    );
  }

  const showRail = !embedded && (groups.length > 0 || Boolean(onCreateGroup));
  const composerDisabled = busy || sending || !activeGroup || !onSendMessage;

  return (
    <section
      aria-label="跨设备 Bot 群聊"
      style={{
        display: "flex",
        minHeight: "420px",
        height: "100%",
        background: "var(--bg-canvas)",
        color: "var(--text-primary)",
        border: "1px solid var(--border-subtle)",
        borderRadius: "var(--radius-md)",
        overflow: "hidden",
      }}
    >
      {showRail && (
        <aside
          aria-label="群聊列表"
          style={{
            width: "220px",
            flexShrink: 0,
            display: "flex",
            flexDirection: "column",
            background: "var(--bg-rail)",
            borderRight: "1px solid var(--border-subtle)",
          }}
        >
          <div
            className="row"
            style={{
              justifyContent: "space-between",
              padding: "10px 12px",
              borderBottom: "1px solid var(--border-subtle)",
            }}
          >
            <div className="row" style={{ gap: "6px", minWidth: 0 }}>
              <IconMessages size={15} />
              <span style={{ fontWeight: 600, fontSize: "13px" }}>群聊</span>
              <span className="badge tabular">{groups.length}</span>
            </div>
            {onCreateGroup && (
              <Button
                className="subtle-outline"
                disabled={busy}
                aria-label="新建群聊"
                onClick={() => {
                  setShowCreateForm(prev => !prev);
                  setCreateError("");
                }}
                style={{ minHeight: "26px", padding: "2px 7px", fontSize: "12px" }}
              >
                <IconPlus size={13} />
                新建群聊
              </Button>
            )}
          </div>

          <div
            style={{
              flex: 1,
              overflowY: "auto",
              padding: "6px",
              display: "flex",
              flexDirection: "column",
              gap: "4px",
            }}
          >
            {groups.length === 0 ? (
              <p className="meta" style={{ padding: "12px 8px", textAlign: "center" }}>
                暂无群聊
              </p>
            ) : (
              groups.map(group => {
                const selected = activeGroup?.group_id === group.group_id;
                return (
                  <button
                    key={group.group_id}
                    type="button"
                    aria-current={selected ? "true" : undefined}
                    onClick={() => onSelectGroup?.(group.group_id)}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "flex-start",
                      gap: "2px",
                      width: "100%",
                      padding: "8px 10px",
                      textAlign: "left",
                      borderRadius: "var(--radius-sm)",
                      border: selected
                        ? "1px solid color-mix(in srgb, var(--accent) 32%, var(--border-subtle))"
                        : "1px solid transparent",
                      background: selected ? "var(--bg-active)" : "transparent",
                      color: "var(--text-primary)",
                    }}
                  >
                    <div
                      className="row"
                      style={{ width: "100%", justifyContent: "space-between", gap: "6px" }}
                    >
                      <span
                        style={{
                          fontWeight: selected ? 600 : 500,
                          fontSize: "13px",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          color: selected ? "var(--accent)" : "var(--text-primary)",
                        }}
                      >
                        {group.name}
                      </span>
                      {group.unread_count > 0 && (
                        <span className="badge badge-accent tabular">
                          {group.unread_count}
                        </span>
                      )}
                    </div>
                    {group.description && (
                      <span
                        className="meta"
                        style={{
                          width: "100%",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {group.description}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </aside>
      )}

      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
          background: "var(--bg-canvas)",
        }}
      >
        {showCreateForm && onCreateGroup && (
          <div
            aria-label="创建新群聊"
            style={{
              padding: "12px 16px",
              background: "var(--bg-elevated)",
              borderBottom: "1px solid var(--border-subtle)",
              display: "flex",
              flexDirection: "column",
              gap: "10px",
            }}
          >
            <div className="row" style={{ justifyContent: "space-between" }}>
              <span style={{ fontWeight: 600, fontSize: "13px" }}>新建跨设备 Bot 群聊</span>
              <Button
                aria-label="关闭新建群聊表单"
                disabled={creatingGroup}
                onClick={cancelCreate}
                style={{ minHeight: "24px", padding: "2px 6px" }}
              >
                <IconClose size={14} />
              </Button>
            </div>
            <div className="row" style={{ flexWrap: "wrap", gap: "10px" }}>
              <label style={{ flex: "1 1 180px", display: "flex", flexDirection: "column", gap: "4px" }}>
                群名称
                <Input
                  value={newGroupName}
                  disabled={creatingGroup || busy}
                  placeholder="例如：开源项目群"
                  onChange={e => setNewGroupName(e.target.value)}
                />
              </label>
              <label style={{ flex: "2 1 240px", display: "flex", flexDirection: "column", gap: "4px" }}>
                群简介
                <Input
                  value={newGroupDesc}
                  disabled={creatingGroup || busy}
                  placeholder="可选，描述该群协作目标"
                  onChange={e => setNewGroupDesc(e.target.value)}
                />
              </label>
            </div>
            {availableBots.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <span className="meta">选择初始 Bot 成员</span>
                <div className="row" style={{ flexWrap: "wrap", gap: "8px" }}>
                  {availableBots.map(bot => (
                    <label
                      key={bot.bot_id}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                        padding: "4px 8px",
                        borderRadius: "var(--radius-sm)",
                        border: "1px solid var(--border-subtle)",
                        background: "var(--surface)",
                        cursor: "pointer",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={selectedNewBotIds.includes(bot.bot_id)}
                        disabled={creatingGroup || busy}
                        onChange={() => toggleNewGroupBot(bot.bot_id)}
                      />
                      <span>{bot.name}</span>
                      {bot.host_node_id && (
                        <span className="badge">
                          {resolveNodeLabel(bot.host_node_id, nodeLabels)}
                        </span>
                      )}
                    </label>
                  ))}
                </div>
              </div>
            )}
            {createError && <p role="alert">{createError}</p>}
            <div className="row" style={{ justifyContent: "flex-end", gap: "8px" }}>
              <Button
                className="subtle-outline"
                disabled={creatingGroup}
                onClick={cancelCreate}
              >
                取消
              </Button>
              <Button
                className="primary"
                disabled={creatingGroup || busy || !newGroupName.trim()}
                onClick={() => void handleCreateGroupSubmit()}
              >
                <IconCheck size={14} />
                {creatingGroup ? "创建中…" : "创建群聊"}
              </Button>
            </div>
          </div>
        )}

        {activeGroup ? (
          <>
            <header
              style={{
                padding: "12px 16px",
                borderBottom: "1px solid var(--border-subtle)",
                background: "var(--bg-elevated)",
                display: "flex",
                flexDirection: "column",
                gap: "8px",
              }}
            >
              <div
                className="row"
                style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}
              >
                <div style={{ minWidth: 0 }}>
                  <h2 style={{ margin: 0 }}>{activeGroup.name}</h2>
                  {activeGroup.description && (
                    <p className="meta" style={{ margin: "2px 0 0" }}>
                      {activeGroup.description}
                    </p>
                  )}
                </div>
                <div className="row" style={{ gap: "6px" }}>
                  {onAddMember && (
                    <Button
                      className="subtle-outline"
                      disabled={busy}
                      onClick={() => {
                        setShowAddMember(prev => !prev);
                        setMemberError("");
                      }}
                    >
                      <IconPlus size={14} />
                      添加成员
                    </Button>
                  )}
                </div>
              </div>

              <div
                aria-label="群成员列表"
                className="row"
                style={{ flexWrap: "wrap", gap: "6px" }}
              >
                {activeMembers.map(member => {
                  const isHuman = member.member_kind === "human";
                  const nodeLabel = resolveNodeLabel(member.bot_host_node_id, nodeLabels);
                  return (
                    <span
                      key={`${member.member_kind}:${member.member_id}`}
                      className="badge"
                      style={{
                        padding: "3px 8px",
                        borderRadius: "999px",
                        gap: "5px",
                        background: isHuman ? "var(--accent-soft)" : "var(--surface)",
                        color: isHuman ? "var(--accent)" : "var(--text-primary)",
                        borderColor: isHuman
                          ? "color-mix(in srgb, var(--accent) 28%, var(--border-subtle))"
                          : "var(--border-subtle)",
                        opacity: member.muted ? 0.68 : 1,
                      }}
                    >
                      {isHuman ? <IconUserCheck size={12} /> : <IconBots size={12} />}
                      <span>{member.display_name}</span>
                      {!isHuman && nodeLabel && (
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "3px",
                            color: "var(--text-secondary)",
                            paddingLeft: "4px",
                            borderLeft: "1px solid var(--border-subtle)",
                          }}
                        >
                          <IconServer size={11} />
                          {nodeLabel}
                        </span>
                      )}
                      {member.muted && (
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "3px",
                            color: "var(--text-muted)",
                          }}
                        >
                          <IconBellOff size={11} />
                          已静音
                        </span>
                      )}
                      {!isHuman && onRemoveMember && <Button
                        aria-label={`移除 ${member.display_name}`}
                        disabled={busy || Boolean(addingBotId)}
                        onClick={() => void changeMember(member.member_id, onRemoveMember)}>
                        <IconClose size={12} />
                      </Button>}
                    </span>
                  );
                })}
              </div>

              {memberError && <p role="alert">{memberError}</p>}
              {showAddMember && onAddMember && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-subtle)",
                    background: "var(--surface)",
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                  }}
                >
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <span className="meta">选择要加入本群的 Bot</span>
                    <Button
                      aria-label="关闭添加成员"
                      onClick={() => setShowAddMember(false)}
                      style={{ minHeight: "22px", padding: "2px 5px" }}
                    >
                      <IconClose size={13} />
                    </Button>
                  </div>
                  {unjoinedBots.length === 0 ? (
                    <span className="meta">所有可用 Bot 均已在群内</span>
                  ) : (
                    <div className="row" style={{ flexWrap: "wrap", gap: "6px" }}>
                      {unjoinedBots.map(bot => (
                        <Button
                          key={bot.bot_id}
                          className="subtle-outline"
                          disabled={busy || addingBotId !== null}
                          onClick={() => void changeMember(bot.bot_id, onAddMember)}
                        >
                          <IconBots size={13} />
                          <span>{bot.name}</span>
                          {bot.host_node_id && (
                            <span className="badge">
                              {resolveNodeLabel(bot.host_node_id, nodeLabels)}
                            </span>
                          )}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </header>

            <div
              role="log"
              aria-label="群聊消息流"
              style={{
                flex: 1,
                overflowY: "auto",
                padding: "16px",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
              }}
            >
              {activeMessages.length === 0 ? (
                <div
                  style={{
                    margin: "auto",
                    textAlign: "center",
                    maxWidth: "360px",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: "8px",
                    color: "var(--text-secondary)",
                  }}
                >
                  <IconMessages size={24} />
                  <p style={{ margin: 0, fontWeight: 500, color: "var(--text-primary)" }}>
                    开始群内协作
                  </p>
                  <p className="meta" style={{ margin: 0 }}>
                    输入 @all 广播给群内全部未静音 Bot，或输入 @ 单独点名指定 Bot。
                  </p>
                </div>
              ) : (
                activeMessages.map(message => {
                  if (message.sender_kind === "system") {
                    return (
                      <div
                        key={message.message_id}
                        style={{
                          alignSelf: "center",
                          padding: "3px 10px",
                          borderRadius: "999px",
                          background: "var(--bg-rail)",
                          border: "1px solid var(--border-subtle)",
                          color: "var(--text-secondary)",
                          fontSize: "12px",
                        }}
                      >
                        {message.body_md}
                      </div>
                    );
                  }

                  const isHuman = message.sender_kind === "human";
                  const nodeLabel = resolveNodeLabel(message.origin_node_id, nodeLabels);
                  const timeText = formatMessageTime(message.created_at_ms);

                  return (
                    <article
                      key={message.message_id}
                      style={{
                        alignSelf: isHuman ? "flex-end" : "flex-start",
                        maxWidth: "82%",
                        minWidth: "180px",
                        padding: "10px 12px",
                        borderRadius: "var(--radius-md)",
                        background: isHuman ? "var(--accent-soft)" : "var(--bg-elevated)",
                        border: isHuman
                          ? "1px solid color-mix(in srgb, var(--accent) 28%, var(--border-subtle))"
                          : "1px solid var(--border-subtle)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "6px",
                      }}
                    >
                      <div
                        className="row"
                        style={{
                          justifyContent: "space-between",
                          flexWrap: "wrap",
                          gap: "6px",
                        }}
                      >
                        <div className="row" style={{ gap: "6px", flexWrap: "wrap" }}>
                          {isHuman ? <IconUserCheck size={13} /> : <IconBots size={13} />}
                          <span style={{ fontWeight: 600, fontSize: "12.5px" }}>
                            {message.sender_name}
                          </span>
                          {!isHuman && nodeLabel && (
                            <span className="badge">
                              <IconServer size={11} />
                              {nodeLabel}
                            </span>
                          )}
                          {!isHuman && message.chain_depth > 0 && (
                            <span className="badge badge-accent tabular">
                              <IconLayers size={11} />
                              接力 {message.chain_depth}
                            </span>
                          )}
                        </div>
                        {timeText && (
                          <time className="meta tabular" style={{ fontSize: "11px" }}>
                            {timeText}
                          </time>
                        )}
                      </div>

                      {message.reply_to_id && (
                        <div className="meta" style={{ fontSize: "11.5px" }}>
                          回复 #{message.reply_to_id.slice(0, 8)}
                        </div>
                      )}

                      <div
                        style={{
                          whiteSpace: "pre-wrap",
                          overflowWrap: "anywhere",
                          lineHeight: 1.55,
                          fontSize: "13.5px",
                        }}
                      >
                        {renderHighlightedBody(message.body_md, activeBotMembers)}
                      </div>
                    </article>
                  );
                })
              )}
            </div>

            <footer
              style={{
                position: "relative",
                padding: "10px 16px 12px",
                borderTop: "1px solid var(--border-subtle)",
                background: "var(--bg-elevated)",
                display: "flex",
                flexDirection: "column",
                gap: "8px",
              }}
            >
              {mentionTrigger && mentionCandidates.length > 0 && (
                <div
                  role="listbox"
                  aria-label="提及候选"
                  style={{
                    position: "absolute",
                    left: "16px",
                    right: "16px",
                    bottom: "100%",
                    marginBottom: "6px",
                    maxHeight: "200px",
                    overflowY: "auto",
                    background: "var(--surface)",
                    border: "1px solid var(--border-strong)",
                    borderRadius: "var(--radius-md)",
                    boxShadow: "var(--shadow-popover)",
                    padding: "4px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "2px",
                    zIndex: 20,
                  }}
                >
                  {mentionCandidates.map((candidate, index) => {
                    const active = index === clampedMentionIndex;
                    return (
                      <button
                        key={candidate.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        onMouseDown={e => e.preventDefault()}
                        onClick={() => applyMention(candidate)}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "8px",
                          width: "100%",
                          padding: "6px 10px",
                          borderRadius: "var(--radius-sm)",
                          border: "none",
                          textAlign: "left",
                          background: active ? "var(--bg-active)" : "transparent",
                          color: active ? "var(--accent)" : "var(--text-primary)",
                        }}
                      >
                        <span className="row" style={{ gap: "6px" }}>
                          {candidate.isAll ? <IconMessages size={13} /> : <IconBots size={13} />}
                          <span style={{ fontWeight: 500 }}>
                            {candidate.isAll ? "@all" : candidate.label}
                          </span>
                          <span className="meta">{candidate.subtitle}</span>
                        </span>
                        {candidate.nodeLabel && (
                          <span className="badge">
                            <IconServer size={11} />
                            {candidate.nodeLabel}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {sendError && <p role="alert">{sendError}</p>}

              <div className="row" style={{ alignItems: "flex-end", gap: "8px" }}>
                <Textarea
                  ref={textareaRef}
                  rows={2}
                  aria-label="群聊消息输入"
                  placeholder="输入消息，使用 @ 提及指定 Bot 或 @all 广播全体…"
                  value={draft}
                  disabled={composerDisabled}
                  onChange={e => {
                    const nextVal = e.target.value;
                    setDraft(nextVal);
                    setCaret(e.target.selectionStart ?? nextVal.length);
                    setMentionDismissed(false);
                    setMentionIndex(0);
                  }}
                  onClick={e => {
                    setCaret(e.currentTarget.selectionStart ?? draft.length);
                  }}
                  onKeyUp={e => {
                    setCaret(e.currentTarget.selectionStart ?? draft.length);
                  }}
                  onKeyDown={handleComposerKeyDown}
                  style={{ flex: 1, resize: "none", minHeight: "48px" }}
                />
                <Button
                  className="primary"
                  aria-label="发送"
                  disabled={composerDisabled || !draft.trim()}
                  onClick={() => void handleSend()}
                  style={{ height: "36px", padding: "0 14px" }}
                >
                  <IconSend size={14} />
                  {sending ? "发送中…" : "发送"}
                </Button>
              </div>
              <div className="meta" style={{ fontSize: "11px" }}>
                Enter 发送 · Shift+Enter 换行 · 输入 @ 唤起提及补全
              </div>
            </footer>
          </>
        ) : embedded && showCreateForm ? null : (
          <div
            style={{
              margin: "auto",
              padding: "24px",
              textAlign: "center",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "8px",
              color: "var(--text-secondary)",
            }}
          >
            <IconMessages size={24} />
            <p style={{ margin: 0, fontWeight: 500, color: "var(--text-primary)" }}>
              尚未选择群聊
            </p>
            <p className="meta" style={{ margin: 0 }}>
              选择左侧群聊或新建跨设备 Bot 群组以开始协作。
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
