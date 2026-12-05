(() => {
  const $ = id => document.getElementById(id);
  const form = $("policy");
  const provider = $("provider");
  const inputIdle = $("idle");
  const inputContext = $("context");
  const refresh = $("refresh");
  const preview = $("preview");
  const automatic = $("automatic");
  const automaticReset = $("auto-reset");
  const save = $("save");
  const reset = $("reset");
  const cancel = $("cancel");
  const filter = $("filter");
  const chatView = $("chat-view");
  const chatList = $("chats");
  const activity = $("activity-content");
  const app = { value: null, provider: "", busy: false, policyDirty: false, activityDrawn: null, showAllChats: false };
  // One icon per status tone (see chat-status.mjs), drawn in the tone's color. The label carries the meaning.
  const icons = {
    scheduled: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    done: '<circle cx="12" cy="12" r="9"/><path d="m8 12.5 2.5 2.5 5.5-5.5"/>',
    attention: '<path d="M10.3 4.3 2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0z"/><path d="M12 10v4M12 17.5h.01"/>',
    below: '<path d="M3.5 16.5a8.5 8.5 0 0 1 17 0"/><path d="m12 16.5 3.5-4.5"/>',
    busy: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
    off: '<circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/>',
    unknown: '<circle cx="12" cy="12" r="9"/><path d="M9.6 9.3a2.5 2.5 0 0 1 4.8 1c0 1.7-2.4 2.2-2.4 3.7M12 17.5h.01"/>'
  };
  const workerHelp = "After the task succeeds, compact if needed and close this worker.";
  const activityNames = {
    success: "Compacted", released: "Released", unconfirmed: "Unconfirmed", skipped: "Skipped",
    submitted: "Submitted", queued: "Queued", refused: "Refused"
  };

  function node(tag, name, content) {
    const el = document.createElement(tag);
    if (name) el.className = name;
    if (content !== undefined) el.textContent = content;
    return el;
  }

  function focusTarget(container, key) {
    if (!key) return null;
    return [...container.querySelectorAll("[data-focus-key]")].find(el => el.dataset.focusKey === key);
  }

  function redraw(container, render) {
    const key = container.contains(document.activeElement) ? document.activeElement.dataset.focusKey : undefined;
    render();
    const current = focusTarget(container, key);
    if (current && !current.disabled) current.focus({ preventScroll: true });
  }

  async function request(action, payload) {
    if (typeof window.orca?.plugin?.request === "function") {
      return window.orca.plugin.request(action, payload ?? {}, { timeoutMs: 60_000 });
    }
    const options = { headers: { "X-Idle-Compaction": "1" } };
    if (action !== "state") {
      options.method = "POST";
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(payload ?? {});
    }
    const response = await fetch(`/api/${action}`, options);
    const value = await response.json();
    if (!response.ok) throw new Error(value.error);
    return value;
  }

  function setControls() {
    const live = Boolean(app.value?.runtime.scannedAt);
    refresh.disabled = app.busy;
    preview.disabled = app.busy || !live || app.policyDirty;
    filter.disabled = app.busy || !live;
    chatView.disabled = app.busy || !live;
    automatic.disabled = app.busy || !app.value?.auto.available;
    automaticReset.disabled = automatic.disabled;
    provider.disabled = app.busy || !app.value || app.policyDirty;
    inputIdle.disabled = app.busy || !app.value;
    inputContext.disabled = app.busy || !app.value;
    save.disabled = app.busy || !app.value || !app.policyDirty;
    save.hidden = !app.policyDirty;
    reset.disabled = app.busy || !app.value || app.policyDirty;
    cancel.disabled = app.busy || !app.value;
    cancel.hidden = !app.policyDirty;
    for (const checkbox of chatList.querySelectorAll("input")) checkbox.disabled = app.busy;
    form.setAttribute("aria-busy", String(app.busy));
  }

  function notice(id, message) {
    const el = $(id);
    el.hidden = !message;
    if (el.textContent !== message) el.textContent = message;
  }

  function setConnection(text, live) {
    const el = $("connection");
    el.textContent = text;
    el.classList.toggle("live", live);
    el.classList.toggle("error", !live);
  }

  function timeLabel(at) {
    return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" }).format(at);
  }

  function providerName(id) {
    return app.value.providers.find(provider => provider.id === id)?.label ?? id;
  }

  function plural(count, one, many = `${one}s`) {
    return `${count}\u00a0${count === 1 ? one : many}`;
  }

  function idleAge(ms) {
    const minutes = Math.floor(ms / 60_000);
    if (!minutes) return "<1 min";
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
    const days = Math.floor(hours / 24);
    return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
  }

  // Seconds under a minute, then minutes and seconds, then hours and minutes. Matches chat-status.mjs.
  function countdown(ms) {
    const seconds = Math.max(0, Math.ceil(ms / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  }

  // Every second, waits count down and idle times keep pace between refreshes.
  function tick() {
    const now = Date.now();
    for (const el of chatList.querySelectorAll("[data-since]")) {
      const text = idleAge(now - Number(el.dataset.since));
      if (el.textContent !== text) el.textContent = text;
    }
    for (const el of chatList.querySelectorAll("[data-until]")) {
      const left = Number(el.dataset.until) - now;
      const text = left > 0 ? `Compacting in ${countdown(left)}` : el.dataset.then;
      if (el.textContent !== text) el.textContent = text;
    }
  }

  // Only a name that doesn't fit fades out at its end. Checked after each draw and when the list resizes.
  function markOverflow() {
    for (const el of chatList.querySelectorAll(".chat-title, .chat-model")) {
      el.classList.toggle("overflows", el.scrollWidth > el.clientWidth);
    }
  }

  function modelName(chat) {
    return chat.model?.label ?? providerName(chat.provider) ?? chat.agent;
  }

  // Names that differ only in case or punctuation read as the same name.
  function plainName(value) {
    return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  }

  function sameName(a, b) {
    return a === b || (plainName(a) !== "" && plainName(a) === plainName(b));
  }

  // A worktree named like its project adds nothing under the project's heading. That includes a
  // branch-style name such as "codex/sample-app" under "sample-app".
  function repeatsProject(workspace, project) {
    return sameName(workspace, project) || sameName(workspace.split("/").pop(), project);
  }

  function statusIcon(tone) {
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("aria-hidden", "true");
    icon.classList.add("status-icon");
    icon.innerHTML = icons[tone] ?? icons.unknown;
    return icon;
  }

  function chatBody(chat, project) {
    const body = node("div", "chat-body");
    const message = chat.status ?? chat.evaluation;
    const tone = message.tone ?? "unknown";
    const status = node("p", `chat-status tone-${tone}`);
    const label = node("strong", "status", message.label);
    if (message.wait) {
      label.dataset.until = message.wait.until;
      label.dataset.then = message.wait.then;
    }
    const text = node("span");
    text.append(label);
    if (message.hint) text.append(node("span", "status-hint", ` · ${message.hint}`));
    status.append(statusIcon(tone), text);
    status.title = chat.evaluation.detail;
    // The model has its own column in a wide panel. A narrow one shows it here, before the worktree.
    const meta = node("small", "chat-meta");
    const model = node("span", "meta-model", modelName(chat));
    if (chat.model) model.title = chat.model.id;
    meta.append(model);
    if (!repeatsProject(chat.workspace, project)) meta.append(node("span", "meta-place", chat.workspace));
    body.append(status, meta);
    return body;
  }

  function modelCell(chat) {
    const cell = node("div", "chat-model", modelName(chat));
    if (chat.model) cell.title = chat.model.id;
    return cell;
  }

  function idleCell(chat) {
    const cell = node("div", "idle-time");
    // Orca reports an idle chat as working while its background commands run.
    if ((chat.state === "done" || chat.idle) && Number.isFinite(chat.idleMs)) {
      const age = node("span", "", idleAge(chat.idleMs));
      age.dataset.since = chat.sampledAt - chat.idleMs;
      cell.append(node("span", "sr-only", "Idle "), age);
    } else {
      const none = node("span", "not-idle", "—");
      none.setAttribute("aria-hidden", "true");
      cell.append(none, node("span", "sr-only", "Not idle"));
    }
    return cell;
  }

  // Each cell carries its own screen reader text, so the visual column heads are hidden from it.
  function columnHeads() {
    const head = node("li", "chat-columns");
    head.setAttribute("aria-hidden", "true");
    head.append(node("span"), node("span", "model-head", "Model"), node("span", "", "Idle"), node("span", "", "Context"));
    return head;
  }

  // A chat groups under its Orca project, or under its folder when it has none. A folder named like a
  // project joins that project's group, which takes the project's name. Groups keep the list's
  // most-recent-first order, placed by each group's latest chat.
  function byProject(chats) {
    const projects = new Map();
    for (const chat of chats) {
      const name = chat.project ?? chat.workspace;
      const key = plainName(name) || name;
      const group = projects.get(key) ?? { name, isProject: false, chats: [] };
      if (chat.project && !group.isProject) Object.assign(group, { name: chat.project, isProject: true });
      group.chats.push(chat);
      projects.set(key, group);
    }
    return [...projects.values()];
  }

  function chatRow(chat, project) {
    const row = node("li", "chat");
    row.dataset.tone = (chat.status ?? chat.evaluation).tone ?? "unknown";
    const label = node("label", "chat-label");
    const check = node("input", "opt-in");
    check.type = "checkbox";
    check.checked = chat.optedIn;
    check.dataset.focusKey = `include:${chat.id}`;
    check.setAttribute("aria-label", `Include ${chat.title} in compaction`);
    check.disabled = app.busy;
    check.addEventListener("change", () => run("settings", { action: "opt-in", id: chat.id, value: check.checked }));
    // A long name fades out at the end of its column, so the full name is also its tooltip.
    const name = node("span", "chat-title", chat.title);
    name.title = chat.title;
    label.append(check, name);

    const usage = node("div", "usage");
    if (chat.percentage !== null && chat.percentage !== undefined) {
      const meter = node("progress", "meter");
      meter.max = 100;
      meter.value = Math.min(chat.percentage, 100);
      meter.setAttribute("aria-label", `${chat.title} context usage`);
      // The visible percentage should cross an integer threshold when the policy does.
      const text = `${chat.estimated ? "≈" : ""}${Math.floor(chat.percentage)}%`;
      usage.classList.toggle("last-known", !chat.contextFresh);
      usage.append(meter, node("span", "percent", text));
      usage.title = chat.contextFresh ? "Context usage" : "Last reported context";
    } else {
      const unknown = node("span", "no-context", "—");
      unknown.setAttribute("aria-hidden", "true");
      usage.append(unknown, node("span", "sr-only", "Context unknown"));
      usage.title = "Context unknown";
    }

    const body = chatBody(chat, project);
    if (chat.worker) {
      const toggle = node("label", "worker-toggle");
      const box = node("input");
      box.type = "checkbox";
      box.checked = chat.worker.managed;
      box.disabled = app.busy;
      box.title = workerHelp;
      box.dataset.focusKey = `worker:${chat.id}`;
      box.addEventListener("change", () => run("settings", {
        action: "manage-worker", dispatchId: chat.worker.dispatchId, value: box.checked
      }));
      toggle.title = workerHelp;
      toggle.append(box, "Close worker when finished", node("span", "sr-only", ` · ${chat.title}`));
      body.append(toggle);
      if (chat.worker.managed && !chat.automatic && chat.optedIn && chat.status?.label !== "Automatic compaction off") {
        body.append(node("p", "row-warning", "Automatic compaction off"));
      }
    }
    row.append(label, modelCell(chat), idleCell(chat), usage, body);
    return row;
  }

  function drawChats() {
    if (!app.value) return;
    const selected = app.provider;
    const name = providerName(selected);
    const allChats = selected ? `${name} chats` : "Workspace chats";
    const idleChats = selected ? `Idle ${name} chats` : "Idle chats";
    $("chats-heading").textContent = app.showAllChats ? allChats : idleChats;
    chatView.textContent = app.showAllChats ? "Show idle chats" : "Show all chats";
    if (!app.value.runtime.scannedAt) {
      notice("worker-warning", "");
      $("count").textContent = "Chat list unavailable";
      chatList.replaceChildren(node("li", "empty", "Refresh to try again."));
      return;
    }
    const chats = selected ? app.value.chats.filter(chat => chat.provider === selected) : app.value.chats;
    const listed = app.showAllChats ? chats : chats.filter(chat => chat.idle);
    const query = filter.value.toLocaleLowerCase().trim();
    const shown = listed.filter(chat => [
      chat.title, chat.workspace, chat.project, chat.agent, providerName(chat.provider),
      chat.model?.label, chat.model?.id, chat.evaluation.label, chat.status?.label, chat.status?.hint
    ].join(" ").toLocaleLowerCase().includes(query));
    const unverified = shown.filter(chat => chat.optedIn && chat.evaluation.label === "Dispatch status unknown").length;
    notice("worker-warning", unverified ? `Skipping ${plural(unverified, "selected chat")} until Orca can verify worker status.` : "");
    const selectedCount = shown.filter(chat => chat.optedIn).length;
    const matches = shown.filter(chat => chat.evaluation.match).length;
    const counts = [query ? `${shown.length} of ${plural(listed.length, "chat")}` : plural(listed.length, "chat")];
    if (selectedCount < shown.length) counts.push(`${selectedCount}\u00a0selected`);
    if (matches) counts.push(plural(matches, "match", "matches"));
    if (!app.showAllChats) {
      const needsInput = chats.filter(chat => chat.evaluation.label === "Needs input").length;
      if (needsInput) counts.push(`${needsInput}\u00a0${needsInput === 1 ? "needs" : "need"} input`);
    }
    $("count").textContent = counts.join(" · ");

    redraw(chatList, () => {
      chatList.replaceChildren();
      if (shown.length) chatList.append(columnHeads());
      byProject(shown).forEach((project, index) => {
        const group = node("li", "project");
        const heading = node("h3", "project-name", project.name);
        heading.id = `chat-project-${index}`;
        const rows = node("ul", "project-chats");
        rows.setAttribute("aria-labelledby", heading.id);
        rows.append(...project.chats.map(chat => chatRow(chat, project.name)));
        group.append(heading, rows);
        chatList.append(group);
      });
      if (!shown.length) {
        let empty = selected ? `No open ${name} chats in local workspaces.` : "No open local workspace chats.";
        if (query && listed.length) empty = "No chats match your search.";
        else if (!app.showAllChats && chats.length) empty = "No idle chats right now.";
        chatList.append(node("li", "empty", empty));
      }
    });
    markOverflow();
    tick();
  }

  function activityList(name, label, length) {
    const list = node("ul", name);
    list.setAttribute("aria-label", label);
    if (length > 3) {
      list.tabIndex = 0;
      list.dataset.focusKey = name;
    }
    return list;
  }

  function eventList(entries) {
    const list = activityList("events", "Recent compactions", entries.length);
    for (const event of entries) {
      const entry = node("li", "event");
      const head = node("p", "event-head");
      head.append(node("span", `badge event-${event.kind}`, activityNames[event.kind]), node("strong", "", event.title));
      if (event.at) head.append(node("time", "", timeLabel(event.at)));
      entry.append(head);
      if (event.kind === "unconfirmed" || event.kind === "released") entry.append(node("small", "", event.detail));
      list.append(entry);
    }
    return list;
  }

  function drawDryRun(dryRun) {
    const matched = dryRun.entries.filter(item => item.matchesPolicy);
    const skipped = dryRun.entries.filter(item => !item.matchesPolicy);
    const total = dryRun.entries.length;
    const caption = dryRun.error ?? (total
      ? `${plural(matched.length, "match", "matches")} · ${skipped.length} skipped · 0 commands sent`
      : "No chats selected · 0 commands sent");
    const head = node("p", "run-head");
    head.append(node("strong", "", `${dryRun.provider ? providerName(dryRun.provider) : "All providers"} dry run`),
      node("time", "", timeLabel(dryRun.at)));
    activity.append(head, node("p", dryRun.error ? "run-caption warning" : "run-caption", caption));
    if (!total) return;
    const list = activityList("run-list", "Dry run by chat", total);
    for (const item of [...matched, ...skipped]) {
      const entry = node("li", item.matchesPolicy ? "matched" : "");
      entry.append(node("strong", "", item.title), node("small", "", item.detail));
      list.append(entry);
    }
    activity.append(list);
  }

  function drawActivity() {
    const { dryRun, activity: evidence } = app.value;
    const selected = app.provider;
    const shownRun = dryRun && (!selected || dryRun.provider === selected) ? dryRun : null;
    const journal = evidence.filter(event => !selected || event.provider === selected).slice(0, 12);
    // Preserve the reader's place on refresh when the results are the same.
    const drawn = JSON.stringify([selected, shownRun, journal]);
    if (drawn === app.activityDrawn) return;
    app.activityDrawn = drawn;
    $("activity-card").hidden = !shownRun && !journal.length;
    redraw(activity, () => {
      activity.replaceChildren();
      if (shownRun) drawDryRun(shownRun);
      if (!journal.length) return;
      if (shownRun) activity.append(node("h3", "", "Recent compactions"));
      activity.append(eventList(journal));
    });
  }

  function drawPolicy() {
    const { settings, providers } = app.value;
    if (!providers.some(({ id }) => id === app.provider)) app.provider = "";
    const choices = $("provider-options");
    redraw(choices, () => {
      choices.replaceChildren();
      for (const { id, label } of [{ id: "", label: "All providers" }, ...providers]) {
        const option = node("label", "provider-choice");
        const radio = node("input", "sr-only");
        radio.type = "radio";
        radio.name = "provider";
        radio.value = id;
        radio.checked = id === app.provider;
        radio.dataset.focusKey = `provider:${id}`;
        option.append(radio, node("span", "", label));
        choices.append(option);
      }
    });
    const override = Object.hasOwn(settings.providerPolicies, app.provider) ? settings.providerPolicies[app.provider] : null;
    const rule = override ?? settings;
    inputIdle.value = rule.idleMinutes;
    inputContext.value = rule.contextPercent;
    reset.hidden = !override;
    $("policy-scope").textContent = app.provider && !override ? "Using default rule" : "";
  }

  function drawAutomatic() {
    const { auto } = app.value;
    const selected = app.provider;
    const hasOverride = selected && Object.hasOwn(auto.overrides, selected);
    automatic.checked = auto.available && (hasOverride ? auto.overrides[selected] : auto.enabled);
    automaticReset.hidden = !hasOverride;
    const name = providerName(selected);
    $("auto-label").textContent = selected ? `Automatic compaction for ${name}` : "Automatic compaction by default";
    const notes = [];
    if (selected && !hasOverride) notes.push("Uses the default setting.");
    if (!selected) {
      const exceptions = Object.keys(auto.overrides).filter(id => auto.overrides[id] !== auto.enabled);
      if (exceptions.length) notes.push(`${auto.enabled ? "Off" : "On"} for ${exceptions.map(providerName).join(", ")}.`);
    }
    if (automatic.checked) notes.push("Checks every 30 sec.");
    $("auto-reason").textContent = auto.available ? notes.join(" ") : "Automatic compaction unavailable.";
    automatic.title = auto.reason;
  }

  function draw() {
    const data = app.value;
    const ready = Boolean(data.runtime.scannedAt);
    setConnection(data.runtime.error ?? (ready
      ? `Orca ${data.runtime.version} · refreshed ${timeLabel(data.runtime.scannedAt)}`
      : "Live status unavailable"), ready && !data.runtime.error);
    if (!app.policyDirty) drawPolicy();
    drawAutomatic();
    notice("feedback", "");
    drawChats();
    drawActivity();
  }

  async function run(action, payload) {
    if (app.busy) return;
    const focused = document.activeElement;
    app.busy = true;
    setControls();
    try {
      app.value = await request(action, payload);
      if (payload?.action === "policy" || payload?.action === "provider-policy") app.policyDirty = false;
      app.busy = false;
      draw();
      if (action === "dry-run" && !$("activity-card").hidden && window.matchMedia("(max-width: 799px)").matches) {
        $("activity-heading").focus();
      }
    } catch (error) {
      app.busy = false;
      const message = error.message || "Could not reach the local companion.";
      if (action === "settings" && app.value) {
        drawAutomatic();
        drawChats();
      } else {
        app.value = null;
        app.activityDrawn = null;
        $("activity-card").hidden = true;
        notice("worker-warning", "");
        chatList.replaceChildren();
        $("count").textContent = "";
        setConnection("Live status unavailable", false);
        activity.replaceChildren(node("p", "", "Refresh to reload activity."));
      }
      notice("feedback", message);
    } finally {
      setControls();
      if (focused && focused !== document.body && document.activeElement === document.body && document.hasFocus()) {
        const current = focused.isConnected ? focused : focusTarget(document, focused.dataset.focusKey);
        if (current && !current.disabled && !current.hidden) current.focus({ preventScroll: true });
      }
    }
  }

  for (const input of [inputIdle, inputContext]) {
    input.addEventListener("input", () => {
      app.policyDirty = true;
      setControls();
    });
  }
  provider.addEventListener("change", event => {
    app.provider = event.target.value;
    drawPolicy();
    drawAutomatic();
    chatList.scrollTop = 0;
    drawChats();
    drawActivity();
  });
  reset.addEventListener("click", () => {
    run("settings", { action: "provider-policy", provider: app.provider, rule: null });
  });
  cancel.addEventListener("click", () => {
    app.policyDirty = false;
    drawPolicy();
    setControls();
    inputIdle.focus();
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const rule = { idleMinutes: inputIdle.valueAsNumber, contextPercent: inputContext.valueAsNumber };
    run("settings", app.provider
      ? { action: "provider-policy", provider: app.provider, rule }
      : { action: "policy", ...rule });
  });
  filter.addEventListener("input", drawChats);
  chatView.addEventListener("click", () => {
    app.showAllChats = !app.showAllChats;
    drawChats();
  });
  automatic.addEventListener("change", () => run("settings", app.provider
    ? { action: "provider-automatic", provider: app.provider, value: automatic.checked }
    : { action: "automatic", value: automatic.checked }));
  automaticReset.addEventListener("click", () => {
    run("settings", { action: "provider-automatic", provider: app.provider, value: null });
  });
  refresh.addEventListener("click", () => run("state"));
  preview.addEventListener("click", () => run("dry-run", { provider: app.provider || null }));
  run("state");
  setInterval(() => {
    const focused = document.activeElement;
    if (!document.hidden && !app.policyDirty && focused !== filter && !form.contains(focused) &&
        !chatList.contains(focused)) run("state");
  }, 30_000);
  setInterval(() => {
    if (!document.hidden) tick();
  }, 1000);
  new ResizeObserver(markOverflow).observe(chatList);
})();
