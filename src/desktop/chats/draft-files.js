// The host owns the copies across renderer reloads. A snapshot offers
// only files no request is using, never their paths or contents.
import { MAX_ATTACHMENTS, unstageAttachment } from "../../attachments.js";

export const stagedView = ({ id, name, kind, size }) => ({ id, name, kind, size });

export function createDraftFiles(chat, notify) {
  const { staged } = chat;
  const claimed = new Set();
  const pending = new Set();
  let serial = 0, lastSnapshot = 0;

  function snapshot() {
    lastSnapshot = serial;
    return {
      stagedAttachments: [...staged.values()].filter(file => !claimed.has(file.id)).map(stagedView),
      attachmentRequests: [...pending],
    };
  }

  // The original window gets its IPC response. Only a window that took
  // a snapshot during this request needs the later result as an event.
  function begin() {
    const request = ++serial;
    pending.add(request);
    return request;
  }

  function finish(request, files) {
    pending.delete(request);
    if (request <= lastSnapshot) notify({ type: "attachment-result", request, attachments: files.map(stagedView) });
  }

  async function copy(load) {
    const request = begin();
    chat.copying++;
    let files = [];
    try {
      files = await load();
      return files;
    } finally {
      chat.copying--;
      finish(request, files);
    }
  }

  // Reserve before the first await. A queue write and a direct send must
  // not take the same file, and both still count against capacity until
  // acceptance. Releasing a refusal leaves the copies in their old order.
  function reserve(ids) {
    if (!Array.isArray(ids) || ids.length > MAX_ATTACHMENTS || new Set(ids).size !== ids.length ||
        ids.some(id => !staged.has(id) || claimed.has(id))) {
      throw new Error("An attachment is no longer available. Attach it again.");
    }
    if (!ids.length) return null;
    const request = begin();
    const files = ids.map(id => staged.get(id));
    for (const file of files) claimed.add(file.id);
    function settle(accepted) {
      if (!pending.has(request)) return;
      for (const file of files) {
        claimed.delete(file.id);
        if (accepted) staged.delete(file.id);
      }
      finish(request, accepted ? [] : files);
    }
    return { files, accept: () => settle(true), release: () => settle(false) };
  }

  return { snapshot, copy, reserve, remove: id => !claimed.has(id) && unstageAttachment(staged, id) };
}
