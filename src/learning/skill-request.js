// The user's open request for a skill. "Make a skill for this" can take a few
// messages: Gizmo asks a question, the user answers in any words ("No, the
// shift lead approves"), or declines a draft and says what to change. The
// request stays open meanwhile, so an answer is not taken for a refusal. It
// only lets a draft reach the user, who approves its full text or not.
//   ctx.skillRequest: null, or { declined, revising }
//     declined   a draft was turned down: nothing more until the user writes
//     revising   their next message can say what to change, and only that one
import { noLearning, privacyWords, saveWithdrawn } from "./retention.js";
import { requestsNewSkill, withoutSkillRequest } from "./corrections.js";
import { takesBack } from "./save-request.js";

const refused = /\b(?:(?:do not|don['’]?t|never) (?:(?:want|need) (?:to )?)?(?:(?:make|create|write|save|add|build|keep) )?|(?:forget|cancel|drop|scrap|skip|discard|stop) (?:about )?|no (?:need for )?)(?:(?:an?|the|this|that|any|another|more|new) )*skills?(?=\s*(?:$|[.!?,;:]| (?:yet|now|for|any ?more|after all|until|please|then|and|but|or|is|needed)\b))/i;
// "Don't save the attachments to Downloads" is a step of the procedure.
const step = /\b(?:do not|don['’]?t|never) (?:save|store|keep|record) (?:the|an?|any) (?!(?:\w+ )?(?:skills?|drafts?|procedures?|workflows?|versions?|steps?|preferences?|memor(?:y|ies)|notes?|details?|information|data|content|conversation|chat|requests?|instructions?|answers?|facts?)\b)\w+/gi;

function withheld(text) {
  // The request's own words describe the skill ("one that never stores a password").
  const words = privacyWords(withoutSkillRequest(text)).replace(step, " ");
  if (refused.test(words) || noLearning(words) || saveWithdrawn(text, true)) return true;
  // A bare "No" answers a question as often as it refuses one. The user
  // still decides about the draft.
  return !/^\W*(?:no|nope)\W*$/i.test(text) && takesBack(text, requestsNewSkill);
}

// The request after the user's next message.
export function followSkillRequest(open, text) {
  if (!text?.trim()) return open;
  if (withheld(text)) return null;
  if (requestsNewSkill(text)) return {};
  if (open?.declined) return { revising: true };
  return open?.revising ? null : open;
}

// The /author-skill name a save must have, or "" for an ordinary one. The
// interview's own skill can always be saved; another only if it was asked for.
export function authoredSkillName(ctx, args) {
  return ctx.skillRequest && args?.name !== ctx.skillAuthoringName ? "" : ctx.skillAuthoringName;
}
