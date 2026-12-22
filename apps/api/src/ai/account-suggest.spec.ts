import { buildHistory, descriptionShape, matchHistory } from './description-shape.util';
import { AccountSuggestService } from './account-suggest.service';

describe('descriptionShape', () => {
  it('keeps the transaction type and drops counterparties and numbers', () => {
    expect(descriptionShape('NIP CR/MOB/BIYO KAOJE MAISHAGALI/UBN / Rm')).toBe('nip cr mob');
    expect(descriptionShape('ACCOUNT MAINTENANCE FEE/1222425336')).toBe('account maintenance fee');
    expect(descriptionShape('FGN Stamp Duty//NIP CR/MOB/AHMED MURTALA/GTB')).toBe('fgn stamp duty nip cr');
  });
  it('never carries more than the first two words of who a transfer is to or from', () => {
    const s = descriptionShape('TRF TO CHINEDU OKAFOR ADEBAYO LIMITED');
    expect(s).toBe('trf to chinedu okafor');
  });
  it('is the same for the same kind of transaction on different dates and amounts', () => {
    expect(descriptionShape('NIP CHARGE + VAT')).toBe(descriptionShape('NIP CHARGE + VAT 2'));
  });
});

describe('matchHistory', () => {
  const h = buildHistory([
    { description: 'NIP CHARGE + VAT', accountId: 'bank-charges' },
    { description: 'NIP CHARGE + VAT', accountId: 'bank-charges' },
    { description: 'NIP CHARGE + VAT', accountId: 'bank-charges' },
    { description: 'TRF TO UNIS FARMS', accountId: 'supplies' },
    { description: 'TRF TO UNIS FARMS', accountId: 'other' },
  ]);
  it('is confident when past postings agree', () => {
    expect(matchHistory('nip charge + vat'.replace(/\+ vat/, '+ vat'), h)?.accountId).toBe('bank-charges');
    expect(matchHistory(descriptionShape('NIP CHARGE + VAT'), h)!.confidence).toBeGreaterThanOrEqual(0.9);
  });
  it('is not confident when past postings disagree', () => {
    expect(matchHistory(descriptionShape('TRF TO UNIS FARMS'), h)!.confidence).toBeLessThan(0.85);
  });
  it('knows nothing about a new kind of transaction', () => {
    expect(matchHistory('something new', h)).toBeNull();
  });
});

describe('AccountSuggestService', () => {
  const accounts = [
    { id: 'a1', code: '5280-01', name: 'Bank Charges' },
    { id: 'a2', code: '5290-01', name: 'Rent' },
  ];
  const prisma: any = {
    account: { findMany: async () => accounts },
    expenses: {
      findMany: async () => [
        { description: 'NIP CHARGE + VAT', expenseAccountId: 'a1' },
        { description: 'NIP CHARGE + VAT', expenseAccountId: 'a1' },
      ],
    },
    receipt: { findMany: async () => [] },
  };

  it('answers from history without calling the AI, and sends the AI only what history could not settle', async () => {
    const prompts: string[] = [];
    const ai: any = {
      enabled: true,
      askJson: async (_u: string, p: string) => {
        prompts.push(p);
        return { r2: { accountId: 'a2', confidence: 0.99 }, r3: { accountId: 'not-in-chart', confidence: 0.9 } };
      },
    };
    const svc = new AccountSuggestService(prisma, ai);
    const out = await svc.suggest('u', 'e', [
      { key: 'r1', description: 'NIP CHARGE + VAT', kind: 'expense' },
      { key: 'r2', description: 'OFFICE RENT JANUARY FOR CHINEDU OKAFOR', kind: 'expense' },
      { key: 'r3', description: 'MYSTERY', kind: 'expense' },
    ]);
    expect(out.r1).toMatchObject({ accountId: 'a1', source: 'history' });
    expect(out.r1.confidence).toBeGreaterThanOrEqual(0.85);
    // AI answer is capped and must be a real account of the entity
    expect(out.r2).toMatchObject({ accountId: 'a2', source: 'ai' });
    expect(out.r2.confidence).toBeLessThanOrEqual(0.9);
    expect(out.r3).toMatchObject({ accountId: null, source: 'none' });
    // Only the unsure rows went out, as shapes, never the raw narration
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain('r1');
    // At most the first five words are sent, so the rest of a narration (and later names) stays here
    expect(prompts[0]).toContain('"shape":"office rent january for chinedu"');
    expect(prompts[0].toLowerCase()).not.toContain('okafor');
  });

  it('still returns history suggestions when AI is unavailable', async () => {
    const ai: any = { enabled: true, askJson: async () => { throw new Error('down'); } };
    const svc = new AccountSuggestService(prisma, ai);
    const out = await svc.suggest('u', 'e', [{ key: 'r1', description: 'NIP CHARGE + VAT', kind: 'expense' }]);
    expect(out.r1.accountId).toBe('a1');
  });
});
