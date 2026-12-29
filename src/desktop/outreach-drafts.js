// The bot supplies plain text. Only this host chooses the format, markup
// and destination. Files uses the normal offline viewer for these pages.
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { decideApproval, loadApprovalRules } from "../approvals.js";
import { checkCreateRequest, createArtifactFile, fileNameFor } from "../artifacts/create.js";
import { escapeHtml } from "../artifacts/preview-html.js";
import { ARTIFACTS_DIR } from "../constants.js";
import { toolDisabled } from "../machine-policy.js";
import { validateToolArguments } from "../protocol.js";
import { jobRunMode } from "../schedule.js";

const STYLE = `
  :root {color-scheme: light dark; --accent: light-dark(#14624e,#87daba)}
  body {margin: auto; max-width: 40em; padding: clamp(22px,6vw,64px); color: light-dark(#1e302c,#f2f7f3);
    background:light-dark(#fffefa,#19221f); font: 16px/1.65 system-ui,sans-serif; overflow-wrap:anywhere}
  header {border-top:3px solid var(--accent);padding-top:16px}
  small {color:var(--accent);font-size:13px;font-weight:600}
  h1 {font:600 clamp(24px,5vw,34px)/1.22 Georgia,serif;margin:14px 0 24px}
  p {margin:0 0 1em;white-space:pre-wrap}
  label {display:flex;gap:12px;align-items:baseline;padding:14px 0;border-top:1px solid color-mix(in srgb,currentColor 18%,transparent)}
  input {flex:none;margin:0;width:16px;height:16px;accent-color:var(--accent)}
  input:checked + span {text-decoration:line-through;opacity:.65}
  @media print {:root{color-scheme:light}label,p{break-inside:avoid}}
`;

function draftPage({ action, title, items }, bot) {
  const checklist = action === "checklist";
  const body = items.map(item => checklist
    ? `<label><input type="checkbox"><span>${escapeHtml(item)}</span></label>`
    : `<p>${escapeHtml(item)}</p>`).join("\n");
  return `<!doctype html><html dir="auto"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>
    <header><small>${checklist ? "Checklist" : "Draft"} · ${escapeHtml(bot.name)}</small>
    <h1>${escapeHtml(title)}</h1></header><main>${body}</main></body></html>`;
}

export function canDraft(policy) {
  if (policy.disableScheduledRuns || toolDisabled("create_artifact", policy) || policy.requireApproval.includes("create_artifact")) return false;
  try {
    const folder = lstatSync(ARTIFACTS_DIR, { throwIfNoEntry: false });
    return !folder || (folder.isDirectory() && !folder.isSymbolicLink());
  } catch { return false; }
}

// Pin one new filename before evaluating path-specific rules. Never retry a
// collision with a different destination or ask a person in the background.
export function prepareDraft(decision, bot, policy) {
  if (jobRunMode(bot) !== "auto" || !canDraft(policy)) return null;
  const name = fileNameFor(decision.title, " " + randomUUID().slice(0, 8) + ".html");
  const args = { type: "html", title: decision.title, path: join(ARTIFACTS_DIR, name), html: draftPage(decision, bot) };
  validateToolArguments("create_artifact", args);
  const request = checkCreateRequest(args);
  const { rules, warnings } = loadApprovalRules();
  if (warnings.length || decideApproval({ name: "create_artifact", args }, {
    rules, readOnly: false, confirmTools: false,
  }).decision !== "allow") return null;
  return request;
}

export async function saveDraft(request, signal) {
  const saved = await createArtifactFile(request, { signal });
  if (saved.replaced || saved.path !== request.path || saved.facts.same_bytes !== true) return null;
  return { kind: "html", title: request.title, path: saved.path, bytes: saved.bytes };
}
