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
const pageReference = /(?:https(?::\/\/|%3a%2f%2f)|\/(?:(?:v1\.0|beta)\/)?(?:me|users)\/)[^\s<>"\x60\]]+/gi;

function pageUrl(link) {
  if (/^https%3a/i.test(link)) link = decode(link);
  if (!link.includes("?")) return null;
  try {
    const url = new URL(link.replaceAll("&amp;", "&"), relativeBase);
    url.searchParams.sort();
    return url;
  } catch { return null; }
}

function withoutPunctuation(text, matches) {
  if (matches(text)) return "…";
  let end = text.length;
  while (end && /[.,;:!?)*']/.test(text[end - 1])) end--;
  return end < text.length && matches(text.slice(0, end)) ? "…" + text.slice(end) : text;
}

// A model may quote a paging link or just its cursor while explaining a
// failed read. Keep these available to tools during the run, but out of the
// report, its excerpts and notifications. Ordinary source links must survive.
export function graphPageFilter() {
  const pages = new Set();
  const normalized = new Set();
  const parameters = new Set();
  const cursors = new Set();

  function remember(link) {
    if (typeof link !== "string" || !link.includes("?")) return;
    const page = link.trim();
    if (page.includes("/")) {
      const url = pageUrl(page);
      if (url) {
        normalized.add(url.href);
        normalized.add(relativeBase + url.pathname + url.search);
      }
      for (const literal of [page, decode(page)]) {
        pages.add(literal);
        pages.add(literal.replaceAll("&", "&amp;"));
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
            (value.length >= 24 || /[^a-z]/i.test(value))) cursors.add(value);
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

  // Longest first so a short prefix cannot expose the end of a longer link.
  // Never evaluate a pattern supplied by the remote service.
  function mask(text, values) {
    for (const value of [...values].sort((a, b) => b.length - a.length)) text = text.replaceAll(value, "…");
    return text;
  }

  function reportText(text) {
    if (typeof text !== "string" || (!pages.size && !parameters.size)) return text;
    const filtered = mask(text, pages)
      .replace(pageReference, link => withoutPunctuation(link, value => normalized.has(pageUrl(value)?.href)))
      .replace(/(?:\$|%24|\b)(skiptoken|deltatoken|skip)=([\w%+\/=~.-]*[\w%+\/=~-])/gi, (part, key, value) => {
        const name = key.toLowerCase() + "=";
        return spellings(value).some(token => parameters.has(name + token)) ? "…" : part;
      })
      .replace(/[\w%+\/=~.-]+/g, part => part.includes("%")
        ? withoutPunctuation(part, value => cursors.has(decode(value))) : part);
    return mask(filtered, cursors).replace(/\[([^\[\]\n]+)\]\(…\)/g, "$1");
  }
  return { observe, reportText };
}
