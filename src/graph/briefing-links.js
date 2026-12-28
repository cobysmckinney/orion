function decode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

// A quoted cursor may be a literal, a URI component or a form field.
function spellings(value) {
  return [value, decode(value), decode(value.replaceAll("+", " "))];
}

// A URL round trip can sort the fields, turn spaces into +, escape $ and
// change the spelling of % escapes. Compare the parsed query, including the
// case of the opaque value. The base is only for relative batch paths.
const relativeBase = "https://graph.invalid";
const pageReference = /(?:https(?::\/\/|%3a%2f%2f)|\/(?:(?:v1\.0|beta)\/)?(?:me|users)\/)[\w%:/?#@!$&'(*+,;=.~-]+/gi;
const pagingField = /(?:\$|%24|\b)(skiptoken|deltatoken|skip)=([\w%+\/=~.-]*[\w%+\/=~-])/gi;

function pageUrl(link) {
  if (/^https%3a/i.test(link)) link = decode(link);
  if (!link.includes("?")) return null;
  try {
    const url = new URL(link.replaceAll("&amp;", "&"), relativeBase);
    url.searchParams.sort();
    return url;
  } catch { return null; }
}

// Decode one UTF-8 character at a time, retaining the original offsets.
// A stray percent sign in the report must not spoil later matches.
function decodedView(text, offsets) {
  const next = [];
  let start = 0;
  const decoded = text.replace(/%(?:[0-7][\da-f]|[c-f][\da-f](?:%[89ab][\da-f]){1,3})/gi, (raw, index) => {
    const value = decode(raw);
    if (value === raw) return raw;
    for (; start < index; start++) next.push(offsets?.[start] ?? start);
    for (let i = 0; i < value.length; i++) next.push(offsets?.[index] ?? index);
    start = index + raw.length;
    return value;
  });
  for (; start <= text.length; start++) next.push(offsets?.[start] ?? start);
  return [decoded, next];
}

// Search the text and up to two layers of escaping (a URL containing an
// escaped query). Only replace the matching spans, so formatting and other
// links survive unchanged. Never evaluate a pattern supplied by Graph.
function mask(text, values, parameters) {
  const spans = [];
  let view = text, offsets;
  function add(at, length) {
    spans.push([offsets?.[at] ?? at, offsets?.[at + length] ?? at + length]);
  }
  for (let depth = 0; depth <= 2; depth++) {
    for (const value of values) {
      if (!value) continue;
      for (let at = view.indexOf(value); at !== -1; at = view.indexOf(value, at + value.length)) {
        add(at, value.length);
      }
    }
    for (const match of view.matchAll(pagingField)) {
      const [field, name, value] = match;
      const key = name.toLowerCase() + "=";
      if (spellings(value).some(token => parameters.has(key + token))) add(match.index, field.length);
    }
    if (depth === 2 || !/%[\da-f]{2}/i.test(view)) break;
    [view, offsets] = decodedView(view, offsets);
  }
  let result = "", end = 0;
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    if (from >= end) result += text.slice(end, from) + "…";
    end = Math.max(end, to);
  }
  return result + text.slice(end);
}

// A model may quote a paging link or just its cursor while explaining a
// failed read. Keep these available to tools during the run, but out of the
// report, its excerpts and notifications. Ordinary source links must survive.
export function graphPageFilter() {
  const literals = new Set();
  const normalized = new Set();
  const parameters = new Set();

  function remember(link) {
    if (typeof link !== "string" || !link.includes("?")) return;
    const page = link.trim();
    if (page.includes("/")) {
      const url = pageUrl(page);
      if (url?.search) {
        normalized.add(url.href);
        normalized.add(relativeBase + url.pathname + url.search);
        literals.add(url.href);
        literals.add(url.pathname + url.search);
      }
      for (const literal of [page, decode(page)]) {
        literals.add(literal);
        literals.add(literal.replaceAll("&", "&amp;"));
      }
    }
    for (const part of page.slice(page.indexOf("?") + 1).split("&")) {
      const match = /^(?:\$|%24)?(skiptoken|deltatoken|skip)=(.+)$/i.exec(part);
      if (!match) continue;
      const key = match[1].toLowerCase();
      for (const value of spellings(match[2])) {
        parameters.add(key + "=" + value);
        // Only mask an isolated value if it looks like an opaque cursor.
        // Never replace dates, page numbers or ordinary words in a report.
        if (key !== "skip" && value.length >= 8 && /[a-z]/i.test(value) && !/\s/.test(value) &&
            (value.length >= 24 || /[^a-z]/i.test(value))) literals.add(value);
      }
    }
  }

  function observe(result) {
    remember(result?.next_link);
    remember(result?.delta_link);
    if (!Array.isArray(result?.data?.responses)) return;
    for (const response of result.data.responses) {
      remember(response?.body?.["@odata.nextLink"]);
      remember(response?.body?.["@odata.deltaLink"]);
    }
  }

  function reportText(text) {
    if (typeof text !== "string" || (!literals.size && !parameters.size)) return text;
    const links = text.replace(pageReference, link => {
      if (normalized.has(pageUrl(link)?.href)) return "…";
      let end = link.length;
      while (end && /[.,;:!?*']/.test(link[end - 1])) end--;
      return end < link.length && normalized.has(pageUrl(link.slice(0, end))?.href) ? "…" + link.slice(end) : link;
    });
    return mask(links, literals, parameters).replace(/\[([^\[\]\n]+)\]\(…\)/g, "$1");
  }
  return { observe, reportText };
}
