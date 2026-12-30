/**
 * Dates from bank statements and spreadsheets come in many layouts. Everything here reads them
 * and writes ONE standard form, YYYY-MM-DD, or says "not a date" (null). It never guesses past
 * what the text supports: an impossible date (month 27, 31 February) is null, not a wrong date.
 *
 * Accepted: 2026-01-27, 2026/01/27, 20260127, 27/01/2026, 27-01-26, 27.01.2026, 27 Jan 2026,
 * 27-JAN-26, 27th January 2026, Jan 27, 2026, Tuesday 27 January 2026, any of these followed by a
 * time (10:15, 10:15:30, 10:15 PM, 2026-01-27T10:15:00Z), and Excel serial numbers.
 *
 * All-number dates like 05/01/2026 are day-first (Nigerian banks) unless the file proves otherwise:
 * see `detectDateOrder`. Pure functions, no I/O.
 */
export type DateOrder = "dmy" | "mdy";
export type DateCell = string | number | null | undefined;

const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** "jan", "Sept", "SEPTEMBER" -> 1..12; null for anything that is not a month name */
function monthOf(word: string): number | null {
  const w = word.toLowerCase().replace(/\.$/, "");
  if (w.length < 3) return null;
  const i = MONTH_NAMES.findIndex((m) => m.startsWith(w) || (w === "sept" && m === "september"));
  return i >= 0 ? i + 1 : null;
}

const pad = (n: number) => String(n).padStart(2, "0");

function valid(y: number, mo: number, d: number): boolean {
  if (!Number.isInteger(y) || y < 1900 || y > 2100) return false;
  if (mo < 1 || mo > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

const iso = (y: number, mo: number, d: number): string | null => (valid(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : null);
const fullYear = (yy: number) => (yy < 100 ? (yy < 70 ? 2000 + yy : 1900 + yy) : yy);

/** Excel serial -> YYYY-MM-DD (valid for any date after 1900-03-01) */
function serialToIso(serial: number): string {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** Drop weekday names, ordinal suffixes, commas and a trailing time so only the date is left */
function clean(s: string): string {
  return s
    .trim()
    .replace(/[T\s]+\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:[AaPp]\.?[Mm]\.?)?\s*(?:Z|[A-Za-z]{2,4}|[+-]\d{2}:?\d{2})?$/, "")
    .replace(/\b(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*\b\.?,?/gi, " ")
    .replace(/(\d)(?:st|nd|rd|th)\b/gi, "$1")
    .replace(/,/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A date in any of the layouts above, as YYYY-MM-DD. `order` only matters for all-number dates. */
export function parseDate(c: DateCell, order: DateOrder = "dmy"): string | null {
  if (typeof c === "number") return c >= 20000 && c <= 80000 ? serialToIso(c) : null;
  if (typeof c !== "string") return null;
  const s = clean(c);
  if (!s) return null;
  let m: RegExpMatchArray | null;

  // 2026-01-27, 2026/01/27, 2026.01.27
  m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})$/);
  if (m) return iso(+m[1], +m[2], +m[3]);
  // 20260127
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return iso(+m[1], +m[2], +m[3]);
  // 27/01/2026, 27-01-26, 27.01.2026 (or month first when the file is month-first)
  m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2}|\d{4})$/);
  if (m) {
    const [a, b, y] = [+m[1], +m[2], fullYear(+m[3])];
    return order === "dmy" ? iso(y, b, a) : iso(y, a, b);
  }
  // 27 Jan 2026, 27-JAN-26, 27 January 26, 27/Jan/2026
  m = s.match(/^(\d{1,2})[\s\-\/.]*([A-Za-z]{3,9})\.?[\s\-\/.]*(\d{2}|\d{4})$/);
  if (m && monthOf(m[2])) return iso(fullYear(+m[3]), monthOf(m[2])!, +m[1]);
  // Jan 27 2026, January 27 26
  m = s.match(/^([A-Za-z]{3,9})\.?[\s\-\/.]*(\d{1,2})[\s\-\/.]+(\d{2}|\d{4})$/);
  if (m && monthOf(m[1])) return iso(fullYear(+m[3]), monthOf(m[1])!, +m[2]);
  // 2026 Jan 27
  m = s.match(/^(\d{4})[\s\-\/.]*([A-Za-z]{3,9})\.?[\s\-\/.]*(\d{1,2})$/);
  if (m && monthOf(m[2])) return iso(+m[1], monthOf(m[2])!, +m[3]);
  return null;
}

/**
 * Month-first or day-first? An all-number date like 12/25/2026 can only be month-first, 25/12/2026
 * only day-first. When a column holds proof of month-first (a "day" above 12 in the second place)
 * and none of day-first, the whole column is month-first; otherwise day-first.
 */
export function detectDateOrder(cells: DateCell[]): DateOrder {
  let monthFirst = false;
  let dayFirst = false;
  for (const c of cells) {
    if (typeof c !== "string") continue;
    const m = clean(c).match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](?:\d{2}|\d{4})$/);
    if (!m) continue;
    if (+m[1] > 12) dayFirst = true;
    if (+m[2] > 12) monthFirst = true;
  }
  return monthFirst && !dayFirst ? "mdy" : "dmy";
}

/** True when the text is a date in ANY order (used to tell transaction rows from headings and notes) */
export const looksLikeDate = (c: DateCell): boolean => parseDate(c, "dmy") !== null || parseDate(c, "mdy") !== null;

/**
 * Read a whole column of dates: detects the order from the column itself, converts each to
 * YYYY-MM-DD, and keeps the original text for any cell it cannot read (so the reviewer sees what
 * the file said and can type the date).
 */
export function normaliseDates(cells: DateCell[]): { dates: string[]; order: DateOrder } {
  const order = detectDateOrder(cells);
  return { dates: cells.map((c) => parseDate(c, order) ?? (c === null || c === undefined ? "" : String(c).trim())), order };
}
