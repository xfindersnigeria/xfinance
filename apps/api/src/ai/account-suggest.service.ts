import { Injectable } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { AiService } from './ai.service';
import { buildHistory, descriptionShape, matchHistory } from './description-shape.util';

export interface SuggestItem {
  key: string;
  description: string;
  kind: 'expense' | 'income';
}

export interface Suggestion {
  accountId: string | null;
  /** 0..1 */
  confidence: number;
  source: 'history' | 'ai' | 'none';
}

/** Below this the user is asked to review; the UI uses the same number */
export const CONFIDENT = 0.85;
const AI_CONFIDENCE_CAP = 0.9;
const MAX_ITEMS = 300;

@Injectable()
export class AccountSuggestService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AiService,
  ) {}

  async suggest(userId: string, entityId: string, items: SuggestItem[]): Promise<Record<string, Suggestion>> {
    const result: Record<string, Suggestion> = {};
    const list = items.slice(0, MAX_ITEMS);
    for (const it of list) result[it.key] = { accountId: null, confidence: 0, source: 'none' };

    for (const kind of ['expense', 'income'] as const) {
      const group = list.filter((i) => i.kind === kind);
      if (!group.length) continue;
      await this.suggestKind(userId, entityId, kind, group, result);
    }
    return result;
  }

  private async suggestKind(
    userId: string,
    entityId: string,
    kind: 'expense' | 'income',
    items: SuggestItem[],
    result: Record<string, Suggestion>,
  ) {
    const typeName = kind === 'expense' ? 'Expenses' : 'Revenue';
    const accounts = await this.prisma.account.findMany({
      where: { entityId, subCategory: { category: { type: { name: typeName } } } },
      select: { id: true, code: true, name: true },
      orderBy: { code: 'asc' },
    });
    if (!accounts.length) return;
    const valid = new Set(accounts.map((a) => a.id));

    // How this entity has posted before
    const past =
      kind === 'expense'
        ? (
            await this.prisma.expenses.findMany({
              where: { entityId },
              orderBy: { createdAt: 'desc' },
              take: 1500,
              select: { description: true, expenseAccountId: true },
            })
          ).map((e) => ({ description: e.description, accountId: e.expenseAccountId }))
        : (
            await this.prisma.receipt.findMany({
              where: { entityId, incomeAccountId: { not: null } },
              orderBy: { createdAt: 'desc' },
              take: 1500,
              select: { incomeAccountId: true, receiptItem: { select: { itemName: true }, take: 1 } },
            })
          ).map((r) => ({ description: r.receiptItem[0]?.itemName ?? '', accountId: r.incomeAccountId as string }));
    const history = buildHistory(past.filter((p) => valid.has(p.accountId)));

    // 1. Past postings of the same kind of transaction (nothing leaves the server)
    const unsure: { item: SuggestItem; shape: string }[] = [];
    for (const item of items) {
      const shape = descriptionShape(item.description);
      const hit = matchHistory(shape, history);
      if (hit) result[item.key] = { accountId: hit.accountId, confidence: hit.confidence, source: 'history' };
      if (!hit || hit.confidence < CONFIDENT) unsure.push({ item, shape });
    }
    if (!unsure.length || !this.ai.enabled) return;

    // 2. The AI sees only description shapes, the chart, and aggregated past patterns
    const patterns = [...history.entries()]
      .flatMap(([shape, used]) => [...used.entries()].map(([accountId, n]) => ({ shape, accountId, n })))
      .sort((a, b) => b.n - a.n)
      .slice(0, 80);
    const prompt = [
      `You choose the ${typeName === 'Expenses' ? 'expense' : 'income'} account for bank transactions.`,
      'Each transaction is given only as a short "shape" (type words of its narration, no names or numbers).',
      'Choose from the chart of accounts below. Use the entity\'s past postings when a shape is similar.',
      'If you are not sure, give a low confidence (below 0.5) or null. Never invent an account id.',
      '',
      `Chart of accounts: ${JSON.stringify(accounts.map((a) => ({ id: a.id, code: a.code, name: a.name })))}`,
      `Past postings (shape -> accountId, times): ${JSON.stringify(patterns)}`,
      `Transactions: ${JSON.stringify(unsure.map((u) => ({ key: u.item.key, shape: u.shape })))}`,
      '',
      'Answer as JSON: {"<key>": {"accountId": "<id or null>", "confidence": <0..1>}} for every key.',
    ].join('\n');

    let answer: any;
    try {
      answer = await this.ai.askJson(userId, prompt);
    } catch {
      return; // suggestions are optional: keep what history gave
    }
    for (const { item } of unsure) {
      const a = answer?.[item.key];
      const id = typeof a?.accountId === 'string' && valid.has(a.accountId) ? a.accountId : null;
      const conf = typeof a?.confidence === 'number' ? Math.max(0, Math.min(a.confidence, AI_CONFIDENCE_CAP)) : 0;
      const current = result[item.key];
      if (id && conf > current.confidence) {
        result[item.key] = { accountId: id, confidence: Math.round(conf * 100) / 100, source: 'ai' };
      }
    }
  }
}
