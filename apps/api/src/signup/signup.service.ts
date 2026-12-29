import { ConflictException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '@/prisma/prisma.service';
import { BullmqService } from '@/bullmq/bullmq.service';
import { CacheService } from '@/cache/cache.service';
import { generateSubdomain } from '@/auth/utils/helper';
import { SignupDto } from './signup.dto';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DEFAULT_TRIAL_DAYS = 30;

@Injectable()
export class SignupService {
  constructor(
    private prisma: PrismaService,
    private bullmq: BullmqService,
    private cache: CacheService,
  ) {}

  private async trialDays(): Promise<number> {
    const s = await (this.prisma as any).subscriptionSettings.findFirst();
    if (s && s.trialPeriodEnabled === false) return 0;
    return s?.trialDurationDays || DEFAULT_TRIAL_DAYS;
  }

  /** Plans shown on the signup page (public, price + a short feature list). */
  async plans() {
    const [tiers, trialDays] = await Promise.all([
      this.prisma.subscriptionTier.findMany({
        where: { isPublic: true },
        include: { subscriptionModules: { include: { module: { select: { displayName: true } } } } },
        orderBy: { monthlyPrice: 'asc' },
      }),
      this.trialDays(),
    ]);
    return {
      trialDays,
      plans: tiers.map((t) => ({
        id: t.id,
        name: t.name,
        description: t.description,
        monthlyPrice: t.monthlyPrice ?? 0,
        yearlyPrice: t.yearlyPrice ?? 0,
        maxUsers: t.maxUsers,
        maxEntities: t.maxEntities,
        customBranding: !!t.customBranding,
        prioritySupport: !!t.prioritySupport,
        modules: t.subscriptionModules.map((m) => m.module.displayName).filter(Boolean),
      })),
    };
  }

  private async uniqueSubdomain(name: string): Promise<string> {
    const base = generateSubdomain(name) || 'workspace';
    for (let i = 0; i < 50; i++) {
      const candidate = i === 0 ? base : `${base}-${i + 1}`;
      const taken = await this.prisma.group.findUnique({ where: { subdomain: candidate } });
      if (!taken) return candidate;
    }
    return `${base}-${createId().slice(0, 6)}`;
  }

  async signup(dto: SignupDto) {
    const email = dto.email.trim().toLowerCase();
    const groupName = dto.groupName.trim();

    if (await this.prisma.user.findUnique({ where: { email } })) {
      throw new ConflictException('An account with this email already exists. Sign in instead.');
    }
    if (await this.prisma.group.findFirst({ where: { name: { equals: groupName, mode: 'insensitive' } } })) {
      throw new ConflictException('A group with this name already exists. Use a different group name.');
    }
    const tier = await this.prisma.subscriptionTier.findUnique({ where: { id: dto.tierId } });
    if (!tier || !tier.isPublic) throw new NotFoundException('That plan is no longer available. Please pick another.');

    const subdomain = await this.uniqueSubdomain(groupName);
    const groupId = createId();
    const entityId = createId();
    const [firstName, ...rest] = dto.fullName.trim().split(/\s+/);
    const free = !(tier.monthlyPrice || tier.yearlyPrice);
    const trialDays = free ? 0 : await this.trialDays();

    try {
      await this.prisma.group.create({
        data: {
          id: groupId,
          name: groupName,
          legalName: groupName,
          logo: { publicId: '', secureUrl: '' },
          taxId: '',
          industry: '',
          address: '',
          city: '',
          province: '',
          postalCode: '',
          country: '',
          email,
          phone: dto.phone?.trim() || '',
          subdomain,
          billingCycle: dto.billingCycle,
        },
      });
    } catch (e: any) {
      if (e?.code === 'P2002') throw new ConflictException('That group name or workspace address is already taken.');
      throw new HttpException('Could not create the workspace. Please try again.', HttpStatus.BAD_REQUEST);
    }
    await this.cache.delete('groups:subdomains:all');
    for (const key of ['subscription:superadmin:stats', 'dashboard:superadmin:stats', 'groups:superadmin:stats']) {
      await this.cache.delete(key);
    }

    // The existing group job builds roles, currencies and the chart of accounts, then — because of
    // `signup` — creates the owner with the password they chose, the first entity and the trial.
    await this.bullmq.addJob('create-group-user', {
      groupId,
      email,
      groupName,
      groupSlug: subdomain,
      logo: '',
      signup: {
        passwordHash: await bcrypt.hash(dto.password, 10),
        firstName,
        lastName: rest.join(' ') || '-',
        tierId: tier.id,
        trialDays,
        entity: {
          id: entityId,
          name: dto.entityName.trim(),
          currency: dto.currency,
          yearEnd: `${MONTHS[dto.yearEndMonth - 1]} ${dto.yearEndDay}`,
        },
      },
    });

    return {
      subdomain,
      loginUrl: `https://${subdomain}.xfinance.ng/auth/login`,
      trialDays,
      plan: tier.name,
    };
  }
}
