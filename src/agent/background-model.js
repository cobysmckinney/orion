// Foreground calls never enter this queue. Share one background slot per
// provider across chats. An optional summary can use its local record if a
// review already owns the slot. A review can wait for a running summary.
import { createHash } from "node:crypto";
import { once } from "node:events";

const busy = new Map();
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function backgroundRoute(ctx) {
  const { kind, endpoints } = ctx.contextEndpoints();
  const provider = digest([kind, endpoints.map(e => [e.id, e.apiUrl, e.dialect])]);
  const identity = digest([provider, ctx.selection, ctx.currentModel(), endpoints.map(e => [e.model, e.apiKey])]);
  return { identity, provider, kind };
}

// A due follow-up that found a busy provider can ask for one fresh scan
// before the next review. Store only the wake-up function, never a prompt,
// an opportunity or a permission. Foreground requests never wait here.
function release(provider, slot) {
  const wake = slot.wake;
  let released = false;
  const finish = () => {
    if (released) return;
    released = true;
    if (busy.get(provider) === slot) busy.delete(provider);
    slot.dispatchEvent(new Event("free"));
  };
  if (!wake) return finish();
  slot.offered = true;
  // A slow disk scan must not keep a free provider idle indefinitely.
  // A review woken after acquisition observes the new slot as usual.
  const timer = setTimeout(finish, 1_000);
  timer.unref();
  const done = () => { clearTimeout(timer); finish(); };
  Promise.resolve().then(wake).then(done, done);
}

export async function withBackgroundModel(ctx, route, signal, run, { optional = false, whenFree } = {}) {
  const { provider } = route;
  while (busy.has(provider)) {
    const slot = busy.get(provider);
    if (slot.offered && slot.wake === whenFree) break;
    if (optional) {
      if (whenFree && !slot.wake) slot.wake = whenFree;
      return null;
    }
    await once(slot, "free", { signal });
    if (backgroundRoute(ctx).identity !== route.identity) throw new Error("The model provider changed.");
  }
  signal.throwIfAborted();
  const slot = new EventTarget();
  busy.set(provider, slot);
  try { return await run(); }
  finally { release(provider, slot); }
}
