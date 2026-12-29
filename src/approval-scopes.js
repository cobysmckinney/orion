// Only an approval card can create a scoped grant. It answers a particular
// routine prompt, never changes the global rule list and never participates
// in deny or mandatory-review decisions. Older copies see no such grants.
import { createHash, randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { BOT_GRANTS_PATH } from "./constants.js";
import { defineStore, jsonObjectParser } from "./core/store.js";
import { botKnowledge } from "./bot-knowledge.js";
import { isBotId, isBotJob } from "./bot-tasks.js";
import { MAIN_BOT_IDENTITY } from "./bot-mentions.js";
import { readJobs } from "./schedule.js";
import { plainLine } from "./approval-wording.js";
import { canonicalJson } from "./tool-results.js";
import { alwaysAllowOffer, fileStamp, globToRegExp, MAX_ALLOW_RULES, promptRuleId, ruleMatches } from "./approvals.js";

const MAIN = MAIN_BOT_IDENTITY.id;
const FILE_TOOLS = new Set(["edit_file", "make_directory", "delete_path", "move_path", "copy_path"]);
const idPattern = /^[a-f0-9]{16}$/;
const digest = value => createHash("sha256").update(canonicalJson(value)).digest("hex");
const grantId = () => randomBytes(8).toString("hex");
const validOwner = id => id === MAIN || isBotId(id);
const validDate = value => typeof value === "string" && value.length === 24 && Number.isFinite(Date.parse(value));
const validPath = path => typeof path === "string" && path.length <= 2048 && isAbsolute(path) &&
  plainLine(path, 2048) === path && !/[*?]/.test(path);
const validId = id => typeof id === "string" && idPattern.test(id);
const sameOwner = (a, b) => a.owner === b?.owner && a.created === b.created;

// Do not store shell input (including literals, credentials, or script
// text) in the new store. A matching call has to reproduce the pinned
// command, cwd and all script revisions from the regular approval code.
function grantScope(rule) {
  if (rule.tool === "run_shell") {
    const { command, cwd, scripts } = rule;
    return { cwd, commandId: digest({ command, cwd, scripts }), scriptCount: Object.keys(scripts).length };
  }
  return { path: rule.path };
}

function validGrant(entry) {
  if (!entry || !validId(entry.id) || !validOwner(entry.owner) || !validDate(entry.added) ||
      (entry.owner === MAIN ? entry.created !== null : !validDate(entry.created)) ||
      !(entry.ask === null || validId(entry.ask))) return false;
  if (entry.tool === "run_shell") return validPath(entry.cwd) &&
    typeof entry.commandId === "string" && /^[0-9a-f]{64}$/.test(entry.commandId) &&
    Number.isSafeInteger(entry.scriptCount) && entry.scriptCount >= 0;
  return FILE_TOOLS.has(entry.tool) && typeof entry.path === "string" &&
    validPath(entry.path.endsWith("/**") ? entry.path.slice(0, -3) : entry.path);
}

export { BOT_GRANTS_PATH };
const parseObject = jsonObjectParser("Invalid bot permissions.");
const botGrants = defineStore({
  // Never recover an earlier, possibly revoked grant from a backup.
  name: "bot-permissions", path: BOT_GRANTS_PATH, kind: "record",
  empty: () => ({ grants: [] }),
  parse(text) {
    const data = parseObject(text);
    if (!Array.isArray(data.grants) || data.grants.length > MAX_ALLOW_RULES || !data.grants.every(validGrant) ||
        new Set(data.grants.map(entry => entry.id)).size !== data.grants.length) throw new Error("Invalid bot permissions.");
    return data;
  },
});

function profile(id, jobs) {
  if (id === MAIN) return { owner: MAIN, created: null, name: MAIN_BOT_IDENTITY.name };
  if (!isBotId(id)) return null;
  const matches = (jobs ?? readJobs()).filter(job => job.id === id && isBotJob(job));
  const bot = matches.length === 1 && matches[0];
  if (!validDate(bot?.created_at)) return null;
  return { owner: id, created: bot.created_at, name: plainLine(bot.name, 100) || id };
}

// An in-memory grant follows the live task object, including linked turns
// and its helpers. A saved conversation (even with the same task id) cannot
// restore one. Keep the list enumerable for Settings without retaining chats.
const temporary = new Map();
function liveGrants(task) {
  const grants = [];
  for (const [id, item] of temporary) {
    const active = item.task.deref();
    if (!active) temporary.delete(id);
    else if (!task || active === task) grants.push(item.grant);
  }
  return grants;
}

export function forgetTaskPermissions(task) {
  if (task) for (const grant of liveGrants(task)) temporary.delete(grant.id);
}

function savedGrants() {
  const stamp = fileStamp(BOT_GRANTS_PATH);
  if (!stamp) return { grants: [], stamp };
  const checked = botGrants.check();
  if (!checked.intact) throw new Error("Could not read bot permissions.");
  return { grants: checked.value.grants, stamp };
}

// Read only after the ordinary decision has required an eligible prompt.
export function scopedApproval(tool, { task, rules, location, folder }) {
  if (!FILE_TOOLS.has(tool.name) && tool.name !== "run_shell") return null;
  const offer = alwaysAllowOffer(tool, { location, folder });
  if (!offer.rule) return null;
  try {
    const owner = profile(botKnowledge().id ?? MAIN);
    if (!owner) return null;
    const { stamp, grants } = savedGrants();
    const ask = promptRuleId(rules, tool, location);
    const scope = grantScope(offer.rule);
    const candidate = { id: grantId(), owner: owner.owner, created: owner.created, tool: tool.name, ask, ...scope, added: new Date().toISOString() };
    if (!validGrant(candidate)) return null;
    const matches = grant => {
      if (!sameOwner(grant, owner) || grant.tool !== tool.name || grant.ask !== ask) return false;
      if (tool.name === "run_shell") return grant.commandId === scope.commandId && grant.cwd === scope.cwd;
      // Do not resolve the stored prefix again. A replacement link must
      // not redirect a saved permission to another folder.
      return ruleMatches({ tool: tool.name, decision: "allow", path: globToRegExp(grant.path) }, tool);
    };
    const local = task && liveGrants(task).find(matches);
    const match = local || grants.find(matches);
    function unchanged({ usingGrant = true } = {}) {
      try {
        if (!sameOwner(owner, profile(botKnowledge().id ?? MAIN))) return false;
        // Allow once depends on the current bot, but no scoped grant.
        return !usingGrant || ((!local || temporary.get(local.id)?.task.deref() === task) &&
          fileStamp(BOT_GRANTS_PATH) === stamp && (!match || matches(match)));
      } catch { return false; }
    }
    async function save(choice, stillValid) {
      const current = () => unchanged() && stillValid();
      if (choice === "task") {
        if (!task || !current()) return null;
        if (liveGrants(task).length >= MAX_ALLOW_RULES) throw new Error("This task has too many permissions.");
        temporary.set(candidate.id, { task: new WeakRef(task), grant: candidate });
        return candidate;
      }
      if (choice !== "bot") return null;
      const saved = await botGrants.updateAsync(data => {
        if (!current()) return;
        const kept = data.grants.filter(grant => !(sameOwner(grant, candidate) && grant.tool === candidate.tool &&
          grant.ask === candidate.ask && grant.path === candidate.path && grant.commandId === candidate.commandId));
        if (kept.length >= MAX_ALLOW_RULES) throw new Error("Remove unused bot permissions in Settings, Rules.");
        return { ...data, grants: [candidate, ...kept] };
      });
      return saved ? candidate : null;
    }
    return { offer, name: owner.name, task: Boolean(task), match, unchanged, save };
  } catch {
    return { warning: "Gizmo could not read bot permissions. Scoped permissions are unavailable for this action." };
  }
}

// Only the scope leaves the host, never a command digest or a task object.
export function permissionScopes() {
  const owners = [profile(MAIN)];
  const warnings = [];
  let saved = [];
  try {
    const jobs = readJobs();
    for (const job of jobs.filter(isBotJob)) {
      const owner = profile(job.id, jobs);
      if (owner) owners.push(owner);
    }
  } catch { warnings.push("Could not check the current bots. Bot permissions may be inactive."); }
  try { saved = savedGrants().grants; }
  catch { warnings.push("Bot permissions could not be read. Gizmo will ask again."); }
  function row(grant, scope) {
    const bot = owners.find(owner => sameOwner(grant, owner));
    return { scope, id: grant.id, owner: grant.owner, active: Boolean(bot), added: grant.added, tool: grant.tool,
      ...(grant.tool === "run_shell" ? { cwd: grant.cwd, scriptCount: grant.scriptCount } : { path: grant.path }) };
  }
  return {
    bots: owners.map(({ owner, name }) => ({ id: owner, name })),
    grants: [...liveGrants().map(grant => row(grant, "task")), ...saved.map(grant => row(grant, "bot"))],
    warnings,
  };
}

export async function revokePermission(scope, owner, id) {
  if (!["task", "bot"].includes(scope) || !validOwner(owner) || !validId(id)) throw new Error("Invalid scoped permission.");
  const stale = () => new Error("That permission changed or expired. Refresh the list.");
  if (scope === "task") {
    if (temporary.get(id)?.grant.owner !== owner || !temporary.get(id).task.deref()) throw stale();
    temporary.delete(id);
    return;
  }
  await botGrants.updateAsync(data => {
    const grants = data.grants.filter(grant => grant.id !== id || grant.owner !== owner);
    if (grants.length === data.grants.length) throw stale();
    return { ...data, grants };
  });
}
