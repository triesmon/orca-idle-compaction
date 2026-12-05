# Idle Compaction for Orca

Sends `/compact` to Orca chats that sit idle with a large context, so the next turn starts from a summary instead of the full history. A sidebar panel shows each chat's idle time and context use, with rules per provider, a per-chat opt-out and a dry run.

This is a community plugin for Orca on macOS. Orca's plugin API can't yet read a chat's context or send `/compact`, so the plugin needs full access and talks to Orca's local RPC socket. [Access and privacy](#access-and-privacy) lists everything it touches.

## Install

You need macOS and Orca 1.4.281 or later in `/Applications`.

```sh
orca plugin install triesmon/orca-idle-compaction
```

Approve the access Orca asks for, then open the panel from Orca's right sidebar or with `orca plugin open triesmon.idle-compaction --panel idle-compaction`.

## Using it

The panel lists idle chats by project, with each chat's model, idle time, context use and status. **Show all chats** lists every open local chat.

- **Rules:** the default is 4 minutes idle and 60% context. Choose a provider to give it its own rule.
- **Opt-out:** every chat starts selected. Uncheck one to leave it alone.
- **Dry run:** shows which chats match their rule, without sending anything.
- **Automatic compaction:** off until you turn it on for a provider. While it's on, the plugin checks selected chats every 30 seconds, even with the panel closed, and a chat about to compact counts down on its row.

Idle time starts when a chat's last turn ends, whether it finished, failed or was stopped. Right before sending, the plugin rechecks the chat's history, and it tries at most once per turn. If new work starts just after that check, Orca can queue `/compact` behind it.

A chat whose last turn left a shell command or monitor running, such as a dev server, still counts as idle. Orca accepts `/compact` beside those only in a Claude chat, so a Claude chat compacts while the command runs, and any other chat shows **Background commands** until it ends. A chat with subagents or workflows running shows **Background work** and waits for them.

Orca offers `/compact` for all of its chat providers: Claude, Codex, OpenCode, OpenCode 2, Pi, Grok and OMP. The plugin has been tested live with Claude and Codex.

## Claude workers (optional)

The bundled [Orca Idle Workers skill](skills/orca-idle-workers/SKILL.md) starts local Claude orchestration workers that the plugin compacts and then closes. Link the whole folder into your agent skills directory:

```sh
ln -s /path/to/orca-idle-compaction/skills/orca-idle-workers ~/.agents/skills/orca-idle-workers
```

For a Claude worker started some other way with `--keep-open`, choose **Close worker when finished** on its row. Either way, its chat must stay selected and automatic compaction must be on for Claude. The plugin closes a worker only after it reports success and goes idle (Claude's idle time, capped at three minutes). If its context is over Claude's threshold, `/compact` has to finish first. If anything doesn't check out, the worker stays open.

A worker that left a command running stays open, because closing it would end the command. Until the command ends, its chat compacts like any other Claude chat.

## Access and privacy

Orca asks you to approve full access (`trusted-worker`), which runs a background worker with your user's access to the machine, and the plugin's own storage (`storage:own`) for your rules, opt-outs and worker enrollments. With that access, the plugin only:

- reads `~/Library/Application Support/orca/orca-runtime.json` for Orca's local RPC socket and token, after checking that they belong to you and other users can't read them, and sends the token only to that socket
- calls a fixed list of Orca read methods: status, the chat list and details, chat options and history, handoff status, orchestration workers, and the Floating Workspace's tab list
- sends one command, `/compact`
- runs `orca orchestration worker-release` from Orca's bundled CLI, only for a Claude worker you chose to close
- writes a small claim file per attempt under `~/Library/Application Support/Orca Idle Compaction/`, so a turn never gets `/compact` twice
- listens on a Unix socket in that folder, which only you can use, for the worker launcher

It makes no network requests and collects no analytics.

## Limitations

- macOS only, with Orca's standard desktop profile.
- Only chats on this Mac. Chats on SSH or paired hosts and agents in terminals are left alone.
- The RPC methods it uses are internal to Orca and can change between releases.

## Development

The tests and the companion page need Node.js 22.

```sh
node --test                    # or: orca plugin test .
orca plugin validate .
orca plugin dev watch .        # load this folder into Orca and stream its logs
```

- `node src/server.mjs` serves the same panel and scheduler at [127.0.0.1:47128](http://127.0.0.1:47128/), with its own rules.
- `node scripts/smoke.mjs --create-disposable`, run from an Orca workspace, compacts one throwaway Codex chat end to end. [VERIFY.md](VERIFY.md) records past live checks.
- To release, raise `version` in `orca-plugin.json`, add the release to [CHANGELOG.md](CHANGELOG.md) and push a `vX.Y.Z` tag. Orca installs the newest tag.

## License

[MIT](LICENSE)
