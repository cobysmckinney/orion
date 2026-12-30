import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

fixtureHome("windows-events-tool");
const events = await import("../src/windows-events.js");
const { writeOutputFile, OUTPUT_DIR } = await import("../src/output-files.js");
const memory = await import("../src/memory.js");
const { isToolFailure } = await import("../src/tool-results.js");
const feature = (await import("../src/features/windows-events.js")).default;

const windows = process.platform === "win32";

test("message normalization collapses variable parts", () => {
  const a = events.normalizeMessage("The service {12345678-1234-1234-1234-123456789abc} terminated with error 0x80070005 after 42 seconds at 2026-11-24T10:00:00Z from 10.0.0.5");
  const b = events.normalizeMessage("The service {87654321-4321-4321-4321-cba987654321} terminated with error 0x8007000E after 7 seconds at 2026-11-23T09:15:30Z from 192.168.1.20");
  assert.equal(a, b);
  assert.match(a, /<guid>.*<hex>.*<n> seconds.*<time>.*<ip>/);
  assert.equal(events.normalizeMessage("User S-1-5-21-1-2-3-1001 logged on at 11/24/2026 3:15:00 PM"), "User <sid> logged on at <date> <time>");
  assert.ok(events.normalizeMessage("x".repeat(1000)).length <= 300);
  assert.equal(events.normalizeMessage(null), "");
});

const sample = [
  { time: "2026-11-24T10:00:00Z", level: 2, provider: "Service Control Manager", id: 7000, record_id: 1, log: "System", message: "The Foo service failed to start due to error 1053." },
  { time: "2026-11-24T11:00:00Z", level: 2, provider: "Service Control Manager", id: 7000, record_id: 2, log: "System", message: "The Foo service failed to start due to error 1068." },
  { time: "2026-11-24T09:00:00Z", level: 1, provider: "Microsoft-Windows-Kernel-Power", id: 41, record_id: 3, log: "System", message: "The system has rebooted without cleanly shutting down first." },
  { time: "2026-11-24T08:00:00Z", level: 3, provider: "Service Control Manager", id: 7031, record_id: 4, log: "System", message: "The Bar service terminated unexpectedly. It has done this 1 time(s)." },
];

test("a long message is normalized like its whole text, wherever its start is cut", () => {
  const parts = ["{12345678-1234-1234-1234-123456789abc}", "2026-11-24 10:00:00", "10:15 PM", "S-1-5-21-1-2-3", "0x80070005", "10.0.0.5:443", "word", "1,234.5", "   \r\n\t"];
  for (let pad = 0; pad < 60; pad++) {
    const text = "x".repeat(pad) + " " + Array.from({ length: 160 }, (_, i) => parts[(i * 7 + pad) % parts.length]).join(" ");
    // A limit past the end of the text always reads all of it.
    const whole = events.normalizeMessage(text, 100_000);
    for (const limit of [40, 300]) {
      assert.equal(events.normalizeMessage(text, limit), whole.length > limit ? `${whole.slice(0, limit - 1)}…` : whole);
    }
  }
  const spaced = `start${" ".repeat(5_000)}end`;
  assert.equal(events.normalizeMessage(spaced), "start end");
});

test("grouping by provider/id with counts, levels, time range and representative message", () => {
  const { groups, totals } = events.groupEvents(sample);
  assert.equal(totals.events, 4);
  assert.equal(totals.groups, 3);
  assert.deepEqual(totals.by_level, { error: 2, critical: 1, warning: 1 });
  assert.equal(totals.first, "2026-11-24T08:00:00Z");
  assert.equal(totals.last, "2026-11-24T11:00:00Z");
  const scm = groups[0];
  assert.equal(scm.provider, "Service Control Manager");
  assert.equal(scm.id, 7000);
  assert.equal(scm.count, 2);
  assert.equal(scm.first, "2026-11-24T10:00:00Z");
  assert.equal(scm.last, "2026-11-24T11:00:00Z");
  assert.equal(scm.variants, 1, "messages differing only in numbers group together");
  assert.equal(scm.message, "The Foo service failed to start due to error <n>.");
  const byProvider = events.groupEvents(sample, { groupBy: "provider" });
  assert.equal(byProvider.groups[0].count, 3);
  assert.equal(byProvider.groups[0].level, "error");
  assert.deepEqual(byProvider.groups[0].ids.sort(), [7000, 7031]);
  assert.equal(events.groupEvents(sample, { groupBy: "id" }).groups.length, 3);
  assert.equal(events.groupEvents(sample, { groupBy: "none" }).groups.length, 4);
  assert.equal(events.groupEvents(sample, { top: 1 }).groups.length, 1);
});

test("query arguments are validated", () => {
  assert.throws(() => events.normalizeQuery({}), /log is required/);
  assert.throws(() => events.normalizeQuery({ logs: ["System"] }), /log is required/, "one log per query, as the tool's schema says");
  assert.throws(() => events.normalizeQuery({ log: "System", computer: "server01" }), /local computer/);
  assert.equal(events.normalizeQuery({ log: "System", computer: hostname() }).logs[0], "System");
  assert.throws(() => events.normalizeQuery({ log: "System", levels: ["fatal"] }), /levels/);
  assert.throws(() => events.normalizeQuery({ log: "System", max_events: 20_001 }), /max_events/);
  assert.throws(() => events.normalizeQuery({ log: "System", group_by: "message" }), /group_by/);
  assert.throws(() => events.normalizeQuery({ log: "System", start: "2026-11-24T10:00:00Z", end: "2026-11-24T09:00:00Z" }), /after start/);
  const query = events.normalizeQuery({ log: "Microsoft-Windows-TaskScheduler/Operational", levels: ["error", "information"], since_hours: 2 });
  assert.deepEqual(query.levels.sort(), [0, 2, 4]);
  assert.equal(query.maxEvents, 2_000);
  assert.ok(Date.now() - Date.parse(query.start) < 2 * 3_600_000 + 60_000);
});

test("the event query sends its time window as epoch milliseconds, never as date text", async () => {
  const query = events.normalizeQuery({ log: "System", start: "2026-11-24T10:00:00Z", end: "2026-11-24T12:30:00.250Z" });
  const params = events.eventQueryParams(query);
  assert.equal(params.start_ms, Date.UTC(2026, 10, 24, 10));
  assert.equal(params.end_ms, Date.UTC(2026, 10, 24, 12, 30, 0, 250));
  assert.equal(params.start, undefined);
  assert.equal(params.end, undefined);
  assert.equal(events.eventQueryParams(events.normalizeQuery({ log: "System", since_hours: 1 })).end_ms, null);
  // The script reads them as numbers, the same on every PowerShell edition.
  let script = "";
  await events.fetchEvents(query, { run: async (loader) => {
    const path = Buffer.from(/FromBase64String\('([^']+)'\)/.exec(loader)[1], "base64").toString("utf8");
    script = readFileSync(path, "utf8");
    return { error: "stopped by the test" };
  } });
  assert.match(script, /StartTime = \[DateTimeOffset\]::FromUnixTimeMilliseconds\(\[long\]\$params\.start_ms\)\.LocalDateTime/);
  assert.match(script, /EndTime = \[DateTimeOffset\]::FromUnixTimeMilliseconds\(\[long\]\$params\.end_ms\)\.LocalDateTime/);
  assert.doesNotMatch(script, /\[datetime\]::Parse\(\$params/);
  assert.match(script, /\$params = ConvertFrom-EdithJson \(/);
});

test("event guidance scopes a confirmed fix only when the user asks to remember it", () => {
  assert.match(feature.guidance, /If the user asks to remember a confirmed fix, .*memory_save.*memory_scope/);
});

test("known fixes come from memories scoped to the event's provider/id", () => {
  const scope = events.eventMemoryScope("Service Control Manager", 7000);
  assert.equal(scope, "event-service-control-manager-7000");
  assert.ok(events.eventMemoryScope("Microsoft-Windows-" + "Very-Long-Provider-Name-".repeat(5), 12345).length <= 64);
  assert.match(events.eventMemoryScope("Microsoft-Windows-" + "Very-Long-Provider-Name-".repeat(5), 12345), /-12345$/);
  memory.saveMemory({ name: "fix-foo-service", description: "Foo service 7000: set dependency", content: "sc.exe config Foo depend= Bar fixed it.", application: scope });
  memory.saveMemory({ name: "unrelated", description: "other", content: "x" });
  memory.saveMemory({ name: "temporary-fix", description: "One day", content: "obsolete", application: scope, valid_through: "2001-03-12" });
  const { groups } = events.groupEvents(sample);
  const fixes = events.knownFixesFor(groups);
  assert.equal(fixes.length, 1);
  assert.equal(fixes[0].event, "Service Control Manager/7000");
  assert.equal(fixes[0].memory, "fix-foo-service");
  // The scope is a valid memory_search application slug.
  assert.equal(memory.searchMemories("foo", 5, { application: scope })[0].name, "fix-foo-service");
});

test("known fixes redact older memories before clipping a preview", () => {
  const group = { provider: "Service Control Manager", id: 7000 };
  const entry = { status: "active", name: "old-fix", application: events.eventMemoryScope(group.provider, group.id),
    description: "Service password=synthetic-secret", content: "x".repeat(280) + " password=synthetic-long-secret" };
  const [fix] = events.knownFixesFor([group], [entry]);
  assert.doesNotMatch(JSON.stringify(fix), /synthetic/);
  assert.match(fix.description, /Service/);
  assert.match(entry.content, /synthetic-long-secret/);
});

function eventReply(result, lines) {
  return async (loader) => {
    // The loader reads script.ps1 from the private temp dir; write the fake result there.
    const path = /FromBase64String\('([^']+)'\)/.exec(loader)[1];
    const directory = Buffer.from(path, "base64").toString("utf8").replace(/[\\/]script\.ps1$/, "");
    if (lines !== undefined) writeFileSync(join(directory, "events.jsonl"), lines);
    writeFileSync(join(directory, "result.json"), JSON.stringify(result));
    return { stdout: "edith-done" };
  };
}

test("a historical end without a start selects the preceding day", () => {
  const end = "2020-04-01T04:05:06.250Z";
  const query = events.normalizeQuery({ log: "System", end, since_hours: 1 });
  assert.equal(query.end, end);
  assert.equal(query.start, "2020-03-31T04:05:06.250Z");
});

test("an incomplete event file cannot turn a failed collection into a healthy check", async () => {
  const { runHealthChecks } = await import("../src/health.js");
  const valid = JSON.stringify(sample[0]);
  for (const [count, text] of [[1, undefined], [2, valid], [2, valid + "\n{"], [1, "null"], [1, "{}"]]) {
    const run = eventReply({ status: "ok", count }, text);
    const query = await events.queryEventLog({ log: "System" }, { run, memories: [] });
    assert.match(query.error ?? "", /incomplete/i);
    assert.equal(query.matched, undefined);
    const report = await runHealthChecks({ checks: ["event_errors"], run });
    assert.equal(report.results[0].status, "error");
  }
  for (const status of ["ok", "empty"]) {
    const result = await events.queryEventLog({ log: "System" }, { run: eventReply({ status, count: 0 }, ""), memories: [] });
    assert.equal(result.matched, 0);
    assert.equal(result.error, undefined);
  }
  for (const reply of [{}, { status: "unknown", count: 0 }, { status: "ok", count: 0 }]) {
    const result = await events.queryEventLog({ log: "System" }, { run: eventReply(reply), memories: [] });
    assert.match(result.error ?? "", /incomplete/i);
  }
});

async function eventHealth(rows) {
  const { runHealthChecks } = await import("../src/health.js");
  const run = eventReply({ status: "ok", count: rows.length }, rows.map(row => JSON.stringify(row)).join("\n"));
  return runHealthChecks({ checks: ["event_errors"], thresholds: { event_error_warn: 6000 }, run });
}

test("a rare critical event remains visible to drift when frequent errors fill the top groups", async () => {
  const { diffResults } = await import("../src/health.js");
  const critical = sample[2];
  const before = await eventHealth([critical]);
  const frequent = Array.from({ length: 120 }, (_, i) => ({ ...sample[0], id: 1000 + Math.floor(i / 2), record_id: i + 10 }));
  const crowded = await eventHealth([...frequent, critical]);
  const [result] = crowded.results;
  assert.equal(result.metrics.groups, 61);
  assert.equal(result.metrics.top.length, 10);
  assert.equal(result.metrics.critical, 1);
  assert.equal(result.metrics.errors, 120);
  assert.deepEqual(result.items, ["System: Microsoft-Windows-Kernel-Power/41"]);
  assert.deepEqual(diffResults(before.results, crowded.results), []);
  const bothLogs = await eventHealth([critical, { ...critical, record_id: 8 }, { ...critical, log: "Application" }]);
  assert.deepEqual(bothLogs.results[0].items, ["Application: Microsoft-Windows-Kernel-Power/41", "System: Microsoft-Windows-Kernel-Power/41"]);
  const gone = await eventHealth(frequent);
  assert.deepEqual(diffResults(crowded.results, gone.results).find(change => change.type === "drift").removed, result.items);
});

test("a capped event fetch cannot establish a recovery, and a source it did not hold is reported with that doubt", async () => {
  const health = await import("../src/health.js");
  const complete = await eventHealth([sample[2]]);
  const capped = await eventHealth(Array.from({ length: 5000 }, (_, record_id) => ({ ...sample[0], record_id })));
  assert.equal(capped.results[0].status, "warn", "an incomplete sample cannot prove the event count is below the threshold");
  assert.equal(capped.results[0].metrics.truncated, true);
  assert.match(capped.results[0].message, /sample limit reached/);
  assert.deepEqual(health.diffResults(complete.results, capped.results), []);
  const path = join(health.HEALTH_DIR, "event-baseline.json");
  health.saveBaseline(capped, path);
  const baseline = health.readBaseline(path);
  assert.equal(baseline.checks.event_errors.metrics.truncated, true);
  const [drift, ...others] = health.diffResults(baseline.checks, complete.results).filter(change => change.type === "drift");
  assert.deepEqual([drift.added, drift.removed, others], [complete.results[0].items, [], []]);
  assert.match(drift.message, /critical event source not in the earlier partial sample: System: Microsoft-Windows-Kernel-Power\/41/);
});

test("a log that stays at its sample limit still reports a critical source it had not shown before", async () => {
  const { diffResults } = await import("../src/health.js");
  const busy = Array.from({ length: 5000 }, (_, record_id) => ({ ...sample[0], record_id }));
  const before = await eventHealth(busy);
  const after = await eventHealth([sample[2], ...busy.slice(1)]);
  assert.equal(before.results[0].metrics.truncated && after.results[0].metrics.truncated, true);
  assert.deepEqual(diffResults(before.results, after.results).map(change => change.added), [after.results[0].items]);
  assert.deepEqual(diffResults(after.results, after.results), []);
});

test("queryEventLog groups, filters and writes the full events file (fake PowerShell)", async () => {
  const lines = sample.map((event) => JSON.stringify(event)).join("\n");
  const run = eventReply({ status: "ok", count: sample.length }, lines);
  const result = await events.queryEventLog({ log: "System", contains: "service", max_events: 4 }, { run, writeOutput: writeOutputFile, memories: [] });
  assert.equal(result.fetched, 4);
  assert.equal(result.matched, 3);
  assert.equal(result.truncated, true);
  assert.equal(result.full_output_truncated, undefined);
  assert.match(result.note, /max_events/);
  assert.match(result.contains_filter, /3 of 4/);
  assert.equal(result.groups[0].memory_scope, "event-service-control-manager-7000");
  assert.ok(result.full_output_path.startsWith(OUTPUT_DIR));
  const written = readFileSync(result.full_output_path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(written.length, 3);
  assert.deepEqual(Object.keys(written[0]).sort(), ["id", "level", "log", "message", "provider", "record_id", "time"]);
  assert.equal(written[0].level, "error");
});

test("event file omissions leave the fetch limit and match counts alone", async () => {
  const rows = sample.map(event => ({ ...event, message: event.message + " 🚀✓" }));
  const run = eventReply({ status: "ok", count: rows.length }, rows.map(event => JSON.stringify(event)).join("\n"));
  const query = writeOutput => events.queryEventLog({ log: "System", contains: "service", max_events: 5 },
    { run, writeOutput, memories: [] });
  const simulated = await query(() => ({ path: "events.jsonl", truncated: true }));
  assert.equal(simulated.full_output_truncated, true);
  assert.equal(simulated.full_output_path, "events.jsonl");
  assert.equal(simulated.truncated, false);
  assert.doesNotMatch(simulated.note ?? "", /max_events/);
  assert.equal(simulated.matched, 3);

  const first = JSON.stringify({ ...rows[0], level: "error" }) + "\n";
  const saved = await query(entry => writeOutputFile({ ...entry, maxBytes: Buffer.byteLength(first) + 8 }));
  assert.equal(saved.full_output_truncated, true);
  assert.equal(saved.truncated, false);
  assert.equal(saved.matched, 3);
  assert.equal(readFileSync(saved.full_output_path, "utf8"), first);
});

test("event queries distinguish no successful host from a partial collection and zero matches", async () => {
  const { addHost } = await import("../src/hosts.js");
  addHost({ name: "web01", address: "web01.example", tags: ["mixed"] });
  addHost({ name: "lin01", address: "lin01.example", transport: "ssh", tags: ["mixed"] });
  const query = (host, run) => feature.handlers.event_log_query({ log: "System", host }, { run });
  const empty = eventReply({ status: "empty", count: 0 }, "");
  const failed = await query("tag:mixed", eventReply({ status: "denied" }));
  assert.equal(isToolFailure(failed), true);
  assert.equal(failed.succeeded, 0);
  assert.equal(failed.results[0].needs_admin, true);
  assert.match(failed.results[1].error, /WinRM/);
  const mixed = await query("tag:mixed", empty);
  assert.equal(isToolFailure(mixed), false);
  assert.equal(mixed.partial, true);
  assert.equal(mixed.succeeded, 1);
  assert.equal(mixed.results[0].matched, 0);
  assert.match(mixed.results[1].error, /WinRM/);
  const success = await query("web01", empty);
  assert.equal(isToolFailure(success), false);
  assert.equal(success.partial, undefined);
  assert.equal(success.succeeded, 1);
  assert.equal(success.results[0].matched, 0);
  const thrown = await query("web01", async () => { throw new Error("offline"); });
  assert.equal(isToolFailure(thrown), true);
  assert.deepEqual(thrown.results, [{ host: "web01", error: "offline" }]);
  await assert.rejects(query("web01", async () => { throw new DOMException("stopped", "AbortError"); }), { name: "AbortError" });
});

test("real query of the System log for the last 24 hours succeeds", { skip: !windows, timeout: 120_000 }, async () => {
  const result = await feature.handlers.event_log_query({ log: "System", since_hours: 24, max_events: 500 });
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.log, "System");
  assert.ok(Number.isInteger(result.matched));
  assert.ok(Array.isArray(result.groups));
  assert.equal(result.groups_total >= result.groups.length, true);
  if (result.matched > 0) {
    const written = readFileSync(result.full_output_path, "utf8").trim().split("\n");
    assert.equal(written.length, result.matched);
    const first = JSON.parse(written[0]);
    for (const key of ["time", "level", "provider", "id", "record_id", "message"]) assert.ok(key in first, key);
    assert.ok(result.groups[0].count >= 1 && typeof result.groups[0].message === "string");
  } else {
    assert.equal(result.full_output_path, undefined);
  }
});

test("an empty result is not an error", { skip: !windows, timeout: 60_000 }, async () => {
  const result = await events.queryEventLog({ log: "System", event_ids: [65_000], since_hours: 1 });
  assert.equal(result.error, undefined);
  assert.equal(result.matched, 0);
  assert.deepEqual(result.groups, []);
});

test("the Security log reports that it needs administrator rights when not elevated", { skip: !windows, timeout: 60_000 }, async () => {
  const { runPowerShellScript } = await import("../src/powershell-run.js");
  const probe = await runPowerShellScript("([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)");
  const elevated = /True/.test(probe.stdout ?? "");
  const result = await events.queryEventLog({ log: "Security", since_hours: 1, max_events: 10 });
  if (elevated) assert.equal(result.error, undefined);
  else {
    assert.equal(result.needs_admin, true);
    assert.match(result.error, /administrator/);
  }
});

test("a missing log is a clear error", { skip: !windows, timeout: 60_000 }, async () => {
  const result = await events.queryEventLog({ log: "No-Such-Log-Gizmo" });
  assert.match(result.error, /No event log named/);
});

test("event_log_list lists logs with record counts", { skip: !windows, timeout: 60_000 }, async () => {
  const result = await feature.handlers.event_log_list({ filter: "System" });
  assert.equal(result.count, 1);
  assert.equal(result.logs[0].name, "System");
  assert.equal(typeof result.logs[0].enabled, "boolean");
  assert.match((await feature.handlers.event_log_list({ filter: "bad;name" })).error, /filter/);
});

test("event log tools are read-only", () => {
  assert.deepEqual(feature.readOnly.sort(), ["event_log_list", "event_log_query"]);
});
