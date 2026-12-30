// The public endpoint accepts one tiny JSON format. A single SQLite-backed
// Durable Object limits all filings together, without identifying a sender.
import { FEEDBACK_URL, prepareReport } from "../../src/feedback/report.js";
import { readLimited } from "../../src/http-body.js";
import { fileIssue } from "./github.js";

const PATH = new URL(FEEDBACK_URL).pathname;
// The longest report the fixed choices can make fits (test/feedback-worker.test.js).
const MAX_BYTES = 4096;
const DAY = 86_400_000;
const reply = (status, data, headers) => Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } });
const failure = (status, error, headers) => reply(status, { error }, headers);

export async function receiveFeedback(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== PATH || url.search) return failure(404, "invalid");
  if (request.method !== "POST") return failure(405, "invalid");
  if (request.headers.has("origin") || request.headers.has("content-encoding") ||
      request.headers.get("content-type") !== "application/json") return failure(400, "invalid");
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return failure(413, "invalid");
  let payload;
  try {
    const { bytes, truncated } = await readLimited(request, MAX_BYTES);
    if (truncated) return failure(413, "invalid");
    payload = bytes.toString("utf8");
  } catch { return failure(400, "invalid"); }
  try {
    // Pass the body alone. The object never receives the original request.
    return await env.INBOX.getByName("gizmo").submit(payload);
  } catch { return failure(502, "unknown"); }
}

// The fifth most recent attempt must be ten minutes old and the fortieth
// must be a day old. A refusal still has a timestamp even without a digest.
function retryAfterSeconds(recent, now) {
  const times = recent.map(entry => entry.at).sort((a, b) => a - b);
  const opensAt = (limit, windowMs) => times.length >= limit ? times.at(-limit) + windowMs : now;
  const next = Math.max(now, opensAt(5, 600_000), opensAt(40, DAY));
  return Math.ceil((next - now) / 1000);
}

// Use synchronous storage up to the first await. A simultaneous submission
// sees the reservation, even if the first GitHub request is still in flight.
export async function submitFeedback(payload, kv, env) {
  let report, subject;
  try {
    const { choices, version, technical = null, digest } = JSON.parse(payload);
    report = prepareReport(choices, version, technical);
    // The technical facts move between two tries at the same report. What
    // the person chose decides whether it was filed already.
    subject = prepareReport(choices, version).digest;
    if (digest !== report.digest) return failure(409, "changed");
    // Reject extra or duplicate fields, alternative encodings and raw text.
    if (payload !== report.payload) return failure(400, "invalid");
  } catch { return failure(400, "invalid"); }

  const { digest } = report;
  const now = Date.now();
  const recent = (kv.get("recent") ?? []).filter(entry => entry.at > now - DAY);
  const previous = recent.find(entry => entry.digest === subject);
  if (previous) return previous.number ? reply(200, { number: previous.number, digest }) : failure(502, "unknown");
  const wait = retryAfterSeconds(recent, now);
  if (wait > 0) return failure(429, "limited", { "Retry-After": String(wait) });
  kv.put("recent", [...recent, { digest: subject, at: now }]);

  const { status, number } = await fileIssue(report, env);
  // Retain ambiguous attempts to prevent a second write after a lost reply.
  if (status === 502) return failure(502, "unknown");
  // Other reports can have arrived while awaiting GitHub. Keep their entries.
  const entries = kv.get("recent");
  const entry = entries.find(item => item.digest === subject);
  if (number) entry.number = number;
  else delete entry.digest; // A definite refusal counts against the limit only.
  kv.put("recent", entries);
  return number ? reply(201, { number, digest }) : failure(503, "unavailable");
}
