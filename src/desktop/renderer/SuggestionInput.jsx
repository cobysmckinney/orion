import React, { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { menuStep } from './focus-policy.js';

// These fields accept new values as well as known ones. Keep focus and the
// draft in the input while browsing. Only an explicit choice replaces it.
export function SuggestionInput({ id, label, choices = [], value, onChange, ...props }) {
  const [mode, setMode] = useState(null);
  const [active, setActive] = useState(null);
  const list = useRef(null);
  const available = choices.length > 0 && !props.readOnly && !props.disabled;
  const query = mode === 'filter' ? value.trim().toLowerCase() : '';
  const matches = query ? choices.filter(name => name.toLowerCase().includes(query)) : choices;
  const open = available && mode !== null && matches.length > 0;
  const index = open ? matches.indexOf(active) : -1;
  const show = next => { setMode(next); setActive(null); };
  const close = () => show(null);
  const choose = name => { onChange(name); close(); };

  useLayoutEffect(() => {
    if (!open) return;
    if (CSS.supports('position-area: top')) {
      list.current.popover = 'manual';
      list.current.showPopover?.();
    }
  }, [open]);
  useLayoutEffect(() => {
    const option = index >= 0 ? list.current.children[index] : list.current?.querySelector('[aria-selected=true]');
    option?.scrollIntoView({ block: 'nearest', container: 'nearest' });
  }, [open, index]);

  const keys = event => {
    if (!available || event.nativeEvent.isComposing) return;
    if (open && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (index >= 0 && event.key === 'Enter') {
      event.preventDefault();
      choose(active);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || (index >= 0 && ['Home', 'End'].includes(event.key))) {
      event.preventDefault();
      const items = open ? matches : choices;
      if (!open) setMode('all');
      setActive(items[menuStep(event.key, index, items.length)]);
    }
  };

  return <span className="suggest-input">
    <input type="text" {...props} aria-label={label} value={value} autoComplete="off"
      role={available ? 'combobox' : undefined} aria-autocomplete={available ? 'list' : undefined}
      aria-expanded={available ? open : undefined} aria-controls={open ? id : undefined}
      aria-activedescendant={index >= 0 ? `${id}-${index}` : undefined}
      onChange={event => { onChange(event.target.value); if (available) show('filter'); }}
      onClick={() => { if (available) show(open && mode === 'all' ? null : 'all'); }} onBlur={close} onKeyDown={keys} />
    {available && <Icon name="chevron" size={16} />}
    {open && <span ref={list} id={id} role="listbox" aria-label={label} className="suggest-list" tabIndex={-1}
      onMouseDown={event => event.preventDefault()}>
      {matches.map((name, i) => <span key={name} id={`${id}-${i}`} role="option" aria-selected={value === name}
        data-active={i === index || undefined} onClick={event => { event.preventDefault(); choose(name); }}>
        {name}{value === name && <Icon name="check" size={18} />}
      </span>)}
    </span>}
  </span>;
}
