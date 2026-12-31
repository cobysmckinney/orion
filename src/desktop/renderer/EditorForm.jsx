import React, { useLayoutEffect, useRef, useState } from 'react';
import { Button, FormError } from './ui.jsx';
import { returnFocus } from './focus-policy.js';

// Each draft owns a dialog. A late native close event from the previous
// editor must never discard a draft that just opened.
export function EditorDialog({ label, className, initialFocus, onCancel, dismissOnBackdrop = false, children }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    // A disabled field can lose focus to the document. Catch Escape at
    // keydown too: the native cancel event can arrive after a fast refusal
    // has already re-enabled the form.
    const guard = event => {
      if (event.key === 'Escape' && !event.isComposing && dialog.querySelector('form[aria-busy=true]')) event.preventDefault();
    };
    dialog.showModal();
    if (initialFocus) dialog.querySelector(initialFocus)?.focus({ preventScroll: true });
    window.addEventListener('keydown', guard, true);
    return () => { window.removeEventListener('keydown', guard, true); dialog.close(); };
  }, []);
  return <dialog ref={ref} aria-label={label} className={className} closedby={dismissOnBackdrop ? 'any' : undefined} onCancel={event => {
    event.preventDefault();
    event.stopPropagation();
    if (!ref.current.querySelector('form[aria-busy=true]')) onCancel();
  }}>{children}</dialog>;
}

// Text inputs, selects and textareas all read and update the same field.
// Checkboxes and other non-string inputs use change directly.
export function inputsFor(values, change) {
  return key => ({ value: values[key], onChange: event => change(key, event.target.value) });
}

export function useFields(initial) {
  const [values, setValues] = useState(initial);
  const change = (key, value) => setValues(previous => ({ ...previous, [key]: value }));
  return { values, setValues, change, input: inputsFor(values, change) };
}

// Two submit events can arrive before React disables the form. Take only
// one, and leave all of the user's entries in place for a retry. Disabling
// the form drops keyboard focus, so a refusal gives it back.
export function useSubmission(save, onError) {
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const refused = useRef(null);
  useLayoutEffect(() => {
    if (saving) return;
    returnFocus(refused.current);
    refused.current = null;
  }, [saving]);
  const run = async (...args) => {
    if (pending.current) return;
    pending.current = true;
    refused.current = null;
    const focused = document.activeElement;
    setError('');
    setSaving(true);
    try { await save(...args); }
    catch (problem) {
      refused.current = focused;
      setError(problem?.message || String(problem));
      onError?.(problem);
    }
    finally { pending.current = false; setSaving(false); }
  };
  const submit = event => { event.preventDefault(); return run(); };
  return { submit, run, saving, error, setError };
}

export function EditorForm({ children, className, onSubmit, onCancel, cancelLabel = 'Cancel', submitLabel, submitDisabled = false, submitVariant = 'primary', savingLabel, actions, submitId, afterSubmit, clearErrorOnChange, ...props }) {
  const { submit, saving, error, setError } = useSubmission(onSubmit);
  return <form className={className ? `editor ${className}` : 'editor'} onSubmit={submit} aria-busy={saving}
    onChange={clearErrorOnChange && error ? () => setError('') : undefined} {...props}>
    <fieldset disabled={saving}>
      {children}
      <FormError>{error}</FormError>
      <div className="editor-actions">
        {actions}
        {onCancel && <Button variant="text" onClick={onCancel}>{cancelLabel}</Button>}
        <Button id={submitId} type="submit" variant={submitVariant} disabled={saving || submitDisabled}>{saving && savingLabel ? savingLabel : submitLabel}</Button>
        {afterSubmit}
      </div>
    </fieldset>
  </form>;
}
