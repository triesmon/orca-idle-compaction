import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { once } from "node:events";
import { createCompanion } from "../src/server.mjs";

test("loopback routes reject foreign origins, unsafe methods, host rebinding, and simple form posts", async t => {
  const actions = [];
  const server = createCompanion(async (action, payload) => {
    actions.push(action);
    return { action, payload };
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const mutation = { "Content-Type": "application/json", "X-Idle-Compaction": "1" };
  const payload = JSON.stringify({ action: "policy", idleMinutes: 12, contextPercent: 60 });
  const post = headers => fetch(`${origin}/api/settings`, { method: "POST", headers, body: payload });

  assert.equal((await fetch(origin)).status, 200);
  assert.equal((await fetch(`${origin}/api/state`)).status, 403);
  assert.equal((await post(mutation)).status, 403);
  assert.equal((await post({ ...mutation, Origin: "https://example.test" })).status, 403);
  assert.equal((await post({ Origin: origin, "Content-Type": "text/plain" })).status, 403);
  assert.equal((await fetch(`${origin}/api/state`, { method: "OPTIONS", headers: { Origin: "https://example.test" } })).status, 403);
  const rebound = await new Promise((resolve, reject) => {
    request(`${origin}/api/state`, { headers: { Host: "rebind.example.test", "X-Idle-Compaction": "1" } },
      response => { response.resume(); resolve(response.statusCode); }).on("error", reject).end();
  });
  assert.equal(rebound, 403);
  assert.deepEqual(actions, []);
  const state = await fetch(`${origin}/api/state`, { headers: { "X-Idle-Compaction": "1" } });
  assert.equal(state.status, 200);
  assert.equal(state.headers.get("access-control-allow-origin"), null);
  assert.match(state.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  const saved = await post({ ...mutation, Origin: origin });
  assert.equal(saved.status, 200);
  assert.deepEqual(actions, ["state", "settings"]);
});
