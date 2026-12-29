// Each name is the head animation in bot-motion.css. The gaze and eyelids
// follow it, but only the head finishing a cycle can cue the next gesture.
export const GESTURES = {
  idle: ['peek', 'stretch', 'watch', 'grin', 'curious'],
  thinking: ['ponder', 'weigh', 'recall', 'idea'],
  working: ['read', 'type', 'compare', 'inspect'],
  waiting: ['listen', 'question', 'lean-in', 'attentive'],
  done: ['nod', 'hop', 'twinkle', 'wink', 'bow'],
};

// Use the whole set before refilling. Keep the last two out of the next
// draw even across refills, so a long task never falls into an A-B-A loop.
function draw(track, state, random) {
  if (!track.remaining.size) track.remaining = new Set(GESTURES[state]);
  const choices = [...track.remaining].filter(name => !track.recent.includes(name));
  const gesture = choices[Math.floor(random() * choices.length)];
  track.remaining.delete(gesture);
  track.recent = [gesture, track.recent[0]];
  return gesture;
}

// A bot's live copies (roster, header and reply) share one performance.
// A picker has its own, so trying a look never advances the real bot.
// CSS drives the clock. Still faces and reduced motion produce no events.
export function createBotMotion(random = Math.random) {
  const tracks = new Map();
  return (head, id, state, reply = false) => {
    const key = id + '/' + state;
    if (!tracks.has(key)) tracks.set(key, { heads: new Map(), remaining: new Set(), recent: [] });
    const track = tracks.get(key);
    function align(node, time) {
      const elapsed = track.start === null ? track.stagger : time - track.start;
      node.style.setProperty('--offset', -Math.round(elapsed) + 'ms');
    }
    function show(node) {
      node.dataset.gesture = track.gesture;
      node.style.setProperty('--pace', track.pace);
      align(node, node.ownerDocument.timeline.currentTime);
    }
    function advance(first) {
      track.gesture = draw(track, state, random);
      track.pace = (.94 + random() * .12).toFixed(3);
      // Stagger even identically shaped neighbours. Previews start at
      // the beginning so the short Play all sample includes the gesture.
      track.stagger = first && id && state === 'idle' ? random() * 5000 : 0;
      track.start = null;
      // The row and header can reach Done before the reply. Match its
      // finish without restarting any older replies still on screen.
      for (const [node, isReply] of track.heads) {
        if (state !== 'done' || !isReply) show(node);
      }
    }
    function onMotion(event) {
      // Other copies can finish the old gesture in the very same frame.
      if (event.target !== head || event.animationName !== 'bot-' + track.gesture) return;
      // CSS restarts animations when a hidden view reappears. Join the
      // first visible copy's clock, even if the gesture has already ended.
      if (event.type === 'animationstart') {
        const start = head.getAnimations()[0]?.startTime;
        if (start == null) return;
        track.start ??= start - track.stagger;
        align(head, start);
        return;
      }
      advance(false);
    }
    // A new reply can finish while the last one is still smiling.
    // A view joining later simply picks up the latest finish in place.
    if (!track.heads.size || (reply && state === 'done')) advance(true);
    track.heads.set(head, reply);
    show(head);
    head.addEventListener('animationstart', onMotion);
    if (state !== 'done') head.addEventListener('animationiteration', onMotion);
    return () => {
      head.removeEventListener('animationstart', onMotion);
      head.removeEventListener('animationiteration', onMotion);
      track.heads.delete(head);
      delete head.dataset.gesture;
      head.style.removeProperty('--pace');
      head.style.removeProperty('--offset');
    };
  };
}
