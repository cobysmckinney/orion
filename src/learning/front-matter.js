// Memories and learned skills use the same one-field-per-line header.
export const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

// Preserve lines a newer release added without passing them to the model.
// An explicitly undefined field is omitted, even when it was present before.
export function formatFrontMatter(fields, original = "") {
  const lines = ["---"];
  const pending = new Set(Object.keys(fields));
  function add(key) {
    if (pending.delete(key) && fields[key] !== undefined) lines.push(`${key}: ${fields[key]}`);
  }
  for (const line of FRONT_MATTER.exec(original)?.[1].split(/\r?\n/) ?? []) {
    const key = /^([a-z_]+):/.exec(line)?.[1];
    if (key && Object.hasOwn(fields, key)) add(key);
    else lines.push(line);
  }
  for (const key of pending) add(key);
  return [...lines, "---", ""].join("\n");
}
