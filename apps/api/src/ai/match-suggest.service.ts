import { Injectable } from '@nestjs/common';
import { AiService } from './ai.service';
import { descriptionShape } from './description-shape.util';
import { redactCell } from './redact.util';

export interface MatchTx {
  id: string;
  date: string; // YYYY-MM-DD
  description: string;
  reference?: string;
  /** positive = money in, negative = money out */
  amount: number;
}

export interface MatchSuggestion {
  statementId: string;
  bookId: string;
  /** 0..1 */
  confidence: number;
  source: 'ai' | 'rule';
}

const DAY_MS = 86_400_000;
const MAX_DAYS = 60;
const MAX_STATEMENT = 150;
const MAX_BOOK = 300;
const AI_CONFIDENCE_CAP = 0.9;

const dayDiff = (a: string, b: string): number | null => {
  const da = Date.parse(String(a).slice(0, 10));
  const db = Date.parse(String(b).slice(0, 10));
  return Number.isNaN(da) || Number.isNaN(db) ? null : Math.abs(Math.round((da - db) / DAY_MS));
};

/**
 * Suggests statement <-> book matches the strict local matcher left over.
 * The code decides which pairs are allowed at all (same direction, same amount to the kobo,
 * within 60 days); the AI only chooses among those, using the wording and the dates. It can
 * never pair things the rules forbid, and every pair is still confirmed by the user.
 */
@Injectable()
export class MatchSuggestService {
  constructor(private readonly ai: AiService) {}

  async suggest(userId: string, statement: MatchTx[], book: MatchTx[]): Promise<MatchSuggestion[]> {
    const st = statement.slice(0, MAX_STATEMENT);
    const bk = book.slice(0, MAX_BOOK);

    // Allowed pairs, decided by rules
    const candidates = new Map<string, { book: MatchTx; days: number }[]>();
    for (const s of st) {
      const list: { book: MatchTx; days: number }[] = [];
      for (const b of bk) {
        if (Math.sign(s.amount) !== Math.sign(b.amount)) continue;
        if (Math.abs(Math.abs(s.amount) - Math.abs(b.amount)) >= 0.005) continue;
        const d = dayDiff(s.date, b.date);
        if (d === null || d > MAX_DAYS) continue;
        list.push({ book: b, days: d });
      }
      if (list.length) candidates.set(s.id, list);
    }
    if (!candidates.size) return [];

    const answers: Record<string, { bookId: string | null; confidence: number }> = {};
    if (this.ai.enabled) {
      const items = st
        .filter((s) => candidates.has(s.id))
        .map((s) => ({
          id: s.id,
          shape: descriptionShape(s.description),
          ref: redactCell(s.reference ?? ''),
          candidates: candidates.get(s.id)!.map((c) => ({
            id: c.book.id,
            daysApart: c.days,
            shape: descriptionShape(c.book.description),
            ref: redactCell(c.book.reference ?? ''),
          })),
        }));
      const prompt = [
        'You help reconcile a bank statement with the books.',
        'For each statement line, pick which candidate book entry is the same real-world transaction, using the wording and how many days apart they are.',
        'The amounts already match exactly. Choose null when none of the candidates is clearly the same transaction. Never invent an id.',
        'Give a confidence between 0 and 1; be low when several candidates look equally likely.',
        '',
        JSON.stringify(items),
        '',
        'Answer as JSON: {"<statement id>": {"bookId": "<candidate id or null>", "confidence": <0..1>}} for every statement id.',
      ].join('\n');
      try {
        const raw: any = await this.ai.askJson(userId, prompt);
        for (const s of items) {
          const a = raw?.[s.id];
          const ok = typeof a?.bookId === 'string' && s.candidates.some((c) => c.id === a.bookId);
          answers[s.id] = {
            bookId: ok ? a.bookId : null,
            confidence: ok && typeof a.confidence === 'number' ? Math.max(0, Math.min(a.confidence, AI_CONFIDENCE_CAP)) : 0,
          };
        }
      } catch {
        // fall through to the rule-based answers below
      }
    }

    // Without an AI answer, a pair is only offered when it is the only candidate on both sides
    const proposals: MatchSuggestion[] = [];
    for (const [sid, list] of candidates) {
      const a = answers[sid];
      if (a?.bookId) {
        proposals.push({ statementId: sid, bookId: a.bookId, confidence: Math.round(a.confidence * 100) / 100, source: 'ai' });
      } else if (!a && list.length === 1) {
        const b = list[0].book;
        const rivals = [...candidates.entries()].filter(([id, l]) => id !== sid && l.some((c) => c.book.id === b.id));
        if (!rivals.length) proposals.push({ statementId: sid, bookId: b.id, confidence: 0.6, source: 'rule' });
      }
    }

    // One-to-one: the most confident claim on a book entry wins
    proposals.sort((x, y) => y.confidence - x.confidence);
    const usedBook = new Set<string>();
    const usedStatement = new Set<string>();
    const out: MatchSuggestion[] = [];
    for (const p of proposals) {
      if (usedBook.has(p.bookId) || usedStatement.has(p.statementId)) continue;
      usedBook.add(p.bookId);
      usedStatement.add(p.statementId);
      out.push(p);
    }
    return out;
  }
}
