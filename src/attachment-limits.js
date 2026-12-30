// The composer checks clipboard metadata before reading. The host checks
// the actual bytes and its own staged files, regardless of the caller.
export const MAX_ATTACHMENT_BYTES = 25_000_000;
export const MAX_ATTACHMENTS = 10;

export function assertAttachmentRoom(occupied, count) {
  if (occupied + count <= MAX_ATTACHMENTS) return;
  throw new Error(`At most ${MAX_ATTACHMENTS} attachments per message.${occupied ? ` ${occupied} ${occupied === 1 ? "is" : "are"} attached already.` : ""}`);
}

export function assertPastedSize(size) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Attachments must be 1 byte to ${MAX_ATTACHMENT_BYTES / 1_000_000} MB.`);
  }
}
