import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { BotAvatar } from './BotAvatar.jsx';
import { createBotMotion } from './bot-motion.js';
import { EditorDialog } from './EditorForm.jsx';
import { Button, Field, Select } from './ui.jsx';
import { EXPRESSIONS } from './bot-appearance.js';
import { SHAPES, SHAPE_CONTROLS, shapeSettings } from './bot-shape.js';

export function PreviewActivity({ pose, onChange }) {
  return <Select value={pose} aria-label="Preview activity" onChange={event => onChange(Number(event.target.value))}>
    {EXPRESSIONS.map(([id, title], index) => <option key={id} value={index}>{title}</option>)}
  </Select>;
}

function Slider({ label, value, onChange, min = 0, max = 100, unit = '%' }) {
  return <label className="look-slider">
    <span className="spread">{label}<span aria-hidden="true">{value}{unit}</span></span>
    <input type="range" aria-label={label} min={min} max={max} value={value} aria-valuetext={value + unit}
      style={{ '--percent': (value - min) * 100 / (max - min) + '%' }}
      onChange={event => onChange(event.target.valueAsNumber)} />
  </label>;
}

function ShapeControls({ shape, color, onChange }) {
  return <>
    <Field label="Base shape">
      <Select value={shape.base} onChange={event => onChange(shapeSettings(Number(event.target.value)))}>
        {SHAPES.map(({ name }, index) => <option key={name} value={index}>
          <BotAvatar look={{ shape: index, color }} size={22} />{name}
        </option>)}
      </Select>
    </Field>
    {SHAPE_CONTROLS.map(([key, label, min, max]) => <Slider key={key} label={label} min={min} max={max}
      unit={key === 'tilt' ? '°' : '%'} value={shape[key]} onChange={value => onChange({ ...shape, [key]: value })} />)}
  </>;
}

// Closing this draft leaves the profile and its saved color untouched.
export function AvatarCustomizer({ look, initialPose, onUse, onCancel }) {
  const [motion] = useState(createBotMotion);
  const [pose, setPose] = useState(initialPose);
  const [shape, setShape] = useState(() => shapeSettings(look.shape));
  const draft = { ...look, shape };
  const reset = () => setShape(shapeSettings(shape.base));
  return createPortal(<EditorDialog className="look-dialog" label="Custom shape" onCancel={onCancel}>
    <h2>Custom shape</h2>
    <div className="look-grid">
      <div className="look-controls">
        <ShapeControls shape={shape} color={look.color} onChange={setShape} />
      </div>
      <div className="look-sample">
        <div className="avatar-preview vstack">
          <BotAvatar preview={motion} look={draft} size={156} state={EXPRESSIONS[pose][0]} />
          <PreviewActivity pose={pose} onChange={setPose} />
        </div>
      </div>
    </div>
    <div className="editor-actions">
      <Button variant="text" onClick={reset}>Reset</Button>
      <Button variant="text" onClick={onCancel}>Cancel</Button>
      <Button variant="primary" onClick={() => onUse(draft)}>Use shape</Button>
    </div>
  </EditorDialog>, document.body);
}
