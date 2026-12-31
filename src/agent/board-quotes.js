// Totals for a price comparison, added only from the quotes guests submit as
// data (src/subagents/report.js). A price in prose is never read. A total
// needs one price and one stated fee, so an unknown fee is never zero, and
// totals are compared only in one currency and for one quantity. A quote that
// cannot be used stays as an offer with a problem: leaving it out could make
// another offer look like the lowest.
import { currencyCode } from "./reported-values.js";

const oneLine = text => text.replace(/[\s\p{C}]+/gu, " ").trim();
const plainName = name => name.normalize("NFKC").toLowerCase();
const known = (rows, field) => [...new Set(rows.map(row => row[field]).filter(value => value !== undefined))];
// More than any real order. Larger numbers also lose their decimals.
const MAX_AMOUNT = 1e12;
const usable = value => typeof value === "number" && value >= 0 && value <= MAX_AMOUNT;

// The host's copy of one submitted quote.
export function checkedQuote(quote) {
  const { amount, fee, quantity } = quote ?? {};
  const offer = typeof quote?.offer === "string" ? oneLine(quote.offer) : "";
  const currency = currencyCode(typeof quote?.currency === "string" ? quote.currency : "");
  const problem = !offer ? "no offer name" : !currency ? "currency unclear" : amount !== undefined && !usable(amount) ? "price unusable"
    : fee !== undefined && !usable(fee) ? "fee unusable" : quantity !== undefined && !(usable(quantity) && quantity) ? "quantity unusable" : "";
  if (problem) return { offer, problem };
  const checked = { offer, currency, amount, fee, quantity, feeUnknown: quote.fee_unknown === true || undefined };
  return Object.fromEntries(Object.entries(checked).filter(([, value]) => value !== undefined));
}

// A guest's later report corrects its earlier quotes, offer by offer. What it
// does not state again still holds.
export function correctedQuotes(earlier, later) {
  const kept = earlier.flatMap(row => {
    const again = later.filter(item => plainName(item.offer) === plainName(row.offer));
    if (!again.length || !row.offer) return [row];
    if (row.problem) return [];
    const { amount, fee, feeUnknown, ...rest } = row;
    const says = field => again.some(item => item[field] !== undefined);
    const left = { ...(amount !== undefined && !says("amount") && { amount }), ...(!says("fee") && !says("feeUnknown") && { ...(fee !== undefined && { fee }), ...(feeUnknown && { feeUnknown }) }) };
    return Object.keys(left).length ? [{ ...rest, ...left }] : [];
  });
  return [...kept, ...later];
}

// Guests can share one offer: one finds its price and another its fee. A
// stated fee answers a guest that did not know it, but not one that says
// part of the fee is still unknown.
function totalOf(rows) {
  const [amounts, fees, currencies, quantities] = ["amount", "fee", "currency", "quantity"].map(field => known(rows, field));
  const offer = rows[0].offer || "Unnamed offer";
  const problem = rows.find(row => row.problem)?.problem || (currencies.length > 1 ? "more than one currency" : quantities.length > 1 ? "more than one quantity"
    : amounts.length > 1 ? "reports give different prices" : fees.length > 1 ? "reports give different fees"
    : !amounts.length ? "no price" : !fees.length || rows.some(row => row.feeUnknown && row.fee !== undefined) ? "fee unknown" : "");
  if (problem) return { offer, problem };
  const [[amount], [fee], [currency], [quantity]] = [amounts, fees, currencies, quantities];
  // Not rounded to the currency: only the noise of binary fractions goes.
  return { offer, currency, quantity, amount, fee, total: Number((amount + fee).toPrecision(15)) };
}

// lowest: the offers with the lowest total, or null when they cannot all be
// compared.
export function quoteTotals(quotes) {
  const totals = [...Map.groupBy(quotes, quote => plainName(quote.offer)).values()].map(totalOf);
  const comparable = totals.length > 1 && totals.every(({ problem, currency, quantity }) =>
    !problem && currency === totals[0].currency && quantity === totals[0].quantity);
  const least = comparable && Math.min(...totals.map(item => item.total));
  return { totals, lowest: comparable ? totals.filter(item => item.total === least) : null };
}

// An amount with its currency's own decimals, and with more if it has more.
// Nothing is hidden, so a sum shown is always the sum of what is shown.
function decimalsOf(currency) {
  try { return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits; }
  catch { return 2; } // "$" and "¥"
}
function amountText(value, currency) {
  const text = value.toFixed(decimalsOf(currency));
  return Number.isInteger(value) || Number(text) !== value ? String(value) : text;
}

const SHOWN = 6, MOST_SHOWN = 12;
const label = offer => offer.length > 40 ? offer.slice(0, 39).toWellFormed() + "…" : offer;

// Six offers are enough to read, but the lowest one, or what prevents a
// comparison, is always among them: every problem, and one offer of each
// currency and quantity. A long list of those has its own limit.
function shownOffers({ totals, lowest }) {
  const kinds = new Set();
  const matters = lowest ?? totals.filter(({ problem, currency, quantity }) => {
    const kind = problem ? {} : currency + " " + quantity;
    return !kinds.has(kind) && kinds.add(kind);
  });
  const first = [...matters.slice(0, MOST_SHOWN), ...totals.filter(item => !matters.includes(item)).slice(0, Math.max(0, SHOWN - matters.length))];
  const shown = totals.filter(item => first.includes(item));
  return { shown, more: totals.length > shown.length ? ` and ${totals.length - shown.length} more` : "" };
}

export function totalsForLead(quotes) {
  const { totals, lowest } = quotes;
  if (!totals.length) return [];
  const { shown, more } = shownOffers(quotes);
  const rows = shown.map(({ offer, problem, currency, quantity, amount, fee, total }) => label(offer) + ": " + (problem
    ? "no total, " + problem
    : `${currency} ${amountText(amount, currency)} + ${amountText(fee, currency)} = ${amountText(total, currency)}` + (quantity === undefined ? "" : ` for ${quantity}`)));
  const lowestShown = lowest?.filter(item => shown.includes(item));
  const result = lowest ? (lowest.length > 1 ? "Tied lowest: " : "Lowest: ") + JSON.stringify(lowestShown.map(item => label(item.offer))) +
    (lowest.length > lowestShown.length ? ` and ${lowest.length - lowestShown.length} more` : "")
    : totals.length > 1 ? "These cannot all be compared" : "";
  return ["Totals Gizmo added from submitted quotes (data): " + JSON.stringify(rows) + more + "." + (result && " " + result + ".")];
}

// A name comes from a page a guest read. In the user's note it is only text:
// no formatting, link or mention. The app's Markdown has no escapes, so these
// characters go instead of getting a backslash.
const asText = name => oneLine(name.replace(/:\/\/|\bwww\.|[\\`*_~[\]<>|#@]/gi, " ")) || "Unnamed offer";

// Only totals that can be compared, and only when the answer lacks one.
// has(total, text): whether the answer contains that amount.
export function totalsNote(quotes, has) {
  const { totals, lowest } = quotes;
  if (!lowest || totals.every(item => has(item.total, amountText(item.total, item.currency)))) return "";
  const { shown, more } = shownOffers(quotes);
  return "Totals with fees from the reports: " + shown.map(({ offer, currency, total }) => `${label(asText(offer))} ${currency} ${amountText(total, currency)}`).join(", ") + more + ".";
}
