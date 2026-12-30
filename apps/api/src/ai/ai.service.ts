import {
  BadGatewayException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AI_TARGETS, AiPurpose } from './ai-targets';
import { redactCell, redactRows } from './redact.util';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const TIMEOUT_MS = 120_000; // a long statement PDF takes ~40s+ to read

export interface ColumnMapping {
  /** target field -> the uploaded header that holds it (null when no column fits) */
  mapping: Record<string, string | null>;
  /** 'ai' when the model answered, 'none' when AI is off or failed (caller falls back) */
  source: 'ai' | 'none';
}

export interface ExtractedTable {
  headers: string[];
  rows: (string | number)[][];
  warnings: string[];
}

/**
 * Thin wrapper over the Gemini API. The AI layer only ever *suggests*: column
 * choices and extracted rows come back to the user for review, and every row
 * still passes the same validation as a hand-typed one before anything is saved.
 *
 * The API key is read from GEMINI_API_KEY and sent in a header (never in the
 * URL). Neither the key nor any document content is logged.
 */
const ROLES = ['date', 'valueDate', 'description', 'reference', 'debit', 'credit', 'amount', 'balance'];

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private readonly calls = new Map<string, number[]>();

  private get apiKey(): string | undefined {
    return process.env.GEMINI_API_KEY || undefined;
  }

  private get model(): string {
    return process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  }

  get enabled(): boolean {
    return !!this.apiKey;
  }

  /** Small per-user limit so one user cannot run up the AI bill: 30 calls / 10 minutes */
  private throttle(userId: string) {
    const now = Date.now();
    const recent = (this.calls.get(userId) ?? []).filter((t) => now - t < 10 * 60_000);
    if (recent.length >= 30) {
      throw new HttpException(
        'Too many AI requests. Please wait a few minutes and try again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    recent.push(now);
    this.calls.set(userId, recent);
  }

  private async generate(parts: unknown[]): Promise<unknown> {
    const key = this.apiKey;
    if (!key) throw new ServiceUnavailableException('AI is not configured on this server');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(`${API_BASE}/${this.model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: { temperature: 0, responseMimeType: 'application/json' },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        // Log Google's error category + short reason (e.g. INVALID_ARGUMENT, "document has no pages"),
        // never the raw body: it can echo the request
        let reason = '';
        try {
          const err: any = (await res.json())?.error;
          reason = [err?.status, String(err?.message ?? '').slice(0, 140)].filter(Boolean).join(': ');
        } catch {
          /* no readable body */
        }
        this.logger.warn(`Gemini request failed with status ${res.status}${reason ? ` (${reason})` : ''}`);
        throw new BadGatewayException(
          res.status === 429 ? 'The AI service is busy, try again in a minute' : 'The AI service could not process this file',
        );
      }
      const body: any = await res.json();
      const text: string | undefined = body?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) throw new BadGatewayException('The AI service returned an empty answer');
      try {
        return JSON.parse(text);
      } catch {
        throw new BadGatewayException('The AI service returned an unreadable answer');
      }
    } catch (e) {
      if (e instanceof HttpException) throw e;
      const aborted = (e as Error)?.name === 'AbortError';
      this.logger.warn(`Gemini request error: ${(e as Error)?.name ?? 'unknown'}`);
      throw new BadGatewayException(
        aborted ? 'The AI service took too long to read this file' : 'The AI service is unavailable right now',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** Ask the model a JSON question (rate limited per user). The caller must send only masked data. */
  async askJson(userId: string, prompt: string): Promise<unknown> {
    if (!this.enabled) throw new ServiceUnavailableException('AI is not configured on this server');
    this.throttle(userId);
    return this.generate([{ text: prompt }]);
  }

  /**
   * Match an uploaded table's columns to the fields an import needs. Only the
   * headers and a few masked sample rows are sent.
   */
  async mapColumns(
    userId: string,
    purpose: AiPurpose,
    headers: string[],
    sampleRows: unknown[][],
  ): Promise<ColumnMapping> {
    if (!this.enabled) return { mapping: {}, source: 'none' };
    this.throttle(userId);

    const cleanHeaders = headers.map((h) => redactCell(h));
    const targets = AI_TARGETS[purpose];
    const prompt = [
      'You match the columns of an uploaded finance spreadsheet to the fields an import needs.',
      'Columns are given by header and a few sample rows (some values are masked).',
      'For each target field, answer with the EXACT header of the column that holds it, or null if no column clearly does.',
      'Use each column for at most one field. Never invent a header. Prefer null over a guess.',
      '',
      'Target fields:',
      ...targets.map((t) => `- ${t.key}: ${t.description}${t.required ? ' (required)' : ''}`),
      '',
      `Headers: ${JSON.stringify(cleanHeaders)}`,
      `Sample rows (same column order): ${JSON.stringify(redactRows(sampleRows))}`,
      '',
      `Answer as JSON: an object with exactly these keys: ${targets.map((t) => t.key).join(', ')}.`,
    ].join('\n');

    const answer: any = await this.generate([{ text: prompt }]);

    // Never trust the model: keep only known fields, real headers, one field per header.
    const mapping: Record<string, string | null> = {};
    const used = new Set<string>();
    for (const t of targets) {
      const raw = answer?.[t.key];
      const idx = typeof raw === 'string' ? cleanHeaders.indexOf(raw) : -1;
      if (idx >= 0 && !used.has(headers[idx])) {
        mapping[t.key] = headers[idx];
        used.add(headers[idx]);
      } else {
        mapping[t.key] = null;
      }
    }
    return { mapping, source: 'ai' };
  }

  /**
   * Work out the layout of a bank statement the built-in reader could not
   * understand: which row holds the headings and what each column is. Only the
   * first rows are sent, with emails, long numbers and long text masked.
   */
  async statementLayout(
    userId: string,
    topRows: unknown[][],
  ): Promise<{ headerRow: number | null; columns: Record<string, string> }> {
    if (!this.enabled) return { headerRow: null, columns: {} };
    this.throttle(userId);

    const rows = topRows.slice(0, 30).map((r) =>
      (Array.isArray(r) ? r : []).slice(0, 20).map((c) => redactCell(typeof c === 'string' ? c.replace(/\s+/g, ' ') : c)),
    );
    const width = Math.max(0, ...rows.map((r) => r.length));
    const prompt = [
      'Below are the first rows of a bank statement spreadsheet (index = position, starting at 0).',
      'It may have a letterhead, account details, merged or misaligned headings, and the data rows may be laid out differently from the headings.',
      'Find the index of the row where the transaction table\'s data begins by naming the heading row, and say what each column index holds.',
      `Column roles allowed: ${ROLES.join(', ')}, other.`,
      'Judge columns from the DATA rows, not only the headings. Money going out is "debit", money coming in is "credit". Use "amount" only when one column holds both.',
      'If you are not sure, answer headerRow null. Never guess.',
      '',
      JSON.stringify(rows),
      '',
      'Answer as JSON: {"headerRow": number|null, "columns": {"<columnIndex>": "<role>"}}.',
    ].join('\n');

    const answer: any = await this.generate([{ text: prompt }]);
    const headerRow = Number.isInteger(answer?.headerRow) && answer.headerRow >= 0 && answer.headerRow < rows.length ? answer.headerRow : null;
    const columns: Record<string, string> = {};
    const used = new Set<string>();
    for (const [idx, role] of Object.entries(answer?.columns ?? {})) {
      const i = Number(idx);
      if (!Number.isInteger(i) || i < 0 || i >= width) continue;
      if (typeof role !== 'string' || !ROLES.includes(role) || used.has(role)) continue;
      columns[String(i)] = role;
      used.add(role);
    }
    return { headerRow, columns };
  }

  /**
   * Read a table (a bank statement, an asset list...) out of a PDF. The whole
   * document is sent to the model, so the caller must have shown the user the
   * consent notice first.
   */
  async extractTable(
    userId: string,
    purpose: AiPurpose,
    pdf: Buffer,
  ): Promise<ExtractedTable> {
    if (!this.enabled) throw new ServiceUnavailableException('AI is not configured on this server');
    this.throttle(userId);

    const targets = AI_TARGETS[purpose];
    const prompt = [
      'Extract the transaction/asset table from this PDF document.',
      'Return every data row exactly as printed. Do not summarise, merge, skip or invent rows.',
      'Skip page headers, footers, opening/closing balance summary lines and totals.',
      `Use these column headers, in this order: ${targets.map((t) => t.key).join(', ')}.`,
      'Leave a cell as an empty string when the document has no value for it.',
      'Copy every date EXACTLY as printed (for example 06-MAR-26 or 27/01/2026): do not convert, reorder or reformat the day, month and year.',
      'Amounts as plain numbers without currency symbols or thousands separators.',
      purpose === 'statement'
        ? 'Also include "openingBalance" and "closingBalance" (numbers, or null if not printed).'
        : '',
      '',
      'Answer as JSON: {"rows": [ {<header>: value, ...}, ... ]' +
        (purpose === 'statement' ? ', "openingBalance": number|null, "closingBalance": number|null' : '') +
        '}',
    ]
      .filter(Boolean)
      .join('\n');

    const answer: any = await this.generate([
      { inlineData: { mimeType: 'application/pdf', data: pdf.toString('base64') } },
      { text: prompt },
    ]);

    const rawRows: any[] = Array.isArray(answer?.rows) ? answer.rows : [];
    const headers = targets.map((t) => t.key);
    const rows = rawRows.map((r) =>
      headers.map((h) => {
        const v = r?.[h];
        return typeof v === 'number' || typeof v === 'string' ? v : '';
      }),
    );

    const warnings: string[] = [];
    if (rows.length === 0) warnings.push('No rows could be read from this PDF.');

    // A statement's own balances must agree with the rows we extracted
    if (purpose === 'statement' && rows.length) {
      const opening = Number(answer?.openingBalance);
      const closing = Number(answer?.closingBalance);
      if (Number.isFinite(opening) && Number.isFinite(closing)) {
        const di = headers.indexOf('debit');
        const ci = headers.indexOf('credit');
        const ai = headers.indexOf('amount');
        const num = (v: unknown) => {
          const n = Number(String(v ?? '').replace(/[^0-9.\-]/g, ''));
          return Number.isFinite(n) ? n : 0;
        };
        const net = rows.reduce((sum, r) => {
          if (ci >= 0 && di >= 0 && (r[ci] !== '' || r[di] !== '')) return sum + num(r[ci]) - num(r[di]);
          return ai >= 0 ? sum + num(r[ai]) : sum;
        }, 0);
        if (Math.abs(opening + net - closing) > 0.5) {
          warnings.push(
            'The extracted rows do not add up to the statement’s closing balance. Check the rows against the PDF before importing.',
          );
        }
      }
    }

    return { headers, rows, warnings };
  }
}
