// The request's context budget: how many characters a frame's requests may
// take, from the model's context window as currently known
// (src/context-window.js), and the notes the chat shows about it.
//   readRequestTunables()          a request's settings, with its budget
//   contextEndpoints(selection)    the endpoints the next request may use
//   requestProfile(mode, tunables, selection)  the model profile requests
//                                  are built with (src/model-profiles.js)
//   adoptUserInstructions(frame, error, messages, selection)  after a
//                                  refused system message (#791)
//   applyContextBudget(tunables)   sets tunables.maxContextChars / contextBudget
//   refreshContextBudget(frame)    before a frame's first request
// adoptStatedLimit(error) saves a limit the server stated when it refused a
// request as too long (used by the loop, src/agent/turn-loop.js).
import { readTunables } from "../config.js";
import { resolveContextBudget, describeContextBudget, UNKNOWN_WINDOW_TOKENS, ENVISION_REQUEST_CHARS } from "../context-window.js";
import { planProfile, requestPlan } from "../load-balancer.js";
import { readProviders, configuredWindow, endpointProvider, providerWindow, setProviderWindow } from "../providers.js";
import { providerLabel, refusesInstructionRole } from "../request-failure.js";
import { recordDiagnostic } from "../diagnostics.js";

// Endpoints (address and model) that refused a request for its system or
// developer message (#791): from then on, in this process, they get the
// instructions as user text. Shared by every chat of the process.
const refusedInstructions = new Set();
const planKey = (plan) => `${plan?.endpoint?.apiUrl ?? process.env.API_URL ?? ""}\n${plan?.model ?? process.env.MODEL ?? ""}`;

// A request the server refused as too long, stating its limit: the limit
// is saved for that provider's model and used from the next request on.
// Nothing is resent, so the request's single retry budget is untouched.
export function adoptStatedLimit(error) {
  const endpoint = error?.endpoint;
  if (error?.failureKind !== "context_overflow" || !error.statedLimit || !endpoint?.model) return error;
  try {
    const provider = endpointProvider(readProviders(), endpoint);
    if (!provider || (provider.kind ?? "api") !== "api" || providerWindow(provider, endpoint.model) === error.statedLimit) return error;
    setProviderWindow(provider.id, endpoint.model, error.statedLimit);
  } catch { return error; }
  error.message = `The server reports a ${error.statedLimit.toLocaleString("en-US")}-token limit for ${endpoint.model}; Gizmo now uses it. Send the message again.`;
  return error;
}

export function installContextBudget(ctx) {
  const { ui, usage } = ctx;

  function readRequestTunables() {
    const { tunables, warnings } = readTunables();
    applyContextBudget(tunables);
    // Every problem in the config (MAX_TOOL_ROUNDS's too) is in warnings,
    // shown once when it appears rather than on every request.
    ctx.refreshLimits();
    for (const warning of ctx.newConfigWarnings(warnings)) {
      ui.activity(`Configuration warning: ${warning}`, "warning");
      // The desktop shows them in Settings (#756), not in the chat.
      if (!ui.configWarnings) ui.message("SYSTEM", warning);
    }
    ui.configWarnings?.(warnings);
    return tunables;
  }

  // The endpoints where the next request may start and their runtime kind.
  // A quota backup limits the same request, but stays out of model discovery
  // and /context window until it replaces a disabled primary.
  //   selection: whose model (a subagent's own { providerId, model }); by
  //   default the chat's. state: the saved providers, for their windows.
  function contextEndpoints(selection = ctx.selection) {
    const plan = planFor(selection);
    // All routes are APIs, even a stand-in for a local sign-in.
    const kind = plan?.routes?.length ? "api" : plan?.endpoint?.kind ?? (process.env.MODEL_RUNTIME || "api");
    const endpoints = plan?.routes?.length ? plan.routes : plan?.endpoint ? [plan.endpoint]
      : [{ dialect: process.env.API_DIALECT, apiUrl: process.env.API_URL, apiKey: process.env.API_KEY, model: plan?.model ?? process.env.MODEL }];
    return { kind, endpoints, backup: plan?.backup ?? null, state: plan?.state ?? null };
  }

  // The model profile (src/model-profiles.js) of the requests a frame
  // sends: its provider's (the chat's own, a subagent's own, or the
  // process-wide one), in the frame's tool mode, with PROMPT_CACHING.
  // Read once per frame (see rootRequestContext).
  function requestProfile(mode, tunables, selection = ctx.selection) {
    const plan = planFor(selection);
    return planProfile(plan, process.env, { toolMode: mode, promptCaching: tunables?.promptCaching === true,
      refusesInstructions: refusedInstructions.has(planKey(plan)) });
  }

  function planFor(selection) {
    try { return requestPlan(process.env, readProviders, selection); } catch { return null; /* the endpoint's own kind decides */ }
  }

  // A frame's request was refused for its system or developer message
  // (#791). Its endpoint gets the instructions as user text from now on, and
  // the frame chooses its profile again. True once per frame: the caller
  // builds the request again and sends it once more. Nothing had streamed,
  // so nothing is shown twice.
  //   selection: whose model the frame uses (a subagent's own); by default
  //   the chat's.
  function adoptUserInstructions(turn, error, messages, selection = ctx.selection) {
    const role = messages?.[0]?.role;
    if (turn.instructionsAsUser || !["system", "developer"].includes(role) || !refusesInstructionRole(error)) return false;
    turn.instructionsAsUser = true;
    refusedInstructions.add(planKey(planFor(selection)));
    turn.modelProfile = null;
    recordDiagnostic("instruction_role_refused", { mode: role });
    turn.sink.activity(`The provider refused Gizmo's ${role} message, so its instructions go as user text from now on.`, "warning");
    return true;
  }

  // Apply the window precedence (src/context-window.js) separately at each
  // endpoint. A saved window on one can be smaller than a listing on another.
  // Keep the limiting endpoint for the model picker, never in the tunables.
  function setRequestBudget(tunables, plan) {
    function candidate(endpoint, runtime) {
      const budget = resolveContextBudget(tunables, {
        configured: configuredWindow(plan.state, [endpoint]),
        detected: runtime === "api" ? ctx.contextWindows?.known([endpoint]) : null,
        charsPerToken: usage.charsPerToken,
        runtime,
        requestLimit: runtime === "api" && endpoint.dialect === "envision" ? ENVISION_REQUEST_CHARS : null,
      });
      return { endpoint, budget };
    }
    const candidates = plan.endpoints.map(endpoint => candidate(endpoint, plan.kind));
    if (plan.backup) candidates.push(candidate(plan.backup, "api"));
    const smallest = candidates.reduce((a, b) => b.budget.chars < a.budget.chars ? b : a);
    tunables.maxContextChars = smallest.budget.chars;
    tunables.contextBudget = smallest.budget;
    return smallest;
  }

  function applyContextBudget(tunables, plan = null) {
    const target = plan ?? (ctx.contextWindows ? contextEndpoints() : {
      kind: process.env.MODEL_RUNTIME || "api", endpoints: [{ dialect: process.env.API_DIALECT }],
    });
    return setRequestBudget(tunables, target).budget;
  }

  // Before a frame's first request: asks the endpoint's model listing for the
  // window (cached; a failed listing is retried later) and notes the budget
  // in Activity (as a detail: the drawer shows it under Context) whenever it
  // changes. A subagent on its own model passes its selection: its budget
  // is that model's, not the chat's.
  async function refreshContextBudget(turn, selection = ctx.selection) {
    const { tunables } = turn;
    const plan = ctx.contextWindows ? contextEndpoints(selection) : null;
    if (plan?.kind === "api" && !tunables.contextTokens && !tunables.maxContextCharsExplicit) {
      const discover = plan.endpoints.filter(endpoint => !configuredWindow(plan.state, [endpoint]));
      if (discover.length) {
        await ctx.contextWindows.refresh(discover, turn.signal);
        ctx.checkCurrent(turn.current);
      }
    }
    const { budget, endpoint } = plan ? setRequestBudget(tunables, plan)
      : { budget: tunables.contextBudget ?? applyContextBudget(tunables) };
    const modelName = turn.modelName ?? ctx.currentModel();
    const note = describeContextBudget(budget, modelName);
    if (turn.depth) turn.sink.activity(note, "detail");
    else if (note !== ctx.contextBudgetNote) {
      ctx.contextBudgetNote = note;
      ui.activity(note, "detail");
    }
    if (!turn.depth) ui.contextWindow?.(budget.source === "unknown" && plan ? unknownWindow(plan, endpoint) : null);
  }

  // An unknown window is assumed small. It is never a message in the chat
  // (#742): the activity line above says so and how to set it (a warning in
  // the terminals), and the desktop marks the model picker and lists the
  // model in Settings, AI model, where its window is set.
  function unknownWindow(plan, endpoint) {
    if (plan.endpoints.length !== 1 || !endpoint?.model) return null;
    const provider = endpointProvider(plan.state, endpoint);
    if (!provider?.id) return null;
    return { providerId: provider.id, provider: providerLabel({ name: provider.name ?? endpoint.name, apiUrl: endpoint.apiUrl }),
      model: endpoint.model, assumedTokens: UNKNOWN_WINDOW_TOKENS };
  }

  return { readRequestTunables, contextEndpoints, requestProfile, adoptUserInstructions, applyContextBudget, refreshContextBudget };
}
