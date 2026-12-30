// window.orion.artifacts: the documents a chat created, for the Artifacts
// panel. One is named by its chat and id; a file's path is never sent from
// the window.
import { arg, artifact, chat, methodsFor, v } from './declare.js';
import { REVIEW_LIMITS } from '../../artifacts/review.js';

const artifacts = methodsFor('artifacts');
const preview = [chat(), arg('conversationId', v.string({ nonBlank: true, max: 160 })), artifact(),
  arg('version', v.integer({ min: 1 })), arg('updatedAt', v.integer({ min: 0 }))];

export default [
  // Loads one into the panel's page. Resolves { chatId, id, kind, version, note, problem }.
  artifacts('show', 'artifacts:show', {
    params: [chat(), artifact()],
    returns: '`ArtifactView`',
    notes: 'Loads the artifact into the panel\'s page. Rejects for an id the chat does not list.',
  }),
  // Reads the file of the artifact on display again.
  artifacts('reload', 'artifacts:reload', {
    returns: '`ArtifactView` or `null`',
    notes: 'Reads the shown artifact\'s file again.',
  }),
  artifacts('review', 'artifacts:review', {
    params: [...preview, arg('change', v.fileNote(REVIEW_LIMITS), { optional: true })],
    invalid: 'Invalid file review.', returns: '`{ key, notes }`',
    notes: 'Read or change local notes for this preview. A new key after each save or reload invalidates earlier edits and selections.',
  }),
  artifacts('stage', 'artifacts:stage', {
    params: [...preview, arg('compare', v.boolean(), { default: false }),
      arg('selection', v.fileNotes(REVIEW_LIMITS.notes), { optional: true })],
    invalid: 'Invalid file reference.', returns: 'an array of staged attachments',
    notes: 'Copy the document on display into an unsent draft for the current conversation. A review selection requires open notes on these exact bytes. For comparison, main asks for one other file and stages both together. Cancelling returns an empty list.',
  }),
  artifacts('saveComparison', 'artifacts:save-comparison', {
    params: [chat(), arg('replyId', v.string({ min: 36, max: 36, pattern: 'REPLY_ID' }))],
    invalid: 'Invalid research answer.', returns: 'boolean',
    notes: 'Review public sources from this bot’s reply and choose a new HTML file in main. Only confirmation starts the comparison.',
  }),
  artifacts('refreshComparison', 'artifacts:refresh-comparison', {
    params: [chat(), arg('conversationId', v.string({ nonBlank: true, max: 160 })), artifact(),
      arg('version', v.integer({ min: 1 })), arg('updatedAt', v.integer({ min: 0 }))],
    invalid: 'Invalid report reference.', returns: 'boolean',
    notes: 'Ask before checking the displayed comparison again. Main checks the original file, owner and version before replacing it.',
  }),
  // The panel closed: the page holds nothing.
  artifacts('clear', 'artifacts:clear', {
    returns: '`true`',
    notes: 'The panel closed: the page shows nothing.',
  }),
  // Where the panel shows the page, in window coordinates; null hides it.
  artifacts('setBounds', 'artifacts:bounds', {
    params: [arg('bounds', v.bounds(), { shape: ['bounds'] })],
    invalid: 'Invalid artifact bounds.',
    returns: '`true`',
    notes: 'As `browser.setBounds`: where the page is drawn, or `null` to hide it.',
  }),
  // A copy where the user chooses (main shows the save dialog). Resolves the saved file's name, or
  // null when cancelled.
  artifacts('saveAs', 'artifacts:save-as', {
    params: [chat(), artifact()],
    returns: 'file name or `null`',
    notes: 'The main process shows a save dialog and copies the file there; `null` when cancelled.',
  }),
  // The file in its own app, and in its folder.
  artifacts('open', 'artifacts:open', {
    params: [chat(), artifact()],
    returns: '`true`',
    notes: 'The file in its own app, or selected in its folder.',
  }),
  artifacts('reveal', 'artifacts:reveal', { params: [chat(), artifact()], joinPrevious: true }),
];
