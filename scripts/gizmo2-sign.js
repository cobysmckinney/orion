// Signs a release of Gizmo 2 (.github/workflows/gizmo-2.yml). Gizmo 2 is made
// in a repository of its own, which is not public. Until it replaces this
// Gizmo, its files are in one pre-release here, gizmo-2, and it uses the same
// release key. Node.js built-ins and this repository's files only.
//
//   node scripts/gizmo2-sign.js --zip <gizmo-<version>.zip> --out <latest.json>
//
// The environment variable RELEASE holds the release exactly as Gizmo 2's own
// scripts/release.ts wrote it (out/release/release.json): which version, and
// the address, size and SHA-256 of the app and of the Electron runtime.
// Nothing is signed unless the app is the zip that was given, its address is
// in the gizmo-2 release, and the runtime is the one src/desktop/electron-runtime.json pins.
// The signature covers "Gizmo 2 release\n" and then that text, so it never
// fits a release of this Gizmo, and theirs never fits Gizmo 2.
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { argument, isMain } from "./cli.js";
import { readReleaseKey } from "./release-sign.js";
import { RELEASE_PUBLIC_KEYS } from "../src/update/release-key.js";

export const GIZMO2_ASSETS = "https://github.com/cobysmckinney/orion/releases/download/gizmo-2/";
const DOMAIN = "Gizmo 2 release\n";
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(-[a-z]{1,10}\.\d{1,5})?$/;
const PINNED = JSON.parse(readFileSync(new URL("../src/desktop/electron-runtime.json", import.meta.url), "utf8"));

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// The release in text, once everything it says is checked against zip and the pinned runtime.
export function checkGizmo2(text, zip, pinned = PINNED) {
  let release;
  try { release = JSON.parse(text); } catch { throw new Error("The release is not JSON."); }
  const { version, url, size, sha256: sum } = pinned;
  const expected = {
    product: "Gizmo 2",
    version: release?.version,
    news: release?.news,
    app: { url: `${GIZMO2_ASSETS}gizmo-${release?.version}.zip`, size: zip.length, sha256: sha256(zip) },
    electron: { version, url, size, sha256: sum },
  };
  if (typeof expected.version !== "string" || !VERSION.test(expected.version)) throw new Error("The release has no version that Gizmo 2 accepts.");
  if (!Array.isArray(expected.news) || expected.news.some((line) => typeof line !== "string")) throw new Error("The release does not say what is new.");
  // Compared as text: nothing more, nothing less and nothing in another order is signed.
  for (const key of ["app", "electron"]) {
    if (JSON.stringify(release[key]) !== JSON.stringify(expected[key])) throw new Error(`The release's ${key} is ${JSON.stringify(release[key])}, not ${JSON.stringify(expected[key])}.`);
  }
  if (text !== JSON.stringify(expected)) throw new Error("The release is not written the way Gizmo 2 writes it.");
  return release;
}

// latest.json, which installed copies of Gizmo 2 read.
export function signGizmo2(text, zip, privateKey, { publicKeys = RELEASE_PUBLIC_KEYS, pinned = PINNED } = {}) {
  checkGizmo2(text, zip, pinned);
  const bytes = Buffer.from(DOMAIN + text);
  const signature = sign(null, bytes, privateKey);
  if (!publicKeys.some((key) => verify(null, bytes, createPublicKey(key), signature))) throw new Error("Installed copies do not trust this key.");
  return JSON.stringify({ release: text, signature: signature.toString("base64") });
}

function main() {
  const zip = argument(process.argv, "--zip");
  const out = argument(process.argv, "--out");
  if (!zip || !out || !process.env.RELEASE) throw new Error("Use: RELEASE=<release.json's text> node scripts/gizmo2-sign.js --zip <file> --out <latest.json>");
  const text = process.env.RELEASE.trim();
  writeFileSync(out, signGizmo2(text, readFileSync(zip), readReleaseKey()));
  console.log(`Signed Gizmo ${JSON.parse(text).version}.`);
}

if (isMain(import.meta.url)) {
  try { main(); } catch (error) {
    console.error(`Gizmo 2: ${error.message}`);
    process.exitCode = 1;
  }
}
