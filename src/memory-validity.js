// A last day is a calendar date on this computer, never an instant in UTC.
// UTC is used only to validate and display the written date without shifting it.
export function validMemoryDate(value) {
  if (typeof value !== "string" || !/^(?!0000)\d{4}-\d\d-\d\d$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function localMemoryDay(date = new Date()) {
  const pad = number => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Facts about systems and versions go out of date without anyone saying so.
// The Memory page offers the ones nobody confirmed for this long. It never
// hides or expires one because of its age (#1329).
export const RECHECK_DAYS = 180;
const CHANGING_TYPES = new Set(["fact", "reference", "project"]);
const SYSTEM = /\b[a-z]{2,16}-?\d{2,12}\b|\bv?\d+\.\d+(?:\.\d+)*\b|\\\\\S|https?:\/\/|\b(?:servers?|hostname|version|database|printer|gateway|router|firewall|subnet|software|driver|firmware|windows \d+|operating system|ip address)\b/i;

export function lastConfirmed(memory) {
  return Math.max(...[memory.updated, memory.confirmed_at].map(value => Date.parse(value ?? "")).filter(Number.isFinite));
}

export function needsRecheck(memory, now = Date.now()) {
  return memory.status === "active" && memory.valid_through === undefined && CHANGING_TYPES.has(memory.type) &&
    SYSTEM.test(`${memory.description}\n${memory.content.slice(0, 1_500)}`) && now - lastConfirmed(memory) > RECHECK_DAYS * 86_400_000 &&
    Number.isFinite(lastConfirmed(memory));
}

// A malformed date from a hand edit must not make a temporary fact permanent.
export function memoryExpired(validThrough, day) {
  return validThrough !== undefined && (!validMemoryDate(validThrough) || validThrough < (day ?? localMemoryDay()));
}
