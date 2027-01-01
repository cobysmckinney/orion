// What an approval will do, in plain words: the `effect` an approval carries
// (src/approval-wording.js describes its fields and shows it). Built here by
// Gizmo's code from the tool's arguments and the risk analyser's findings,
// never from text the model wrote to persuade: content, message bodies,
// typed text, notes and reasons are never read. The only words taken from
// the call are the names it acts on (a file, a folder, a page's address),
// quoted and cleaned by effectView, because they are what is approved.
//
// Built-in tools have a builder below. A feature tool gives its effect with
// its approval detail (approvalDetail(args) → { effect }), built the same
// way; a tool without either has no effect and keeps its usual description.
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";
import { hostLine } from "./host-requests.js";
import { lstatSync, opendirSync } from "node:fs";
import { shellFolder as resolveInFolder, wildcardToRegExp } from "./paths.js";
import { workspaceDirectory } from "./workspace.js";
import { commandsRun, defaultShell } from "./command-safety.js";
import { effectView, plainLine } from "./approval-wording.js";
import { trashAvailable, TRASH_NAME } from "./trash.js";

const NAME_LIMIT = 120;
const quoted = (name) => `"${plainLine(String(name ?? ""), NAME_LIMIT)}"`;
const plural = (count, word, words = `${word}s`) => `${count.toLocaleString("en-US")} ${count === 1 ? word : words}`;
const nameOf = (path) => basename(path) || path;

const UNDO = Object.freeze({
  deleted: { undo: "Cannot be undone: deleted files skip the Recycle Bin", undoable: "no" },
  trashed: { undo: `Can usually be undone: restore it from the ${TRASH_NAME}`, undoable: "yes" },
  link: { undo: "Cannot be undone: the link is removed, and what it points to stays", undoable: "no" },
  deleteCreated: (what) => ({ undo: `Can be undone: delete the ${what}`, undoable: "yes" }),
  moveBack: { undo: "Can be undone: move it back", undoable: "yes" },
  editBack: { undo: "Can be undone: change the text back", undoable: "yes" },
  replaced: { undo: "Not by Gizmo: the file's previous content is replaced", undoable: "no" },
  command: { undo: "Not known: check the exact command", undoable: "unknown" },
});

// ---- file tools ----------------------------------------------------------

function editFileEffect(args, workspace) {
  if (typeof args.path !== "string" || !args.path.trim()) return null;
  const path = resolveInFolder(args.path, workspace);
  const where = dirname(path);
  if (args.old_str === "" && args.overwrite === true) return { kind: "replace_file", what: `Replace everything in ${quoted(nameOf(path))}`, where, ...UNDO.replaced };
  if (args.old_str === "") return { kind: "create_file", what: `Create the file ${quoted(nameOf(path))}`, where, ...UNDO.deleteCreated("file") };
  const what = args.replace_all === true ? `Change every match in ${quoted(nameOf(path))}` : `Change text in ${quoted(nameOf(path))}`;
  return { kind: "change_file", what, where, ...UNDO.editBack };
}

function makeDirectoryEffect(args, workspace) {
  if (typeof args.path !== "string" || !args.path.trim()) return null;
  const path = resolveInFolder(args.path, workspace);
  return { kind: "create_folder", what: `Create the folder ${quoted(nameOf(path))}`, where: dirname(path), ...UNDO.deleteCreated("folder") };
}

function deleteUndo(path) {
  if (!trashAvailable()) return UNDO.deleted;
  try { return lstatSync(path).isSymbolicLink() ? UNDO.link : UNDO.trashed; } catch { return UNDO.trashed; }
}

function deletePathEffect(args, workspace) {
  if (typeof args.path !== "string" || !args.path.trim()) return null;
  const path = resolve(resolveInFolder(args.path, workspace));
  const what = args.recursive === true ? `Delete ${quoted(nameOf(path))} and everything in it` : `Delete ${quoted(nameOf(path))}`;
  // Only a complete tree measurement can give a recursive delete a count.
  return { kind: "delete", what, where: dirname(path), ...(args.recursive === true ? {} : { count: 1 }), ...deleteUndo(path) };
}

function transferEffect(args, workspace, copy) {
  if (typeof args.source !== "string" || typeof args.destination !== "string" || !args.source.trim() || !args.destination.trim()) return null;
  const source = resolveInFolder(args.source, workspace);
  const destination = resolveInFolder(args.destination, workspace);
  const sameFolder = dirname(source) === dirname(destination);
  const newName = nameOf(source) === nameOf(destination) ? "" : ` as ${quoted(nameOf(destination))}`;
  if (copy) {
    const from = sameFolder ? "" : ` from ${dirname(source)}`;
    return { kind: "copy", what: `Copy ${quoted(nameOf(source))}${newName}${from}`, where: dirname(destination), count: 1, ...UNDO.deleteCreated("copy") };
  }
  const what = sameFolder ? `Rename ${quoted(nameOf(source))} to ${quoted(nameOf(destination))}`
    : `Move ${quoted(nameOf(source))}${newName} to ${dirname(destination)}`;
  return { kind: "move", what, where: dirname(source), count: 1, ...UNDO.moveBack };
}

const FILE_TOOL_EFFECTS = {
  edit_file: editFileEffect, make_directory: makeDirectoryEffect, delete_path: deletePathEffect,
  move_path: (args, workspace) => transferEffect(args, workspace, false),
  copy_path: (args, workspace) => transferEffect(args, workspace, true),
};

// ---- shell commands ------------------------------------------------------

const DELETE_COMMANDS = new Set(["remove-item", "ri", "rm", "del", "erase", "rd", "rmdir"]);
const MOVE_COMMANDS = new Set(["move-item", "mi", "mv", "move", "rename-item", "ren", "rni"]);
const FOLDER_COMMANDS = new Set(["cd", "chdir", "sl", "set-location", "pushd", "push-location", "popd", "pop-location"]);
// PowerShell parameters whose value names what the command acts on, and
// those whose value is anything else (a filter, an error preference).
const PATH_PARAMS = /^-(?:path|literalpath|lp|pspath)$/i;
const VALUE_PARAMS = /^-(?:filter|include|exclude|erroraction|ea|warningaction|wa|informationaction|credential|stream|destination|newname|itemtype|type|value)$/i;
// What a risky command does, by its first finding's category.
const CATEGORY_PHRASES = {
  destructive: "deletes or overwrites files", system_config: "changes system settings", process_power: "stops programs or restarts the computer",
  privilege: "runs with more privileges", remote_code: "runs code that is downloaded or built as it runs", credentials: "reads or changes passwords or keys",
  accounts: "changes user accounts", git_data_loss: "can lose Git history or changes", network_exposure: "opens this computer to the network",
  desktop_takeover: "takes control of the screen or keyboard", remote_loss: "changes or deletes live resources",
  data_transfer: "sends or publishes something",
};

// The scanner removes quotes. For PowerShell lists, distinguish a quoted
// comma in one name from the separator in 'one','two'. If we cannot recover
// the same words the scanner read, leave the targets unknown.
function pathWords(token, text) {
  if (!token.value.includes(",")) return [token.value];
  if (!token.quoted) return token.value.split(",").filter(Boolean);
  const written = text.slice(token.start, token.end);
  const words = written.match(/'[^']*'|"[^"]*"|[^,'"]+/g)?.map(word => word.replace(/^(['"])(.*)\1$/, "$2"));
  const joined = words?.join(",");
  return joined === token.value || joined + "," === token.value ? words : null;
}

const hasPattern = word => /[*?]/.test(word) || (word.includes("[") && word.includes("]"));

// Bash expands only unquoted wildcards. The folder and file name can be
// quoted separately, as in "my folder"/*.log or logs/'*.log'.
function bashPattern(token, text) {
  const written = text.slice(token.start, token.end);
  // Tokens in a nested shell refer to its own text. Don't infer quoting
  // from unrelated characters at the same positions in the outer command.
  if (written !== token.value && written.replace(/\\(.)|['"]/g, "$1") !== token.value) return null;
  return hasPattern(written.replace(/'[^']*'|"(?:\\.|[^"\\])*"|\\./g, ""));
}

// A move's destination is its last argument unless an option names it.
// A filter or an input pipeline can leave the actual sources unknown.
function commandTargets({ list, shell }, move, text) {
  const targets = [];
  let destinationNamed = false, literal = false, options = true, filtered = false;
  for (let index = 1; index < list.length; index++) {
    const token = list[index];
    const { value } = token;
    if (token.descriptor) continue;
    if (options && shell === "powershell" && !token.quoted) {
      if (PATH_PARAMS.test(value)) { literal = !/^-path$/i.test(value); continue; }
      if (VALUE_PARAMS.test(value)) {
        filtered ||= /^-(?:filter|include|exclude)$/i.test(value);
        destinationNamed ||= /^-(?:destination|newname)$/i.test(value);
        index++;
        continue;
      }
    }
    if (options && shell === "bash" && move && /^(-t|--target-directory(?:=|$))/.test(value)) {
      destinationNamed = true;
      if (value === "-t" || value === "--target-directory") index++;
      continue;
    }
    if (options && value === "--") { options = false; continue; }
    if (options && value.startsWith("-") && !(shell === "powershell" && token.quoted)) continue;
    if (shell === "cmd" && /^\/[a-z?]{1,2}$/i.test(value)) continue;
    const words = shell === "powershell" ? pathWords(token, text) : [value];
    if (!words) return null;
    for (const word of words) {
      const pattern = !literal && hasPattern(word) && (shell !== "bash" || bashPattern(token, text));
      if (pattern === null) filtered = true;
      targets.push({ word, pattern });
    }
  }
  if (move && !destinationNamed) targets.pop();
  return { targets, filtered };
}

function shellPath(word, shell, cwd) {
  if (!word || /\$|\(\.\.\.\)/.test(word) || (shell === "cmd" && /%[^%]+%/.test(word))) return null;
  const path = shell === "powershell" ? word.replaceAll("\\", "/") : word;
  const expanded = path.replace(/^~(?=$|[\\/])/, homedir());
  return cwd || isAbsolute(expanded) ? resolve(cwd ?? "", expanded) : null;
}

// Follow simple changes of folder. A stack pop, variable or wildcard leaves
// the folder unknown; never count entries in the previous folder instead.
function changedFolder({ list, name, shell }, cwd, text) {
  // A nested command's token positions refer to its own command string.
  // Neither it nor the failure branch of a cd establishes the next folder.
  const first = list[0];
  if (text.slice(first.start, first.end) !== first.value || /^[ \t]*(?:\||\)|&(?!&))/.test(text.slice(list.at(-1).end))) return null;
  const args = list.slice(1).filter(token => token.quoted || !PATH_PARAMS.test(token.value));
  if (name.startsWith("pop") || args.length !== 1 || /^-|[*?]/.test(args[0].value)) return null;
  return shellPath(args[0].value, shell, cwd);
}

// The deletes and moves a command line runs, with the paths each names
// resolved from the folder the command runs in. null when what runs could
// not be read to its end.
function fileCommands(command, shell, cwd) {
  const commands = commandsRun(command, { shell, cwd });
  if (!commands) return null;
  const found = { deletes: [], moves: [] };
  for (const run of commands) {
    if (FOLDER_COMMANDS.has(run.name)) { cwd = changedFolder(run, cwd, command); continue; }
    const kind = DELETE_COMMANDS.has(run.name) ? "deletes" : MOVE_COMMANDS.has(run.name) ? "moves" : null;
    if (!kind) continue;
    let folder = cwd;
    for (const name of run.folders ?? []) folder = shellPath(name, run.shell, folder);
    const { targets, filtered } = commandTargets(run, kind === "moves", command) ?? {};
    if (!targets?.length) { found[kind].push({ folder }); continue; }
    for (const { word, pattern } of targets) {
      const path = shellPath(word, run.shell, folder);
      found[kind].push({ path: filtered ? null : path, folder: path ? dirname(path) : folder, pattern, shell: run.shell });
    }
  }
  return found;
}

// How many entries a name with * or ? in its last part matches now, or null
// when that cannot be read (a wildcard in a folder above it, no such folder).
// Counted for the approval only: the command finds its own matches.
const MAX_MATCHES_READ = 10_000;
function wildcardMatches({ path, folder, shell }) {
  if (hasPattern(folder) || path.includes("[")) return null;
  try {
    const pattern = wildcardToRegExp(nameOf(path), { braces: false, ignoreCase: process.platform === "win32" });
    const skipHidden = shell === "bash" && !nameOf(path).startsWith(".");
    const directory = opendirSync(folder);
    try {
      let found = 0, read = 0;
      for (let entry; (entry = directory.readSync());) {
        if (++read > MAX_MATCHES_READ) return null;
        if ((!skipHidden || !entry.name.startsWith(".")) && pattern.test(entry.name)) found++;
      }
      return found;
    } finally { directory.closeSync(); }
  } catch { return null; }
}

// What a delete or move names, and how many items that is when it is known.
function filesNamed(targets, verb, recursive) {
  const inside = recursive ? " and everything in them" : "";
  if (targets.some(target => !target.path || (target.pattern && targets.length > 1))) {
    return { what: `${verb} files the command finds as it runs` };
  }
  const contents = recursive ? { includesContents: true } : {};
  if (targets.length > 1) return { what: `${verb} ${plural(targets.length, "item")}${inside}`, count: targets.length, ...contents };
  const [target] = targets;
  const name = quoted(nameOf(target.path));
  if (target.pattern) {
    const found = wildcardMatches(target);
    return { what: `${verb} every item matching ${name}${inside}${found === null ? "" : ` (${found.toLocaleString("en-US")} found)`}`,
      ...contents, ...(found === null ? {} : { count: found }) };
  }
  return { what: `${verb} ${name}${recursive ? " and everything in it" : ""}`, count: 1, ...contents };
}

// A shell command's effect: its deletes, else its moves, else what its risk
// findings say it does, else "Run a command". Where is the folder its
// targets are in, or the folder it runs in.
function shellEffect(tool, { risk, shell = defaultShell(), workspace = workspaceDirectory(), location } = {}) {
  const args = tool.args ?? {};
  if (typeof args.command !== "string" || !args.command.trim()) return null;
  const given = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : "";
  const cwd = given ? resolveInFolder(given, workspace) : location === null ? null : location || workspace;
  const findings = Array.isArray(risk?.findings) ? risk.findings : [];
  const recursive = findings.some((finding) => /recursive/i.test(finding?.label ?? ""));
  const files = fileCommands(args.command, shell, cwd);
  const targets = files?.deletes.length ? files.deletes : files?.moves;
  if (targets?.length) {
    const folders = new Set(targets.map(target => target.folder));
    const where = folders.size > 1 ? "Multiple folders" : targets[0].folder ?? "Unknown working folder";
    return files.deletes.length
      ? { kind: "delete", ...filesNamed(targets, "Delete", recursive), where, ...UNDO.deleted }
      : { kind: "move", ...filesNamed(targets, "Move", false), where, ...UNDO.moveBack };
  }
  const phrase = CATEGORY_PHRASES[findings[0]?.category];
  return { kind: "run_command", what: phrase ? `Run a command that ${phrase}` : "Run a command", where: cwd ?? "Unknown working folder", ...UNDO.command };
}

// ---- the effect ----------------------------------------------------------

// The effect of one call as effectView shows it, or null for a tool with no
// builder and no effect of its own.
// detail: the tool's approval detail; its `effect` (a feature's) is used,
// and a built-in tool's detail may add a `count` it measured.
// shellTool(name): whether the tool runs a local shell command.
// risk, shell, workspace, location: as for the approval decision.
export function buildApprovalEffect(tool, { detail = null, shellTool = (name) => name === "run_shell", risk, shell, workspace, location } = {}) {
  if (!tool || typeof tool.name !== "string") return null;
  const own = detail?.effect && typeof detail.effect === "object" ? detail.effect : null;
  let effect = null;
  try {
    if (own?.kind) effect = own;
    else if (Object.hasOwn(FILE_TOOL_EFFECTS, tool.name)) effect = FILE_TOOL_EFFECTS[tool.name](tool.args ?? {}, workspace);
    else if (shellTool(tool.name)) effect = shellEffect(tool, { risk, shell, workspace, location });
  } catch { effect = null; }
  // A count the tool measured (a folder's entries) replaces the builder's.
  if (effect && own && !own.kind && Number.isSafeInteger(own.count) && own.count > 0) {
    effect = { ...effect, what: `${effect.what} (${plural(own.count, "item")})`, count: own.count };
  }
  return effectView(effect);
}

const CALL_LINE = hostLine(/\s*[\w.-]+\s*\(/);

// The model's explanation for a round of calls: the prose of its reply,
// without the lines that are calls (gizmo: NAME({...}) in the text
// protocol, or edith: and tool:, which the parser also reads), as one
// line. It travels as the approval's `reason`, apart from the effect.
export function modelReason(text) {
  if (typeof text !== "string" || !text.trim()) return "";
  const prose = text.split(/\r?\n/).filter((line) => !CALL_LINE.test(line.trimStart())).join("\n").trim();
  const paragraphs = prose.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
  return plainLine(paragraphs.at(-1) ?? "", 400);
}
