import { AiService } from './ai.service';
import { redactCell, redactRows } from './redact.util';

// AiService reads GEMINI_* from the environment
const withEnv = (env: Record<string, string>) => {
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_MODEL;
  Object.assign(process.env, env);
  return new AiService();
};

describe('redactCell', () => {
  it('masks e-mails and long digit runs but keeps amounts and dates', () => {
    expect(redactCell('ada@example.com')).toBe('[email]');
    expect(redactCell('0123456789')).toBe('9999999999');
    expect(redactCell('+234 801 234 5678')).toBe('+999 999 999 9999');
    expect(redactCell('1,250,000.50')).toBe('1,250,000.50');
    expect(redactCell('2026-03-14')).toBe('2026-03-14');
  });

  it('cuts long free text and limits the number of sample rows', () => {
    expect(redactCell('x'.repeat(100)).length).toBe(41);
    expect(redactRows(Array.from({ length: 20 }, () => ['a']), 5)).toHaveLength(5);
  });
});

describe('AiService.mapColumns', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  const answer = (obj: unknown) =>
    jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] }),
    });

  it('does nothing without an API key', async () => {
    global.fetch = jest.fn() as any;
    const svc = withEnv({});
    const r = await svc.mapColumns('u1', 'expense', ['Date'], [['2026-01-01']]);
    expect(r).toEqual({ mapping: {}, source: 'none' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('keeps only real headers, one field per header, and sends the key in a header', async () => {
    const fetchMock = answer({
      date: 'Txn Date',
      description: 'Narration',
      amount: 'Invented Column', // not in the upload
      reference: 'Txn Date', // already used by date
      payee: null,
      category: 'Class',
      sneaky: 'Narration', // not a target field
    });
    global.fetch = fetchMock as any;
    const svc = withEnv({ GEMINI_API_KEY: 'test-key' });
    const r = await svc.mapColumns(
      'u1',
      'expense',
      ['Txn Date', 'Narration', 'Class'],
      [['2026-01-01', 'Rent', 'Office']],
    );

    expect(r.source).toBe('ai');
    expect(r.mapping).toEqual({
      date: 'Txn Date',
      description: 'Narration',
      amount: null,
      reference: null,
      payee: null,
      category: 'Class',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).not.toContain('test-key');
    expect(init.headers['x-goog-api-key']).toBe('test-key');
  });

  it('masks sample cells before they are sent', async () => {
    const fetchMock = answer({ date: null, description: null, amount: null });
    global.fetch = fetchMock as any;
    const svc = withEnv({ GEMINI_API_KEY: 'k' });
    await svc.mapColumns('u1', 'expense', ['A'], [['ada@example.com 0123456789012']]);
    const sent = String(fetchMock.mock.calls[0][1].body);
    expect(sent).not.toContain('ada@example.com');
    expect(sent).not.toContain('0123456789012');
  });

  it('limits each user to 30 calls per 10 minutes', async () => {
    global.fetch = answer({ date: null }) as any;
    const svc = withEnv({ GEMINI_API_KEY: 'k' });
    for (let i = 0; i < 30; i++) await svc.mapColumns('u9', 'expense', ['A'], []);
    await expect(svc.mapColumns('u9', 'expense', ['A'], [])).rejects.toThrow(/Too many AI requests/);
    // another user is unaffected
    await expect(svc.mapColumns('u10', 'expense', ['A'], [])).resolves.toBeDefined();
  });
});
