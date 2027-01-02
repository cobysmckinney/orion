// The transfer preview checks the same file shapes as the stores, without
// opening local stores, recovering damaged files or loading the Windows
// administration tools to check a host inventory.
import { isRecord } from "./is-record.js";

// Preserve every field. An absent host or bookmark list is treated as
// empty. A damaged list needs recovery before an edit can replace it.
function listParser(field, message, { optional = false } = {}) {
  return text => {
    const data = JSON.parse(text);
    if (!isRecord(data)) throw new Error(message);
    if ((!optional || data[field] !== undefined) && !Array.isArray(data[field])) throw new Error(message);
    return data;
  };
}

export const parseApprovals = listParser("rules", "approvals.json is not a rule list.");
export const parseInventory = listParser("hosts", "Not a host inventory.", { optional: true });
export const parseBookmarks = listParser("bookmarks", "Not a bookmark list.", { optional: true });

export function parseLedger(text) {
  const ledger = JSON.parse(text);
  if (!ledger || !isRecord(ledger.days)) throw new Error("Not a usage ledger.");
  return { ...ledger, hours: isRecord(ledger.hours) ? ledger.hours : {} };
}

// The user's sites for Windows sign-in (src/browser/windows-sign-in.js).
export const parseSignInHosts = listParser("hosts", "Not a list of sign-in sites.", { optional: true });

// Which Labs are on. Ids and fields this release does not know are kept.
export function parseLabs(text) {
  const data = JSON.parse(text);
  if (!isRecord(data) || (data.choices !== undefined && !isRecord(data.choices))) throw new Error("Not a list of Labs choices.");
  return data;
}
