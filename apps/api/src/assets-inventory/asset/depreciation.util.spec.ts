import {
  depreciateForYear,
  fiscalYearFor,
  fiscalYearsBetween,
  monthlyCharge,
  parseYearEnd,
} from './depreciation.util';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const iso = (date: Date) => date.toISOString().slice(0, 10);

describe('parseYearEnd', () => {
  it('parses both stored formats and falls back to Dec 31', () => {
    expect(parseYearEnd('December 31')).toEqual({ month: 12, day: 31 });
    expect(parseYearEnd('March 31')).toEqual({ month: 3, day: 31 });
    expect(parseYearEnd('06-30')).toEqual({ month: 6, day: 30 });
    expect(parseYearEnd('Sep 30')).toEqual({ month: 9, day: 30 });
    expect(parseYearEnd(null)).toEqual({ month: 12, day: 31 });
    expect(parseYearEnd('garbage')).toEqual({ month: 12, day: 31 });
    expect(parseYearEnd('13-40')).toEqual({ month: 12, day: 31 });
  });
});

describe('fiscalYearFor', () => {
  it('calendar year end', () => {
    const fy = fiscalYearFor(d('2026-09-16'), { month: 12, day: 31 });
    expect([iso(fy.start), iso(fy.end)]).toEqual(['2026-01-01', '2026-12-31']);
  });

  it('March 31 year end, before and after the boundary', () => {
    const ye = { month: 3, day: 31 };
    let fy = fiscalYearFor(d('2026-09-16'), ye);
    expect([iso(fy.start), iso(fy.end)]).toEqual(['2026-04-01', '2027-03-31']);
    fy = fiscalYearFor(d('2026-03-31'), ye);
    expect([iso(fy.start), iso(fy.end)]).toEqual(['2025-04-01', '2026-03-31']);
  });

  it('clamps February 29 in non-leap years', () => {
    const fy = fiscalYearFor(d('2026-09-16'), { month: 2, day: 29 });
    expect([iso(fy.start), iso(fy.end)]).toEqual(['2026-03-01', '2027-02-28']);
  });

  it('counts whole fiscal years between dates', () => {
    const ye = { month: 12, day: 31 };
    expect(fiscalYearsBetween(d('2023-06-01'), d('2026-01-01'), ye)).toBe(3);
    expect(fiscalYearsBetween(d('2026-02-01'), d('2026-01-01'), ye)).toBe(0);
  });
});

describe('depreciateForYear (monthly)', () => {
  const ye = { month: 12, day: 31 };
  const fy = fiscalYearFor(d('2026-09-16'), ye);

  it('counts the purchase month in full, for the full year and year-to-date', () => {
    const asset = { purchaseCost: 25_000_000, purchaseDate: d('2026-08-28'), ratePercent: 20 };
    // Annual 5,000,000. Aug-Dec = 5 months of the year
    expect(depreciateForYear(asset, fy, ye)).toMatchObject({
      isAddition: true,
      openingAccum: 0,
      chargeForYear: 2_083_333,
      netBookValue: 25_000_000 - 2_083_333,
    });
    // Year-to-date on 16 Sep: Aug + Sep = 2 months
    expect(depreciateForYear(asset, fy, ye, d('2026-09-16'))).toMatchObject({
      chargeForYear: 833_333,
      totalAccum: 833_333,
    });
  });

  it('charges one full month when bought on the last day of the month', () => {
    const r = depreciateForYear(
      { purchaseCost: 1_200_000, purchaseDate: d('2026-09-30'), ratePercent: 10 },
      fy,
      ye,
      d('2026-09-30'),
    )!;
    expect(r.chargeForYear).toBe(10_000);
  });

  it('shows nothing yet for an addition later in the year than asOf', () => {
    const r = depreciateForYear(
      { purchaseCost: 1_000_000, purchaseDate: d('2026-11-05'), ratePercent: 10 },
      fy,
      ye,
      d('2026-09-16'),
    )!;
    expect(r).toMatchObject({ chargeForYear: 0, totalAccum: 0, netBookValue: 1_000_000 });
  });

  it('year-to-date grows by one month each month', () => {
    const asset = { purchaseCost: 12_000_000, purchaseDate: d('2024-01-10'), ratePercent: 10 };
    const ytd = (iso: string) => depreciateForYear(asset, fy, ye, d(iso))!.chargeForYear;
    expect(ytd('2026-01-31')).toBe(100_000);
    expect(ytd('2026-02-15')).toBe(200_000);
    expect(ytd('2026-12-31')).toBe(1_200_000);
    // Never more than the full year, even for a later asOf date
    expect(ytd('2027-03-01')).toBe(1_200_000);
  });

  it('accumulates monthly from the purchase month for an older asset', () => {
    // Nov 2023 - Dec 2025 = 26 months of a 1,000,000/yr charge, brought forward
    const r = depreciateForYear(
      { purchaseCost: 10_000_000, purchaseDate: d('2023-11-15'), ratePercent: 10 },
      fy,
      ye,
    )!;
    expect(r).toMatchObject({
      isAddition: false,
      openingAccum: 2_166_667,
      chargeForYear: 1_000_000,
      totalAccum: 3_166_667,
      netBookValue: 6_833_333,
    });
  });

  it('caps accumulated depreciation at cost', () => {
    const r = depreciateForYear(
      { purchaseCost: 1_000_000, purchaseDate: d('2021-01-01'), ratePercent: 25 },
      fy,
      ye,
    )!;
    expect(r).toMatchObject({ openingAccum: 1_000_000, chargeForYear: 0, netBookValue: 0, fullyDepreciated: true });

    const partial = depreciateForYear(
      { purchaseCost: 1_000_000, purchaseDate: d('2023-01-01'), ratePercent: 30 },
      fy,
      ye,
    )!;
    // 36 months x 25,000 = 900k opening; only 100k left to charge
    expect(partial).toMatchObject({ openingAccum: 900_000, chargeForYear: 100_000, netBookValue: 0 });
  });

  it('uses the carried-over opening accumulated depreciation when given', () => {
    const base = {
      purchaseCost: 120_000_000,
      purchaseDate: d('2015-05-01'),
      ratePercent: 2,
      openingAccumulatedDepreciation: 7_200_000,
      openingAccumAsOf: d('2026-01-01'),
    };
    expect(depreciateForYear(base, fy, ye)).toMatchObject({
      openingAccum: 7_200_000,
      chargeForYear: 2_400_000,
      totalAccum: 9_600_000,
    });
    // YTD at end of March: 3 months of 200,000
    expect(depreciateForYear(base, fy, ye, d('2026-03-31'))).toMatchObject({ chargeForYear: 600_000 });

    // One fiscal year later the carried figure rolls forward by one year's charge
    const nextFy = fiscalYearFor(d('2027-06-01'), ye);
    expect(depreciateForYear(base, nextFy, ye)).toMatchObject({ openingAccum: 9_600_000 });
  });

  it('leaves uncategorised assets undepreciated and excludes future purchases', () => {
    const r = depreciateForYear(
      { purchaseCost: 500_000, purchaseDate: d('2024-01-01'), ratePercent: null },
      fy,
      ye,
    )!;
    expect(r).toMatchObject({ chargeForYear: 0, netBookValue: 500_000, fullyDepreciated: false });

    expect(
      depreciateForYear({ purchaseCost: 1, purchaseDate: d('2027-01-05'), ratePercent: 10 }, fy, ye),
    ).toBeNull();
  });

  it('works for a non-calendar fiscal year', () => {
    const marchYe = { month: 3, day: 31 };
    const marchFy = fiscalYearFor(d('2026-09-16'), marchYe); // Apr 2026 - Mar 2027
    const r = depreciateForYear(
      { purchaseCost: 1_200_000, purchaseDate: d('2026-06-01'), ratePercent: 10 },
      marchFy,
      marchYe,
      d('2026-09-16'),
    )!;
    // Jun, Jul, Aug, Sep = 4 months of 10,000
    expect(r).toMatchObject({ isAddition: true, chargeForYear: 40_000 });
  });
});

describe('monthlyCharge', () => {
  const ye = { month: 12, day: 31 };
  const asset = { purchaseCost: 1_000_000, purchaseDate: d('2026-03-10'), ratePercent: 10 };
  const idx = (y: number, m: number) => y * 12 + (m - 1);

  it('is zero before the purchase month and starts in it', () => {
    expect(monthlyCharge(asset, idx(2026, 2), ye)).toBe(0);
    expect(monthlyCharge(asset, idx(2026, 3), ye)).toBeGreaterThan(0);
  });

  it('twelve consecutive months add up to exactly the annual charge', () => {
    let sum = 0;
    for (let m = 1; m <= 12; m++) sum += monthlyCharge(asset, idx(2027, m), ye);
    expect(sum).toBe(100_000);
  });

  it('postings reconcile with the schedule (first partial year)', () => {
    let posted = 0;
    for (let m = 3; m <= 12; m++) posted += monthlyCharge(asset, idx(2026, m), ye);
    const schedule = depreciateForYear(asset, fiscalYearFor(d('2026-06-01'), ye), ye)!;
    expect(posted).toBe(schedule.chargeForYear);
  });

  it('stops once the asset is fully depreciated', () => {
    // 10%/yr from Mar 2026 is fully depreciated after 120 months (Feb 2036)
    expect(monthlyCharge(asset, idx(2036, 2), ye)).toBeGreaterThan(0);
    expect(monthlyCharge(asset, idx(2036, 3), ye)).toBe(0);
  });
});
