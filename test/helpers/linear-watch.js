// The watch uses the real service, adapter and response validation. Only
// account storage and fetch are fixtures. Restart drops all service state.
import assert from "node:assert/strict";
import { createAppService } from "../../src/apps/service.js";
import { linear } from "../../src/apps/work-projects.js";

export function linearFixture(store) {
  const states = [{ id: "state-open", name: "Open" }, { id: "state-done", name: "Done" }, { id: "state-other", name: "In progress" }];
  const account = { app: "linear", ref: "saved-linear", account: "Delivery team", scheduled: true };
  const box = {
    calls: [], states, account,
    issue: { id: "stable-linear-issue", identifier: "ENG-42", title: "Private title", state: states[1],
      team: { states: { nodes: states, pageInfo: { hasNextPage: false } } } },
  };
  const accounts = store ?? {
    current: id => id === "linear" && account,
    list: () => new Map([["linear", account]]),
    load: async () => {
      await box.beforeLoad?.();
      return { accessToken: "private-linear-fixture" };
    },
  };
  async function fetchImpl(url, options) {
    assert.equal(url, "https://api.linear.app/graphql");
    assert.equal(options.method, "POST");
    const { query, variables } = JSON.parse(options.body);
    assert.match(query, /state \{ id name \}/);
    assert.doesNotMatch(query, /mutation|title|description|assignee/);
    box.calls.push(variables.id);
    await box.beforeResponse?.();
    // An outage throws like fetch or answers with a bare status.
    if (box.outage) return box.outage();
    return Response.json({ data: { issue: box.issue }, errors: box.errors });
  }
  box.restart = () => {
    box.service = createAppService({ accounts, catalog: [linear], fetchImpl });
    return box.service;
  };
  box.restart();
  return box;
}

export async function withLinearFixture(check) {
  const { appService } = await import("../../src/apps/index.js");
  const box = linearFixture();
  const { linearAccount, linearIssue } = appService;
  Object.assign(appService, { linearAccount: box.service.linearAccount, linearIssue: box.service.linearIssue });
  try { await check(box); }
  finally { Object.assign(appService, { linearAccount, linearIssue }); }
}
