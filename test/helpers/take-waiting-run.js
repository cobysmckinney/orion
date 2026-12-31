// A process that tries to take a continued run, for test/waiting-runs-desktop.test.js.
const { openContinue } = await import("../../src/waiting-runs.js");
process.send("ready");
process.once("message", async ({ id, ticket }) => {
  const entry = await openContinue(id, ticket);
  process.send({ taken: Boolean(entry) }, () => process.disconnect());
});
