// Opaque, chat-local ids are minted in main. A saved reply holds no id
// that the renderer can use to reveal a file after a reset or restart.
import { randomInt } from "node:crypto";
import { basename, dirname } from "node:path";
import { filesFromResult, outputKey, usableOutputPath } from "../conversation-files.js";
import { MAX_ARTIFACTS, MAX_OUTPUT_FILES, MAX_TURN_FILES } from "../file-lists.js";
import { listArtifacts } from "../artifacts/store.js";

export { filesFromResult };

// Live and saved-only History must choose the same action for each file.
// Both inputs hold { path, view } pairs, with the newest writes first.
// Keep the parent folder's name only when the user needs it to tell two
// equally named results apart. No path from this index goes to the page.
export function historyFileViews(previews, outputs) {
  const rows = new Map(), counts = new Map();
  for (const { path, view } of [...previews, ...outputs]) {
    const key = path ? outputKey(path) : view.id;
    const prior = rows.get(key);
    if (prior) {
      if (!view.id) delete prior.view.shown;
      continue;
    }
    const name = String(view.name ?? "").toLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
    rows.set(key, { path, name, view: { ...view } });
  }
  return [...rows.values()].map(({ path, name, view }) => {
    if (path && counts.get(name) > 1) view.location = basename(dirname(path)).slice(0, 255);
    return view;
  });
}

export function createFileRecord({ maxPerRun = MAX_TURN_FILES, maxRecorded = MAX_OUTPUT_FILES } = {}) {
  const paths = new Map(), ids = new Map(), previews = new Map();
  let serial = randomInt(2 ** 40), run = new Map(), more = 0;

  function forget(key) {
    if (!previews.has(key) && !paths.has(ids.get(key))) ids.delete(key);
  }

  function idFor(key) {
    if (!ids.has(key)) ids.set(key, ++serial);
    return ids.get(key);
  }

  // Associate a card and a receipt only by their full paths here. A
  // preview by itself never grants the ability to reveal a written file.
  function preview(path, view) {
    if (!usableOutputPath(path)) return view;
    const key = outputKey(path);
    const linked = { ...view, fileId: idFor(key) };
    previews.set(key, linked);
    if (previews.size > MAX_ARTIFACTS) {
      const oldest = previews.keys().next().value;
      previews.delete(oldest);
      forget(oldest);
    }
    return linked;
  }

  function display(id, path, kind) {
    // Preview records stay path-free, even when the file also has a
    // write receipt. Ordinary files keep the folder shown in the reply.
    const folder = previews.has(outputKey(path)) ? "" : dirname(path).slice(0, 1024);
    return { id, name: basename(path).slice(0, 255), folder, kind };
  }

  function remember({ path, kind, updatedAt }) {
    const key = outputKey(path), id = idFor(key);
    paths.delete(id);
    paths.set(id, { path, kind, updatedAt });
    if (paths.size > maxRecorded) {
      const [oldest, item] = paths.entries().next().value;
      paths.delete(oldest);
      forget(outputKey(item.path));
    }
    return display(id, path, kind);
  }

  function recorded() {
    return [...paths].map(([id, { path, kind, updatedAt }]) => ({ ...display(id, path, kind), updatedAt }));
  }

  return {
    preview, recorded,
    startRun() { run = new Map(); more = 0; },
    add(result, tool) {
      for (const { path, kind } of filesFromResult(result, tool)) {
        const key = outputKey(path);
        if (run.has(key)) continue;
        if (run.size >= maxRecorded) { more++; continue; }
        run.set(key, { path, kind, updatedAt: Date.now() });
      }
    },
    finishRun() {
      const all = [...run.values()].map(remember);
      const view = { files: all.slice(0, maxPerRun), more: more + Math.max(0, all.length - maxPerRun) };
      run = new Map(); more = 0;
      return view;
    },
    restore(outputs, artifacts) {
      const byReply = new Map();
      const views = listArtifacts({ items: artifacts ?? [] });
      views.forEach((view, index) => preview(artifacts[index].path, view));
      for (const output of outputs) {
        const file = remember(output);
        const artifact = previews.get(outputKey(output.path));
        if (artifact) file.artifact = artifact;
        const reply = byReply.get(output.replyId) ?? { files: [], more: 0 };
        if (reply.files.length < maxPerRun) reply.files.push(file);
        else reply.more++;
        byReply.set(output.replyId, reply);
      }
      return byReply;
    },
    pathOf: id => Number.isSafeInteger(id) ? paths.get(id)?.path ?? null : null,
    clear() { paths.clear(); ids.clear(); previews.clear(); run = new Map(); more = 0; },
  };
}
