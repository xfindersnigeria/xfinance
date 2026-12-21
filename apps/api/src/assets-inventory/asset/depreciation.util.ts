/**
 * Fixed-asset depreciation maths — pure functions, no DB access.
 *
 * Convention (agreed with the business, Dec 2026 — replaces the earlier
 * "full year in the year of purchase" rule):
 *  - Straight-line on cost at the asset category's annual rate, charged MONTHLY.
 *  - The month of purchase counts as a full month.
 *  - Accumulated depreciation never exceeds cost.
 *  - The schedule for the current fiscal year is year-to-date: it grows by one
 *    month's charge each month (full year for past fiscal years).
 *  - Rounding is cumulative — the charge through month m is round(annual × m/12) —
 *    so twelve monthly charges always add up to exactly the annual charge, and the
 *    posted monthly amounts reconcile with the schedule.
 *
 * Fiscal years are treated as 12 whole months starting in the month the fiscal
 * year starts (year ends are normally month-end, e.g. "December 31").
 *
 * All dates are handled in UTC, matching how purchase dates are stored
 * (the frontend sends `new Date('YYYY-MM-DD').toISOString()`).
 */

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

export interface YearEnd {
  month: number; // 1-12
  day: number; // 1-31
}

export interface FiscalYear {
  start: Date; // inclusive, 00:00 UTC
  end: Date; // inclusive, 00:00 UTC of the last day
}

const DEFAULT_YEAR_END: YearEnd = { month: 12, day: 31 };

/**
 * `Entity.yearEnd` is a free string saved in two shapes: the API documents
 * "MM-DD" ("12-31") while the settings UIs save labels ("December 31").
 * Accepts both (plus "Dec 31"); anything unparseable falls back to Dec 31.
 */
export function parseYearEnd(raw?: string | null): YearEnd {
  if (!raw) return DEFAULT_YEAR_END;
  const value = raw.trim().toLowerCase();

  const numeric = value.match(/^(\d{1,2})[-/](\d{1,2})$/);
  if (numeric) {
    const month = Number(numeric[1]);
    const day = Number(numeric[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return { month, day };
    return DEFAULT_YEAR_END;
  }

  const label = value.match(/^([a-z]+)\.?\s+(\d{1,2})$/);
  if (label) {
    const month = MONTHS.findIndex((m) => m.startsWith(label[1].slice(0, 3))) + 1;
    const day = Number(label[2]);
    if (month >= 1 && day >= 1 && day <= 31) return { month, day };
  }

  return DEFAULT_YEAR_END;
}

function utcDate(year: number, month: number, day: number): Date {
  // Clamp to the month's length so e.g. "February 29" works in non-leap years
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1, Math.min(day, daysInMonth)));
}

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function addUtcDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

/** The fiscal year that contains `date`. */
export function fiscalYearFor(date: Date, yearEnd: YearEnd): FiscalYear {
  const day = startOfUtcDay(date);
  let end = utcDate(day.getUTCFullYear(), yearEnd.month, yearEnd.day);
  if (day > end) end = utcDate(day.getUTCFullYear() + 1, yearEnd.month, yearEnd.day);
  const previousEnd = utcDate(end.getUTCFullYear() - 1, yearEnd.month, yearEnd.day);
  return { start: addUtcDays(previousEnd, 1), end };
}

/**
 * Number of whole fiscal years from the one containing `from` up to (not
 * including) the one containing `to`. Fiscal years are labelled by the
 * calendar year they end in, so this is a difference of end-years.
 */
export function fiscalYearsBetween(from: Date, to: Date, yearEnd: YearEnd): number {
  const a = fiscalYearFor(from, yearEnd).end.getUTCFullYear();
  const b = fiscalYearFor(to, yearEnd).end.getUTCFullYear();
  return Math.max(0, b - a);
}

export function annualCharge(cost: number, ratePercent: number): number {
  return Math.round((cost * ratePercent) / 100);
}

export interface DepreciableAsset {
  purchaseCost: number;
  purchaseDate: Date;
  /** Category annual rate in percent; null when the asset has no category. */
  ratePercent: number | null;
  /**
   * Accumulated depreciation carried over from the client's previous books,
   * as at the start of the fiscal year containing `openingAccumAsOf`.
   */
  openingAccumulatedDepreciation?: number | null;
  openingAccumAsOf?: Date | null;
}

export interface AssetDepreciation {
  /** true when the asset was bought on/after the fiscal year start */
  isAddition: boolean;
  /** Accumulated depreciation at the start of the fiscal year */
  openingAccum: number;
  /** Charge for the fiscal year (year-to-date when `asOf` is inside it) */
  chargeForYear: number;
  /** openingAccum + chargeForYear */
  totalAccum: number;
  /** cost − totalAccum */
  netBookValue: number;
  fullyDepreciated: boolean;
}

/** Absolute month number (year × 12 + month index) of a date, in UTC. */
export function monthIndex(date: Date): number {
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

/** Calendar year and 1-12 month for an absolute month number. */
export function fromMonthIndex(index: number): { year: number; month: number } {
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

/** Charge for the first `months` months of an asset's life (cumulative rounding). */
function chargeForMonths(annual: number, months: number): number {
  return Math.round((annual * Math.max(0, months)) / 12);
}

/**
 * Accumulated depreciation through the END of absolute month `idx`
 * (that month's charge included), capped at cost.
 */
export function accumulatedThrough(
  asset: DepreciableAsset,
  idx: number,
  yearEnd: YearEnd,
): number {
  const cost = asset.purchaseCost;
  const annual = annualCharge(cost, asset.ratePercent ?? 0);

  let accum: number;
  const override = asset.openingAccumulatedDepreciation;
  if (override != null && asset.openingAccumAsOf) {
    // Carried-over figure as at the start of that fiscal year, then monthly charges
    const base = monthIndex(fiscalYearFor(asset.openingAccumAsOf, yearEnd).start);
    accum = override + chargeForMonths(annual, idx - base + 1);
  } else {
    accum = chargeForMonths(annual, idx - monthIndex(startOfUtcDay(asset.purchaseDate)) + 1);
  }
  return Math.min(Math.max(accum, 0), cost);
}

/** The depreciation charge for one absolute month (what a monthly posting books). */
export function monthlyCharge(
  asset: DepreciableAsset,
  idx: number,
  yearEnd: YearEnd,
): number {
  return Math.max(
    0,
    accumulatedThrough(asset, idx, yearEnd) - accumulatedThrough(asset, idx - 1, yearEnd),
  );
}

/**
 * Depreciation position of one asset for fiscal year `fy`, as at `asOf`
 * (default: the end of the fiscal year, i.e. the full-year figure). For the
 * current fiscal year pass today to get the year-to-date figure.
 * Returns null for assets bought after the fiscal year ends — they are not
 * part of this year's schedule.
 */
export function depreciateForYear(
  asset: DepreciableAsset,
  fy: FiscalYear,
  yearEnd: YearEnd,
  asOf?: Date,
): AssetDepreciation | null {
  const purchaseDay = startOfUtcDay(asset.purchaseDate);
  if (purchaseDay > fy.end) return null;

  const cost = asset.purchaseCost;
  const isAddition = purchaseDay >= fy.start;

  const fyStartIdx = monthIndex(fy.start);
  const fyEndIdx = fyStartIdx + 11;
  const asOfIdx = Math.min(asOf ? monthIndex(asOf) : fyEndIdx, fyEndIdx);

  // Everything before the fiscal year is "opening"; an addition has none
  const openingAccum = isAddition ? 0 : accumulatedThrough(asset, fyStartIdx - 1, yearEnd);
  const totalAccum = Math.max(openingAccum, accumulatedThrough(asset, asOfIdx, yearEnd));
  const chargeForYear = totalAccum - openingAccum;

  return {
    isAddition,
    openingAccum,
    chargeForYear,
    totalAccum,
    netBookValue: cost - totalAccum,
    fullyDepreciated: cost > 0 && totalAccum >= cost,
  };
}
