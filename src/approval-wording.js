// What an approval says in plain words, the same in the desktop card, the
// Ink TUI and the readline REPL (src/terminal-ui-shared.js uses it; the
// renderer bundles it). Pure, with no imports.
//
// An approval may carry `effect`, built by Gizmo's code from the tool's
// arguments and the risk findings (src/approval-effect.js), never by the
// model:
//   { kind, what, where, undo, undoable: "yes" | "no" | "unknown", count? }
// and `reason`: the model's own explanation, shown last, quoted and labelled
// as Gizmo's. A model that wants an approval can write a reassuring
// sentence, so the reason never becomes the headline or part of the effect.

// Older unattended tasks can still carry a stricter saved policy.
export const MODE_NAMES = Object.freeze({
  auto: Object.freeze({ label: "Works on its own", description: "Routine changes run automatically. Required approvals still apply." }),
});
export const modeName = (mode) => mode === "ask" ? "Restricted" : MODE_NAMES[mode]?.label ?? "";

// While an approval or a question waits on the user (#742, board M3): the
// live status line in the desktop and both terminals, and the message box,
// which offers no Send until the card is answered.
export const WAITING_FOR_ANSWER = "Waiting for your answer";
export const ANSWER_PLACEHOLDER = "Answer the request above";
// Keep approval evidence within the desktop's display bound. A required
// review must never be answered from a silently cut-off recipient list.
export const MAX_APPROVAL_LABEL = 100_000;

export const RUN_ONCE_LABEL = "Run once in background";

// Read both values so previously restricted jobs stay restricted.
export const JOB_APPROVAL_MODES = Object.freeze(["auto", "ask"]);
export const UNATTENDED_MODE_NOTES = Object.freeze({
  auto: "Runs carry out their steps on their own. Risky and Administrator actions are still skipped and reported.",
  ask: "Nobody is there to approve, so steps that would ask are skipped and reported.",
});

// What a run record, the Bots page and a bot's chat say about an unattended
// run that refused steps: the mode it worked in and how many it refused.
// "" when it refused none. approval: { mode, refused } (src/run-records.js).
export function refusedStepsLine(approval) {
  const refused = Number.isSafeInteger(approval?.refused) && approval.refused > 0 ? approval.refused : 0;
  if (!refused) return "";
  const steps = refused === 1 ? "1 step that needed approval was" : `${refused} steps that needed approval were`;
  return `${steps} skipped because nobody was available to approve.${approval.mode === "ask" ? " This task requires approval for changes." : ""}`;
}

// The lines' labels, in the order they are shown.
export const EFFECT_LABELS = Object.freeze({ what: "What", where: "Where", undo: "Undo", why: "Why" });
export const REASON_NOTE = "Gizmo's own explanation";

// The card's headline for each kind of effect. Fixed text: the headline is
// never written from anything in the call.
const EFFECT_TITLES = Object.freeze({
  delete: "Gizmo wants to delete files",
  move: "Gizmo wants to move files",
  copy: "Gizmo wants to copy files",
  create_file: "Gizmo wants to create a file",
  change_file: "Gizmo wants to change a file",
  replace_file: "Gizmo wants to replace a file",
  create_folder: "Gizmo wants to create a folder",
  save_document: "Gizmo wants to save a file",
  save_memory: "Save this memory?",
  replace_notebook: "Replace this bot’s notebook?",
  change_tracker: "Review this tracker change",
  run_command: "Gizmo wants to run a command",
  submit_form: "Gizmo wants to send a form",
  publish_issue: "Gizmo wants to post a public GitHub issue",
  fill_form: "Gizmo wants to fill in a form",
  send_mail: "Gizmo wants to send email as you",
  answer_meeting: "Gizmo wants to answer a meeting invitation",
  invite_bot: "Invite another bot?",
  share: "Gizmo wants to share something",
  delete_item: "Gizmo wants to delete something in Microsoft 365",
  change_account: "Gizmo wants to change your Microsoft 365 data",
  change_setting: "Gizmo wants to change a setting",
  organize_conversations: "Gizmo wants to organize your conversations",
  publish_result: "Gizmo wants to publish a shared result",
});
export const EFFECT_KINDS = Object.freeze(Object.keys(EFFECT_TITLES));
const UNDOABLE = new Set(["yes", "no", "unknown"]);

// Field limits, so a long path or a page's long address cannot push the
// card's buttons out of sight.
export const EFFECT_LIMITS = Object.freeze({ what: 300, where: 400, undo: 200, reason: 400 });

// Control characters, zero-width and line-separator characters, and the
// marks that change the direction text is read in.
const hiddenCode = (code) => code <= 0x1f || (code >= 0x7f && code <= 0x9f) || (code >= 0x200b && code <= 0x200f)
  || (code >= 0x2028 && code <= 0x202e) || (code >= 0x2060 && code <= 0x2069) || code === 0xfeff;

// What else looks blank or like nothing at all: tag characters, soft hyphens,
// fillers and old format marks. Text in them reaches a model while nobody
// sees it. The two joiners and the style marks of emoji are not among them.
export const BLANKS = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u206a-\u206f\u2800\u3164\uffa0\ufff0-\ufffb\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/gu;

// One line of plain text: control, line and direction-changing characters
// become spaces (a right-to-left override could make a file name read as
// something else), runs of white space become one, and long text ends in "…".
export function plainLine(value, limit) {
  if (typeof value !== "string") return "";
  const text = Array.from(value, (char) => (hiddenCode(char.codePointAt(0)) ? " " : char)).join("").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

// An effect as bounded plain data, or null when it is not a usable one
// (no what, or a kind Gizmo does not know). Everything that shows an
// approval reads it through here.
export function effectView(value) {
  if (!value || typeof value !== "object" || !EFFECT_KINDS.includes(value.kind)) return null;
  const what = plainLine(value.what, EFFECT_LIMITS.what);
  if (!what) return null;
  const count = Number.isSafeInteger(value.count) && value.count >= 0 ? value.count : null;
  return {
    kind: value.kind, title: EFFECT_TITLES[value.kind], what,
    where: plainLine(value.where, EFFECT_LIMITS.where),
    undo: plainLine(value.undo, EFFECT_LIMITS.undo),
    undoable: UNDOABLE.has(value.undoable) ? value.undoable : "unknown",
    ...(value.kind === "delete" && value.includesContents === true && !what.endsWith("…") && { includesContents: true }),
    ...(count !== null ? { count } : {}),
  };
}

// The model's reason as one bounded line, or "".
export const reasonView = (value) => plainLine(value, EFFECT_LIMITS.reason);

// The plain lines of an approval, as { label, text, note? }: What, Where and
// Undo from the effect, then Why from the model's reason. [] without an
// effect: the approval keeps its usual description.
export function effectLines(effect, reason) {
  const view = effectView(effect);
  if (!view) return [];
  const lines = [{ label: EFFECT_LABELS.what, text: view.what }];
  if (view.where) lines.push({ label: EFFECT_LABELS.where, text: view.where });
  if (view.undo) lines.push({ label: EFFECT_LABELS.undo, text: view.undo });
  const why = reasonView(reason);
  if (why) lines.push({ label: EFFECT_LABELS.why, text: `"${why}"`, note: REASON_NOTE });
  return lines;
}
