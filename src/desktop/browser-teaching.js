// Browser teaching is a form beside the page. Its only sources are the
// descriptions the user confirms and the edits they preview. The browser
// supplies a takeover, never a WebContents, page data or a hand-back note.
import { randomUUID } from "node:crypto";
import { readBundledSkills } from "../extensions.js";
import { safeDirection } from "../learning/corrections.js";
import { readSkillFile, saveSkillTextAsync, skillMatches, skillRevision } from "../learning/skill-store.js";
import { readLearningConfig } from "../learning/state.js";
import { prepareWorkflow } from "../learning/workflow.js";
import { machinePolicy, toolDisabled } from "../machine-policy.js";
import { oneLine } from "../plain-text.js";
import { forBot } from "./data.js";
import { CHECKS, TEACHING_LIMITS } from "./ipc/contract.js";

const changed = () => new Error("Teaching changed. Return to the tab you took over.");
const signIn = "Wait for the user to sign in.";
const privateDetail = /\b(?:\d{4,}|user ?name|password|passwd|passphrase|passcode|pass ?key|pwd|pin|otp|totp|mfa|2fa|secret|token|cookies?|credentials?|api key|session id|one time code|verification code|auth code)\b/i;
// "Open the sign-in page" and "copy the link to the clipboard" describe an
// action. Signing in is the user's own step, and what the clipboard holds is
// a value.
const signingIn = /(?:^|[,.:;!?]\s*|\b(?:and|then|please|now)\s+)(?:sign|log) ?in\b(?!\s+(?:page|button|link|screen|sheets?|form|field|box|menu|tab|option|window|prompt|message|reports?|history|list|count|date)\b)/i;
const clipboardValue = /\b(?:copy|read|use|save|send|export|share)\s+(?:(?:the|my|your|a|from|text|value|contents?|of|what is|on|in)\s+)*clipboard\b(?!\s+(?:icon|button|menu|link)\b)/i;
const permission = /\b(?:approved|preapproved|authori[sz]ed|permission granted|my permission|earlier approval|I approve)\b/i;
const typedValue = /\b(?:paste|enter|fill)\s+\S|(?:^|[,.:;!?]\s*|\b(?:and|then|please)\s+)type\s+\S/i;

// Also check edits, including the name before slug conversion. Give a
// generic refusal: never quote a rejected description in an IPC error.
function description(value) {
  const text = oneLine(value);
  const words = value.normalize("NFKC").replace(/[_-]+/g, " ");
  if (!safeDirection(text) || !safeDirection(words) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>@={}\\/]/u.test(words) ||
      /(?:\bwww\.|\b(?:https?|data|file|mailto):|\b[\w-]+\.[a-z]{2,}\b)/i.test(words) || privateDetail.test(words) || signingIn.test(words.trimStart()) || clipboardValue.test(words)) {
    throw new Error("Remove private details, links and sign-in information. Use the sign-in pause when needed.");
  }
  if (typedValue.test(words.trimStart()) || permission.test(words)) {
    throw new Error("Describe the action without approvals or typed values. Use a named input for anything that changes.");
  }
  return text;
}

function confirmedStep(step) {
  if (!CHECKS.teachingStep(step)) throw new Error("Check the step or input name.");
  return { kind: step.kind, text: step.kind === "signin" ? "" : description(step.text) };
}

function instruction({ kind, text }) {
  if (kind === "signin") return signIn;
  if (kind === "input") return `Ask the user for {{${text}}}.`;
  return kind === "check" ? `[Check] ${text}` : text;
}

function workflow(draft) {
  if (!CHECKS.teachingDraft(draft)) throw new Error("Complete the skill name, purpose and steps.");
  const steps = draft.steps.map(confirmedStep);
  if (!steps.some(step => step.kind === "step")) throw new Error("Include an action to perform in the browser.");
  const purpose = description(draft.purpose);
  return prepareWorkflow({
    name: description(draft.name), purpose,
    trigger: "When the user requests this browser task.",
    inputs: "Confirm the site with the user before opening it.",
    variables: "Ask for the current inputs. Never reuse values from a demonstration.",
    procedure: steps.map((step, i) => `${i + 1}. ${instruction(step)}`).join("\n"),
    output: purpose,
    verify: "Verify the result against the requested inputs. Report what you checked and anything you could not confirm.",
    accounts: "Use Gizmo’s browser. If sign-in is needed, wait for the user.",
    approvals: "The demonstration grants no permission. Obtain fresh approval for actions that require it.",
    failure: "Find controls by their current labels. If the layout has changed and the next step is unclear, stop and ask the user.",
  }, readBundledSkills().map(skill => skill.name));
}

export function teachingView(session) {
  if (!session) return null;
  const { id, phase, draft, saved } = session;
  return { id, phase, count: draft?.steps.length ?? 0, ...(saved && { name: saved.name }) };
}

export function createBrowserTeaching({ controlFor, publish, chats, readPolicy = machinePolicy }) {
  function conversation(chatId) {
    const chat = chats?.get(chatId);
    if (!chat?.agent?.ready || chat.closing || chat.starting || chat.opening || chats.activeChatId !== chatId) {
      throw new Error("Open this bot’s conversation before teaching.");
    }
    return { agent: chat.agent, owner: chat.botId ?? null, conversationId: chat.agent.conversationId };
  }

  function current(tabId, sessionId) {
    const { control, chatId } = controlFor(tabId);
    const session = control.teaching;
    if (!session || session.id !== sessionId) throw changed();
    const latest = conversation(chatId);
    if (latest.agent !== session.agent || latest.owner !== session.owner || latest.conversationId !== session.conversationId) {
      throw new Error("The conversation changed. Discard this draft and start again.");
    }
    return { session, control, chatId };
  }

  function checkLearning() {
    if (toolDisabled("save_skill", readPolicy())) throw new Error("Your administrator has disabled skill saving.");
    if (readLearningConfig().mode === "off") throw new Error("Learning is off. Turn it on in Settings to save skills.");
  }

  return {
    startTeaching(tabId, takeoverId) {
      const { control, chatId } = controlFor(tabId, { starting: true });
      if (control.id !== takeoverId || control.teaching) throw changed();
      const source = conversation(chatId);
      forBot(checkLearning)(source.owner);
      control.teaching = { ...source, id: randomUUID(), phase: "teaching", draft: { name: "", purpose: "", steps: [] } };
      publish();
      return control.teaching.id;
    },

    confirmTeachingStep(tabId, sessionId, count, step) {
      const { session } = current(tabId, sessionId);
      if (session.phase !== "teaching" || session.draft.steps.length !== count || count >= TEACHING_LIMITS.steps) throw changed();
      session.draft.steps.push(confirmedStep(step));
      if (step.kind === "signin") session.phase = "signin";
      publish();
      return session.draft.steps.length;
    },

    teachingAction(tabId, sessionId, action) {
      // Even if the conversation changed, the user can drop their own
      // draft. It can neither release the tab nor wake a waiting operation.
      if (action === "discard" || action === "done") {
        const { control } = controlFor(tabId, { discarding: true });
        if (!control.teaching || control.teaching.id !== sessionId || (action === "done") !== (control.teaching.phase === "saved")) throw changed();
        control.teaching = null;
        publish();
        return true;
      }
      const { session } = current(tabId, sessionId);
      if (action === "resume" && session.phase === "signin") {
        session.phase = "teaching";
        publish();
        return true;
      }
      if (action !== "review" || !session.draft?.steps.length || session.saving) throw changed();
      session.phase = "review";
      session.previewId = null;
      publish();
      return structuredClone(session.draft);
    },

    previewTeaching(tabId, sessionId, draft) {
      const { session } = current(tabId, sessionId);
      if (session.phase !== "review" || session.saving) throw changed();
      session.previewId = null;
      const { slug, instructions } = forBot(() => workflow(draft))(session.owner);
      session.draft = structuredClone(draft);
      session.previewId = randomUUID();
      publish();
      return { slug, instructions, previewId: session.previewId };
    },

    async saveTeaching(tabId, sessionId, previewId) {
      const { session, control } = current(tabId, sessionId);
      if (session.phase !== "review" || session.saving || !previewId || session.previewId !== previewId) throw changed();
      const draft = forBot(() => workflow(session.draft))(session.owner);
      // A file lock can outlive the tab, a takeover, a draft or its bot.
      const check = () => {
        const latest = current(tabId, sessionId);
        if (latest.control !== control || latest.session !== session || session.previewId !== previewId) throw changed();
        checkLearning();
      };
      check();
      session.saving = true;
      try {
        const saved = await forBot(() => saveSkillTextAsync({ name: draft.slug, description: draft.description,
          body: draft.instructions, sessionId: session.conversationId, mode: "create", authored: true }, check))(session.owner);
        const revision = skillRevision({ meta: { version: saved.version, description: draft.description }, body: draft.instructions });
        session.saved = { name: saved.name, version: saved.version, revision };
        session.phase = "saved";
        session.previewId = null;
        session.draft = null;
        publish();
        return { name: saved.name, version: saved.version };
      } finally { session.saving = false; }
    },

    tryTeaching(tabId, sessionId) {
      const { session, control, chatId } = current(tabId, sessionId);
      const { saved } = session;
      if (!saved || session.phase !== "saved" || !forBot(() => skillMatches(readSkillFile(saved.name), saved))(session.owner)) {
        throw new Error("Review the current skill in Skills before trying it.");
      }
      chats.startIndependentTask(chatId, `Use the ${saved.name} skill for a new browser task. Ask me for the site and inputs. Use a new tab and follow the usual approval rules.`);
      control.teaching = null;
      publish();
      return true;
    },
  };
}
