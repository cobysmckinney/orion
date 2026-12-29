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

export async function withBackgroundModel(ctx, route, signal, run, { optional = false } = {}) {
  const { provider } = route;
  while (busy.has(provider)) {
    if (optional) return null;
    await once(busy.get(provider), "free", { signal });
    if (backgroundRoute(ctx).identity !== route.identity) throw new Error("The model provider changed.");
  }
  signal.throwIfAborted();
  const slot = new EventTarget();
  busy.set(provider, slot);
  try { return await run(); }
  finally {
    busy.delete(provider);
    slot.dispatchEvent(new Event("free"));
  }
}
