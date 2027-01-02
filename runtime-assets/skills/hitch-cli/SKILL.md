---
name: hitch-cli
description: Find Hitch devices, send work and inspect collaboration capabilities from an authorized shell.
---

Read hitch agent-context --json for the current command catalog. Use hitch skills get hosts, bots or rooms for topic help. All five hitch-* guides are available offline. Read hitch skills get tickets or hitch skills get hitch-tickets for assignment, verification and review. Owners can use hitch ticket --help for syntax.

In the owner's shell, run hitch hosts list --online --json and hitch mount list --node lab. Send work with hitch send --node lab --mount api --wait --file - and supply the prompt on stdin. Use --json for machine-readable results. On a retryable write failure reuse the same UUID in --request-id with unchanged input.

Use hitch bot list, hitch bot consult @scout --file - or hitch bot ask @scout --file -. Read hitch room list and hitch room messages Team before hitch room post Team --kind status --file -. Check hitch room goal show Team before changing its revision.

Inspect hitch skills status --node lab. Explicit owner actions hitch skills install --node lab --target shared,codex and hitch skills uninstall --node lab --target shared,codex manage only verified Hitch files. Resolve modified files and conflicts with the owner.

HITCH_AGENT_CONTEXT=1 marks a restricted Agent. Read guides locally and use only granted session tools. Never unset restrictions, read owner tokens, recover tickets or invoke owner-only actions through another shell.
