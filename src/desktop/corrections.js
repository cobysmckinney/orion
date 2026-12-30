// The renderer can choose a destination and edit the proposed wording. It
// cannot choose a bot, a source-protected skill or an arbitrary memory to
// replace. Authority comes from the user's review, never a saved transcript.
import { correctionText, correctionTarget, relevantSkills, replyMessage, safeDirection } from "../learning/corrections.js";
import { readLearningConfig, checkSuggestionPolicy } from "../learning/state.js";
import { planSkillEdit, skillSource } from "../learning/skill-edit.js";
import { checkMemorySafety, safetyReasonText } from "../learning/safety.js";
import { readSkillFile, saveSkillTextAsync, undoReplySkill } from "../learning/skill-store.js";
import { rememberLearnedMemoryAsync } from "../learning/memory-undo.js";
import { saveMemoryAsync } from "../memory.js";
import { forBot, undoLearnedMemoryFromDesktop } from "./data.js";

function checkLearning() {
  if (readLearningConfig().mode === "off") throw new Error("Learning is off. Nothing was saved.");
}

function eligibleSkill(name) {
  try {
    const file = readSkillFile(name);
    if (!file || file.meta?.source) return null;
    const skill = skillSource(name);
    if (skill.text.length > 12000) return null;
    return skill;
  } catch { return null; }
}

export function correctionView({ reply, state, owner }) {
  if (reply.correction !== "offered" || readLearningConfig().mode === "off") return null;
  const text = correctionText(reply, state.messages);
  if (!text) return null;
  const target = correctionTarget(state.replyRecords, reply);
  const goal = target.id === reply.id && !reply.correctedAt ? "" : replyMessage(state.messages, target.sentAt);
  const names = relevantSkills(target);
  const skills = forBot(() => names.slice(0, 12).map(eligibleSkill).filter(Boolean))(owner);
  return { text, goal: safeDirection(goal) ? goal.slice(0, 180) : "", skills,
    protectedSkills: names.length > skills.length };
}

const exact = (object, keys) => object && typeof object === "object" && !Array.isArray(object) &&
  Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));

function validateEdit(kind, edit) {
  if (kind === "dismiss" && exact(edit, [])) return;
  if (kind === "memory" && exact(edit, ["text"]) && typeof edit.text === "string" && edit.text.trim() && edit.text.length <= 700) return;
  if (kind === "skill" && exact(edit, ["name", "version", "revision", "text"]) &&
    typeof edit.name === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(edit.name) && Number.isSafeInteger(edit.version) &&
    typeof edit.revision === "string" && /^[a-f0-9]{64}$/.test(edit.revision) && typeof edit.text === "string" && edit.text.length <= 12000) return;
  throw new Error("Review the proposed wording before saving.");
}

async function savePreference(id, text, conversationId, check) {
  const fields = { name: "preference-" + id, type: "preference", provenance: "user-explicit",
    description: text.replace(/\s+/g, " ").trim().slice(0, 100), content: text.trim() };
  const safety = checkMemorySafety(fields);
  if (!safety.ok) throw new Error("Can’t save this preference because " + safetyReasonText(safety.reasons) + ".");
  if (!safeDirection(text)) throw new Error("Remove private details and save only the general preference.");
  const saved = await saveMemoryAsync(fields, { reviewedRevision: null, learnedFrom: conversationId, checkBeforeSave: check });
  let version;
  try { version = await rememberLearnedMemoryAsync(saved); }
  catch { /* The save committed. Offer Forget on the Memory page. */ }
  return { name: saved.name, version, action: "created" };
}

export function correctionActions(lookup, readPolicy) {
  const saving = new Set();
  async function decide(chatId, id, kind, edit) {
    validateEdit(kind, edit);
    const current = lookup(chatId, id);
    const { agent, owner, reply } = current;
    if (reply.correction !== "offered" || saving.has(id)) throw new Error("This correction has already been reviewed.");
    if (kind === "dismiss") return { saved: false, recorded: agent.changeReply(id, { correction: "dismissed" }) };
    const view = correctionView(current);
    if (!view) throw new Error("This correction is no longer available for learning.");
    const conversationId = agent.conversationId;
    const check = () => {
      checkLearning();
      checkSuggestionPolicy({ kind, mode: "update" }, readPolicy?.());
      const latest = lookup(chatId, id);
      if (latest.agent !== agent || latest.owner !== owner || agent.conversationId !== conversationId ||
          latest.reply.correction !== "offered" || correctionText(latest.reply, latest.state.messages) !== view.text) {
        throw new Error("This conversation changed. Review the correction again.");
      }
    };
    check();
    saving.add(id);
    try {
      const saved = await forBot(async () => {
        if (kind === "memory") return savePreference(id, edit.text, conversationId, check);
        if (!view.skills.some(item => item.name === edit.name)) throw new Error("This skill is no longer eligible for corrections.");
        const plan = planSkillEdit(edit);
        return saveSkillTextAsync({ name: plan.name, body: plan.text, description: plan.description, mode: "update", authored: true, sessionId: conversationId,
          expected: { version: plan.version, revision: plan.revision, source: "" } }, check);
      })(owner);
      const learned = { ...saved, kind, status: "applied" };
      const recorded = agent.conversationId === conversationId && agent.changeReply(id, { correction: "saved", learned });
      return { saved: true, recorded, undoable: !!saved.version };
    } finally { saving.delete(id); }
  }

  async function undo(chatId, id, index, version) {
    const { agent, reply, owner } = lookup(chatId, id);
    const item = reply.actions[index];
    if (!item?.library || item.version !== version || item.undoneAt || saving.has(id)) throw new Error("This change is no longer available to undo.");
    saving.add(id);
    try {
      if (item.library === "memory") await forBot(undoLearnedMemoryFromDesktop)(owner, item.name, version);
      else await forBot(undoReplySkill)(owner, item.name, version, item.revision);
      agent.changeReply(id, { undone: item });
      return true;
    } finally { saving.delete(id); }
  }
  return { decide, undo };
}
