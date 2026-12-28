// Tanium Gateway. A user chooses the trusted API host once at sign-in.
// Keep it with the key in secure storage. No tool input supplies the
// destination, query text, sensors, target lists or credentials.
import { APP_INFO } from "./directory.js";
import { instantMs } from "../core/instant.js";
import { AppProblem, appToken } from "./request.js";
import { action } from "./services-common.js";

const gatewayPath = "/plugin/products/gateway/graphql";
const invalidHost = () => new AppProblem("Enter the approved Tanium API hostname or its HTTPS Gateway URL. Check the address with your administrator.", "invalid");

export function taniumHost(input) {
  if (typeof input !== "string" || input.length > 320) throw invalidHost();
  // Validate before URL parsing. Reject encoded characters, IP literals,
  // ports, credentials, mixed-script lookalikes and paths other than Gateway.
  const match = /^(?:https:\/\/)?([a-zA-Z0-9.-]+)(?:\/|\/plugin\/products\/gateway\/graphql\/?)?$/.exec(input.trim());
  if (!match) throw invalidHost();
  const host = match[1].toLowerCase();
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) || label.startsWith("xn--")) ||
      !/^[a-z]{2,63}$/.test(labels.at(-1)) || labels.at(-1) === "localhost") throw invalidHost();
  if (host.endsWith(".cloud.tanium.com") && !host.endsWith("-api.cloud.tanium.com")) {
    throw new AppProblem("Use the Tanium Cloud API hostname ending in -api.cloud.tanium.com.", "invalid");
  }
  return host;
}

const invalidResponse = () => new AppProblem("Tanium Gateway returned an incomplete result. Check the module, ID and read permissions.");
const invalidId = () => new AppProblem("Use the ID of a specific Tanium report or patch deployment.", "invalid");
const reportId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const numericId = /^[1-9][0-9]{0,19}$/;

async function query(request, document, variables = {}) {
  const result = await request({ method: "POST", body: { query: document, variables } });
  if (result?.errors !== undefined && (!Array.isArray(result.errors) || result.errors.length)) {
    // GraphQL errors can embed private names, input values and a server trace.
    throw new AppProblem("Tanium Gateway could not complete the query. Check the module, ID and permissions for this API token.", "permissions");
  }
  if (!result?.data || typeof result.data !== "object" || Array.isArray(result.data)) throw invalidResponse();
  return result.data;
}

// Select just the fields used for a maintenance review. In particular, no
// author names, device identities, group names, patch lists or raw rows.
const identity = "query GizmoConnection { currentUserContext { user { id } } }";
const deployment = `query GizmoPatch($id: ID!) {
  patchDeployment(ref: {id: $id}) {
    id platform restart status type updatedTime stoppedTime
    schedule { type startTime endTime overrideMaintenanceWindows }
  }
}`;
const report = `query GizmoReport($id: ID!) {
  report(ref: {id: $id}) { id createdTime modifiedTime viewDetails { columns { name } } }
}`;
const results = `query GizmoReportSummary($id: ID!, $first: Int) {
  reportResultData(id: $id, first: $first, summarize: true) {
    edges { node { count columns { values } } }
    viewDetails { columns { name } }
    pageInfo { hasNextPage }
  }
}`;

function date(value) {
  if (value === null) return null;
  const timestamp = instantMs(value);
  if (!Number.isFinite(timestamp)) throw invalidResponse();
  return new Date(timestamp).toISOString();
}

function code(value) {
  if (typeof value !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(value)) throw invalidResponse();
  return value;
}

function flag(value) {
  if (typeof value !== "boolean") throw invalidResponse();
  return value;
}

async function patchStatus({ id }, request) {
  if (!numericId.test(id)) throw invalidId();
  const row = (await query(request, deployment, { id })).patchDeployment;
  if (row?.id !== id) throw invalidResponse();
  const window = row.schedule;
  return {
    id, platform: code(row.platform), status: code(row.status), type: code(row.type), restart: flag(row.restart),
    updated_at: date(row.updatedTime), stopped_at: date(row.stoppedTime),
    schedule: window === null ? null : { type: code(window?.type), start: date(window.startTime), end: date(window.endTime),
      overrides_maintenance_windows: flag(window.overrideMaintenanceWindows) },
  };
}

// Only return predefined bucket labels. Unknown column headings, missing
// data, hostnames, user-defined status text and IDs never become output.
const statusNames = new Set(["status", "deployment status", "patch status", "installation status", "install status",
  "update status", "reboot required", "pending reboot", "restart required", "reboot pending", "compliance status",
  "patch compliance", "patch compliance status", "reboot status", "restart status", "deployment state", "pending restart"]);
const statuses = new Set(["installed", "not installed", "installing", "complete", "completed", "success", "succeeded",
  "failed", "error", "pending", "pending reboot", "reboot required", "restart required", "pending restart", "in progress",
  "unknown", "not applicable", "applicable", "compliant", "non-compliant", "noncompliant", "yes", "no", "true", "false"]);
const normalize = value => typeof value === "string" ? value.trim().toLowerCase().replaceAll("_", " ") : "";

function columnsFor(row) {
  const columns = row?.viewDetails?.columns;
  if (!Array.isArray(columns) || !columns.length || columns.length > 256 ||
      columns.some(column => typeof column?.name !== "string" || !column.name.trim())) throw invalidResponse();
  return columns.map(column => normalize(column.name));
}

async function reportInfo({ id }, request) {
  if (!reportId.test(id)) throw invalidId();
  const row = (await query(request, report, { id })).report;
  if (row?.id !== id) throw invalidResponse();
  const columns = columnsFor(row);
  return { id, created_at: date(row.createdTime), definition_modified_at: date(row.modifiedTime),
    column_count: columns.length, status_columns: columns.filter(key => statusNames.has(key)) };
}

async function reportSummary({ id, limit }, request) {
  if (!reportId.test(id)) throw invalidId();
  const row = (await query(request, results, { id, first: limit })).reportResultData;
  const columns = columnsFor(row);
  if (!Array.isArray(row.edges)) throw invalidResponse();
  const indices = columns.flatMap((name, index) => statusNames.has(name) ? [index] : []);
  const counts = indices.map(index => ({ column: columns[index], position: index + 1, totals: {} }));
  let rows = 0;
  for (const edge of row.edges.slice(0, limit)) {
    const node = edge?.node;
    if (!Number.isSafeInteger(node?.count) || node.count < 1 || !Number.isSafeInteger(rows + node.count) ||
        !Array.isArray(node.columns) || node.columns.length !== columns.length) throw invalidResponse();
    rows += node.count;
    for (const [i, index] of indices.entries()) {
      const values = node.columns[index]?.values;
      const value = Array.isArray(values) && values.length === 1 ? normalize(values[0]) : "";
      const key = statuses.has(value) ? value : "other";
      const totals = counts[i].totals;
      totals[key] = (totals[key] ?? 0) + node.count;
    }
  }
  // The server can return a short page even when more groups exist.
  const truncated = flag(row.pageInfo?.hasNextPage) || row.edges.length > limit;
  const note = [
    truncated && "Partial sample only. More grouped rows exist.",
    "Counts describe report rows, which can include repeated devices.",
    counts.length ? "Each status column is counted separately. Other includes unrecognized or missing values."
      : "No recognized status columns. Only the row count is available.",
  ].filter(Boolean).join(" ");
  return { id, rows, grouped_rows: Math.min(limit, row.edges.length), truncated, counts, note };
}

export const TANIUM_APP = {
  ...APP_INFO.tanium,
  setup: "Requires Tanium Gateway. Use a read-only API token. Reporting and Patch permissions control which reports and deployments you can open.",
  help: "https://docs.tanium.com/en/user-guides/shared-services-and-extensions/tanium-gateway/2026h1/overview",
  auth: "tanium",
  credential: input => ({ host: taniumHost(input?.host), accessToken: appToken(input?.accessToken) }),
  endpoint: credential => "https://" + taniumHost(credential.host) + gatewayPath,
  async check(request) {
    try {
      const data = await query(request, identity);
      const id = data.currentUserContext?.user?.id;
      if (typeof id !== "string" || !numericId.test(id)) throw invalidResponse();
      return "Tanium Gateway";
    } catch (error) {
      if (error instanceof AppProblem && ["expired", "permissions", "rate_limited", "timeout"].includes(error.reason)) throw error;
      throw new AppProblem("Couldn’t verify Tanium Gateway. Check the API hostname, trusted HTTPS connection and whether Gateway is enabled.");
    }
  },
  actions: {
    get_patch_deployment: action("Read a known numeric Patch deployment id, restart setting and maintenance schedule. Requires Patch Deployment read.", ["id"], [], patchStatus),
    get_report: action("Check a known report UUID id, definition dates and recognized status columns. Requires Reporting.", ["id"], [], reportInfo),
    get_report_summary: action("Summarize up to limit grouped rows from report UUID id, with counts for standard status columns. Check truncated. No raw rows.", ["id"], [], reportSummary),
  },
};
