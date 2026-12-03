#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { requestLaunchBridge } from "../../../src/launch-bridge.mjs";

const booleanFlags = new Set(["--json", "--full", "--keep-open", "--help"]);
const valueFlags = new Set([
  "--task", "--spec", "--spec-file", "--worktree", "--agent", "--task-title", "--deps", "--parent",
  "--model", "--effort", "--name", "--repo", "--base-branch", "--display-name", "--comment",
  "--setup", "--timeout-ms", "--run", "--from", "--item", "--for", "--environment", "--pairing-code",
  "--on", "--terminal", "--retry-of", "--retry-request"
]);

export function eligibleLaunch(args, env) {
  const flags = new Map();
  for (let cursor = 0; cursor < args.length; cursor++) {
    const [flag, ...parts] = args[cursor].split("=");
    if (flags.has(flag)) return false;
    if (booleanFlags.has(flag) && !parts.length) flags.set(flag, true);
    else if (valueFlags.has(flag)) {
      const value = parts.length ? parts.join("=") : args[++cursor];
      if (!value) return false;
      flags.set(flag, value);
    } else return false;
  }
  return flags.get("--agent") === "claude" &&
    (flags.get("--environment") ?? env.ORCA_ENVIRONMENT ?? "local") === "local" &&
    !flags.has("--keep-open") && !flags.has("--help") && !flags.has("--terminal") &&
    !flags.has("--retry-request") && !flags.has("--on") && !flags.has("--pairing-code") &&
    (!env.ORCA_PAIRING_CODE || flags.get("--environment") === "local");
}

async function runCLI(cli, args, captured) {
  const child = spawn(cli, ["orchestration", "worker-start", ...args], {
    stdio: ["inherit", captured ? "pipe" : "inherit", "inherit"]
  });
  const output = [];
  child.stdout?.on("data", chunk => output.push(chunk));
  const [code] = await once(child, "close");
  return { code: code ?? 1, stdout: Buffer.concat(output).toString("utf8") };
}

export async function launchWorker(args, {
  env = process.env, bridge = requestLaunchBridge, run = runCLI, warn = message => console.error(message),
  write = value => process.stdout.write(value)
} = {}) {
  const cli = env.ORCA_CLI_COMMAND || "/Applications/Orca.app/Contents/Resources/bin/orca";
  if (args.length === 1 && args[0] === "--status") {
    write(JSON.stringify(await bridge("/policy")) + "\n");
    return 0;
  }

  const eligible = eligibleLaunch(args, env);
  const policy = eligible ? await bridge("/policy").catch(() => null) : null;
  if (eligible && policy === null) warn("Idle Compaction is unavailable. Launching with Orca defaults.");
  const managed = policy?.managed === true;
  if (!managed) return (await run(cli, args, false)).code;

  const options = [...args, "--keep-open", ...(args.includes("--json") ? [] : ["--json"])];
  const { code, stdout } = await run(cli, options, true);
  write(stdout);
  let receipt;
  try {
    receipt = JSON.parse(stdout);
  } catch {
    // Preserve the original launch output and exit status.
  }
  const launched = receipt?.result;
  if (code || !receipt?.ok || launched?.state !== "ready") return code;
  const agent = launched.launch?.effective?.agent ?? launched.agent ?? launched.launch?.requested?.agent;
  if (agent !== "claude" || (launched.mode?.mode ?? launched.mode) !== "structured" || launched.keptOpen !== true ||
      !/^ctx_[a-f0-9]{12}$/.test(launched.dispatchId)) {
    warn("Idle Compaction did not enroll this launch. Check the worker receipt for its mode and keep-open state.");
    return code;
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const reply = await bridge(`/register/${launched.dispatchId}`, { method: "POST", timeout: 10_000 }).catch(() => null);
    if (reply?.managed === true) return code;
    if (attempt < 4) await wait(300);
  }
  warn(`Worker ${launched.dispatchId} is still open. To enroll it, select “Close worker when finished” in Idle Compaction.`);
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  launchWorker(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
