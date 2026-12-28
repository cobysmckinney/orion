import assert from "node:assert/strict";
import test from "node:test";
import { WINDOWS_TOOLS } from "../src/optional-skills/windows.js";
import { WINDOWS_WORKFLOWS } from "../src/optional-skills/windows-workflows.js";
import { validateToolSchema } from "../src/tool-schema.js";

const skills = ["windows-client", "windows-server", "windows-rollout"];
const tools = Object.fromEntries(WINDOWS_TOOLS.map(({ definition, run }) => [definition.function.name, run]));
const interpret = tools.windows_update_code;
const review = tools.windows_maintenance_review;
const window = Object.freeze({ remaining_minutes: 60, work_minutes: 30, validation_minutes: 10, rollback_minutes: 20 });
const plan = Object.freeze({ role: "client", servicing: "idle", reboot: "none_reported", workload: "ready", window });

test("all Windows workflows use the portable tools and explain evidence and storage limits", () => {
  assert.deepEqual(Object.keys(WINDOWS_WORKFLOWS), skills);
  assert.deepEqual(Object.keys(tools).sort(), ["windows_maintenance_review", "windows_restart_timeline", "windows_rollout_summary", "windows_update_code"]);
  for (const { definition, label } of WINDOWS_TOOLS) {
    assert.deepEqual(definition.optionalSkills, definition.function.name === "windows_rollout_summary" ? ["windows-rollout"] : skills);
    assert.match(label, /^\w+ing /);
    assert.equal(definition.function.parameters.additionalProperties, false);
    validateToolSchema(definition.function.parameters);
  }
  for (const [id, [description, ...steps]] of Object.entries(WINDOWS_WORKFLOWS)) {
    assert.match(description, /^Use /);
    assert.ok(description.length <= 170 && steps.length >= 4 && steps.length <= 7);
    const text = steps.join(" ");
    for (const { definition } of WINDOWS_TOOLS) if (definition.optionalSkills.includes(id)) assert.ok(text.includes(definition.function.name));
    assert.match(text, /available and permitted/);
    assert.match(text, /host_facts.*save/);
    assert.match(text, /event_log_query saves full matches/);
    assert.match(text, /health_check_run/);
    assert.doesNotMatch(text, /run_shell|run_remote|host_test|host_list|health_baseline/);
  }
});

test("rollout percentages include devices without results and reject overlapping totals", () => {
  const summarize = tools.windows_rollout_summary;
  const counts = { target: 100, verified: 78, failed: 5, pending: 10 };
  assert.deepEqual(summarize(counts), { ...counts, unknown: 7, verified_percent: 78, failed_percent: 5, unverified: 22,
    note: "Percentages use the entire target group. Compare with the agreed rollout criteria." });
  for (const extra of [{ target: 0 }, { verified: -1 }, { pending: 0.3 }, { failed: 30 }, { host: "other" }]) {
    assert.ok(summarize({ ...counts, ...extra }).error);
  }
});

test("Windows Update results keep their operation-specific meaning and Microsoft source", () => {
  const expected = {
    "0x00240005": "WU_S_REBOOT_REQUIRED", "0x00240006": "WU_S_ALREADY_INSTALLED",
    "0x80240016": "WU_E_INSTALL_NOT_ALLOWED", "0x80240017": "WU_E_NOT_APPLICABLE",
    "0x8024001E": "WU_E_SERVICE_STOP", "0x8024001F": "WU_E_NO_CONNECTION",
    "0x80240020": "WU_E_NO_INTERACTIVE_USER", "0x80240022": "WU_E_ALL_UPDATES_FAILED",
    "0x80240024": "WU_E_NO_UPDATE", "0x8024002E": "WU_E_WU_DISABLED", "0x80240034": "WU_E_DOWNLOAD_FAILED",
    "0x8024200D": "WU_E_UH_NEEDANOTHERDOWNLOAD", "0x80242016": "WU_E_UH_POSTREBOOTUNEXPECTEDSTATE",
    "0x80244017": "WU_E_PT_HTTP_STATUS_DENIED", "0x8024401C": "WU_E_PT_HTTP_STATUS_REQUEST_TIMEOUT",
    "0x80244022": "WU_E_PT_HTTP_STATUS_SERVICE_UNAVAIL", "0x80246007": "WU_E_DM_NOTDOWNLOADED",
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

test("MSI failures preserve the original stage and do not conflate cancellation, packaging and policy", () => {
  const expected = {
    1601: "ERROR_INSTALL_SERVICE_FAILURE", 1602: "ERROR_INSTALL_USEREXIT", 1605: "ERROR_UNKNOWN_PRODUCT",
    1612: "ERROR_INSTALL_SOURCE_ABSENT", 1620: "ERROR_INSTALL_PACKAGE_INVALID", 1622: "ERROR_INSTALL_LOG_FAILURE",
    1633: "ERROR_INSTALL_PLATFORM_UNSUPPORTED", 1639: "ERROR_INVALID_COMMAND_LINE", 1642: "ERROR_PATCH_TARGET_NOT_FOUND",
  };
  for (const [code, symbol] of Object.entries(expected)) {
    const result = interpret({ code });
    assert.equal(result.symbol, symbol);
    assert.equal(result.family, "Windows Installer");
    assert.ok(result.check && result.meaning);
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

const timeline = tools.windows_restart_timeline;
const times = Object.freeze({ installed_at: "2026-11-01T01:45:00-07:00", last_boot: "2026-11-01T01:15:00.0000000-08:00",
  observed_at: "2026-11-01T09:31:00Z", detected_at: "2026-11-01T09:30:00Z" });

test("restart evidence spans time zones and repeated local times without implying update success", () => {
  const observed = timeline(times);
  assert.equal(observed.boot_after_install, true);
  assert.equal(observed.detection_after_both, true);
  assert.match(observed.note, /cannot establish.*success/);
  const earlier = timeline({ ...times, last_boot: "2026-11-01T08:30:00Z" });
  assert.equal(earlier.boot_after_install, false);
  assert.equal(earlier.detection_after_both, true);
  const unconfirmed = timeline({ ...times, detected_at: "2026-11-01T08:52:00Z" });
  assert.equal(unconfirmed.boot_after_install, true);
  assert.equal(unconfirmed.detection_after_both, false);
  const { detected_at, ...withoutDetection } = times;
  assert.equal(timeline(withoutDetection).detection_after_both, null);
  const tied = timeline({ ...times, last_boot: "2026-11-01T08:45:00.0001234Z" });
  assert.equal(tied.boot_after_install, null);
  assert.match(tied.check, /Tied/);
  const stale = timeline({ ...times, installed_at: "2026-11-02T08:45:00Z" });
  assert.equal(stale.boot_after_install, null);
  assert.equal(stale.detection_after_both, null);
  assert.match(stale.check, /after the target/);
});

test("time evidence rejects ambiguous, impossible and contradictory observations without exposing inputs", () => {
  for (const installed_at of ["2025-02-29T23:59:59Z", "2026-06-31T12:45:03Z", "2026-03-03T24:00:00Z",
    "2026-01-01T12:30:00", "2026-10-12T08:45:00.123", "2026-10-12T08:45:00-00:00", "2026-10-12T08:45:00+20:30",
    "2026-11-01T12:15:00.000Z private", "2026-11-01T16:00:00Z\n", null]) {
    const refusal = timeline({ ...times, installed_at });
    assert.deepEqual(Object.keys(refusal), ["error"]);
    assert.doesNotMatch(refusal.error, /private/);
  }
  assert.match(timeline({ ...times, observed_at: "2026-11-01T09:00:00Z" }).error, /later than its observation/);
  assert.ok(timeline({ ...times, detected_at: "13:30" }).error);
  assert.ok(timeline({ ...times, computer: "private" }).error);
  assert.equal(timeline({ ...times, installed_at: "2024-02-29T23:59:59.999+14:00" }).boot_after_install, true);
});

test("review accounts for every role and returns fresh, bounded advice", () => {
  const roles = {
    client: [/user/, /version/], cluster_node: [/quorum.*capacity.*drain/, /placement.*availability/],
    domain_controller: [/replication.*DNS/, /sign-in/], file_server: [/SMB.*writes/, /shares/],
    hyper_v: [/guest.*capacity/, /storage/], iis: [/application pools/, /transaction/],
    rd_session_host: [/disconnected sessions/, /sign-in/], sql_availability_replica: [/synchronization/, /data movement/],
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
