import test from "node:test";
import assert from "node:assert/strict";
import { createService, InputError } from "../src/service.mjs";
import { readRuntime } from "../src/runtime.mjs";
import {
  compactionEvents, confirmedWorkerCompact, evaluate, extractContext, workerInventory, DEFAULT_SETTINGS
} from "../src/policy.mjs";
import { chatStatus, countdown } from "../src/chat-status.mjs";

const id = "10000000-0000-4000-8000-000000000001";
const now = Date.now();
const once = { startedAt: now - 1_500_000, completedAt: now - 1_200_000, outcome: "success", state: "completed" };
const agent = { kind: "chat", hostId: "local", orcaSessionId: id, updatedAt: once.completedAt, agent: "codex", state: "done", title: "Synthetic session", workspace: "Test" };
const page = {
  sessionId: id, epoch: "epoch", direction: "tail", liveCursor: { epoch: "epoch", sequence: 9 },
  fence: 2, hostNow: now, hasNewer: false, working: false, submissions: [], items: [],
  latestTurn: { itemId: "settled-turn", turn: once }, queuedMessages: [], actionablePromptIds: [], queuePause: null,
  nextQueuedMessageId: null, backgroundTasks: null
};
const options = {
  contextUsage: { current: { used: { kind: "report", capturedAt: once.completedAt, percentage: 72, usedTokens: 7200, windowTokens: 10000 } } },
  conversationCommands: ["clear", "compact"], sessionNeverStarted: false
};
const handoff = { owner: "native", phase: "idle", direction: null, stage: null, operationId: null };
const workers = { page: { total: 0, hasMore: false, nextCursor: null }, workers: [] };
const liveRuntime = { runtimeId: "runtime", version: "1.4.282" };
const emptyWorkerDock = {
  state: "monitoring", workerDock: { revision: "run:22", open: false }, supportsTaskStop: true, children: []
};
// What Orca reports for a chat whose last turn left a dev server running. A chat with no workers has no dock.
const serverStarted = now - 2_400_000;
const serverTask = {
  id: "task-server", kind: "command", description: "Serve the build for review", state: "working",
  startedAt: serverStarted, stoppable: true
};
const serverChild = {
  id: "child-server", providerId: "task-server", kind: "command", description: "Serve the build for review",
  state: "working", membership: "live", firstObservedAt: serverStarted, observedAt: serverStarted, stoppable: true,
  invocation: { invocationId: "toolu_server", generation: 1 }
};
const serverOnly = { state: "monitoring", tasks: [serverTask], supportsTaskStop: true, children: [serverChild] };

function fixture(override = {}) {
  let settings = override.settings ?? null;
  let historyReads = 0;
  const calls = [];
  const store = {
    get: async () => settings,
    set: async next => { settings = next; }
  };
  const api = {
    verify: override.verify ?? (async () => liveRuntime),
    claim: override.claim,
    claimed: override.claimed,
    compact: override.compact,
    releaseWorker: override.releaseWorker,
    read: async (method, params, runtimeId) => {
      calls.push(method);
      assert.equal(runtimeId, "runtime");
      switch (method) {
        case "agent.list": return { agents: override.agents ?? [override.agent ?? agent], truncated: override.truncated ?? false };
        case "session.tabs.list":
          assert.deepEqual(params, { worktree: "id:global-floating-terminal" });
          return override.floatingTabs ? override.floatingTabs() : { worktree: "global-floating-terminal", tabs: [] };
        case "agent.show": {
          const shown = override.shown?.[params.id];
          if (!shown) throw new Error(`No agent ${params.id}`);
          return shown;
        }
        case "orchestration.workerList": return override.workers ?? workers;
        case "agentSession.history": {
          await override.beforeHistoryRead?.();
          const current = { ...page, sessionId: params.sessionId, hostNow: Date.now(), ...override.page };
          historyReads++;
          const changes = historyReads === 3 ? override.thirdPage : historyReads % 2 === 0 ? override.secondPage : null;
          return { ok: true, page: { ...current, ...changes } };
        }
        case "agentSession.handoffStatus": return override.handoff ?? handoff;
        case "agentSession.options": return override.options ?? options;
        default: assert.fail(`Unexpected RPC: ${method}`);
      }
    }
  };
  return { handle: createService(store, api), calls, settings: () => settings };
}

test("defaults to 4 min and 60% with all chats selected and automatic off for all providers", async () => {
  const { handle, calls } = fixture({
    agents: [agent, { ...agent, agent: "claude", orcaSessionId: id.replace(/1$/, "2") }],
    claim: async () => assert.fail("Automatic compaction is off by default."),
    compact: async () => assert.fail("Automatic compaction is off by default.")
  });
  const result = await handle("state");
  assert.deepEqual(result.settings, { idleMinutes: 4, contextPercent: 60, providerPolicies: {} });
  assert.equal(result.chats.length, 2);
  assert.ok(result.chats.every(chat => chat.optedIn && !chat.automatic));
  assert.equal(result.auto.enabled, false);
  assert.equal(result.auto.active, false);
  const reads = calls.length;
  await handle("tick");
  assert.equal(calls.length, reads);
});

test("reports the chat's current model and never substitutes a catalog alias", async () => {
  const models = [{ id: "opus", label: "Opus" }, { id: "gpt-6.2-sol", label: "GPT 6.2 Sol" }];
  for (const [id, label] of [
    ["gpt-6.2-sol", "GPT 6.2 Sol"],
    ["claude-opus-5-5", "Opus 5.5"],
    ["vendor/custom-model", "vendor/custom-model"]
  ]) {
    const { handle } = fixture({ options: { ...options, current: { model: id }, models } });
    assert.deepEqual((await handle("state")).chats[0].model, { id, label });
  }
  const { handle } = fixture({ options: { ...options, models } });
  assert.equal((await handle("state")).chats[0].model, null);
});

test("reports each chat's Orca project, and none for a chat in a standalone folder", async () => {
  const chatId = n => id.replace(/1$/, String(n));
  const { handle } = fixture({ agents: [
    { ...agent, orcaSessionId: chatId(1), repo: "sample-app", worktreeId: "repo-id::/repos/sample-app", workspace: "Feature work" },
    { ...agent, orcaSessionId: chatId(2), worktreeId: "folder:folder-id", workspace: "Notes" },
    { ...agent, orcaSessionId: chatId(3), repo: " ", workspace: "Scratch" }
  ] });
  const chats = Object.fromEntries((await handle("state")).chats.map(chat => [chat.id, chat]));
  assert.deepEqual([chats[chatId(1)].project, chats[chatId(1)].workspace], ["sample-app", "Feature work"]);
  assert.deepEqual([chats[chatId(2)].project, chats[chatId(2)].workspace], [null, "Notes"]);
  assert.equal(chats[chatId(3)].project, null);
});

const floatingId = id.replace(/1$/, "7");
const floatingPlace = {
  ...agent, orcaSessionId: floatingId, agent: "claude", title: "Floating chat",
  worktreeId: "global-floating-terminal", workspace: "global-floating-terminal"
};
const floatingTabs = () => ({ worktree: "global-floating-terminal", tabs: [
  { type: "terminal", id: "terminal-tab" },
  { type: "agent-session", id: `agent-session:${floatingId}`, sessionId: floatingId, agent: "claude" },
  { type: "agent-session", id: "agent-session:unknown", sessionId: id.replace(/1$/, "8"), agent: "claude" },
  { type: "agent-session", id: "agent-session:bad", sessionId: "not-a-session" }
] });

test("lists Floating Workspace chats, which Orca's chat inventory leaves out", async () => {
  const { handle, calls } = fixture({
    floatingTabs,
    shown: { [floatingId]: { orcaSessionId: floatingId, kind: "chat", places: [
      floatingPlace, { ...floatingPlace, worktreeId: "repo-id::/repos/elsewhere", workspace: "Elsewhere" }
    ] } }
  });
  const chats = (await handle("state")).chats;
  assert.deepEqual(chats.map(chat => [chat.title, chat.workspace, chat.project]), [
    ["Synthetic session", "Test", null], ["Floating chat", "Floating Workspace", null]
  ]);
  // One check per chat tab with a session ID. A chat Orca can't show is left out.
  assert.equal(calls.filter(method => method === "agent.show").length, 2);
});

test("a floating chat is compacted like any other, and listed once if Orca's inventory has it too", async () => {
  const commands = [];
  const { handle } = fixture({
    settings: { ...DEFAULT_SETTINGS, automatic: true },
    agents: [floatingPlace],
    floatingTabs,
    shown: { [floatingId]: { orcaSessionId: floatingId, kind: "chat", places: [floatingPlace] } },
    claim: async () => async () => {},
    compact: async (_, envelope) => commands.push(envelope.sessionId)
  });
  assert.deepEqual((await handle("state")).chats.map(chat => chat.id), [floatingId]);
  await handle("tick");
  assert.deepEqual(commands, [floatingId]);
});

test("every other chat still shows when Orca can't list the Floating Workspace", async () => {
  const { handle } = fixture({ floatingTabs: () => { throw new Error("Orca refused the request."); } });
  const result = await handle("state");
  assert.equal(result.runtime.error, null);
  assert.deepEqual(result.chats.map(chat => chat.id), [id]);
});

test("reads Orca's tab list only for the Floating Workspace", async () => {
  for (const params of [{ worktree: "id:repo-id::/repos/sample-app" }, {}, null,
    { worktree: "id:global-floating-terminal", extra: true }]) {
    await assert.rejects(readRuntime("session.tabs.list", params), /Unsupported Orca read/);
  }
  await assert.rejects(readRuntime("session.tabs.listAll", null), /Unsupported Orca read/);
});

test("persists deselection, selects new chats, and rejects invalid or unlisted changes", async () => {
  const agents = [agent];
  const { handle, settings } = fixture({ agents });
  await handle("state");
  let result = await handle("settings", { action: "opt-in", id, value: false });
  assert.equal(result.chats[0].optedIn, false);
  assert.equal(result.chats[0].evaluation.label, "Excluded");
  await handle("settings", { action: "policy", idleMinutes: 35, contextPercent: 80 });
  assert.deepEqual(settings(), {
    idleMinutes: 35, contextPercent: 80, automatic: false, optedOut: [id], providerPolicies: {}, providerAutomatic: {},
    managedWorkers: {}
  });
  const newId = id.replace(/1$/, "2");
  await assert.rejects(handle("settings", { action: "opt-in", id: newId, value: true }), InputError);
  await assert.rejects(handle("settings", { action: "policy", idleMinutes: 0, contextPercent: 101 }), InputError);
  await assert.rejects(handle("settings", { action: "enable-auto" }), InputError);
  agents.push({ ...agent, orcaSessionId: newId });
  result = await handle("dry-run");
  assert.deepEqual(result.dryRun.entries.map(entry => entry.id), [newId]);
  result = await handle("settings", { action: "opt-in", id, value: true });
  assert.equal(result.chats[0].evaluation.label, "Waiting for idle time");
  assert.deepEqual(settings().optedOut, []);
});

test("older saved selections keep their exact scope after an update", async () => {
  const otherId = id.replace(/1$/, "2");
  const commands = [];
  const { handle } = fixture({
    settings: { idleMinutes: 4, contextPercent: 60, automatic: true, optedIn: [id] },
    agents: [agent, { ...agent, orcaSessionId: otherId }],
    claim: async () => async () => {},
    compact: async (_, envelope) => commands.push(envelope.sessionId)
  });
  const result = await handle("state");
  assert.deepEqual(result.chats.map(chat => chat.optedIn), [true, false]);
  await handle("tick");
  assert.deepEqual(commands, [id]);
  await handle("settings", { action: "automatic", value: false });
  await handle("settings", { action: "opt-in", id, value: false });
  assert.ok((await handle("state")).chats.every(chat => !chat.optedIn));
});

test("an older empty selection adopts the new default and clears enabled switches", async () => {
  const { handle, calls } = fixture({
    settings: { idleMinutes: 8, contextPercent: 70, automatic: true, optedIn: [],
      providerAutomatic: { codex: true, claude: false } },
    claim: async () => assert.fail("The migrated empty policy must stay inactive."),
    compact: async () => assert.fail("The migrated empty policy must stay inactive.")
  });
  const view = await handle("state");
  assert.equal(view.chats[0].optedIn, true);
  assert.equal(view.chats[0].automatic, false);
  assert.equal(view.auto.active, false);
  assert.equal(view.auto.enabled, false);
  assert.deepEqual(view.auto.overrides, { claude: false });
  assert.equal(view.settings.idleMinutes, 8);
  assert.equal(view.settings.contextPercent, 70);
  const reads = calls.length;
  await handle("tick");
  assert.equal(calls.length, reads);
});

test("provider policies override legacy defaults only for matching chats and can be reset", async () => {
  const claudeId = id.replace(/1$/, "2");
  const openCodeId = id.replace(/1$/, "3");
  const optedIn = [id, claudeId, openCodeId];
  const { handle, settings } = fixture({
    settings: { idleMinutes: 10, contextPercent: 60, optedIn },
    agents: [agent, { ...agent, agent: "claude", orcaSessionId: claudeId },
      { ...agent, agent: "opencode2", orcaSessionId: openCodeId }]
  });
  let result = await handle("state");
  const labels = () => Object.fromEntries(result.chats.map(row => [row.provider, row.evaluation.label]));
  assert.deepEqual(labels(), { codex: "Matches policy", claude: "Matches policy", opencode2: "Matches policy" });

  const override = (provider, rule) => handle("settings", { action: "provider-policy", provider, rule });
  const claudeRule = { idleMinutes: 54, contextPercent: 65 };
  const openCodeRule = { idleMinutes: 12, contextPercent: 80 };
  await override("claude", claudeRule);
  await override("opencode2", openCodeRule);
  result = await handle("dry-run");
  assert.deepEqual(labels(), { codex: "Matches policy", claude: "Waiting for idle time", opencode2: "Below threshold" });
  assert.deepEqual(result.dryRun.entries.map(entry => entry.matchesPolicy), [true, false, false]);
  result = await handle("dry-run", { provider: "claude" });
  assert.equal(result.dryRun.provider, "claude");
  assert.deepEqual(result.dryRun.entries.map(entry => entry.id), [claudeId]);
  await assert.rejects(handle("dry-run", { provider: "__proto__" }), InputError);
  assert.deepEqual(settings(), { idleMinutes: 10, contextPercent: 60, automatic: false, selectedOnly: optedIn,
    providerPolicies: { claude: claudeRule, opencode2: openCodeRule }, providerAutomatic: {}, managedWorkers: {} });

  result = await handle("settings", { action: "policy", idleMinutes: 10, contextPercent: 75 });
  assert.deepEqual(labels(), { codex: "Below threshold", claude: "Waiting for idle time", opencode2: "Below threshold" });
  result = await override("claude", null);
  assert.deepEqual(labels(), { codex: "Below threshold", claude: "Below threshold", opencode2: "Below threshold" });
  assert.equal(result.chats.find(row => row.provider === "claude").policyOverride, null);
  assert.deepEqual(settings().providerPolicies, { opencode2: openCodeRule });
  await assert.rejects(override("opencode2", { ...openCodeRule, idleMinutes: 0 }), InputError);
  await assert.rejects(override("__proto__", claudeRule), InputError);
  await assert.rejects(override("unlisted", claudeRule), InputError);
});

test("dry run shows policy matches as skipped and performs read RPCs only", async () => {
  const { handle, calls } = fixture();
  const result = await handle("dry-run");
  assert.equal(result.chats[0].evaluation.label, "Matches policy");
  assert.equal(result.dryRun.entries[0].matchesPolicy, true);
  assert.equal(result.dryRun.entries[0].kind, "skipped");
  assert.equal(result.auto.available, false);
  assert.equal(calls.some(call => call.endsWith("conversationCommand")), false);
});

test("the scheduler sends only when enabled and never retries an unconfirmed attempt for the same turn", async () => {
  const attempts = new Set();
  const commands = [];
  const { handle } = fixture({
    claim: async (chatId, turnId) => {
      const key = `${chatId}/${turnId}`;
      if (attempts.has(key)) return null;
      attempts.add(key);
      return async () => attempts.delete(key);
    },
    compact: async (runtimeId, envelope) => {
      commands.push(envelope);
      assert.equal(runtimeId, "runtime");
      throw new Error("Transport outcome unknown.");
    }
  });

  assert.equal((await handle("state")).auto.enabled, false);
  await handle("tick");
  assert.equal(commands.length, 0);
  assert.equal((await handle("settings", { action: "automatic", value: true })).auto.enabled, true);
  await handle("settings", { action: "opt-in", id, value: false });
  await handle("tick");
  assert.equal(commands.length, 0);
  await handle("settings", { action: "opt-in", id, value: true });
  await handle("dry-run", { provider: "codex" });
  assert.equal(commands.length, 0);
  await handle("tick");
  await handle("tick");
  assert.equal(commands.length, 1);
  assert.equal(commands[0].sessionId, id);
  assert.equal(commands[0].expectedRuntimeFence, page.fence);
  assert.match(commands[0].payloadFingerprint, /^[0-9a-f]{64}$/);
  assert.equal((await handle("state")).activity[0].kind, "unconfirmed");
  await handle("settings", { action: "automatic", value: false });
  await handle("tick");
  assert.equal(commands.length, 1);
});

test("the status bar summary follows the scheduler's passes and reads nothing itself", async () => {
  const attempts = new Set();
  const key = (chatId, turnId) => `${chatId}/${turnId}`;
  let answer = { ok: true, value: { state: "completed" } };
  const input = {
    settings: { ...DEFAULT_SETTINGS, automatic: true },
    claim: async (chatId, turnId) => {
      if (attempts.has(key(chatId, turnId))) return null;
      attempts.add(key(chatId, turnId));
      return async () => attempts.delete(key(chatId, turnId));
    },
    claimed: async (chatId, turnId) => attempts.has(key(chatId, turnId)),
    compact: async () => answer
  };
  const { handle, calls } = fixture(input);
  const counts = summary => [summary.compacting, summary.soon.map(entry => entry.title), summary.failed, summary.watched];

  // Before any pass it has the rule and nothing to count, and the summary itself never reads Orca.
  assert.deepEqual(await handle("status"), {
    active: true, error: false, rules: [{ name: null, idleMinutes: 4, contextPercent: 60 }], off: [], watched: null,
    compacting: [], soon: [], failed: [], last: null
  });
  assert.equal(calls.length, 0);

  // The pass that sends /compact counts the chat as compacting.
  await handle("tick");
  assert.deepEqual(counts(await handle("status")), [["Synthetic session"], [], [], 1]);

  // While the /compact turn runs, the chat says so in the panel and the summary.
  input.page = {
    working: true, latestTurn: { itemId: "compact-turn", turn: { startedAt: now, state: "running", userItemId: "compact-command" } },
    items: [{ itemId: "compact-command", sequence: 7, body: { kind: "message", command: { name: "compact" } } }]
  };
  assert.deepEqual((await handle("state")).chats[0].status, { label: "Compacting now", tone: "scheduled" });
  await handle("tick");
  assert.deepEqual(counts(await handle("status")), [["Synthetic session"], [], [], 1]);

  // Once it finishes with the provider marker, the chat counts as compacted.
  const done = { ...once, startedAt: now - 60_000, completedAt: now - 30_000, userItemId: "compact-command" };
  input.page = {
    latestTurn: { itemId: "compact-turn", turn: done },
    items: [
      { itemId: "compact-command", sequence: 7, body: { kind: "message", command: { name: "compact" } } },
      { itemId: "compact-turn", sequence: 8, body: { kind: "turn", ...done } },
      { itemId: "marker", sequence: 9, body: { kind: "status", presentation: "compaction" }, turnScope: { kind: "turn", turnItemId: "compact-turn" } }
    ]
  };
  await handle("tick");
  let summary = await handle("status");
  assert.deepEqual(counts(summary), [[], [], [], 1]);
  assert.deepEqual(summary.last, { title: "Synthetic session", at: done.completedAt });

  // A recent turn counts as due soon, with the time its idle wait ends.
  const recent = { ...once, startedAt: now - 120_000, completedAt: now - 60_000 };
  input.page = { latestTurn: { itemId: "recent-turn", turn: recent } };
  input.options = { ...options, contextUsage: { current: { used: { ...options.contextUsage.current.used, capturedAt: recent.completedAt } } } };
  await handle("tick");
  summary = await handle("status");
  assert.deepEqual(counts(summary), [[], ["Synthetic session"], [], 1]);
  assert.equal(summary.soon[0].until, recent.completedAt + 4 * 60_000);

  // A refused /compact counts as not run, on that pass and the passes after it.
  answer = Promise.reject(Object.assign(new Error("Orca refused the request."), { refused: true }));
  answer.catch(() => {});
  input.compact = async () => answer;
  input.page = { latestTurn: { itemId: "later-turn", turn: once } };
  delete input.options;
  const refusing = fixture(input);
  await refusing.handle("tick");
  assert.deepEqual(counts(await refusing.handle("status")), [[], [], ["Synthetic session"], 1]);
  await refusing.handle("tick");
  assert.deepEqual(counts(await refusing.handle("status")), [[], [], ["Synthetic session"], 1]);

  // A pass that can't read Orca is reported, and turning automatic compaction off clears the summary.
  input.verify = async () => { throw new Error("Could not connect to Orca."); };
  const offline = fixture(input);
  await assert.rejects(offline.handle("tick"));
  assert.equal((await offline.handle("status")).error, true);
  const off = fixture({ ...input, settings: DEFAULT_SETTINGS });
  await off.handle("tick");
  assert.equal((await off.handle("status")).active, false);
});

test("the status bar summary names the rules that apply", async () => {
  const claudeOnly = fixture({
    settings: { ...DEFAULT_SETTINGS, providerAutomatic: { claude: true }, providerPolicies: { claude: { idleMinutes: 4, contextPercent: 30 } } },
    claim: assert.fail, compact: assert.fail
  });
  const first = await claudeOnly.handle("status");
  assert.deepEqual([first.rules, first.off], [[{ name: "Claude", idleMinutes: 4, contextPercent: 30 }], []]);
  const allButCodex = fixture({
    settings: { ...DEFAULT_SETTINGS, automatic: true, providerAutomatic: { codex: false } },
    claim: assert.fail, compact: assert.fail
  });
  const second = await allButCodex.handle("status");
  assert.deepEqual([second.rules, second.off], [[{ name: null, idleMinutes: 4, contextPercent: 60 }], ["Codex"]]);
});

test("a chat whose one /compact didn't run says so, and a reply that refuses it is reported as refused", async () => {
  const attempts = new Set();
  const key = (chatId, turnId) => `${chatId}/${turnId}`;
  const { handle } = fixture({
    settings: { ...DEFAULT_SETTINGS, automatic: true },
    claim: async (chatId, turnId) => {
      if (attempts.has(key(chatId, turnId))) return null;
      attempts.add(key(chatId, turnId));
      return async () => attempts.delete(key(chatId, turnId));
    },
    claimed: async (chatId, turnId) => attempts.has(key(chatId, turnId)),
    compact: async () => { throw Object.assign(new Error("Orca refused the request."), { refused: true }); }
  });
  assert.equal((await handle("state")).chats[0].status.label, "Compacting soon");
  await handle("tick");
  const result = await handle("dry-run");
  const [chat] = result.chats;
  assert.deepEqual(chat.status, { label: "Compaction didn't run", tone: "attention", hint: "Run /compact in this chat." });
  assert.equal(chat.idle, true);
  assert.equal(chat.evaluation.match, false);
  assert.deepEqual(result.dryRun.entries.map(entry => [entry.matchesPolicy, entry.detail]),
    [[false, "Compaction didn't run · Run /compact in this chat."]]);
  assert.equal(result.activity[0].kind, "refused");

  // Another turn clears it: the claim belongs to the earlier turn.
  const moved = fixture({
    settings: { ...DEFAULT_SETTINGS, automatic: true },
    page: { latestTurn: { itemId: "later-turn", turn: once } },
    claim: assert.fail, compact: assert.fail,
    claimed: async (chatId, turnId) => attempts.has(key(chatId, turnId))
  });
  assert.equal((await moved.handle("state")).chats[0].status.label, "Compacting soon");
});

test("a settings change reads live state again once the last read is too old to evaluate", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { handle, calls } = fixture();
  assert.equal((await handle("state")).chats[0].status.label, "Automatic compaction off");
  let reads = calls.length;
  let result = await handle("settings", { action: "policy", idleMinutes: 5, contextPercent: 60 });
  assert.equal(calls.length, reads, "a recent read is reused");

  t.mock.timers.tick(50_000);
  result = await handle("settings", { action: "policy", idleMinutes: 6, contextPercent: 60 });
  assert.ok(calls.length > reads, "an old read is replaced");
  assert.equal(result.chats[0].idle, true);
  assert.equal(result.chats[0].status.label, "Automatic compaction off");
  assert.equal(result.settings.idleMinutes, 6);
});

test("a journal change in the last read releases the claim without submitting", async () => {
  let releases = 0;
  const { handle } = fixture({
    settings: { ...DEFAULT_SETTINGS, automatic: true },
    thirdPage: { working: true },
    claim: async () => async () => { releases++; },
    compact: async () => assert.fail("A new turn started before submission.")
  });
  await handle("tick");
  assert.equal(releases, 1);
});

test("a dock-only chat can compact unless the final journal read reports background work", async () => {
  for (const [backgroundTasks, expectedCommands] of [
    [emptyWorkerDock, 1],
    [{ ...emptyWorkerDock, children: [{}] }, 0],
    [{ ...emptyWorkerDock, tasks: [{}] }, 0],
    [{ ...emptyWorkerDock, incomplete: true }, 0]
  ]) {
    let commands = 0;
    let releasedClaims = 0;
    const { handle } = fixture({
      settings: { ...DEFAULT_SETTINGS, automatic: true },
      page: { backgroundTasks: emptyWorkerDock },
      thirdPage: { backgroundTasks },
      claim: async () => async () => { releasedClaims++; },
      compact: async () => {
        commands++;
        return { ok: true, value: { state: "completed" } };
      }
    });
    await handle("tick");
    assert.equal(commands, expectedCommands);
    assert.equal(releasedClaims, 1 - expectedCommands);
  }
});

test("a Claude chat with only background commands compacts, though Orca reports it as working", async () => {
  const claude = { ...agent, agent: "claude", state: "working" };
  const monitor = { ...serverChild, id: "child-monitor", providerId: "task-monitor", kind: "monitor", state: "monitoring" };
  const beside = { backgroundTasks: serverOnly };
  for (const [name, override, label] of [
    ["a dev server", { agent: claude, page: beside }, "Matches policy"],
    ["a monitor beside it", { agent: claude, page: { backgroundTasks: { ...serverOnly, children: [serverChild, monitor] } } }, "Matches policy"],
    ["a worker dock beside it", { agent: claude, page: { backgroundTasks: { ...emptyWorkerDock, ...serverOnly } } }, "Matches policy"],
    ["a row Orca already reports as done", { agent: { ...claude, state: "done" }, page: beside }, "Matches policy"],
    // Orca refuses /compact for every other provider until the commands end.
    ["another provider", { agent: { ...agent, state: "working" }, page: beside }, "Background commands"],
    ["nothing in the background to explain working", { agent: claude }, "Working"],
    ["only a worker dock to explain working", { agent: claude, page: { backgroundTasks: emptyWorkerDock } }, "Working"],
    ["a turn running beside the server", { agent: claude, page: { ...beside, working: true } }, "Working"],
    ["a prompt waiting beside the server", { agent: { ...claude, state: "waiting" }, page: beside }, "Needs input"],
    ["a turn with no recorded ending", { agent: claude,
      page: { ...beside, latestTurn: { itemId: "settled-turn", turn: { ...once, state: "running", outcome: undefined } } } },
    "Idle state unconfirmed"]
  ]) {
    const compacts = label === "Matches policy";
    let commands = 0;
    const { handle } = fixture({
      settings: { ...DEFAULT_SETTINGS, automatic: true }, ...override,
      claim: async () => async () => {},
      compact: async () => {
        commands++;
        return { ok: true, value: { state: "completed" } };
      }
    });
    const [chat] = (await handle("state")).chats;
    assert.equal(chat.evaluation.label, label, name);
    assert.equal(chat.idle, compacts, name);
    if (compacts) assert.equal(chat.status.label, "Compacting soon", name);
    await handle("tick");
    assert.equal(commands, compacts ? 1 : 0, name);
  }
});

test("background agents, workflows, worker waits and unreadable reports hold a Claude chat back", async () => {
  const claude = { ...agent, agent: "claude", state: "working" };
  const beside = change => ({ ...serverOnly, children: [serverChild, { ...serverChild, id: "child-other", ...change }] });
  const workerWait = { toolName: "Bash", input: "orca orchestration check --wait", basis: "reported", observedAt: now };
  for (const [name, backgroundTasks] of [
    ["a workflow", beside({ kind: "workflow" })],
    ["a subagent", beside({ kind: "agent" })],
    ["a kind Orca couldn't name", beside({ kind: "unknown" })],
    ["a wait on Orca workers", beside({ operation: workerWait })],
    ["a task that reports the tool it is running", beside({ operation: { toolName: "Read", basis: "reported", observedAt: now } })],
    ["a command waiting on an answer", beside({ state: "waiting" })],
    ["a command Orca can't verify", beside({ state: "unverifiable" })],
    ["a finished task that still owns work", beside({ membership: "settled", state: "done" })],
    ["a task Orca no longer counts as live", beside({ membership: "settled" })],
    ["a workflow in the task list", { ...serverOnly, tasks: [serverTask, { ...serverTask, id: "task-other", kind: "workflow" }] }],
    ["tasks with no children", { ...serverOnly, children: [] }],
    ["an incomplete report", { ...serverOnly, incomplete: true }],
    ["a state other than monitoring", { ...serverOnly, state: "working" }]
  ]) {
    let commands = 0;
    let releasedClaims = 0;
    const base = {
      settings: { ...DEFAULT_SETTINGS, automatic: true }, agent: claude,
      claim: async () => async () => { releasedClaims++; },
      compact: async () => {
        commands++;
        return { ok: true, value: { state: "completed" } };
      }
    };
    const blocked = fixture({ ...base, page: { backgroundTasks } });
    const [chat] = (await blocked.handle("state")).chats;
    assert.equal(chat.evaluation.label, "Background work", name);
    assert.equal(chat.idle, false, name);
    await blocked.handle("tick");
    assert.equal(releasedClaims, 0, name);
    // The same work turning up in the last read before sending stops the command.
    await fixture({ ...base, page: { backgroundTasks: serverOnly }, thirdPage: { backgroundTasks } }).handle("tick");
    assert.equal(commands, 0, name);
    assert.equal(releasedClaims, 1, name);
  }
});

test("a stopped or failed last turn can compact, but a turn with no recorded ending can't", async () => {
  for (const [ending, settled] of [
    [{ state: "completed", outcome: "success" }, true],
    [{ state: "interrupted", outcome: "cancellation" }, true],
    [{ state: "completed", outcome: "failure" }, true],
    [{ state: "interrupted" }, false],
    [{ state: "completed" }, false],
    [{ state: "running" }, false]
  ]) {
    let commands = 0;
    const { handle } = fixture({
      settings: { ...DEFAULT_SETTINGS, automatic: true },
      page: { latestTurn: { itemId: "settled-turn", turn: { ...once, outcome: undefined, ...ending } } },
      claim: async () => async () => {},
      compact: async () => {
        commands++;
        return { ok: true, value: { state: "completed" } };
      }
    });
    const [chat] = (await handle("state")).chats;
    const label = JSON.stringify(ending);
    assert.equal(chat.idle, settled, label);
    assert.equal(chat.evaluation.match, settled, label);
    if (!settled) assert.equal(chat.status.label, "Idle status unknown", label);
    await handle("tick");
    assert.equal(commands, settled ? 1 : 0, label);
  }
});

test("provider switches override either default and control actual command submission", async () => {
  const claudeId = id.replace(/1$/, "2");
  const commands = [];
  const { handle, settings } = fixture({
    settings: { idleMinutes: 10, contextPercent: 60, automatic: true, optedIn: [id, claudeId] },
    agents: [agent, { ...agent, agent: "claude", orcaSessionId: claudeId }],
    claim: async () => async () => {},
    compact: async (_, envelope) => {
      commands.push(envelope.sessionId);
      return { ok: true, value: { state: "completed" } };
    }
  });
  const chatSettings = result => Object.fromEntries(result.chats.map(chat => [chat.provider, chat.automatic]));
  const setClaude = value => handle("settings", { action: "provider-automatic", provider: "claude", value });

  assert.deepEqual(chatSettings(await handle("state")), { codex: true, claude: true });
  const disabledClaude = await setClaude(false);
  assert.deepEqual(disabledClaude.auto.overrides, { claude: false });
  assert.deepEqual(chatSettings(disabledClaude), { codex: true, claude: false });
  await handle("tick");
  assert.deepEqual(commands, [id]);

  await handle("settings", { action: "automatic", value: false });
  const enabledClaude = await setClaude(true);
  assert.equal(enabledClaude.auto.enabled, false);
  assert.equal(enabledClaude.auto.active, true);
  assert.deepEqual(chatSettings(enabledClaude), { codex: false, claude: true });
  await handle("tick");
  assert.deepEqual(commands, [id, claudeId]);
  await handle("settings", { action: "provider-policy", provider: "claude", rule: null });
  assert.deepEqual(settings().providerAutomatic, { claude: true });

  const inherited = await setClaude(null);
  assert.equal(inherited.auto.active, false);
  assert.deepEqual(chatSettings(inherited), { codex: false, claude: false });
  await handle("tick");
  assert.deepEqual(commands, [id, claudeId]);
});

test("active, approving, pending, background, and dispatched sessions are skipped", async () => {
  const activeWorker = { resource: { endpointIncarnation: `structured:${id}` }, terminalState: "active", dispatchStatus: "dispatched" };
  const inventory = { page: { total: 1, hasMore: false, nextCursor: null }, workers: [activeWorker] };
  for (const [override, label, idle] of [
    [{ page: { working: true } }, "Working", false],
    [{ page: { actionablePromptIds: ["prompt"] } }, "Needs input", false],
    [{ page: { queuedMessages: [{}] } }, "Pending work", false],
    [{ page: { submissions: [{ dispatchState: "unknown" }] } }, "Pending work", false],
    [{ page: { backgroundTasks: {} } }, "Background work", false],
    [{ page: { backgroundTasks: { ...emptyWorkerDock, children: [{}] } } }, "Background work", false],
    [{ page: { backgroundTasks: { ...emptyWorkerDock, tasks: [{}] } } }, "Background work", false],
    [{ page: { backgroundTasks: { ...emptyWorkerDock, incomplete: true } } }, "Background work", false],
    [{ workers: inventory }, "Open dispatch", false],
    [{ truncated: true }, "Dispatch status unknown", true],
    [{ handoff: { owner: "unknown" } }, "Handoff status unknown", true],
    [{ options: { ...options, conversationCommands: [] } }, "Unsupported", true],
    [{ options: { ...options, contextUsage: null } }, "Context unknown", true]
  ]) {
    const { handle } = fixture(override);
    const result = await handle("dry-run");
    assert.equal(result.chats[0].evaluation.label, label);
    assert.equal(result.chats[0].idle, idle, label);
    assert.equal(result.dryRun.entries[0].matchesPolicy, false);
  }
});

test("the panel reports idle before the policy timer and independently of context or selection", async () => {
  const recent = { ...page.latestTurn, turn: { ...once, completedAt: Date.now() - 1_000 } };
  for (const [override, label] of [
    [{ page: { latestTurn: recent, backgroundTasks: emptyWorkerDock } }, "Waiting for idle time"],
    [{ settings: { ...DEFAULT_SETTINGS, contextPercent: 100 } }, "Below threshold"],
    [{ settings: { ...DEFAULT_SETTINGS, optedOut: [id] } }, "Excluded"]
  ]) {
    const result = await fixture(override).handle("state");
    assert.equal(result.chats[0].idle, true, label);
    assert.equal(result.chats[0].evaluation.label, label);
  }
});

test("chat and dry-run messages name the effective limit and count down only to a compaction", async () => {
  const settings = { ...DEFAULT_SETTINGS, providerPolicies: { codex: { idleMinutes: 4, contextPercent: 80 } } };
  // Automatic compaction needs /compact available. A dry run never sends it.
  const automatic = { settings: { ...DEFAULT_SETTINGS, automatic: true }, claim: assert.fail, compact: assert.fail };
  const recent = { ...page.latestTurn, turn: { ...once, completedAt: now - 90_000 } };
  // The panel counts down to the time the 4 min idle rule is met.
  const until = recent.turn.completedAt + 4 * 60_000;
  for (const [overrides, label, wait] of [
    [{ settings }, "Needs 80% context", undefined],
    [{ ...automatic, page: { latestTurn: recent } }, /^Compacting in 2m \d+s$/, { until, then: "Compacting soon" }],
    [{ page: { latestTurn: recent } }, "Automatic compaction off", undefined],
    [{ settings, page: { latestTurn: recent } }, "Needs 80% context", undefined],
    [automatic, "Compacting soon", undefined],
    [{}, "Automatic compaction off", undefined]
  ]) {
    const result = await fixture(overrides).handle("dry-run");
    const { status } = result.chats[0];
    if (label instanceof RegExp) assert.match(status.label, label);
    else assert.equal(status.label, label);
    assert.deepEqual(status.wait, wait);
    assert.ok(result.dryRun.entries[0].detail.includes(status.label));
  }
});

test("every status has a tone, so the panel can color what will happen", () => {
  const rule = { idleMinutes: 4, contextPercent: 30 };
  const waiting = { label: "Waiting for idle time", match: false };
  const base = { optedIn: true, automatic: true, percentage: 50, sampledAt: now, idleMs: 60_000, evaluation: waiting };
  const blocked = label => ({ ...base, evaluation: { label, match: false } });
  for (const [chat, label, tone] of [
    [base, "Compacting in 3m", "scheduled"],
    [{ ...base, evaluation: { label: "Matches policy", match: true } }, "Compacting soon", "scheduled"],
    [{ ...base, lastCompact: "success", evaluation: { label: "Already compacted", match: false } }, "Compacted", "done"],
    [{ ...base, lastCompact: "unconfirmed", evaluation: { label: "Already compacted", match: false } }, "Compaction unconfirmed", "attention"],
    [blocked("Needs input"), "Needs input", "attention"],
    [{ ...base, percentage: 20 }, "Needs 30% context", "below"],
    [blocked("Working"), "Working", "busy"],
    [blocked("Background commands"), "Background commands", "busy"],
    [{ ...base, automatic: false }, "Automatic compaction off", "off"],
    [{ ...base, optedIn: false }, "Excluded", "off"],
    [blocked("Unsupported"), "/compact unavailable", "off"],
    [blocked("Idle state unconfirmed"), "Idle status unknown", "unknown"],
    [blocked("A reason added later"), "A reason added later", "unknown"]
  ]) {
    const status = chatStatus(chat, rule);
    assert.deepEqual([status.label, status.tone], [label, tone]);
  }
});

test("a wait counts down in seconds under a minute, then minutes and seconds, then hours and minutes", () => {
  for (const [ms, text] of [
    [0, "0s"], [-5_000, "0s"], [400, "1s"], [45_000, "45s"], [59_001, "1m"], [61_000, "1m 1s"],
    [150_000, "2m 30s"], [3_599_001, "1h"], [3_660_000, "1h 1m"]
  ]) assert.equal(countdown(ms), text, String(ms));
});

test("only a known enrolled worker gets an expired-window message", async () => {
  const dispatchId = "ctx_bbbbbbbbbbbb";
  const job = { sessionId: id, resourceId: "wtr_finished" };
  const finished = { dispatchId, dispatchStatus: "completed", workerState: "succeeded",
    terminalState: "retained", resource: { id: job.resourceId, endpointIncarnation: `structured:${id}`,
      ownerDispatchId: dispatchId }, projection: { liveness: { verdict: "exited" } } };
  const settings = { ...DEFAULT_SETTINGS, providerAutomatic: { claude: true }, managedWorkers: { [dispatchId]: job } };
  const base = { agent: { ...agent, agent: "claude", updatedAt: now }, settings,
    workers: { workers: [finished], page: { ...workers.page, total: 1 } } };
  const result = await fixture(base).handle("dry-run");
  const chat = result.chats[0];
  assert.equal(chat.status.label, "Idle too long");
  assert.match(chat.status.hint, /5 min.*\/compact/);
  assert.equal(chat.worker, null);
  assert.equal(result.dryRun.entries[0].matchesPolicy, false);
  assert.ok(result.dryRun.entries[0].detail.includes(chat.status.hint));
  for (const [override, expected] of [
    [{ settings: { ...settings, managedWorkers: {} } }, "Worker exited"],
    [{ settings: { ...settings, managedWorkers: { [dispatchId]: { ...job, resourceId: "other" } } } }, "Worker exited"],
    [{ workers: { workers: [finished, { ...finished, dispatchStatus: "dispatched" }],
      page: { ...workers.page, total: 2 } } }, "Waiting for worker"],
    [{ workers }, "Automatic compaction off"],
    // With /compact available, the same chat counts down to its compaction.
    [{ workers, claim: assert.fail, compact: assert.fail }, /^Compacting in (4m|3m \d+s)$/]
  ]) {
    const { label } = (await fixture({ ...base, ...override }).handle("state")).chats[0].status;
    if (expected instanceof RegExp) assert.match(label, expected);
    else assert.equal(label, expected);
  }
  const unsupported = await fixture({ ...base, options: { ...options, conversationCommands: [] } }).handle("state");
  assert.doesNotMatch(unsupported.chats[0].status.hint, /\/compact/);

  const live = { ...finished, resource: { ...finished.resource, ownershipState: "owned", releaseState: "retained",
    retainedReason: "user_requested", originDispatchId: dispatchId, priorOwnerDispatchIds: [] },
    projection: { liveness: { verdict: "live" }, host: { kind: "local", id: "local" },
      provider: { id: "claude" }, stage: { activity: "done" } } };
  const enrolled = { ...base, workers: { ...base.workers, workers: [live] },
    compact: assert.fail, claim: assert.fail, releaseWorker: assert.fail };
  assert.equal((await fixture(enrolled).handle("state")).chats[0].status.label, "Idle too long");
  const withinWindow = { latestTurn: { ...page.latestTurn, turn: { ...once, completedAt: now - 90_000 } } };
  assert.equal((await fixture({ ...enrolled, page: withinWindow }).handle("state")).chats[0].status.label, "Worker check in 2 min");
});

test("an exited worker reports its exit and suggests /compact only at its threshold", async () => {
  const dispatchId = "ctx_bbbbbbbbbbbb";
  const job = { sessionId: id, resourceId: "wtr_finished" };
  const finished = { dispatchId, dispatchStatus: "completed", workerState: "succeeded",
    terminalState: "retained", resource: { id: job.resourceId, endpointIncarnation: `structured:${id}`,
      ownerDispatchId: dispatchId }, projection: { liveness: { verdict: "exited" } } };
  // The chat took more turns after this attempt, then the worker exited.
  const attempt = { deadline: once.completedAt - 600_000, epoch: "epoch", sequence: 3, operation: "earlier-attempt" };
  const settings = { ...DEFAULT_SETTINGS, providerAutomatic: { claude: true },
    managedWorkers: { [dispatchId]: { ...job, attempt } } };
  const base = { agent: { ...agent, agent: "claude", updatedAt: now }, settings,
    workers: { workers: [finished], page: { ...workers.page, total: 1 } } };
  const status = async override => (await fixture({ ...base, ...override }).handle("state")).chats[0].status;
  assert.deepEqual(await status({}), { label: "Worker exited", hint: "Run /compact in this chat.", tone: "attention" });

  const low = { ...options, contextUsage: { current: { used: { ...options.contextUsage.current.used, percentage: 20 } } } };
  for (const [override, label] of [
    [{ options: low }, "Worker exited"],
    [{ options: low, settings: { ...settings, managedWorkers: {} } }, "Worker exited"],
    [{ options: low, settings: { ...settings, managedWorkers: { [dispatchId]: job } } }, "Idle too long"]
  ]) {
    const result = await status(override);
    assert.equal(result.label, label);
    assert.doesNotMatch(result.hint ?? "", /\/compact/);
  }

  // A live worker still waits on its attempt.
  const live = { ...finished, resource: { ...finished.resource, ownershipState: "owned", releaseState: "retained",
    retainedReason: "user_requested", originDispatchId: dispatchId, priorOwnerDispatchIds: [] },
    projection: { liveness: { verdict: "live" }, host: { kind: "local", id: "local" },
      provider: { id: "claude" }, stage: { activity: "done" } } };
  const enrolled = { workers: { ...base.workers, workers: [live] },
    compact: assert.fail, claim: assert.fail, releaseWorker: assert.fail };
  assert.equal((await status(enrolled)).label, "Compaction unconfirmed");
});

test("journal movement or stale host state never produces a policy match", async () => {
  for (const [override, label] of [
    [{ secondPage: { liveCursor: { epoch: "epoch", sequence: 10 } } }, "State changed"],
    [{ secondPage: { fence: 3 } }, "State changed"],
    [{ secondPage: { working: true } }, "Working"],
    [{ page: { hostNow: now - 120_000 } }, "Unknown"]
  ]) {
    const result = await fixture(override).handle("dry-run");
    assert.equal(result.chats[0].evaluation.label, label);
    assert.equal(result.chats[0].idle, false, label);
  }
  assert.equal(evaluate({ sampledAt: now - 50_000 }, DEFAULT_SETTINGS, now).match, false);
});

test("reports the live desktop version and discards rows after Orca restarts", async () => {
  let verifies = 0;
  const { handle } = fixture({ verify: async () => ++verifies < 3 ? liveRuntime : { ...liveRuntime, runtimeId: "restarted" } });
  const first = await handle("state");
  assert.equal(first.chats.length, 1);
  assert.equal(first.runtime.version, liveRuntime.version);
  const result = await handle("dry-run");
  assert.equal(result.chats.length, 0);
  assert.equal(result.runtime.scannedAt, null);
  assert.match(result.dryRun.error, /Could not verify live state/);
});

test("matches structured workers by endpoint incarnation and fails closed for an unmappable live worker", () => {
  const row = { resource: { endpointIncarnation: `structured:${id}` }, dispatchStatus: "dispatched" };
  const result = workerInventory({ page: { total: 2, hasMore: false, nextCursor: null },
    workers: [row, { resource: { endpointIncarnation: "terminal:unknown" }, dispatchStatus: "dispatched" }] });
  assert.equal(result.workers.get(id), true);
  assert.equal(result.complete, false);
});

test("finished launch failures with no chat leave a complete worker roster usable", async () => {
  const failed = {
    dispatchStatus: "failed", workerState: "failed", resource: null, terminalState: null, agentTerminalHandle: null
  };
  const beforeLaunch = { ...failed, projection: {
    outcome: "failed", stage: { detail: "worktree_create" },
    liveness: { verdict: "unverifiable", reason: "missing_status" },
    resource: { state: "absent", reason: "not_materialized" }
  } };
  const afterExit = { ...failed, projection: { liveness: { verdict: "exited" } } };
  const inventory = { page: { total: 2, hasMore: false, nextCursor: null }, workers: [beforeLaunch, afterExit] };
  const { handle } = fixture({ workers: inventory });
  const result = await handle("dry-run");
  assert.equal(result.runtime.incomplete, false);
  assert.equal(result.chats[0].evaluation.label, "Matches policy");

  const failedAfterStarting = { ...beforeLaunch, projection: {
    ...beforeLaunch.projection, stage: { detail: "dispatch_input" }
  } };
  const reportsLiveWorker = { ...beforeLaunch, projection: {
    ...beforeLaunch.projection, liveness: { verdict: "live" }
  } };
  for (const row of [failedAfterStarting, reportsLiveWorker, { ...beforeLaunch, agentTerminalHandle: "known-handle" }]) {
    assert.equal(workerInventory({ ...inventory, workers: [row, afterExit] }).complete, false);
  }
  assert.equal(workerInventory({ ...inventory, page: { ...inventory.page, hasMore: true } }).complete, false);
});

test("context is bound to its latest turn and estimates use both cache counters", () => {
  const stale = { ...options, contextUsage: { current: { used: { ...options.contextUsage.current.used, capturedAt: once.startedAt - 10_000 } } } };
  assert.equal(extractContext(stale, once, now).fresh, false);
  const estimate = { contextUsage: { current: {
    used: { kind: "estimate", capturedAt: once.completedAt,
      usage: { inputTokens: 100, cacheCreationInputTokens: 20, cacheReadInputTokens: 30 } },
    window: { tokens: 200, capturedAt: once.startedAt }
  } } };
  assert.deepEqual(extractContext(estimate, once, now), { percentage: 75, estimated: true, fresh: true });
});

test("a success-shaped command turn needs a provider marker in its own turn scope", () => {
  const command = { itemId: "command", body: { kind: "message", command: { name: "compact" } } };
  const turn = { itemId: "turn", body: { ...once, kind: "turn", userItemId: "command" } };
  const marker = { itemId: "marker", body: { kind: "status", presentation: "compaction" }, turnScope: { kind: "turn", turnItemId: "turn" } };
  assert.equal(compactionEvents({ items: [command, turn] })[0].kind, "unconfirmed");
  assert.equal(compactionEvents({ items: [command, turn, { ...marker, turnScope: { turnItemId: "other" } }] })[0].kind, "unconfirmed");
  assert.equal(compactionEvents({ items: [command, turn, marker] })[0].kind, "success");
});

test("a worker's compaction counts when it started inside the window, however long it ran", () => {
  const attempt = { deadline: now, epoch: "epoch", sequence: 5, operation: "operation" };
  const journal = turn => ({
    liveCursor: { epoch: "epoch", sequence: 9 },
    latestTurn: { itemId: "compact-turn", turn: { state: "completed", outcome: "success", userItemId: "orca:operation", ...turn } },
    items: [
      { itemId: "orca:operation", sequence: 6, body: { command: { name: "compact" } } },
      { sequence: 8, body: { presentation: "compaction" }, turnScope: { turnItemId: "compact-turn" } }
    ],
    submissions: [{ clientMessageId: "operation", dispatchState: "accepted" }]
  });
  // Sent 95 s before the window closed and finished 21 s after it, as a large chat does.
  assert.equal(confirmedWorkerCompact(journal({ startedAt: now - 95_000, completedAt: now + 21_000 }), attempt), true);
  assert.equal(confirmedWorkerCompact(journal({ startedAt: now + 1, completedAt: now + 60_000 }), attempt), false);
  assert.equal(confirmedWorkerCompact(journal({ completedAt: now - 1 }), attempt), false);
  assert.equal(confirmedWorkerCompact(journal({ startedAt: now - 95_000, completedAt: now + 21_000, outcome: "failure" }), attempt), false);
});

test("a managed worker that left a command running compacts like any Claude chat and stays open", async () => {
  const dispatchId = "ctx_bbbbbbbbbbbb";
  const resource = {
    id: "wtr_test", ownershipState: "owned", releaseState: "retained", retainedReason: "user_requested",
    originDispatchId: dispatchId, ownerDispatchId: dispatchId, priorOwnerDispatchIds: [],
    endpointIncarnation: `structured:${id}`
  };
  const job = { sessionId: id, resourceId: resource.id };
  // Orca keeps a finished worker "working" while a command it started still runs, and names the command.
  const stage = { worker: "succeeded", dispatch: "completed", detail: "settled", activity: "working",
    backgroundWait: { since: once.completedAt, commands: ["Serve the build for review"] } };
  const worker = { dispatchId, dispatchStatus: "completed", terminalState: "retained", workerState: "succeeded", resource,
    projection: { provider: { id: "claude" }, host: { kind: "local", id: "local" }, liveness: { verdict: "live" }, stage } };
  const staged = change => ({ ...worker, projection: { ...worker.projection, stage: { ...stage, ...change } } });
  const roster = (...rows) => ({ workers: rows, page: { ...workers.page, total: rows.length } });
  const managed = { ...DEFAULT_SETTINGS, providerAutomatic: { claude: true }, managedWorkers: { [dispatchId]: job } };
  const serving = { ...agent, agent: "claude", state: "working" };
  const start = (override = {}) => {
    const claims = new Set();
    const commands = [];
    const run = fixture({
      agent: serving, settings: managed, page: { backgroundTasks: serverOnly }, workers: roster(worker),
      claim: async (_chat, turn) => {
        if (claims.has(turn)) return null;
        claims.add(turn);
        return async () => { claims.delete(turn); };
      },
      claimed: async (_chat, turn) => claims.has(turn),
      compact: async (_runtime, envelope) => {
        commands.push(envelope.sessionId);
        return { ok: true, value: { state: "completed" } };
      },
      // Closing the worker would end its command.
      releaseWorker: assert.fail,
      ...override
    });
    return { ...run, claims, commands };
  };

  const main = start();
  const result = await main.handle("dry-run");
  const [chat] = result.chats;
  assert.deepEqual([chat.evaluation.label, chat.status.label, chat.idle, chat.worker],
    ["Matches policy", "Compacting soon", true, { dispatchId, managed: true }]);
  assert.equal(result.dryRun.entries[0].matchesPolicy, true);
  await main.handle("tick");
  assert.deepEqual(main.commands, [id]);
  // No attempt is saved, because nothing waits on this compaction to close the worker.
  assert.deepEqual(main.settings().managedWorkers, { [dispatchId]: job });
  // The plugin tries once per turn. If that /compact didn't run, the panel says so.
  await main.handle("tick");
  assert.deepEqual(main.commands, [id]);
  assert.deepEqual((await main.handle("state")).chats[0].status,
    { label: "Compaction didn't run", tone: "attention", hint: "Run /compact in this chat." });

  const low = { ...options, contextUsage: { current: { used: { ...options.contextUsage.current.used, percentage: 20 } } } };
  const recent = { ...once, completedAt: now - 90_000 };
  const workflow = { ...serverOnly, children: [serverChild, { ...serverChild, id: "child-workflow", kind: "workflow" }] };
  const attempt = { deadline: now, epoch: "epoch", sequence: 3, operation: "earlier-attempt" };
  const enrolledAs = entry => ({ settings: { ...managed, managedWorkers: entry ? { [dispatchId]: entry } : {} } });
  for (const [name, override, label] of [
    ["release is off for it", enrolledAs(null), "Worker release is off"],
    ["it is enrolled under another resource", enrolledAs({ ...job, resourceId: "other" }), "Worker release is off"],
    ["automatic compaction is off for Claude", { settings: { ...managed, providerAutomatic: {} } }, "Automatic compaction off"],
    ["its chat is opted out", { settings: { ...managed, optedOut: [id] } }, "Excluded"],
    ["its context is below the threshold", { options: low }, "Needs 60% context"],
    ["its turn ended too recently", { agent: { ...serving, updatedAt: recent.completedAt },
      page: { backgroundTasks: serverOnly, latestTurn: { itemId: "settled-turn", turn: recent } } }, /^Compacting in 2m (30|2\d)s$/],
    // Orca names a workflow as a background wait too, so the chat's own report decides.
    ["a workflow runs beside the command", { page: { backgroundTasks: workflow } }, "Background work"],
    ["a turn is running", { page: { backgroundTasks: serverOnly, working: true } }, "Working"],
    ["its last turn has no recorded ending", { page: { backgroundTasks: serverOnly,
      latestTurn: { itemId: "settled-turn", turn: { ...once, state: "running", outcome: undefined } } } }, "Idle status unknown"],
    ["Orca's chat list was cut short", { truncated: true }, "Worker status unknown"],
    ["Orca names no command it waits on", { workers: roster(staged({ backgroundWait: undefined })) }, "Waiting for worker"],
    ["its task didn't succeed", { workers: roster({ ...worker, workerState: "failed" }) }, "Waiting for worker"],
    ["its dispatch is still open", { workers: roster({ ...worker, dispatchStatus: "dispatched" }) }, "Waiting for worker"],
    ["an earlier compaction is still unconfirmed", enrolledAs({ ...job, attempt }), "Compaction unconfirmed"],
    ["Orca has no current context reading", { options: { ...options, contextUsage: undefined } }, "Context usage unknown"],
    ["its chat doesn't offer /compact", { options: { ...options, conversationCommands: [] } }, "/compact unavailable"]
  ]) {
    const held = start(override);
    const { label: shown } = (await held.handle("state")).chats[0].status;
    if (label instanceof RegExp) assert.match(shown, label, name);
    else assert.equal(shown, label, name);
    await held.handle("tick");
    assert.deepEqual(held.commands, [], name);
  }

  // A workflow that starts between the check and the send stops the command and frees the turn.
  let reads = 0;
  const journal = { backgroundTasks: serverOnly };
  const late = start({ page: journal, beforeHistoryRead: () => { if (++reads === 3) journal.backgroundTasks = workflow; } });
  await late.handle("tick");
  assert.deepEqual([late.commands, late.claims.size, reads], [[], 0, 3]);

  // After the compaction, the command ends. The worker has no attempt to confirm, so it stays open.
  const compactTurn = { itemId: "compact-turn", turn: { ...once, userItemId: "compact-command" } };
  const ended = start({
    agent: { ...agent, agent: "claude" },
    page: { backgroundTasks: emptyWorkerDock, latestTurn: compactTurn, items: [
      { itemId: "compact-command", sequence: 7, body: { command: { name: "compact" } } },
      { itemId: "compact-turn", sequence: 8, body: { kind: "turn", ...compactTurn.turn } },
      { itemId: "marker", sequence: 9, body: { kind: "status", presentation: "compaction" },
        turnScope: { kind: "turn", turnItemId: "compact-turn" } }
    ] },
    workers: roster(staged({ activity: "done", backgroundWait: undefined }))
  });
  await ended.handle("tick");
  assert.deepEqual(ended.commands, []);
  assert.deepEqual((await ended.handle("state")).chats[0].status, { label: "Compacted", tone: "done" });
});

test("only an opted-in worker with the matching compact turn can be released", async () => {
  const dispatchId = "ctx_bbbbbbbbbbbb";
  const resource = {
    id: "wtr_test", ownershipState: "owned", releaseState: "retained", retainedReason: "user_requested",
    originDispatchId: dispatchId, ownerDispatchId: dispatchId, priorOwnerDispatchIds: [],
    endpointIncarnation: `structured:${id}`
  };
  const completedAt = Date.now() - 70_000;
  const journal = {
    ...page, backgroundTasks: emptyWorkerDock,
    latestTurn: { itemId: "original", turn: { ...once, completedAt } }
  };
  let failFinalRead = true;
  let releasedClaims = 0;
  let laterRoster = null;
  const commands = [];
  const releases = [];
  const ownership = { ...handoff };
  const input = {
    agent: { ...agent, agent: "claude", updatedAt: completedAt },
    settings: { ...DEFAULT_SETTINGS, automatic: true, idleMinutes: 1 },
    page: journal,
    handoff: ownership,
    beforeHistoryRead: () => {
      if (laterRoster) input.workers = laterRoster;
      if (failFinalRead && settings().managedWorkers[dispatchId]?.attempt) {
        failFinalRead = false;
        throw new Error("The final journal read timed out.");
      }
    },
    workers: { ...workers, page: { ...workers.page, total: 1 }, workers: [{
      dispatchId, dispatchStatus: "completed", terminalState: "retained", workerState: "succeeded",
      resource, projection: {
        provider: { id: "claude" }, host: { kind: "local", id: "local" },
        liveness: { verdict: "live" }, stage: { activity: "done" }
      }
    }] },
    compact: async (_runtime, envelope) => {
      commands.push(envelope.clientOperationId);
      throw new Error("The compact receipt timed out.");
    },
    claim: async () => async () => { releasedClaims++; },
    releaseWorker: async (_runtime, dispatch) => {
      releases.push(dispatch);
      return { state: "released" };
    }
  };
  const { handle, settings } = fixture(input);
  await handle("tick");
  assert.deepEqual(commands, []);
  await handle("settings", { action: "manage-worker", dispatchId, value: true });
  await assert.rejects(handle("tick"), /The final journal read timed out/);
  assert.deepEqual(commands, []);
  assert.equal(releasedClaims, 1);
  assert.equal(settings().managedWorkers[dispatchId].attempt, undefined);
  await handle("tick");
  assert.equal(commands.length, 1);
  const [operation] = commands;
  assert.equal(settings().managedWorkers[dispatchId].attempt.operation, operation);
  await handle("tick");
  assert.deepEqual(releases, []);
  const correct = `orca:${operation}`;
  journal.latestTurn = { itemId: "compact-turn", turn: {
    ...once, completedAt: Date.now(), userItemId: "unrelated"
  } };
  journal.liveCursor = { epoch: journal.epoch, sequence: 15 };
  journal.submissions = [{ clientMessageId: operation, dispatchState: "accepted" }];
  journal.items = [
    { itemId: "unrelated", sequence: 10, body: { command: { name: "compact" } } },
    { itemId: correct, sequence: 11, body: { command: { name: "compact" } } },
    { sequence: 14, body: { presentation: "compaction" }, turnScope: { turnItemId: "compact-turn" } }
  ];
  await handle("tick");
  assert.deepEqual(releases, []);
  journal.latestTurn.turn.userItemId = correct;
  resource.ownerDispatchId = "ctx_cccccccccccc";
  await handle("tick");
  assert.deepEqual(releases, []);
  resource.ownerDispatchId = dispatchId;
  journal.backgroundTasks = { ...emptyWorkerDock, incomplete: true };
  await handle("tick");
  assert.deepEqual(releases, []);
  // A command the worker left running keeps it open, though the same chat could compact on its own.
  journal.backgroundTasks = { ...emptyWorkerDock, ...serverOnly };
  await handle("tick");
  assert.deepEqual(releases, []);
  journal.backgroundTasks = emptyWorkerDock;
  ownership.owner = "unknown";
  await handle("tick");
  assert.deepEqual(releases, []);
  ownership.owner = "native";
  // The worker changes hands while the scheduler reads the chats, so its second look at the roster stops it.
  const roster = input.workers;
  laterRoster = { ...roster, workers: [{ ...roster.workers[0], resource: { ...resource, ownerDispatchId: "ctx_cccccccccccc" } }] };
  await handle("tick");
  assert.deepEqual(releases, []);
  laterRoster = null;
  input.workers = roster;
  await handle("tick");
  assert.deepEqual(releases, [dispatchId]);
  assert.deepEqual(commands, [operation]);
  assert.equal(settings().managedWorkers[dispatchId], undefined);
});
