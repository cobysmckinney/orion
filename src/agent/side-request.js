// One tool-free request through the normal provider. In a chat, follow its
// selected model, runtime session and usage accounting. Desktop profile
// edits outside a chat use the configured default.
import { readTunables } from "../config.js";
import { createUsageTracker } from "../usage.js";
import { balancedLlmCall } from "../load-balancer.js";
import { cappedTuning } from "./output-cap.js";

// Each failed attempt and the final reply belong to the same originating
// chat. Side requests never calibrate the conversation's context window.
export function sideUsageRecorder(ctx, tunables) {
  const tracker = ctx?.usage ?? createUsageTracker();
  const generation = ctx?.generation;
  const record = tracker.forRequest({ prices: tunables.prices, model: ctx ? ctx.currentModel() : process.env.MODEL });
  return reported => {
    if (record(reported) && ctx && !ctx.closed && ctx.generation === generation) ctx.publishUsage();
  };
}

export async function sideRequest(prompt, signal, { maxTokens = 2_000, retries } = {}, ctx = null) {
  // An optional request outside a chat must never use an implicit endpoint
  // while the user is still setting up a provider.
  if (!ctx && (!process.env.MODEL?.trim() ||
      ((process.env.MODEL_RUNTIME || "api") === "api" && !process.env.API_URL?.trim()))) return null;
  const { tunables } = readTunables();
  const recordUsage = sideUsageRecorder(ctx, tunables);
  const callApi = ctx ? ctx.callApi : balancedLlmCall;
  const reply = await callApi([{ role: "user", content: prompt }], () => {}, signal, {
    mode: "bridge", tools: [], onRejectedUsage: recordUsage,
    tuning: cappedTuning(tunables, maxTokens, ctx?.selection),
    timeoutMs: tunables.requestTimeoutMs, retries: retries ?? tunables.requestRetries, runtimeSession: ctx?.runtimeSessions,
  });
  recordUsage(reply?.usage);
  return reply;
}
