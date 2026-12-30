// Only the desktop user can turn a preview into an attachment. Keep the
// original paths, the picker result and all filesystem errors in main.
import { lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { discardStagedAttachments, MAX_ATTACHMENT_BYTES, queueAttachment } from '../attachments.js';
import { artifactIdentity as identity, contentRevision } from '../artifacts/file-identity.js';
import { stageDesktopAttachments } from './attachment-staging.js';
import { REVIEW_LIMITS } from '../artifacts/review.js';
import { namesDataStream, sameFile } from '../paths.js';
import { SESSION_ID_PATTERN } from './ids.js';

const changed = () => new Error('The file or conversation changed. Reload the file before trying again.');

const inspect = path => lstat(path, { bigint: true }).catch(() => null);

export async function artifactStamp(path) {
  return identity(await inspect(path));
}

// Saving the same bytes again, or touching the file, changes its dates and
// not what the user reviewed. Follow the file while its content is the same.
async function followSameContent(source) {
  const { path } = source.record;
  const stamp = await artifactStamp(path);
  if (!stamp || !source.identity || !source.revision || stamp === source.identity) return;
  if (await contentRevision(path) === source.revision && await artifactStamp(path) === stamp) source.identity = stamp;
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

// Bind reads, edits and staging to the very same preview. A reload can
// replace the source without changing the artifact id or version.
// A research refresh keeps the original only while it is the same version
// in the same chat. Once running, the user may look at another preview or
// chat, attach files to the next message, or close the window and let the
// work finish without it (#1569).
export function previewContext({ chats, displayed, lookup }, chatId, conversationId, id, version, updatedAt) {
  const source = displayed();
  const chat = chats.get(chatId);
  function check({ writing = true, running = false } = {}) {
    if (!source?.identity || source.chatId !== chatId ||
        (!running && (source !== displayed() || chats.activeChatId !== chatId)) ||
        !SESSION_ID_PATTERN.test(conversationId) || chats.get(chatId) !== chat || chat.closing ||
        chat.agent?.conversationId !== conversationId || source.record.conversationId !== conversationId ||
        (chat.botId ?? null) !== source.record.botId) throw changed();
    const record = lookup(chatId, id);
    if (!record || record.id !== id || record.version !== version || record.updatedAt !== updatedAt ||
        record.botId !== source.record.botId || record.conversationId !== conversationId ||
        source.record.id !== id || source.record.version !== version || source.record.updatedAt !== updatedAt ||
        !isAbsolute(record.path) || source.record.path !== record.path || source.record.kind !== record.kind) throw changed();
    if (writing && (!chat.agent.ready || (!running && (chats.busy(chatId) || chats.draining)))) throw new Error('Wait for this conversation to be ready.');
    return record;
  }
  // The file itself, read without a gap before the caller acts on it.
  function unchanged(running = false) {
    const record = check({ running });
    if (!running && chat.staged.size) throw new Error('Send or clear the attachments in your draft first.');
    let stamp;
    try { stamp = identity(lstatSync(record.path, { bigint: true })); } catch { throw changed(); }
    if (!stamp || stamp !== source.identity || namesDataStream(record.path)) throw changed();
    return record;
  }
  return { chat, source, check, unchanged };
}

const reviewChanged = () => new Error('The file or notes changed. Reload the file and review the notes again.');
// A note belongs to the bytes it was written about: it is out of date once
// they differ, whatever the version or the file's dates say (#1555). The
// panel takes a usable note as one about the version it shows.
function visibleNotes(record, source) {
  return (record.notes ?? []).filter(note => note.botId === record.botId && note.conversationId === record.conversationId)
    .map(({ id, section, comment, resolved, version, revision }) => {
      const stale = revision !== source.revision;
      return { id, section, comment, resolved, version: stale ? version : record.version, stale };
    });
}

function changeNotes(record, source, change) {
  const { key, action, id, section, comment } = change;
  if (key !== source.reviewKey || !source.revision) throw reviewChanged();
  const notes = record.notes ?? [];
  if (action === 'add') {
    if (notes.length >= REVIEW_LIMITS.notes) throw new Error(`This file already has ${REVIEW_LIMITS.notes} review notes.`);
    const { botId, conversationId, version, updatedAt } = record;
    return [...notes, { id: randomUUID(), botId, conversationId, version, updatedAt, identity: source.identity,
      revision: source.revision, section: section.trim(), comment: comment.trim(), resolved: false }];
  }
  const current = visibleNotes(record, source).find(note => note.id === id);
  if (!current || current.stale) throw reviewChanged();
  const update = action === 'edit' ? { section: section.trim(), comment: comment.trim() } : { resolved: action === 'resolve' };
  return notes.map(note => note.id === id ? { ...note, ...update } : note);
}

export function createArtifactReview(host) {
  return async (chatId, conversationId, id, version, updatedAt, change) => {
    const { chat, source, check } = previewContext(host, chatId, conversationId, id, version, updatedAt);
    let record = check({ writing: !!change });
    if (change) {
      await followSameContent(source);
      if (await artifactStamp(record.path) !== source.identity) throw reviewChanged();
      record = check();
      const notes = changeNotes(record, source, change);
      const replace = next => chat.agent.featureAction('setArtifactNotes', id, next);
      if (!replace(notes)) throw reviewChanged();
      try {
        if (!chat.agent.persistConversation()) throw new Error();
      } catch {
        replace(record.notes);
        throw new Error('The review could not be saved. Try again when the conversation can be saved.');
      }
      record = { ...record, notes };
      source.reviewKey = randomUUID();
    }
    source.reviewKey ??= randomUUID();
    return { key: source.reviewKey, notes: visibleNotes(record, source) };
  };
}

export function createArtifactStager(host) {
  const { choose, copy } = host;
  let pending = false;
  return async (chatId, conversationId, id, version, updatedAt, compare, selection) => {
    if (pending) throw new Error('The previous file is still being attached.');
    const { chat, source, check: current } = previewContext(host, chatId, conversationId, id, version, updatedAt);
    function check() {
      const record = current();
      if (selection) {
        const open = new Set(visibleNotes(record, source).filter(note => !note.stale && !note.resolved).map(note => note.id));
        if (compare || selection.key !== source.reviewKey || !selection.ids.length ||
            selection.ids.some(id => !open.has(id))) throw reviewChanged();
      }
      if (chat.staged.size) throw new Error('Send or clear the attachments in your draft first.');
    }
    check();
    pending = true;
    const copies = new Map();
    try {
      const paths = [source.record.path];
      await followSameContent(source);
      check();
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
      if (selection) {
        // Even a filesystem with coarse timestamps must give the user the
        // exact bytes reviewed, not just a same-sized attachment.
        const attached = await queueAttachment(files[0]).catch(() => null);
        if (!attached || attached.revision !== source.revision) throw reviewChanged();
      }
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
