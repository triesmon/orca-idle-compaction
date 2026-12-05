import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createConnection } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DISPATCH_ID } from "./policy.mjs";

const profile = join(homedir(), "Library", "Application Support", "orca");
const attemptRoot = join(dirname(profile), "Orca Idle Compaction");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MY_UID = process.getuid?.();
const limit = 16 * 1024 * 1024;
const orcaCLI = "/Applications/Orca.app/Contents/Resources/bin/orca";
const exec = promisify(execFile);

function ownedPrivate(info) {
  return MY_UID !== undefined && info.uid === MY_UID && (info.mode & 0o077) === 0;
}

async function trustedDirectory(directory) {
  const info = await lstat(directory);
  return ownedPrivate(info) && info.isDirectory() && await realpath(directory) === directory;
}

async function localEndpoint() {
  if (process.platform !== "darwin" || !await trustedDirectory(profile)) {
    throw new Error("The stock macOS Orca profile is unavailable or its directory is not private.");
  }
  const file = await open(join(profile, "orca-runtime.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
  let data;
  try {
    const info = await file.stat();
    if (!ownedPrivate(info) || !info.isFile() || info.size > 8192) {
      throw new Error("Orca runtime metadata is not a private regular file.");
    }
    data = JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
  if (!uuid.test(data.runtimeId) || !Number.isSafeInteger(data.pid) || data.pid <= 1 ||
      typeof data.authToken !== "string" || !/^[0-9a-f]{48}$/.test(data.authToken)) {
    throw new Error("Orca runtime metadata format is unsupported.");
  }
  const sockets = data.transports?.filter(row => row.kind === "unix") ?? [];
  const address = sockets[0]?.endpoint;
  if (sockets.length !== 1 || typeof address !== "string" ||
      basename(address) !== `o-${data.pid}-${data.runtimeId.slice(0, 4)}.sock` ||
      dirname(address) !== profile) {
    throw new Error("Orca did not publish the expected private profile socket.");
  }
  const info = await lstat(address);
  if (!ownedPrivate(info) || !info.isSocket()) {
    throw new Error("The published Orca socket is not private to this user.");
  }
  process.kill(data.pid, 0);
  return { address, runtimeId: data.runtimeId, token: data.authToken };
}

const READS = new Set([
  "status.get", "agent.list", "agent.show", "agentSession.options", "agentSession.history",
  "agentSession.handoffStatus", "orchestration.workerList", "session.tabs.list"
]);
// Orca's tab list was checked for side effects only for the Floating Workspace, whose chats `agent.list`
// leaves out. It also keeps Orca's in-memory mobile tab view current, which Orca does for its own clients.
const FLOATING_TABS = JSON.stringify({ worktree: "id:global-floating-terminal" });

export class RuntimeError extends Error {
  // `refused` marks an answer from Orca that turned the request down, as opposed to no usable answer.
  constructor(code, message, refused = false) {
    super(message);
    this.code = code;
    this.refused = refused;
  }
}

export async function readRuntime(method, params, expectedRuntimeId) {
  if (!READS.has(method) || (method === "session.tabs.list" && JSON.stringify(params) !== FLOATING_TABS)) {
    throw new Error("Unsupported Orca read.");
  }
  return rpc(await runtimeEndpoint(expectedRuntimeId), method, params);
}

async function runtimeEndpoint(expectedRuntimeId) {
  const endpoint = await localEndpoint();
  if (expectedRuntimeId && expectedRuntimeId !== endpoint.runtimeId) {
    throw new RuntimeError("runtime_changed", "Orca restarted. Refresh live state.");
  }
  return endpoint;
}

async function rpc(endpoint, method, params, timeout = 8500) {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const connection = createConnection(endpoint.address);
    const timer = setTimeout(() => finish(new RuntimeError("timeout", "Orca did not answer in time.")), timeout);
    let buffer = "";
    let settled = false;
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connection.destroy();
      if (error) reject(error);
      else resolve(value);
    }
    connection.setEncoding("utf8");
    connection.once("connect", () => connection.write(JSON.stringify({
      id, method, params, authToken: endpoint.token
    }) + "\n"));
    connection.once("error", () => finish(new RuntimeError("connection", "Could not connect to Orca.")));
    connection.once("close", () => finish(new RuntimeError("connection", "Orca closed the connection before answering.")));
    connection.on("data", chunk => {
      buffer += chunk;
      if (buffer.length > limit) return finish(new RuntimeError("response_limit", "Orca response exceeded the size limit."));
      try {
        let newline;
        while ((newline = buffer.indexOf("\n")) !== -1 && !settled) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          const reply = JSON.parse(line);
          if (reply._keepalive === true) continue;
          if (reply.id !== id || reply._meta?.runtimeId !== endpoint.runtimeId || typeof reply.ok !== "boolean") {
            return finish(new RuntimeError("protocol", "Orca returned an unexpected response."));
          }
          if (reply.ok) {
            finish(null, reply.result);
          } else {
            const code = /^[a-z][a-z0-9_]{0,79}$/.test(reply.error?.code) ? reply.error.code : "unknown";
            finish(new RuntimeError(code, `Orca refused the request (${code}).`, true));
          }
        }
      } catch {
        finish(new RuntimeError("protocol", "Orca returned an unreadable response."));
      }
    });
  });
}

export async function verifyRuntime() {
  const endpoint = await localEndpoint();
  const result = await rpc(endpoint, "status.get");
  if (typeof result?.appVersion !== "string" || !result.appVersion || result.graphStatus !== "ready" ||
      result?.desktopWindowStatus !== "available" || result?.hostPlatform !== "darwin" ||
      result?.runtimeId !== endpoint.runtimeId) {
    throw new RuntimeError("runtime_unavailable", "A ready local Orca desktop is required.");
  }
  return { runtimeId: result.runtimeId, version: result.appVersion };
}

// One durable claim per chat and turn. Both the sidebar worker and companion use this directory.
function claimPath(id, turnId) {
  return join(attemptRoot, "attempts", createHash("sha256").update(JSON.stringify([id, turnId])).digest("hex"));
}

export async function claimCompaction(id, turnId) {
  for (const path of [attemptRoot, join(attemptRoot, "attempts")]) {
    await mkdir(path, { mode: 0o700 }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!await trustedDirectory(path)) throw new Error("Compaction attempt storage is unavailable.");
  }
  const path = claimPath(id, turnId);
  let file;
  try {
    file = await open(path, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") return null;
    throw error;
  }
  await file.close();
  return () => unlink(path);
}

// True once /compact has been claimed for this chat turn. The scheduler never sends twice for one turn.
export async function compactionClaimed(id, turnId) {
  try {
    await lstat(claimPath(id, turnId));
    return true;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

export function compactEnvelope(sessionId, fence) {
  return {
    sessionId,
    clientOperationId: `${Date.now()}-${randomUUID().replaceAll("-", "")}`,
    expectedRuntimeFence: fence,
    payloadFingerprint: createHash("sha256").update(JSON.stringify({
      fields: { command: "compact" }, method: "agentSession.conversationCommand", sessionId
    })).digest("hex")
  };
}

export async function sendCompactCommand(runtimeId, envelope) {
  return rpc(await runtimeEndpoint(runtimeId), "agentSession.conversationCommand",
    { envelope, command: "compact" }, 45_000);
}

export async function releaseManagedWorker(runtimeId, dispatch) {
  if (!DISPATCH_ID.test(dispatch)) throw new Error("Invalid worker dispatch.");
  await runtimeEndpoint(runtimeId);
  // The installed CLI supplies the host's orchestration mutation contract and request ID.
  const { stdout } = await exec(orcaCLI, ["orchestration", "worker-release", "--dispatch", dispatch,
    "--environment", "local", "--full", "--json"], { timeout: 30_000 });
  const receipt = JSON.parse(stdout);
  if (!receipt.ok || receipt.result?.dispatchId !== dispatch) throw new Error("Orca did not confirm the worker release.");
  return receipt.result;
}
