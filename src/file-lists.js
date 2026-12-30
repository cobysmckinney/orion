// Shared bounds for the conversation, the desktop's replay buffer and the
// renderer. These views contain only the display fields sent by main.
export const MAX_ARTIFACTS = 50;
export const MAX_OUTPUT_FILES = 500;
export const MAX_INPUT_FILES = 100;
export const MAX_TURN_FILES = 20;

// An id always refers to the same output in this conversation. Keep its
// most recent operation, in the same order as the host's reveal record.
export function mergeFileViews(previous, added) {
  const updated = new Set(added.map(file => file.id));
  return [...previous.filter(file => !updated.has(file.id)), ...added].slice(-MAX_OUTPUT_FILES);
}
