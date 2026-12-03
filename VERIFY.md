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
