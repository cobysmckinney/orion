// Shared by the browser tool and the panel, without the bookmark store.
const wordsOf = query => String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);

// Words can come from different fields of the same bookmark.
function matchesWords(bookmark, words) {
  const text = [bookmark.title, bookmark.url, bookmark.note, bookmark.folder].join("\n").toLowerCase();
  return words.every(word => text.includes(word));
}

export function bookmarkMatches(bookmark, query) {
  return matchesWords(bookmark, wordsOf(query));
}

export function filterBookmarks(bookmarks, query) {
  const words = wordsOf(query);
  return words.length ? bookmarks.filter(bookmark => matchesWords(bookmark, words)) : bookmarks;
}
