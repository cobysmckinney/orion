// One tool-free request through the normal provider. In a chat, follow its
// selected model, runtime session and usage accounting. Desktop profile
// edits outside a chat use the configured default.
import { readTunables } from "../config.js";
import { createUsageTracker } from "../usage.js";
import { balancedLlmCall } from "../load-balancer.js";
import { cappedTuning } from "./output-cap.js";

export async function sideRequest(prompt, signal, { maxTokens = 2_000, retries } = {}, ctx = null) {
  // An optional request outside a chat must never use an implicit endpoint
  // while the user is still setting up a provider.
  if (!ctx && (!process.env.MODEL?.trim() ||
      ((process.env.MODEL_RUNTIME || "api") === "api" && !process.env.API_URL?.trim()))) return null;
  const { tunables } = readTunables();
  const tracker = ctx?.usage ?? createUsageTracker();
  const recordUsage = tracker.forRequest({ prices: tunables.prices, model: ctx ? ctx.currentModel() : process.env.MODEL });
  const callApi = ctx ? ctx.callApi : balancedLlmCall;
  const reply = await callApi([{ role: "user", content: prompt }], () => {}, signal, {
    mode: "bridge", tools: [],
    tuning: cappedTuning(tunables, maxTokens, ctx?.selection),
    timeoutMs: tunables.requestTimeoutMs, retries: retries ?? tunables.requestRetries, runtimeSession: ctx?.runtimeSessions,
  });
  if (recordUsage(reply?.usage) && ctx) ctx.publishUsage();
  return reply;
}
