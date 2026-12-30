// What a page's search box keeps: the items whose text holds every word typed,
// in any order and any case. fields(item) gives the strings searched; anything
// else it returns is skipped.
export function searchWords(query) {
  return typeof query === 'string' ? query.toLowerCase().split(/\s+/).filter(Boolean) : [];
}

export function filterByWords(items, query, fields) {
  const list = Array.isArray(items) ? items : [];
  const words = searchWords(query);
  if (!words.length) return list;
  return list.filter(item => {
    const haystack = fields(item).filter(value => typeof value === 'string').join('\n').toLowerCase();
    return words.every(word => haystack.includes(word));
  });
}

// A list filter's value as it applies: '' (everything) once the value is no
// longer among the choices offered, so a filter the user can no longer see
// or change never hides the list.
export function offeredFilter(value, choices) {
  return value && Array.isArray(choices) && choices.includes(value) ? value : '';
}

// The same file id, skill name or conversation id may occur in several
// libraries. Never carry expansion state or an open action between owners.
export function historyKey(row) {
  // A live chat can start a different conversation between refreshes.
  // Keep a saved preview with its session even when its chat closes.
  const source = row.type === 'chat' ? row.sessionId ?? row.chatId : row.reportId ?? row.jobId ?? row.chatId ?? row.sessionId;
  return JSON.stringify([row.owner, row.type, source,
    row.artifactId ?? row.fileId ?? row.outputId ?? row.attachmentId ?? row.name, row.inChat && row.at]);
}

// /new can reuse both the chat id and 'a1'. An unopened chat instead
// names its restore session. A mismatch must fall back to the checked save.
export function historyChat(row, list, main) {
  return row.chatId && list.find(chat => chat.id === row.chatId && (chat.botId ?? main) === row.owner &&
    (chat.conversationId ? chat.conversationId === row.conversationId : chat.sessionId && chat.sessionId === row.sessionId));
}

// The Files panel usually falls back to showing the latest document if
// a selection has dropped off the list. A search hit must never do that.
export function historyArtifact(chat, row) {
  return chat?.artifacts.find(file => file.id === row.artifactId && file.version === row.version &&
    (!file.updatedAt || file.updatedAt === row.at));
}
