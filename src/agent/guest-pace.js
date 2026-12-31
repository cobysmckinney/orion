// Guests that work side by side share one model provider. Once it limits
// their requests, the rest go one at a time instead of failing together.
import { waitOrAbort } from "../abortable-sleep.js";

// A used-up quota does not clear by waiting, so it is not a rate limit here.
const isRateLimit = error => error?.status === 429 && !error.usageLimit && error.failureKind !== "usage_limit";

// A guest that would only start now cannot finish, and the lead still needs
// the rest of the time for its answer.
const outOfTime = () => Object.assign(new Error("The request ran out of time before this guest's turn."), { subagentStop: true, outOfTime: true });

// expired: whether the group's time budget is used up. Returns run(send, { signal, onWait }): sends one request. send gets a
// callback for a rate limit that it is already retrying by itself.
export function guestPace({ expired = () => false } = {}) {
  const active = new Set(), waiting = [];
  let limited = false;
  const slowDown = () => { limited = true; };
  const free = () => !limited || !active.size;

  function begin(request) {
    active.add(request);
    if (active.size > 1) for (const item of active) item.shared = true;
  }

  function finish(request) {
    active.delete(request);
    if (waiting.length && expired()) {
      for (const { refuse } of waiting.splice(0)) refuse(outOfTime());
    }
    while (waiting.length && free()) {
      const next = waiting.shift();
      begin(next.request);
      next.start();
    }
  }

  async function enter(signal, onWait) {
    const request = { shared: false };
    if (free()) {
      begin(request);
      return request;
    }
    const { promise, resolve, reject } = Promise.withResolvers();
    const entry = { request, start: resolve, refuse: reject };
    waiting.push(entry);
    onWait?.();
    try { await waitOrAbort(promise, signal); } catch (error) {
      const at = waiting.indexOf(entry);
      if (at >= 0) waiting.splice(at, 1);
      else if (active.has(request)) finish(request);
      throw error;
    }
    return request;
  }

  return async function run(send, { signal, onWait } = {}) {
    const request = await enter(signal, onWait);
    try { return await send(slowDown); } catch (error) {
      if (!isRateLimit(error)) throw error;
      slowDown();
      // Alone it gets what a single guest would have had, and no more.
      if (!request.shared || signal?.aborted) throw error;
    } finally { finish(request); }
    if (expired()) throw outOfTime();
    const alone = await enter(signal, onWait);
    try { return await send(slowDown); } finally { finish(alone); }
  };
}
