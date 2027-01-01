use super::*;
use hitchd_mesh::{hlc::HlcClock, oplog::MeshOplogStore};
use rusqlite::params;

fn selector(id: Option<String>, slug: Option<String>) -> RpcResult<String> {
    match (id, slug) {
        (Some(id), None) if !id.is_empty() => Ok(id),
        (None, Some(slug)) if !slug.is_empty() => Ok(format!("@{}", slug.trim_start_matches('@'))),
        _ => Err(invalid()),
    }
}

fn resolve<'a>(members: &'a [RoomMember], key: &str) -> RpcResult<&'a RoomMember> {
    let bots = || {
        members
            .iter()
            .filter(|m| m.member.member_kind == GroupMemberKind::Bot)
    };
    if !key.starts_with('@')
        && let Some(m) = bots().find(|m| m.member.member_id == key)
    {
        return Ok(m);
    }
    let slug = key.strip_prefix('@').unwrap_or(key);
    let matches = bots()
        .filter(|m| {
            m.slug
                .as_deref()
                .is_some_and(|s| s.eq_ignore_ascii_case(slug))
        })
        .collect::<Vec<_>>();
    if let [m] = matches.as_slice() {
        return Ok(m);
    }
    let missing = matches.is_empty();
    let candidates = if missing {
        bots().take(10).collect()
    } else {
        matches
    };
    let names = candidates
        .iter()
        .map(|m| {
            format!(
                "{} ({})",
                m.member.member_id,
                m.member
                    .bot_host_node_id
                    .as_ref()
                    .map_or("", |id| id.0.as_str())
            )
        })
        .collect::<Vec<_>>();
    Err(error(
        if missing { 404 } else { 409 },
        &format!(
            "{} bot. Candidates: {}",
            if missing {
                "Unknown or non-member"
            } else {
                "Ambiguous"
            },
            names.join(", ")
        ),
    ))
}

pub(super) fn mentions(
    group: &RoomRecord,
    body: &str,
    explicit: Vec<String>,
) -> RpcResult<Vec<String>> {
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for key in explicit.into_iter().chain(
        hitchd_orchestrator::group_chat::room_mentions(body)
            .into_iter()
            .map(|s| format!("@{s}")),
    ) {
        let slug = key.trim_start_matches('@');
        if slug.trim().is_empty() {
            return Err(invalid());
        }
        let id = if slug.eq_ignore_ascii_case("all") || slug.eq_ignore_ascii_case("everyone") {
            "all".to_owned()
        } else if !key.starts_with('@')
            && !group.members.iter().any(|m| {
                m.slug
                    .as_deref()
                    .is_some_and(|s| s.eq_ignore_ascii_case(&key))
            })
        {
            // Legacy clients also send opaque (possibly inactive) IDs. They cannot wake a non-member.
            key
        } else {
            resolve(&group.members, &key)?.member.member_id.clone()
        };
        if seen.insert(id.clone()) {
            ids.push(id)
        }
    }
    Ok(ids)
}

fn member_op(
    m: &RoomMember,
    delete: bool,
) -> RpcResult<(&'static str, String, &'static str, Value)> {
    let row = &m.member;
    let key = serde_json::to_string(&(&row.group_id, row.member_kind, &row.member_id))
        .map_err(internal)?;
    Ok((
        "bot_group_member",
        key,
        if delete { "delete" } else { "upsert" },
        encode(m)?,
    ))
}

fn clear_default(room: &mut RoomRecord) {
    room.default_bot_id = None;
    if room.reply_mode == GroupReplyMode::DefaultBot {
        room.reply_mode = GroupReplyMode::Mentions;
    }
}

impl GatewayState {
    pub(in crate::gateway) fn rooms(&self, id: Option<&GroupId>) -> RpcResult<Vec<RoomRecord>> {
        self.hub
            .storage
            .transaction(|tx| {
                let key = id.map(|id| &id.0);
                let mut rooms = tx
                    .prepare("SELECT group_id, name, description, created_at_ms, last_hlc_key, deleted, reply_mode,
                        default_bot_id, max_root_turns, paused, hold_id
                        FROM bot_groups WHERE (?1 IS NULL AND deleted=0) OR group_id=?1 ORDER BY created_at_ms,
                        group_id")?
                    .query_and_then([key], |r| -> hitchd_storage::Result<_> {
                        Ok(RoomRecord {
                            group_id: GroupId(r.get(0)?),
                            name: self.redactor.redact_str(&r.get::<_, String>(1)?),
                            description: self.redactor.redact_str(&r.get::<_, String>(2)?),
                            created_at_ms: r.get(3)?,
                            last_hlc_key: r.get(4)?,
                            deleted: r.get(5)?,
                            reply_mode: serde_json::from_value(Value::String(r.get(6)?))?,
                            default_bot_id: r.get(7)?,
                            max_root_turns: r.get(8)?,
                            paused: r.get(9)?,
                            hold_id: r.get(10)?,
                            members: vec![],
                        })
                    })?
                    .collect::<hitchd_storage::Result<Vec<_>>>()?;
                let mut members = tx.prepare("SELECT m.member_kind, m.member_id, m.bot_host_node_id, m.muted, m.joined_at_ms,
                    m.last_hlc_key, coalesce(b.slug, m.slug)
                    FROM bot_group_members m LEFT JOIN bots b ON b.bot_id=m.member_id AND
                    b.host_node_id=m.bot_host_node_id
                    WHERE m.group_id=? AND m.deleted=0 ORDER BY m.member_kind, m.member_id")?;
                for room in &mut rooms {
                    room.members = members
                        .query_and_then([&room.group_id.0], |r| -> hitchd_storage::Result<_> {
                            Ok(RoomMember {
                                member: BotGroupMember {
                                    group_id: room.group_id.clone(),
                                    member_kind: serde_json::from_value(Value::String(r.get(0)?))?,
                                    member_id: r.get(1)?,
                                    bot_host_node_id: r.get::<_, Option<String>>(2)?.map(NodeId),
                                    muted: r.get(3)?,
                                    joined_at_ms: r.get(4)?,
                                    last_hlc_key: r.get(5)?,
                                    deleted: false,
                                },
                                slug: r.get(6)?,
                            })
                        })?
                        .collect::<hitchd_storage::Result<_>>()?;
                }
                Ok(rooms)
            })
            .map_err(internal)
    }

    pub(in crate::gateway) fn group(&self, id: &GroupId) -> RpcResult<RoomRecord> {
        self.rooms(Some(id))?
            .pop()
            .filter(|g| !g.deleted)
            .ok_or_else(|| error(404, "Unknown group"))
    }

    pub(in crate::gateway) fn group_updated(&self, id: &GroupId) -> RpcResult<RoomRecord> {
        let group = self
            .rooms(Some(id))?
            .pop()
            .ok_or_else(|| error(404, "Unknown group"))?;
        self.stop_obsolete_turns(&group);
        let _ = self
            .group_updates
            .send(RpcEvent::GroupUpdated(group.clone()));
        Ok(group)
    }

    async fn candidates(&self, id: &GroupId, keys: &[String]) -> RpcResult<Vec<RoomMember>> {
        let mut known = self.hub.storage.bot_details(None).map_err(internal)?;
        let handles = keys
            .iter()
            .any(|k| k.starts_with('@') || !known.iter().any(|b| b.record.bot_id.0 == *k));
        for mut current in self.bot_catalog(false, handles).await? {
            // Only a confirmed legacy Bot without a handle can use its old @name.
            let name = &current.record.name;
            if current.slug.is_none()
                && (1..=64).contains(&name.len())
                && name.as_bytes()[0].is_ascii_alphanumeric()
                && name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
            {
                current.slug = Some(name.to_ascii_lowercase());
            }
            if let Some(b) = known.iter_mut().find(|b| {
                b.record.bot_id == current.record.bot_id
                    && b.record.host_node_id == current.record.host_node_id
            }) {
                *b = current;
            } else {
                known.push(current)
            }
        }
        Ok(known
            .into_iter()
            .map(|b| RoomMember {
                slug: b.slug,
                member: BotGroupMember {
                    group_id: id.clone(),
                    member_kind: GroupMemberKind::Bot,
                    member_id: b.record.bot_id.0,
                    bot_host_node_id: Some(b.record.host_node_id),
                    muted: false,
                    joined_at_ms: now_ms(),
                    last_hlc_key: String::new(),
                    deleted: false,
                },
            })
            .collect())
    }

    pub(in crate::gateway) async fn dispatch_group(
        self: &Arc<Self>,
        call: RpcCall,
    ) -> RpcResult<Value> {
        self.require_bots()?;
        let mut ops = Vec::new();
        let mut previous = None;
        let mut delete = false;
        let mut metadata = false;
        let mut room = match call {
            RpcCall::GroupGet(p) => return encode(self.group(&p.group_id)?),
            RpcCall::GroupList(_) => return encode(self.rooms(None)?),
            RpcCall::GroupPostMessage(p) => return encode(self.post_group_message(p, None)?),
            RpcCall::GroupListMessages(p) => return encode(self.room_messages(p, None)?),
            RpcCall::GroupSyncSince(p) => return encode(self.group_page(p, None)?.public()),
            RpcCall::GroupCreate(p) => {
                let id = GroupId(Uuid::now_v7().to_string());
                let mut keys = p.members.unwrap_or_default();
                if p.bot_id.is_some() || p.slug.is_some() {
                    keys.push(selector(p.bot_id, p.slug)?)
                }
                let mut members = vec![];
                if !keys.is_empty() {
                    let candidates = self.candidates(&id, &keys).await?;
                    for key in keys {
                        let m = resolve(&candidates, &key)?;
                        if !members.contains(m) {
                            members.push(m.clone());
                        }
                    }
                }
                for m in &members {
                    ops.push(member_op(m, false)?);
                }
                metadata = true;
                RoomRecord {
                    group_id: id,
                    name: p.name,
                    description: p.description.unwrap_or_default(),
                    created_at_ms: now_ms(),
                    last_hlc_key: String::new(),
                    deleted: false,
                    members,
                    reply_mode: p.reply_mode.unwrap_or_default(),
                    default_bot_id: p.default_bot_id,
                    max_root_turns: p.max_root_turns.unwrap_or(12),
                    paused: false,
                    hold_id: String::new(),
                }
            }
            RpcCall::GroupUpdate(p) => {
                let mut g = self.group(&p.group_id)?;
                if g.paused && p.paused == Some(false) {
                    self.confirm_stopped(&g).await?;
                }
                previous = p.expected_last_hlc_key;
                if let Some(name) = p.name {
                    g.name = name
                }
                if let Some(desc) = p.description {
                    g.description = desc
                }
                if let Some(mode) = p.reply_mode {
                    g.reply_mode = mode
                }
                if let Some(bot) = p.default_bot_id {
                    g.default_bot_id = (!bot.is_empty()).then_some(bot)
                } else if let Some(id) = &g.default_bot_id
                    && !g.members.iter().any(|m| {
                        m.member.member_kind == GroupMemberKind::Bot && m.member.member_id == *id
                    })
                {
                    // A concurrent member tombstone can precede the metadata change.
                    if p.reply_mode == Some(GroupReplyMode::DefaultBot) {
                        return Err(error(404, "Default bot is no longer a member"));
                    }
                    clear_default(&mut g);
                }
                if let Some(n) = p.max_root_turns {
                    g.max_root_turns = n
                }
                if let Some(paused) = p.paused {
                    if !paused && g.paused {
                        g.hold_id = Uuid::now_v7().to_string()
                    }
                    g.paused = paused;
                }
                metadata = true;
                g
            }
            RpcCall::GroupDelete(p) => {
                previous = p.expected_last_hlc_key;
                delete = true;
                metadata = true;
                let g = self
                    .rooms(Some(&p.group_id))?
                    .pop()
                    .ok_or_else(|| error(404, "Unknown group"))?;
                if g.deleted {
                    self.confirm_stopped(&g).await?;
                    return encode(g);
                }
                g
            }
            RpcCall::GroupAddMember(p) => {
                let g = self.group(&p.group_id)?;
                let mut m = if p.member_kind == Some(GroupMemberKind::Human) {
                    if p.member_id.as_deref() != Some("owner")
                        || p.bot_host_node_id.is_some()
                        || p.bot_id.is_some()
                        || p.slug.is_some()
                    {
                        return Err(invalid());
                    }
                    RoomMember {
                        member: BotGroupMember {
                            group_id: p.group_id,
                            member_kind: GroupMemberKind::Human,
                            member_id: "owner".into(),
                            bot_host_node_id: None,
                            muted: false,
                            joined_at_ms: now_ms(),
                            last_hlc_key: String::new(),
                            deleted: false,
                        },
                        slug: None,
                    }
                } else {
                    if p.bot_id.is_some() && p.member_id.is_some() {
                        return Err(invalid());
                    }
                    let key = selector(p.bot_id.or(p.member_id), p.slug)?;
                    let m = resolve(
                        &self
                            .candidates(&g.group_id, std::slice::from_ref(&key))
                            .await?,
                        &key,
                    )?
                    .clone();
                    if p.bot_host_node_id.is_some()
                        && p.bot_host_node_id != m.member.bot_host_node_id
                    {
                        return Err(error(409, "Bot host changed"));
                    }
                    m
                };
                m.member.muted = p.muted.unwrap_or(false);
                ops.push(member_op(&m, false)?);
                g
            }
            RpcCall::GroupRemoveMember(p) => {
                let mut g = self.group(&p.group_id)?;
                if p.bot_id.is_some() && p.member_id.is_some() {
                    return Err(invalid());
                }
                let key = selector(p.bot_id.or(p.member_id), p.slug)?;
                let m = if p.member_kind == Some(GroupMemberKind::Human) {
                    g.members
                        .iter()
                        .find(|m| {
                            m.member.member_kind == GroupMemberKind::Human
                                && m.member.member_id == key
                        })
                        .ok_or_else(invalid)?
                } else {
                    resolve(&g.members, &key)?
                };
                ops.push(member_op(m, true)?);
                if g.default_bot_id.as_ref() == Some(&m.member.member_id) {
                    clear_default(&mut g);
                    metadata = true;
                }
                g
            }
            RpcCall::GroupSetMemberMuted(p) => {
                let g = self.group(&p.group_id)?;
                let mut m = resolve(&g.members, &selector(p.bot_id, p.slug)?)?.clone();
                m.member.muted = p.muted;
                let r = &m.member;
                let key = serde_json::to_string(&(
                    &r.group_id,
                    r.member_kind,
                    &r.member_id,
                    &r.last_hlc_key,
                ))
                .map_err(internal)?;
                ops.push(("bot_group_mute", key, "upsert", encode(m)?));
                g
            }
            _ => return Err(invalid()),
        };
        if previous.is_some_and(|key| key != room.last_hlc_key) {
            return Err(error(409, "Group revision changed"));
        }
        if metadata {
            room.name = room.name.trim().to_owned();
            if room.name.is_empty()
                || room.max_root_turns == 0
                || room.name.len() > 256
                || room.description.len() > 16384
            {
                return Err(invalid());
            }
            if !delete && let Some(default) = &room.default_bot_id {
                room.default_bot_id =
                    Some(resolve(&room.members, default)?.member.member_id.clone());
            } else if !delete && room.reply_mode == GroupReplyMode::DefaultBot {
                return Err(error(-32602, "Choose a default member"));
            }
            let mut value = encode(&room)?;
            value.as_object_mut().unwrap().remove("members");
            ops.insert(
                0,
                (
                    "bot_group",
                    room.group_id.0.clone(),
                    if delete { "delete" } else { "upsert" },
                    value,
                ),
            );
        }
        let mut clock = HlcClock::new(self.mesh.identity.node_id().clone(), 300_000);
        let changes = self
            .hub
            .storage
            .transaction(|tx| {
                if !room.last_hlc_key.is_empty()
                    && !tx
                        .prepare("SELECT 1 FROM bot_groups WHERE group_id=? AND last_hlc_key=? AND deleted=0")?
                        .exists(params![room.group_id.0, room.last_hlc_key])?
                {
                    return Ok(None);
                }
                for (kind, _, action, payload) in &ops {
                    if (*kind == "bot_group_mute" || (*kind == "bot_group_member" && *action == "delete"))
                        && !tx.prepare("SELECT 1 FROM bot_group_members WHERE group_id=? AND member_kind=?
                            AND member_id=? AND last_hlc_key=? AND deleted=0")?
                            .exists(params![room.group_id.0,payload["member_kind"].as_str(),payload["member_id"].as_str(),payload["last_hlc_key"].as_str()])? {
                        return Ok(None);
                    }
                }
                let mut changes = vec![];
                for (kind, key, action, payload) in ops {
                    changes.push(
                        MeshOplogStore::record_local_op_in(
                            tx,
                            &mut clock,
                            &self.redactor,
                            kind,
                            &key,
                            action,
                            payload,
                        )
                        .map_err(std::io::Error::other)?,
                    );
                }
                Ok(Some(changes))
            })
            .map_err(internal)?
            .ok_or_else(|| error(409, "Group revision changed"))?;
        for page in changes.chunks(PAGE as usize) {
            self.mesh.broadcast_oplog_ops(page.to_vec());
        }
        let result = self.group_updated(&room.group_id)?;
        if result.paused || result.deleted {
            self.confirm_stopped(&result).await?;
        }
        encode(result)
    }
}
