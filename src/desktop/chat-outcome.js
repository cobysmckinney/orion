// A chat's final status, the window's live region and the OS notification
// describe the same result. Only the notification adds what to do next.
import { isSuccess, knownOutcome } from "../outcomes.js";

// A startup error takes priority over the previous run's outcome. An
// unread reply can predate outcome reporting, in which case it finished.
export function chatEnd(outcome, status) {
  if (status === "error") return "failed";
  if (outcome == null || isSuccess(outcome)) return "finished";
  switch (outcome) {
    case "Paused": return "paused";
    case "Partial": return "partial";
    case "Needs verification": return "verification";
    case "Stopped": return "stopped";
    default: return "failed";
  }
}

function failureNotice(outcome) {
  switch (outcome) {
    case "Needs attention": return "Stopped with a problem. Open Gizmo to see it.";
    case "Blocked": return "An action failed. Open Gizmo to see what happened.";
    case "Unknown": return "Ended without knowing whether its last action worked. Open Gizmo to check.";
    default: return knownOutcome(outcome) === outcome ? `${outcome}.` : "Something went wrong.";
  }
}

export const CHAT_ENDINGS = Object.freeze({
  finished: { label: "Finished", shown: "Finished.", other: title => `${title} finished.` },
  stopped: { label: "Stopped", shown: "Stopped.", other: title => `${title} stopped.` },
  paused: {
    label: "Paused", shown: "Paused.", other: title => `${title} paused.`,
    // A plan pause needs the user to resume it. A quota pause can resume
    // automatically. The notification only receives their common outcome.
    notice: () => "Paused. Open Gizmo to see why.",
  },
  partial: {
    label: "Partial", shown: "Partial result.", other: title => `${title} returned a partial result.`,
    notice: () => "Partial result. Open Gizmo to see what is left.",
  },
  verification: {
    label: "Needs verification", shown: "Needs verification.", other: title => `${title} needs verification.`,
    notice: () => "Needs verification. Open Gizmo to check the result.",
  },
  failed: {
    label: "Needs attention", shown: "Something went wrong.", other: title => `${title}: something went wrong.`,
    notice: failureNotice,
  },
});
