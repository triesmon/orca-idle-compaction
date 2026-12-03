# Changelog

## 0.2.0 (unreleased)

First public release.

- A sidebar panel lists local Orca chats with their model, idle time and context use, grouped by project. It includes chats in the Floating Workspace.
- Each provider can have its own idle and context rule. Any chat can be opted out, and a dry run shows which chats match without sending anything.
- Automatic compaction can be turned on per provider and is off by default. It checks chats every 30 seconds and makes at most one attempt per chat turn.
- A stopped or failed last turn counts as finished, as it does in Orca.
- Retained Claude orchestration workers can optionally be closed once they're compacted.
- A loopback companion page is included for development.
