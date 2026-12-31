// What the desktop's page and its bridge share with src/shared-results.js.
// Plain data: the renderer reads it too.
export const SHARED_RESULTS_LAB = "shared-results";
export const MAX_NAME = 60;
export const MAX_EXPIRY_HOURS = 24 * 366;

// What deleting a bot or task that publishes also costs, or "" when it
// publishes nothing. results: [{ name }], subject: what does it ("Deleting this task").
export function sharingLoss(results, subject = "This") {
  if (!results?.length) return "";
  const quoted = results.map(({ name }) => `“${name}”`);
  const list = quoted.length === 1 ? quoted[0] : `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}`;
  const [noun, them] = quoted.length === 1 ? ["result", "it"] : ["results", "them"];
  return `${subject} also deletes the shared ${noun} ${list}, and the bots that may read ${them} lose ${them}. This cannot be undone.`;
}
