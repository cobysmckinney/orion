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

// A malformed date from a hand edit must not make a temporary fact permanent.
export function memoryExpired(validThrough, day) {
  return validThrough !== undefined && (!validMemoryDate(validThrough) || validThrough < (day ?? localMemoryDay()));
}
