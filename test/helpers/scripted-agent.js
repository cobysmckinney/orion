// A real agent whose model is a local function. Nothing here can reach a
// provider, so offline comparisons use it instead of the eval's own runs.
export function scriptedAgent(createAgent, ui, respond, dependencies = {}) {
  return createAgent(ui, { ...dependencies, executeLlmCall: respond });
}
