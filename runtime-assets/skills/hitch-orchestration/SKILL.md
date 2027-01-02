---
name: hitch-orchestration
description: Split independent work across paired Hitch devices and collect asynchronous Worker deliveries.
---

Use worker_spawn from a Direct root for independent checks or edits with disjoint ownership. Keep small, sequential changes local. Inspect hosts_list and worker_catalog first. Match the project and target_mount_id on the selected node_id. Choose a profile_id or an adapter.

Give each task a stable task_id. State the goal, allowed files, exclusions, input revision, checks, failure conditions and required evidence. Submit prerequisites before dependents and list their IDs in deps. Keep the DAG acyclic. Use read_only for review or git_worktree for edits. Agree on delivery_mode (patch, commit or keep_worktree) before dispatch. The parent reviews and integrates each delivery.

Record the returned run_id and dispatch_id. Continue independent work or end the turn and wait for the consolidated asynchronous wakeup. Avoid empty polling. Use worker_list to reconcile outstanding questions. Answer only delegated business questions with the current question_id and content_id. Escalate permission or owner decisions.

Hitch permits two levels. Depth 0 coordinates. Depth 1 can only worker_ask or worker_done. A child reports changed files, revision, checks and remaining risk. Never nest orchestration or recover parent credentials.
