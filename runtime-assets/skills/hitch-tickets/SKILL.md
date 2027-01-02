---
name: hitch-tickets
description: Track accountable work across Hitch hosts, link a Direct run, and submit evidence for independent review.
---

Use a room for discussion and its shared goal for the outcome. Open a ticket when work needs an owner, dependencies, a handoff or a verifiable result. Search first. Give each ticket one outcome and a short title. Write acceptance checks with starting conditions, steps, observable results and failure cases. For example, disconnect after assignment, reconnect twice and verify that exactly one turn started. Record only safe references to artifacts and diffs.

Read the host and revision before changing anything. Use a fresh request_id UUID per write and the observed expected_revision on changes. Retry only identical requests with the same UUID. On conflict fetch the ticket and reconcile. A cached offline view cannot accept writes. Never supply actor, depth, root, chain or visibility fields.

BotHome loads capability_load("ticket") and uses hitch_action with pack "ticket", an action such as "ticket_get", and its payload. Read-only turns can list and get. In an execution seat claim an open ticket, start it, then comment on evidence, transfer once to an eligible new owner or submit for review. On rework read the findings, start again and repeat the checks. Keep the seat private. Never write to personal memory or relay the transcript.

Direct roots use ticket_list, ticket_get, ticket_create and ticket_update. Link an existing task of this thread with ticket_link_run using linked_orch_task_id or linked_run_id. Use ticket_submit_review for your own delivery. Only a designated reviewer can use ticket_review. Child Workers report through worker_done or escalate with worker_ask.

Submit reviewer_kind, reviewer_id and reviewer_node_id. The mount must pass its verification commands on an unchanged tree. Never self-review. Select a different engine or model family when required. In a blind review use only the contract, acceptance checks, artifact or diff references and verification receipt. Approve only with evidence. Otherwise reject with reproducible findings_md and p0_count and p1_count. Never request execution logs, private dialogue or reasoning.

Use parent_ticket_id for a real dependency of responsibility. Keep depth at most two. Do not re-enter a delegation chain, split work to evade a budget or reopen to reset counters. The third rejection normally stops for an owner decision. Stop on Hold. For a missing permission, exhausted budget or irreversible decision use ticket_block with a reason beginning with decision_gate: and give the owner the choices and consequences.

Owners can run hitch ticket list --json, hitch ticket show ID --full --json and hitch ticket watch ID. Use hitch ticket --help for command syntax. Restricted Agents use only granted tools.
