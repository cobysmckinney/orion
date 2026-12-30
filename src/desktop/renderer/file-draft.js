import { reviewDraftProblem } from './workspace-view.js';
import { MAIN_BOT_IDENTITY } from '../../bot-mentions.js';
import { mergeAttachments } from './composer-input.js';

// History replaces the composer while it's open. Merge into the saved
// draft without generating any prompt, changing the text or sending it.
export async function addHistoryAttachment({ chatId, row, choose, current }, { api, state, savedDraft, saveDraft }) {
  const initial = state();
  const conversation = initial.chats[chatId]?.conversation;
  const conversationId = initial.list.find(item => item.id === chatId)?.conversationId;
  function check() {
    const { chats, list, selectedChatId } = state();
    const chat = chats[chatId], summary = list.find(item => item.id === chatId);
    if (!current() || selectedChatId !== chatId || !chat || !summary || chat.conversation !== conversation ||
        summary.conversationId !== conversationId || (summary.botId ?? MAIN_BOT_IDENTITY.id) !== row.owner) {
      throw new Error('The conversation changed. Choose the file again.');
    }
    if (!chat.hydrated || !summary.ready || chat.busy || chat.prompt || chat.restoreInput || summary.background || summary.workspaceMismatch) {
      throw new Error('Return to the chat and finish the current request first.');
    }
  }
  check();
  const file = await api.stageHistoryAttachment(chatId, row.sessionId, row.attachmentId, choose);
  if (!file) return file;
  try {
    check();
    const draft = savedDraft(chatId);
    saveDraft(chatId, { ...draft, attachments: mergeAttachments(draft?.attachments ?? [], [file]) });
    return true;
  } catch (error) {
    await api.chats.removeAttachment(chatId, file.id).catch(() => {});
    throw error;
  }
}

// Names stay in the attachment chips. A file name or a pasted heading can
// contain an @handle and must never invite a second bot into this chat.
export const SECTION_LIMIT = 2000;
const quoted = text => text.split(/\r\n?|\n|\u2028|\u2029/).map(line => '> ' + line).join('\n');
const newFile = 'Save it under a new, unused name. Leave the original, the attached copy and all existing files unchanged.';

export function filePrompt(action, section = '', kind) {
  if (kind === 'xlsx') {
    if (action === 'suggest') return 'Review the attached Excel workbook and suggest edits. Inspect formulas and their stored results. ' +
      'Flag missing or potentially outdated results. Do not change the workbook or create a file.';
    if (action === 'export') return 'Export a values-only .xlsx copy of the attached workbook. Use the stored cell values, including cached formula results. ' +
      'Keep numeric zero as a number and identifiers with leading zeros as text. Leave missing formula results blank and list those cells. ' +
      'Do not guess or recalculate. Omit formulas, charts and original formatting. If you cannot read all the cells, stop and explain what is missing. ' +
      newFile + ' Check the exported values against the source and report any differences.';
    if (action === 'revise') throw new Error('Choose whether to review edits or export a values-only workbook.');
  }
  switch (action) {
    case 'ask': return 'I have a question about the attached file.\n\n';
    case 'summarize': return 'Summarize the attached file, including the main points and any next steps. Leave the file unchanged.';
    case 'explain': {
      const quote = section.trim();
      if (!quote || section.length > SECTION_LIMIT) throw new Error('Enter a short passage or section to explain.');
      return 'Explain this part of the attached file in plain language. Leave the file unchanged.\n\n' + quoted(quote);
    }
    case 'suggest': return 'Suggest specific improvements to the attached file and explain why they would help. Leave the file unchanged.';
    case 'revise': return 'Create a revised version of the attached file in the same format. ' + newFile;
    case 'compare': return 'Compare the two attached files. Highlight important differences, additions and omissions. Leave both files unchanged.';
    default: throw new Error('Choose a file action.');
  }
}

function reviewPrompt(review, { version, kind }, action) {
  if (!review?.key || !review.notes?.length || review.notes.some(note => note.stale || note.resolved || note.version !== version)) {
    throw new Error('Select open notes from this version.');
  }
  const edits = review.notes.map(note => quoted(`${note.section} — ${note.comment}`)).join('\n');
  let text;
  if (kind === 'xlsx' && ['suggest', 'export'].includes(action)) {
    const request = action === 'suggest' ? 'Consider these notes' : 'Apply only these edits to the values-only copy';
    text = `${filePrompt(action, '', kind)}\n\n${request} for version ${version}.\n${edits}`;
  } else if (kind !== 'xlsx' && action === 'review') {
    text = `Create a revised version of the attached file from version ${version}. Make only these changes.\n\n${edits}\n\n${newFile}`;
  } else throw new Error('Choose a review action for this file.');
  if (text.length > 50_000) throw new Error('Select fewer notes to fit in one message.');
  return text;
}

// Check again after the native picker or a slow copy. A draft typed while
// waiting, a new conversation in the same chat, and another file in the
// same panel must all win over this request.
export async function prepareFileDraft({ chatId, conversationId, artifact, action, section, review, current },
  { api, state, savedDraft, input, compose }) {
  const { id, version, updatedAt } = artifact;
  const text = review ? reviewPrompt(review, artifact, action) : filePrompt(action, section, artifact.kind);
  function check() {
    const { chats, list, selectedChatId } = state();
    const chat = chats[chatId];
    const summary = list.find(item => item.id === chatId);
    const file = chat?.artifacts.find(item => item.id === id);
    if (!current() || selectedChatId !== chatId || !conversationId || summary?.conversationId !== conversationId ||
        !file || file.version !== version || file.updatedAt !== updatedAt || file.kind !== artifact.kind) {
      throw new Error('The file or chat changed. Choose the file again.');
    }
    if (!chat.hydrated || !summary.ready) throw new Error('Wait for this conversation to open.');
    const draft = savedDraft(chatId);
    const problem = reviewDraftProblem(chat, summary, draft, 'asking about a file');
    if (problem) throw new Error(problem);
    const field = input();
    if (field?.readOnly || field?.disabled || field?.value || draft?.text || draft?.quote || chat.failedSends?.length) {
      throw new Error('Finish your current message before asking about a file.');
    }
  }
  check();
  const selection = review ? [{ key: review.key, ids: review.notes.map(note => note.id) }] : [];
  const attachments = await api.artifacts.stage(chatId, conversationId, id, version, updatedAt, action === 'compare', ...selection);
  if (!attachments.length) return false;
  try {
    check();
    compose(text, { chatId, attachments, append: true });
    return true;
  } catch (error) {
    await Promise.allSettled(attachments.map(file => api.chats.removeAttachment(chatId, file.id)));
    throw error;
  }
}
