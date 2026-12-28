// Shared by the agent and the desktop composer. Keep the message limit in
// step with the objective a saved task can hold.
export const MAX_TASK_TEXT_CHARS = 50_000;

// The agent keeps one unread follow-up per task: a newer one replaces it. So
// a follow-up sent while an earlier one is still unread carries that one's
// text too, and neither is lost. pending: the task's update on record.
export function combineFollowUps(pending, taskId, text) {
  if (pending?.status !== 'received' || pending.taskId !== taskId || typeof pending.text !== 'string' || !pending.text.trim()) return text;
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
