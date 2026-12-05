# Changelog

## 0.2.0 (2026-12-05)

First public release.

- A sidebar panel lists local Orca chats with their model, idle time and context use, grouped by project. It includes chats in the Floating Workspace.
- Each provider can have its own idle and context rule. Any chat can be opted out, and a dry run shows which chats match without sending anything.
- Automatic compaction can be turned on per provider and is off by default. It checks chats every 30 seconds and makes at most one attempt per chat turn.
- A stopped or failed last turn counts as finished, as it does in Orca.
- A chat that left a shell command or monitor running, such as a dev server, counts as idle. A Claude chat compacts while the command runs. Any other chat shows **Background commands** until it ends, because Orca refuses `/compact` there. Subagents and workflows still hold a chat back, shown as **Background work**.
- Retained Claude orchestration workers can optionally be closed once they're compacted.
- A worker that left a command running stays open and compacts like any other Claude chat until the command ends.
- A worker's compaction counts when it starts within the five-minute worker window, even if it finishes after the window closes.
- When Orca refuses `/compact` or never confirms it, the chat shows **Compaction didn't run** until its next turn. A refusal is recorded as refused.
- Changing a setting reads live state again when the last read is more than 30 seconds old.
- In a narrow sidebar, under 420 px, the panel switches to a condensed layout: each chat takes two lines, with its idle time and context beside its status.
- A selected chat whose provider has automatic compaction off says which provider, links to that setting, and shows its check in gray.
- The status bar item shows what automatic compaction is doing: how many chats are compacting now or soon, or how many `/compact` commands didn't run, with the chats, the rules and the last compaction in its tooltip. A chat whose `/compact` turn is running shows **Compacting now**.
- Each chat shows its context use as a bar across its row, with a mark where its rule starts compacting. The bar and the percentage turn warm once a chat passes that mark, and a chat below it no longer repeats its threshold in words.
- A chat row no longer lists its worktree. The project heading above it is enough.
- The panel has three tabs: **Chats**, **Rules** and **Activity**. On Rules, the rule reads as a sentence with its two numbers as fields, a green dot marks each provider that compacts automatically, and automatic compaction is an on/off switch. The dry run is on Activity.
- A loopback companion page is included for development.
- An icon, a cover and screenshots for the plugin directory, made from sample chats.
