import React, { useEffect } from 'react';
import { Icon } from './Icons.jsx';
import { MenuItem, onMenuKeys, useMenu } from './ui.jsx';

// Repeated initials cycle through matching options in long menus.
function onPickerKeys(event) {
  if (event.key.length !== 1 || !event.key.trim() || event.ctrlKey || event.altKey || event.metaKey) return onMenuKeys(event);
  const items = [...event.currentTarget.children];
  const start = items.indexOf(event.target) + 1;
  const letter = event.key.toLocaleLowerCase();
  const next = [...items.slice(start), ...items.slice(0, start)].find(item => item.textContent.toLocaleLowerCase().startsWith(letter));
  next?.focus();
}

export function DirectoryPicker({ kind, label, current, options, disabled, onChoose, renderOption, children }) {
  const { open, setOpen, root, trigger, act } = useMenu();
  useEffect(() => {
    if (!open) return;
    const page = root.current.closest('.page');
    const top = trigger.current.getBoundingClientRect().top;
    const dismiss = event => {
      // Settings can scroll inside its own panel. Ignore scrolling the menu
      // itself and events queued before the trigger was brought into view.
      if (!event.target.contains(root.current) || trigger.current.getBoundingClientRect().top === top) return;
      if (root.current?.contains(document.activeElement)) trigger.current.focus({ preventScroll: true });
      setOpen(false);
    };
    page.addEventListener('scroll', dismiss, true);
    return () => page.removeEventListener('scroll', dismiss, true);
  }, [open]);

  return <div ref={root} className={`directory-picker ${kind}-picker`}>
    <button ref={trigger} type="button" className={`hstack directory-trigger ${kind}-trigger`} disabled={disabled}
      aria-label={`${label}, ${current.qualifiedName ?? current.name}`} aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(!open)} onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        setOpen(true);
      }}>
      {children ?? renderOption(current)}
      <Icon name="chevron" size={16} />
    </button>
    {open && <div className="header-menu" role="menu" aria-label={label} onKeyDown={onPickerKeys}
      onFocus={event => event.target.scrollIntoView({ block: 'nearest', container: 'nearest' })}>
      {options.map(option => {
        const selected = option.id === current.id;
        return <MenuItem key={option.id} value={option.id} role="menuitemradio" aria-checked={selected} autoFocus={selected}
          aria-label={option.qualifiedName} onClick={act(() => { if (!selected) onChoose(option.id); })}>
          {renderOption(option)}
          {selected && <Icon name="check" size={18} />}
        </MenuItem>;
      })}
    </div>}
  </div>;
}
