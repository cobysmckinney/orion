// Only the desktop user can turn a preview into an attachment. Keep the
// original paths, the picker result and all filesystem errors in main.
import { lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { discardStagedAttachments, MAX_ATTACHMENT_BYTES } from '../attachments.js';
import { stageDesktopAttachments } from './attachment-staging.js';
import { namesDataStream, sameFile } from '../paths.js';
import { SESSION_ID_PATTERN } from './ids.js';

const changed = () => new Error('The file or conversation changed. Reload the file before trying again.');

// A file edited in another app can have a new identity or contents even
// when its artifact version and byte count have not changed.
const inspect = path => lstat(path, { bigint: true }).catch(() => null);
const identity = info => info?.isFile() ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/') : null;

export async function artifactStamp(path) {
  return identity(await inspect(path));
}

async function checkFiles(source, paths) {
  const files = await Promise.all(paths.map(inspect));
  if (!source.identity || source.identity !== identity(files[0])) throw changed();
  for (const [index, info] of files.entries()) {
    if (!info?.isFile() || namesDataStream(paths[index])) throw new Error('Choose a regular file that is still available.');
    if (info.size > MAX_ATTACHMENT_BYTES) throw new Error(`Each attachment must be at most ${MAX_ATTACHMENT_BYTES / 1_000_000} MB.`);
  }
  if (paths.length > 1 && sameFile(paths[0], paths[1])) throw new Error('Choose a different file to compare.');
  return files.map(identity);
}

export function createArtifactStager({ chats, displayed, lookup, choose, copy }) {
  let pending = false;
  return async (chatId, conversationId, id, version, updatedAt, compare) => {
    if (pending) throw new Error('The previous file is still being attached.');
    const source = displayed();
    const chat = chats.get(chatId);
    function check() {
      if (!source || source !== displayed() || source.chatId !== chatId || chats.activeChatId !== chatId ||
          !SESSION_ID_PATTERN.test(conversationId) || chats.get(chatId) !== chat || chat.closing ||
          chat.agent?.conversationId !== conversationId || source.record.conversationId !== conversationId ||
          (chat.botId ?? null) !== source.record.botId) throw changed();
      const record = lookup(chatId, id);
      if (!record || record.id !== id || record.version !== version || record.updatedAt !== updatedAt ||
          source.record.id !== id || source.record.version !== version || source.record.updatedAt !== updatedAt ||
          !isAbsolute(record.path) || source.record.path !== record.path || source.record.kind !== record.kind) throw changed();
      if (!chat.agent.ready || chats.busy(chatId) || chats.draining) throw new Error('Wait for this conversation to be ready.');
      if (chat.staged.size) throw new Error('Send or clear the attachments in your draft first.');
    }
    check();
    pending = true;
    const copies = new Map();
    try {
      const paths = [source.record.path];
      if (compare) {
        await checkFiles(source, paths);
        check();
        const picked = await choose();
        if (picked.canceled) return [];
        check();
        if (picked.filePaths.length !== 1 || !isAbsolute(picked.filePaths[0])) throw new Error('Choose one other file.');
        paths.push(picked.filePaths[0]);
      }
      const before = await checkFiles(source, paths);
      check();
      // The normal attachment API enforces privacy, size and exclusive
      // creation. Publish both copies together only after the last check.
      let files;
      try { files = await stageDesktopAttachments(copies, { paths }, { signal: chat.attachmentController?.signal, copy }); }
      catch { throw new Error('The files couldn’t be attached. Check access and try again.'); }
      const after = await Promise.all(paths.map(artifactStamp));
      if (before.some((stamp, i) => stamp !== after[i])) throw changed();
      check();
      for (const file of files) chat.staged.set(file.id, file);
      copies.clear();
      return files.map(({ id, name, kind, size }) => ({ id, name, kind, size }));
    } finally {
      discardStagedAttachments(copies);
      pending = false;
    }
  };
}
