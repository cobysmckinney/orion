// Local review notes belong to a single artifact in a saved conversation.
// The renderer gets plain text and a stale flag, never the file stamp.
export const REVIEW_LIMITS = Object.freeze({ notes: 50, section: 500, comment: 1500 });
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const text = (value, max) => typeof value === 'string' && value.length <= max && !!value.trim();

export function savedReviewNotes(value) {
  if (!Array.isArray(value)) return [];
  const notes = new Map();
  for (const item of value.slice(0, REVIEW_LIMITS.notes)) {
    if (!item || typeof item !== 'object') continue;
    const { id, botId, conversationId, version, updatedAt, identity, revision, section, comment, resolved } = item;
    if (typeof id !== 'string' || !uuid.test(id) || notes.has(id) ||
        !(botId === null || (typeof botId === 'string' && /^[0-9a-f]{8}$/.test(botId))) || !text(conversationId, 160) ||
        !Number.isSafeInteger(version) || version < 1 || !Number.isSafeInteger(updatedAt) || updatedAt < 0 ||
        typeof identity !== 'string' || !/^(?:-?\d{1,24}\/){4}-?\d{1,24}$/.test(identity) ||
        typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision) ||
        !text(section, REVIEW_LIMITS.section) || !text(comment, REVIEW_LIMITS.comment) || typeof resolved !== 'boolean') continue;
    notes.set(id, { id, botId, conversationId, version, updatedAt, identity, revision, section, comment, resolved });
  }
  return [...notes.values()];
}
