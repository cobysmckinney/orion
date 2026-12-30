// The user reviews the exact public pages and the original file in main.
// Neither the renderer nor the model can supply a path, a ledger or a URL.
import { basename, extname, isAbsolute } from "node:path";
import { historyEntries } from "../agent/history-view.js";
import { comparisonSources, readComparison } from "../artifacts/comparison.js";
import { resolveTarget } from "../artifacts/create.js";
import { artifactKindOf } from "../artifacts/kinds.js";
import { cleanTitle } from "../artifacts/store.js";
import { containsSecret } from "../learning/redact.js";
import { replySummary } from "../reply-records.js";
import { readFileTool } from "../tools.js";
import { activeReply } from "./replies.js";
import { previewContext } from "./artifact-actions.js";

const stale = () => new Error("This comparison changed. Reopen the original answer or report.");
const checkLocation = (path, previous) => {
  let target;
  try { target = resolveTarget({ path, type: "html", overwrite: !!previous }); } catch { /* Refuse below. */ }
  if (!target || target.path !== path || target.named || target.replaces !== !!previous ||
      (previous && target.previous.revision !== previous.revision)) {
    throw new Error(previous ? "The original report changed or is missing. Your file was left alone."
      : "Choose a new HTML file in a writable folder. Existing files are left alone.");
  }
};

function review({ path, sources, previous }) {
  return {
    type: "question", message: previous ? "Refresh this comparison?" : "Save for later comparison?",
    detail: [
      "Use the built-in Compare sources procedure once with this bot. Its model will compare " +
        (previous ? "the saved claims" : "this answer") + " with fresh reads of these public pages.",
      sources.map((url, index) => (index + 1) + ". " + url).join("\n"),
      (previous ? "Replace the original report" : "Create a new report") + "\n" + path,
      "If a check fails, the report will show the gap and keep the last fully verified comparison.",
    ].join("\n\n"),
    buttons: ["Cancel", previous ? "Refresh report" : "Check and save"], cancelId: 0, defaultId: 0,
  };
}

export function createComparisonActions({ chats, displayed, lookup, choose, confirm }) {
  let pending = false;
  async function start(prepare) {
    if (pending) throw new Error("Finish reviewing the current comparison first.");
    pending = true;
    try {
      const request = await prepare();
      if (!request) return false;
      request.check();
      if (!await confirm(review(request))) return false;
      request.check();
      chats.runComparison(request);
      return true;
    } finally { pending = false; }
  }

  function save(chatId, replyId) {
    return start(async () => {
      const { agent, reply, chat, owner, state } = activeReply(chats, chatId, replyId);
      const { conversationId } = agent;
      const sources = comparisonSources(reply);
      if (!replySummary(reply).comparison || !sources || reply.comparisonOwner !== owner || state.botChat !== owner ||
          reply.comparisonConversationId !== conversationId || chats.busy(chatId) || chats.draining) throw stale();
      const matches = historyEntries(state.messages, { bridge: state.toolMode === "bridge", replies: [reply] })
        .filter(entry => entry.receipt?.id === reply.id && entry.role !== "SYSTEM");
      const answer = matches.length === 1 ? matches[0].text : null;
      if (!answer || answer.length > 16_000 || containsSecret(answer)) {
        throw new Error("Ask for a short research answer with public links and no private details first.");
      }
      const { canceled, filePath } = await choose();
      if (canceled) return null;
      const path = filePath && !extname(filePath) ? filePath + ".html" : filePath;
      if (!path || !isAbsolute(path) || path !== path.trim() || artifactKindOf(path) !== "html" || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(path)) {
        throw new Error("Choose a new file ending in .html.");
      }
      return { chatId, owner, conversationId, path, sources, answer, title: cleanTitle(basename(path, extname(path))),
        check(running = false) {
          const current = activeReply(chats, chatId, replyId, { shown: !running });
          if (current.chat !== chat || current.agent !== agent || agent.conversationId !== conversationId ||
              current.owner !== owner || current.state.botChat !== owner || current.reply !== reply ||
              (!running && (chats.busy(chatId) || chats.draining))) throw stale();
          checkLocation(path);
        } };
    });
  }

  function refresh(chatId, conversationId, id, version, updatedAt) {
    return start(() => {
      const { source, chat, unchanged } = previewContext({ chats, displayed, lookup }, chatId, conversationId, id, version, updatedAt);
      const { path, kind, title, comparison } = source.record;
      const owner = chat.botId ?? null;
      if (kind !== "html" || !comparison || comparison.owner !== owner || comparison.conversationId !== conversationId) throw stale();
      const check = (running = false) => {
        const record = unchanged(running);
        if (chat.agent.featureAction("currentBotId") !== owner || record.comparison?.revision !== comparison.revision ||
            record.comparison.owner !== owner || record.comparison.conversationId !== conversationId) throw stale();
        checkLocation(path, comparison);
      };
      check();
      const previous = readComparison(readFileTool({ path, max_lines: 1 }), comparison.revision);
      if (!previous) throw stale();
      return { chatId, owner, conversationId, path, title, sources: previous.sources, previous, revision: comparison.revision, check };
    });
  }
  return { save, refresh };
}
