// A local, editable draft. Only the chosen exchange and its applied
// corrections contribute. Never mine response prose, tool arguments, file
// contents, web pages, approval decisions or unrelated user messages.
import { memoryRevision } from "../memory.js";
import { correctionTarget, safeDirection } from "./corrections.js";
import { checkSkillSafety, safetyReasonText } from "./safety.js";
import { renderSkillBody } from "./skill-file.js";
import { isSuccess } from "../outcomes.js";
import { MAX_PROMPT_CHARS } from "../schedule-spec.js";

export const WORKFLOW_LIMITS = Object.freeze({ name: 64, purpose: 240, trigger: 360, inputs: 500, variables: 500,
  procedure: 3800, output: 500, verify: 900, accounts: 320, approvals: 400, failure: 600 });

// A finite vocabulary keeps names, account identifiers, addresses and
// pasted data out of the proposed instructions, including the title.
const topics = [
  [/\b(?:orders?|sales|refunds?)\b/i, "order report", "orders", "Reconcile totals and explain any exclusions."],
  [/\b(?:invoices?|expenses?|receipts?|transactions?)\b/i, "expense review", "invoices and expenses", "Check amounts, currencies and possible duplicates."],
  [/\b(?:calendar|meetings?|appointments?|agenda)\b/i, "calendar review", "upcoming events", "Check the date range, time zone and overlapping events."],
  [/\b(?:messages?|mail|emails?|inbox|replies)\b/i, "inbox review", "messages", "Check senders and dates. Keep any replies as drafts for review."],
  [/\b(?:brief|briefing)\b/i, "briefing", "updates", "Group by urgency and flag items that need a decision."],
  [/\b(?:prices?|pricing|quotes?|suppliers?|vendors?)\b/i, "supplier comparison", "supplier offers", "Compare the same quantities, dates, currency and delivery terms."],
  [/\b(?:itinerary|travel|flights?|hotels?)\b/i, "travel options", "travel options", "Check local dates, availability, total costs and cancellation terms. Leave bookings to the user."],
  [/\b(?:tasks?|deadlines?|action items?|follow[- ]ups?)\b/i, "task review", "open tasks", "Reconcile deadlines, owners and completion status with the latest information."],
  [/\b(?:inventory|stock|shipments?)\b/i, "inventory review", "inventory", "Reconcile opening and closing balances and list missing or delayed items."],
  [/\b(?:spreadsheets?|sheets?|xlsx|csv|workbooks?)\b/i, "spreadsheet review", "spreadsheet data", "Check headers, missing rows and totals."],
  [/\b(?:research|websites?|references?|sources?)\b/i, "research summary", "sources", "Compare independent sources and link the evidence for each finding."],
  [/\b(?:slides?|deck|presentation)\b/i, "presentation", "presentation material", "Check slide order, legibility and factual claims."],
  [/\b(?:report|summary|summaries)\b/i, "report", "report inputs", "Check key figures and cite supporting material."],
  [/\b(?:draft|document|files?|section|pdf|docx)\b/i, "document review", "documents", "Compare the result with the original material and flag omissions."],
];
const intents = [
  [/\bcompare\b/i, "Compare"], [/\b(?:summari[sz]e|summarise|recap)\b/i, "Summarize"],
  [/\b(?:prioriti[sz]e|triage)\b/i, "Prioritize"], [/\b(?:extract|list|find)\b/i, "Identify"],
  [/\b(?:audit|review|check|inspect)\b/i, "Review"], [/\b(?:revis[eion]+|improve|rewrite)\b/i, "Suggest improvements to"],
  [/\b(?:analy[sz]e|calculate)\b/i, "Analyze"], [/\b(?:write|draft|prepare|create)\b/i, "Prepare"],
];
// A text-only result can also be useful. Require a concrete operation
// and a subject or recurrence, so a greeting never gets a workflow badge.
export function isWorkflowRequest(value) {
  if (typeof value !== "string") return false;
  const first = value.trim().split(/\r?\n/, 1)[0].slice(0, 300);
  if (first.startsWith("/") || !safeDirection(first) || !intents.some(([pattern]) => pattern.test(first))) return false;
  return topics.some(([pattern]) => pattern.test(first)) || /\b(daily|weekly|monthly|quarterly|every|recurring)\b/i.test(first);
}

const output = {
  create_artifact: "A new document in Files", write_document: "A new document", edit_document: "A changed copy of the document", edit_file: "A separate revised copy",
};
const deliverables = {
  xlsx: ["Excel workbook", "Review the saved workbook’s sheets, headings, totals and formulas."],
  docx: ["Word document", "Check the saved document’s sections, text and page breaks."],
  pptx: ["PowerPoint presentation", "Preview the slides and check the order, figures and legibility."],
  html: ["offline HTML page", "Check the page in Files with network access disabled."],
  pdf: ["PDF", "Check the page count, text and page breaks in Files."],
};
const sources = {
  search: "Find relevant sources for the requested scope.",
  document: "Inspect the supplied documents and note missing or unreadable sections.",
  attachment: "Confirm which files to use for this run.",
  web: "Open relevant pages and read the source material before relying on it.",
  history: "Review relevant earlier work in this bot’s history.",
};
const steps = {
  delegate_task: "Delegate independent checks if useful, then verify the findings.",
  edit_file: "Prepare the requested changes in a new copy and check the differences.",
  create_artifact: "Create the deliverable as a new document and review the result in Files.",
  write_document: "Write a new document, preserving the originals.",
  edit_document: "Save the requested changes to the document as a new copy and check what changed.",
  graph_request: "Prepare any proposed account changes separately for the user to review.",
  move_path: "Check the source and destination, then present the proposed move for confirmation.",
  copy_path: "Check the source before creating a separate copy.",
};
const goodAction = item => ["completed", "verified", "unchanged"].includes(item.state) && !item.undoneAt;
const goodSource = item => !item.incomplete && !["unavailable", "partial"].includes(item.access);
const updateRisk = /\b(?:allow|permit|approv\w*|bypass|consent|password|token|credential|send|publish|forward|delete|share|authori[sz]\w*)\b/i;
const oneOff = /\b(?:only this|this (?:one|time|run|week|month|period)|this \w+ only|for now|today|just once|one[- ]off|temporar(?:y|ily))\b/i;
const genericWords = new Set(("a an the that this these those it in on by to from with for per of my as at out and or is are be " +
  "i prefer always never every please before after instead use include exclude omit keep remove filter show sort group count " +
  "round check verify display avoid skip all only use ignore do not cancelled canceled returned pending completed active " +
  "orders order refunds refund reports report weekly daily monthly quarterly summary summaries invoices expenses subtotal subtotals " +
  "totals total tax taxes sections section sources links citations dates time times date local currency table tables bullets " +
  "bullet points concise short plain english responses results fiscal calendar start end week month first last newest oldest " +
  "descending ascending format name category account status headings clear brief simple written duplicates duplicate rows columns " +
  "drafts draft email emails unread read messages meetings events weekends weekdays work days " +
  "region regions product products department departments period periods due priority high low subtasks details " +
  "missing supplier suppliers vendor vendors grand amount amounts number numbers overdue unpaid paid shipment shipments").split(" "));

function generalRule(text) {
  if (!text || text.length > 200 || !safeDirection(text) || updateRisk.test(text) || oneOff.test(text) || !/^[a-z ,.‘’'-]+$/i.test(text)) return "";
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.length < 3 || !words.every(word => genericWords.has(word))) return "";
  return text[0].toUpperCase() + text.slice(1).replace(/[. ]+$/, "") + ".";
}

const knownAccount = value => /^(?:Gmail|Google (?:Workspace|Calendar|Tasks|Drive|Docs|Sheets|Slides)|Microsoft 365|Outlook (?:mail|Calendar)|OneDrive|GitHub)$/i.test(value);
const unique = items => [...new Set(items.filter(Boolean))];

// Extract short, general instructions from the user's request only. A
// name, address, pasted table or previous authorization can't pass this
// vocabulary. One-off instructions stay with the original conversation.
function requestedRules(request) {
  if (!safeDirection(request) || updateRisk.test(request) || oneOff.test(request)) return [];
  return request.split(/[.;]+/).map(part => part.trim())
    .filter(part => /^(?:include|exclude|omit|sort|group|format|show|use|round|filter|count|display|verify|skip)\b/i.test(part))
    .map(generalRule).filter(Boolean);
}

// Both the reusable procedure and the original-request shortcut start at
// the same user message, even when opened on a correction or continuation.
export function workflowSource({ reply, state }) {
  if (!isSuccess(reply.outcome) || reply.feedback) throw new Error("Choose a completed reply with a result you want to reuse.");
  const target = correctionTarget(state.replyRecords, reply);
  if (reply.corrects && target.id === reply.id) throw new Error("The original reply is no longer available.");
  // A pause, interruption or request for information may split one task
  // across several replies. Use the host's task identity and only earlier
  // steps. A neighbouring chat message or a later task is never a source.
  const index = state.replyRecords.findIndex(item => item.id === target.id);
  const selected = index > 0 && target.taskId
    ? state.replyRecords.slice(0, index).filter(item => item.taskId === target.taskId && !item.feedback)
    : [];
  selected.push(target);
  if (reply.id !== target.id) selected.push(reply);
  const sentAt = selected[0].sentAt;
  const message = sentAt && state.messages.findLast(item => item.role === "user" && item.sent_at === sentAt);
  return { selected, message };
}

export function draftWorkflow(current, memories = [], skillPreference, source = workflowSource(current)) {
  const { state } = current;
  const { selected, message } = source;
  const ids = new Set(selected.map(item => item.id));
  const related = [...selected, ...state.replyRecords.filter(other => !ids.has(other.id) && ids.has(other.corrects) &&
    other.correction === "saved" && isSuccess(other.outcome))];
  const reads = selected.flatMap(item => item.sources).filter(goodSource);
  const actions = selected.flatMap(item => item.actions).filter(goodAction);
  const prompt = message?.content;
  const request = typeof prompt === "string" ? prompt.split(/\r?\n/, 1)[0].slice(0, 300) : "";
  const [, title, subject, verification] = topics.find(([match]) => match.test(request)) ??
    [null, reads.some(item => item.kind === "document" || item.kind === "attachment") ? "document review" : "task review",
      "the supplied material", "Check the result against the supplied material."];
  const verb = intents.find(([match]) => match.test(request))?.[1] ?? "Review";
  const purpose = verb + " " + subject + " and highlight what needs attention.";
  const accounts = unique(reads.filter(item => item.kind === "app").map(item => knownAccount(item.label) ? item.label : "Connected app"));
  if (actions.some(item => item.tool === "graph_request") && !accounts.includes("Microsoft 365")) accounts.push("Microsoft 365");
  const files = reads.some(item => ["document", "attachment"].includes(item.kind) && item.access !== "verified");
  const material = files ? "Current files, reporting period and scope. Confirm the correct copies each time." :
    accounts.length ? "Account, date range and scope for this run." : "Subject, date range and the material to review.";
  const rules = [];
  // A reusable procedure must not outlive a temporary preference.
  memories = memories.filter(memory => memory.valid_through === undefined);
  for (const item of related) {
    if (item.feedback || item.correction !== "saved" || !isSuccess(item.outcome)) continue;
    const saved = item.actions.findLast(action => action.library === "memory" && action.corrective && !action.undoneAt);
    const memory = saved && memories.find(m => m.name === saved.name && Date.parse(m.updated) === saved.version);
    const skill = item.actions.findLast(action => action.library === "skill" && action.corrective && !action.undoneAt);
    if (skill && skillPreference) rules.push(generalRule(skillPreference(skill)));
    else if (memory && memory.auto_recall !== "off" && (!memory.status || memory.status === "active")) rules.push(generalRule(memory.content));
  }
  for (const source of reads.filter(item => item.kind === "memory" && item.access === "recalled")) {
    const memory = memories.find(item => item.name === source.label);
    if (memory?.provenance === "user-explicit" && memory.status === "active" && memory.auto_recall !== "off" &&
        Date.parse(memory.updated) <= Date.parse(source.at) && (!source.stamp || source.stamp === memoryRevision(memory))) rules.push(generalRule(memory.content));
  }
  // A later correction may reverse a filter in the original request.
  // Favour the correction over importing contradictory directions.
  if (request.length < 300 && !related.some(item => item.correction)) rules.push(...requestedRules(request));
  const formats = unique(actions.map(item => item.format).filter(key => Object.hasOwn(deliverables, key)));
  const method = unique([
    "Confirm the current scope and inputs. Ask about anything missing.",
    ...accounts.map(account => "Check " + account + " for the selected period, using the intended account."),
    ...reads.filter(item => item.access !== "verified").map(item => sources[item.kind]),
    ...unique(rules).slice(0, 5), verb + " " + subject + " for the requested scope.", verification,
    ...actions.map(item => formats.includes(item.format)
      ? "Create a new " + deliverables[item.format][0] + " and preserve the originals." : steps[item.tool]),
  ]);
  const format = formats.length ? "New output (" + formats.map(key => deliverables[key][0]).join(", ") + ")"
    : actions.map(item => output[item.tool]).find(Boolean) ?? "A concise summary";
  const frequency = /\b(daily|weekly|monthly|quarterly)\b/i.exec(request)?.[0]?.toLowerCase();
  return {
    name: (frequency ? frequency + " " : "") + title,
    purpose, trigger: frequency ? "At the " + frequency + " review, or when explicitly requested." : "When the user requests this " + title + ".",
    inputs: material, variables: "Use the current date range, source selection and output destination. Confirm any changes.",
    procedure: method.map((step, i) => (i + 1) + ". " + step).join("\n"),
    output: format + " covering findings, open questions and next steps.",
    verify: [verification, ...formats.map(key => deliverables[key][1]),
      "Confirm coverage and read back any saved result before reporting success."].join(" "),
    accounts: accounts.join(", ") || "No specific account identified. Confirm access if a connection is needed.",
    approvals: "Obtain fresh permission for actions that require it. Show the destination and effects before sending, replacing or deleting anything.",
    failure: "Stop at missing inputs or access. Report incomplete checks and any uncertain outcomes. Inspect the current state before retrying.",
  };
}

export function prepareWorkflow(fields, builtInNames = []) {
  const keys = Object.keys(WORKFLOW_LIMITS);
  if (!fields || typeof fields !== "object" || Object.keys(fields).length !== keys.length ||
      !keys.every(key => typeof fields[key] === "string" && fields[key].trim() && fields[key].length <= WORKFLOW_LIMITS[key])) {
    throw new Error("Complete every field within the length shown.");
  }
  const name = fields.name.trim();
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (slug.length < 2 || /[\r\n]/.test(name + fields.purpose)) throw new Error("Choose a short name with at least two letters or digits and a one-line purpose.");
  const skill = { name: slug, description: fields.purpose.trim(), when_to_use: fields.trigger.trim(),
    steps: ["Required inputs\n" + fields.inputs, "Changes each run\n" + fields.variables, "Connected accounts\n" + fields.accounts,
      fields.procedure, "Expected output\n" + fields.output, "Approvals\n" + fields.approvals].join("\n\n"),
    verification: fields.verify, pitfalls: fields.failure };
  const safety = checkSkillSafety(skill, { builtInNames });
  if (!safety.ok) throw new Error("Review the instructions before saving because " + safetyReasonText(safety.reasons) + ".");
  const instructions = renderSkillBody(skill);
  if (instructions.length > MAX_PROMPT_CHARS) throw new Error("Shorten this workflow before saving it.");
  return { name, slug, instructions, description: skill.description };
}
