import { workerIdleMs, WORKER_WINDOW_MS } from "./policy.mjs";

// Every status has a tone, which the panel shows as a color and an icon:
// "scheduled" the plugin will compact the chat, "done" it has, "attention" the chat needs a look,
// "below" it is under its context threshold, "busy" it or its worker is working,
// "off" the plugin won't act on it, and "unknown" its state couldn't be confirmed.
const blocks = new Map([
  ["Open dispatch", ["Waiting for worker", "busy"]],
  ["Working", ["Working", "busy"]],
  ["Pending work", ["Pending work", "busy"]],
  ["Background work", ["Background work", "busy"]],
  ["Background commands", ["Background commands", "busy"]],
  ["Needs input", ["Needs input", "attention"]],
  ["State changed", ["Chat just changed", "attention"]],
  ["Unknown", ["Status unavailable", "attention"]],
  ["Dispatch status unknown", ["Worker status unknown", "unknown"]],
  ["Handoff status unknown", ["Chat ownership unknown", "unknown"]],
  ["Context unknown", ["Context usage unknown", "unknown"]],
  ["Idle state unconfirmed", ["Idle status unknown", "unknown"]],
  ["Unsupported", ["/compact unavailable", "off"]]
]);

function describeWorker(chat, rule, worker, job) {
  // Suggest /compact unless the chat is known to be below its threshold.
  const below = Number.isFinite(chat.percentage) && chat.percentage < rule.contextPercent;
  const manual = chat.idle && chat.canCompactManually && !below ? "Run /compact in this chat." : "";
  // An exited worker can't finish an earlier attempt, so report the exit instead.
  if (job?.attempt && !worker.exited) {
    return { label: "Compaction unconfirmed", hint: "Check the result in the chat.", tone: "attention" };
  }

  const elapsed = chat.sampledAt - chat.completedAt;
  if (job && !job.attempt && worker.settled && chat.idle && elapsed >= WORKER_WINDOW_MS) {
    const limit = WORKER_WINDOW_MS / 60_000;
    return { label: "Idle too long", hint: [`The ${limit} min worker window ended.`, manual].filter(Boolean).join(" "),
      tone: "attention" };
  }
  if (worker?.exited) return { label: "Worker exited", hint: manual, tone: "attention" };
  if (!worker) return { label: "Worker chat", hint: "Only managed Claude workers compact automatically.", tone: "off" };
  if (!job) return { label: "Worker release is off", tone: "off" };
  if (!chat.automatic) return { label: "Automatic compaction off", tone: "off" };
  if (!worker.settled || !chat.idle) return { label: "Waiting for worker", tone: "busy" };
  if (chat.contextFresh && chat.percentage < rule.contextPercent) {
    return { label: `Needs ${rule.contextPercent}% context`, hint: "Worker can close without compacting.", tone: "below" };
  }
  const wait = Math.ceil((workerIdleMs(rule) - elapsed) / 60_000);
  if (wait > 0) return { label: `Worker check in ${wait} min`, tone: "scheduled" };
  return { label: "Worker check pending", tone: "scheduled" };
}

export function chatStatus(chat, rule, worker, job) {
  if (!chat.optedIn) return { label: "Excluded", tone: "off" };
  if (chat.compacting) return { label: "Compacting now", tone: "scheduled" };
  const { label, match } = chat.evaluation;
  if (chat.lastCompact && (label === "Orchestration chat" || label === "Already compacted")) {
    return chat.lastCompact === "success" ? { label: "Compacted", tone: "done" } :
      { label: "Compaction unconfirmed", tone: "attention" };
  }
  if (label === "Orchestration chat") return describeWorker(chat, rule, worker, job);
  if (label === "Already attempted") {
    // The plugin tries once per turn. Orca refused that /compact or never confirmed it, and the chat hasn't moved since.
    const status = { label: "Compaction didn't run", tone: "attention" };
    return chat.canCompactManually ? { ...status, hint: "Run /compact in this chat." } : status;
  }
  if (match || label === "Waiting for idle time" || label === "Below threshold") {
    // Only a chat that will compact gets a countdown. Below its threshold it won't, however long it idles.
    if (chat.percentage < rule.contextPercent) return { label: `Needs ${rule.contextPercent}% context`, tone: "below" };
    if (!chat.automatic) return { label: "Automatic compaction off", tone: "off" };
    if (match) return { label: "Compacting soon", tone: "scheduled" };
    // The panel counts down to `until` each second. The text gives the time left when the chat was read.
    const until = chat.sampledAt - chat.idleMs + rule.idleMinutes * 60_000;
    return { label: `Compacting in ${countdown(until - chat.sampledAt)}`, tone: "scheduled",
      wait: { until, then: "Compacting soon" } };
  }
  const [text, tone] = blocks.get(label) ?? [label, "unknown"];
  return { label: text, tone };
}

// Seconds under a minute, then minutes and seconds, then hours and minutes. The panel's countdown matches.
export function countdown(ms) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}
