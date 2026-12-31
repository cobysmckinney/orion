import React, { useLayoutEffect, useRef, useState } from 'react';
import { MAX_CELL, MAX_COLUMNS, MAX_LABEL, PAGE_SIZE } from '../../trackers/table.js';
import { EditorDialog, EditorForm, useFields, useSubmission } from './EditorForm.jsx';
import { focusIsLost } from './focus-policy.js';
import { LoadError } from './LoadError.jsx';
import { Button, ConfirmButton, Empty, Field, FormError, PageHeader, Select, useLoader } from './ui.jsx';

function Sample({ review }) {
  return <>
    <p className="subtext">Copy all {review.count} rows from <strong>{review.file}</strong>. The CSV stays untouched.</p>
    {review.warnings.map(warning => <p className="page-note" key={warning}>{warning}</p>)}
    {review.sample.length > 0 && <div className="tracker-scroll" tabIndex={0} role="region" aria-label="CSV sample">
      <table>
        <caption>First {review.sample.length} {review.sample.length === 1 ? 'row' : 'rows'} · long cells shortened</caption>
        <thead><tr>{review.columns.map(column => <th key={column.name} scope="col">{column.name}</th>)}</tr></thead>
        <tbody>{review.sample.map((cells, i) => <tr key={i}>{cells.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
      </table>
    </div>}
  </>;
}

const blankColumn = () => ({ name: '', type: 'text' });

function NewTracker({ review, save, cancel }) {
  const [operation_id] = useState(() => crypto.randomUUID());
  const [name, setName] = useState(() => review?.file.replace(/\.csv$/i, '').slice(0, MAX_LABEL) ?? '');
  const [columns, setColumns] = useState(() => review?.columns ?? [blankColumn()]);
  const update = (index, fields) => setColumns(columns.map((column, i) => i === index ? { ...column, ...fields } : column));
  const typeField = ({ name, type }, i) => <Field key={i} label={review ? name : 'Type'}>
    <Select aria-label={review ? 'Type of ' + name : 'Type of column ' + (i + 1)} value={type}
      onChange={event => update(i, { type: event.target.value })}>
      <option value="text">Text</option><option value="number">Number</option><option value="date">Date</option>
    </Select>
  </Field>;
  const title = review ? 'Review CSV' : 'Blank tracker';
  const submit = () => save({ operation_id, name: name.trim(), columns, ...(review && { review_id: review.review_id }) });
  return <EditorDialog label={title} className="task-dialog tracker-dialog" onCancel={cancel} initialFocus="input">
    <EditorForm onSubmit={submit} submitLabel={review ? 'Import tracker' : 'Create tracker'} onCancel={cancel}>
      <h2>{title}</h2>
      <div className="tracker-stack">
        <Field label="Tracker name">
          <input required value={name} onChange={event => setName(event.target.value)} maxLength={MAX_LABEL} />
        </Field>
        {review && <Sample review={review} />}
        <p className="subtext">This bot’s model can see the records it reads. Leave out passwords and other secrets.</p>
        {review ? <div className="tracker-types" role="group" aria-label="Column types">{columns.map(typeField)}</div>
          : columns.map((column, i) => <div className="tracker-column" key={i}>
            <Field label={'Column ' + (i + 1)}>
              <input required value={column.name} maxLength={MAX_LABEL} onChange={event => update(i, { name: event.target.value })} />
            </Field>
            {typeField(column, i)}
            {columns.length > 1 && <Button variant="text" aria-label={'Remove column ' + (i + 1)}
              onClick={() => setColumns(columns.filter((_, j) => j !== i))}>Remove</Button>}
          </div>)}
        {!review && columns.length < MAX_COLUMNS && <div>
          <Button small icon="plus" onClick={() => setColumns([...columns, blankColumn()])}>Add column</Button>
        </div>}
      </div>
    </EditorForm>
  </EditorDialog>;
}

function RowEditor({ row, columns, save, cancel }) {
  const [stale, setStale] = useState(false);
  const [operation_id] = useState(() => crypto.randomUUID());
  const [values, setValues] = useState(() => row?.cells ?? columns.map(() => ''));
  const title = row ? 'Edit row #' + row.row_id : 'Add row';
  const changes = columns.flatMap(({ name }, i) => values[i] === (row?.cells[i] ?? '') ? [] : [{ column: name, value: values[i] }]);
  const submit = async () => {
    try {
      await save({ operation_id, changes, ...(row
        ? { action: 'edit', row_id: row.row_id, version: row.version } : { action: 'add' }) });
    } catch (error) {
      if (error.message.startsWith('Conflict.')) setStale(true);
      throw error;
    }
  };
  return <EditorDialog label={title} className="task-dialog tracker-dialog" onCancel={cancel} initialFocus="input,textarea">
    <EditorForm onSubmit={submit} submitDisabled={stale || !changes.length} submitLabel={row ? 'Save row' : 'Add row'}
      cancelLabel={stale ? 'See updated rows' : 'Cancel'} onCancel={cancel}>
      <h2>{title}{row && <span className="subtext"> · version {row.version}</span>}</h2>
      <div className="tracker-stack">
        {columns.map(({ name, type }, i) => {
          const input = { value: values[i], onChange: event => setValues(values.map((v, j) => i === j ? event.target.value : v)) };
          return <Field label={name} key={name}>
            {type === 'text' ? <textarea rows={2} maxLength={MAX_CELL} {...input} />
              : type === 'date' ? <input type="date" {...input} /> : <input inputMode="decimal" placeholder="Number" {...input} />}
          </Field>;
        })}
      </div>
    </EditorForm>
  </EditorDialog>;
}

function Filters({ columns, apply }) {
  const { values, input, setValues } = useFields({ column: '', value: '', group_by: '', sum: '' });
  const columnOptions = list => list.map(({ name }) => <option key={name} value={name}>{name}</option>);
  const numbers = columns.filter(column => column.type === 'number');
  const submit = event => {
    event.preventDefault();
    const { column, value, group_by, sum } = values;
    apply({ ...(column && { filter: { column, value } }), ...(group_by && { group_by }), ...(sum && { sum }) });
  };
  return <form className="tracker-filters wrap-row" onSubmit={submit}>
    <Field label="Filter by">
      <Select value={values.column} onChange={event => setValues({ ...values, column: event.target.value, value: '' })}>
        <option value="">All rows</option>{columnOptions(columns)}
      </Select>
    </Field>
    {values.column && <Field label="Equals"><input {...input('value')} maxLength={MAX_CELL} placeholder="Blank" /></Field>}
    <Field label="Group by">
      <Select {...input('group_by')}><option value="">No groups</option>{columnOptions(columns)}</Select>
    </Field>
    {numbers.length > 0 && <Field label="Sum">
      <Select {...input('sum')}><option value="">Count only</option>{columnOptions(numbers)}</Select>
    </Field>}
    <Button type="submit">Apply</Button>
  </form>;
}

function Pager({ label, start, total, size, go }) {
  if (total <= size) return null;
  return <div className="wrap-row tracker-pager" role="group" aria-label={label}>
    <Button small disabled={start === 1} onClick={() => go(start - size)}>Previous</Button>
    <span className="subtext">{start}{size > 1 && '–' + Math.min(start + size - 1, total)} of {total}</span>
    <Button small disabled={start + size > total} onClick={() => go(start + size)}>Next</Button>
  </div>;
}

function Totals({ view, go }) {
  const { filter, row_count, total_rows, sum_column, sum, group_by, group_count, groups } = view;
  return <>
    <p className="tracker-total" role="status">
      {filter ? filter.column + ' = ' + JSON.stringify(filter.value) : 'All rows'}
      {' · '}{row_count} of {total_rows} {total_rows === 1 ? 'row' : 'rows'}
      {sum_column && <> · {sum} {sum_column}</>}
    </p>
    {group_by && group_count > 0 && <>
      <div className="tracker-scroll" tabIndex={0} role="region" aria-label="Group totals">
        <table aria-label="Totals for all matching rows">
          <thead><tr><th scope="col">{group_by}</th><th scope="col">Rows</th>{sum_column && <th scope="col">{sum_column}</th>}</tr></thead>
          <tbody>{groups.map(group => <tr key={group.value}>
            <th scope="row">{group.value || <em>Blank</em>}</th><td>{group.count}</td>{sum_column && <td>{group.sum}</td>}
          </tr>)}</tbody>
        </table>
      </div>
      <Pager label="Group pages" start={view.group_start} total={group_count} size={PAGE_SIZE} go={go} />
    </>}
  </>;
}

function Rows({ view, onEdit, busy }) {
  if (!view.rows.length) return <Empty title={view.total_rows ? 'No rows match that filter.' : 'Add the first row.'} />;
  return <div className="tracker-scroll" tabIndex={0} role="region" aria-label="Row details">
    <table className="tracker-rows" aria-label={view.name}>
      <thead><tr><th scope="col">Row</th>{view.columns.map(({ name }) => <th key={name} scope="col">{name}</th>)}</tr></thead>
      <tbody>{view.rows.map(row => <tr key={row.row_id}>
        <th scope="row"><div className="tracker-row-label wrap-row">
          <span>#{row.row_id} <span className="caption">v{row.version}</span></span>
          <Button small disabled={busy} onClick={() => onEdit(row)} aria-label={'Edit row ' + row.row_id}>Edit</Button>
        </div></th>
        {row.cells.map((value, i) => <td key={i}>{value}</td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}

function Table({ api, botId, id, refresh }) {
  const [query, setQuery] = useState({ max_items: 10 });
  const [draft, setDraft] = useState(null);
  const [notice, setNotice] = useState('');
  const request = useLoader(async () => ({ ...await api.trackers.read(botId, { tracker_id: id, ...query }), size: query.max_items }),
    JSON.stringify([query, refresh]), id);
  const view = request.data;
  const change = async fields => {
    setNotice('');
    try {
      const saved = await api.trackers.change(botId, { ...fields, tracker_id: id });
      setNotice((saved.action === 'undo' ? 'Undid the change to' : 'Saved') + ' row #' + saved.row_id + '.');
      setDraft(null);
    } finally { await request.reload(); }
  };
  const tools = useRef(null);
  const used = useRef(null);
  const action = useSubmission(async command => {
    used.current = document.activeElement;
    setNotice('');
    if (command === 'undo') return change({ action: 'undo', revision: view.revision, operation_id: crypto.randomUUID() });
    const file = await api.trackers.exportCsv(botId, id, view.revision);
    if (file) setNotice('Exported all ' + file.row_count + ' rows to ' + file.path);
  }, request.reload);
  const busy = action.saving || !!request.error;
  // Both actions turn the toolbar off while they work. An undo also replaces
  // its own button with the one for the change before it.
  useLayoutEffect(() => {
    if (busy || !used.current) return;
    const button = used.current;
    used.current = null;
    if (!focusIsLost()) return;
    (button.isConnected ? button : tools.current?.querySelector('.tracker-undo') ?? tools.current?.querySelector('button'))?.focus();
  }, [busy]);
  return <div className="tracker-stack">
    <LoadError label="tracker" request={request} loading />
    {view && <>
      <div className="wrap-row tracker-tools" ref={tools}>
        <Button variant="primary" icon="plus" onClick={() => setDraft({})} disabled={busy}>Add row</Button>
        {view.undo && <ConfirmButton key={view.revision} className="outline-button tracker-undo" disabled={busy} confirmLabel="Confirm undo"
          onConfirm={() => action.run('undo')}>Undo {view.undo.action} #{view.undo.row_id}</ConfirmButton>}
        <Button icon="download" disabled={busy} onClick={() => action.run('export')}>Export all rows</Button>
      </div>
      <FormError>{action.error}</FormError>
      {notice && <p className="subtext" role="status">{notice}</p>}
      <Filters columns={view.columns} apply={filters => setQuery({ max_items: view.size, ...filters })} />
      {!request.error && <>
        <Totals view={view} go={group_start => setQuery({ ...query, group_start })} />
        <Rows view={view} onEdit={row => setDraft({ row })} busy={busy} />
        <div className="wrap-row tracker-pages">
          <label className="hstack subtext">Rows per page
            <Select value={view.size} onChange={event => setQuery({ ...query, start: 1, max_items: Number(event.target.value) })}>
              {[1, 10, PAGE_SIZE].map(n => <option key={n} value={n}>{n}</option>)}
            </Select>
          </label>
          <Pager label="Row pages" start={view.start} total={view.row_count} size={view.size} go={start => setQuery({ ...query, start })} />
        </div>
      </>}
      {draft && <RowEditor row={draft.row} columns={view.columns} save={change} cancel={() => setDraft(null)} />}
    </>}
  </div>;
}

export function Trackers({ api, botId, refresh }) {
  const list = useLoader(() => api.trackers.list(botId), refresh, botId);
  const [chosen, setChosen] = useState(null);
  const [draft, setDraft] = useState(null);
  const [reload, setReload] = useState(0);
  const choose = useSubmission(async () => {
    const review = await api.trackers.choose(botId);
    if (review) setDraft({ review });
  });
  const create = async fields => {
    const saved = await api.trackers.create(botId, fields);
    await list.reload();
    setChosen(saved.tracker_id);
    setDraft(null);
  };
  const id = list.data?.find(item => item.tracker_id === chosen)?.tracker_id ?? list.data?.[0]?.tracker_id;
  return <section className="trackers" aria-label="Trackers">
    <PageHeader description="Local tables this bot can use across chats. You review each change it proposes.">
      <Button onClick={() => { list.reload(); setReload(n => n + 1); }}>Refresh</Button>
      <Button onClick={() => choose.run()} disabled={choose.saving}>Review CSV</Button>
      <Button variant="primary" icon="plus" onClick={() => setDraft({})} disabled={choose.saving}>Blank tracker</Button>
    </PageHeader>
    <FormError>{choose.error}</FormError>
    <LoadError request={list} label="trackers" loading />
    {list.data && !id && <Empty title="No trackers yet.">Start blank or copy a CSV. Your original file stays untouched.</Empty>}
    {id && <div className="tracker-stack">
      <Field label="Tracker">
        <Select value={id} onChange={event => setChosen(event.target.value)}>
          {list.data.map(item => <option key={item.tracker_id} value={item.tracker_id}>{item.name}</option>)}
        </Select>
      </Field>
      <Table key={id} api={api} botId={botId} id={id} refresh={[refresh, reload]} />
    </div>}
    {draft && <NewTracker review={draft.review} save={create} cancel={() => setDraft(null)} />}
  </section>;
}
