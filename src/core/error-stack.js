// Only main can attach frames that have already passed its renderer checks.
// A property from a JSON error or an IPC report cannot set this symbol.
export const CHECKED_FRAMES = Symbol("checked diagnostic frames");

// A multi-line message can end with a complete-looking stack frame. Remove
// the message before interpreting any lines, in both main and the renderer.
export function stackWithoutMessage(error) {
  try {
    const { stack, message } = error ?? {};
    if (typeof stack !== "string") return "";
    if (typeof message !== "string" || !message) return stack;
    const start = stack.indexOf(message);
    if (start < 0 || start > stack.indexOf("\n")) return stack;
    return stack.slice(start + message.length);
  } catch { return ""; }
}
