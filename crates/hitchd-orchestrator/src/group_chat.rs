//! Only a committed, previously unseen message may trigger local BotHome turns.
use hitchd_protocol::*;

pub const MAX_GROUP_BOT_CHAIN: u8 = 4;

pub fn decide_local_group_wakeups(
    local: &NodeId,
    members: &[BotGroupMember],
    msg: &BotGroupMessage,
) -> Vec<BotId> {
    if msg.chain_depth >= MAX_GROUP_BOT_CHAIN || msg.sender_kind == GroupSenderKind::System {
        return Vec::new();
    }
    let human = msg.sender_kind == GroupSenderKind::Human;
    let all = (human && msg.mentions.is_empty()) || msg.mentions.iter().any(|id| id == "all");
    members
        .iter()
        .filter(|m| {
            m.group_id == msg.group_id
                && m.member_kind == GroupMemberKind::Bot
                && !m.deleted
                && !m.muted
                && m.bot_host_node_id.as_ref() == Some(local)
                && (human || msg.sender_id != m.member_id)
                && (all || msg.mentions.contains(&m.member_id))
        })
        .map(|m| BotId(m.member_id.clone()))
        .collect()
}

pub fn group_reply(text: &str, is_silent: fn(&str) -> bool) -> Option<&str> {
    let text = text.trim();
    // ACP recognizes NO_OUTPUT. Group prompts also allow the whole NO_REPLY token.
    let no_reply = text.trim_matches('`').eq_ignore_ascii_case("NO_REPLY");
    (!text.is_empty() && !no_reply && !is_silent(text)).then_some(text)
}

pub fn group_prompt(msg: &BotGroupMessage) -> String {
    format!(
        "Group message (reply here or return NO_REPLY): {}",
        serde_json::json!({
            "group_id": msg.group_id, "message_id": msg.message_id,
            "sender": msg.sender_id, "sender_kind":msg.sender_kind, "sender_name":msg.sender_name,
            "mentions":msg.mentions, "reply_to": msg.reply_to_id,
            "chain_depth":msg.chain_depth, "body_md":msg.body_md,
        })
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn local_mentions_and_depth_are_hard_limits() {
        let members = [
            ("a", "here", false, false),
            ("b", "here", false, false),
            ("c", "away", false, false),
            ("d", "here", true, false),
            ("e", "here", false, true),
        ]
        .map(|(id, host, muted, deleted)| {
            serde_json::from_value(json!({
                "group_id":"g","member_kind":"bot","member_id":id,"bot_host_node_id":host,
                "muted":muted,"deleted":deleted,"joined_at_ms":1,"last_hlc_key":""
            }))
            .unwrap()
        });
        let wake = |sender: &str, targets: &[&str], depth: u8| {
            let msg = serde_json::from_value(json!({
                "message_id":"m","group_id":"g","sender_kind":sender,"sender_id":"a","sender_name":"A",
                "body_md":"@all","mentions":targets,"chain_depth":depth,"origin_node_id":"here","created_at_ms":1
            })).unwrap();
            decide_local_group_wakeups(&NodeId("here".into()), &members, &msg)
                .into_iter()
                .map(|id| id.0)
                .collect::<Vec<_>>()
        };
        assert_eq!(wake("human", &[], 0), ["a", "b"]);
        assert_eq!(wake("human", &["all"], 0), ["a", "b"]);
        assert_eq!(wake("human", &["b", "b"], 0), ["b"]);
        assert!(wake("human", &["c", "d", "e"], 0).is_empty());
        assert!(wake("bot", &[], 1).is_empty());
        assert!(wake("bot", &["a"], 1).is_empty());
        assert_eq!(wake("bot", &["all"], 1), ["b"]);
        assert_eq!(wake("bot", &["b"], 3), ["b"]);
        assert!(wake("bot", &["all"], 4).is_empty());
        assert!(wake("bot", &["all"], 255).is_empty());
        assert!(wake("system", &["all"], 0).is_empty());
    }

    #[test]
    fn silent_turns_publish_nothing() {
        let group_reply = |text| super::group_reply(text, |s| s == "NO_OUTPUT");
        assert_eq!(group_reply("NO_OUTPUT"), None);
        assert_eq!(group_reply("  NO_REPLY\n"), None);
        assert_eq!(group_reply("  "), None);
        assert_eq!(group_reply("example\nNO_REPLY"), Some("example\nNO_REPLY"));
    }
}
