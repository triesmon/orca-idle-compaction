export const AUTO_BLOCK = "Orca can queue /compact if work arrives after the idle check.";
export const DEFAULT_SETTINGS = Object.freeze({
  idleMinutes: 4, contextPercent: 60, automatic: false, optedOut: Object.freeze([]),
  providerPolicies: Object.freeze({}), providerAutomatic: Object.freeze({}), managedWorkers: Object.freeze({})
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,63}$/;
export const DISPATCH_ID = /^ctx_[a-f0-9]{12}$/;
export const WORKER_WINDOW_MS = 300_000;
export const POLL_MS = 30_000;
export const MAX_OBSERVATION_AGE = 45_000;
const clockMargin = 2000;

export function workerIdleMs(rule) {
  return Math.min(rule.idleMinutes, 3) * 60_000;
}

export function sessionId(value) {
  if (typeof value !== "string") return null;
  const id = value.replace(/^orca_session_id:/, "");
  return UUID.test(id) ? id : null;
}

function bounded(value, low, high) {
  return Number.isSafeInteger(value) && value >= low && value <= high;
}

export function providerId(value) {
  return typeof value === "string" && PROVIDER_ID.test(value) ? value : null;
}

function validRule(rule) {
  return bounded(rule?.idleMinutes, 1, 180) && bounded(rule?.contextPercent, 1, 100);
}

function policyRule({ idleMinutes, contextPercent }) {
  return { idleMinutes, contextPercent };
}

export function automaticFor(settings, provider) {
  return provider && Object.hasOwn(settings.providerAutomatic, provider)
    ? settings.providerAutomatic[provider] : settings.automatic;
}

export function hasAutomaticPolicy(settings) {
  return settings.automatic || Object.values(settings.providerAutomatic).includes(true);
}

export function chatSelection(settings) {
  if (settings.selectedOnly) {
    const included = new Set(settings.selectedOnly);
    return id => included.has(id);
  }
  const excluded = new Set(settings.optedOut);
  return id => !excluded.has(id);
}

export function readSettings(value) {
  if (value === null) return { ...DEFAULT_SETTINGS };
  const selectionKeys = ["optedOut", "selectedOnly", "optedIn"].filter(key => Object.hasOwn(value ?? {}, key));
  const [selectionKey] = selectionKeys;
  const selection = value?.[selectionKey];
  if (!validRule(value) ||
      (value.automatic !== undefined && typeof value.automatic !== "boolean") ||
      selectionKeys.length !== 1 ||
      !Array.isArray(selection) || selection.length > 10_000 ||
      selection.some(id => sessionId(id) !== id)) {
    throw new Error("Stored policy is invalid.");
  }
  const overrides = value.providerPolicies === undefined ? {} : value.providerPolicies;
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides) ||
      Object.entries(overrides).some(([id, rule]) => !providerId(id) || !validRule(rule))) {
    throw new Error("Stored provider policies are invalid.");
  }
  const automaticOverrides = value.providerAutomatic === undefined ? {} : value.providerAutomatic;
  if (!automaticOverrides || typeof automaticOverrides !== "object" || Array.isArray(automaticOverrides) ||
      Object.entries(automaticOverrides).some(([id, enabled]) => !providerId(id) || typeof enabled !== "boolean")) {
    throw new Error("Stored automatic compaction policies are invalid.");
  }
  // An empty legacy policy included no chats. Clear its enabled switches before selecting all.
  const adoptDefault = selectionKey === "optedIn" && selection.length === 0;
  const automatic = !adoptDefault && value.automatic === true;
  const providerAutomatic = Object.fromEntries(Object.entries(automaticOverrides)
    .filter(([, enabled]) => !adoptDefault || !enabled));
  const selectedByDefault = selectionKey === "optedOut" || adoptDefault;
  const managed = value.managedWorkers ?? {};
  if (typeof managed !== "object" || Array.isArray(managed) || Object.keys(managed).length > 1000 ||
      Object.entries(managed).some(([dispatch, job]) => !DISPATCH_ID.test(dispatch) ||
        !sessionId(job?.sessionId) || typeof job?.resourceId !== "string" ||
        (job.attempt && (!Number.isSafeInteger(job.attempt.deadline) || !Number.isSafeInteger(job.attempt.sequence) ||
          typeof job.attempt.operation !== "string" || typeof job.attempt.epoch !== "string")))) {
    throw new Error("Stored managed workers are invalid.");
  }
  return {
    ...policyRule(value), automatic, [selectedByDefault ? "optedOut" : "selectedOnly"]: [...new Set(selection)],
    providerPolicies: Object.fromEntries(Object.entries(overrides).map(([id, rule]) => [id, policyRule(rule)])),
    providerAutomatic, managedWorkers: managed
  };
}

export function changeSettings(current, request, listedIds, listedProviders) {
  if (!request || typeof request !== "object" || Array.isArray(request)) return null;
  if (request.action === "policy" && Object.keys(request).length === 3 && validRule(request)) {
    return { ...current, ...policyRule(request) };
  }
  if (request.action === "automatic" && Object.keys(request).length === 2 && typeof request.value === "boolean") {
    return { ...current, automatic: request.value };
  }
  if (request.action === "provider-automatic" && Object.keys(request).length === 3 &&
      listedProviders.has(request.provider) && (request.value === null || typeof request.value === "boolean")) {
    const providerAutomatic = { ...current.providerAutomatic };
    if (request.value === null) delete providerAutomatic[request.provider];
    else providerAutomatic[request.provider] = request.value;
    return { ...current, providerAutomatic };
  }
  if (request.action === "provider-policy" && Object.keys(request).length === 3 &&
      listedProviders.has(request.provider) &&
      (request.rule === null || (validRule(request.rule) && Object.keys(request.rule).length === 2))) {
    const providerPolicies = { ...current.providerPolicies };
    if (request.rule === null) delete providerPolicies[request.provider];
    else providerPolicies[request.provider] = policyRule(request.rule);
    return { ...current, providerPolicies };
  }
  if (request.action === "opt-in" && Object.keys(request).length === 3 && typeof request.value === "boolean" &&
      typeof request.id === "string" && listedIds.has(request.id)) {
    const selectedByDefault = current.optedOut !== undefined;
    const key = selectedByDefault ? "optedOut" : "selectedOnly";
    const selection = new Set(current[key]);
    if (request.value === selectedByDefault) selection.delete(request.id);
    else selection.add(request.id);
    if (selection.size > 10_000) return null;
    return { ...current, [key]: [...selection] };
  }
  return null;
}

export function evaluate(row, rule, now) {
  if (!row.sampledAt || now - row.sampledAt > MAX_OBSERVATION_AGE || now < row.sampledAt) {
    return { match: false, label: "Unknown", detail: "Live status is stale. Refresh before evaluating." };
  }
  if (row.block) return { match: false, ...row.block };
  if (!row.optedIn) return { match: false, label: "Excluded", detail: "Select this chat to include it in your policy." };
  if (row.idleMs < rule.idleMinutes * 60_000) {
    return { match: false, label: "Waiting for idle time", detail: `Requires ${rule.idleMinutes} min idle.` };
  }
  if (row.percentage < rule.contextPercent) {
    return { match: false, label: "Below threshold", detail: `Requires ${rule.contextPercent}% context.` };
  }
  return { match: true, label: "Matches policy", detail: "Idle time and context threshold reached." };
}

export function extractContext(options, turn, hostNow) {
  const { used, window } = options?.contextUsage?.current ?? {};
  const time = used?.capturedAt;
  if (!bounded(time, 1, hostNow + clockMargin)) return { percentage: null, fresh: false };
  const fresh = !!turn && bounded(turn.startedAt, 1, hostNow + clockMargin) &&
    time >= turn.startedAt - clockMargin;
  if (used.kind === "report" && Number.isFinite(used.percentage) && used.percentage >= 0 &&
      bounded(used.usedTokens, 0, Number.MAX_SAFE_INTEGER) && bounded(used.windowTokens, 1, Number.MAX_SAFE_INTEGER)) {
    return { percentage: used.percentage, estimated: false, fresh };
  }
  if (used.kind === "estimate" && bounded(used.usage?.inputTokens, 0, Number.MAX_SAFE_INTEGER) &&
      bounded(window?.tokens, 1, Number.MAX_SAFE_INTEGER) &&
      bounded(window?.capturedAt, 1, time + clockMargin)) {
    const usage = used.usage;
    // The provider may report cached reads or writes outside its input total.
    if (![usage.cacheReadInputTokens, usage.cacheCreationInputTokens].every(
      value => value === undefined || bounded(value, 0, Number.MAX_SAFE_INTEGER))) {
      return { percentage: null, fresh: false };
    }
    const total = usage.inputTokens + (usage.cacheReadInputTokens ?? 0) + (usage.cacheCreationInputTokens ?? 0);
    if (Number.isSafeInteger(total)) return { percentage: Math.round(total / window.tokens * 100), estimated: true, fresh };
  }
  return { percentage: null, fresh: false };
}

function failedDispatchWithoutChat(row) {
  if (row?.dispatchStatus !== "failed" || row.workerState !== "failed" || row.resource !== null ||
      row.terminalState !== null || row.agentTerminalHandle !== null) return false;
  const projection = row.projection;
  const liveness = projection?.liveness;
  if (liveness?.verdict === "exited") return true;
  // Worktree creation failed before Orca could open the worker's chat.
  return liveness?.verdict === "unverifiable" && liveness.reason === "missing_status" &&
    projection.outcome === "failed" && projection.stage?.detail === "worktree_create" &&
    projection.resource?.state === "absent" && projection.resource.reason === "not_materialized";
}

export function workerInventory(result) {
  const workers = new Map();
  const exitedWorkers = new Map();
  if (!Array.isArray(result?.workers) || result.page?.hasMore !== false ||
      result.page.nextCursor !== null || result.page.total !== result.workers.length) {
    return { workers, exitedWorkers, complete: false };
  }
  let complete = true;
  for (const row of result.workers) {
    const live = row?.terminalState !== "released" && row?.dispatchStatus !== "completed";
    const epoch = row?.resource?.endpointIncarnation;
    const id = typeof epoch === "string" && epoch.startsWith("structured:") ? sessionId(epoch.slice(11)) : null;
    if (id) {
      // A historical exit can explain a row only when this chat maps to one dispatch.
      if (!workers.has(id) && row.dispatchStatus === "completed" && row.resource.ownerDispatchId === row.dispatchId &&
          row.projection?.liveness?.verdict === "exited") {
        exitedWorkers.set(id, { id, dispatchId: row.dispatchId, resourceId: row.resource.id,
          settled: row.workerState === "succeeded", exited: true });
      } else {
        exitedWorkers.delete(id);
      }
      workers.set(id, Boolean(workers.get(id) || live));
    } else if (live && !failedDispatchWithoutChat(row)) {
      complete = false;
    }
  }
  return { workers, exitedWorkers, complete };
}

export function retainedClaudeWorkers(result) {
  if (result?.page?.hasMore !== false || result.page.nextCursor !== null ||
      !Array.isArray(result.workers) || result.page.total !== result.workers.length) return [];
  return result.workers.flatMap(row => {
    const { dispatchId, resource, projection } = row;
    const incarnation = resource?.endpointIncarnation;
    const id = typeof incarnation === "string" && incarnation.startsWith("structured:")
      ? sessionId(incarnation.slice(11)) : null;
    if (!id || !DISPATCH_ID.test(dispatchId) || projection?.provider?.id !== "claude" ||
        projection.host?.kind !== "local" || projection.host.id !== "local" ||
        projection.liveness?.verdict !== "live" || resource.ownershipState !== "owned" ||
        resource.releaseState !== "retained" || resource.retainedReason !== "user_requested" ||
        resource.originDispatchId !== dispatchId || resource.ownerDispatchId !== dispatchId ||
        typeof resource.id !== "string" || resource.priorOwnerDispatchIds?.length !== 0) return [];
    const finished = row.dispatchStatus === "completed" && row.workerState === "succeeded";
    const { activity, backgroundWait: wait } = projection.stage ?? {};
    return [{ id, dispatchId, resourceId: resource.id, settled: finished && activity === "done",
      // Orca keeps a finished worker "working" while commands it started still run, and names those commands.
      backgroundWait: finished && activity === "working" && Number.isSafeInteger(wait?.since) &&
        Array.isArray(wait.commands) && wait.commands.length > 0 }];
  });
}

export function managedWorkerMatches(worker, job) {
  return worker?.id === job?.sessionId && worker?.resourceId === job?.resourceId && Boolean(worker);
}

export function confirmedWorkerCompact(page, attempt) {
  if (page.liveCursor.epoch !== attempt.epoch) return false;
  const turn = page.latestTurn;
  const command = page.items.find(item => item.itemId === turn?.turn?.userItemId);
  // The window limits when compaction starts. A large chat takes about two minutes to compact, so it can
  // finish after the window closes.
  return command?.itemId === `orca:${attempt.operation}` && command.sequence > attempt.sequence &&
    command.body?.command?.name === "compact" &&
    turn.turn.state === "completed" && turn.turn.outcome === "success" &&
    turn.turn.startedAt <= attempt.deadline &&
    page.submissions.some(row => row.clientMessageId === attempt.operation && row.dispatchState === "accepted") &&
    page.items.some(item => item.sequence > attempt.sequence && item.body?.presentation === "compaction" &&
      item.turnScope?.turnItemId === turn.itemId);
}

export function sameCoordinate(left, right) {
  return left?.liveCursor?.epoch === right?.liveCursor?.epoch &&
    left?.liveCursor?.sequence === right?.liveCursor?.sequence && left?.fence === right?.fence;
}

export function trustworthyPage(page, id, now) {
  return page?.sessionId === id && page.direction === "tail" && page.hasNewer === false &&
    typeof page.epoch === "string" && page.epoch.length > 0 && page.liveCursor?.epoch === page.epoch &&
    bounded(page.liveCursor?.sequence, 0, Number.MAX_SAFE_INTEGER) &&
    bounded(page.fence, 1, Number.MAX_SAFE_INTEGER) &&
    bounded(page.hostNow, now - 12_000, now + clockMargin) &&
    typeof page.working === "boolean" && Array.isArray(page.items) &&
    Array.isArray(page.queuedMessages) && Array.isArray(page.actionablePromptIds) &&
    Array.isArray(page.submissions) && Object.hasOwn(page, "queuePause") &&
    Object.hasOwn(page, "nextQueuedMessageId") && Object.hasOwn(page, "backgroundTasks");
}

// Orca runs /compact beside background tasks only in these providers' chats. It refuses the rest until the tasks end.
const COMPACTS_BESIDE_TASKS = new Set(["claude"]);
// Background work that runs no model: a shell command, such as a dev server, or a monitor.
const PROCESS_KINDS = new Set(["command", "monitor"]);
const PROCESS_STATES = new Set(["working", "monitoring"]);

// A task that runs tools reports its current operation, and so does a command that waits on Orca workers.
function runsNoModel(child) {
  return PROCESS_KINDS.has(child?.kind) && PROCESS_STATES.has(child.state) && child.membership === "live" &&
    child.operation === undefined;
}

// What a chat still has running once its turn ends: "none", "commands" when it is only shell commands and
// monitors, or "agents" for subagents, workflows, a wait on workers and any report the plugin can't read.
export function backgroundWork(backgroundTasks) {
  if (backgroundTasks === null) return "none";
  const { state, workerDock: dock, children, tasks = [], incomplete } = backgroundTasks ?? {};
  if (state !== "monitoring" || !Array.isArray(children) || !Array.isArray(tasks) ||
      (incomplete !== undefined && incomplete !== false)) return "agents";
  if (!children.length) {
    // With nothing running, Orca still reports monitoring when the worker dock is present.
    return !tasks.length && typeof dock?.revision === "string" && dock.revision && typeof dock.open === "boolean"
      ? "none" : "agents";
  }
  return children.every(runsNoModel) &&
    tasks.every(task => PROCESS_KINDS.has(task?.kind) && PROCESS_STATES.has(task.state)) ? "commands" : "agents";
}

// Whether a chat's background work holds /compact back. With no provider, any background work does.
export function backgroundBlocks(provider, backgroundTasks) {
  const work = backgroundWork(backgroundTasks);
  return work === "agents" || (work === "commands" && !COMPACTS_BESIDE_TASKS.has(provider));
}

// Orca reports a chat as working while its background commands run, even after its last turn has ended.
export function leadSettled(agent, page) {
  return agent.state === "done" || (agent.state === "working" && backgroundWork(page.backgroundTasks) === "commands");
}

// Orca records how each turn ended, and treats all three endings as done. A stopped or steered turn is
// "interrupted" with "cancellation". An error, refusal or rate limit is "completed" with "failure".
// A turn with no recorded ending stays unconfirmed.
export function settledTurn(turn) {
  return (turn?.state === "completed" && ["success", "failure"].includes(turn.outcome)) ||
    (turn?.state === "interrupted" && turn.outcome === "cancellation");
}

export function checkIdle(agent, page, handoff, options, inventory, now) {
  const skip = (label, detail) => ({ label, detail });
  if (inventory.workers.get(agent.id) === true) return skip("Open dispatch", "Orchestration still owns this chat.");
  const work = backgroundWork(page.backgroundTasks);
  // Orca's working state alone means a turn only when nothing in the background explains it.
  if (page.working || (agent.state === "working" && work === "none")) return skip("Working", "An agent turn is active.");
  if (["waiting", "blocked"].includes(agent.state) || page.actionablePromptIds.length) {
    return skip("Needs input", "Resolve the pending prompt or approval.");
  }
  if (page.queuedMessages.length || page.nextQueuedMessageId !== null || page.queuePause !== null ||
      page.submissions.some(row => !["accepted", "rejected"].includes(row.dispatchState))) {
    return skip("Pending work", "The journal has queued, paused, or unresolved input.");
  }
  if (work === "agents") return skip("Background work", "Orca reports background work for this chat.");
  if (work === "commands" && !COMPACTS_BESIDE_TASKS.has(agent.provider)) {
    return skip("Background commands", "Orca runs /compact in this provider's chats only after their background commands end.");
  }
  if (inventory.workers.has(agent.id)) return skip("Orchestration chat", "This chat has been assigned as a worker.");
  if (!inventory.complete) return skip("Dispatch status unknown", "Worker inventory is incomplete or could not map a live dispatch.");
  if (handoff?.owner !== "native" || handoff.phase !== "idle" || handoff.direction !== null ||
      handoff.stage !== null || handoff.operationId !== null) {
    return skip("Handoff status unknown", "Orca has not confirmed stable native ownership.");
  }
  if (!Array.isArray(options?.conversationCommands) || !options.conversationCommands.includes("compact")) {
    return skip("Unsupported", "This chat does not report a /compact command.");
  }
  if (options.sessionNeverStarted !== false) return skip("No completed turn", "Orca has not confirmed this chat started.");
  const turn = page.latestTurn?.turn;
  if (!leadSettled(agent, page) || !settledTurn(turn) ||
      !bounded(turn.completedAt, 1, now) || !bounded(agent.updatedAt, 1, now)) {
    return skip("Idle state unconfirmed", "Both the live agent and latest journal turn must be settled.");
  }
  return null;
}

export function compactionEvents(page) {
  const items = new Map(page.items.map(item => [item.itemId, item]));
  return page.items.flatMap(item => {
    if (item.body?.kind !== "turn" || typeof item.body.userItemId !== "string") return [];
    const turn = item.body;
    const command = items.get(turn.userItemId)?.body?.command?.name;
    if (command !== "compact") return [];
    const marker = page.items.find(entry => entry.body?.kind === "status" &&
      entry.body.presentation === "compaction" && entry.turnScope?.turnItemId === item.itemId);
    const at = turn.completedAt ?? turn.startedAt;
    if (!Number.isSafeInteger(at)) return [];
    if (marker && turn.state === "completed" && turn.outcome === "success") {
      return [{ at, turnId: item.itemId, kind: "success", detail: "Compaction confirmed." }];
    }
    return [{ at, turnId: item.itemId, kind: "unconfirmed", detail: "The chat has no confirmation for this request." }];
  });
}
