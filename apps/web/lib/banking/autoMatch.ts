/**
 * Suggest which bank-statement lines correspond to which book entries.
 * Pure and local: nothing is sent anywhere, and nothing is applied here - the
 * caller ticks the pairs it returns, and the user can untick any of them.
 *
 * A pair is only considered when the amount is identical AND the direction agrees
 * (money in vs money out). Dates and references then decide how confident it is.
 * Matching is one-to-one: a book entry is never used for two statement lines.
 */
export interface MatchTx {
  id: string;
  date: string; // YYYY-MM-DD
  description: string;
  reference: string;
  /** positive = money in, negative = money out */
  amount: number;
}

export interface MatchPair {
  statementId: string;
  bookId: string;
  score: number;
  /** Plain-language reason, e.g. "same amount, same day, same reference" */
  reason: string;
}

/** Pairs scoring at least this are applied automatically */
export const AUTO_MATCH_THRESHOLD = 70;

const DAY_MS = 86_400_000;
/** Without a matching reference, a pair more than this many days apart is not suggested */
const MAX_DAYS_WITHOUT_REF = 7;
const MAX_DAYS_WITH_REF = 30;

const normRef = (s: string) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

function tokens(s: string): Set<string> {
  return new Set(
    (s ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3),
  );
}

function dayDiff(a: string, b: string): number | null {
  const da = Date.parse(a.slice(0, 10));
  const db = Date.parse(b.slice(0, 10));
  if (Number.isNaN(da) || Number.isNaN(db)) return null;
  return Math.abs(Math.round((da - db) / DAY_MS));
}

function scorePair(s: MatchTx, b: MatchTx): { score: number; reason: string; days: number } | null {
  // Same amount, same direction - anything else is never a match
  if (Math.abs(s.amount - b.amount) >= 0.005) return null;
  if (Math.sign(s.amount) !== Math.sign(b.amount)) return null;

  const sRef = normRef(s.reference);
  const bRef = normRef(b.reference);
  const refEqual = !!sRef && !!bRef && sRef === bRef;
  const refContains =
    !refEqual && sRef.length >= 4 && bRef.length >= 4 && (sRef.includes(bRef) || bRef.includes(sRef));

  const days = dayDiff(s.date, b.date);
  if (days === null) return null;
  const limit = refEqual || refContains ? MAX_DAYS_WITH_REF : MAX_DAYS_WITHOUT_REF;
  if (days > limit) return null;

  let score = 50;
  const reasons = ["same amount"];

  if (days === 0) { score += 30; reasons.push("same day"); }
  else if (days <= 1) { score += 25; reasons.push("1 day apart"); }
  else if (days <= 3) { score += 15; reasons.push(`${days} days apart`); }
  else if (days <= 7) { score += 5; reasons.push(`${days} days apart`); }
  else reasons.push(`${days} days apart`);

  if (refEqual) { score += 40; reasons.push("same reference"); }
  else if (refContains) { score += 25; reasons.push("similar reference"); }

  const ta = tokens(s.description);
  const tb = tokens(b.description);
  if (ta.size && tb.size) {
    let shared = 0;
    ta.forEach((t) => { if (tb.has(t)) shared++; });
    const overlap = shared / (ta.size + tb.size - shared);
    if (overlap > 0) {
      score += Math.round(overlap * 20);
      if (overlap >= 0.3) reasons.push("similar description");
    }
  }

  return { score, reason: reasons.join(", "), days };
}

export function suggestMatches(
  statement: MatchTx[],
  book: MatchTx[],
  threshold: number = AUTO_MATCH_THRESHOLD,
): MatchPair[] {
  const candidates: (MatchPair & { days: number; order: number })[] = [];
  let order = 0;
  for (const s of statement) {
    for (const b of book) {
      const r = scorePair(s, b);
      if (r && r.score >= threshold) {
        candidates.push({ statementId: s.id, bookId: b.id, score: r.score, reason: r.reason, days: r.days, order: order++ });
      }
    }
  }
  // Best first; ties go to the closer date, then to the earlier row (deterministic)
  candidates.sort((x, y) => y.score - x.score || x.days - y.days || x.order - y.order);

  const usedStatement = new Set<string>();
  const usedBook = new Set<string>();
  const pairs: MatchPair[] = [];
  for (const c of candidates) {
    if (usedStatement.has(c.statementId) || usedBook.has(c.bookId)) continue;
    usedStatement.add(c.statementId);
    usedBook.add(c.bookId);
    pairs.push({ statementId: c.statementId, bookId: c.bookId, score: c.score, reason: c.reason });
  }
  return pairs;
}
