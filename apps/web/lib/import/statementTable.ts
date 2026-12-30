/**
 * Reads a bank statement out of a messy spreadsheet (or a table extracted from a PDF).
 *
 * Real statements have a letterhead and account block above the table, merged or
 * misaligned headings, Excel serial dates, and - when converted from PDF - rows where
 * several transactions are glued together with line breaks. This module finds the table
 * and reads every row WITHOUT guessing: money in/out comes from the debit/credit columns
 * (never from the wording of the description), and every row is checked against the
 * running balance so a lost, garbled or merged row is reported instead of silently imported.
 *
 * Pure functions, no I/O.
 */

export type Cell = string | number | null | undefined;
export type Role = "date" | "valueDate" | "description" | "reference" | "debit" | "credit" | "amount" | "balance";
export const ROLES: readonly Role[] = ["date", "valueDate", "description", "reference", "debit", "credit", "amount", "balance"];

export interface StatementRow {
  /** Stable id for the row: the spreadsheet row number, plus ".n" when one row held several transactions */
  key: string;
  /** 1-based row number in the uploaded sheet */
  sourceRow: number;
  date: string; // YYYY-MM-DD, or the raw text when it could not be read
  description: string;
  reference: string;
  debit: number;
  credit: number;
  amount: number; // always positive
  /** From the debit/credit columns (or balance movement for single-amount files). null = unknown, user must choose */
  direction: "in" | "out" | null;
  balance: number | null;
  /** Things the reviewer must look at */
  flags: string[];
}

export interface UnreadableRow {
  sourceRow: number;
  text: string;
}

export interface StatementAnalysis {
  headerRow: number; // 0-based
  rows: StatementRow[];
  unreadable: UnreadableRow[];
  opening: number | null;
  openingDerived: boolean;
  closing: number | null;
  net: number; // sum(credit) - sum(debit)
  totalIn: number;
  totalOut: number;
  /** every row's balance followed from the one before it */
  chainOk: boolean;
  /** opening + net = closing */
  reconciles: boolean | null;
  hasKobo: boolean;
}

// ── Header detection ─────────────────────────────────────────────────────────

type Group = "date" | "desc" | "debit" | "credit" | "balance" | "amount" | "ref";

const GROUP_WORDS: Record<Group, string[]> = {
  date: ["date"],
  desc: ["description", "narration", "narrative", "particulars", "details", "remarks", "memo"],
  debit: ["debit", "debits", "withdrawal", "withdrawals", "withdrawn", "dr", "outflow", "outflows"],
  credit: ["credit", "credits", "deposit", "deposits", "lodgement", "lodgements", "lodgment", "lodgments", "cr", "inflow", "inflows"],
  balance: ["balance"],
  amount: ["amount", "amt"],
  ref: ["reference", "ref", "cheque", "check"],
};

/**
 * Banks name the money columns in many ways. Phrases that only mean in/out together with a
 * money word ("Money In", "Paid out", "Amount Out", "Payments in") are turned into the standard
 * words, so a bare "in"/"out" elsewhere in a letterhead is never mistaken for a column.
 */
export function normaliseHeading(s: string): string {
  return s
    .toLowerCase()
    .replace(/\b(?:money|paid|cash|funds|amount|amt|payments?|receipts?|transactions?|txn|trans)\s*[-_/]?\s*(?:out|outgoing|outgoings|debited|spent)\b/g, " debit ")
    .replace(/\b(?:money|paid|cash|funds|amount|amt|payments?|receipts?|transactions?|txn|trans)\s*[-_/]?\s*(?:in|incoming|received|credited)\b/g, " credit ")
    .replace(/\bmoneyout\b/g, " debit ")
    .replace(/\bmoneyin\b/g, " credit ")
    .replace(/\b(?:money|paid|cash)\s+(?:out|in)\b/g, " ");
}

const rowText = (row: Cell[]) =>
  row
    .map((c) => (typeof c === "string" ? c : ""))
    .join(" ")
    .toLowerCase();

function groupsIn(text: string): Group[] {
  const words = normaliseHeading(text).match(/[a-z]+/g) ?? [];
  const found: Group[] = [];
  (Object.keys(GROUP_WORDS) as Group[]).forEach((g) => {
    if (words.some((w) => GROUP_WORDS[g].includes(w))) found.push(g);
  });
  return found;
}

/** Share of the non-empty cells that are not numbers (a heading row is words, a data row has amounts) */
function textShare(row: Cell[]): number {
  const cells = row.filter((c) => c !== "" && c !== null && c !== undefined);
  if (!cells.length) return 0;
  return cells.filter((c) => typeof c === "string" && parseNumber(c) === null).length / cells.length;
}

/**
 * The table's heading row: the first row among the first 40 that is mostly words and names
 * at least `minGroups` of date / description / debit / credit / balance / amount / reference.
 * Returns 0 when nothing looks like headings, which is what the screens assumed before.
 */
export function detectHeaderRow(raw: Cell[][], minGroups = 2): number {
  const limit = Math.min(raw.length, 40);
  for (let i = 0; i < limit; i++) {
    if (textShare(raw[i]) < 0.8) continue;
    if (groupsIn(rowText(raw[i])).length >= minGroups) return i;
  }
  return 0;
}

// ── Cell parsing ─────────────────────────────────────────────────────────────

const splitLines = (c: Cell): string[] =>
  String(c ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s !== "");

/** "1,937,849.26", "(500.00)", 50 -> number; anything else -> null */
export function parseNumber(c: Cell): number | null {
  if (typeof c === "number") return Number.isFinite(c) ? c : null;
  if (typeof c !== "string") return null;
  let s = c.trim().replace(/[₦$€£\s]/g, "");
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) {
    neg = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/,/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return neg ? -n : n;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};
const pad = (n: number) => String(n).padStart(2, "0");

/** Excel serial -> YYYY-MM-DD (valid for any date after 1900-03-01) */
function serialToIso(serial: number): string {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function validYmd(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/**
 * Some readers (notably AI) hand back every date as YYYY-DD-MM. That is certain, not a guess, when
 * some date has a "month" above 12 and none has a "day" above 12; then the whole column is swapped.
 */
function isoDayMonthSwapped(cells: Cell[]): boolean {
  let monthOver12 = false;
  let dayOver12 = false;
  for (const c of cells) {
    const m = typeof c === "string" ? c.trim().match(/^(\d{4})-(\d{2})-(\d{2})/) : null;
    if (!m) continue;
    if (+m[2] > 12) monthOver12 = true;
    if (+m[3] > 12) dayOver12 = true;
  }
  return monthOver12 && !dayOver12;
}

const swapIso = (c: Cell): Cell => (typeof c === "string" ? c.trim().replace(/^(\d{4})-(\d{2})-(\d{2})/, "$1-$3-$2") : c);

/** A date in any layout statements use. Day-first for 12/03/2026 (Nigerian banks). null if not a date. */
export function parseDate(c: Cell): string | null {
  if (typeof c === "number") return c >= 20000 && c <= 80000 ? serialToIso(c) : null;
  if (typeof c !== "string") return null;
  const s = c.trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  // A real calendar date only: "2026-27-01" (day and month the wrong way round) is not one
  if (m) return validYmd(+m[1], +m[2], +m[3]) ? `${m[1]}-${m[2]}-${m[3]}` : null;
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (m) return validYmd(+m[3], +m[2], +m[1]) ? `${m[3]}-${pad(+m[2])}-${pad(+m[1])}` : null;
  m = s.match(/^(\d{1,2})[\s\-\/]([A-Za-z]{3,4})[a-z]*[\s\-\/,]*(\d{4})$/);
  if (m && MONTHS[m[2].toLowerCase()]) return `${m[3]}-${pad(MONTHS[m[2].toLowerCase()])}-${pad(+m[1])}`;
  // 06-MAR-26 (two-digit year, as printed on many bank PDFs)
  m = s.match(/^(\d{1,2})[\s\-\/]([A-Za-z]{3,4})[a-z]*[\s\-\/,]*(\d{2})$/);
  if (m && MONTHS[m[2].toLowerCase()]) return `${+m[3] < 70 ? 2000 + +m[3] : 1900 + +m[3]}-${pad(MONTHS[m[2].toLowerCase()])}-${pad(+m[1])}`;
  return null;
}

const isDateCell = (c: Cell): boolean => {
  if (typeof c === "number") return parseDate(c) !== null;
  const lines = splitLines(c);
  return lines.length > 0 && lines.every((l) => parseDate(l) !== null);
};

const isNumberCell = (c: Cell): boolean => {
  if (typeof c === "number") return true;
  const lines = splitLines(c);
  return lines.length > 0 && lines.every((l) => parseNumber(l) !== null);
};

const round2 = (n: number) => Math.round(n * 100) / 100;

// ── Column resolution ────────────────────────────────────────────────────────

type ColumnMap = Partial<Record<Role, number>>;

function resolveColumns(raw: Cell[][], headerRow: number, overrides?: Record<number, Role>): ColumnMap | null {
  const header = raw[headerRow] ?? [];
  const width = Math.max(...raw.slice(headerRow, headerRow + 40).map((r) => r.length), header.length);
  const map: ColumnMap = {};

  if (overrides && Object.keys(overrides).length) {
    for (const [idx, role] of Object.entries(overrides)) if (ROLES.includes(role)) map[role] = Number(idx);
    if (map.date !== undefined && map.description !== undefined && (map.debit !== undefined || map.credit !== undefined || map.amount !== undefined)) {
      return map;
    }
    return null;
  }

  // Look at what the data actually is, column by column
  const sample = raw.slice(headerRow + 1, headerRow + 41).filter((r) => r.some((c) => c !== "" && c !== null && c !== undefined));
  const stats = Array.from({ length: width }, (_, c) => {
    let date = 0, num = 0, text = 0, textLen = 0, filled = 0;
    for (const r of sample) {
      const cell = r[c];
      if (cell === "" || cell === null || cell === undefined) continue;
      filled++;
      if (isDateCell(cell)) date++;
      else if (isNumberCell(cell)) num++;
      else { text++; textLen += String(cell).length; }
    }
    return { c, filled, date, num, text, avgLen: text ? textLen / text : 0 };
  });

  const dateCols = stats.filter((s) => s.filled && s.date / s.filled >= 0.6).map((s) => s.c);
  const textCols = stats.filter((s) => s.filled && s.text / s.filled >= 0.6 && !dateCols.includes(s.c));
  if (!dateCols.length || !textCols.length) return null;
  map.date = dateCols[0];
  if (dateCols[1] !== undefined) map.valueDate = dateCols[1];

  // The description is the wordiest text column; a shorter text column beside it is a reference
  const byLen = [...textCols].sort((a, b) => b.avgLen - a.avgLen);
  map.description = byLen[0].c;
  if (byLen[1]) map.reference = byLen[1].c;

  const numCols = stats
    .filter((s) => s.filled && s.num / s.filled >= 0.5 && !dateCols.includes(s.c) && s.c !== map.description)
    .map((s) => s.c);

  // The order the headings name the money columns in (headings may be merged into one cell)
  const order: Group[] = [];
  header.forEach((cell) => {
    const words = normaliseHeading(typeof cell === "string" ? cell : "").match(/[a-z]+/g) ?? [];
    words.forEach((w) => {
      (["debit", "credit", "balance", "amount"] as Group[]).forEach((g) => {
        if (GROUP_WORDS[g].includes(w) && !order.includes(g)) order.push(g);
      });
    });
  });

  let roles: Role[];
  if (numCols.length === order.length && order.length >= 1) roles = order as Role[];
  else if (numCols.length === 3) roles = ["debit", "credit", "balance"];
  else if (numCols.length === 2) roles = order.includes("debit") || order.includes("credit") ? ["debit", "credit"] : ["amount", "balance"];
  else if (numCols.length === 1) roles = ["amount"];
  else return null;
  numCols.forEach((c, i) => { map[roles[i]] = c; });

  if (map.debit === undefined && map.credit === undefined && map.amount === undefined) return null;
  return map;
}

// ── The statement ────────────────────────────────────────────────────────────

const clean = (c: Cell) => String(c ?? "").replace(/\s+/g, " ").trim();

export function analyzeStatement(
  raw: Cell[][],
  options?: { headerRow?: number; columns?: Record<number, Role> },
): StatementAnalysis | null {
  if (!raw.length) return null;
  const headerRow = options?.headerRow ?? detectHeaderRow(raw, 3);
  const header = raw[headerRow];
  if (!header) return null;
  // Auto-detected rows must really look like a statement's headings
  if (options?.headerRow === undefined) {
    const g = groupsIn(rowText(header));
    // A plain expense/income list (date, description, amount) is not a statement: it has no debit/credit/balance
    if (g.length < 3 || !g.some((x) => x === "debit" || x === "credit" || x === "balance")) return null;
  }

  const cols = resolveColumns(raw, headerRow, options?.columns);
  if (!cols || cols.date === undefined || cols.description === undefined) return null;

  const rows: StatementRow[] = [];
  const unreadable: UnreadableRow[] = [];
  const dateCol: number = cols.date;
  const datesSwapped = isoDayMonthSwapped(raw.slice(headerRow + 1).flatMap((r) => splitLines(r?.[dateCol]).map((x) => x as Cell)));
  let opening: number | null = null;
  let closing: number | null = null;

  const numAt = (r: Cell[], c: number | undefined, i: number, n: number): number | null => {
    if (c === undefined) return null;
    const lines = splitLines(r[c]);
    if (!lines.length) return null;
    return parseNumber(lines.length === n ? lines[i] : lines[0]);
  };

  // When the whole date column is YYYY-DD-MM, put every date the right way round before reading rows
  const fixRow = (row: Cell[] | undefined): Cell[] | undefined => {
    if (!datesSwapped || !row || typeof row[dateCol] !== "string") return row;
    const copy = [...row];
    copy[dateCol] = splitLines(row[dateCol]).map((l) => swapIso(l)).join("\n");
    return copy;
  };

  for (let i = headerRow + 1; i < raw.length; i++) {
    const r = fixRow(raw[i]);
    if (!r || r.every((c) => c === "" || c === null || c === undefined)) continue;
    const sourceRow = i + 1;
    const desc = clean(r[cols.description]).toLowerCase();

    // Opening / closing balance lines
    const lastNum = [...r].reverse().map((c) => parseNumber(c)).find((n) => n !== null) ?? null;
    if (/opening\s+balance|balance\s+(brought|b\/f)|brought\s+forward/.test(desc)) { opening = lastNum; continue; }
    if (/closing\s+balance|balance\s+(carried|c\/f)|carried\s+forward/.test(desc)) { closing = lastNum; continue; }
    if (/^total/.test(desc) && !isDateCell(r[cols.date])) continue;

    if (!isDateCell(r[cols.date])) {
      // Something with money in it that is not a transaction line: do not lose it silently
      const hasMoney = r.some((c, idx) => idx !== cols.description && isNumberCell(c) && c !== "");
      if (hasMoney) unreadable.push({ sourceRow, text: clean(r.join(" ")).slice(0, 160) });
      continue;
    }

    const dateLines = typeof r[cols.date] === "number" ? [String(r[cols.date])] : splitLines(r[cols.date]);
    const n = dateLines.length;
    const money = [cols.debit, cols.credit, cols.amount, cols.balance].filter((c): c is number => c !== undefined);
    // A merged row: every money cell must split into the same number of lines as the dates
    if (n > 1 && !money.every((c) => splitLines(r[c]).length === n || splitLines(r[c]).length === 0)) {
      unreadable.push({ sourceRow, text: clean(r.join(" ")).slice(0, 160) });
      continue;
    }
    const descLines = splitLines(r[cols.description]);
    const descSplits = n > 1 && descLines.length === n;

    for (let k = 0; k < n; k++) {
      const flags: string[] = [];
      if (n > 1) flags.push("Split from a merged row - check against your statement");
      if (n > 1 && !descSplits) flags.push("Description could not be split reliably");
      const dateRaw = typeof r[cols.date] === "number" ? (r[cols.date] as number) : dateLines[k];
      const date = parseDate(dateRaw) ?? clean(dateRaw);
      if (!parseDate(dateRaw)) flags.push("Date could not be read - type the right date");
      else if (datesSwapped) flags.push("Day and month were the wrong way round in the file and have been corrected - check the date");

      let debit = numAt(r, cols.debit, k, n) ?? 0;
      let credit = numAt(r, cols.credit, k, n) ?? 0;
      const single = numAt(r, cols.amount, k, n);
      const balance = numAt(r, cols.balance, k, n);
      let direction: "in" | "out" | null = null;

      if (cols.debit !== undefined || cols.credit !== undefined) {
        if (debit < 0) { credit = -debit; debit = 0; }
        if (debit > 0 && !(credit > 0)) direction = "out";
        else if (credit > 0 && !(debit > 0)) direction = "in";
        else if (debit > 0 && credit > 0) flags.push("Has both a debit and a credit amount");
        else flags.push("No amount");
      } else if (single !== null) {
        // One signed amount column: the sign is only a hint, the balance decides below
        if (single < 0) { debit = -single; direction = "out"; }
        else if (single > 0) { credit = single; direction = null; flags.push("Direction not given by the file - choose In or Out"); }
        else flags.push("No amount");
      }

      const description = descSplits ? clean(descLines[k]) : n > 1 && k > 0 ? "(part of merged row above)" : clean(r[cols.description]);
      rows.push({
        key: n > 1 ? `${sourceRow}.${k + 1}` : String(sourceRow),
        sourceRow,
        date,
        description,
        reference: cols.reference !== undefined ? clean(r[cols.reference]) : "",
        debit: round2(debit),
        credit: round2(credit),
        amount: round2(Math.max(debit, credit)),
        direction,
        balance,
        flags,
      });
    }
  }

  // Follow the running balance: each row's balance must equal the one before +/- its amount
  let prev = opening;
  let openingDerived = false;
  for (const row of rows) {
    if (row.balance === null) continue;
    const unknownDirection = row.direction === null && row.amount > 0;
    if (prev === null) {
      // No opening line: derive it from the first row (that row cannot be checked, the rest can)
      prev = unknownDirection ? null : round2(row.balance - (row.credit - row.debit));
      if (prev === null) { prev = row.balance; continue; }
      opening = prev;
      openingDerived = true;
    }
    const delta = round2(row.balance - prev);

    if (unknownDirection) {
      // Single-amount file: only the balance movement can say which way the money went
      if (Math.abs(Math.abs(delta) - row.amount) <= 0.005) {
        row.direction = delta > 0 ? "in" : "out";
        row.credit = delta > 0 ? row.amount : 0;
        row.debit = delta > 0 ? 0 : row.amount;
        row.flags = row.flags.filter((f) => !f.startsWith("Direction not given"));
        row.flags.push("Direction taken from the balance movement");
      } else {
        row.flags.push(`Balance moved by ${delta} but this row is ${row.amount} - a row may be missing`);
      }
    } else {
      const expected = round2(row.credit - row.debit);
      if (Math.abs(delta - expected) > 0.005) {
        if (delta !== 0 && expected !== 0 && Math.sign(delta) !== Math.sign(expected) && Math.abs(Math.abs(delta) - row.amount) <= 0.005) {
          row.flags.push(`Balance says money went ${delta > 0 ? "in" : "out"}, the columns say ${expected > 0 ? "in" : "out"}`);
        } else {
          row.flags.push(`Balance does not add up: it moved by ${delta}, this row is ${expected} - a row may be missing or wrong`);
        }
      }
    }
    prev = row.balance;
  }
  const chainOk = unreadable.length === 0 && rows.every((r) => !r.flags.some((f) => f.startsWith("Balance")));

  const lastBalance = [...rows].reverse().find((r) => r.balance !== null)?.balance ?? null;
  if (closing === null) closing = lastBalance;
  const totalIn = round2(rows.reduce((s, r) => s + (r.direction === "in" ? r.amount : 0), 0));
  const totalOut = round2(rows.reduce((s, r) => s + (r.direction === "out" ? r.amount : 0), 0));
  const net = round2(rows.reduce((s, r) => s + r.credit - r.debit, 0));
  const reconciles = opening !== null && closing !== null ? Math.abs(round2(opening + net - closing)) < 0.01 : null;

  return {
    headerRow,
    rows,
    unreadable,
    opening,
    openingDerived,
    closing,
    net,
    totalIn,
    totalOut,
    chainOk,
    reconciles,
    hasKobo: rows.some((r) => Math.abs(r.amount - Math.round(r.amount)) > 0.001),
  };
}

/** Plain table for the existing mapping screens: canonical headings, one clean row per transaction */
export function statementToTable(a: StatementAnalysis): { headers: string[]; rows: (string | number)[][] } {
  return {
    headers: ["Date", "Description", "Reference", "Debit", "Credit", "Balance"],
    rows: a.rows.map((r) => [r.date, r.description, r.reference, r.debit || "", r.credit || "", r.balance ?? ""]),
  };
}
