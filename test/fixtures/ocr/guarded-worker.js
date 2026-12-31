// Runs the OCR worker where any request to a network and any native module
// fails and is reported, also when the caller hides the error. A job whose
// path is "control" makes one of each, to show that the guards notice them.
import dgram from "node:dgram";
import dns from "node:dns";
import net from "node:net";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { parentPort } from "node:worker_threads";

const caught = (what) => { parentPort.postMessage({ type: "guard", what }); throw new Error(`Blocked: ${what}`); };
const { fetch } = globalThis;
globalThis.fetch = () => caught("fetch");
net.Socket.prototype.connect = () => caught("socket");
net.connect = net.createConnection = () => caught("socket");
dns.lookup = dns.promises.lookup = () => caught("dns");
dgram.createSocket = () => caught("datagram");
process.dlopen = () => caught("native module");
syncBuiltinESMExports();
registerHooks({ resolve(specifier, context, next) {
  if (/^@napi-rs\/|\.node$/.test(specifier)) caught("native module");
  return next(specifier, context);
} });

parentPort.once("message", async ({ path }) => {
  if (path !== "control") return;
  const { createRequire } = await import("node:module");
  const attempts = [() => globalThis.fetch("https://fixture.invalid/"), () => fetch("https://fixture.invalid/"),
    () => net.connect(80, "fixture.invalid"), () => createRequire(import.meta.url)("@napi-rs/canvas")];
  for (const attempt of attempts) { try { await attempt(); } catch { /* reported by the guard */ } }
  parentPort.postMessage({ type: "control-done" });
});
await import("../../../src/ocr/worker.js");
