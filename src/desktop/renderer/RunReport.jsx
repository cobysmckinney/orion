import React, { useState } from 'react';
import { Button, useLoader } from './ui.jsx';
import { LoadError } from './LoadError.jsx';
import { Briefing } from './Briefing.jsx';
import { Markdown } from './Markdown.jsx';
import { executionLine } from '../../run-outcome.js';

// Fetch the saved record only when opened. A page boundary can be inside
// Markdown or a proposed reply, so only parse complete reports.
export function RunReport({ id, entry, owner, children, initialPage = 0 }) {
  const [page, setPage] = useState(initialPage);
  const detail = useLoader(() => window.orion.review.detail(id, page), null, `${id}/${page}`);
  const run = detail.data;
  if (!run) return <LoadError request={detail} label="report" loading />;
  const body = run.truncated ? <>
    <div className="row-actions">
      <Button small disabled={!page} onClick={() => setPage(page - 1)}>Previous page</Button>
      <span aria-live="polite">Report page {page + 1} of {run.pageCount}</span>
      <Button small disabled={page + 1 >= run.pageCount} onClick={() => setPage(page + 1)}>Next page</Button>
    </div>
    <p className="report-page">{run.report}</p>
  </> : entry ? <Briefing text={run.report} entry={entry} owner={owner} />
    : <Markdown text={run.report || 'No written report.'} />;
  // Expanded schedule rows already show this line above the report.
  const activity = !entry && executionLine(run);
  const content = activity ? <><p className="caption">{activity}</p>{body}</> : body;
  return children ? children(run, content) : content;
}
