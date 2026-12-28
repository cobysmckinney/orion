import assert from "node:assert/strict";
import test from "node:test";
import { WINDOWS_TOOLS, WINDOWS_WORKFLOWS } from "../src/optional-skills/windows.js";
import { validateToolSchema } from "../src/tool-schema.js";

const skills = ["windows-client", "windows-server"];
const tools = Object.fromEntries(WINDOWS_TOOLS.map(({ definition, run }) => [definition.function.name, run]));
const interpret = tools.windows_update_code;
const review = tools.windows_maintenance_review;
const window = Object.freeze({ remaining_minutes: 60, work_minutes: 30, validation_minutes: 10, rollback_minutes: 20 });
const plan = Object.freeze({ role: "client", servicing: "idle", reboot: "none_reported", workload: "ready", window });

test("both optional workflows use the portable tools and explain Windows evidence and storage limits", () => {
  assert.deepEqual(Object.keys(WINDOWS_WORKFLOWS), skills);
  assert.deepEqual(Object.keys(tools).sort(), ["windows_maintenance_review", "windows_update_code"]);
  for (const { definition, label } of WINDOWS_TOOLS) {
    assert.deepEqual(definition.optionalSkills, skills);
    assert.match(label, /^\w+ing /);
    assert.equal(definition.function.parameters.additionalProperties, false);
    validateToolSchema(definition.function.parameters);
  }
  for (const [description, ...steps] of Object.values(WINDOWS_WORKFLOWS)) {
    assert.match(description, /^Use /);
    assert.ok(description.length <= 170 && steps.length >= 4 && steps.length <= 7);
    const text = steps.join(" ");
    for (const name of Object.keys(tools)) assert.ok(text.includes(name));
    assert.match(text, /available and permitted/);
    assert.match(text, /host_facts.*save/);
    assert.match(text, /event_log_query saves full matches/);
    assert.match(text, /health_check_run/);
    assert.doesNotMatch(text, /run_shell|run_remote|host_test|host_list|health_baseline/);
  }
});

test("Windows Update results keep their operation-specific meaning and Microsoft source", () => {
  const expected = {
    "0x00240005": "WU_S_REBOOT_REQUIRED", "0x00240006": "WU_S_ALREADY_INSTALLED",
    "0x80240016": "WU_E_INSTALL_NOT_ALLOWED", "0x80240017": "WU_E_NOT_APPLICABLE",
    "0x8024402C": "WU_E_PT_WINHTTP_NAME_NOT_RESOLVED", "0x80070070": "ERROR_DISK_FULL",
    "0x800F081F": "CBS_E_SOURCE_MISSING", "0x800F0823": "CBS_E_NEW_SERVICING_STACK_REQUIRED",
    "0x800F0831": "CBS_E_STORE_CORRUPTION",
  };
  for (const [code, symbol] of Object.entries(expected)) {
    const result = interpret(Object.freeze({ code: code.toLowerCase() }));
    assert.equal(result.known, true);
    assert.equal(result.code, code);
    assert.equal(result.family, "Windows Update");
    assert.equal(result.symbol, symbol);
    assert.ok(result.meaning && result.check);
    assert.equal(new URL(result.source).origin, "https://learn.microsoft.com");
    assert.deepEqual(interpret({ code: code.toUpperCase() }), result);
  }
  assert.match(interpret({ code: "0x80240016" }).meaning, /active or .*restart/);
  assert.match(interpret({ code: "0x80240017" }).check, /architecture.*superseding/);
});

test("MSI distinguishes success, required restart, initiated restart and failed installs", () => {
  const meanings = {
    0: /success/, 1603: /without a specific cause/, 1618: /in progress/, 1619: /could not open/,
    1625: /policy/i, 1638: /different version/, 1641: /initiated a restart/, 3010: /restart is required/,
  };
  for (const [code, pattern] of Object.entries(meanings)) {
    const result = interpret({ code });
    assert.equal(result.known, true);
    assert.equal(result.family, "Windows Installer");
    assert.match(result.meaning, pattern);
    assert.match(result.source, /^https:\/\/learn\.microsoft\.com\/en-us\/windows\/win32\/msi\/error-codes$/);
  }
  assert.match(interpret({ code: "0" }).check, /version.*context/);
  for (const code of ["9999", "0x00003010", "0xDEADBEEF"]) {
    const result = interpret({ code });
    assert.equal(result.known, false);
    assert.equal(result.symbol, undefined);
    assert.equal(result.meaning, undefined);
  }
});

test("malformed, ambiguous and extra input fails without echoing its contents", () => {
  for (const args of [undefined, null, 1, [], {}, { code: "3010", log: "private" }, ...[
    3010, null, [], {}, false, "", "01", "-1", "0x1", "800F081F", "0x800F081G", "0x800F081F0", "3010\n",
    "private", "code 3010", "constructor", "1".repeat(5000),
  ].map(code => ({ code }))]) {
    const result = interpret(args);
    assert.deepEqual(Object.keys(result), ["error"]);
    assert.doesNotMatch(result.error, /private/);
    assert.ok(result.error.length < 150);
  }
});

test("review accounts for every role and returns fresh, bounded advice", () => {
  const roles = {
    client: [/user/, /version/], cluster_node: [/quorum.*capacity.*drain/, /placement.*availability/],
    domain_controller: [/replication.*DNS/, /sign-in/], file_server: [/SMB.*writes/, /shares/],
    app_server: [/dependency.*traffic/, /transaction.*latency/], other_server: [/dependencies/, /workload/],
  };
  for (const [role, [before, after]] of Object.entries(roles)) {
    const args = Object.freeze({ ...plan, role });
    const result = review(args);
    assert.equal(result.status, "review_plan");
    assert.match(result.before, before);
    assert.match(result.after, after);
    assert.equal(new URL(result.source).origin, "https://learn.microsoft.com");
    assert.match(result.note, /No change is authorized/);
    assert.ok(JSON.stringify(result).length < 1000);
    result.blockers.push("unrelated");
    result.before = "changed";
    assert.deepEqual(review(args).blockers, []);
    assert.match(review(args).before, before);
  }
});

test("the window includes work, validation and recovery, even at the exact boundary", () => {
  assert.deepEqual(review(plan).timing, { required_minutes: 60, margin_minutes: 0 });
  for (const remaining_minutes of [0, 59, 60, 61, 10080]) {
    const result = review({ ...plan, reboot: "pending", window: { ...window, remaining_minutes } });
    assert.deepEqual(result.timing, { required_minutes: 60, margin_minutes: remaining_minutes - 60 });
    assert.equal(result.status, remaining_minutes < 60 ? "hold" : "review_restart");
    assert.equal(result.reboot, "pending");
  }
});

test("known blockers take priority while retaining all unknowns and pending restart evidence", () => {
  const absent = review({ role: "unknown", servicing: "unknown", reboot: "unknown", workload: "unknown" });
  assert.equal(absent.status, "incomplete");
  assert.equal(absent.gaps.length, 5);
  assert.equal(absent.timing, null);
  assert.equal(absent.before, undefined);
  for (const key of ["role", "servicing", "reboot", "workload"]) {
    const result = review({ ...plan, [key]: "unknown" });
    assert.equal(result.status, "incomplete");
    assert.equal(result.gaps.length, 1);
  }
  for (const servicing of ["failed", "busy"]) {
    const result = review({ role: "file_server", servicing, reboot: "pending", workload: "blocked" });
    assert.equal(result.status, "hold");
    assert.equal(result.blockers.length, 2);
    assert.equal(result.gaps.length, 1);
    assert.equal(result.reboot, "pending");
  }
});

test("maintenance accepts only complete, bounded timing and enumerated evidence", () => {
  const invalid = [undefined, null, [], {}, { ...plan, host: "private" }, { ...plan, role: "constructor" },
    { ...plan, window: null }, { ...plan, window: {} }, { ...plan, window: { ...window, extra: "private" } }];
  for (const key of ["role", "servicing", "reboot", "workload"]) {
    const partial = { ...plan };
    delete partial[key];
    invalid.push(partial, { ...plan, [key]: "private" });
  }
  for (const key of Object.keys(window)) {
    const partial = { ...window };
    delete partial[key];
    invalid.push({ ...plan, window: partial });
    for (const value of [key === "remaining_minutes" ? -1 : 0, 10081, 1.5, "10", NaN, Infinity, false, null]) {
      invalid.push({ ...plan, window: { ...window, [key]: value } });
    }
  }
  for (const args of invalid) {
    const result = review(args);
    assert.deepEqual(Object.keys(result), ["error"]);
    assert.doesNotMatch(result.error, /private/);
  }
});
