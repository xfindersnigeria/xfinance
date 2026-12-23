import * as XLSX from "xlsx";
import { analyzeStatement, detectHeaderRow, statementToTable, type Cell, type Role, type StatementAnalysis } from "./statementTable";
import { apiClient } from "@/lib/api/client";
import { readPdfGrid } from "./pdfStatement";

/** What an import screen needs from the uploaded table (must match the server's ai-targets) */
export type ImportPurpose = "expense" | "income" | "asset" | "statement";

export interface SheetTable {
  headers: string[];
  rows: (string | number)[][];
  /** Problems found while reading (e.g. a PDF whose rows do not add up) */
  warnings: string[];
  /** True when the table was read out of a PDF by AI, so it needs a closer look */
  fromPdf: boolean;
}

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_PDF_BYTES = 8 * 1024 * 1024;

export const isPdf = (file: File) => /\.pdf$/i.test(file.name) || file.type === "application/pdf";

/** CSV / Excel -> the sheet exactly as laid out (first sheet, no header assumptions) */
export function fileToRawGrid(file: File): Promise<Cell[][]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const wb = XLSX.read(e.target?.result, { type: "array", cellDates: false });
        resolve(XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "" }) as Cell[][]);
      } catch (err) {
        reject(err);
      }
    };
    reader.onerror = reject;
    reader.readAsArrayBuffer(file);
  });
}

/** CSV / Excel -> headers + rows (first sheet; headings found below any letterhead) */
export function fileToSheetRows(file: File): Promise<{ headers: string[]; rows: (string | number)[][] }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const wb = XLSX.read(e.target?.result, { type: "array", cellDates: false });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const raw: any[][] = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
        if (!raw.length) {
          resolve({ headers: [], rows: [] });
          return;
        }
        // Skip a letterhead / account block above the table (bank exports)
        const start = detectHeaderRow(raw as Cell[][]);
        const headers = (raw[start] as any[]).map((h) => String(h ?? "").trim());
        const rows = raw.slice(start + 1).map((r) =>
          headers.map((_, i) => {
            const v = (r as any[])[i];
            return v === null || v === undefined ? "" : v;
          }),
        );
        resolve({ headers, rows });
      } catch (err) {
        reject(err);
      }
    };
    reader.onerror = reject;
    reader.readAsArrayBuffer(file);
  });
}

/** Read a table out of a PDF on the server (AI). The caller must have the user's consent. */
async function extractPdfTable(file: File, purpose: ImportPurpose): Promise<SheetTable> {
  const body = new FormData();
  body.append("purpose", purpose);
  body.append("file", file);
  const res = await apiClient<{ headers: string[]; rows: (string | number)[][]; warnings: string[] }>(
    "ai/extract-table",
    { method: "POST", body },
  );
  return { headers: res.headers, rows: res.rows, warnings: res.warnings ?? [], fromPdf: true };
}

/** CSV, Excel or (with consent) PDF -> one table shape for every import screen */
export async function loadTable(
  file: File,
  purpose: ImportPurpose,
  options: { pdfAllowed: boolean },
): Promise<SheetTable> {
  if (isPdf(file)) {
    if (!options.pdfAllowed) throw new Error("Accept the AI notice to upload a PDF");
    if (file.size > MAX_PDF_BYTES) throw new Error("PDF too large - max 8MB");
    return extractPdfTable(file, purpose);
  }
  if (!/\.(csv|xlsx|xls)$/i.test(file.name)) {
    throw new Error("Only CSV, Excel (.xlsx, .xls) or PDF files are supported");
  }
  if (file.size > MAX_UPLOAD_BYTES) throw new Error("File too large - max 10MB");
  if (purpose === "statement") {
    // Bank statements: read the table by its structure (merged headings, glued rows) and check the balances
    const analysis = analyzeStatement(await fileToRawGrid(file));
    if (analysis && analysis.rows.length) {
      const t = statementToTable(analysis);
      const warnings: string[] = [];
      if (analysis.unreadable.length) warnings.push(`${analysis.unreadable.length} row(s) could not be read and were left out`);
      if (analysis.reconciles === false) warnings.push("Opening balance + transactions does not equal the closing balance - check the file");
      return { headers: t.headers, rows: t.rows, warnings, fromPdf: false };
    }
  }
  const { headers, rows } = await fileToSheetRows(file);
  return { headers, rows, warnings: [], fromPdf: false };
}

/**
 * Ask the AI which column holds each field. Returns {} when AI is off or fails -
 * the caller's built-in matching still applies, so this never blocks an import.
 */
export async function suggestMapping(
  purpose: ImportPurpose,
  headers: string[],
  rows: (string | number)[][],
): Promise<Record<string, string>> {
  try {
    const res = await apiClient<{ mapping: Record<string, string | null>; source: string }>(
      "ai/map-columns",
      {
        method: "POST",
        body: JSON.stringify({ purpose, headers, sampleRows: rows.slice(0, 5) }),
      },
    );
    const out: Record<string, string> = {};
    for (const [key, header] of Object.entries(res.mapping ?? {})) {
      if (header && headers.includes(header)) out[key] = header;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Combine the built-in header matching with the AI's suggestion: the AI wins
 * where it has an answer, the built-in match fills the rest.
 */
export function mergeMapping<K extends string>(
  keys: readonly K[],
  headers: string[],
  heuristic: (header: string) => K | "",
  ai: Record<string, string>,
): Record<K, string> {
  const out = Object.fromEntries(keys.map((k) => [k, ""])) as Record<K, string>;
  for (const h of headers) {
    const k = heuristic(h);
    if (k && !out[k]) out[k] = h;
  }
  for (const k of keys) if (ai[k]) out[k] = ai[k];
  return out;
}

const problemScore = (a: StatementAnalysis | null) =>
  a === null
    ? Number.POSITIVE_INFINITY
    : a.unreadable.length * 3 +
      a.rows.filter((r) => r.flags.some((f) => f.startsWith("Balance") || f.startsWith("Date") || f.startsWith("No amount"))).length +
      (a.reconciles === false ? 5 : 0);

/**
 * Read a bank statement: the built-in reader first (exact, checked against the running balance).
 * When it finds no table or leaves problems and AI is available, the AI works out the layout from
 * the first rows (masked) and the same reader is run with it. The cleaner of the two wins, so the
 * AI can only help. The caller always shows the result for review.
 */
export async function readStatement(
  raw: Cell[][],
  aiEnabled: boolean,
): Promise<{ analysis: StatementAnalysis | null; usedAi: boolean }> {
  const builtIn = analyzeStatement(raw);
  if (builtIn && problemScore(builtIn) === 0) return { analysis: builtIn, usedAi: false };
  if (!aiEnabled) return { analysis: builtIn, usedAi: false };
  try {
    const layout = await apiClient<{ headerRow: number | null; columns: Record<string, string> }>("ai/statement-layout", {
      method: "POST",
      body: JSON.stringify({ rows: raw.slice(0, 30) }),
    });
    if (layout.headerRow === null) return { analysis: builtIn, usedAi: false };
    const columns: Record<number, Role> = {};
    for (const [i, role] of Object.entries(layout.columns ?? {})) columns[Number(i)] = role as Role;
    const viaAi = analyzeStatement(raw, { headerRow: layout.headerRow, columns });
    if (viaAi && viaAi.rows.length && problemScore(viaAi) < problemScore(builtIn)) return { analysis: viaAi, usedAi: true };
  } catch {
    // AI is optional: fall back to what the built-in reader found
  }
  return { analysis: builtIn, usedAi: false };
}

/**
 * Read a bank statement PDF. A PDF with real text is read on the user's device (exact, private, no
 * AI, checked against the running balance). Only when that fails - a scan, or a layout the reader
 * does not know - and the user has accepted the AI notice is the file sent to AI. Throws a message
 * that says which step failed, so the user knows what to do next.
 */
export async function readStatementPdf(
  file: File,
  aiAllowed: boolean,
): Promise<{ analysis: StatementAnalysis; warnings: string[]; via: "device" | "ai" }> {
  if (file.size > MAX_UPLOAD_BYTES) throw new Error("File too large - max 10MB");
  let local: StatementAnalysis | null = null;
  try {
    const grid = await readPdfGrid(file);
    if (grid.length) local = analyzeStatement(grid, { headerRow: 0 });
  } catch {
    local = null; // damaged, password-protected or unreadable: treated as "no text found"
  }
  const localOk = !!local && local.rows.length > 0;
  if (localOk && problemScore(local) === 0) return { analysis: local!, warnings: [], via: "device" };

  if (!aiAllowed) {
    if (localOk) {
      return { analysis: local!, warnings: ["Some rows did not match the running balance - check them before importing"], via: "device" };
    }
    throw new Error(
      "No statement table could be read from this PDF (it may be a scan or an unusual layout). Tick the AI notice to let AI try, or download CSV/Excel from your bank.",
    );
  }
  if (file.size > MAX_PDF_BYTES) throw new Error("PDF too large for AI reading - max 8MB");

  let t: SheetTable;
  try {
    t = await extractPdfTable(file, "statement");
  } catch (e) {
    if (localOk) return { analysis: local!, warnings: ["AI could not help, so this is the on-device reading - check every flagged row"], via: "device" };
    const why = e instanceof Error && e.message ? e.message : "the AI service did not answer";
    throw new Error(`AI could not read this PDF (${why}). Try again, or download CSV/Excel from your bank.`);
  }
  const viaAi = analyzeStatement([t.headers, ...t.rows], { headerRow: 0 });
  if (viaAi && viaAi.rows.length && (!localOk || problemScore(viaAi) < problemScore(local))) {
    return { analysis: viaAi, warnings: t.warnings, via: "ai" };
  }
  if (localOk) return { analysis: local!, warnings: ["Some rows did not match the running balance - check them before importing"], via: "device" };
  throw new Error("AI read the PDF but found no debit/credit table in it. Try CSV/Excel from your bank.");
}

export interface AccountSuggestion {
  accountId: string | null;
  /** 0..1 */
  confidence: number;
  source: "history" | "ai" | "none";
}

/** Suggestions at or above this are filled in for the user; below it the user is asked to review */
export const CONFIDENT = 0.85;

/**
 * Suggest the expense / income account for each transaction from how this entity posted similar
 * ones before, then AI. Returns {} on any failure: suggestions are a convenience, never a blocker.
 */
export async function suggestAccounts(
  items: { key: string; description: string; kind: "expense" | "income" }[],
): Promise<Record<string, AccountSuggestion>> {
  const out: Record<string, AccountSuggestion> = {};
  for (let i = 0; i < items.length; i += 300) {
    try {
      const res = await apiClient<{ suggestions: Record<string, AccountSuggestion> }>("ai/suggest-accounts", {
        method: "POST",
        body: JSON.stringify({ items: items.slice(i, i + 300) }),
      });
      Object.assign(out, res.suggestions ?? {});
    } catch {
      // keep what we have
    }
  }
  return out;
}

export interface AiMatch {
  statementId: string;
  bookId: string;
  confidence: number;
  source: "ai" | "rule";
}

/**
 * Ask which leftover statement lines correspond to which book entries. The server only allows
 * pairs with the same direction and exactly the same amount, so the AI can only choose among
 * those. Throws on failure (the caller tells the user).
 */
export async function suggestAiMatches(
  statement: { id: string; date: string; description: string; reference?: string; amount: number }[],
  book: { id: string; date: string; description: string; reference?: string; amount: number }[],
): Promise<AiMatch[]> {
  const res = await apiClient<{ matches: AiMatch[] }>("ai/suggest-matches", {
    method: "POST",
    body: JSON.stringify({ statement, book }),
  });
  return res.matches ?? [];
}
