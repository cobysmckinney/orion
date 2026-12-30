// Shared by the agent and the desktop composer. Keep the message limit in
// step with the objective a saved task can hold.
export const MAX_TASK_TEXT_CHARS = 50_000;

export const PLAN_PREFIX = "For the current plan, ";
export const PLAN_SUFFIX = "\nKeep required checks and approvals. Update the plan and explain any blockers.";
export const TASK_PAUSE_TEXT = "I requested a pause after the current action. When I resume, check progress before continuing.";

// Older desktop versions saved this exact checklist command in a follow-up.
// Read it as a past pause, never as a new request to stop at a numbered step.
export function restoredFollowUp(text) {
  if (typeof text !== "string" || !text.includes(PLAN_PREFIX)) return text;
  return text.split("\n\n").map(part => {
    if (!part.startsWith(PLAN_PREFIX) || !part.endsWith(PLAN_SUFFIX)) return part;
    const action = part.slice(PLAN_PREFIX.length, -PLAN_SUFFIX.length);
    return /^pause before step \d+\. When I resume, check progress before continuing\.$/.test(action) ? TASK_PAUSE_TEXT : part;
  }).join("\n\n");
}

// Only the user's wording belongs in an editable correction. Keep
// ordinary follow-ups and step instructions when the composer combines
// them with plan controls. Unrecognized text stays in the privacy check.
export function followUpDirections(text) {
  if (!text.includes(PLAN_PREFIX) && !text.includes(TASK_PAUSE_TEXT)) return text;
  return restoredFollowUp(text).split("\n\n").map(part => {
    if (part === TASK_PAUSE_TEXT) return "";
    if (!part.startsWith(PLAN_PREFIX) || !part.endsWith(PLAN_SUFFIX)) return part;
    const action = part.slice(PLAN_PREFIX.length, -PLAN_SUFFIX.length);
    if (/^use this instruction for step \d+:\n/.test(action)) return action.slice(action.indexOf("\n") + 1);
    if (/^(?:move step \d+ (?:before|after) step \d+ if dependencies allow\.|skip step \d+ if possible\. Explain any dependency that prevents this\.)$/.test(action)) return "";
    return part;
  }).filter(Boolean).join("\n\n");
}

// A bare retraction cancels earlier directions, even if it calls the
// request “that change”. A named exception still protects just its target.
export function withdrawn(part) {
  const words = part.trim().toLowerCase().replaceAll("’", "'").replace(/\s+/g, " ")
    .replace(/^(?:(?:actually|just|please|wait|sorry|on second thought|instead) )+/, "")
    .replace(/(?: (?:please|after all|for now|yet|any ?more|at this time|right now|today)){1,2}$/, "");
  // Match the whole instruction. "Ignore the date" or "hold off on
  // invoices.csv" is a specific exception, never a general withdrawal.
  const object = /^(?:it|this|that|them|these|those|(?:that|this|the|my|those|these)(?: last| previous| earlier| proposed| pending)? (?:edits?|changes?|updates?|requests?|instructions?|modifications?|actions?|operations?|save|suggestions?|directions?)|what i (?:just )?(?:said|asked|requested))$/;
  const cancel = /^(?:never ?mind|cancel|scratch|ignore|forget|disregard|retract|withdraw|pause|stop|wait|hold (?:off|on)(?: (?:on|with))?)(?: (.+))?$/.exec(words);
  if (cancel) return !cancel[1] || object.test(cancel[1]);
  const takeBack = /^(?:i |we )?(?:take (.+) back|take back (.+)|(?:retract|withdraw|cancel) (.+))$/.exec(words);
  if (takeBack) return object.test(takeBack[1] ?? takeBack[2] ?? takeBack[3]);
  const negative = /^(?:don't|do not)(?: (?:do|change|edit|modify|update|save|store|remember|make|apply|touch|proceed|go ahead|continue|go through)(?: with)?(?: (.+))?)?$/.exec(words);
  return Boolean(negative && (!negative[1] || object.test(negative[1]) || /^(?:anything|any(?:thing else| changes?| edits?| updates?)|either file)$/.test(negative[1])));
}

// The agent keeps one unread follow-up per task: a newer one replaces it. So
// a follow-up sent while an earlier one is still unread carries that one's
// text too, and neither is lost. pending: the task's update on record.
export function combineFollowUps(pending, taskId, text) {
  if (pending?.status !== 'received' || pending.taskId !== taskId || typeof pending.text !== 'string' || !pending.text.trim()) return text;
  // A real instruction can replace the generated pause note. Pausing
  // belongs to the running request, never to the contents of a message.
  if (pending.text === TASK_PAUSE_TEXT) return text;
  const combined = `${pending.text.trim()}\n\n${text}`;
  if (combined.length > MAX_TASK_TEXT_CHARS) {
    throw new Error('Your unread follow-ups are too long to send together. Wait until Gizmo has read the earlier one, then send this one.');
  }
  return combined;
}
export const TASK_BUSY = "Finish or stop the current task first.";

// Splits "/name rest" into a lower-cased command word and its argument.
export function parseInput(input) {
  const separator = input.search(/\s/);
  return {
    isCommand: input.startsWith("/"),
    command: (separator < 0 ? input : input.slice(0, separator)).toLowerCase(),
    argument: separator < 0 ? "" : input.slice(separator).trim(),
  };
}

// Typed /resume uses the same syntax in the terminal and desktop. The
// desktop decides which bot owns the result before loading any messages.
export function parseResume(argument) {
  const [sessionId, flag, extra] = argument.split(/\s+/);
  if (!sessionId || (flag && flag !== "--here") || extra) throw new Error("Usage: /resume <id> [--here]");
  return { sessionId, here: flag === "--here" };
}

// Control commands leave the files in the box for the next message.
// A command that can use files still has to accept the particular request.
export function acceptsAttachments(text) {
  const { isCommand, command, argument } = parseInput(text.trim());
  return !isCommand || ["/learn", "/continue", "/author-skill"].includes(command) ||
    (command === "/skills" && /^run(?:\s|$)/i.test(argument));
}
