// A completed answer's table is a local view. Sort the existing rows to
// keep links, references and selection coordinates attached to the source.
import { tableRowData } from '../markdown.js';
import { copyText } from './clipboard.js';

const decimal = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[Ee][+-]?\d+)?$/;
const number = text => decimal.test(text) && Number.isFinite(Number(text)) ? Number(text) : null;
const alphabet = new Intl.Collator(undefined, { sensitivity: 'base' });

// "$1,299.50", "12 €" or "-4%": the number and its one sign. Null for any
// other form, and for "$1.299", which is 1299 to some readers.
const priced = /^([+-]?)(\p{Sc}?)\s?([+-]?)([1-9]\d{0,2}(?:,\d{3})+|\d+)?(\.\d+)?\s?(\p{Sc}|%)?$/u;
function amount(text) {
  const [, outer, before, inner, whole = '', decimals = '', after] = text.match(priced) ?? [];
  if (outer && inner || Boolean(before) === Boolean(after) || !(whole || decimals)) return null;
  if (/^[1-9]\d{0,2}$/.test(whole) && decimals.length === 4) return null;
  return { sign: before || after, value: Number((outer || inner) + (whole.replaceAll(',', '') || '0') + decimals) };
}

// A column of prices or percentages as numbers (null for a blank cell), or
// null unless every filled cell is an amount with the same sign.
function columnAmounts(values) {
  const amounts = values.map(value => value && amount(value));
  const [first, ...rest] = amounts.filter(item => item !== '');
  if (!first || rest.some(item => item?.sign !== first.sign)) return null;
  return amounts.map(item => item ? item.value : null);
}

// Always start with the source order, including when changing columns.
// Sorting a mix of numbers and text uses two groups so comparisons agree.
export function orderedRows(source, column, order) {
  if (order === 'none') return source;
  const sign = order === 'ascending' ? 1 : -1;
  const values = source.map(row => tableRowData(row).values[column].trim());
  const amounts = columnAmounts(values) ?? values.map(number);
  const keys = source.map((row, index) => ({ row, value: values[index], numeric: amounts[index] }));
  keys.sort((a, b) => {
    if (!a.value || !b.value) return Number(!a.value) - Number(!b.value);
    if (a.numeric !== null && b.numeric !== null) return sign * (a.numeric - b.numeric);
    if (a.numeric !== b.numeric) return a.numeric === null ? sign : -sign;
    return sign * alphabet.compare(a.value, b.value);
  });
  return keys.map(key => key.row);
}

// Give spreadsheet programs literal text for formula-like values, even
// behind spaces or invisible formatting. Protect before quoting TSV fields.
// Plain negative amounts still paste as usable numbers.
function spreadsheetCell(value) {
  if (/^[\s\p{Cc}\p{Cf}]*[=+@＝＋＠－-]/u.test(value) &&
      !(value.startsWith('-') && number(value) !== null)) value = "'" + value;
  return /[\t\r\n"]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
}

export function spreadsheetRows(rows) {
  return rows.map(values => values.map(spreadsheetCell).join('\t')).join('\n');
}

const nextOrder = { none: 'ascending', ascending: 'descending', descending: 'none' };

function installTable(table) {
  const head = table.tHead.rows[0];
  const headers = tableRowData(head).values;
  const body = table.tBodies[0];
  const source = Array.from(body.rows);
  let displayed = source;
  const controls = document.createElement('div');
  controls.className = 'table-controls';
  controls.dataset.replyControl = '';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'copy-rows outline-button small-button';
  copy.textContent = 'Copy rows';
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  controls.append(copy, status);
  if (tableRowData(head).omitted || source.some(row => tableRowData(row).omitted)) {
    const warning = document.createElement('span');
    warning.className = 'table-warning';
    warning.textContent = 'Some columns were omitted. Copy rows includes only the columns shown.';
    controls.append(warning);
  }
  table.before(controls);
  copy.addEventListener('click', async () => {
    const rows = [headers, ...displayed.map(row => tableRowData(row).values)];
    try {
      await copyText(spreadsheetRows(rows));
      status.textContent = 'Copied rows and headers.';
    } catch { status.textContent = 'Copy failed. Try again.'; }
  });

  const name = index => headers[index].trim() || 'Column ' + (index + 1);
  // The header may itself contain a link or a reference button. Keep the
  // sort button beside the original content, never around it.
  const buttons = Array.from(head.cells, cell => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'table-sort';
    button.dataset.replyControl = '';
    cell.append(button);
    return button;
  });
  let column = -1, order = 'none';
  function showOrder() {
    buttons.forEach((button, index) => {
      const cell = button.parentElement;
      const state = index === column ? order : 'none';
      if (state === 'none') cell.removeAttribute('aria-sort');
      else cell.setAttribute('aria-sort', state);
      button.title = state === 'descending' ? 'Restore original order' : 'Sort by ' + name(index) + ' ' + nextOrder[state];
      button.setAttribute('aria-label', button.title);
    });
  }
  function sort(event) {
    const cell = event.target.closest('th');
    if (!cell || event.target.closest('a, button:not(.table-sort)')) return;
    if (!event.target.closest('.table-sort') && !getSelection().isCollapsed) return;
    order = column === cell.cellIndex ? nextOrder[order] : 'ascending';
    column = cell.cellIndex;
    displayed = orderedRows(source, column, order);
    for (const row of displayed) body.append(row);
    showOrder();
    status.textContent = order === 'none' ? 'Original row order restored.' : name(column) + ' sorted ' + order + '.';
  }
  showOrder();
  head.addEventListener('click', sort);
  return () => {
    head.removeEventListener('click', sort);
    controls.remove();
    for (const button of buttons) {
      button.parentElement.removeAttribute('aria-sort');
      button.remove();
    }
    if (displayed !== source) for (const row of source) body.append(row);
  };
}

export function addTableControls(root) {
  const remove = Array.from(root.querySelectorAll('.table-wrap > table'), installTable);
  return () => { for (const clean of remove) clean(); };
}
