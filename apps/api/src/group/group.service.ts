import { Injectable, HttpException, HttpStatus } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '@/cache/cache.service';
import { FileuploadService } from '@/fileupload/fileupload.service';
import { BullmqService } from '@/bullmq/bullmq.service';
import { CreateGroupDto } from './dto/create-group.dto';
import { UpdateGroupDto } from './dto/update-group.dto';
import { GetGroupsQueryDto } from './dto/get-groups-query.dto';
import { generateSubdomain } from '@/auth/utils/helper';
import { forgetReadOnly } from './group-read-only.interceptor';
import { createId } from '@paralleldrive/cuid2';
import 'multer';
import { Prisma } from 'prisma/generated/client';

@Injectable()
export class GroupService {
  constructor(
    private prisma: PrismaService,
    private cacheService: CacheService,
    private fileuploadService: FileuploadService,
    private bullmqService: BullmqService,
  ) {}

  async create(createGroupDto: CreateGroupDto, file?: Express.Multer.File) {
    try {
      let logo: any = undefined;

      // Pre-generate the group ID so we can scope the Cloudinary path before
      // the DB record exists (upload happens before insert).
      const groupId = createId();

      // Upload logo to Cloudinary if provided
      if (file) {
        const folder = this.fileuploadService.buildAssetPath(groupId);
        logo = await this.fileuploadService.uploadFile(file, folder);
      }

      console.log('logo data', logo);
      // Always set logo with publicId and secureUrl, defaulting to empty string if not provided
      const logoData = {
        publicId: logo?.publicId || '',
        secureUrl: logo?.secureUrl || '',
      };

      // Handle subdomain selection
      const subdomain = createGroupDto.subdomain 
        ? generateSubdomain(createGroupDto.subdomain) 
        : generateSubdomain(createGroupDto.name);

      // Check if subdomain is already taken
      const existingSubdomain = await this.prisma.group.findUnique({
        where: { subdomain },
      });

      if (existingSubdomain) {
        throw new HttpException(
          `Subdomain "${subdomain}" is already in use. Please choose another.`,
          HttpStatus.CONFLICT,
        );
      }

      const { subdomain: _, ...groupData } = createGroupDto;

      const group = await this.prisma.group.create({
        data: {
          id: groupId,
          ...groupData,
          subdomain,
          logo: logoData,
        },
      });

      // Sync logo to GroupCustomization so the public branding page and
      // login page always use the same asset as the group logo.
      if (logo?.secureUrl) {
        await this.prisma.groupCustomization.upsert({
          where: { groupId: group.id },
          create: { groupId: group.id, logoUrl: logo.secureUrl, logoPublicId: logo.publicId },
          update: { logoUrl: logo.secureUrl, logoPublicId: logo.publicId },
        });
      }

      // Invalidate subdomains cache
      await this.cacheService.delete('groups:subdomains:all');

      // enqueue background job to create default role and owner user
      await this.bullmqService.addJob('create-group-user', {
        groupId: group.id,
        email: createGroupDto.email,
        groupName: createGroupDto.name,
        groupSlug: group.subdomain,
        logo: logo?.secureUrl || '',
      });

      return group;
    } catch (error) {
      throw new HttpException(
        `${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  // async create(createGroupDto: CreateGroupDto, file?: Express.Multer.File) {
  //   try {
  //     let logo: any = undefined;

  //     // Upload logo if provided
  //     if (file) {
  //       logo = await this.fileuploadService.uploadFile(file, 'groups');
  //     }

  //     const logoData = {
  //       publicId: logo?.publicId || '',
  //       secureUrl: logo?.secureUrl || '',
  //     };

  //     // ────────────────────────────────────────────────
  //     //           The important part starts here
  //     // ────────────────────────────────────────────────

  //     return await this.prisma.$transaction(async (tx) => {
  //       // 1. Create the group
  //       const group = await tx.group.create({
  //         data: {
  //           ...createGroupDto,
  //           logo: logoData,
  //         },
  //       });

  //       // 2. Create the owner/admin user (assuming createGroupDto has these fields)
  //       //    Adjust field names if they are different in your DTO
  //       const password = 'Password123';
  //       const hashPassword = await bcrypt.hash(password, 10);
  //       const owner = await tx.user.create({
  //         data: {
  //           email: createGroupDto.email,
  //           firstName: createGroupDto.name,
  //           lastName: 'Admin',
  //           groupId: group.id,
  //           password: hashPassword,
  //         },
  //       });

  //       // Optional: return both for the controller
  //       return {
  //         group,
  //         owner: {
  //           id: owner.id,
  //           email: owner.email,
  //           firstName: owner.firstName,
  //           lastName: owner.lastName,
  //         },
  //       };
  //     });
  //   } catch (error) {
  //     // Improve error message — especially useful in development
  //     const message = error instanceof Error ? error.message : 'Unknown error';

  //     if (error.code === 'P2002') {
  //       throw new HttpException(
  //         'Email or group name already exists',
  //         HttpStatus.CONFLICT,
  //       );
  //     }

  //     throw new HttpException(
  //       `Failed to create group: ${message}`,
  //       HttpStatus.BAD_REQUEST,
  //     );
  //   }
  // }

  async setReadOnly(groupId: string, readOnly: boolean) {
    const g = await this.prisma.group.update({ where: { id: groupId }, data: { readOnly }, select: { id: true, name: true, readOnly: true } });
    forgetReadOnly(groupId);
    return g;
  }

  async findAll(query: GetGroupsQueryDto) {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;
    const search = query.search || '';

    // Build where clause for search + status
    const where: any = {};
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { legalName: { contains: search, mode: 'insensitive' } },
        { industry: { contains: search, mode: 'insensitive' } },
      ];
    }
    const { cutoff, paidGroupIds } = await this.statusContext();
    const statusWhere = this.statusWhere(query.status, cutoff, paidGroupIds);
    if (statusWhere) where.AND = [statusWhere];

    // Avoid starting a DB transaction for simple reads — some serverless DB
    // providers (e.g. Neon) can error when many transactions are started.
    const [data, total] = await Promise.all([
      this.prisma.group.findMany({
        where,
        skip,
        take: Number(limit),
        orderBy: { createdAt: 'desc' },
        include: {
          _count: {
            select: {
              users: true,
              entities: { where: { deletedAt: null } },
            },
          },
          subscription: {
            select: {
              isActive: true,
              billingExempt: true,
              startDate: true,
              tier: {
                select: {
                  monthlyPrice: true,
                  yearlyPrice: true,
                  name: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.group.count({ where }),
    ]);

    // Latest paid cycle per group on this page (yearly plans count 1/12 per month)
    const latestPaid = await this.prisma.subscriptionPayment.findMany({
      where: { groupId: { in: data.map((g: any) => g.id) }, status: 'Paid' },
      orderBy: { paidAt: 'desc' },
      select: { groupId: true, billingCycle: true },
    });
    const cycleByGroup = new Map<string, string>();
    for (const p of latestPaid) {
      if (!cycleByGroup.has(p.groupId)) cycleByGroup.set(p.groupId, p.billingCycle);
    }

    // Enhance data with user count, entity count, and MRR (monthly recurring revenue)
    const enrichedGroups = data.map((group: any) => {
      const sub = group.subscription;
      const status = this.statusOf(sub, group.id, cutoff, paidGroupIds);
      // MRR = what a paying (not trial, not legacy) group pays per month
      let mrr = 0;
      if (status === 'Active' && sub && !sub.billingExempt) {
        const yearly = cycleByGroup.get(group.id) === 'Annual' && sub.tier?.yearlyPrice;
        mrr = yearly
          ? Math.round(sub.tier.yearlyPrice / 12)
          : Math.round(sub.tier?.monthlyPrice || 0);
      }
      return {
        ...group,
        userCount: group._count.users,
        entityCount: group._count.entities,
        mrr,
        status,
        subscriptionStatus: status.toLowerCase(),
        billingExempt: !!sub?.billingExempt,
        plan: sub?.billingExempt ? 'Legacy' : sub?.tier?.name || 'No plan',
        _count: undefined, // Remove the raw count object from response
      };
    });

    return {
      groups: enrichedGroups,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    };
  }

  findOne(id: string) {
    return this.prisma.group.findUnique({ where: { id } });
  }

  async update(
    id: string,
    updateGroupDto: UpdateGroupDto,
    file?: Express.Multer.File,
  ) {
    try {
      let logo: any = undefined;

      // Upload new logo to Cloudinary if provided
      if (file) {
        const folder = this.fileuploadService.buildAssetPath(id);
        logo = await this.fileuploadService.uploadFile(file, folder);
      }

      const updatedGroup = await this.prisma.group.update({
        where: { id },
        data: {
          ...updateGroupDto,
          ...(logo && {
            logo: { publicId: logo.publicId, secureUrl: logo.secureUrl },
          }),
        },
      });

      // Keep customization in sync with the new logo
      if (logo?.secureUrl) {
        await this.prisma.groupCustomization.upsert({
          where: { groupId: id },
          create: { groupId: id, logoUrl: logo.secureUrl, logoPublicId: logo.publicId },
          update: { logoUrl: logo.secureUrl, logoPublicId: logo.publicId },
        });
        // Bust the customization cache so the updated logo is served immediately
        await this.cacheService.delete(`customization:${id}`);
      }

      return updatedGroup;
    } catch (error) {
      throw new HttpException(
        `${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  async remove(id: string) {
    try {
      const [usersCount, entitiesCount] = await Promise.all([
        this.prisma.user.count({ where: { groupId: id } }),
        this.prisma.entity.count({ where: { groupId: id } }),
      ]);

      const blockers: string[] = [];
      if (usersCount > 0) blockers.push(`users (${usersCount})`);
      if (usersCount > 0) blockers.push(`users (${usersCount})`);
      if (entitiesCount > 0) blockers.push(`entities (${entitiesCount})`);

      if (blockers.length > 0) {
        throw new HttpException(
          `Cannot delete group because related records exist: ${blockers.join(', ')}`,
          HttpStatus.CONFLICT,
        );
      }

      try {
        const deletedGroup = await this.prisma.group.delete({ where: { id } });

        // Invalidate subdomains cache
        await this.cacheService.delete('groups:subdomains:all');

        return deletedGroup;
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2003'
        ) {
          throw new HttpException(
            'Cannot delete group because related records exist',
            HttpStatus.CONFLICT,
          );
        }
        throw err;
      }
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        throw new HttpException(
          'Cannot delete group because related records exist',
          HttpStatus.CONFLICT,
        );
      }
      throw new HttpException(
        `${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  /**
   * Get all registered subdomains for real-time validation.
   * Cached for 24 hours or until a new group is created.
   */
  async getAllSubdomains() {
    const cacheKey = 'groups:subdomains:all';
    const cached = await this.cacheService.get<string[]>(cacheKey);
    if (cached) return cached;

    const groups = await this.prisma.group.findMany({
      select: { subdomain: true },
    });
    const subdomains = groups.map((g) => g.subdomain);

    // Cache for 24 hours
    await this.cacheService.set(cacheKey, subdomains, { ttl: 86400 });
    return subdomains;
  }

  /**
   * A group's status, one rule for the table, its filter and the stat cards:
   *  - Suspended: subscription switched off
   *  - Trial: on, not legacy, started within the trial window, never paid
   *  - Active: everything else that is on (legacy groups are always Active)
   */
  private async statusContext() {
    const settings = await (this.prisma as any).subscriptionSettings.findFirst();
    const trialDurationDays = settings?.trialDurationDays || 14;
    const cutoff = new Date(Date.now() - trialDurationDays * 24 * 60 * 60 * 1000);
    const paid = await this.prisma.subscriptionPayment.findMany({
      where: { status: 'Paid' },
      distinct: ['groupId'],
      select: { groupId: true },
    });
    return { cutoff, paidGroupIds: paid.map((p) => p.groupId) };
  }

  private statusOf(
    sub: { isActive: boolean; billingExempt: boolean; startDate: Date } | null,
    groupId: string,
    cutoff: Date,
    paidGroupIds: string[],
  ): 'Active' | 'Trial' | 'Suspended' | 'No plan' {
    if (!sub) return 'No plan';
    if (!sub.isActive) return 'Suspended';
    if (sub.billingExempt) return 'Active';
    if (sub.startDate >= cutoff && !paidGroupIds.includes(groupId)) return 'Trial';
    return 'Active';
  }

  private statusWhere(
    status: string | undefined,
    cutoff: Date,
    paidGroupIds: string[],
  ): Prisma.GroupWhereInput | undefined {
    switch (status) {
      case 'Suspended':
        return { subscription: { is: { isActive: false } } };
      case 'Trial':
        return {
          id: { notIn: paidGroupIds },
          subscription: {
            is: { isActive: true, billingExempt: false, startDate: { gte: cutoff } },
          },
        };
      case 'Active':
        return {
          subscription: { is: { isActive: true } },
          OR: [
            { subscription: { is: { billingExempt: true } } },
            { subscription: { is: { startDate: { lt: cutoff } } } },
            { id: { in: paidGroupIds } },
          ],
        };
      default:
        return undefined;
    }
  }

  /**
   * Get superadmin dashboard group statistics
   * Returns: Total groups, Active, Trial, Suspended
   * Cached for 1 hour
   */
  async getSuperadminGroupStats() {
    const cacheKey = 'groups:superadmin:stats';

    // Try cache first
    const cached = await this.cacheService.get(cacheKey);
    if (cached) return cached;

    try {
      // Same rule as the Groups table (see statusWhere), so the cards and
      // the table can never disagree.
      const { cutoff, paidGroupIds } = await this.statusContext();
      const count = (status: string) =>
        this.prisma.group.count({
          where: this.statusWhere(status, cutoff, paidGroupIds) as any,
        });

      const [totalGroups, activeGroups, trialGroups, suspendedGroups] =
        await Promise.all([
          this.prisma.group.count(),
          count('Active'),
          count('Trial'),
          count('Suspended'),
        ]);

      const stats = {
        totalGroups,
        activeGroups,
        trialGroups,
        suspendedGroups,
        timestamp: new Date(),
      };

      // Cache for 1 hour
      await this.cacheService.set(cacheKey, stats, { ttl: 3600 });

      console.log(`📊 Group stats generated`);
      return stats;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      console.error(`❌ Error generating group stats: ${errorMsg}`);
      throw new HttpException(
        `Failed to generate group statistics: ${errorMsg}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

 
}
