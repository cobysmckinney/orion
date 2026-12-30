import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from './ui.jsx';

// The writer can build a new grid of values. Save a copy, in the file
// header, is the separate action that copies the workbook byte for byte.
export function WorkbookActions({ disabled, onChoose }) {
  const [exporting, setExporting] = useState(false);
  const trigger = useRef(null);
  const details = useRef(null);
  const notice = useId();
  useLayoutEffect(() => {
    if (exporting) details.current.scrollIntoView({ block: 'nearest', container: 'nearest' });
  }, [exporting]);
  const cancel = () => { setExporting(false); trigger.current?.focus(); };
  const escape = event => {
    if (event.key !== 'Escape' || !exporting) return;
    event.stopPropagation();
    event.preventDefault();
    if (!disabled) cancel();
  };
  return <div className="workbook-actions" role="group" aria-label="Workbook options" onKeyDown={escape}>
    <p className="caption">Review suggests changes without writing a file. To keep the original workbook exactly as it is, use Save a copy.</p>
    <div className="file-actions-row">
      <Button small disabled={disabled} onClick={() => onChoose('suggest')}>Review suggested edits</Button>
      <Button small ref={trigger} disabled={disabled} aria-expanded={exporting}
        onClick={() => setExporting(!exporting)}>Export a values-only copy</Button>
    </div>
    {exporting && <div ref={details}>
      <p id={notice} className="workbook-notice" role="note">The built-in export copies stored values into a new workbook.
        Formula results may be missing or out of date. The copy drops formulas, charts and original formatting and won’t recalculate.</p>
      <div className="file-actions-row">
        <Button small variant="primary" disabled={disabled} aria-describedby={notice} onClick={() => onChoose('export')}>Draft export request</Button>
        <Button small variant="text" disabled={disabled} onClick={cancel}>Cancel</Button>
      </div>
    </div>}
  </div>;
}
