import React, { useEffect, useRef, useState } from 'react';
import { Button } from './ui.jsx';
import { readPassage, selectedPassage, showPassage } from './reply-quote.js';

export function ReplyQuote({ conversationId, quote, problem, onChange, onError }) {
  const [selection, setSelection] = useState(null);
  const action = useRef(null);
  useEffect(() => {
    if (!conversationId) return;
    const changed = () => {
      if (action.current && document.activeElement === action.current) return;
      setSelection(selectedPassage() ?? null);
    };
    const tab = event => {
      if (event.key !== 'Tab' || event.shiftKey || event.defaultPrevented || !action.current || !selectedPassage()) return;
      if (document.activeElement === action.current) return;
      event.preventDefault();
      action.current.focus({ preventScroll: true });
    };
    document.addEventListener('selectionchange', changed);
    document.addEventListener('keydown', tab);
    return () => {
      document.removeEventListener('selectionchange', changed);
      document.removeEventListener('keydown', tab);
    };
  }, [conversationId]);
  const choose = async () => {
    try {
      const value = await readPassage(selection, conversationId);
      getSelection().removeAllRanges();
      setSelection(null);
      onChange(value);
    } catch (error) { onError(error); }
  };
  return <>
    {selection && <button id="quote-selection" ref={action} type="button" className="button"
      onMouseDown={event => event.preventDefault()} onClick={choose}
      onBlur={() => setSelection(selectedPassage() ?? null)}>Quote in reply</button>}
    {quote && <div className="reply-quote">
      <blockquote>{quote.text}</blockquote>
      <div className="wrap-row">
        <Button small variant="text" disabled={quote.conversationId !== conversationId}
          onClick={() => showPassage(quote).catch(onError)}>Go to source</Button>
        <Button small variant="text" onClick={() => onChange(null)}>Remove quote</Button>
      </div>
      {problem && <p role="alert" className="caption">{problem}</p>}
    </div>}
  </>;
}
