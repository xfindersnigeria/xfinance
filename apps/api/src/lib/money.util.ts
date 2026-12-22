/**
 * Money arithmetic helpers. Amounts are stored as 2-decimal numbers, so sums of several
 * amounts can differ by a tiny floating-point error: always compare and total through these.
 */
export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/** True when two amounts are equal to the kobo */
export const sameAmount = (a: number, b: number): boolean => Math.abs(a - b) < 0.005;
