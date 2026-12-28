// A report timestamp is evidence. Never substitute this computer's time
// zone or let Date.parse silently normalize an impossible calendar day.
// Accept the seven fractional digits emitted by .NET's "o" format and
// compare only to the millisecond precision available to Date.
const zoned = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/;

export function instantMs(value) {
  if (typeof value !== "string" || !zoned.test(value) || value.endsWith("-00:00")) return NaN;
  const day = value.slice(0, 10);
  const midnight = Date.parse(day);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return NaN;
  return Date.parse(value);
}
