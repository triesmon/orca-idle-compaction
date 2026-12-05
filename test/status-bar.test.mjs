import test from "node:test";
import assert from "node:assert/strict";
import { statusBarItem } from "../src/status-bar.mjs";

const now = Date.now();
const claude = { rules: [{ name: "Claude", idleMinutes: 4, contextPercent: 30 }], off: [] };
const base = { active: true, error: false, ...claude, watched: 3, compacting: [], soon: [], failed: [], last: null };
const rules = "Claude chats compact after 4 min idle at 30% context or more.";

test("the status bar item is hidden while automatic compaction is off", () => {
  assert.deepEqual(statusBarItem({ ...base, active: false }), { visible: false });
  assert.deepEqual(statusBarItem(null), { visible: false });
});

test("the status bar item says it is on, what it watches, the rules and the last compaction", () => {
  const at = new Date(2026, 11, 4, 21, 5).getTime();
  const time = new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  assert.deepEqual(statusBarItem({ ...base, last: { title: "Fix image upload timeouts", at } }, now), {
    visible: true, text: "Idle compaction on", icon: "gauge", tone: "neutral",
    tooltip: `Watching 3 chats. Last compacted “Fix image upload timeouts” at ${time}. ${rules}`
  });
  // Before the first pass it shows only the rules, here the default with an exception.
  assert.equal(statusBarItem({ ...base, watched: null, rules: [{ name: null, idleMinutes: 4, contextPercent: 60 }], off: ["Codex"] }).tooltip,
    "Chats compact after 4 min idle at 60% context or more. Off for Codex.");
});

test("the status bar item counts chats due soon and lists the next ones first", () => {
  const item = statusBarItem({ ...base, soon: [
    { title: "B", until: now + 150_000 }, { title: "A", until: now + 60_000 }, { title: "C", until: null }, { title: "D", until: now + 239_000 }
  ] }, now);
  assert.deepEqual([item.text, item.icon, item.tone], ["4 compacting soon", "gauge", "accent"]);
  assert.equal(item.tooltip, `Next: “C” now, “A” in 1 min, “B” in 3 min and 1 more. ${rules}`);
});

test("the status bar item shows a compaction in progress and one that didn't run, that first", () => {
  const compacting = statusBarItem({ ...base, compacting: ["Redesign the checkout summary"] });
  assert.deepEqual([compacting.text, compacting.icon, compacting.tone, compacting.tooltip],
    ["Compacting 1 chat", "refresh", "accent", `Compacting “Redesign the checkout summary”. ${rules}`]);
  const failed = statusBarItem({ ...base, compacting: ["A"], failed: ["B", "C"] });
  assert.deepEqual([failed.text, failed.icon, failed.tone], ["2 compactions didn't run", "warning", "warning"]);
  assert.equal(failed.tooltip,
    `/compact didn't run in “B” and “C”. Run it in the chat, or the plugin tries again after the chat's next turn. ${rules}`);
});

test("the status bar item warns when the last pass couldn't read Orca, and shortens long names", () => {
  const offline = statusBarItem({ ...base, error: true, failed: ["A"] });
  assert.deepEqual([offline.text, offline.icon, offline.tone], ["Idle compaction unavailable", "warning", "warning"]);
  const long = "Implement the new billing export with retries, backoff and a dead letter queue";
  const item = statusBarItem({ ...base, compacting: [long, "B", "C", "D", "E"] });
  assert.equal(item.tooltip,
    `Compacting “Implement the new billing export with retries,…”, “B”, “C” and 2 more. ${rules}`);
});
