// The shared OS backends are synchronous. A keyring prompt or a PowerShell
// startup must never hold up the desktop main process.
import { parentPort, workerData } from "node:worker_threads";
import { systemSecretBackend } from "../key-backends.js";

const { operation, name, directory, value } = workerData;
try {
  const backend = systemSecretBackend({ directory });
  if (!backend || !name.startsWith("app:")) throw new Error();
  if (operation === "get") {
    parentPort.postMessage({ value: backend.get([name]).get(name) });
  } else {
    if (operation === "put") backend.put([{ name, value }]);
    else if (operation === "remove") backend.remove([name]);
    else throw new Error();
    // Some backends return success even when the system keyring was locked.
    const actual = backend.get([name]).get(name);
    if (actual !== (operation === "put" ? value : undefined)) throw new Error();
    parentPort.postMessage({ ok: true });
  }
} catch {
  // A backend error can include OS output. Don't forward it to the app.
  parentPort.postMessage({ failed: true });
}
