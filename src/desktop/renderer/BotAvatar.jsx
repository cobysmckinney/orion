import React, { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { botAccentStyle, botLook, facePaint, MAIN_BOT } from './bot-appearance.js';
import { createBotMotion } from './bot-motion.js';
import { faceShape } from './bot-shape.js';
import { localBotPreferences, mirrorBotPreferences, missingBotPreferences } from './bot-preferences.js';
import { useLatest } from './ui.jsx';

const EMPTY_LOOKS = {};
const Profiles = createContext({ lookFor: botLook, animate: true, motion: createBotMotion() });
export const useBotProfiles = () => useContext(Profiles);
export const SpeakingBot = createContext(MAIN_BOT);

// Keep the distinguishing suffix visible even when the name is truncated.
export function BotBadge({ bot }) {
  if (bot.id === MAIN_BOT) return <span className="main-label">Main</span>;
  return bot.qualifiedName ? <span className="main-label" title={`@${bot.handle}`}>~{bot.id}</span> : null;
}

export function BotOwner({ bot }) {
  if (!bot.qualifiedName) return <span className="truncate" title={bot.handle && `@${bot.handle}`}>{bot.name}</span>;
  return <span className="bot-owner inline-row" title={bot.qualifiedName}>
    <span className="truncate">{bot.name}</span> <BotBadge bot={bot} />
  </span>;
}

// The same ordered writer and optimistic preview as the theme control.
// Wait for a real settings read before migrating legacy window storage.
export function BotProfiles({ preferences, saved, onPreferences, activeId, children }) {
  const [local] = useState(localBotPreferences);
  const [motion] = useState(createBotMotion);
  const migrated = useRef(false);
  useEffect(() => {
    if (!saved) return;
    if (!migrated.current) {
      migrated.current = true;
      const changes = missingBotPreferences(preferences, local);
      if (Object.keys(changes).length) onPreferences(changes);
    }
    mirrorBotPreferences(saved);
  }, [saved]);
  const looks = preferences.botLooks ?? local.botLooks ?? EMPTY_LOOKS;
  const animate = preferences.animateBots ?? local.animateBots ?? true;
  const latest = useLatest(looks);
  const profiles = useMemo(() => {
    const chosen = new Map(Object.entries(looks).map(([id, look]) => [id, botLook(id, look)]));
    return {
      motion, animate, setAnimate: value => onPreferences({ animateBots: value }),
      lookFor: (id = MAIN_BOT) => chosen.get(id) ?? botLook(id),
      saveLook(id, look, editor) {
        // Two profile completions may land before the next render.
        const next = { ...latest.current };
        if (look) next[id] = botLook(id, look);
        else delete next[id];
        latest.current = next;
        return onPreferences({ botLooks: next }, editor);
      },
    };
  }, [looks, animate, motion, onPreferences]);
  // Dialogs mounted on document.body share the active bot's accent too.
  const { color } = profiles.lookFor(activeId);
  useLayoutEffect(() => {
    const root = document.documentElement.style;
    const variables = botAccentStyle(color);
    for (const [key, value] of Object.entries(variables)) root.setProperty(key, value);
    return () => { for (const key of Object.keys(variables)) root.removeProperty(key); };
  }, [color]);
  return <Profiles.Provider value={profiles}>{children}</Profiles.Provider>;
}

// Keep gaze, blinks and individual eye gestures in the face's local
// coordinates so they follow custom shapes. Old replies stay still.
export const BotAvatar = memo(function BotAvatar({ id, look, size = 40, state = 'still', preview, paused, reply }) {
  const { lookFor, animate, motion } = useBotProfiles();
  const speaker = useContext(SpeakingBot);
  const owner = id ?? speaker ?? MAIN_BOT;
  const { shape, color } = look ?? lookFor(owner);
  const face = useMemo(() => faceShape(shape), [shape]);
  const { path, tilt, gaze, x, y } = face;
  const { fill, eyes, edge } = facePaint(color);
  const play = useCallback(head => preview ? preview(head, null, state) : motion(head, owner, state, reply),
    [preview, motion, owner, state, reply]);
  const moving = animate && !paused && state !== 'still';
  return <svg className={`bot-avatar face-${state}${animate || state === 'still' ? '' : ' face-still'}`} aria-hidden="true"
    width={size} height={size} viewBox="0 0 64 64" fill="none">
    <g className="sway" ref={moving ? play : null}><g transform={`rotate(${tilt} 32 32)`}>
      <path d={path} fill={fill} stroke={edge ? 'var(--line-strong)' : undefined} vectorEffect="non-scaling-stroke" />
      <g transform={`translate(${x} ${y}) rotate(${gaze}) scale(${face.eyes})`} stroke={eyes} strokeLinecap="round">
        <g className="turn-eyes"><g className="glance">
          {state === 'done'
            ? <>
              <path className="smile" strokeWidth="5.25" d="M-11 1.75 Q-7 -6 -2.7 1.75 M3.5 1.25 Q7.25 -6.6 11.25 1.25" />
              <path className="sparkles" opacity="0" fill={eyes} stroke="none"
                d="M-7.5 -8 Q-6 -1.5 -1 0 Q-6 1.5 -7.5 8 Q-9 1.5 -14 0 Q-9 -1.5 -7.5 -8Z M7.5 -8 Q9 -1.5 14 0 Q9 1.5 7.5 8 Q6 1.5 1 0 Q6 -1.5 7.5 -8Z" />
              <path className="cheeks" opacity=".55" strokeWidth="3" d="M-14 6h3 M11 6h3" />
            </>
            : <g className="lids">
              <path className="eye-left" strokeWidth="6.6" d="M-7.5 -4 Q-7.5 0 -7.5 4" />
              <path className="eye-right" strokeWidth="6.6" d="M7.5 -4 Q7.5 0 7.5 4" />
            </g>}
        </g></g>
      </g>
    </g></g>
  </svg>;
});
