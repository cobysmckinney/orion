// What an entry in the Labs list (./list.js) means, without files or
// policy of its own, so Settings, the hosts and the tests decide alike.
import { LABS } from "./list.js";

export const LABS_TAB = "labs";
export const LABS_BLOCKED = "Labs is turned off by your administrator.";
const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const RELEASE = /^\d+\.\d+$/;

// The id of a Lab's row in Settings, on the Labs page or where it moved.
export const labAnchor = (id) => `lab-${id}`;

export const findLab = (id, labs = LABS) => labs.find((lab) => lab.id === id) ?? null;

// Off until chosen. After graduation, on unless someone had turned it off;
// it is then an ordinary setting that the administrator's switch leaves alone.
export function labIsOn(lab, { choices = {}, blocked = false } = {}) {
  const choice = Object.hasOwn(choices, lab.id) ? choices[lab.id] : undefined;
  if (lab.graduated) return choice !== false;
  return !blocked && choice === true;
}

// The tab that now holds a Lab's switch, for a link to its old row.
export function labTab(anchor, labs = LABS) {
  return labs.find((lab) => labAnchor(lab.id) === anchor)?.graduated?.tab ?? LABS_TAB;
}

function realDate(value) {
  const date = /^\d{4}-\d\d-\d\d$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  return Boolean(date) && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

// What is wrong with a list, in words. today: YYYY-MM-DD.
export function labProblems(labs, today) {
  const problems = [];
  const seen = new Set();
  for (const lab of labs) {
    const say = (text) => problems.push(`${lab.id ?? "(no id)"}: ${text}`);
    if (!ID.test(lab.id ?? "")) say("needs an id of lowercase words joined by -");
    if (seen.has(lab.id)) say("is listed twice");
    seen.add(lab.id);
    if (!lab.name?.trim()) say("needs a name");
    if (!/^[^.!?]+\.$/.test(lab.description?.trim() ?? "")) say("needs a one-sentence description");
    if (!Number.isSafeInteger(lab.issue) || lab.issue <= 0) say("needs the number of its tracking issue");
    if (!RELEASE.test(lab.since ?? "")) say("needs the release line it arrived in");
    if (lab.graduated) {
      if (!RELEASE.test(lab.graduated.since ?? "") || !lab.graduated.tab || lab.graduated.tab === LABS_TAB) {
        say("needs the release it graduated in and the Settings tab that holds its switch");
      }
    } else if (!realDate(lab.review ?? "")) say("needs a review date");
    else if (lab.review < today) say(`was due for review on ${lab.review}: graduate it, remove it or set a new date`);
  }
  return problems;
}
