import React, { useEffect, useState } from 'react';
import { Button } from './ui.jsx';
import { EditorForm } from './EditorForm.jsx';
import { BotAvatar } from './BotAvatar.jsx';
import { createBotMotion } from './bot-motion.js';
import { AvatarCustomizer, PreviewActivity } from './AvatarCustomizer.jsx';
import { botAccentStyle, BOT_PALETTE, colorHex, SHAPES, EXPRESSIONS } from './bot-appearance.js';
import { randomLook } from './bot-editor.js';
import { Icon, IconButton } from './Icons.jsx';

const HOLD_MS = [2300, 3300, 4150, 2800, 2200];

// Round and geometric silhouettes first, followed by the softer shapes.
// Store the shape's original index, regardless of its place in the grid.
const SHAPE_NAMES = [0, 2, 6, 7, 4, 3, 1, 5, 8, 9, 10].map(id => [SHAPES[id].name, id]);
const SWATCHES = Object.entries(BOT_PALETTE);

// One Tab stop per palette. Arrows follow the visible columns, with
// the shape editor in the last cell as a separate button.
function Palette({ part, look, onChange, onCustomize }) {
  const shapes = part === 'shape';
  const choices = shapes ? SHAPE_NAMES : SWATCHES;
  const selected = choices.findIndex(([, value]) => shapes ? value === look.shape : colorHex(value) === colorHex(look.color));
  const choose = index => onChange({ ...look, [part]: choices[index][1] });
  const navigate = event => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const buttons = event.currentTarget.children;
    const index = Array.prototype.indexOf.call(buttons, event.target);
    const row = getComputedStyle(event.currentTarget).gridTemplateColumns.split(' ').length;
    const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -row, ArrowDown: row, Home: -index, End: buttons.length - 1 - index }[event.key];
    if (index < 0 || !Number.isInteger(offset)) return;
    event.preventDefault();
    const next = (index + offset + buttons.length) % buttons.length;
    buttons[next].focus();
    if (next < choices.length) choose(next);
  };
  return <div className={shapes ? 'avatar-shapes' : 'avatar-colors'} role="group" aria-label={shapes ? 'Shape' : 'Color'}
    aria-description="Use arrow keys to choose a preset." onKeyDown={navigate}>
    {choices.map(([name, value], index) => <button type="button" key={name} title={name} aria-label={name}
      aria-pressed={selected === index} tabIndex={Math.max(0, selected) === index ? 0 : -1}
      onClick={() => choose(index)} style={shapes ? undefined : { backgroundColor: colorHex(value) }}>
      {shapes && <BotAvatar size={36} look={{ ...look, shape: value }} />}
    </button>)}
    {shapes && <button type="button" className="custom-shape" aria-haspopup="dialog" aria-label="Custom shape"
      aria-pressed={selected < 0} title="Custom shape" onClick={onCustomize}>
      {selected < 0 && <BotAvatar size={36} look={look} />}
      <Icon name="sliders" size={19} />
    </button>}
  </div>;
}

// Shared by the editor and the full-size preview. Only Play all needs a
// clock. The bot doing real work gets its expression from its live status.
export function AvatarPicker({ look, onChange, name, onExpand, compact, children }) {
  const [motion] = useState(createBotMotion);
  const [pose, setPose] = useState(compact ? 0 : 2);
  const [replay, setReplay] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [customizing, setCustomizing] = useState(false);
  const customize = () => { setPlaying(false); setCustomizing(true); };
  const close = () => setCustomizing(false);
  const [state] = EXPRESSIONS[pose];
  const preview = (index, playAll = false) => {
    setPlaying(playAll);
    if (index === pose) setReplay(value => value + 1);
    setPose(index);
  };
  useEffect(() => {
    if (!playing) return undefined;
    const timer = setTimeout(() => {
      if (pose + 1 === EXPRESSIONS.length) setPlaying(false);
      else setPose(pose + 1);
    }, HOLD_MS[pose]);
    return () => clearTimeout(timer);
  }, [playing, pose]);
  const large = !onExpand;
  const avatar = <BotAvatar key={replay} preview={motion} look={look} size={large ? 180 : compact ? 90 : 102} state={state} />;
  return <div className={large ? 'avatar-picker expanded' : compact ? 'avatar-picker compact' : 'avatar-picker'}>
    <div className="avatar-preview vstack">
      {large ? avatar : <>
        <button type="button" className="preview-button" onClick={onExpand} title="Preview expressions" aria-label="Preview expressions">{avatar}</button>
        {!compact && <PreviewActivity pose={pose} onChange={preview} />}
      </>}
    </div>
    {children}
    <div className="avatar-options">
      {large && <div className="bot-section-head">
        <h2>{name || 'Your bot'}</h2>
        <Button small onClick={() => playing ? setPlaying(false) : preview(0, true)}>
          <Icon name={playing ? 'stop' : 'play'} size={15} />{playing ? 'Stop preview' : 'Play all'}
        </Button>
      </div>}
      <div className="bot-section-head"><strong>{compact ? 'Avatar' : 'Shape'}</strong>
        <IconButton icon="dice" label="Pick a random look" onClick={() => onChange(randomLook(look))} /></div>
      <Palette part="shape" look={look} onChange={onChange} onCustomize={customize} />
      {!compact && <strong>Color</strong>}
      <Palette part="color" look={look} onChange={onChange} />
    </div>
    {customizing && <AvatarCustomizer look={look} initialPose={pose} onCancel={close} onUse={next => { onChange(next); close(); }} />}
    {large && <div className="avatar-expressions" role="group" aria-label="Preview activity">
      {EXPRESSIONS.map(([id, label], index) => <button type="button" key={id} aria-pressed={state === id} onClick={() => preview(index)}>
        <BotAvatar key={replay} preview={motion} paused={state !== id} size={56} look={look} state={id} /><span>{label}</span>
      </button>)}
    </div>}
  </div>;
}

export function AvatarEditor({ name, initial, onSave, onCancel, children }) {
  const [look, setLook] = useState(initial);
  const [saved, setSaved] = useState(null);
  const submit = async () => {
    setSaved(null);
    await onSave(look);
    setSaved(look);
  };
  return <EditorForm className="avatar-editor" aria-label="Bot appearance" style={botAccentStyle(look.color)}
    onSubmit={submit} submitLabel="Use this look" onCancel={onCancel} cancelLabel={saved === look ? 'Done' : 'Cancel'}>
    <AvatarPicker name={name} look={look} onChange={setLook} />
    {children}
    {saved === look && <p role="status" className="page-note">Appearance saved.</p>}
  </EditorForm>;
}
