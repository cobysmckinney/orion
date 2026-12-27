function decode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

// A model may quote a paging link or just its cursor while explaining a
// failed read. Keep these available to tools during the run, but out of the
// report, its excerpts and notifications. Ordinary source links must survive.
export function graphPageFilter() {
  const pages = new Set();
  const parameters = new Set();
  const cursors = new Set();

  function remember(link) {
    if (typeof link !== "string" || !link.includes("?")) return;
    const page = link.trim();
    if (page.includes("/")) {
      for (const url of [page, decode(page)]) {
        pages.add(url);
        pages.add(url.replaceAll("&", "&amp;"));
      }
    }
    for (const part of page.slice(page.indexOf("?") + 1).split("&")) {
      const match = /^(?:\$|%24)?(skiptoken|deltatoken|skip)=(.+)$/i.exec(part);
      if (!match) continue;
      const key = match[1].toLowerCase();
      const encoded = match[2];
      for (const value of [encoded, decode(encoded)]) {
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
    const filtered = mask(text, pages).replace(/\[([^\[\]\n]+)\]\(…\)/g, "$1")
      .replace(/(?:\$|%24|\b)(skiptoken|deltatoken|skip)=([\w%+\/=~.-]*[\w%+\/=~-])/gi,
        (part, key, value) => parameters.has(key.toLowerCase() + "=" + value) ? "…" : part);
    return mask(filtered, cursors);
  }
  return { observe, reportText };
}
