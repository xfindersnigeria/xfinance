import { MatchSuggestService } from './match-suggest.service';

const tx = (id: string, date: string, amount: number, description = '', reference = '') => ({ id, date, amount, description, reference });

describe('MatchSuggestService', () => {
  it('only offers pairs the rules allow, and one-to-one', async () => {
    const seen: string[] = [];
    const ai: any = {
      enabled: true,
      askJson: async (_u: string, p: string) => {
        seen.push(p);
        // tries to pair s1 with a wrong-amount entry and s2 with an entry that is not a candidate
        return { s1: { bookId: 'b-wrong', confidence: 0.99 }, s2: { bookId: 'b2', confidence: 0.95 } };
      },
    };
    const svc = new MatchSuggestService(ai);
    const out = await svc.suggest(
      'u',
      [tx('s1', '2026-03-01', -500), tx('s2', '2026-03-02', 1000.5)],
      [tx('b-wrong', '2026-03-01', -501), tx('b2', '2026-03-03', 1000.5), tx('b-out', '2026-03-03', -1000.5)],
    );
    expect(out).toEqual([{ statementId: 's2', bookId: 'b2', confidence: 0.9, source: 'ai' }]);
    // s1 had no allowed candidate at all, so it was never sent
    expect(seen[0]).not.toContain('"id":"s1"');
  });

  it('refuses opposite directions and amounts that differ by a kobo', async () => {
    const ai: any = { enabled: false };
    const svc = new MatchSuggestService(ai);
    expect(await svc.suggest('u', [tx('s', '2026-03-01', 100)], [tx('b', '2026-03-01', -100)])).toEqual([]);
    expect(await svc.suggest('u', [tx('s', '2026-03-01', 100.01)], [tx('b', '2026-03-01', 100)])).toEqual([]);
  });

  it('without AI, offers only unambiguous pairs, at low confidence', async () => {
    const svc = new MatchSuggestService({ enabled: false } as any);
    const out = await svc.suggest(
      'u',
      [tx('s1', '2026-03-01', 200), tx('s2', '2026-03-01', 300), tx('s3', '2026-03-01', 300)],
      [tx('b1', '2026-03-04', 200), tx('b2', '2026-03-04', 300)],
    );
    expect(out).toEqual([{ statementId: 's1', bookId: 'b1', confidence: 0.6, source: 'rule' }]);
  });

  it('never sends raw narrations', async () => {
    const prompts: string[] = [];
    const ai: any = { enabled: true, askJson: async (_u: string, p: string) => { prompts.push(p); return {}; } };
    const svc = new MatchSuggestService(ai);
    await svc.suggest('u', [tx('s', '2026-03-01', 100, 'NIP CR/MOB/BIYO KAOJE MAISHAGALI/UBN', '1222425336')], [tx('b', '2026-03-01', 100, 'Payment')]);
    expect(prompts[0]).not.toMatch(/kaoje|maishagali/i);
    expect(prompts[0]).not.toContain('1222425336');
  });
});
