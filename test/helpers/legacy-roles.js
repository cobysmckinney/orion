// A file from a previous version. Construct it without loading any of the
// retired model or background code, and only in a fixture's data folder.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function oldRoles(folder, pairs, overrides = {}) {
  const path = join(folder, "learning", "teamwork.json");
  const data = {
    scope: "all", attempts: ["4".repeat(64)], day: "2026-12-28",
    pairs: pairs.map(ids => ({
      id: randomUUID(), ids: [...ids].sort(), tasks: 3, partial: 1, followUps: 1,
      conversations: 2, lastChat: Date.UTC(2026, 11, 28),
      baseline: { tasks: 1, partial: 0, followUps: 1 },
      previous: ["plan", "triage"], agreed: ["compare", "verify"], suggested: ["research", "draft"],
    })), ...overrides,
  };
  mkdirSync(join(folder, "learning"), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
  return { path, data };
}
