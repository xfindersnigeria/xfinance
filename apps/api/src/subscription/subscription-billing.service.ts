import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import { PrismaService } from '@/prisma/prisma.service';
import { PaystackService, PaystackVerify } from './paystack.service';
import { SubscriptionService } from './subscription.service';

function addCycle(from: Date, cycle: 'Monthly' | 'Annual'): Date {
  const d = new Date(from);
  if (cycle === 'Annual') d.setFullYear(d.getFullYear() + 1);
  else d.setMonth(d.getMonth() + 1);
  return d;
}

/** Paid plans: checkout with Paystack, then apply the plan exactly once per payment. */
@Injectable()
export class SubscriptionBillingService {
  private readonly logger = new Logger(SubscriptionBillingService.name);

  constructor(
    private prisma: PrismaService,
    private paystack: PaystackService,
    private subscriptions: SubscriptionService,
  ) {}

  /** Price (whole naira) of a plan for a cycle. */
  price(tier: { monthlyPrice: number | null; yearlyPrice: number | null }, cycle: 'Monthly' | 'Annual') {
    return (cycle === 'Annual' ? tier.yearlyPrice : tier.monthlyPrice) ?? 0;
  }

  async checkout(groupId: string, userId: string, email: string, tierId: string, cycle: 'Monthly' | 'Annual') {
    const [tier, group] = await Promise.all([
      this.prisma.subscriptionTier.findUnique({ where: { id: tierId } }),
      this.prisma.group.findUnique({ where: { id: groupId }, select: { subdomain: true } }),
    ]);
    if (!tier || !tier.isPublic) throw new NotFoundException('Plan not found');
    if (!group) throw new NotFoundException('Group not found');
    const sub = await this.prisma.subscription.findUnique({ where: { groupId }, select: { billingExempt: true } });
    if (sub?.billingExempt) throw new BadRequestException('Your plan is managed by XFinance — no payment is needed.');
    const amount = this.price(tier, cycle);
    if (amount <= 0) throw new BadRequestException(`The ${tier.name} plan has no ${cycle.toLowerCase()} price — use Subscribe instead.`);

    const reference = `XF-${createId()}`;
    await this.prisma.subscriptionPayment.create({
      data: { groupId, tierId, tierName: tier.name, billingCycle: cycle, amount, reference, initiatedBy: userId },
    });
    const init = await this.paystack.initialize({
      email,
      amountKobo: amount * 100,
      reference,
      callbackUrl: `https://${group.subdomain}.xfinance.ng/subscription`,
      metadata: { groupId, tierId, cycle },
    });
    return { authorizationUrl: init.authorization_url, reference };
  }

  /** Called by the return page and by the webhook; safe to call any number of times. */
  async confirm(reference: string, groupId?: string) {
    const payment = await this.prisma.subscriptionPayment.findUnique({ where: { reference } });
    if (!payment || (groupId && payment.groupId !== groupId)) throw new NotFoundException('Payment not found');
    if (payment.status === 'Paid') return { status: 'Paid' as const, tierName: payment.tierName };

    const v: PaystackVerify = await this.paystack.verify(reference);
    if (v.status !== 'success') return { status: 'Pending' as const, tierName: payment.tierName };
    if (v.amount !== payment.amount * 100 || v.currency !== payment.currency) {
      this.logger.error(`Amount mismatch for ${reference}: paid ${v.amount} ${v.currency}, expected ${payment.amount * 100}`);
      throw new BadRequestException('The amount paid does not match this order. Please contact support with your payment reference.');
    }
    await this.apply(payment.id, v);
    return { status: 'Paid' as const, tierName: payment.tierName };
  }

  /** Webhook entry (charge.success). The verify call re-checks with Paystack, not just the posted body. */
  async onWebhook(event: any) {
    if (event?.event !== 'charge.success') return;
    const reference = event?.data?.reference;
    if (typeof reference !== 'string') return;
    try {
      await this.confirm(reference);
    } catch (e) {
      this.logger.warn(`Webhook for ${reference} not applied: ${e instanceof Error ? e.message : e}`);
    }
  }

  private async apply(paymentId: string, v: PaystackVerify) {
    const result = await this.prisma.$transaction(async (tx) => {
      // Claim: only one caller (return page vs webhook) gets past this
      const claimed = await tx.subscriptionPayment.updateMany({
        where: { id: paymentId, status: 'Pending' },
        data: { status: 'Paid', paidAt: new Date(), providerId: String(v.id), channel: v.channel ?? null },
      });
      if (claimed.count !== 1) return null;

      const p = await tx.subscriptionPayment.findUniqueOrThrow({ where: { id: paymentId } });
      const tier = await tx.subscriptionTier.findUniqueOrThrow({
        where: { id: p.tierId },
        include: { subscriptionModules: { select: { moduleId: true } } },
      });
      const current = await tx.subscription.findUnique({ where: { groupId: p.groupId } });
      // The initiating user may have been removed since checkout; history just records null then
      const initiator = p.initiatedBy && (await tx.user.findUnique({ where: { id: p.initiatedBy }, select: { id: true } }))?.id || null;
      const now = new Date();
      // Renewing the same plan before it ends adds time on top; otherwise the new period starts now
      const stillRunning = current?.isActive && current.billingEndDate && current.billingEndDate > now;
      const start = stillRunning && current!.subscriptionTierId === p.tierId ? current!.billingEndDate! : now;
      const end = addCycle(start, p.billingCycle);

      const data = {
        subscriptionTierId: tier.id,
        tierName: tier.name,
        maxUsers: tier.maxUsers ?? -1,
        maxEntities: tier.maxEntities ?? -1,
        isActive: true,
        billingStartDate: start,
        billingEndDate: end,
        renewalDate: end,
        endDate: end,
      };
      if (current) await tx.subscription.update({ where: { groupId: p.groupId }, data });
      else await tx.subscription.create({ data: { groupId: p.groupId, ...data } });
      await tx.group.update({ where: { id: p.groupId }, data: { billingCycle: p.billingCycle } });
      await tx.subscriptionHistory.create({
        data: {
          groupId: p.groupId,
          previousTierId: current?.subscriptionTierId ?? null,
          previousTierName: current?.tierName ?? null,
          newTierId: tier.id,
          newTierName: tier.name,
          changeReason: `payment ${p.reference}`,
          changedByUserId: initiator,
          effectiveDate: now,
        },
      });
      return { groupId: p.groupId, moduleIds: tier.subscriptionModules.map((m) => m.moduleId) };
    });
    if (result) await this.subscriptions.refreshAfterPlanChange(result.groupId, result.moduleIds);
  }
}
