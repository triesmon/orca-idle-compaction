# Verification

Checked locally on November 29, 2026 using Orca 1.4.281 build `41772918f9232e300ba4018a792b4a02a28e2680` on macOS and Node.js 22.23.4.

## Initial preview

- Queried the installed runtime over its existing authenticated Unix transport. The tested snapshot reported current context figures for every open local workspace chat. The UI distinguished working chats from open orchestration dispatches using the worker inventory's structured endpoint incarnation.
- In an Orca browser tab, temporarily saved a 1-minute, 1% policy, opted a chat into the local preview, and saw **Matches policy**. **Dry run** showed **Skipped** and **0 commands sent**. Restored 10 minutes, 60%, and zero opt-ins. The test never sent a conversation command to the selected workspace chat.
- Verified desktop and 390 px layouts, no horizontal overflow, and the activity card visible in the desktop viewport. A live write with a foreign origin returned 403. The process listened at `127.0.0.1:47128` only.
- `node --test` passed 10 tests covering policy defaults and persistence, disabled automatic mode, dispatch and pending state, journal races, stale or restarted runtime state, evidence correlation, and HTTP origin and host checks.
- Orca's installed `plugin validate` and `plugin check` both passed. These checks validate package structure and do not render the HTML frame. The running UI was exercised through the companion. Installing or opening a native panel still requires approval.

## Initial manual compaction check

The smoke test created floating Codex chats with synthetic prompts. The first was a read-only preflight because the general agent list omitted floating chats. The second used its exact new launch receipt and `agent.show` to verify location, confirmed one settled fixture turn and no queued or pending work, and sent one command to that disposable chat.

The local RPC reported `completed` as its acknowledgement. The subsequent journal scan found an accepted submission, one matching `/compact` message at sequence 13, a provider compaction marker at sequence 18 scoped to that command turn, successful turn completion, and final cursor sequence 19. The original fixture user and assistant messages were still present, and Orca reported an empty queue. The command was not retried.

## Orca 1.4.281 command handling

The installed runtime's `agentSession.conversationCommand` route treats the command as a user send. Its request names a runtime fence and operation ID. Inspection of the installed host and journal worker confirmed that the send-admission branch can still insert a queue card if work appears after preflight. The scheduler checks the journal cursor and idle state again immediately before sending, and takes a durable claim per chat turn to prevent duplicate attempts. Host-side conditional admission would close the remaining queue race.

## Automatic compaction check

- The scheduler sent one `/compact` after a disposable Codex chat reached its one-minute idle threshold, with no follow-up prompt. Orca acknowledged it, and the journal recorded the provider marker at sequence 17 and a successful command turn by sequence 18.
- The Orca browser checkbox persisted both on and off in an isolated companion. The main companion was left off with the existing Claude chat opt-in preserved. The native plugin manifest validated.
- All 13 tests passed, including a final journal change that prevents submission and an ambiguous response that is never retried for the same turn.

## Retained Claude worker release

- On the installed macOS Orca build, a disposable retained Claude Sonnet 5.5 worker completed `/compact` with the provider marker 19 seconds after its task turn. Orca archived and released that worker.
- A second disposable Sonnet 5.5 worker used the plugin service with an isolated one-minute idle policy and 1% context threshold. The scheduler submitted at 61 seconds and the matching provider marker and successful turn were recorded by 77 seconds. The raw release request was refused by Orca's orchestration mutation contract. After switching release to the bundled CLI, the scheduler recovered the existing attempt from journal evidence and verified the archived release without resubmitting `/compact`.
- The 18 local tests pass. Orca reports Idle Compaction 0.1.6 running with its existing approval.


## Stopped-turn compaction check

Checked on December 2, 2026 with Orca 1.4.287.

- A live Claude chat at 56% context had its last turn stopped. Orca recorded that turn as `interrupted` with outcome `cancellation`, and the plugin showed **Idle status unknown** instead of compacting it. The plugin now treats a stopped or failed turn as finished, as Orca does. A turn with no recorded ending still blocks compaction. It was the only open chat whose last turn ended without success.
- The first `/compact` after the update woke the chat's Claude Code session. The woken session reported two background shells from its previous run as a 0.1-second turn, so Orca refused the command with reason `turnActive`. The plugin did not resend for that turn. After four more idle minutes it sent again, Orca accepted it, and the turn finished with the provider marker. Context fell from 57% to 12%.
- The 28 local tests pass. Orca reports Idle Compaction running with its existing approval.

## Floating Workspace coverage

Checked on December 2, 2026 with Orca 1.4.287.

- Orca's chat inventory (`agent.list`) leaves out the Floating Workspace (`global-floating-terminal`), and so does `orca worktree ps`. Asking `agent.list` for that worktree returns nothing. Per-chat reads work on a floating chat: `agent.show` returns the same row shape with that worktree and no project, and history, options and ownership reads all answer.
- The plugin now finds floating chats with `session.tabs.list` for `id:global-floating-terminal`, then confirms each chat tab with `agent.show`. The plugin's read allowlist accepts that method only with exactly that selector. If the tab list fails, every other chat still shows.
- Side effects of `session.tabs.list`, checked in the installed app bundle:
  - It first runs Orca's chat tab restore, which runs once per Orca process and is reused after that. Orca runs it on its own when it opens a chat tab or a local client subscribes to chat status. Without a running chat host it changes no tabs.
  - It hydrates Orca's in-memory mobile tab view for the floating workspace. With the desktop window open, that covers only terminals owned by a remote or paired session.
  - It refreshes Orca's PTY records for that workspace, which has its own branch for the floating ID.
  - It mirrors live terminals of paired devices into that view, which is idempotent.
  - It records which client observed hosted pages. That map is bounded and cleared when nothing is unreconciled.
  - None of these launch agents, create, close or write tabs, or send messages. Orca's runtime also uses this method for its own confirmation reads.
- One live call took 2 ms and returned about 2 KB, listing one agent-session tab. A read-only `state` check with the new source listed the floating Claude chat under **Floating Workspace** with status **Compacting soon**, because it was past both its idle and context limits. Discovery added one tab-list read and one `agent.show` per refresh.
- The 34 local tests pass, including floating discovery, a failed tab list, a chat listed by both sources, scheduler compaction of a floating chat, and the selector guard.
- After installing, the scheduler sent `/compact` to that floating chat 31 seconds later. Orca accepted it, and the turn finished with the provider marker 45 seconds after that. Context fell from 31% to 9%. Orca reports Idle Compaction running with its existing approval.

## Worker window, attempts that didn't run, and settings changes

Checked on December 4, 2026 with Orca 1.4.288.

- Of four managed Claude workers the plugin had compacted, three took 106 to 122 seconds to compact and finished 6, 13 and 21 seconds after the five-minute worker window closed. The plugin required compaction to finish inside the window, so it never confirmed them and the workers stayed retained. The window now limits when compaction starts.
- Those three workers' processes have since exited, and Orca still lists them as retained. The plugin acts only on live workers, so it leaves them as they are.
- After a refused or unconfirmed `/compact`, the claim for that turn stops a second attempt, but the panel kept showing **Compacting soon**. It now shows **Compaction didn't run**, with a prompt to run `/compact` when the chat accepts the command. A read-only check of live state found none of the 32 open chats in that state, so only the tests cover it.
- An error reply from Orca to `/compact` was recorded as **Unconfirmed**. It is now recorded as **Refused**. A timeout or a dropped connection is still unconfirmed.
- A settings change made more than 45 seconds after the last read redrew the panel from that read, so every chat showed **Status unavailable** and the idle list emptied until the next refresh. A settings change now reads live state again when the last read is over 30 seconds old.
- The 37 local tests pass. Each of the three new tests fails when its fix is reverted.
- Not verified: whether Orca 1.4.288 reports an idle, settled worker with `stage.activity` of `done`, which the plugin requires before it compacts or releases one. The only live worker was busy throughout the check. One enrolled worker at 26% context was not released although its process stayed live for 77 minutes after its last turn, and the cause is unknown.

## Chats with a command still running

Checked on December 4, 2026 with Orca 1.4.288.

- A Claude chat at 63% context ended its turn with a preview server still running as a background command. Orca kept reporting the chat as `working`, so the plugin showed **Working** and never compacted it. Claude's rule was 4 minutes and 30%.
- Read live for that chat: the chat row's state was `working` with its update time fixed at the end of the turn, the journal had no active turn, and the journal's background report listed one live task of kind `command` with no tool operation.
- Read in the installed app bundle:
  - Orca reports a chat as working whenever its last turn is done and a child task is still live. It calls that mode monitoring. Neither chat read the plugin uses exposes the mode, so the plugin recognizes it from the journal's background report.
  - Orca refuses `/compact` with reason `backgroundTasksRunning` unless the provider's adapter allows compaction beside background tasks. Only the Claude adapter does. Claude's `/compact` goes to the running session as a message, so the session's commands keep running.
- The plugin now counts a chat as idle when every live child is a `command` or a `monitor` with no reported tool operation. A Claude chat in that state compacts. Any other provider's chat shows **Background commands**. Workflows, subagents, a wait on Orca workers, any other kind or state, and an incomplete report still block, shown as **Background work**.
- The chat was also a managed Claude worker. Orca lists such a worker with `stage.activity` of `working` and a `backgroundWait` entry naming its commands, so the plugin's settled check never passed and the worker was neither compacted nor closed. The plugin now compacts a worker in that state by Claude's ordinary rule and leaves it open. Closing still needs `activity` of `done` and a journal with nothing running.
- A read-only comparison of the installed and new source over the 31 open chats changed three labels and no outcomes. Two Claude chats with running workflows went from **Working** to **Background work**. A Codex chat with two background commands went from **Working** to **Background commands**.
- The 40 local tests pass. Removing any one of the new checks fails a test.
- After installing, Orca reports Idle Compaction running with its existing approval. The scheduler sent `/compact` to an ordinary idle Claude chat 4 minutes 22 seconds after its turn ended. Orca accepted it, and the turn finished 52 seconds later with the provider marker. Context fell from 65% to 11%.
- Not verified live: the chat was closed 22 minutes after its turn ended, before the fix was installed, and no other open Claude chat had only commands running. So the plugin has not yet sent `/compact` beside a running command, and that Orca accepts it there rests on the bundle reading above.
- A limit, also read in the bundle and not seen live: Orca stops reporting a worker as live once its last status is 30 minutes old. A worker whose command runs quietly for that long then shows **Worker chat**, and the plugin leaves it alone until its next turn.

## Status bar

Checked on December 5, 2026 with Orca 1.4.288.

- The status bar item now shows what automatic compaction is doing. After each pass it counts the chats compacting now, the ones due within their idle time, and the ones whose `/compact` didn't run, and its tooltip names them with the rules and the last compaction. It is hidden while automatic compaction is off, as before.
- A status bar click needs a `commands` contribution. Read in the installed app bundle: an update keeps its approval only when it adds no capability, execution profile or contribution entry, so a click action would need approval again. The item only changes through `statusBar.update`, and both installs today kept their approval.
- After installing, `orca plugin shot --status-bar` showed **Idle compaction on**. A read-only check found every selected Claude chat compacted, below 30% context, working or an exited worker, so nothing was due.
- The 47 local tests pass, including the summary across a pass that sends `/compact`, a running and a finished compaction, a countdown, a refusal, an unreachable Orca and automatic compaction turned off.
- Not seen live yet: the item's counts and warning, which need a chat that is due or whose `/compact` didn't run.
