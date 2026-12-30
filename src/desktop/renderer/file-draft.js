import { reviewDraftProblem } from './workspace-view.js';

// Names stay in the attachment chips. A file name or a pasted heading can
// contain an @handle and must never invite a second bot into this chat.
export const SECTION_LIMIT = 2000;
export function filePrompt(action, section = '') {
  switch (action) {
    case 'ask': return 'I have a question about the attached file.\n\n';
    case 'summarize': return 'Summarize the attached file, including the main points and any next steps. Leave the file unchanged.';
    case 'explain': {
      const quote = section.trim();
      if (!quote || section.length > SECTION_LIMIT) throw new Error('Enter a short passage or section to explain.');
      return 'Explain this part of the attached file in plain language. Leave the file unchanged.\n\n' +
        quote.split(/\r\n?|\n|\u2028|\u2029/).map(line => '> ' + line).join('\n');
    }
    case 'suggest': return 'Suggest specific improvements to the attached file and explain why they would help. Leave the file unchanged.';
    case 'revise': return 'Create a revised version of the attached file in the same format. Save it under a new, unused name. Leave the original, the attached copy and all existing files unchanged.';
    case 'compare': return 'Compare the two attached files. Highlight important differences, additions and omissions. Leave both files unchanged.';
    default: throw new Error('Choose a file action.');
  }
}

// Check again after the native picker or a slow copy. A draft typed while
// waiting, a new conversation in the same chat, and another file in the
// same panel must all win over this request.
export async function prepareFileDraft({ chatId, conversationId, artifact, action, section, current },
  { api, state, savedDraft, input, compose }) {
  const text = filePrompt(action, section);
  const { id, version, updatedAt } = artifact;
  function check() {
    const { chats, list, selectedChatId } = state();
    const chat = chats[chatId];
    const summary = list.find(item => item.id === chatId);
    const file = chat?.artifacts.find(item => item.id === id);
    if (!current() || selectedChatId !== chatId || !conversationId || summary?.conversationId !== conversationId ||
        !file || file.version !== version || file.updatedAt !== updatedAt) {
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
  const attachments = await api.artifacts.stage(chatId, conversationId, id, version, updatedAt, action === 'compare');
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
