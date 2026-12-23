import { normaliseHeading, type Cell } from "./statementTable";

/**
 * Reads a bank statement PDF that has real text (not a scan) on the user's own device: no AI,
 * nothing is uploaded. It rebuilds the table from where each word sits on the page, then hands it
 * to the same reader and running-balance checks the CSV/Excel import uses, so a misread row is
 * caught the same way.
 */
export interface PdfItem {
  x: number; // left edge
  y: number; // baseline (PDF space: larger = higher on the page)
  w: number; // width
  s: string;
}

type Left = { kind: "date" | "desc" | "other"; label: string; x: number };
type Num = { label: string; x: number };

const NUM_LABEL = /^(deposit|deposits|credit|credits|cr|withdrawal|withdrawals|debit|debits|dr|amount|balance)$/i;
const DESC_LABEL = /^(details|description|narration|narrative|particulars|remarks)$/i;
const OTHER_LABEL = /^(branch|reference|ref|cheque|channel|teller)$/i;
// 1,234.50 / 0.00 / (500.00) / -20.00, optionally behind a few letters that belong to the narrative
const MONEY = /^([A-Za-z&]*)(\(?-?[\d,]*\d\.\d{2}\)?)$/;
const DATE_TEXT = /\d{1,2}\s*[-\/.\s]\s*(?:[A-Za-z]{3,9}|\d{1,2})\s*[-\/.\s]\s*\d{2,4}/;
const OPENING_TEXT = /brought\s+forward|opening\s+balance|balance\s+b\/f/i;
const END_TEXT = /end\s+of\s+statement/i;

/** Items on one visual line (same baseline within a few points), left to right */
function toLines(items: PdfItem[]): PdfItem[][] {
  const lines: { y: number; items: PdfItem[] }[] = [];
  for (const it of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const line = lines.find((l) => Math.abs(l.y - it.y) < 3);
    if (line) line.items.push(it);
    else lines.push({ y: it.y, items: [it] });
  }
  return lines.map((l) => l.items.sort((a, b) => a.x - b.x));
}

/** The heading line: names a balance and at least one money column */
function readHeader(rawLine: PdfItem[]): { left: Left[]; nums: Num[] } | null {
  // "Money" "In" are two words on the page but one column heading: join them when they mean debit/credit
  const line: PdfItem[] = [];
  for (const it of rawLine) {
    const prev = line[line.length - 1];
    const joined = prev ? normaliseHeading(`${prev.s} ${it.s}`).trim() : "";
    if (prev && (joined === "debit" || joined === "credit") && it.x - (prev.x + prev.w) < 12) {
      line[line.length - 1] = { x: prev.x, y: prev.y, w: it.x + it.w - prev.x, s: joined };
    } else line.push(it);
  }
  const words = line.map((i) => i.s.trim().toLowerCase());
  if (!words.some((w) => w === "balance")) return null;
  if (!words.some((w) => NUM_LABEL.test(w) && w !== "balance")) return null;

  const left: Left[] = [];
  const nums: Num[] = [];
  let pending: PdfItem[] = [];
  const close = (kind: Left["kind"]) => {
    if (!pending.length) return;
    const label = pending.map((p) => p.s.trim()).join(" ");
    // A "Reference" heading beside the details is the clipped tail of the details themselves
    const prev = left[left.length - 1];
    if (!(kind === "other" && /^ref/i.test(label) && prev?.kind === "desc")) {
      left.push({ kind, label, x: pending[0].x });
    }
    pending = [];
  };
  for (const it of line) {
    const w = it.s.trim();
    if (!w) continue;
    if (NUM_LABEL.test(w)) {
      close("other");
      nums.push({ label: w, x: it.x });
      continue;
    }
    pending.push(it);
    if (/^date$/i.test(w)) close("date");
    else if (DESC_LABEL.test(w)) close("desc");
    else if (OTHER_LABEL.test(w)) close("other");
  }
  close("other");
  if (!left.some((l) => l.kind === "date") || !left.some((l) => l.kind === "desc") || !nums.length) return null;
  return { left, nums };
}

/** Words on a line joined the way they were printed: a gap means a space, touching pieces are glued */
function joinText(pieces: { x: number; w: number; s: string }[]): string {
  let out = "";
  let end = -Infinity;
  for (const p of [...pieces].sort((a, b) => a.x - b.x)) {
    if (out && p.x - end > 8) out += " ";
    out += p.s.trim();
    end = p.x + p.w;
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Pages of text items -> a plain grid (heading row + one row per transaction) that
 * `analyzeStatement` understands. Returns [] when the pages hold no statement table.
 */
export function buildStatementGrid(pages: PdfItem[][]): Cell[][] {
  let header: { left: Left[]; nums: Num[] } | null = null;
  let firstHeader: { left: Left[]; nums: Num[] } | null = null;
  const rows: Cell[][] = [];
  let lastDesc: { row: Cell[]; idx: number } | null = null;
  let done = false;

  for (const page of pages) {
    if (done) break;
    for (const line of toLines(page)) {
      const text = line.map((i) => i.s).join(" ");
      const h = readHeader(line);
      if (h) {
        header = h;
        firstHeader ??= h;
        continue;
      }
      if (!header) continue;
      if (END_TEXT.test(text)) {
        done = true;
        break;
      }

      const dateG = header.left.filter((l) => l.kind === "date");
      const descG = header.left.find((l) => l.kind === "desc")!;
      const numX = header.nums.map((n) => n.x);
      const bucket = { dates: dateG.map(() => [] as PdfItem[]), desc: [] as { x: number; w: number; s: string }[], nums: header.nums.map(() => "") };
      let junkLeft = false;

      for (const it of line) {
        const s = it.s.trim();
        if (!s) continue;
        const m = s.match(MONEY);
        if (m) {
          // nearest money column by where the amount starts (letters stuck in front are narrative overflow)
          const startX = it.x + (m[1] ? Math.min(it.w * (m[1].length / s.length), 12) : 0);
          let best = 0;
          numX.forEach((nx, i) => { if (Math.abs(nx - startX) < Math.abs(numX[best] - startX)) best = i; });
          if (Math.abs(numX[best] - startX) <= 45) {
            bucket.nums[best] = m[2];
            if (m[1]) bucket.desc.push({ x: it.x, w: it.w * (m[1].length / s.length), s: m[1] });
            continue;
          }
        }
        // text belongs to the last heading that starts at or left of it: a date column, the
        // details (also catching a clipped Reference tail), or a column we do not need (branch)
        const owner = [...header.left].reverse().find((l) => it.x + 3 >= l.x);
        if (!owner) junkLeft = true;
        else if (owner.kind === "date") bucket.dates[dateG.indexOf(owner)].push(it);
        else if (owner.kind === "desc") bucket.desc.push({ x: it.x, w: it.w, s });
      }

      const dates = bucket.dates.map((d) => joinText(d.map((i) => ({ x: i.x, w: i.w, s: i.s }))).replace(/\s+/g, ""));
      const desc = joinText(bucket.desc);
      const hasMoney = bucket.nums.some((n) => n !== "");
      const isTxn = dates[0] !== "" && DATE_TEXT.test(dates[0]);

      if (isTxn && hasMoney) {
        const row: Cell[] = [...dates, desc, ...bucket.nums];
        rows.push(row);
        lastDesc = { row, idx: dates.length };
      } else if (!isTxn && OPENING_TEXT.test(desc) && hasMoney) {
        rows.push([...dates.map(() => ""), desc, ...bucket.nums]);
        lastDesc = null;
      } else if (!isTxn && !hasMoney && !junkLeft && desc && lastDesc && dates.every((d) => d === "")) {
        // the rest of a narrative that wrapped onto a second line
        lastDesc.row[lastDesc.idx] = `${lastDesc.row[lastDesc.idx]} ${desc}`.trim();
      }
    }
  }

  if (!firstHeader || !rows.length) return [];
  const heads = [...firstHeader.left.filter((l) => l.kind === "date").map((l) => l.label), firstHeader.left.find((l) => l.kind === "desc")!.label, ...firstHeader.nums.map((n) => n.label)];
  return [heads, ...rows];
}

let workerReady = false;

/** Reads every page's words with their positions (in the browser, nothing leaves the device) */
export async function readPdfItems(file: File): Promise<PdfItem[][]> {
  const pdfjs = await import("pdfjs-dist");
  if (!workerReady) {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
    workerReady = true;
  }
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), verbosity: 0 }).promise;
  const pages: PdfItem[][] = [];
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      pages.push(
        content.items
          .filter((i: any) => typeof i.str === "string" && i.str.trim() !== "")
          .map((i: any) => ({ x: i.transform[4], y: i.transform[5], w: i.width, s: i.str })),
      );
    }
  } finally {
    await doc.destroy();
  }
  return pages;
}

/** A PDF with real text -> the grid the statement reader takes; [] when it is a scan or has no table */
export async function readPdfGrid(file: File): Promise<Cell[][]> {
  return buildStatementGrid(await readPdfItems(file));
}
