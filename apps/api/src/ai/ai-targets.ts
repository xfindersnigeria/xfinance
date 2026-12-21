/**
 * What each import screen needs from an uploaded table. The AI is only ever
 * asked to pick, for each of these fields, the uploaded column that holds it -
 * it can never invent a field or a column.
 */
export type AiPurpose = 'expense' | 'income' | 'asset' | 'statement';

export interface AiTargetField {
  key: string;
  description: string;
  required: boolean;
}

export const AI_TARGETS: Record<AiPurpose, AiTargetField[]> = {
  expense: [
    { key: 'date', description: 'Transaction date', required: true },
    { key: 'description', description: 'Narrative / memo of the expense', required: true },
    { key: 'amount', description: 'Expense amount (a single positive amount)', required: true },
    { key: 'reference', description: 'Invoice, cheque or reference number', required: false },
    { key: 'payee', description: 'Vendor, supplier or recipient name', required: false },
    { key: 'category', description: 'Expense category / type / class label', required: false },
  ],
  income: [
    { key: 'date', description: 'Transaction date', required: true },
    { key: 'description', description: 'Narrative / memo of the income', required: true },
    { key: 'amount', description: 'Income amount (a single positive amount)', required: true },
    { key: 'reference', description: 'Invoice, receipt or reference number', required: false },
    { key: 'customerName', description: 'Customer or payer name', required: false },
    { key: 'category', description: 'Income category / type / class label', required: false },
  ],
  asset: [
    { key: 'name', description: 'Asset name or description', required: true },
    { key: 'category', description: 'Asset class, e.g. Motor vehicle, Furniture, Plant & Machinery', required: false },
    { key: 'purchaseDate', description: 'Date the asset was bought / acquired', required: true },
    { key: 'purchaseCost', description: 'Purchase cost / total cost of the asset', required: true },
    {
      key: 'openingAccumulatedDepreciation',
      description: 'Accumulated depreciation already charged up to the opening date',
      required: false,
    },
  ],
  statement: [
    { key: 'date', description: 'Transaction / value date', required: true },
    { key: 'description', description: 'Narrative / details of the transaction', required: true },
    { key: 'reference', description: 'Bank reference, cheque or transaction id', required: false },
    { key: 'debit', description: 'Money out / withdrawal / debit amount column', required: false },
    { key: 'credit', description: 'Money in / deposit / credit amount column', required: false },
    { key: 'amount', description: 'A single signed amount column (use only when there is no separate debit and credit)', required: false },
    { key: 'balance', description: 'Running balance after the transaction', required: false },
  ],
};

export const isAiPurpose = (v: unknown): v is AiPurpose =>
  typeof v === 'string' && Object.prototype.hasOwnProperty.call(AI_TARGETS, v);
