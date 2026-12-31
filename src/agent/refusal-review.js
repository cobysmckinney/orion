// A new message from the user reopens the questions they answered with no.
//
// Within one message a refusal is final: the same action, another edit of
// the same file, a subagent or a reworded command cannot ask again. The next
// message the user sends is new direction, whatever its words or language,
// so a refused action may ask once more. It always asks: reopening grants
// nothing, and a second no holds until the message after that
// (src/agent/tool-dispatch.js). Automatic continuations, unattended runs and
// a pause are not messages from the user.
//
// Knowledge is stricter. A declined memory, notebook entry or skill stays
// declined until the user asks for that save, because "just answer the
// question" would otherwise bring the same card back.
import { TASK_PAUSE_TEXT } from "../message-input.js";
import { isPlanRequest } from "./plan-controls.js";

const chatOnly = /\b(?:(?:in|to|for|as) (?:this |the |your )?(?:chat|answer|response|reply|message)|(?:answer|reply|respond|message|note|summary)(?: only)? (?:here|below)|chat only)\b/;
const negative = /\b(?:no|not|never|don't|skip|cancel|without|avoid|instead)\b/;
const again = /^(?:retry|try(?: (?:it|that|this))? again|ask (?:me )?again|reconsider|i changed my mind|(?:go ahead and )?do (?:it|that)(?: now)?|go ahead)$/;

// Only carrying on says nothing about a refused action.
const carryOn = /^(?:(?:please|now|ok(?:ay)?|yes)[, ]+)*(?:continue|carry on|keep going|go on|resume|proceed)(?:[, ]+(?:please|now))?[.! ]*$/i;

// Which declined save a message asks for: a test for the proposal, or null.
function requestedSave(text) {
  const value = text.trim().toLowerCase().replaceAll("’", "'").replace(/[ \t]+/g, " ");
  if (value.length > 512 || negative.test(value) || chatOnly.test(value)) return null;
  const request = value.replace(/[.!? ]+$/, "").replace(/,? please$/, "").replace(/^(?:yes|ok(?:ay)?)[, ]+/, "")
    .replace(/^(?:can|will|could|would) you (?:please )?/, "").replace(/^please[, ]+/, "");
  if (again.test(request)) return () => true;
  const saving = /^(?:actually[, ]+)?(?:please )?(?:go ahead and )?(?:remember|save|store|record) (?:that|this|the) (preference|memory|notebook entry|notebook change)$/.exec(request);
  if (saving) return tool => tool.name === (saving[1].startsWith("notebook") ? "bot_notebook" : "memory_save");
  const retry = /^(?:try (.+) again|(?:retry|reconsider|ask (?:me )?again about|go ahead with|i now (?:want|allow)|i approve|i authorize|you (?:may|can) now) (.+))$/.exec(request);
  if (!retry) return null;
  const what = (retry[1] ?? retry[2]).replace(/^(?:the|that|this|same) /, "")
    .replace(/^(?:(?:previously|last|just) )?(?:denied|refused|declined|rejected) /, "")
    .replace(/ (?:now that|since|because) (?:approval|permission|access) (?:is|was|has been) (?:available|granted|restored)$/, "");
  if (/^(?:it|this|that|(?:same )?(?:action|operation|request))$/.test(what)) return () => true;
  const save = /^(?:save|saving)(?: (?:the |this |that )?(?:skill )?([\w-]+))?$/.exec(what);
  if (!save) return null;
  const name = save[1];
  return tool => tool.name === "save_skill" && (!name || name === "skill" || tool.args?.name === name);
}

// What a message from the user reopens, or null: the keys of every action
// refused before it, and the declined save it asks for, if any.
export function reconsideration(evidence, text) {
  if (!evidence.denials.size || isPlanRequest(text) || carryOn.test(text.trim()) || text.split("\n\n").includes(TASK_PAUSE_TEXT)) return null;
  const last = evidence.refusedProposal();
  const matches = last.size ? requestedSave(text) : null;
  return { keys: new Set(evidence.denials), knowledge: matches ? { keys: last, matches } : null };
}
