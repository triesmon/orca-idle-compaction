import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { claimCompaction, readRuntime, sendCompactCommand, verifyRuntime } from "../src/runtime.mjs";
import { createService, startScheduler } from "../src/service.mjs";

const cli = "/Applications/Orca.app/Contents/Resources/bin/orca";
const launch = promisify(execFile);
const normalize = id => id?.replace(/^orca_session_id:/, "");
const uuid = /^[0-9a-f-]{36}$/;

async function main() {
  if (process.argv.slice(2).join(" ") !== "--create-disposable") {
    throw new Error("Requires --create-disposable to launch and compact one new synthetic Codex chat.");
  }
  const { runtimeId } = await verifyRuntime();
  const list = () => readRuntime("agent.list", {}, runtimeId);
  const before = await list();
  if (before.truncated !== false) throw new Error("Initial session listing is incomplete.");
  const existing = new Set(before.agents.map(a => normalize(a.orcaSessionId)));
  const nonce = randomUUID().slice(0, 8);
  const payload = Array.from({ length: 600 }, (_, i) =>
    `fixture-row-${i}: lemon, spruce, basalt, chalk, amber. Rotate the sample label for exercise ${i}.`
  ).join("\n");
  const prompt = `Disposable idle compaction smoke test ${nonce}. Do not use tools, read files, or modify anything. Reply with exactly SMOKE-${nonce} after reading this synthetic fixture.\n\n${payload}`;
  const { stdout } = await launch(cli, ["agent", "launch", "--environment", "local",
    "--surface", "chat", "--agent", "codex", "--prompt", prompt, "--json"],
  { timeout: 40_000, maxBuffer: 4 * 1024 * 1024 });
  const receipt = JSON.parse(stdout);
  const outcome = receipt.result?.launch?.outcome ?? receipt.result?.outcome;
  const sessionId = normalize(outcome?.orcaSessionId ?? outcome?.sessionId);
  if (!receipt.ok || outcome?.kind !== "structured" || !uuid.test(sessionId) || existing.has(sessionId)) {
    console.log("Launch receipt shape", Object.keys(receipt.result ?? {}), Object.keys(outcome ?? {}));
    throw new Error("Could not prove the launch receipt identifies a new structured chat.");
  }
  console.log(`Disposable chat ${sessionId}`);
  const history = () => readRuntime("agentSession.history", { sessionId, direction: "tail", limit: 35 }, runtimeId);
  let page;
  for (let i = 0; i < 40; i++) {
    const location = await readRuntime("agent.show", { id: `orca_session_id:${sessionId}` }, runtimeId);
    page = (await history()).page;
    const turn = page?.latestTurn?.turn;
    const fixture = page?.items?.some(item => item.body?.kind === "message" && item.body.role === "user" &&
      item.body.blocks?.some(block => block.type === "text" && block.text?.startsWith(`Disposable idle compaction smoke test ${nonce}.`)));
    if (fixture && location?.kind === "chat" && location.places?.length === 1 && location.places[0].state === "done" && location.places[0].hostId === "local" && page.working === false && turn?.state === "completed" &&
        turn.outcome === "success" && page.queuedMessages?.length === 0 && page.actionablePromptIds?.length === 0 &&
        page.backgroundTasks === null) break;
    page = null;
    await wait(1000);
  }
  if (!page || !Number.isSafeInteger(page.fence) || page.fence < 1) {
    throw new Error("Disposable chat did not reach an evidenced idle state. No command sent.");
  }
  const options = await readRuntime("agentSession.options", { sessionId }, runtimeId);
  if (!options.conversationCommands?.includes("compact")) throw new Error("Provider does not expose compact.");
  const policy = { idleMinutes: 1, contextPercent: 1, automatic: true, optedIn: [sessionId] };
  let operationId;
  const handle = createService({ get: async () => policy }, {
    verify: async () => {
      const live = await verifyRuntime();
      if (live.runtimeId !== runtimeId) throw new Error("Orca restarted.");
      return live;
    },
    read: readRuntime,
    claim: claimCompaction,
    compact: async (id, envelope) => {
      if (envelope.sessionId !== sessionId || operationId) throw new Error("Unexpected compaction attempt.");
      operationId = envelope.clientOperationId;
      const reply = await sendCompactCommand(id, envelope);
      console.log(`Automatic RPC acknowledged: ${reply?.ok === true}`);
      return reply;
    }
  });
  const stop = startScheduler(handle, message => console.log(`Scheduler: ${message}`), 2000);
  console.log("Waiting for the one-minute idle policy with no new prompt.");
  try {
    for (let i = 0; i < 125; i++) {
      const current = (await history()).page;
      if (current?.liveCursor?.epoch !== page.liveCursor?.epoch) throw new Error("Journal epoch changed. Outcome unconfirmed.");
      const receipt = operationId && current?.submissions?.find(row => row.clientMessageId === operationId);
      const command = current?.items?.find(item => item.body?.command?.name === "compact" &&
        item.sequence > page.liveCursor.sequence);
      const turn = current?.latestTurn;
      const marker = current?.items?.find(item => item.body?.presentation === "compaction" &&
        item.sequence > page.liveCursor.sequence && item.turnScope?.turnItemId === turn?.itemId);
      if (receipt?.dispatchState === "accepted" && command && turn?.turn?.userItemId === command.itemId &&
          turn.turn.state === "completed" && turn.turn.outcome === "success" && marker) {
        console.log(JSON.stringify({
          evidence: "Provider compaction marker and successful command turn matched the accepted operation",
          beforeSequence: page.liveCursor.sequence, markerSequence: marker.sequence,
          terminalSequence: current.liveCursor.sequence, observedSuccess: true
        }));
        return;
      }
      if (receipt?.dispatchState === "rejected" || (command && turn?.turn?.userItemId === command.itemId &&
          turn.turn.state === "completed" && turn.turn.outcome !== "success")) {
        console.log("Command turn was refused or ended without success.");
        process.exitCode = 2;
        return;
      }
      if (i === 124) console.log("Evidence summary", {
        operationSent: !!operationId,
        receipt: receipt?.dispatchState, command: !!command, outcome: turn?.turn?.outcome,
        compactionItems: current?.items?.filter(item => item.body?.presentation === "compaction")
          .map(item => ({ sequence: item.sequence, scope: item.turnScope?.kind, matchesTurn: item.turnScope?.turnItemId === turn?.itemId }))
      });
      await wait(1000);
    }
  } finally {
    stop();
  }
  console.log("Outcome unconfirmed. No retry was sent.");
  process.exitCode = 2;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
