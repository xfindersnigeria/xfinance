/**
 * Monthly recurring revenue, one rule for the Groups table and both superadmin
 * dashboards. Plan prices are whole naira.
 *
 * A subscription counts only when it is switched on, not legacy (free), and not a
 * trial (started inside the trial window and never paid). A group that paid
 * yearly counts one twelfth of the yearly price per month.
 */
export interface MrrLine {
  groupId: string;
  tierId: string;
  tierName: string;
  mrr: number;
}

export async function revenueContext(prisma: any) {
  const settings = await prisma.subscriptionSettings.findFirst();
  const trialDurationDays = settings?.trialDurationDays || 14;
  const cutoff = new Date(Date.now() - trialDurationDays * 24 * 60 * 60 * 1000);
  const paid = await prisma.subscriptionPayment.findMany({
    where: { status: 'Paid' },
    orderBy: { paidAt: 'desc' },
    select: { groupId: true, billingCycle: true },
  });
  const cycleByGroup = new Map<string, string>();
  for (const p of paid) if (!cycleByGroup.has(p.groupId)) cycleByGroup.set(p.groupId, p.billingCycle);
  return { cutoff, cycleByGroup };
}

/** MRR of one subscription; 0 when it is off, legacy or still a trial. */
export function subscriptionMrr(
  sub: { isActive: boolean; billingExempt: boolean; startDate: Date; groupId: string; tier?: { monthlyPrice?: number | null; yearlyPrice?: number | null } | null },
  ctx: { cutoff: Date; cycleByGroup: Map<string, string> },
): number {
  if (!sub.isActive || sub.billingExempt) return 0;
  const hasPaid = ctx.cycleByGroup.has(sub.groupId);
  if (!hasPaid && sub.startDate >= ctx.cutoff) return 0; // trial
  const yearly = ctx.cycleByGroup.get(sub.groupId) === 'Annual' && sub.tier?.yearlyPrice;
  return yearly ? Math.round(sub.tier!.yearlyPrice! / 12) : Math.round(sub.tier?.monthlyPrice || 0);
}

/** Every revenue-earning subscription (optionally only those started by `startedBefore`). */
export async function mrrLines(prisma: any, startedBefore?: Date): Promise<MrrLine[]> {
  const ctx = await revenueContext(prisma);
  const subs = await prisma.subscription.findMany({
    where: { isActive: true, billingExempt: false, ...(startedBefore ? { startDate: { lte: startedBefore } } : {}) },
    select: {
      groupId: true, startDate: true, isActive: true, billingExempt: true, subscriptionTierId: true, tierName: true,
      tier: { select: { monthlyPrice: true, yearlyPrice: true } },
    },
  });
  return subs
    .map((s: any) => ({ groupId: s.groupId, tierId: s.subscriptionTierId, tierName: s.tierName, mrr: subscriptionMrr(s, ctx) }))
    .filter((l: MrrLine) => l.mrr > 0);
}

export const sumMrr = (lines: MrrLine[]) => lines.reduce((s, l) => s + l.mrr, 0);
