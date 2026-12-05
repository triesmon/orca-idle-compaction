import { createService, startScheduler } from "./service.mjs";
import { statusBarItem } from "./status-bar.mjs";
import { startLaunchBridge } from "./launch-bridge.mjs";

let stop;
let closeLaunchBridge;

export default async function activate(orca) {
  const key = "idle-compaction-policy";
  const storage = {
    get: async () => (await orca.storage.get(key)) ?? null,
    set: value => orca.storage.set(key, value)
  };
  const handle = createService(storage);
  // The status bar item shows what automatic compaction is doing, updated after each pass and each settings change.
  const showStatus = summary => orca.host.call("statusBar.update", { id: "idle-compaction", ...statusBarItem(summary) })
    .catch(error => orca.log(error.message));
  // If the settings can't be read, the item is hidden rather than left saying compaction is on.
  const refreshStatus = () => handle("status").then(showStatus).catch(error => {
    orca.log(error.message);
    return showStatus(null);
  });
  for (const action of ["state", "settings", "dry-run"]) {
    orca.panels.handle(action, async input => {
      const result = await handle(action, input);
      if (action === "settings") await refreshStatus();
      return result;
    });
  }
  await refreshStatus();
  stop = startScheduler(handle, message => orca.log(message), undefined, showStatus);
  try {
    closeLaunchBridge = await startLaunchBridge(handle);
  } catch (error) {
    orca.log(error.message);
  }
}

export function deactivate() {
  stop?.();
  closeLaunchBridge?.();
}
