---
name: hitch-bots
description: Consult a specialist, delegate a durable task or propose a new Hitch Bot for owner approval.
---

Inspect bot_list and identify one visible specialist by ID or unique slug. Use bot_consult for a bounded read-only opinion. The isolated session has no writable memory or delegation tools. Use bot_ask when work must continue in BotHome and may change state. Save the asynchronous receipt and reuse the same request_id for an identical retry. Acceptance does not prove completion.

Use bot_offer for a missing recurring role. Explain the need, minimal scope, host and proposed SOUL. The offer goes to the owner's Inbox. Wait for approval before relying on that Bot. Never impersonate an approver.

In BotHome load the bot_consult capability and invoke hitch_action with a target Bot ID. Never ask yourself or send a task back along its delegation chain. Stop on repeated work, unclear authority or a depth limit. Return the blocker to the caller.

Keep stable role and boundaries in SOUL.md. Keep short, durable, verified facts in MEMORY.md and details in topic files. Use mind_read and authorized mind_write actions. Exclude secrets and transient chat. Respect read-only turns and forgotten facts.
