import { createService, startScheduler } from "./service.mjs";
import { hasAutomaticPolicy, readSettings } from "./policy.mjs";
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
  const showStatus = visible => orca.host.call("statusBar.update", { id: "idle-compaction", visible })
    .catch(error => orca.log(error.message));
  for (const action of ["state", "settings", "dry-run"]) {
    orca.panels.handle(action, async input => {
      const result = await handle(action, input);
      if (["automatic", "provider-automatic"].includes(input?.action)) await showStatus(result.auto.active);
      return result;
    });
  }
  const enabled = await storage.get().then(value => hasAutomaticPolicy(readSettings(value))).catch(() => false);
  await showStatus(enabled);
  stop = startScheduler(handle, message => orca.log(message));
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
