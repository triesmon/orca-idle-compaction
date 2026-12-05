# Idle Compaction for Orca

Sends `/compact` to Orca chats that sit idle with a large context, so the next turn starts from a summary instead of the whole history.

![The panel's three tabs: Chats lists idle chats with their context use and a countdown, Rules sets a rule per provider, and Activity shows a dry run](assets/panel.png)

## Install

You need macOS and Orca 1.4.281 or later in `/Applications`.

```sh
orca plugin install triesmon/orca-idle-compaction
```

Approve the access Orca asks for, then open **Idle Compaction** from Orca's right sidebar.

## Using it

- **Chats** lists idle chats by project, with each chat's idle time, context use and what happens next. Every chat starts selected. Uncheck one to leave it alone.
- **Rules** sets when a chat compacts: 4 minutes idle and 60% context by default, or a rule of your own for each provider. Automatic compaction stays off until you switch it on.
- **Activity** has a dry run, which shows which chats match without sending anything, and the recent compactions.

While automatic compaction is on, the plugin checks every 30 seconds, even with the panel closed, and the status bar shows what it's doing. It tries once per chat turn and rechecks the chat right before sending.

It works with every Orca chat provider and has been tested live with Claude and Codex. A Claude chat compacts even while a command it started, such as a dev server, keeps running. Other providers wait for the command to end.

## Claude workers (optional)

The bundled [Orca Idle Workers skill](skills/orca-idle-workers/SKILL.md) starts Claude orchestration workers that the plugin compacts and then closes:

```sh
ln -s /path/to/orca-idle-compaction/skills/orca-idle-workers ~/.agents/skills/orca-idle-workers
```

For a worker started another way with `--keep-open`, choose **Close worker when finished** on its row. Either way, its chat must stay selected and automatic compaction must be on for Claude. A worker closes only after it succeeds and goes idle, and it stays open if anything doesn't check out.

## Access and privacy

Orca's plugin API can't yet read a chat's context or send `/compact`, so the plugin asks for full access (`trusted-worker`) and talks to Orca's local RPC socket. It also asks for its own storage, for your rules and opt-outs. With that access, it only:

- reads Orca's socket and token from `~/Library/Application Support/orca/orca-runtime.json`, after checking that only you can read them, and uses the token only on that socket
- calls a fixed set of Orca read methods (status, chats with their options and history, handoff status, orchestration workers and the Floating Workspace's tabs) and sends one command, `/compact`
- runs `orca orchestration worker-release` for a Claude worker you chose to close
- keeps a claim file per attempt, so no turn gets `/compact` twice, and a Unix socket only you can use, in `~/Library/Application Support/Orca Idle Compaction/`

It makes no network requests and collects no analytics.

## Limitations

- macOS only, and only chats on this Mac. Agents in terminals and chats on SSH or paired hosts are left alone.
- It relies on Orca's internal RPC methods, which can change between releases.

## Development

You need Node.js 22.

```sh
node --test
orca plugin validate .
orca plugin dev watch .   # load this folder into Orca and stream its logs
```

`node src/server.mjs` serves the panel at [127.0.0.1:47128](http://127.0.0.1:47128/). Run from an Orca workspace, `node scripts/smoke.mjs --create-disposable` compacts one throwaway Codex chat end to end. [VERIFY.md](VERIFY.md) records past live checks. To release, raise `version` in `orca-plugin.json`, add the release to [CHANGELOG.md](CHANGELOG.md) and push a `vX.Y.Z` tag.

## License

[MIT](LICENSE)
