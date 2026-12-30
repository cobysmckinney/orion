// A scheduler may stop only its own live child. Other processes can see the
// run in schedule.json, but neither its PID nor the time it was registered
// (child_started, also read by 6.4) proves which process now has that PID.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// Linux can also identify a surviving child after its owner died. Field
// 22 of /proc/<pid>/stat is its start tick within this boot. The command
// in field 2 can contain spaces and parentheses. Keep only an opaque stamp.
// If we can't verify the identity, recovery treats the run as interrupted.
export function childIdentity(pid) {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (["Z", "X", "x"].includes(fields[0]) || !/^\d+$/.test(fields[19])) return null;
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return boot ? createHash("sha256").update(`${boot}:${pid}:${fields[19]}`).digest("hex") : null;
  } catch { return null; }
}

const children = new Map();

export function childRunning(child) {
  return Number.isSafeInteger(child?.pid) && child.pid > 0 && child.exitCode === null && child.signalCode === null;
}

export function trackChild(id, started, child) {
  const identity = childIdentity(child.pid);
  const fields = { child_pid: child.pid, child_started: Date.now(), ...(identity && { child_identity: identity }) };
  children.set(id, { child, started, fields });
  // Exit comes before close when a descendant keeps a pipe open. A stop
  // after exit must never reach a new process given the same PID.
  child.once("exit", () => { if (children.get(id)?.child === child) children.delete(id); });
  return fields;
}

export function ownedChild(job) {
  const run = children.get(job?.id);
  return run && run.started === job.last_run_at && run.fields.child_started === job.child_started &&
    run.fields.child_identity === job.child_identity && run.child.pid === job.child_pid && childRunning(run.child) ? run.child : null;
}

// A verified orphan can delay recovery, but is never a signal target.
export function jobChildAlive(job) {
  return Boolean(ownedChild(job)) ||
    (typeof job.child_identity === "string" && job.child_identity === childIdentity(job.child_pid));
}
