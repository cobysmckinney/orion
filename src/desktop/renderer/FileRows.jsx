import React from 'react';
import { Icon } from './Icons.jsx';
import { artifactDetail, conversationFiles, kindIcon } from './artifact-view.js';

// A card for an artifact in the conversation: opens it in the panel. People
// read "Files" for the panel and its documents; "artifact" stays in code.
function ArtifactCard({ artifact, onOpen }) {
  return <button type="button" className="artifact-card hstack" data-artifact-id={artifact.id} onClick={() => onOpen(artifact.id)}
    title="Preview in Files">
    <span className={`artifact-kind artifact-kind-${artifact.kind}`} aria-hidden="true"><Icon name={kindIcon(artifact.kind)} size={18} /></span>
    <span className="artifact-card-text">
      <span className="artifact-card-title truncate">{artifact.title}</span>
      <span className="artifact-card-detail caption">{artifactDetail(artifact)}{artifact.version > 1 ? ` · version ${artifact.version}` : ''}</span>
    </span>
    <span className="artifact-card-open inline-row">Preview <Icon name="arrow" size={14} /></span>
  </button>;
}

const FILE_KINDS = { created: 'Created', changed: 'Changed', moved: 'Moved here', copied: 'Copied here', saved: 'Downloaded' };

// A file without a supported preview has one action. Its name and folder
// distinguish two otherwise identical entries. Only the id goes back.
export function OutputRows({ files, onReveal }) {
  return files.map(file => <li key={file.id}>
    <button className="reply-file hstack" type="button" title={file.folder ? `${file.name} in ${file.folder}` : file.name}
      onClick={() => onReveal(file.id)}>
      <span className="artifact-kind" aria-hidden="true"><Icon name={/\.csv$/i.test(file.name) ? 'table' : 'doc'} size={18} /></span>
      <span className="reply-file-text">
        <span className="reply-file-name truncate">{file.name}</span>
        <span className="reply-file-detail caption">
          <span className="reply-file-kind">{FILE_KINDS[file.kind]}</span>
          {file.folder && <span className="reply-file-folder truncate"><bdi dir="ltr">{file.folder}</bdi></span>}
        </span>
      </span>
      <span className="reply-file-reveal inline-row caption">Show in folder <Icon name="folder" size={14} /></span>
    </button>
  </li>);
}

// Cards arrive as the tool works. A restored reply instead carries the
// preview matched to its output by main, even after live replay is gone.
export function ReplyFiles({ artifacts, files, onOpen, onReveal }) {
  const cards = artifacts ?? files?.files.map(file => file.artifact).filter(Boolean);
  const { previews, others, shown, count } = conversationFiles(cards, files?.files);
  if (!count && !shown.length) return null;
  // A live preview can already be on screen for a write beyond the
  // first page of receipts. Don't count that card a second time.
  const extraCards = files?.more ? previews.filter(item => item.fileId && !files.files.some(file => file.id === item.fileId)) : [];
  const more = (files?.more ?? 0) - extraCards.length;
  return <section className="reply-files" aria-label="Files from this reply">
    <h2 className="reply-files-head hstack"><Icon name="folder" size={14} />{count ? 'Files' : 'Previewed files'}</h2>
    {count > 0 && <ul>
      {previews.map(item => <li key={item.id}><ArtifactCard artifact={item} onOpen={onOpen} /></li>)}
      <OutputRows files={others} onReveal={onReveal} />
    </ul>}
    {more > 0 && <p className="reply-files-more caption">and {more} more in Files</p>}
    {shown.length > 0 && <>
      {count > 0 && <h3 className="reply-files-head">Previewed files</h3>}
      {shown.map(item => <ArtifactCard key={item.id} artifact={item} onOpen={onOpen} />)}
    </>}
  </section>;
}
