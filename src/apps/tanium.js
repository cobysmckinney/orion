// The user chooses an API and a trusted host once at sign-in. Never probe
// a second API with the key. No tool supplies a URL, query text or sensors.
import { APP_INFO } from "./directory.js";
import { instantMs } from "../core/instant.js";
import { networkReason } from "../http-body.js";
import { chooseTaniumCertificate } from "../windows-tanium.js";
import { AppProblem, appToken } from "./request.js";
import { action } from "./services-common.js";

const gatewayPath = "/plugin/products/gateway/graphql";
const sessionPath = "/api/v2/session/current";
const invalidHost = () => new AppProblem("Enter the approved Tanium API hostname without a port or console path. HTTPS is required.", "invalid");

export function taniumHost(input, api = "gateway") {
  if (typeof input !== "string" || input.length > 320 || !["gateway", "server"].includes(api)) throw invalidHost();
  // Validate before URL parsing. Reject encoded characters, IP literals,
  // ports, credentials, mixed-script lookalikes and unrelated paths.
  const match = /^(?:https:\/\/)?([a-zA-Z0-9.-]+)(\/[a-z0-9/]+?)?\/?$/.exec(input.trim());
  if (!match) throw invalidHost();
  const paths = api === "server" ? ["/api/v2", sessionPath] : [gatewayPath];
  if (match[2] && !paths.includes(match[2])) throw invalidHost();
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

const invalidResponse = () => new AppProblem("Tanium returned an incomplete result. Check the ID and read permissions.", "incomplete");
const invalidId = () => new AppProblem("Use the ID of a specific Tanium question, report or patch deployment.", "invalid");
const reportId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const numericId = /^[1-9][0-9]{0,19}$/;

async function credential(input, { remember, scheduled, signal }, choose = chooseTaniumCertificate) {
  const cac = input?.api === "gateway-cac";
  const host = taniumHost(input?.host, cac ? "gateway" : input?.api);
  const accessToken = appToken(input.accessToken);
  if (input.c2c !== undefined && (typeof input.c2c !== "boolean" || (input.c2c && !cac))) {
    throw new AppProblem("Choose Windows CAC for cached C2C counts.", "invalid");
  }
  if (cac) {
    // Only a user-initiated connection can open the picker. The selected
    // certificate is a live, host-bound capability, never a saved grant.
    if (remember || scheduled) throw new AppProblem("A Tanium CAC connection is for this session only.", "invalid");
    const send = await choose("https://" + host + gatewayPath, signal);
    signal?.throwIfAborted();
    const granted = input.c2c ? ["gateway", "cac", "cached_compliance"] : ["gateway", "cac"];
    return { certificateHost: host, accessToken, granted, send };
  }
  // A Gateway-only reader must never use a Server key on the Gateway path.
  return input.api === "server" ? { serverHost: host, accessToken, granted: ["server"] } : { host, accessToken };
}

function gatewayEndpoint(host) {
  const url = "https://" + taniumHost(host) + gatewayPath;
  return ({ method, operation }) => method === "POST" && operation === undefined ? url : null;
}

function bindEndpoint({ host, serverHost, certificateHost, granted, send }) {
  if (certificateHost !== undefined || send !== undefined) {
    if (host !== undefined || serverHost !== undefined || typeof send !== "function" ||
        !Array.isArray(granted) || granted[0] !== "gateway" || granted[1] !== "cac" ||
        !(granted.length === 2 || (granted.length === 3 && granted[2] === "cached_compliance"))) throw invalidHost();
    return { endpoint: gatewayEndpoint(certificateHost), send, timeout: 180_000 };
  }
  if (serverHost === undefined && (granted === undefined || (Array.isArray(granted) && !granted.length))) {
    return { endpoint: gatewayEndpoint(host) };
  }
  if (host !== undefined || !Array.isArray(granted) || granted.length !== 1 || granted[0] !== "server") throw invalidHost();
  const origin = "https://" + taniumHost(serverHost, "server");
  function endpoint({ method, operation, id, limit }) {
    if (method !== "GET") return null;
    if (operation === "session") return origin + sessionPath;
    if (operation !== "question" || typeof id !== "string" || !numericId.test(id) ||
        !Number.isInteger(limit) || limit < 1 || limit > 25) return null;
    // A saved_question request can reissue the question. Only read the
    // results of one already issued question, never a saved definition.
    return origin + "/api/v2/result_data/question/" + id + "?row_start=0&row_count=" + limit;
  }
  return { endpoint };
}

function requestProblem(error, status, redirected) {
  if (redirected || (status >= 300 && status < 400) || error?.cause?.message === "unexpected redirect") {
    return new AppProblem("Tanium redirected the request. Use the approved API host. Gizmo won’t follow a redirect with your key.");
  }
  if (status === 405) return new AppProblem("The host doesn’t support this Tanium API. Confirm the API selection and hostname.");
  if (error instanceof AppProblem) return error;
  if (error instanceof SyntaxError) {
    return new AppProblem("The host didn’t return Tanium API data. Check for a browser sign-in page or an incorrect API selection.");
  }
  const code = networkReason(error);
  if (["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL"].includes(code)) {
    return new AppProblem("Can’t resolve the Tanium hostname. Check the spelling and connect to your organization’s network or VPN.");
  }
  if (/^(?:CERT_|UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT|ERR_TLS_|ERR_SSL_)/.test(code)) {
    return new AppProblem("Couldn’t establish trusted HTTPS with Tanium. Check the certificate chain. If Gateway requires a client certificate, choose the Windows CAC option.");
  }
  return new AppProblem("Can’t reach Tanium. Check your network or VPN and whether the API host accepts HTTPS on port 443.");
}

async function query(request, document, variables = {}) {
  const body = document === cacIdentity ? { query: document } : { query: document, variables };
  const result = await request({ method: "POST", body });
  if (result?.errors !== undefined && (!Array.isArray(result.errors) || result.errors.length)) {
    // GraphQL errors can embed private names, input values and a server trace.
    if (document === identity || document === cacIdentity) {
      throw new AppProblem("Tanium Gateway couldn’t verify the account. Check Gateway availability and permissions for this API token.");
    }
    if (document === compliance) {
      throw new AppProblem("Tanium Gateway couldn’t read cached C2C status. Check that Tanium Data Service collects this sensor and your token can read it.");
    }
    throw new AppProblem("Tanium Gateway could not complete the query. Check the module, ID and permissions for this API token.");
  }
  if (result?.error || !result?.data || typeof result.data !== "object" || Array.isArray(result.data)) throw invalidResponse();
  return result.data;
}

// Select just the fields used for a maintenance review. In particular, no
// author names, device identities, group names, patch lists or raw rows.
const identity = "query GizmoConnection { currentUserContext { user { id } } }";
// This Gateway schema identifies the signed-in user by name. Check it
// locally and discard it, just as we do with the numeric ID above.
const cacIdentity = "query { currentUser { name } }";
// Ask only for the status already held by Tanium Data Service. A live
// source could issue a question, and selecting device fields would expose
// identifiers that are unnecessary for this count.
const compliance = `query GizmoC2C($first: Int!, $sensor: String!) {
  endpoints(first: $first, source: {tds: {}}) {
    pageInfo { hasNextPage }
    edges { node { c2c: sensorReadings(sensors: {name: $sensor}) { columns { name values } } } }
  }
}`;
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
  "patch compliance", "patch compliance status", "reboot status", "restart status", "deployment state", "pending restart",
  "c2c compliance status"]);
const statuses = new Set(["installed", "not installed", "installing", "complete", "completed", "success", "succeeded",
  "failed", "error", "pending", "pending reboot", "reboot required", "restart required", "pending restart", "in progress",
  "unknown", "not applicable", "applicable", "compliant", "non-compliant", "noncompliant", "yes", "no", "true", "false"]);
const normalize = value => typeof value === "string" ? value.trim().toLowerCase().replaceAll("_", " ") : "";

// A missing reading, an unfamiliar value or contradictory observations
// must not turn into a pass. Ignore rule descriptions and unrelated fields.
function c2cStatus(reading) {
  if (reading === null || reading?.columns === null) return "unknown";
  if (!Array.isArray(reading?.columns)) throw invalidResponse();
  // Some installations return the sensor's single value without its
  // display name. With several columns, only the named status is usable.
  const matches = reading.columns.length === 1 ? reading.columns : reading.columns.filter(column =>
    ["c2c compliance status", "compliance status", "status"].includes(normalize(column?.name)));
  const [column] = matches;
  if (matches.length !== 1 || !Array.isArray(column?.values)) return "unknown";
  // A failure can be followed by separate "Failed Rule - ..." values.
  // Ignore those details only for a clear non-compliant status.
  const values = column.values.map(normalize).filter(Boolean);
  const statuses = values.filter(value => !value.startsWith("failed rule - "));
  if (statuses.length !== 1) return "unknown";
  const [value] = statuses;
  if (value === "compliant" && values.length === 1) return "compliant";
  if (/^(?:non[ -]?compliant|not compliant)(?:$|\s*[,:;|(-])/.test(value)) return "non_compliant";
  return "unknown";
}

async function c2cSummary({ limit }, request) {
  const data = await query(request, compliance, { first: limit, sensor: "C2C Compliance Status" });
  const page = data.endpoints;
  if (!Array.isArray(page?.edges)) throw invalidResponse();
  const truncated = flag(page.pageInfo?.hasNextPage) || page.edges.length > limit;
  const counts = { compliant: 0, non_compliant: 0, unknown: 0 };
  const rows = page.edges.slice(0, limit);
  for (const edge of rows) counts[c2cStatus(edge?.node?.c2c)]++;
  const note = (truncated ? "Partial sample only. More endpoints exist. " : "") +
    "Cached Tanium Data Service readings can be stale. Missing or ambiguous status counts as unknown.";
  return { sampled: rows.length, counts, truncated, note };
}

function columnNames(columns) {
  if (!Array.isArray(columns) || !columns.length || columns.length > 256 ||
      columns.some(column => typeof column?.name !== "string" || !column.name.trim())) throw invalidResponse();
  return columns.map(column => normalize(column.name));
}

async function reportInfo({ id }, request) {
  if (!reportId.test(id)) throw invalidId();
  const row = (await query(request, report, { id })).report;
  if (row?.id !== id) throw invalidResponse();
  const columns = columnNames(row.viewDetails?.columns);
  return { id, created_at: date(row.createdTime), definition_modified_at: date(row.modifiedTime),
    column_count: columns.length, status_columns: columns.filter(key => statusNames.has(key)) };
}

function statusCounts(columns, records, readCell) {
  const counts = columns.flatMap((column, index) => statusNames.has(column) ? [{ column, position: index + 1, totals: {} }] : []);
  let rows = 0;
  for (const { count, cells } of records) {
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(rows + count) ||
        !Array.isArray(cells) || cells.length !== columns.length) throw invalidResponse();
    rows += count;
    for (const { position, totals } of counts) {
      const value = normalize(readCell(cells[position - 1]));
      const key = statuses.has(value) ? value : "other";
      totals[key] = (totals[key] ?? 0) + count;
    }
  }
  const meaning = counts.length ? "Each status column is counted separately. Other includes unrecognized or missing values."
    : "No recognized status columns. Only totals are available.";
  return { rows, counts, meaning };
}

async function reportSummary({ id, limit }, request) {
  if (!reportId.test(id)) throw invalidId();
  const row = (await query(request, results, { id, first: limit })).reportResultData;
  const columns = columnNames(row?.viewDetails?.columns);
  if (!Array.isArray(row.edges)) throw invalidResponse();
  const groups = row.edges.slice(0, limit).map(edge => ({ count: edge?.node?.count, cells: edge?.node?.columns }));
  const { rows, counts, meaning } = statusCounts(columns, groups, cell =>
    Array.isArray(cell?.values) && cell.values.length === 1 ? cell.values[0] : null);
  // The server can return a short page even when more groups exist.
  const truncated = flag(row.pageInfo?.hasNextPage) || row.edges.length > limit;
  const note = [
    truncated && "Partial sample only. More grouped rows exist.",
    "Counts describe report rows, which can include repeated devices.",
    meaning,
  ].filter(Boolean).join(" ");
  return { id, rows, grouped_rows: Math.min(limit, row.edges.length), truncated, counts, note };
}

function hasErrors(item) {
  return item.error || (item.errors !== undefined && (!Array.isArray(item.errors) || item.errors.length));
}

function serverData(result) {
  const data = result?.data;
  if (!data || typeof data !== "object" || Array.isArray(data) || hasErrors(result) || hasErrors(data)) throw invalidResponse();
  return data;
}

function positiveDecimal(value) {
  if (Number.isSafeInteger(value)) value = String(value);
  return typeof value === "string" && numericId.test(value) ? value : null;
}

const questionText = cell => Array.isArray(cell) && cell.length === 1 ? cell[0]?.text : null;

function questionCounts(set, limit) {
  const columns = columnNames(set.columns);
  // Only the built-in numeric Count column can supply group sizes. A
  // sensor that happens to be named Count must not change the totals.
  const indices = set.columns.flatMap((column, i) =>
    columns[i] === "count" && column.hash === 0 && column.type === 3 ? [i] : []);
  if (indices.length > 1) throw invalidResponse();
  const [countIndex] = indices;
  const grouped = countIndex !== undefined;
  const records = set.rows.slice(0, limit).map(row => {
    const cells = row?.data;
    const count = grouped ? Number(positiveDecimal(questionText(cells?.[countIndex]))) : 1;
    return { cells, count };
  });
  const { rows: total, counts, meaning } = statusCounts(columns, records, questionText);
  return { grouped, rows: records.length, total, counts, meaning };
}

async function questionSummary({ id, limit }, request) {
  if (!numericId.test(id)) throw invalidId();
  const sets = serverData(await request({ operation: "question", id, limit })).result_sets;
  if (!Array.isArray(sets) || sets.length !== 1) throw invalidResponse();
  const set = sets[0];
  if (positiveDecimal(set?.question_id) !== id || hasErrors(set) || !Array.isArray(set.rows) ||
      !Number.isSafeInteger(set.row_count) || set.row_count < set.rows.length ||
      (set.error_count !== undefined && set.error_count !== 0)) throw invalidResponse();
  const { grouped, rows, total, counts, meaning } = questionCounts(set, limit);
  // A full page can be the page size or the total. Never promise the
  // sample is complete without evidence that the last page was reached.
  const truncated = set.row_count > rows ? true : rows === limit ? null : false;
  const note = [
    truncated && "Partial sample only. More result rows exist.",
    truncated === null && "The page is full. More result rows may exist.",
    grouped ? "Totals use Tanium’s Count column. A device can contribute to multiple rows."
      : "Each result row counts once, even when it groups multiple devices. Group sizes are unknown.",
    "More answers may arrive.",
    meaning,
  ].filter(Boolean).join(" ");
  return { id, rows, count_basis: grouped ? "tanium_count" : "result_rows", total, truncated, counts, note };
}

async function check(request, granted = []) {
  const server = granted.includes("server");
  const cac = granted.includes("cac");
  const name = server ? "Tanium Server" : cac ? "Tanium Gateway (CAC)" : "Tanium Gateway";
  try {
    if (server) {
      const session = serverData(await request({ operation: "session" }));
      if (!positiveDecimal(session.user?.id ?? session.user_id)) throw invalidResponse();
    } else if (cac) {
      const user = (await query(request, cacIdentity)).currentUser;
      if (typeof user?.name !== "string" || !user.name.trim()) throw invalidResponse();
    } else {
      const data = await query(request, identity);
      if (!positiveDecimal(data.currentUserContext?.user?.id)) throw invalidResponse();
    }
    return name;
  } catch (error) {
    if (error.reason === "incomplete" || error.reason === "invalid") {
      throw new AppProblem(name + " didn’t confirm a signed-in user. Check the API selection, hostname and whether this site accepts Tanium API tokens.");
    }
    if (error.reason === "missing") {
      if (cac) throw new AppProblem("Tanium Gateway was not found. Check the approved API hostname for your CAC connection.", "missing");
      throw new AppProblem(server
        ? "The Tanium Server session API was not found. Confirm the API host and server access with your administrator."
        : "Tanium Gateway was not found. For an internal installation without Gateway, choose Tanium Server (REST).", "missing");
    }
    if (error.reason === "expired" || error.reason === "permissions") {
      throw new AppProblem(name + " denied access. Check the API token, its expiration, trusted IP addresses and account permissions.", error.reason);
    }
    throw error;
  }
}

const gatewayRead = (description, run) => ({ ...action(description, ["id"], [], run), scope: "gateway" });

export const TANIUM_APP = {
  ...APP_INFO.tanium,
  setup: "Use the full read-only API token from Tanium Console, including the token- prefix. For an internal installation, connect to your organization’s network or VPN first.",
  help: "https://docs.tanium.com/en/user-guides/core-platform/tanium-console/2026h2/managing-rbac/enabling-long-lived-sessions-through-api-tokens",
  auth: "tanium",
  legacyGrants: ["gateway"],
  credential, bindEndpoint, requestProblem, check,
  actions: {
    get_patch_deployment: gatewayRead("Read a known numeric Patch deployment id, restart setting and maintenance schedule. Requires Patch Deployment read.", patchStatus),
    get_report: gatewayRead("Check a known report UUID id, definition dates and recognized status columns. Requires Reporting.", reportInfo),
    get_report_summary: gatewayRead("Summarize up to limit grouped rows from report UUID id, with counts for standard status columns. Check truncated. No raw rows.", reportSummary),
    get_c2c_summary: { scope: "cached_compliance", ...action("Count cached C2C compliance status for up to limit endpoints. Check truncated. No live scan or device details.", [], [], c2cSummary) },
    get_question_summary: { scope: "server", ...action("Summarize up to limit result rows for a known numeric ID of an already issued Tanium question. Check count_basis and truncated (null means more rows may exist).", ["id"], [], questionSummary) },
  },
};
