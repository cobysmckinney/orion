import React from 'react';

// The same face as the app icon, without taskbar padding.
const mark = new URL('../icons/orion-mark.png', import.meta.url).href;

export function LogoMark({ size = 24 }) {
  return <img className="logo-mark" src={mark} width={size} height={size} alt="" draggable={false} />;
}
