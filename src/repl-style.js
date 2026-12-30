import { stripVTControlCharacters } from "node:util";
import { COMMAND_DETAILS } from "./agent/command-catalog.js";
import { toolStepLabel } from "./tool-presentation.js";

// The command list lives in the agent command catalog.
const REPL_COMMANDS = COMMAND_DETAILS.map(({ command }) => command);

export function commandSuggestions(line) {
  if (!line.startsWith("/")) return [];
  return COMMAND_DETAILS.filter(({ command }) => command.startsWith(line));
}

export function completeCommand(line) {
  if (!line.startsWith("/")) return [[], line];
  return [REPL_COMMANDS.filter((command) => command.startsWith(line)), line];
}

function cleanLine(value) {
  return stripVTControlCharacters(String(value)).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

// Status must occupy one physical terminal row. Wide Unicode characters are
// conservatively counted as two cells; combining marks consume none.
export function compactLine(value, width = 80, { preserveSpacing = false } = {}) {
  const clean = cleanLine(value);
  const text = preserveSpacing ? clean : clean.replace(/\s+/g, " ").trim();
  const limit = Math.max(1, width);
  let cells = 0;
  let result = "";
  for (const character of text) {
    const size = /\p{Mark}/u.test(character) ? 0 : character.codePointAt(0) >= 0x1100 ? 2 : 1;
    if (cells + size > limit - 1) return result + "…";
    result += character;
    cells += size;
  }
  return result;
}

export function elapsedLabel(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

// A step's label and target ("Reading · notes.md"). The labels live with
// their tools: core ones in src/tool-presentation.js, a feature's in its
// `present` hook. Typed text, clipboard contents and whole shell commands
// are never echoed.
export function describeTool(tool) {
  const { label, target } = toolStepLabel(tool);
  return target ? `${label} · ${compactLine(target, 65)}` : label;
}

// Both terminals show the same banner. Ink fits it to the window itself.
export function welcomeBanner({ model, workspace, toolMode, skillCount }) {
  return {
    heading: "G I Z M O",
    modelLine: cleanLine(`${model || "Choose a model in /settings"} · ${toolMode} tools`),
    workspace: cleanLine(workspace),
    question: "What would you like to get done?",
    skillCount,
  };
}

export function welcomeLines(meta, width = 80) {
  const { heading, modelLine, workspace, question, skillCount } = welcomeBanner(meta);
  return [
    heading,
    "",
    compactLine(modelLine, width),
    compactLine(workspace, width, { preserveSpacing: true }),
    "",
    question,
    compactLine(`/skills  ${skillCount} workflows    /resume  continue work    /help  commands`, width),
    "Type / for commands · Ctrl+C stops work",
  ];
}
