// Signing a release of Gizmo 2: scripts/gizmo2-sign.js and .github/workflows/gizmo-2.yml.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkGizmo2, GIZMO2_ASSETS, signGizmo2 } from "../scripts/gizmo2-sign.js";

const pair = () => generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const pinned = JSON.parse(readFileSync(new URL("../src/desktop/electron-runtime.json", import.meta.url), "utf8"));
const zip = Buffer.from("the app");
const release = (change = {}) => ({
  product: "Gizmo 2", version: "2.0.0-alpha.1", news: ["It installs."],
  app: { url: `${GIZMO2_ASSETS}gizmo-2.0.0-alpha.1.zip`, size: zip.length, sha256: createHash("sha256").update(zip).digest("hex") },
  electron: { version: pinned.version, url: pinned.url, size: pinned.size, sha256: pinned.sha256 }, ...change,
});

test("a checked Gizmo 2 release is signed for Gizmo 2 alone", () => {
  const { publicKey, privateKey } = pair();
  const text = JSON.stringify(release());
  const latest = JSON.parse(signGizmo2(text, zip, privateKey, { publicKeys: [publicKey] }));
  assert.equal(latest.release, text);
  const signature = Buffer.from(latest.signature, "base64");
  assert.ok(verify(null, Buffer.from(`Gizmo 2 release\n${text}`), publicKey, signature));
  assert.ok(!verify(null, Buffer.from(text), publicKey, signature), "it never fits a manifest of this Gizmo");
  assert.throws(() => signGizmo2(text, zip, privateKey), /do not trust this key/);
});

test("nothing else is signed", () => {
  const refuse = (change, why, bytes = zip) => assert.throws(() => checkGizmo2(JSON.stringify(release(change)), bytes), why);
  refuse({}, /release's app/, Buffer.from("another app"));
  refuse({ app: { ...release().app, url: "https://example.com/gizmo-2.0.0-alpha.1.zip" } }, /release's app/);
  refuse({ electron: { ...release().electron, sha256: "0".repeat(64) } }, /release's electron/);
  refuse({ version: "../2" }, /no version/);
  refuse({ news: "New" }, /what is new/);
  refuse({ product: "Gizmo" }, /not written the way/);
  refuse({ channel: "stable" }, /not written the way/);
  assert.throws(() => checkGizmo2("", zip), /not JSON/);
  assert.throws(() => checkGizmo2("null", zip), /no version/);
});

test("the workflow gives the key to the signing step only", () => {
  const text = readFileSync(new URL("../.github/workflows/gizmo-2.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(text, /\non:\n {2}workflow_dispatch:\n/);
  assert.doesNotMatch(text, /pull_request|workflow_run|\n {2}(push|schedule):/);
  assert.match(text, /\npermissions:\n {2}contents: read\n/);
  assert.match(text, /\n {4}environment: release\n/);
  assert.match(text, /concurrency:\n {6}group: release\n {6}cancel-in-progress: false\n {6}queue: max\n/);
  assert.equal(text.match(/secrets\./g).length, 1);
  assert.match(text, /EDITH_RELEASE_KEY_PEM: \$\{\{ secrets\.EDITH_RELEASE_KEY_PEM \}\}\n\s+RELEASE: .*\n\s+run: node scripts\/gizmo2-sign\.js /);
  assert.doesNotMatch(text.replace(/^ *#.*$/gm, ""), /npm (ci|install)/);
  for (const [, action] of text.matchAll(/uses:\s*(\S+)/g)) assert.match(action, /^actions\/[a-z-]+@[0-9a-f]{40}$/);
  assert.match(text, /persist-credentials: false/);
  for (const [, script] of text.matchAll(/\n +run: ((?:\|\n(?: {10}.*\n)+)|.*\n)/g)) assert.doesNotMatch(script, /\$\{\{/);
  assert.match(text, /- name: Add latest\.json\n\s+if: \$\{\{ !inputs\.dry_run \}\}\n/);
  assert.match(text, /dry_run:\n\s+description: .*\n\s+type: boolean\n\s+default: true/);
});
