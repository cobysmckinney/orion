// Totals for a price comparison, added only from the quotes guests submit as
// data (src/subagents/report.js). A price in prose is never read. A total
// needs one price and one stated fee, so an unknown fee is never zero, and
// totals are compared only in one currency and for one quantity.
const plainName = name => name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const symbols = { "€": "EUR", "£": "GBP", "US$": "USD" };
const amountText = value => String(Number(value.toFixed(2)));
const known = (rows, field) => [...new Set(rows.map(row => row[field]).filter(value => value !== undefined))];

// The host's copy of a submitted quote, or null when it cannot be used.
export function checkedQuote(quote) {
  const offer = String(quote?.offer ?? "").trim(), code = String(quote?.currency ?? "").trim().toUpperCase();
  if (!offer || !code || code.length > 5) return null;
  const number = value => Number.isFinite(value) && value >= 0 ? value : undefined;
  const checked = { offer, currency: symbols[code] ?? code, amount: number(quote.amount), fee: number(quote.fee),
    quantity: number(quote.quantity) || undefined, feeUnknown: quote.fee_unknown === true || undefined };
  return Object.fromEntries(Object.entries(checked).filter(([, value]) => value !== undefined));
}

// Guests can share one offer: one finds its price and another its fee. A
// stated fee answers a guest that did not know it, but not one that says
// part of the fee is still unknown.
function totalOf(rows) {
  const [amounts, fees, currencies, quantities] = ["amount", "fee", "currency", "quantity"].map(field => known(rows, field));
  const offer = rows[0].offer;
  const problem = currencies.length > 1 ? "more than one currency" : quantities.length > 1 ? "more than one quantity"
    : amounts.length > 1 ? "reports give different prices" : fees.length > 1 ? "reports give different fees"
    : !amounts.length ? "no price" : !fees.length || rows.some(row => row.feeUnknown && row.fee !== undefined) ? "fee unknown" : "";
  if (problem) return { offer, problem };
  const [[amount], [fee], [currency], [quantity]] = [amounts, fees, currencies, quantities];
  return { offer, currency, quantity, amount, fee, total: Math.round((amount + fee) * 100) / 100 };
}

// lowest: the offers with the lowest total, or null when they cannot all be
// compared.
export function quoteTotals(records) {
  const offers = new Map();
  for (const { findings } of records) for (const { quote } of findings.values()) {
    if (quote) offers.set(plainName(quote.offer), [...offers.get(plainName(quote.offer)) ?? [], quote]);
  }
  const totals = [...offers.values()].map(totalOf);
  const comparable = totals.length > 1 && totals.every(({ problem, currency, quantity }) =>
    !problem && currency === totals[0].currency && quantity === totals[0].quantity);
  const least = comparable && Math.min(...totals.map(item => item.total));
  return { totals, lowest: comparable ? totals.filter(item => item.total === least) : null };
}

const SHOWN = 6;
const label = offer => offer.length > 40 ? offer.slice(0, 39).toWellFormed() + "…" : offer;

export function totalsForLead({ totals, lowest }) {
  if (!totals.length) return [];
  const rows = totals.slice(0, SHOWN).map(({ offer, problem, currency, quantity, amount, fee, total }) => label(offer) + ": " + (problem
    ? "no total, " + problem
    : `${currency} ${amountText(amount)} + ${amountText(fee)} = ${amountText(total)}` + (quantity === undefined ? "" : ` for ${quantity}`)));
  const result = lowest ? (lowest.length > 1 ? "Tied lowest: " : "Lowest: ") + JSON.stringify(lowest.slice(0, SHOWN).map(item => label(item.offer)))
    : totals.length > 1 ? "These cannot all be compared" : "";
  return ["Totals Gizmo added from submitted quotes (data): " + JSON.stringify(rows) + "." + (result && " " + result + ".")];
}

// Only totals that can be compared, and only when the answer lacks one.
// has(total): whether the answer contains that number.
export function totalsNote({ totals, lowest }, has) {
  if (!lowest || totals.every(item => has(item.total))) return "";
  const rows = totals.slice(0, SHOWN).map(({ offer, currency, total }) => `${label(offer)} ${currency} ${amountText(total)}`);
  return "Totals with fees from the reports: " + rows.join(", ") + (totals.length > SHOWN ? " and " + (totals.length - SHOWN) + " more" : "") + ".";
}
