import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { launchWorker } from "../skills/orca-idle-workers/scripts/worker-start.mjs";
import { requestLaunchBridge, startLaunchBridge } from "../src/launch-bridge.mjs";
import { createService } from "../src/service.mjs";

test("the launcher applies live Claude policy and enrolls the exact successful dispatch", async () => {
  // The macOS Unix socket limit requires a short temporary directory.
  const folder = await mkdtemp(join("/tmp", "orca-launch-"));
  const socketPath = join(folder, "launch.sock");
  const dispatchId = "ctx_abcd1234abcd";
  const sessionId = "10000000-0000-4000-8000-000000000001";
  let settings = { idleMinutes: 4, contextPercent: 60, optedOut: [], providerAutomatic: { claude: false } };
  const registrations = [];
  const handle = createService({
    get: async () => settings,
    set: async value => { settings = value; registrations.push(...Object.keys(value.managedWorkers)); }
  }, {
    verify: async () => ({ runtimeId: "test" }),
    claim() {}, compact() {}, releaseWorker() {},
    read: async method => {
      assert.equal(method, "orchestration.workerList");
      return {
        page: { hasMore: false, nextCursor: null, total: 1 },
        workers: [{ dispatchId, resource: {
          id: "wtr_test", endpointIncarnation: `structured:${sessionId}`, ownershipState: "owned",
          releaseState: "retained", retainedReason: "user_requested", originDispatchId: dispatchId,
          ownerDispatchId: dispatchId, priorOwnerDispatchIds: []
        }, projection: {
          provider: { id: "claude" }, host: { kind: "local", id: "local" }, liveness: { verdict: "live" }
        } }]
      };
    }
  });
  const close = await startLaunchBridge(handle, socketPath);
  const start = ["--environment", "local", "--agent", "claude", "--worktree", "current", "--spec", "Test", "--json"];
  const launches = [];
  const dependencies = {
    env: {},
    bridge: (path, options) => requestLaunchBridge(path, { ...options, socketPath }),
    run: async (_cli, args, capture) => {
      launches.push({ args, capture });
      return { code: 0, stdout: JSON.stringify({
        ok: true, result: { dispatchId, agent: "claude", mode: "structured", state: "ready", keptOpen: true }
      }) };
    },
    write() {},
    warn: message => assert.fail(message)
  };
  try {
    await launchWorker(start, dependencies);
    assert.deepEqual(launches[0], { args: start, capture: false });
    assert.deepEqual(registrations, []);
    settings.providerAutomatic.claude = true;
    await launchWorker(start, dependencies);
    assert.deepEqual(launches[1], { args: [...start, "--keep-open"], capture: true });
    assert.deepEqual(registrations, [dispatchId]);
    assert.deepEqual(settings.managedWorkers[dispatchId], { sessionId, resourceId: "wtr_test" });
    await launchWorker([...start, "--keep-open"], dependencies);
    await launchWorker(start.map(value => value === "claude" ? "codex" : value), dependencies);
    assert.ok(launches.slice(2).every(row => !row.capture));
    assert.deepEqual(registrations, [dispatchId]);
  } finally {
    close();
    await rm(folder, { recursive: true });
  }
});

test("the launcher reads the effective provider from the full Orca receipt", async () => {
  const dispatchId = "ctx_abcd1234abcd";
  const start = ["--environment", "local", "--agent", "claude", "--full", "--json"];
  for (const effectiveAgent of ["claude", "codex"]) {
    const requests = [];
    const warnings = [];
    const receipt = JSON.stringify({ ok: true, result: {
      dispatchId, state: "ready", keptOpen: true, mode: { mode: "structured" },
      launch: { requested: { agent: "claude" }, effective: { agent: effectiveAgent } }
    } });
    const code = await launchWorker(start, {
      env: {},
      bridge: async path => {
        requests.push(path);
        return { managed: true };
      },
      run: async (_cli, args, capture) => {
        assert.equal(capture, true);
        assert.deepEqual(args, [...start, "--keep-open"]);
        return { code: 0, stdout: receipt };
      },
      write: value => assert.equal(value, receipt),
      warn: message => warnings.push(message)
    });
    assert.equal(code, 0);
    if (effectiveAgent === "claude") {
      assert.deepEqual(requests, ["/policy", `/register/${dispatchId}`]);
      assert.deepEqual(warnings, []);
    } else {
      assert.deepEqual(requests, ["/policy"]);
      assert.match(warnings[0], /did not enroll/);
    }
  }
});
