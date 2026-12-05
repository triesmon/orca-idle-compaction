import {
  claimCompaction, compactEnvelope, compactionClaimed, readRuntime, releaseManagedWorker, sendCompactCommand, verifyRuntime
} from "./runtime.mjs";
import { chatStatus } from "./chat-status.mjs";
import {
  AUTO_BLOCK, readSettings, changeSettings, chatSelection, evaluate, extractContext, sessionId, providerId, automaticFor, hasAutomaticPolicy,
  workerInventory, sameCoordinate, trustworthyPage, checkIdle, settledTurn, backgroundBlocks, leadSettled, compactionEvents, POLL_MS,
  retainedClaudeWorkers, managedWorkerMatches, confirmedWorkerCompact, workerIdleMs, WORKER_WINDOW_MS, DISPATCH_ID
} from "./policy.mjs";

const BATCH_SIZE = 4;
const HISTORY_LIMIT = 28;
const FLOATING = "global-floating-terminal";
const FLOATING_LIMIT = 100;
const PROVIDER_LABELS = new Map([
  ["claude", "Claude"], ["codex", "Codex"], ["opencode", "OpenCode"], ["opencode2", "OpenCode 2"]
]);

function safeLabel(value, fallback) {
  return typeof value === "string" && value.trim() ? value.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 160) : fallback;
}

function sessionModel(options) {
  const current = options?.current?.model;
  const id = safeLabel(current, null);
  if (!id) return null;
  const catalog = Array.isArray(options.models) ? options.models.find(model => model?.id === current) : null;
  const claude = /^claude-(fable|opus|sonnet|haiku)-(\d+)-(\d+)$/.exec(id);
  const fallback = claude ? `${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}.${claude[3]}` : id;
  return { id, label: safeLabel(catalog?.label, fallback) };
}

// With no provider, any background work counts as busy. A worker is checked that way before it is closed.
function idleJournal(page, provider) {
  return !page.working && !page.queuedMessages.length && !page.actionablePromptIds.length &&
    !backgroundBlocks(provider, page.backgroundTasks) && page.queuePause === null && page.nextQueuedMessageId === null &&
    page.submissions.every(submission => ["accepted", "rejected"].includes(submission.dispatchState));
}

async function inspect(agent, read, inventory, { afterCompactAttempt = false } = {}) {
  let model = null;
  const history = () => read("agentSession.history", { sessionId: agent.id, direction: "tail", limit: HISTORY_LIMIT });
  try {
    const first = (await history())?.page;
    const [options, handoff] = await Promise.all([
      read("agentSession.options", { sessionId: agent.id }),
      read("agentSession.handoffStatus", { sessionId: agent.id })
    ]);
    model = sessionModel(options);
    const page = (await history())?.page;
    const now = Date.now();
    if (!trustworthyPage(page, agent.id, now) || !trustworthyPage(first, agent.id, now)) {
      return { ...agent, model, sampledAt: now, block: { label: "Unknown", detail: "Orca did not return current journal coordinates." } };
    }
    if (!sameCoordinate(first, page)) {
      return { ...agent, model, sampledAt: now, block: { label: "State changed", detail: "The journal moved during the refresh. Check again." } };
    }
    const turn = page.latestTurn?.turn;
    const usage = extractContext(options, turn, page.hostNow);
    const lastCommand = page.items.find(item => item.itemId === turn?.userItemId)?.body?.command?.name;
    const events = compactionEvents(page);
    const lastCompact = lastCommand === "compact"
      ? events.find(event => event.turnId === page.latestTurn?.itemId)?.kind ?? "unconfirmed" : null;
    // The latest turn is a /compact that hasn't ended yet.
    const compacting = lastCommand === "compact" && Boolean(turn) && !["completed", "interrupted"].includes(turn.state);
    const candidateBlock =
      (lastCommand === "compact" ? { label: "Already compacted", detail: "Waits for another chat turn." } : null) ??
      (usage.percentage === null || !usage.fresh ?
        { label: "Context unknown", detail: "Orca has no current usage reading for the latest turn." } : null);
    const blockWith = workers => checkIdle(agent, page, handoff, options, { ...inventory, workers }, now) ??
      (afterCompactAttempt ? null : candidateBlock);
    const block = blockWith(inventory.workers);
    const idleMs = Number.isSafeInteger(turn?.completedAt) && Number.isSafeInteger(agent.updatedAt) ?
      Math.max(0, now - Math.max(turn.completedAt, agent.updatedAt)) : null;
    const idle = leadSettled(agent, page) && settledTurn(turn) && idleMs !== null && turn.completedAt <= now &&
      agent.updatedAt <= now && inventory.workers.get(agent.id) !== true && idleJournal(page, agent.provider);
    return {
      ...agent, model, percentage: usage.percentage, estimated: usage.estimated === true,
      contextFresh: usage.fresh, idle, idleMs, sampledAt: now, block,
      // What would hold a worker's chat back if it were any other chat.
      chatBlock: block?.label === "Orchestration chat" ? blockWith(new Map()) : undefined,
      coordinate: { fence: page.fence, liveCursor: page.liveCursor, turnId: page.latestTurn?.itemId },
      completedAt: turn?.completedAt, lastCompact, compacting,
      canCompactManually: options?.conversationCommands?.includes("compact") === true &&
        handoff?.owner === "native" && handoff.phase === "idle",
      evidence: events.map(event => ({
        ...event, id: agent.id, title: agent.title, provider: agent.provider
      }))
    };
  } catch {
    return { ...agent, model, sampledAt: Date.now(), block: { label: "Unknown", detail: "Could not confirm journal, usage, or ownership state." } };
  }
}

// Orca's chat inventory leaves out its Floating Workspace, so that workspace's chats come from its tab list.
// For each one, `agent.show` returns the same row shape as `agent.list`.
async function floatingChats(read) {
  const listed = await read("session.tabs.list", { worktree: `id:${FLOATING}` });
  const ids = new Set();
  for (const tab of Array.isArray(listed?.tabs) ? listed.tabs : []) {
    const id = tab?.type === "agent-session" ? sessionId(tab.sessionId) : null;
    if (id && ids.size < FLOATING_LIMIT) ids.add(id);
  }
  const shown = [];
  const queue = [...ids];
  for (let start = 0; start < queue.length; start += BATCH_SIZE) {
    shown.push(...await Promise.all(queue.slice(start, start + BATCH_SIZE)
      .map(id => read("agent.show", { id }).catch(() => null))));
  }
  return shown.flatMap(result => Array.isArray(result?.places)
    ? result.places.filter(place => place?.worktreeId === FLOATING) : []);
}

function projectAgents(result, floating = []) {
  if (!Array.isArray(result?.agents)) throw new Error("Chat inventory is unavailable.");
  const local = [...result.agents, ...floating]
    .filter(row => row.kind === "chat" && row.hostId === "local" && sessionId(row.orcaSessionId));
  const rows = new Map();
  for (const chat of local) {
    const id = sessionId(chat.orcaSessionId);
    const row = {
      id, state: chat.state, updatedAt: chat.updatedAt,
      title: safeLabel(chat.title, "Untitled chat"),
      // Orca labels this workspace with its internal ID, so the panel would otherwise show that as a heading.
      workspace: chat.worktreeId === FLOATING ? "Floating Workspace" : safeLabel(chat.workspace, "Local workspace"),
      // Orca names the chat's project in `repo`. A chat in a standalone folder has none.
      project: safeLabel(chat.repo, null),
      agent: safeLabel(chat.agent, "Unknown agent"),
      provider: providerId(chat.agent)
    };
    if (!rows.has(id) || Number(row.updatedAt) >= Number(rows.get(id).updatedAt)) rows.set(id, row);
  }
  return [...rows.values()].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
}

async function fetchSnapshot(api, include = () => true) {
  const { runtimeId, version } = await api.verify();
  const read = (method, params) => api.read(method, params, runtimeId);
  const [listed, workers, floating] = await Promise.all([
    read("agent.list", {}),
    read("orchestration.workerList", {}).catch(() => null),
    // If Orca can't list the Floating Workspace, its chats are left out and every other chat still shows.
    floatingChats(read).catch(() => [])
  ]);
  const agents = projectAgents(listed, floating).filter(include);
  const inventory = workerInventory(workers);
  if (listed.truncated !== false) inventory.complete = false;
  const chats = [];
  for (let start = 0; start < agents.length; start += BATCH_SIZE) {
    chats.push(...await Promise.all(agents.slice(start, start + BATCH_SIZE).map(agent => inspect(agent, read, inventory))));
  }
  if ((await api.verify()).runtimeId !== runtimeId) throw new Error("Orca restarted during the refresh.");
  return { chats, runtimeId, version, workers: retainedClaudeWorkers(workers), exitedWorkers: inventory.exitedWorkers, scannedAt: Date.now(),
    incomplete: !inventory.complete, agentListComplete: listed.truncated === false };
}

export class InputError extends Error {}

// A managed worker that left a command running stays open. Until the command ends, its chat is held back only by
// what would hold any other chat back.
function blockFor(row, worker, job) {
  return worker?.backgroundWait && managedWorkerMatches(worker, job) && !job.attempt &&
    row.block?.label === "Orchestration chat" ? row.chatBlock : row.block;
}

function providerRule(settings, provider) {
  return provider && Object.hasOwn(settings.providerPolicies, provider) ? settings.providerPolicies[provider] : null;
}

function commandStatus(result) {
  if (result?.value?.queued) return { kind: "queued", detail: "Orca queued /compact." };
  if (result?.ok === false || (result?.value?.error && result.value.state !== "unknown")) {
    return { kind: "refused", detail: "Orca refused /compact." };
  }
  if (result?.ok && result.value?.state === "completed") {
    return { kind: "submitted", detail: "/compact handed to Orca." };
  }
  return { kind: "unconfirmed", detail: "Orca did not confirm handing over /compact." };
}

// A reply from Orca that refuses the command is definite. A timeout or a dropped connection is not.
function sendCompact(api, runtimeId, envelope) {
  return api.compact(runtimeId, envelope).catch(error => error?.refused === true ? { ok: false } : null);
}

const runtime = { verify: verifyRuntime, read: readRuntime, claim: claimCompaction, claimed: compactionClaimed,
  compact: sendCompactCommand, releaseWorker: releaseManagedWorker };

export function createService(storage, api = runtime) {
  let snapshot;
  let stateError = null;
  let lastDryRun = null;
  // The scheduler's last read of the chats it compacts automatically, which the status bar summarizes. `sent` is
  // the chat that pass sent /compact to, with Orca's answer.
  let lastPass = null;
  let chain = Promise.resolve();
  const automaticActivity = [];
  const canSend = typeof api.compact === "function" && typeof api.claim === "function";
  const canRelease = canSend && typeof api.releaseWorker === "function";

  function recordActivity(row, activity) {
    automaticActivity.unshift({ at: Date.now(), id: row.id, title: row.title, provider: row.provider, ...activity });
    if (automaticActivity.length > 30) automaticActivity.pop();
  }

  async function updateWorker(settings, dispatch, job) {
    const managedWorkers = { ...settings.managedWorkers };
    if (job) managedWorkers[dispatch] = job;
    else delete managedWorkers[dispatch];
    const next = { ...settings, managedWorkers };
    await storage.set(next);
    return next;
  }

  // The scheduler sends /compact once per chat turn. A chat it already tried waits for another turn, so the
  // panel says that instead of promising a compaction.
  async function markAttempted(chats) {
    if (typeof api.claimed !== "function") return;
    await Promise.all(chats.map(async chat => {
      const key = chat.block?.label === "Orchestration chat" ? "chatBlock" : "block";
      if (chat[key] || !chat.coordinate?.turnId) return;
      if (await api.claimed(chat.id, chat.coordinate.turnId).catch(() => false)) {
        chat[key] = { label: "Already attempted", detail: "/compact was sent for this turn and did not run. Waits for another chat turn." };
      }
    }));
  }

  async function refresh() {
    try {
      const current = await fetchSnapshot(api);
      await markAttempted(current.chats);
      snapshot = current;
      stateError = null;
    } catch {
      snapshot = undefined;
      stateError = "Could not verify live state from the local Orca desktop.";
    }
  }

  function providers(settings) {
    const ids = new Set([
      ...PROVIDER_LABELS.keys(), ...Object.keys(settings.providerPolicies), ...Object.keys(settings.providerAutomatic)
    ]);
    for (const chat of snapshot?.chats ?? []) {
      if (chat.provider) ids.add(chat.provider);
    }
    return [...ids].map(id => ({ id, label: PROVIDER_LABELS.get(id) ?? id }));
  }

  // Each chat's evaluation and status under the given settings, from one read of Orca.
  function describeChats(source, settings, now = Date.now()) {
    const isSelected = chatSelection(settings);
    const { idleMinutes, contextPercent } = settings;
    const defaults = { idleMinutes, contextPercent };
    return (source?.chats ?? []).map(({ evidence, updatedAt, coordinate, completedAt, chatBlock, ...row }) => {
      const policyOverride = providerRule(settings, row.provider);
      const worker = canRelease && source.workers.find(candidate => candidate.id === row.id);
      const assignment = worker || source.exitedWorkers.get(row.id);
      const job = assignment && settings.managedWorkers[assignment.dispatchId];
      const managed = managedWorkerMatches(assignment, job);
      const selected = { ...row, block: blockFor({ ...row, chatBlock }, worker, job), optedIn: isSelected(row.id) };
      const rule = policyOverride ?? defaults;
      const evaluation = evaluate(selected, rule, now);
      const automatic = canSend && automaticFor(settings, row.provider);
      const status = chatStatus({ ...selected, completedAt, evaluation, automatic }, rule, assignment, managed ? job : null);
      return {
        ...selected, idle: row.idle === true && evaluation.label !== "Unknown",
        automatic, policyOverride, evaluation, status,
        worker: worker ? { dispatchId: worker.dispatchId, managed } : null
      };
    });
  }

  function view(settings) {
    const { idleMinutes, contextPercent, providerPolicies } = settings;
    const defaults = { idleMinutes, contextPercent };
    const chats = describeChats(snapshot, settings);
    const activity = [...automaticActivity, ...(snapshot?.chats.flatMap(row => row.evidence ?? []) ?? [])]
      .sort((a, b) => b.at - a.at);
    return {
      runtime: { version: snapshot?.version ?? null, scannedAt: snapshot?.scannedAt ?? null,
        incomplete: snapshot?.incomplete === true, error: stateError },
      auto: {
        enabled: canSend && settings.automatic, active: canSend && hasAutomaticPolicy(settings),
        overrides: settings.providerAutomatic, available: canSend, reason: AUTO_BLOCK
      },
      settings: { ...defaults, providerPolicies },
      providers: providers(settings), chats, activity, dryRun: lastDryRun
    };
  }

  async function tickManagedWorkers(settings, current) {
    if (!canRelease || !automaticFor(settings, "claude") || !current.agentListComplete) return false;
    const rule = providerRule(settings, "claude") ?? settings;
    const read = (method, params) => api.read(method, params, current.runtimeId);
    const isSelected = chatSelection(settings);
    for (const worker of current.workers) {
      const dispatch = worker.dispatchId;
      const job = settings.managedWorkers[dispatch];
      if (!worker.settled || !managedWorkerMatches(worker, job) || !isSelected(worker.id)) continue;
      const agent = current.chats.find(row => row.id === worker.id && row.provider === "claude");
      if (!agent || agent.state !== "done") continue;

      const fresh = await read("orchestration.workerList", {});
      if (!retainedClaudeWorkers(fresh).some(row => row.dispatchId === dispatch && row.settled &&
          managedWorkerMatches(row, job))) continue;
      // The exact retained worker passed ownership checks. Apply the same journal and queue checks as for chats.
      const row = await inspect(agent, read, { complete: true, workers: new Map() },
        { afterCompactAttempt: Boolean(job.attempt) });
      if (row.block) continue;
      const { page } = await read("agentSession.history",
        { sessionId: row.id, direction: "tail", limit: HISTORY_LIMIT });
      const now = Date.now();
      if (!trustworthyPage(page, row.id, now) || !sameCoordinate(page, row.coordinate) ||
          page.latestTurn?.itemId !== row.coordinate.turnId || !idleJournal(page)) continue;
      if (job.attempt) {
        if (!confirmedWorkerCompact(page, job.attempt)) continue;
      } else {
        const elapsed = now - row.completedAt;
        const idle = workerIdleMs(rule);
        if (!Number.isFinite(elapsed) || elapsed < idle || elapsed >= WORKER_WINDOW_MS) continue;
        if (row.percentage >= rule.contextPercent) {
          const releaseClaim = await api.claim(row.id, row.coordinate.turnId);
          if (!releaseClaim) continue;
          let attemptSaved = false;
          let submitted = false;
          try {
            const envelope = compactEnvelope(row.id, page.fence);
            const attempt = { deadline: row.completedAt + WORKER_WINDOW_MS, epoch: page.epoch,
              sequence: page.liveCursor.sequence, operation: envelope.clientOperationId };
            await updateWorker(settings, dispatch, { ...job, attempt });
            attemptSaved = true;
            const latest = (await read("agentSession.history",
              { sessionId: row.id, direction: "tail", limit: HISTORY_LIMIT })).page;
            if (!trustworthyPage(latest, row.id, Date.now()) || !sameCoordinate(latest, row.coordinate) ||
                latest.latestTurn?.itemId !== row.coordinate.turnId || !idleJournal(latest) ||
                Date.now() >= attempt.deadline) return true;
            submitted = true;
            const response = await sendCompact(api, current.runtimeId, envelope);
            recordActivity(row, commandStatus(response));
          } finally {
            // Keep the attempt once submitted, even if Orca's acknowledgement is lost.
            if (!submitted) {
              if (attemptSaved) await updateWorker(settings, dispatch, job);
              await releaseClaim();
            }
          }
          return true;
        }
      }
      const released = await api.releaseWorker(current.runtimeId, dispatch).catch(() => null);
      if (["released", "already_released"].includes(released?.state)) {
        await updateWorker(settings, dispatch, null);
        recordActivity(row, { kind: "released", detail: job.attempt
          ? "Worker compacted and released." : "Worker released below the context threshold." });
      } else {
        recordActivity(row, { kind: "unconfirmed", detail: "Orca did not confirm releasing the worker." });
      }
      return true;
    }
    return false;
  }

  async function tick(settings) {
    if (!canSend || !hasAutomaticPolicy(settings) || settings.selectedOnly?.length === 0) {
      lastPass = null;
      return;
    }
    const isSelected = chatSelection(settings);
    let current;
    try {
      current = await fetchSnapshot(api, row => isSelected(row.id) && automaticFor(settings, row.provider));
    } catch (error) {
      lastPass = { at: Date.now(), error: true };
      throw error;
    }
    let sent = null;
    try {
      sent = await compactOne(settings, current);
    } finally {
      // Mark the chats already tried, as the panel does, once this pass no longer needs them.
      await markAttempted(current.chats).catch(() => {});
      lastPass = { at: Date.now(), error: false, source: current, sent };
    }
  }

  // Sends at most one /compact, or releases one managed worker. Returns the chat it sent /compact to.
  async function compactOne(settings, current) {
    if (Object.keys(settings.managedWorkers).length && await tickManagedWorkers(settings, current)) return null;
    const { chats, runtimeId } = current;
    for (const chat of chats) {
      const worker = canRelease && current.workers.find(candidate => candidate.id === chat.id);
      const row = { ...chat, block: blockFor(chat, worker, worker && settings.managedWorkers[worker.dispatchId]) };
      const rule = providerRule(settings, row.provider) ?? settings;
      if (!row.coordinate?.turnId || !evaluate({ ...row, optedIn: true }, rule, Date.now()).match) continue;
      const release = await api.claim(row.id, row.coordinate.turnId);
      if (!release) continue;

      let submitted = false;
      try {
        // Read the journal again immediately before submission to narrow the remaining race.
        const { page } = await api.read("agentSession.history",
          { sessionId: row.id, direction: "tail", limit: HISTORY_LIMIT }, runtimeId);
        if (!trustworthyPage(page, row.id, Date.now()) || !sameCoordinate(page, row.coordinate) ||
            page.latestTurn?.itemId !== row.coordinate.turnId || !idleJournal(page, row.provider)) continue;

        const envelope = compactEnvelope(row.id, page.fence);
        submitted = true;
        const response = await sendCompact(api, runtimeId, envelope);
        const outcome = commandStatus(response);
        recordActivity(row, outcome);
        return { id: row.id, kind: outcome.kind };
      } finally {
        if (!submitted) await release();
      }
    }
    return null;
  }

  // What the status bar shows: the automatic rules, and from the scheduler's last pass, the chats compacting now,
  // the ones due soon and the ones whose /compact didn't run. It reads nothing from Orca.
  function automaticSummary(settings) {
    const active = canSend && hasAutomaticPolicy(settings);
    const pass = lastPass;
    const known = [...new Set([...PROVIDER_LABELS.keys(), ...Object.keys(settings.providerPolicies),
      ...Object.keys(settings.providerAutomatic), ...(pass?.source?.chats ?? []).map(chat => chat.provider).filter(Boolean)])];
    const name = id => PROVIDER_LABELS.get(id) ?? id;
    const defaults = { idleMinutes: settings.idleMinutes, contextPercent: settings.contextPercent };
    const ruleFor = (label, rule) => ({ name: label, idleMinutes: rule.idleMinutes, contextPercent: rule.contextPercent });
    const rules = settings.automatic
      ? [ruleFor(null, defaults), ...known.filter(id => automaticFor(settings, id) && providerRule(settings, id))
        .map(id => ruleFor(name(id), providerRule(settings, id)))]
      : known.filter(id => automaticFor(settings, id)).map(id => ruleFor(name(id), providerRule(settings, id) ?? defaults));
    const off = settings.automatic ? known.filter(id => !automaticFor(settings, id)).map(name) : [];
    const summary = { active, error: pass?.error === true, rules, off, watched: null, compacting: [], soon: [], failed: [], last: null };
    if (!active || !pass || pass.error) return summary;

    const { sent } = pass;
    const rows = describeChats(pass.source, settings, pass.at).filter(row => row.optedIn && row.automatic);
    for (const row of rows) {
      const { label, tone, wait } = row.status;
      if (sent?.id === row.id) (["submitted", "queued"].includes(sent.kind) ? summary.compacting : summary.failed).push(row.title);
      else if (label === "Compacting now") summary.compacting.push(row.title);
      // A worker's attempt reads as unconfirmed while it runs, so only a /compact that didn't run counts as failed.
      else if (label === "Compaction didn't run") summary.failed.push(row.title);
      else if (tone === "scheduled" && label.startsWith("Compacting")) summary.soon.push({ title: row.title, until: wait?.until ?? null });
    }
    const last = pass.source.chats.flatMap(chat => chat.evidence ?? []).filter(event => event.kind === "success")
      .sort((a, b) => b.at - a.at)[0];
    return { ...summary, watched: rows.length, last: last ? { title: last.title, at: last.at } : null };
  }

  async function handle(action, input) {
    const dryRunProvider = action === "dry-run" ? (input?.provider ?? null) : null;
    if (dryRunProvider !== null && !providerId(dryRunProvider)) {
      throw new InputError("Invalid provider.");
    }
    let settings = readSettings(await storage.get());
    if (action === "launch-policy") {
      return { managed: canRelease && automaticFor(settings, "claude") && !settings.selectedOnly &&
        Object.keys(settings.managedWorkers).length < 1000 };
    }
    if (action === "register-launched-worker") {
      if (!canRelease || !DISPATCH_ID.test(input?.dispatch)) return { managed: false };
      const { runtimeId } = await api.verify();
      const listed = await api.read("orchestration.workerList", {}, runtimeId);
      const worker = retainedClaudeWorkers(listed).find(row => row.dispatchId === input.dispatch);
      if (!worker || !chatSelection(settings)(worker.id)) return { managed: false };
      const existing = settings.managedWorkers[worker.dispatchId];
      if (managedWorkerMatches(worker, existing)) return { managed: true };
      if (existing || Object.keys(settings.managedWorkers).length >= 1000) return { managed: false };
      await updateWorker(settings, worker.dispatchId, { sessionId: worker.id, resourceId: worker.resourceId });
      return { managed: true };
    }
    if (action === "tick") return tick(settings);
    if (action === "status") return automaticSummary(settings);
    const managingWorker = action === "settings" && input?.action === "manage-worker";
    // A settings change redraws the panel from the last read, so read again once that is too old to evaluate.
    const expired = action === "settings" && (!snapshot || Date.now() - snapshot.scannedAt > POLL_MS);
    if (action === "state" || action === "dry-run" || managingWorker || expired) await refresh();
    if (managingWorker) {
      const worker = snapshot?.workers.find(row => row.dispatchId === input.dispatchId);
      if (!canRelease || !worker || !snapshot.chats.some(row => row.id === worker.id) ||
          typeof input.value !== "boolean" || Object.keys(input).length !== 3 ||
          (Object.keys(settings.managedWorkers).length >= 1000 && input.value)) {
        throw new InputError("The retained Claude worker is unavailable. Refresh and try again.");
      }
      const job = settings.managedWorkers[worker.dispatchId];
      if (input.value && managedWorkerMatches(worker, job)) return view(settings);
      settings = await updateWorker(settings, worker.dispatchId, input.value
        ? { sessionId: worker.id, resourceId: worker.resourceId } : null);
      return view(settings);
    }
    if (action === "settings") {
      if (["automatic", "provider-automatic"].includes(input?.action) && input.value === true && !canSend) {
        throw new InputError("Automatic compaction is unavailable.");
      }
      const next = changeSettings(settings, input, new Set(snapshot?.chats.map(row => row.id)),
        new Set(providers(settings).map(provider => provider.id)));
      if (!next) throw new InputError("Invalid settings or the chat list expired. Refresh and try again.");
      await storage.set(next);
      settings = next;
      lastDryRun = null;
    }
    const result = view(settings);
    if (action === "dry-run") {
      lastDryRun = {
        at: Date.now(), provider: dryRunProvider, error: stateError,
        entries: result.chats.filter(chat => chat.optedIn && (!dryRunProvider || chat.provider === dryRunProvider)).map(chat => ({
          id: chat.id, title: chat.title, kind: "skipped", matchesPolicy: chat.evaluation.match,
          detail: [chat.status.label, chat.status.hint].filter(Boolean).join(" · ")
        }))
      };
      result.dryRun = lastDryRun;
    }
    return result;
  }

  return (action, input) => {
    const next = chain.then(() => handle(action, input));
    chain = next.catch(() => {});
    return next;
  };
}

// Runs a pass every interval. After each one, `onPass` gets the summary the status bar shows.
export function startScheduler(handle, log, interval = POLL_MS, onPass = null) {
  let pending = false;
  const timer = setInterval(() => {
    if (pending) return;
    pending = true;
    handle("tick").catch(error => log(error.message))
      .then(() => onPass && handle("status").then(onPass))
      .catch(error => log(error.message))
      .finally(() => { pending = false; });
  }, interval);
  timer.unref();
  return () => clearInterval(timer);
}
