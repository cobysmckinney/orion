// The committed renderer builds must match the source (#542): each build
// writes a manifest of its inputs, and this recomputes it without Vite.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROJECT_ROOT, buildInputsPlugin, staleBuildReasons, packageOf, sourceFilesOf, hashFile } from "../scripts/build-inputs.js";
import { staleIpcFiles } from "../scripts/build-ipc.js";
import { removeTree, temporaryFolder } from "./helpers/fixture-home.js";

const renderer = "src/desktop/renderer/main.jsx";
const BUILDS = [
  { name: "The desktop renderer build (src/desktop/dist)", manifest: "src/desktop/dist-inputs.json", entries: ["src/desktop/index.html", renderer] },
  { name: "The website demo build (site/public/demo)", manifest: "site/demo-inputs.json", entries: ["site/demo/index.html", "site/demo/main.jsx", renderer] },
];

function copyBuild(t, manifest) {
  const root = path.join(temporaryFolder("gizmo-build-", t), "Long Project Name");
  const record = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, manifest), "utf8"));
  const outputs = Object.keys(record.outputs).map((file) => path.join(record.output, file));
  for (const file of [manifest, "package-lock.json", ...Object.keys(record.sources), ...outputs]) {
    const copy = path.join(root, file);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(path.join(PROJECT_ROOT, file), copy);
  }
  return { root, record };
}

for (const { name, manifest, entries } of BUILDS) {
  test(`${name} is up to date`, () => {
    const reasons = staleBuildReasons(manifest);
    assert.deepEqual(reasons, [], `${name} is stale. Run 'npm run build' and commit the output:\n  ${reasons.join("\n  ")}`);
  });

  test(`${name} rejects missing inputs even with unchanged output hashes`, (t) => {
    const { root, record } = copyBuild(t, manifest);
    assert.deepEqual(staleBuildReasons(manifest, root), []);
    for (const key of [...entries, "react", "react-dom"]) {
      const copy = structuredClone(record);
      const inputs = entries.includes(key) ? copy.sources : copy.packages;
      assert.ok(inputs[key], key);
      delete inputs[key];
      fs.writeFileSync(path.join(root, manifest), JSON.stringify(copy));
      assert.deepEqual(staleBuildReasons(manifest, root), [`${manifest} is missing ${key}`]);
    }
  });

  test(`${name} writes the same manifest through either project path and refuses an incomplete graph`, (t) => {
    const { root, record } = copyBuild(t, manifest);
    const file = path.join(root, manifest);
    const original = fs.readFileSync(file, "utf8");
    // A junction exercises mismatched path spellings even without Windows 8.3 names.
    const alias = path.join(path.dirname(root), "ALIAS~1");
    fs.symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
    const modules = Object.keys(record.sources);
    for (const name of Object.keys(record.packages)) {
      const id = `node_modules/${name}/index.js`;
      fs.mkdirSync(path.dirname(path.join(root, id)), { recursive: true });
      fs.writeFileSync(path.join(root, id), "");
      modules.push(id);
    }
    function write(project, files, ids) {
      const plugin = buildInputsPlugin({ manifest, root: project });
      plugin.configResolved({ root: files, build: { outDir: record.output } });
      plugin.writeBundle.call({ getModuleIds: () => ids.map((id) => path.join(files, id)) });
    }
    for (const [project, files] of [[alias, root], [root, alias]]) {
      fs.writeFileSync(file, "old manifest");
      write(project, files, modules);
      assert.equal(fs.readFileSync(file, "utf8"), original);
    }
    assert.throws(() => write(root, alias, []), /is missing src\/desktop\/renderer\/main\.jsx/);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    for (const missing of [...entries, "node_modules/react/index.js"]) {
      assert.throws(() => write(alias, root, modules.filter((id) => id !== missing)), /is missing/);
      assert.equal(fs.readFileSync(file, "utf8"), original);
    }
    fs.appendFileSync(path.join(alias, renderer), "\n// renderer changed\n");
    assert.deepEqual(staleBuildReasons(manifest, root), [`${renderer} changed`]);
  });
}

// The bridge npm run build writes first (#772): checked by rendering it in
// memory from the tables, without writing anything.
test("The desktop bridge (src/desktop/preload.cjs and PROTOCOL.md's method tables) is up to date", () => {
  assert.deepEqual(staleIpcFiles(), [], "The desktop bridge is stale. Run 'npm run build:ipc' (or 'npm run build') and commit the output.");
});

test("the desktop build has fixed file names, the demo's are hashed", () => {
  const desktop = JSON.parse(fs.readFileSync(new URL("../src/desktop/dist-inputs.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(desktop.outputs), ["assets/index.css", "assets/index.js", "assets/orion-mark.png", "assets/pcm-capture-worklet.js", "index.html"]);
  const demo = JSON.parse(fs.readFileSync(new URL("../site/demo-inputs.json", import.meta.url), "utf8"));
  assert.ok(Object.keys(demo.outputs).some((file) => /^assets\/index-[\w-]{8}\.js$/.test(file)), "the site caches demo assets by name");
});

test("a changed, removed or stray file makes a build stale", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orion-build-inputs-"));
  try {
    const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
    write("package-lock.json", JSON.stringify({ packages: { "node_modules/react": { version: "1.0.0" } } }));
    write("src/a.js", "export const a = 1;\r\n");
    write("out/index.js", "built");
    const hash = (file) => hashFile(path.join(root, file));
    write("manifest.json", JSON.stringify({
      version: 1, output: "out", sources: { "src/a.js": hash("src/a.js") }, packages: { react: "1.0.0" }, outputs: { "index.js": hash("out/index.js") },
    }));
    assert.deepEqual(staleBuildReasons("manifest.json", root), []);
    write("src/a.js", "export const a = 1;\n");
    assert.deepEqual(staleBuildReasons("manifest.json", root), [], "line endings alone do not count");
    write("src/a.js", "export const a = 2;\n");
    write("out/extra.js", "old");
    write("package-lock.json", JSON.stringify({ packages: { "node_modules/react": { version: "2.0.0" } } }));
    assert.deepEqual(staleBuildReasons("manifest.json", root), [
      "src/a.js changed", "react is 2.0.0 in package-lock.json, built with 1.0.0", "out/extra.js is not from the last build",
    ]);
    fs.rmSync(path.join(root, "src/a.js"));
    fs.rmSync(path.join(root, "out/index.js"));
    assert.ok(staleBuildReasons("manifest.json", root).includes("src/a.js was removed"));
    assert.ok(staleBuildReasons("manifest.json", root).includes("out/index.js is missing"));
  } finally {
    removeTree(root);
  }
});

test("module ids become project files and packages", () => {
  assert.equal(packageOf("node_modules/react-dom/client.js"), "react-dom");
  assert.equal(packageOf("node_modules/@scope/pkg/x.js"), "@scope/pkg");
  assert.equal(packageOf("src/desktop/ui.js"), null);
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = sourceFilesOf(["\0virtual", `${path.join(root, "src/desktop/index.html")}?html-proxy`, path.join(root, "missing.js")], root);
  assert.deepEqual(files, ["src/desktop/index.html"]);
});

test("module ids and the project root can use different names for the same folder", (t) => {
  const base = temporaryFolder("gizmo-paths-", t);
  const root = path.join(base, "Long Project Name");
  const alias = path.join(base, "ALIAS~1");
  fs.mkdirSync(root);
  fs.symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
  fs.writeFileSync(path.join(root, "inside.js"), "inside");
  fs.writeFileSync(path.join(base, "outside.js"), "outside");
  for (const [project, modules] of [[alias, root], [root, alias]]) {
    const ids = [`${path.join(modules, "inside.js")}?proxy`, path.join(base, "outside.js")];
    assert.deepEqual(sourceFilesOf(ids, project), ["inside.js"]);
  }
});
