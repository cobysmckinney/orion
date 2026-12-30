import { EventEmitter } from "node:events";

// Stand in for the handle passed by spawnJobProcess. No OS process or signals.
export function scheduledChild(pid, onSpawn) {
  const child = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null });
  onSpawn(pid, child);
  return () => { child.exitCode = 0; child.emit("exit", 0); };
}
