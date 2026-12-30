// A comparison is an ordinary offline HTML file. Its first line holds the
// inputs for the next check. Only a host-created record in the owning chat
// can identify a report, and only while the entire file still matches.
import { sourceUrl, displayName } from "../reply-records.js";
import { partialSource, unavailableSource } from "../source-coverage.js";
import { escapeHtml as html } from "./preview-html.js";

const MAX_SOURCES = 8;
const MAX_CLAIMS = 24;
const START = '<!doctype html><html lang="en"><head><meta charset="utf-8"><script type="application/json" id="comparison">';
const END = '</script>';
const date = value => typeof value === "string" && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const plain = (value, max) => typeof value === "string" && !/https?:\/\/|www\./i.test(value) ? displayName(value, max) : "";
const address = url => typeof url === "string" && url.length > 0 && url.length <= 512 && sourceUrl(url) === url;
const assessment = item => ({
  ...(item.role === "primary" || item.role === "secondary" ? { role: item.role } : {}),
  ...(["current", "aging", "stale"].includes(item.freshness) && { freshness: item.freshness }),
});

export function comparisonSources(reply) {
  const web = reply.sources.filter(item => item.kind === "web");
  const urls = [...new Set(web.map(item => item.url))];
  if (!web.some(item => item.access === "read") || reply.more || urls.length > MAX_SOURCES || !urls.every(address)) return null;
  return urls;
}

// Never interpret page markup or take the source list from the renderer.
// Reject a bad ledger as a whole. Dropping even one row could turn a partial
// refresh into an apparently complete one.
export function readComparison(file, revision) {
  if (!file?.content || file.error || file.revision !== revision) return null;
  const line = file.content.split("\n", 1)[0];
  if (!line.startsWith(START) || !line.endsWith(END)) return null;
  let data;
  try { data = JSON.parse(line.slice(START.length, -END.length)); }
  catch { return null; }
  const { sources, claims, verifiedAt, attemptedAt } = data ?? {};
  if (!date(attemptedAt) || (verifiedAt !== null && (!date(verifiedAt) || verifiedAt > attemptedAt)) ||
      !Array.isArray(sources) || !sources.length || sources.length > MAX_SOURCES || new Set(sources).size !== sources.length ||
      !sources.every(address) || !Array.isArray(claims) || !claims.length || claims.length > MAX_CLAIMS) return null;
  const rows = [];
  for (const [index, row] of claims.entries()) {
    if (row?.id !== "C" + (index + 1) || !Number.isInteger(row.source) || !sources[row.source - 1] ||
        !plain(row.label, 140) || (verifiedAt ? !plain(row.value, 180) || !plain(row.quote, 360) ||
          !row.quote.includes(row.value) || !date(row.fetchedAt) || !plain(row.sourceDate, 60) ||
          !plain(row.sourceTitle, 140) : row.value !== null)) return null;
    const { id, source, label, value, quote, fetchedAt, sourceDate, sourceTitle } = row;
    rows.push({ id, source, label, value, ...(verifiedAt && { quote, fetchedAt, sourceDate, sourceTitle, ...assessment(row) }) });
  }
  if (sources.some((_, i) => !rows.some(row => row.source === i + 1))) return null;
  return { sources, claims: rows, verifiedAt, attemptedAt };
}

export function checkedPage(url, result, attemptedAt) {
  if (!result || unavailableSource(result)) return { problem: /timed? out/i.test(result?.error) ? "Timed out" : "Unavailable" };
  if (result.status !== 200 || partialSource(result) || result.hint || result.from_cache || !date(result.fetched_at) ||
      result.fetched_at < attemptedAt || result.url !== url || result.final_url !== url || typeof result.content !== "string" ||
      !result.content.trim() || result.total_chars !== result.content.length) {
    return { problem: "Could not check the complete page" };
  }
  return { text: result.content, title: plain(result.title, 140) || new URL(url).host, fetchedAt: result.fetched_at,
    sourceDate: plain(result.source?.modified, 60) || plain(result.source?.published, 60) || "undated" };
}

function proposedClaims(reply) {
  if (typeof reply?.text !== "string" || reply.text.length > 32_000 || reply.message?.tool_calls?.length ||
      reply.message?.refusal || (reply.finishReason && reply.finishReason !== "stop")) return [];
  try {
    const { claims } = JSON.parse(reply.text.trim().replace(/^```(?:json)?\s*\n([\s\S]+)\n```$/i, "$1"));
    return Array.isArray(claims) && claims.length <= MAX_CLAIMS ? claims : [];
  } catch { return []; }
}

// Check the boundaries in the page too. A quote of "Plan $10" clipped
// from "Plan $100" or "Plan $10.95" cannot verify a $10 price.
function quotedValue(text, quote, value) {
  const offset = quote.indexOf(value);
  if (!value || offset < 0) return false;
  for (let index = text.indexOf(quote); index >= 0; index = text.indexOf(quote, index + 1)) {
    const start = index + offset;
    const before = text.slice(Math.max(0, start - 2), start);
    const after = text.slice(start + value.length, start + value.length + 2);
    if (/^[\p{L}\p{N}]/u.test(value) && /[\p{L}\p{N}]$/u.test(before)) continue;
    if (/[\p{L}\p{N}]$/u.test(value) && /^[\p{L}\p{N}]/u.test(after)) continue;
    if ((/^\d/.test(value) && /\d[.,]$/.test(before)) || (/\d$/.test(value) && /^[.,]\d/.test(after))) continue;
    return true;
  }
  return false;
}

function evidence(page, proposal) {
  if (page.problem || proposal?.status !== "supported") return null;
  const value = plain(proposal.value, 180);
  const quote = plain(proposal.quote, 360);
  if (!quotedValue(page.text.replace(/\s+/g, " "), quote, value)) return null;
  return { value, quote, sourceTitle: page.title, sourceDate: page.sourceDate, fetchedAt: page.fetchedAt, ...assessment(proposal) };
}

export function compareClaims({ sources, previous, pages, reply, attemptedAt }) {
  const rows = proposedClaims(reply);
  const proposals = rows.every(row => Number.isInteger(row?.source) && sources[row.source - 1] &&
    (!previous || previous.claims.some(saved => saved.id === row.id && saved.source === row.source))) ? rows : [];
  const claims = previous?.claims ?? [];
  if (!previous) {
    // A new report needs a subject to track for every source, even if
    // some values couldn't be checked. Never invent one for a missing row.
    for (const index of sources.keys()) {
      const source = index + 1;
      const group = proposals.filter(item => item.source === source);
      if (!group.length) return null;
      for (const item of group) {
        const label = plain(item.label, 140);
        if (!label || claims.some(row => row.source === source && row.label === label)) return null;
        claims.push({ id: "C" + (claims.length + 1), label, source, value: null });
      }
    }
  }
  const problems = [];
  const observations = claims.map((row, index) => {
    const matches = proposals.filter(item => item?.source === row.source &&
      (previous ? item.id === row.id : plain(item.label, 140) === row.label));
    if (matches.length !== 1) {
      problems[index] = "No usable comparison";
      return null;
    }
    if (matches[0].status === "conflicting") problems[index] = "Conflicting evidence";
    if (matches[0].status === "uncertain") problems[index] = "Uncertain evidence";
    return evidence(pages[row.source - 1], matches[0]);
  });
  const complete = proposals.length === claims.length && observations.every(Boolean);
  // Commit the baseline as a unit. Keep partial findings in the visible
  // report, never in the comparison input for the next run.
  const ledger = { sources, attemptedAt, verifiedAt: complete ? attemptedAt : previous?.verifiedAt ?? null,
    claims: complete ? claims.map(({ id, label, source }, i) => ({ id, label, source, ...observations[i] })) : claims };
  return { ledger, observations, claims, complete, pages, problems };
}

const stamp = value => value ? html(value.replace("T", " ").replace(/\.\d{3}Z$/, " UTC")) : "Never";
const STYLE = `
:root { color-scheme: light dark; font: 16px/1.55 system-ui, sans-serif; }
body { margin: auto; padding: clamp(16px, 5vw, 48px); max-width: 54rem; overflow-wrap: anywhere; }
h1,h2 { line-height: 1.2; text-wrap: balance; } h2 { font-size: 1.2rem; margin-top: 2em; }
small { display: block; color: light-dark(#4d5b60,#b8c6cb); } a { color: light-dark(#005b70,#85dcdf); }
p,blockquote { margin: .5em 0; } blockquote { padding-left: .8em; border-left: 3px solid #839699; }
article,li { padding: .9em 0; border-top: 1px solid #83969966; } ol { padding-left: 1.5em; }
.status { color: light-dark(#116345,#8fe7ba); } .gap { color: light-dark(#914411,#ffc58a); }`;

export function comparisonHtml(title, { ledger, observations, claims, complete, pages, problems }) {
  const json = JSON.stringify(ledger).replaceAll("<", "\\u003c");
  const header = START + json + END;
  if (header.length >= 40_000) throw new Error("This comparison is too large to refresh safely.");
  const rows = claims.map((row, index) => {
    const next = observations[index], page = pages[row.source - 1];
    const change = !next ? "Unverified · " + (page.problem || problems[index] || "No matching evidence")
      : row.value === null ? "New · " + next.value : row.value === next.value ? "Unchanged · " + row.value
        : "Changed · " + row.value + " → " + next.value;
    const shown = next ?? row;
    const freshness = next?.freshness === "stale" && row.freshness && row.freshness !== "stale" ? "newly stale" : shown.freshness;
    const rating = [shown.role, freshness].filter(Boolean).join(" · ");
    return `<article><strong>${row.id} · ${html(row.label)}</strong><small>Source ${row.source}${rating ? " · " + html(rating) : ""}</small>
      <p class="${next ? "" : "gap"}">${html(change)}</p>
      ${!next && row.value !== null ? `<p>Last verified value · ${html(row.value)}</p>` : ""}
      ${shown.quote ? `<blockquote>${html(shown.quote)}</blockquote><small>Source date · ${html(shown.sourceDate)} · Read ${stamp(shown.fetchedAt)}</small>` : ""}</article>`;
  }).join("\n");
  const links = ledger.sources.map((url, i) => {
    const title = pages[i].title || claims.find(row => row.source === i + 1)?.sourceTitle || new URL(url).host;
    return `<li><a href="${html(url)}">${html(title)}</a><small>${html(url)}</small>${
      pages[i].problem ? `<span class="gap">${html(pages[i].problem)}</span>` : ""}</li>`;
  }).join("\n");
  const gap = ledger.verifiedAt ? "The next check will still compare against the last fully verified values."
    : "There is no fully verified comparison yet. The values shown are provisional.";
  return `${header}
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${html(title)}</title><style>${STYLE}</style></head>
<body><main><h1>${html(title)}</h1>
<strong class="${complete ? "status" : "gap"}">${complete ? "Complete coverage" : "Incomplete coverage"} · ${observations.filter(Boolean).length} of ${claims.length} claims checked</strong>
<p>Last verified · ${stamp(ledger.verifiedAt)}<br>Last attempt · ${stamp(ledger.attemptedAt)}</p>
${!complete ? `<p>${gap}</p>` : ""}
<h2>Changes since last verified run</h2>${rows}
<h2>Sources</h2><p>Checks cover the listed public pages and quoted values. Review the context before relying on a comparison.</p><ol>${links}</ol>
</main></body></html>`;
}
