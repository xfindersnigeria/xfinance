/**
 * Sample cells are sent to the AI only so it can recognise what a column holds
 * (a date, an amount, a narrative...). Its shape matters, not the identifying
 * details, so personal identifiers are masked before anything leaves the server:
 *   - e-mail addresses
 *   - long digit runs (account numbers, phone numbers, card numbers, BVN/NIN):
 *     each digit becomes 9, so the length and "this is a number" survive
 *   - long free text is cut short
 * Ordinary amounts and dates (short digit groups) are left as they are.
 */
const MAX_CELL_LENGTH = 40;

export function redactCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let s = String(value).trim();
  s = s.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]');
  // 9+ digits in a row (an amount like 1,234,567,890 has separators so it is untouched)
  s = s.replace(/\d{9,}/g, (m) => '9'.repeat(m.length));
  // +234 801 234 5678 style phone numbers
  s = s.replace(/\+?\d[\d\s-]{9,}\d/g, (m) => (/[.,]/.test(m) ? m : m.replace(/\d/g, '9')));
  return s.length > MAX_CELL_LENGTH ? `${s.slice(0, MAX_CELL_LENGTH)}…` : s;
}

export function redactRows(rows: unknown[][], maxRows = 5): string[][] {
  return rows.slice(0, maxRows).map((r) => (Array.isArray(r) ? r.map(redactCell) : []));
}
