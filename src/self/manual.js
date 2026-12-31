// The manual as Gizmo's model reads it (#1540): the same topics as the Help
// page (src/help-topics.js), searched by words and read a section at a time.
import { allTopics, findTopic } from "../help-topics.js";
import { settingWords } from "../desktop/renderer/settings-tabs.js";

const MAX_RESULTS = 8;
const EXCERPT = 240;
export const MAX_SECTION_CHARS = 12_000;

// A topic's text before its first heading, then each heading with its text.
function sections({ markdown }) {
  const parts = [{ heading: "", lines: [] }];
  for (const line of markdown.split("\n")) {
    const heading = /^### (.+)$/.exec(line);
    if (heading) parts.push({ heading: heading[1], lines: [] });
    else parts.at(-1).lines.push(line);
  }
  return parts.map(({ heading, lines }) => ({ heading, text: lines.join("\n").trim() })).filter(({ heading, text }) => heading || text);
}

// A word counts where it begins one: "text" is not found in "context".
const starting = (word) => new RegExp(`(?<![\\p{L}\\p{N}])${RegExp.escape(word)}`, "iu");

// The part of the text around the first word found in it.
function excerpt(text, words) {
  const plain = text.replace(/\s+/g, " ");
  const found = words.map((word) => plain.search(word)).filter((index) => index >= 0);
  const start = Math.max(0, (found.length ? Math.min(...found) : 0) - 60);
  return `${start ? "…" : ""}${plain.slice(start, start + EXCERPT)}${plain.length > start + EXCERPT ? "…" : ""}`;
}

// Every word has to appear. A word in the heading or title counts most.
export function searchManual(search, options = {}) {
  const words = settingWords(search).map(starting);
  if (!words.length) return [];
  const found = [];
  for (const topic of allTopics(options)) {
    for (const { heading, text } of sections(topic)) {
      const scores = words.map((word) => (word.test(heading) ? 4 : 0) + (word.test(topic.title) ? 2 : 0) + (word.test(text) ? 1 : 0));
      if (scores.includes(0)) continue;
      const score = scores.reduce((sum, value) => sum + value, 0);
      found.push({ score: score + (topic.section === "guide" ? 1 : 0), topic: topic.id, title: topic.title, ...(heading && { section: heading }), excerpt: excerpt(text, words) });
    }
  }
  return found.sort((a, b) => b.score - a.score).slice(0, MAX_RESULTS).map(({ score, ...result }) => result);
}

export function readManual(name, section, options = {}) {
  const topic = findTopic(name, options);
  if (!topic) return { error: "The manual has no such topic.", topics: allTopics(options).map(({ id }) => id) };
  const parts = sections(topic);
  const headings = parts.map((part) => part.heading).filter(Boolean);
  const wanted = String(section ?? "").trim().toLowerCase();
  if (wanted) {
    const part = parts.find(({ heading }) => heading.toLowerCase() === wanted) ?? parts.find(({ heading }) => heading.toLowerCase().includes(wanted));
    if (!part) return { error: "That topic has no such section.", topic: topic.id, sections: headings };
    return { topic: topic.id, title: topic.title, section: part.heading, ...bounded(part.text) };
  }
  if (topic.markdown.length <= MAX_SECTION_CHARS) return { topic: topic.id, title: topic.title, text: topic.markdown };
  return { topic: topic.id, title: topic.title, text: parts[0].heading ? "" : bounded(parts[0].text).text, sections: headings,
    note: "This topic is long. Pass section to read one part." };
}

const bounded = (text) => (text.length > MAX_SECTION_CHARS ? { text: text.slice(0, MAX_SECTION_CHARS), truncated: true } : { text });
