/**
 * Bank narrations carry the people and companies involved:
 *   "NIP CR/MOB/BIYO KAOJE MAISHAGALI/UBN / Rm"
 * What decides the right account is the TYPE of transaction, not who it was with. The
 * "shape" keeps the leading type words and drops numbers and counterparties, so it can be
 * compared with past postings and sent to the AI without exposing who paid whom.
 */
export function descriptionShape(description: string): string {
  let s = String(description ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // The Nigerian NIP layout puts the sender/beneficiary after "/MOB/"
  s = s.replace(/\/\s*MOB\s*\/.*$/i, '/MOB');
  const words = s
    .toLowerCase()
    .split(/[^a-z+]+/)
    .filter((w) => w.length > 0);

  // After "to"/"from" keep at most two words (the start of a name, never the whole of it)
  const out: string[] = [];
  let afterParty = -1;
  for (const w of words) {
    if (afterParty >= 0) {
      if (afterParty >= 2) break;
      afterParty++;
    } else if (w === 'to' || w === 'from') {
      afterParty = 0;
    }
    out.push(w);
    if (out.length >= 5) break;
  }
  return out.join(' ');
}

export interface HistoryHit {
  accountId: string;
  confidence: number;
}

/**
 * Best account for a description from past postings (shape -> accounts used and how often).
 * Confidence = how consistently that shape was posted to one account, scaled by how many
 * times it has been seen, so one past posting is trusted less than five.
 */
export function matchHistory(
  shape: string,
  history: Map<string, Map<string, number>>,
): HistoryHit | null {
  const used = history.get(shape);
  if (!shape || !used) return null;
  let total = 0;
  let top: [string, number] | null = null;
  for (const [accountId, n] of used) {
    total += n;
    if (!top || n > top[1]) top = [accountId, n];
  }
  if (!top) return null;
  const share = top[1] / total;
  const weight = total >= 3 ? 0.97 : total === 2 ? 0.92 : 0.88;
  return { accountId: top[0], confidence: Math.round(share * weight * 100) / 100 };
}

export function buildHistory(rows: { description: string | null; accountId: string }[]): Map<string, Map<string, number>> {
  const map = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const shape = descriptionShape(r.description ?? '');
    if (!shape) continue;
    const inner = map.get(shape) ?? new Map<string, number>();
    inner.set(r.accountId, (inner.get(r.accountId) ?? 0) + 1);
    map.set(shape, inner);
  }
  return map;
}
