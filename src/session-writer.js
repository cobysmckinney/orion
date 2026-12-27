// Worker thread for src/sessions.js (saveRecoveryAsync): serializes a large
// session and writes it to a temporary file, so the thread that runs Orion
// (and, in the desktop app, its window) is not held for it. sessions.js then
// puts the file in place. Each message is one write:
//   { job, temporary, payload, maxBytes } -> { job } or { job, error, code }
import { parentPort } from "node:worker_threads";
import { openSync, writeFileSync, fsyncSync, closeSync, unlinkSync } from "node:fs";

function writeFile(temporary, payload, maxBytes) {
  const text = JSON.stringify(payload);
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error(`Session exceeds ${maxBytes} byte limit. Start /new or reduce context.`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, text, "utf8");
      fsyncSync(fd);
    } finally { closeSync(fd); }
  } catch (error) {
    // Only this exclusive open makes the file ours to clean up.
    try { unlinkSync(temporary); } catch { /* report the write failure */ }
    throw error;
  }
}

parentPort.on("message", ({ job, temporary, payload, maxBytes }) => {
  try {
    writeFile(temporary, payload, maxBytes);
    parentPort.postMessage({ job });
  } catch (error) {
    parentPort.postMessage({ job, error: error.message, code: error.code });
  }
});
