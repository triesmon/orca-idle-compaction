// The status bar item, from the summary of the scheduler's last pass. It is hidden while automatic compaction is
// off. Otherwise its text says what needs a look first, then what is happening now, then what is due next.
const SHOWN_TITLES = 3;

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

function quoted(title) {
  const text = title.length > 48 ? `${title.slice(0, 47).trimEnd()}…` : title;
  return `“${text}”`;
}

function titles(list) {
  const shown = list.slice(0, SHOWN_TITLES).map(quoted);
  const more = list.length - shown.length;
  if (more > 0) return `${shown.join(", ")} and ${more} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown.join("");
}

function rulesText({ rules, off }) {
  const rule = ({ idleMinutes, contextPercent }) => `after ${idleMinutes} min idle at ${contextPercent}% context or more`;
  const sentences = rules.map(entry => entry.name ? `${entry.name} chats compact ${rule(entry)}.` : `Chats compact ${rule(entry)}.`);
  if (off.length) sentences.push(`Off for ${off.join(", ")}.`);
  return sentences.join(" ");
}

function due({ title, until }, now) {
  const minutes = Number.isFinite(until) ? Math.ceil((until - now) / 60_000) : 0;
  return minutes > 0 ? `${quoted(title)} in ${minutes} min` : `${quoted(title)} now`;
}

function timeOf(at) {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function statusBarItem(summary, now = Date.now()) {
  if (!summary?.active) return { visible: false };
  const rules = rulesText(summary);
  const item = (text, tooltip, icon = "gauge", tone = "neutral") =>
    ({ visible: true, text, icon, tone, tooltip: [tooltip, rules].filter(Boolean).join(" ") });

  if (summary.error) {
    return item("Idle compaction unavailable", "Couldn't read Orca's chats on the last check. Trying again every 30 seconds.",
      "warning", "warning");
  }
  const { failed, compacting, soon } = summary;
  if (failed.length) {
    return item(`${plural(failed.length, "compaction")} didn't run`,
      `/compact didn't run in ${titles(failed)}. Run it in the chat, or the plugin tries again after the chat's next turn.`,
      "warning", "warning");
  }
  if (compacting.length) {
    return item(`Compacting ${plural(compacting.length, "chat")}`, `Compacting ${titles(compacting)}.`, "refresh", "accent");
  }
  if (soon.length) {
    const next = [...soon].sort((a, b) => (a.until ?? 0) - (b.until ?? 0));
    const listed = next.slice(0, SHOWN_TITLES).map(entry => due(entry, now));
    const more = next.length - listed.length;
    return item(`${soon.length} compacting soon`,
      `Next: ${listed.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`, "gauge", "accent");
  }
  const watching = Number.isInteger(summary.watched) ? `Watching ${plural(summary.watched, "chat")}.` : "";
  const last = summary.last ? `Last compacted ${quoted(summary.last.title)} at ${timeOf(summary.last.at)}.` : "";
  return item("Idle compaction on", [watching, last].filter(Boolean).join(" "));
}
