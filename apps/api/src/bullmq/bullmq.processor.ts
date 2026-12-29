import { Processor, WorkerHost } from '@nestjs/bullmq';
import { postJournalToLedger } from '@/accounts/ledger/ledger-post.util';
import { Job } from 'bullmq';
import { PrismaService } from '@/prisma/prisma.service';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { ModuleScope, RoleScope, systemRole } from 'prisma/generated/enums';
import { EmailService } from '@/email/email.service';
import * as path from 'path';
import { seedDefaultChartOfAccounts } from '../../seeders/seed-account-chart';
import { seedDefaultCurrencies } from '../../seeders/seed-currency';
import { seedDefaultEntityAccounts } from '../../seeders/seed-entity-accounts';
import { seedStandardEntityAccounts } from '../../seeders/seed-standard-entity-accounts';
import { seedDefaultStatutoryDeductions } from '../../seeders/seed-statutory-deductions';
import { seedDefaultAssetCategories } from '../../seeders/seed-asset-categories';
import { seedDefaultTaxSettings } from '../../seeders/seed-tax-defaults';
import { ItemsType, InvoiceActivityType } from 'prisma/generated/enums';
import { BadRequestException } from '@nestjs/common';
import { generateJournalReference } from '@/auth/utils/helper';
import { CacheService } from '@/cache/cache.service';
import { splitNetRevenue } from '@/sales/sales-tax.util';
import { PdfService } from '@/pdf/pdf.service';
import { sameAmount } from '@/lib/money.util';

@Processor('default')
@Injectable()
export class BullmqProcessor extends WorkerHost {
  private readonly logger = new Logger(BullmqProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private cacheService: CacheService,
    private readonly pdfService: PdfService,
  ) {
    super();
  }

  /**
   * Fetch account type metadata and linked bank account for a single account.
   * Used by all journal posting handlers to apply the correct balance direction.
   *
   * Convention (matches opening-balance service and manual journal handler):
   *   Assets / Expenses  → debit increases balance  (isDebitNormal = true)
   *   Liabilities / Revenue / Equity → credit increases balance (isDebitNormal = false)
   *
   * Both formulas give the same result for asset accounts (bank, cash, A/R),
   * so bank balance tests are unaffected regardless of prior data.
   */
  private async resolveAccountMeta(
    tx: any,
    accountId: string,
  ): Promise<{ isDebitNormal: boolean; hasBankAccount: boolean }> {
    const account = await tx.account.findUnique({
      where: { id: accountId },
      select: {
        subCategory: {
          select: {
            category: {
              select: { type: { select: { name: true } } },
            },
          },
        },
        bankAccount: { select: { id: true } },
      },
    });
    const typeName: string | undefined =
      account?.subCategory?.category?.type?.name;
    return {
      isDebitNormal: typeName === 'Assets' || typeName === 'Expenses',
      hasBankAccount: !!account?.bankAccount,
    };
  }

  /** Apply the posting-rules balance delta for one journal line. */
  private balanceDelta(
    isDebitNormal: boolean,
    debit: number,
    credit: number,
  ): number {
    return isDebitNormal ? debit - credit : credit - debit;
  }

  async process(job: Job): Promise<any> {
    this.logger.debug(`[Job ${job.id}] Starting job: ${job.name}`);
    if (job.name === 'create-group-user') {
      return this.handleCreateGroupDefaults(job);
    } else if (job.name === 'create-entity-user') {
      return this.handleCreateEntityUser(job);
    } else if (job.name === 'send-user-welcome-email') {
      return this.handleSendUserWelcomeEmail(job);
    } else if (job.name === 'post-invoice-journal') {
      return this.handleInvoiceJournalPosting(job);
    } else if (job.name === 'post-payment-journal') {
      return this.handlePaymentReceivedPosting(job);
    } else if (job.name === 'post-receipt-journal') {
      return this.handleReceiptJournalPosting(job);
    } else if (job.name === 'post-bill-journal') {
      return this.handleBillJournalPosting(job);
    } else if (job.name === 'post-expense-journal') {
      return this.handleExpenseJournalPosting(job);
    } else if (job.name === 'post-payment-made-journal') {
      return this.handlePaymentMadeJournalPosting(job);
    } else if (job.name === 'post-manual-journal') {
      return this.handleManualJournalPosting(job);
    } else if (job.name === 'post-payroll-journal') {
      return this.handlePayrollApprovalPosting(job);
    } else if (job.name === 'post-payroll-payment-journal') {
      return this.handlePayrollPaymentPosting(job);
    } else if (job.name === 'assign-tier-modules') {
      return this.handleAssignTierModules(job);
    } else if (job.name === 'mark-attendance-batch') {
      return this.handleMarkAttendanceBatch(job);
    } else if (job.name === 'send-payslip-emails') {
      return this.handleSendPayslipEmails(job);
    } else {
      this.logger.warn(`[Job ${job.id}] Unknown job type: ${job.name}`);
    }
  }

  async handleMarkAttendanceBatch(job: Job) {
    const { date, attendances, entityId, groupId } = job.data as {
      date: string;
      attendances: Array<{
        employeeId: string;
        status: string;
        checkInTime?: string;
        checkOutTime?: string;
        note?: string;
      }>;
      entityId: string;
      groupId: string;
      isDraft?: boolean;
    };
    this.logger.debug(
      `[Job ${job.id}] Marking attendance for ${attendances.length} employees on ${date}`,
    );

    const toDate = (s?: string) => {
      if (!s) return null;
      const d = new Date(s);
      return isNaN(d.getTime()) ? null : d;
    };

    try {
      // Step 1: upsert the daily log (outside any transaction)
      const attendanceLog = await this.prisma.attendanceLog.upsert({
        where: { date_entityId: { date: new Date(date), entityId } },
        create: {
          date: new Date(date),
          entityId,
          groupId,
          status: 'Submitted',
        },
        update: { status: 'Submitted' },
      });

      // Step 2: fetch all existing attendance for this log in one query
      const existing = await this.prisma.attendance.findMany({
        where: {
          attendanceLogId: attendanceLog.id,
          employeeId: { in: attendances.map((a) => a.employeeId) },
        },
        select: { id: true, employeeId: true },
      });
      const existingMap = new Map(existing.map((r) => [r.employeeId, r.id]));

      // Step 3: parallel writes — no transaction needed (idempotent on retry)
      await Promise.all(
        attendances.map((record) => {
          const checkInTime = toDate(record.checkInTime);
          const checkOutTime = toDate(record.checkOutTime);
          const existingId = existingMap.get(record.employeeId);

          if (existingId) {
            return this.prisma.attendance.update({
              where: { id: existingId },
              data: {
                status: record.status,
                checkInTime,
                checkOutTime,
                notes: record.note,
              },
            });
          }
          return this.prisma.attendance.create({
            data: {
              employeeId: record.employeeId,
              status: record.status,
              checkInTime,
              checkOutTime,
              notes: record.note,
              entityId,
              groupId,
              attendanceLogId: attendanceLog.id,
            },
          });
        }),
      );

      this.logger.debug(`[Job ${job.id}] Attendance marked successfully`);
    } catch (error) {
      this.logger.error(
        `[Job ${job.id}] Failed to mark attendance: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }

  /** One-time link (7 days) that lets a new admin choose their password; stored hashed like an OTP. */
  private async createSetPasswordUrl(email: string, groupSlug?: string): Promise<string> {
    const token = randomBytes(32).toString('hex');
    await this.prisma.passwordResetOtp.updateMany({ where: { email, used: false }, data: { used: true } });
    await this.prisma.passwordResetOtp.create({
      data: { email, otpHash: await bcrypt.hash(token, 10), expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
    });
    return `https://${groupSlug}.xfinance.ng/auth/set-password?email=${encodeURIComponent(email)}&token=${token}`;
  }

  async handleCreateGroupDefaults(job: Job) {
    const { groupId, email, groupName, groupSlug, logo, signup } = job.data as {
      groupId: string;
      email: string;
      logo?: string;
      groupName?: string;
      groupSlug?: string;
      // Self-service sign-up: the owner chose their own password, plan and first entity
      signup?: {
        passwordHash: string;
        firstName: string;
        lastName: string;
        tierId: string;
        trialDays: number;
        entity: { id: string; name: string; currency: string; yearEnd: string };
      };
    };

    this.logger.log(
      `[Job ${job.id}] Running create-group-user for groupId: ${groupId}, email: ${email}`,
    );

    try {
      // 1. Fetch or create 'admin' role for this group (cloned from template)
      let adminRole = await this.prisma.role.findFirst({
        where: {
          groupId,
          name: 'administrator',
          scope: RoleScope.ADMIN,
        },
      });

      if (!adminRole) {
        // Fetch template admin role with all permissions pre-loaded
        const templateAdminRole = await this.prisma.role.findFirst({
          where: {
            name: 'administrator',
            isSystemRole: true,
            groupId: null, // Global template (no group assigned)
            scope: RoleScope.ADMIN,
          },
          include: {
            rolePermissions: true,
          },
        });

        if (!templateAdminRole) {
          throw new Error(
            'Admin role template not found. Run: ts-node seeders/seed-admin-role-template.ts',
          );
        }

        this.logger.debug(
          `[Job ${job.id}] Fetched template admin role with ${templateAdminRole.rolePermissions.length} permissions`,
        );

        // Clone template to new group with all pre-loaded permissions
        adminRole = await this.prisma.role.create({
          data: {
            name: 'administrator',
            groupId,
            isSystemRole: true,

            scope: RoleScope.ADMIN,
            description: 'Group administrator role (cloned from template)',
            rolePermissions: {
              create: templateAdminRole.rolePermissions.map((rp) => ({
                permissionId: rp.permissionId,
              })),
            },
          },
        });

        this.logger.debug(
          `[Job ${job.id}] Created admin role for group with id: ${adminRole.id} (cloned from template)`,
        );
      }

      // 1.4 Seed default currencies for the group
      try {
        await seedDefaultCurrencies(groupId);
        this.logger.debug(
          `[Job ${job.id}] Seeded default currencies for group`,
        );
      } catch (err) {
        this.logger.error(
          `[Job ${job.id}] Failed to seed currencies: ${err}`,
        );
        // Don't throw - continue with other setup steps
      }

      // 1.5 Seed default chart of accounts for the group
      try {
        await seedDefaultChartOfAccounts(groupId);
        this.logger.debug(
          `[Job ${job.id}] Seeded default chart of accounts for group`,
        );
      } catch (err) {
        this.logger.error(
          `[Job ${job.id}] Failed to seed chart of accounts: ${err}`,
        );
        // Don't throw - continue with other setup steps
      }

      // 2. Create group admin user with empty adminEntities (= full access to all entities)
      // Admin-created groups get an unusable random password: the admin sets their own via
      // the emailed link (no shared default password).
      const hashed = signup
        ? signup.passwordHash
        : await bcrypt.hash(randomBytes(32).toString('hex'), 10);

      // A retried job must not fail on (or duplicate) the owner
      const existingOwner = await this.prisma.user.findUnique({ where: { email } });
      if (!existingOwner) {
        await this.prisma.user.create({
          data: {
            email,
            firstName: signup ? signup.firstName : groupName || 'Group',
            lastName: signup ? signup.lastName : 'Administrator',
            password: hashed,
            // Self-service owners picked their password, so no forced change
            requirePasswordChange: signup ? false : true,
            groupId,
            roleId: adminRole.id,
            systemRole: systemRole.admin,
            adminEntities: [], // empty array = full access to all entities in this group
          },
        });
      }

      // 2.5 Self-service sign-up: create the first entity (seeds its accounts via the entity job)
      if (signup?.entity) {
        const e = signup.entity;
        if (!(await this.prisma.entity.findUnique({ where: { id: e.id } }))) {
          await this.prisma.entity.create({
            data: {
              id: e.id,
              name: e.name,
              legalName: e.name,
              currency: e.currency,
              yearEnd: e.yearEnd,
              groupId,
              logo: { publicId: '', secureUrl: '' },
            },
          });
          await this.prisma.settings.create({
            data: { entityId: e.id, groupId, baseCurrency: e.currency, multiCurrency: false },
          });
        }
        try {
          await this.handleCreateEntityUser({
            id: `${job.id}-entity`,
            data: { entityId: e.id, groupId },
          } as unknown as Job);
        } catch (err) {
          // Keep going so the owner still gets their subscription and email; the
          // entity's default accounts can be re-seeded by re-running the entity job.
          this.logger.error(`[Job ${job.id}] Entity defaults failed: ${err}`);
        }
      }

      this.logger.debug(
        `[Job ${job.id}] Created group admin user with full entity access`,
      );

      // 3. Create free trial subscription for the group
      try {
        // Get subscription settings
        const settings = await (
          this.prisma as any
        ).subscriptionSettings.findFirst();
        const trialDurationDays = settings?.trialDurationDays || 14;

        // Sign-up picks the plan; admin-created groups start on the Free tier
        const freeTier = signup
          ? await this.prisma.subscriptionTier.findUnique({ where: { id: signup.tierId } })
          : await this.prisma.subscriptionTier.findFirst({
              where: {
                name: {
                  in: ['Free', 'free'],
                },
              },
            });

        if (freeTier && (await this.prisma.subscription.findUnique({ where: { groupId } }))) {
          this.logger.log(`[Job ${job.id}] Subscription already exists, skipping`);
        } else if (freeTier) {
          const trialDays = signup ? signup.trialDays : trialDurationDays;
          const billingEndDate = new Date();
          billingEndDate.setDate(billingEndDate.getDate() + trialDays);

          // Count active users in the group
          const userCount = await this.prisma.user.count({
            where: { groupId, isActive: true },
          });

          await this.prisma.subscription.create({
            data: {
              groupId,
              subscriptionTierId: freeTier.id,
              tierName: freeTier.name,
              maxUsers: freeTier.maxUsers ?? -1,
              maxEntities: freeTier.maxEntities ?? -1,
              usedUsers: userCount, // Set to actual count of active users
              billingStartDate: new Date(),
              billingEndDate,
              renewalDate: billingEndDate,
              // Sign-up trials end for real: the expiry cron deactivates on endDate.
              // (A free plan has trialDays 0 and never expires.)
              ...(signup && signup.trialDays > 0 ? { endDate: billingEndDate } : {}),
              usedEntities: signup?.entity ? 1 : 0,
            },
          });

          this.logger.log(
            `[Job ${job.id}] Created free trial subscription for group (${trialDurationDays} days, ${userCount} active users)`,
          );
        } else {
          this.logger.warn(
            `[Job ${job.id}] Free tier not found, skipping subscription creation`,
          );
        }
      } catch (err) {
        this.logger.error(
          `[Job ${job.id}] Failed to create subscription: ${err}`,
        );
        // Don't throw - continue with email send
      }

      // Send welcome email to group admin
      try {
        const htmlContent = signup
          ? this.emailService.renderHtmlTemplate(
              path.join(__dirname, '../email/templates/signup-welcome.html'),
              {
                firstName: signup.firstName,
                groupName: groupName || 'Group',
                email,
                loginUrl: `https://${groupSlug}.xfinance.ng/auth/login`,
                planLine:
                  signup.trialDays > 0
                    ? `Your ${signup.trialDays}-day free trial has started.`
                    : 'Your plan is active.',
              },
            )
          : this.emailService.renderHtmlTemplate(
              path.join(__dirname, '../email/templates/group-admin-invite.html'),
              {
                firstName: groupName || 'Group',
                groupName: groupName || 'Group',
                email,
                setPasswordUrl: await this.createSetPasswordUrl(email, groupSlug),
                loginUrl: `https://${groupSlug}.xfinance.ng/auth/login`,
              },
            );
        const subjectSlug = groupSlug || "Xfinance"
        const html = this.emailService.wrapWithBaseTemplate(
          htmlContent,
          `Welcome to ${subjectSlug}`,
          groupSlug!,
          logo!,
          { year: new Date().getFullYear() },
        );
        await this.emailService.sendEmail({
          to: email,
          subject: `Welcome to ${subjectSlug}`,
          html,
        });
        this.logger.log(`[Job ${job.id}] Sent welcome email to group admin`);
      } catch (err) {
        this.logger.error(
          `[Job ${job.id}] Failed to send group admin welcome email: ${err}`,
        );
      }

      // The superadmin dashboards cache group/subscription counts for up to an hour
      try {
        for (const key of ['subscription:superadmin:stats', 'dashboard:superadmin:stats', 'groups:superadmin:stats']) {
          await this.cacheService.delete(key);
        }
      } catch (err) {
        this.logger.warn(`[Job ${job.id}] Could not clear superadmin stats cache: ${err}`);
      }

      this.logger.log(
        `[Job ${job.id}] ✓ create-group-user completed successfully (BullMQ will clean up)`,
      );

      return { ok: true };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[Job ${job.id}] ✗ create-group-user FAILED: ${errorMsg}`,
        error instanceof Error ? error.stack : '',
      );
      throw error;
    }
  }

  async handleCreateEntityUser(job: Job) {
    const { entityId, groupId } = job.data as {
      entityId: string;
      groupId: string;
    };

    this.logger.log(
      `[Job ${job.id}] Running create-entity-user for groupId: ${groupId}, entityId: ${entityId}`,
    );

    try {
      // 0. Ensure the group's chart of accounts is current — defensive, since
      // a group created before a chart addition (e.g. the payroll payable
      // accounts) won't otherwise pick up new entries until a manual backfill.
      try {
        await seedDefaultChartOfAccounts(groupId);
        this.logger.debug(`[Job ${job.id}] Ensured group chart of accounts is current`);
      } catch (err) {
        this.logger.error(
          `[Job ${job.id}] Failed to seed group chart of accounts: ${err}`,
        );
        // Don't throw - continue with other setup steps
      }

      // 1. Seed the standard accounts, then one default account per remaining
      //    subcategory (the default seeder skips subcategories already covered)
      try {
        await seedStandardEntityAccounts(entityId, groupId);
        await seedDefaultEntityAccounts(entityId, groupId);
        this.logger.debug(`[Job ${job.id}] Seeded default accounts for entity`);
      } catch (err) {
        this.logger.error(
          `[Job ${job.id}] Failed to seed entity accounts: ${err}`,
        );
        // Don't throw - continue with other setup steps
      }

      // 2. Seed default statutory deductions (NHF, NHIS, Pension, PAYE)
      try {
        await seedDefaultStatutoryDeductions(entityId, groupId);
        this.logger.debug(`[Job ${job.id}] Seeded default statutory deductions for entity`);
      } catch (err) {
        this.logger.error(
          `[Job ${job.id}] Failed to seed statutory deductions: ${err}`,
        );
        // Don't throw - continue with other setup steps
      }

      // 3. Seed default fixed-asset categories (with depreciation rates)
      try {
        await seedDefaultAssetCategories(entityId, groupId);
        this.logger.debug(`[Job ${job.id}] Seeded default asset categories for entity`);
      } catch (err) {
        this.logger.error(
          `[Job ${job.id}] Failed to seed asset categories: ${err}`,
        );
        // Don't throw - continue with other setup steps
      }

      // 4. Seed default tax settings (VAT rate, jurisdiction, exemptions)
      try {
        await seedDefaultTaxSettings(entityId, groupId);
        this.logger.debug(`[Job ${job.id}] Seeded default tax settings for entity`);
      } catch (err) {
        this.logger.error(
          `[Job ${job.id}] Failed to seed tax settings: ${err}`,
        );
        // Don't throw - continue with other setup steps
      }

      this.logger.log(
        `[Job ${job.id}] ✓ create-entity-user completed successfully (BullMQ will clean up)`,
      );

      return { ok: true };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[Job ${job.id}] ✗ create-entity-user FAILED: ${errorMsg}`,
        error instanceof Error ? error.stack : '',
      );
      throw error;
    }
  }

  /**
   * Handle user welcome email
   * Sends welcome email for newly created users (single or bulk)
   */
  async handleSendUserWelcomeEmail(job: Job): Promise<any> {
    const {
      email,
      firstName,
      lastName,
      password,
      scope,
      groupId,
      customMessage,
      groupName,
      entityName,
      groupSlug,
      logo,
    } = job.data as {
      email: string;
      firstName: string;
      lastName?: string;
      password: string;
      scope: 'ENTITY' | 'GROUP';
      groupId: string;
      customMessage?: string;
      groupName: string;
      groupSlug: string;
      entityName?: string;
      logo: string;
    };

    this.logger.log(
      `[Job ${job.id}] Sending welcome email to ${email} (scope: ${scope})`,
    );

    try {
      // Select appropriate template based on scope
      const templatePath =
        scope === 'GROUP'
          ? // ? path.join(
            //     process.cwd(),
            //     'src/email/templates/group-admin-welcome.html',
            //   )
            path.join(__dirname, '../email/templates/group-admin-welcome.html')
          : // : path.join(
            //     process.cwd(),
            //     'src/email/templates/entity-user-welcome.html',
            //   );
            path.join(__dirname, '../email/templates/entity-user-welcome.html');

      const htmlContent = this.emailService.renderHtmlTemplate(templatePath, {
        firstName: firstName || 'User',
        groupName: groupName,
        entityName: entityName || '',
        email,
        password,
        loginUrl: `https://${groupSlug}.xfinance.ng/auth/login`,
      });

      const subjectSlug = groupSlug || "Xfinance" 

      const html = this.emailService.wrapWithBaseTemplate(
        htmlContent,
        `Welcome to ${subjectSlug}`,
        groupSlug!,
        logo,
        {
          year: new Date().getFullYear(),
        },
      );

      await this.emailService.sendEmail({
        to: email,
        subject: `Welcome to ${subjectSlug}`,
        html,
      });

      this.logger.log(`[Job ${job.id}] ✓ Welcome email sent to ${email}`);
      return { ok: true };
    } catch (err) {
      this.logger.error(
        `[Job ${job.id}] ✗ Failed to send welcome email to ${email}: ${err}`,
      );
      // Don't throw - don't fail the whole job if email fails
      return { ok: false, error: String(err) };
    }
  }

  /**
   * Handle invoice journal posting job
   * Posts invoice to journal and updates account balances
   */
  /**
   * The date a transaction happened: the source document's own date. Falls back to the posting
   * time only if the document has no usable date.
   */
  private async transactionDate(tx: any, model: string, id: string, field: string, fallback: Date): Promise<Date> {
    const row = await tx[model].findUnique({ where: { id }, select: { [field]: true } });
    const d = row?.[field];
    return d instanceof Date && !Number.isNaN(d.getTime()) ? d : fallback;
  }

  async handleInvoiceJournalPosting(job: Job): Promise<any> {
    const { invoiceId, invoiceData } = job.data as {
      invoiceId: string;
      invoiceData: {
        invoiceNumber: string;
        entityId: string;
        groupId: string;
        subtotal: number;
        tax: number;
        total: number;
        items: Array<{
          itemId: string;
          quantity: number;
          rate: number;
          total: number;
        }>;
      };
    };

    this.logger.log(
      `[Job ${job.id}] Processing invoice journal posting for invoice: ${invoiceData.invoiceNumber}`,
    );

    try {
      // Mark as Processing
      this.logger.debug(
        `[Job ${job.id}] Setting invoice ${invoiceId} to Processing state`,
      );
      await this.prisma.invoice.update({
        where: { id: invoiceId },
        data: { postingStatus: 'Processing' },
      });

      // Fetch item details to determine type and COGS
      const itemDetails = await this.prisma.items.findMany({
        where: {
          id: { in: invoiceData.items.map((i) => i.itemId) },
        },
        select: {
          id: true,
          type: true,
          // trackInventory: true,
          unitPrice: true,
        },
      });

      // Separate items by type
      let productNetTotal = 0;
      let serviceNetTotal = 0;
      let cogsTotal = 0;

      for (const item of invoiceData.items) {
        const itemDetail = itemDetails.find((i) => i.id === item.itemId);
        if (!itemDetail) continue;

        const netAmount = item.total;

        if (itemDetail.type === ItemsType.goods) {
          productNetTotal += netAmount;

          // if (itemDetail.trackInventory && itemDetail.costPrice) {
          //   const itemCogs = itemDetail.costPrice * item.quantity;
          //   cogsTotal += itemCogs;
          // }
        } else if (itemDetail.type === ItemsType.service) {
          serviceNetTotal += netAmount;
        }
      }

      // Line amounts include tax when prices are tax-inclusive — credit only
      // the net (total − tax) to revenue so the journal balances either way.
      ({ product: productNetTotal, service: serviceNetTotal } = splitNetRevenue(
        productNetTotal,
        serviceNetTotal,
        invoiceData.total - invoiceData.tax,
      ));

      // Find account codes
      const [
        arAccount,
        productRevenueAccount,
        serviceRevenueAccount,
        vatAccount,
        // cogsAccount,
        // inventoryAccount,
      ] = await Promise.all([
        this.prisma.account.findFirst({
          where: {
            code: '1120-01',
            entityId: invoiceData.entityId,
          },
          select: { id: true },
        }),
        this.prisma.account.findFirst({
          where: {
            code: '4110-01',
            entityId: invoiceData.entityId,
          },
          select: { id: true },
        }),
        this.prisma.account.findFirst({
          where: {
            code: '4120-01',
            entityId: invoiceData.entityId,
          },
          select: { id: true },
        }),
        this.prisma.account.findFirst({
          where: {
            code: '2140-01',
            entityId: invoiceData.entityId,
          },
          select: { id: true },
        }),
        // this.prisma.account.findFirst({
        //   where: {
        //     code: '5110-01',
        //     entityId: invoiceData.entityId,
        //   },
        //   select: { id: true },
        // }),
        // this.prisma.account.findFirst({
        //   where: {
        //     code: '1130-01',
        //     entityId: invoiceData.entityId,
        //   },
        //   select: { id: true },
        // }),
      ]);

      if (!arAccount) {
        throw new BadRequestException(
          'Accounts Receivable account (1120-01) not found for entity',
        );
      }

      // Build journal lines
      const journalLines: Array<{
        accountId: string;
        debit: number;
        credit: number;
      }> = [];

      journalLines.push({
        accountId: arAccount.id,
        debit: invoiceData.total,
        credit: 0,
      });

      if (productNetTotal > 0 && productRevenueAccount) {
        journalLines.push({
          accountId: productRevenueAccount.id,
          debit: 0,
          credit: productNetTotal,
        });
      }

      if (serviceNetTotal > 0 && serviceRevenueAccount) {
        journalLines.push({
          accountId: serviceRevenueAccount.id,
          debit: 0,
          credit: serviceNetTotal,
        });
      }

      if (invoiceData.tax > 0 && vatAccount) {
        journalLines.push({
          accountId: vatAccount.id,
          debit: 0,
          credit: invoiceData.tax,
        });
      }

      // if (cogsTotal > 0 && cogsAccount && inventoryAccount) {
      //   journalLines.push({
      //     accountId: cogsAccount.id,
      //     debit: cogsTotal,
      //     credit: 0,
      //   });

      // journalLines.push({
      //   accountId: inventoryAccount.id,
      //   debit: 0,
      //   credit: cogsTotal,
      // });
      // }

      // Validate journal balances
      const totalDebit = journalLines.reduce(
        (sum, line) => sum + line.debit,
        0,
      );
      const totalCredit = journalLines.reduce(
        (sum, line) => sum + line.credit,
        0,
      );

      if (!sameAmount(totalDebit, totalCredit)) {
        throw new BadRequestException(
          `Journal entry does not balance. Debit: ${totalDebit}, Credit: ${totalCredit}`,
        );
      }

      const invoiceEntity = await this.prisma.entity.findUnique({
        where: { id: invoiceData.entityId },
        select: { groupId: true },
      });

      // Create journal entry in transaction
      await this.prisma.$transaction(async (tx) => {
        const journalRef = generateJournalReference('INV');
        const postedAt = new Date();
        // The ledger date is the day the transaction happened (the document's own date), so monthly
        // reports fall in the right month; postedAt only records when it was posted in the software.
        const entryDate = await this.transactionDate(tx, 'invoice', invoiceId, 'invoiceDate', postedAt);

        // Create journal
        await tx.journal.create({
          data: {
            description: `Invoice ${invoiceData.invoiceNumber} posted`,
            date: entryDate,
            reference: journalRef,
            entityId: invoiceData.entityId,
            groupId: invoiceEntity!.groupId,
            lines: journalLines,
          },
        });

        // Resolve account type + bank linking, then apply correct balance direction
        const accountMeta = await Promise.all(
          journalLines.map((line) => this.resolveAccountMeta(tx, line.accountId)),
        );

        const updatedAccounts = await Promise.all(
          journalLines.map((line, index) =>
            tx.account.update({
              where: { id: line.accountId },
              data: {
                balance: {
                  increment: this.balanceDelta(
                    accountMeta[index].isDebitNormal,
                    line.debit,
                    line.credit,
                  ),
                },
              },
              select: { balance: true },
            }),
          ),
        );

        // Create account transactions for each journal line with running balance
        await Promise.all(
          journalLines.map((line, index) => {
            const accountWithBank = accountMeta[index];
            const txData: any = {
              date: entryDate,
              description: `Invoice ${invoiceData.invoiceNumber} posted to journal`,
              reference: journalRef,
              type: accountWithBank?.hasBankAccount ? 'BANK' : 'INVOICE_POSTING',
              status: 'Success',
              accountId: line.accountId,
              debitAmount: line.debit,
              creditAmount: line.credit,
              runningBalance: updatedAccounts[index].balance,
              entityId: invoiceData.entityId,
              groupId: invoiceData.groupId,
              relatedEntityId: invoiceId,
              relatedEntityType: 'Invoice',
              metadata: {
                invoiceNumber: invoiceData.invoiceNumber,
                journalReference: journalRef,
              },
            };

            return tx.accountTransaction.create({ data: txData });
          }),
        );

        // Mark invoice as successfully posted with reference and timestamp
        this.logger.debug(
          `[Job ${job.id}] Updating invoice ${invoiceId} with postingStatus=Success and reference=${journalRef}`,
        );

        const invoiceUpdateResult = await tx.invoice.update({
          where: { id: invoiceId },
          data: {
            postingStatus: 'Success',
            journalReference: journalRef,
            postedAt,
          },
        });

        this.logger.debug(
          `[Job ${job.id}] Invoice updated. postingStatus=${invoiceUpdateResult.postingStatus}, journalReference=${invoiceUpdateResult.journalReference}`,
        );

        // Log activity
        await tx.invoiceActivity.create({
          data: {
            invoiceId,
            groupId: invoiceData.groupId,
            activityType: InvoiceActivityType.Sent,
            description: 'Invoice posted to journal',
            metadata: { reference: journalRef },
          } as any, // performedBy is optional after migration
        });
      });

      this.logger.log(
        `[Job ${job.id}] Successfully posted invoice ${invoiceData.invoiceNumber} to journal`,
      );

      return { success: true, invoiceId };
    } catch (error) {
      this.logger.error(
        `[Job ${job.id}] Failed to post invoice journal: ${error instanceof Error ? error.message : String(error)}`,
      );

      // Update invoice posting status to Failed for retry
      try {
        await this.prisma.invoice.update({
          where: { id: invoiceId },
          data: {
            postingStatus: 'Failed',
          },
        });
      } catch (updateError) {
        this.logger.error(
          `[Job ${job.id}] Failed to update invoice status to Failed`,
        );
      }

      throw error; // Rethrow to trigger retry
    }
  }

  /**
   * Handle payment received journal posting
   * Posts: Dr Bank/Cash Account = payment amount
   *        Cr Accounts Receivable = payment amount
   */
  async handlePaymentReceivedPosting(job: Job): Promise<any> {
    const { paymentId, paymentData } = job.data as {
      paymentId: string;
      paymentData: {
        amount: number;
        paymentNumber: string;
        bankAccountId: string;
        entityId: string;
        groupId: string
      };
    };

    this.logger.log(
      `[Job ${job.id}] Processing payment journal posting for payment: ${paymentData.paymentNumber}`,
    );

    try {
      // Mark as Processing
      this.logger.debug(
        `[Job ${job.id}] Setting payment ${paymentId} to Processing state`,
      );
      await this.prisma.paymentReceived.update({
        where: { id: paymentId },
        data: { postingStatus: 'Processing' },
      });

      // Find Accounts Receivable account (credit side)
      const arAccount = await this.prisma.account.findFirst({
        where: {
          code: '1120-01', // Accounts Receivable
          entityId: paymentData.entityId,
        },
        select: { id: true },
      });

      if (!arAccount) {
        throw new BadRequestException(
          'Accounts Receivable account (1120-01) not found for entity',
        );
      }

      // Find bank/cash account (debit side) - passed as depositTo ID
      const bankAccount = await this.prisma.account.findUnique({
        where: { id: paymentData.bankAccountId },
        select: { id: true, code: true },
      });

      if (!bankAccount) {
        throw new BadRequestException('Bank account not found');
      }

      // Build journal lines
      const journalLines: Array<{
        accountId: string;
        debit: number;
        credit: number;
      }> = [
        // Dr Bank/Cash Account
        {
          accountId: bankAccount.id,
          debit: paymentData.amount,
          credit: 0,
        },
        // Cr Accounts Receivable
        {
          accountId: arAccount.id,
          debit: 0,
          credit: paymentData.amount,
        },
      ];

      // const paymentReceivedEntity = await this.prisma.entity.findUnique({
      //   where: { id: paymentData.entityId },
      //   select: { groupId: true },
      // });

      // Create journal entry in transaction
      await this.prisma.$transaction(async (tx) => {
        const journalRef = generateJournalReference('PAY');
        const postedAt = new Date();
        // The ledger date is the day the transaction happened (the document's own date), so monthly
        // reports fall in the right month; postedAt only records when it was posted in the software.
        const entryDate = await this.transactionDate(tx, 'paymentReceived', paymentId, 'paidAt', postedAt);

        // Create journal
        await tx.journal.create({
          data: {
            description: `Payment ${paymentData.paymentNumber} received`,
            date: entryDate,
            reference: journalRef,
            entityId: paymentData.entityId,
            groupId: paymentData.groupId,
            lines: journalLines,
          },
        });

        // Resolve account type + bank linking, then apply correct balance direction
        const accountMeta = await Promise.all(
          journalLines.map((line) => this.resolveAccountMeta(tx, line.accountId)),
        );

        const updatedAccounts = await Promise.all(
          journalLines.map((line, index) =>
            tx.account.update({
              where: { id: line.accountId },
              data: {
                balance: {
                  increment: this.balanceDelta(
                    accountMeta[index].isDebitNormal,
                    line.debit,
                    line.credit,
                  ),
                },
              },
              select: { balance: true },
            }),
          ),
        );

        // Create account transactions for each journal line with running balance
        await Promise.all(
          journalLines.map((line, index) => {
            const accountWithBank = accountMeta[index];
            const glAccountUpdate = updatedAccounts[index];

            const txData: any = {
              date: entryDate,
              description: `Payment ${paymentData.paymentNumber} received and posted to journal`,
              reference: journalRef,
              type: accountWithBank?.hasBankAccount
                ? 'BANK'
                : 'PAYMENT_RECEIVED_POSTING',
              status: 'Success',
              accountId: line.accountId,
              debitAmount: line.debit,
              creditAmount: line.credit,
              runningBalance: glAccountUpdate.balance,
              entityId: paymentData.entityId,
              groupId: paymentData.groupId,
              relatedEntityId: paymentId,
              relatedEntityType: 'PaymentReceived',
              metadata: {
                paymentNumber: paymentData.paymentNumber,
                journalReference: journalRef,
                paymentAmount: paymentData.amount,
              },
            };

            return tx.accountTransaction.create({ data: txData });
          }),
        );

        // Update payment record with posting status
        this.logger.debug(
          `[Job ${job.id}] Updating payment ${paymentId} with postingStatus=Success and reference=${journalRef}`,
        );

        const paymentUpdateResult = await tx.paymentReceived.update({
          where: { id: paymentId },
          data: {
            postingStatus: 'Success',
            journalReference: journalRef,
            postedAt,
          },
        });

        this.logger.debug(
          `[Job ${job.id}] Payment updated. postingStatus=${paymentUpdateResult.postingStatus}, journalReference=${paymentUpdateResult.journalReference}`,
        );
      });

      this.logger.log(
        `[Job ${job.id}] Successfully posted payment ${paymentData.paymentNumber} to journal`,
      );

      return { success: true, paymentId };
    } catch (error) {
      this.logger.error(
        `[Job ${job.id}] Failed to post payment journal: ${error instanceof Error ? error.message : String(error)}`,
      );

      // Update payment posting status to Failed for retry
      try {
        await this.prisma.paymentReceived.update({
          where: { id: paymentId },
          data: {
            postingStatus: 'Failed',
          },
        });
      } catch (updateError) {
        this.logger.error(
          `[Job ${job.id}] Failed to update payment status to Failed`,
        );
      }

      throw error; // Rethrow to trigger retry
    }
  }

  /**
   * Handle receipt journal posting job
   * Posts sales receipt to journal (immediate cash sale)
   * Dr Cash/Bank Account = total
   * Cr Product Revenue (4110) = product net
   * Cr Service Revenue (4120) = service net
   * Cr Tax Payable (2140) = tax (if tax > 0)
   */
  async handleReceiptJournalPosting(job: Job): Promise<any> {
    const { receiptId, receiptData } = job.data as {
      receiptId: string;
      receiptData: {
        receiptNumber: string;
        entityId: string;
        groupId: string;
        subtotal: number;
        tax: number;
        total: number;
        depositTo: string;
        /** Revenue account picked for this receipt (bulk import); null = the standard sales accounts */
        incomeAccountId?: string | null;
        items: Array<{
          itemId?: string | null;
          // POS / online-store lines sell from the product catalog
          storeItemId?: string | null;
          costPrice?: number | null;
          quantity: number;
          rate: number;
          total: number;
        }>;
      };
    };

    this.logger.log(
      `[Job ${job.id}] Processing receipt journal posting for receipt: ${receiptData.receiptNumber}`,
    );

    try {
      // Mark as Processing
      this.logger.debug(
        `[Job ${job.id}] Setting receipt ${receiptId} to Processing state`,
      );
      await this.prisma.receipt.update({
        where: { id: receiptId },
        data: { postingStatus: 'Processing' },
      });

      // Fetch item details to determine type (skip free-text items with no itemId)
      const realItemIds = receiptData.items
        .map((i) => i.itemId)
        .filter((id): id is string => !!id);
      const itemDetails = realItemIds.length
        ? await this.prisma.items.findMany({
            where: {
              id: { in: realItemIds },
            },
            select: {
              id: true,
              type: true,
            },
          })
        : [];

      const storeItemIds = receiptData.items
        .map((i) => i.storeItemId)
        .filter((id): id is string => !!id);
      const storeItemDetails = storeItemIds.length
        ? await this.prisma.storeItems.findMany({
            where: { id: { in: storeItemIds } },
            select: { id: true, type: true, trackInventory: true },
          })
        : [];

      // Separate items by type
      let productNetTotal = 0;
      let serviceNetTotal = 0;
      // Cost of stocked products sold (POS / online store) — Dr COGS, Cr Inventory
      let cogsTotal = 0;

      for (const item of receiptData.items) {
        const netAmount = item.total;
        const storeItem = storeItemDetails.find((s) => s.id === item.storeItemId);
        if (storeItem) {
          if (storeItem.type === 'product') {
            productNetTotal += netAmount;
            if (storeItem.trackInventory && item.costPrice) {
              cogsTotal += item.costPrice * item.quantity;
            }
          } else {
            serviceNetTotal += netAmount;
          }
          continue;
        }

        const itemDetail = itemDetails.find((i) => i.id === item.itemId);
        // Free-text line items (no itemId) have no Items record to classify
        // by — default them to service revenue so the journal still balances.
        if (itemDetail?.type === 'goods') {
          productNetTotal += netAmount;
        } else {
          serviceNetTotal += netAmount;
        }
      }

      // Line amounts include tax when prices are tax-inclusive — credit only
      // the net (total − tax) to revenue so the journal balances either way.
      ({ product: productNetTotal, service: serviceNetTotal } = splitNetRevenue(
        productNetTotal,
        serviceNetTotal,
        receiptData.total - receiptData.tax,
      ));

      // Find account codes
      const [
        depositAccount,
        productRevenueAccount,
        serviceRevenueAccount,
        vatAccount,
        cogsAccount,
        inventoryAccount,
      ] = await Promise.all([
        this.prisma.account.findUnique({
          where: { id: receiptData.depositTo },
          select: { id: true },
        }),
        this.prisma.account.findFirst({
          where: {
            code: '4110-01',
            entityId: receiptData.entityId,
          },
          select: { id: true },
        }),
        this.prisma.account.findFirst({
          where: {
            code: '4120-01',
            entityId: receiptData.entityId,
          },
          select: { id: true },
        }),
        this.prisma.account.findFirst({
          where: {
            code: '2140-01',
            entityId: receiptData.entityId,
          },
          select: { id: true },
        }),
        cogsTotal > 0
          ? this.prisma.account.findFirst({
              where: { code: '5140-01', entityId: receiptData.entityId },
              select: { id: true },
            })
          : null,
        cogsTotal > 0
          ? this.prisma.account.findFirst({
              where: { code: '1130-01', entityId: receiptData.entityId },
              select: { id: true },
            })
          : null,
      ]);

      if (!depositAccount) {
        throw new Error(
          `Deposit account not found for ID: ${receiptData.depositTo}`,
        );
      }

      // A chosen income account takes all of the net revenue
      let chosenIncome: { id: string } | null = null;
      if (receiptData.incomeAccountId) {
        chosenIncome = await this.prisma.account.findFirst({
          where: { id: receiptData.incomeAccountId, entityId: receiptData.entityId },
          select: { id: true },
        });
        if (!chosenIncome) {
          throw new Error(`Income account not found for ID: ${receiptData.incomeAccountId}`);
        }
        serviceNetTotal += productNetTotal;
        productNetTotal = 0;
      }

      // Build journal lines
      const journalLines: Array<{
        accountId: string;
        debit: number;
        credit: number;
      }> = [];

      // Dr Cash/Bank Account
      journalLines.push({
        accountId: depositAccount.id,
        debit: receiptData.total,
        credit: 0,
      });

      // Cr Product Sales Revenue (if any products)
      if (productNetTotal > 0 && productRevenueAccount) {
        journalLines.push({
          accountId: productRevenueAccount.id,
          debit: 0,
          credit: productNetTotal,
        });
      }

      // Cr Service Revenue (if any services), or the income account chosen for the receipt
      const serviceCredit = chosenIncome ?? serviceRevenueAccount;
      if (serviceNetTotal > 0 && serviceCredit) {
        journalLines.push({
          accountId: serviceCredit.id,
          debit: 0,
          credit: serviceNetTotal,
        });
      }

      // Cr VAT Payable (if tax > 0)
      if (receiptData.tax > 0 && vatAccount) {
        journalLines.push({
          accountId: vatAccount.id,
          debit: 0,
          credit: receiptData.tax,
        });
      }

      // Dr Cost of Goods Sold / Cr Inventory for stocked products sold
      if (cogsTotal > 0) {
        if (cogsAccount && inventoryAccount) {
          journalLines.push(
            { accountId: cogsAccount.id, debit: cogsTotal, credit: 0 },
            { accountId: inventoryAccount.id, debit: 0, credit: cogsTotal },
          );
        } else {
          // Entities created before the COGS account existed — run
          // `npm run backfill:sales-setup` to add it. The sale still posts.
          this.logger.warn(
            `[Job ${job.id}] Receipt ${receiptData.receiptNumber}: COGS ${cogsTotal} not posted — ` +
              `account ${cogsAccount ? '1130-01 (Inventory)' : '5140-01 (Cost of Goods Sold)'} missing for entity`,
          );
        }
      }

      // Validate journal balances
      const totalDebit = journalLines.reduce(
        (sum, line) => sum + line.debit,
        0,
      );
      const totalCredit = journalLines.reduce(
        (sum, line) => sum + line.credit,
        0,
      );

      if (!sameAmount(totalDebit, totalCredit)) {
        throw new Error(
          `Journal entry does not balance. Debit: ${totalDebit}, Credit: ${totalCredit}`,
        );
      }

      // const receiptEntity = await this.prisma.entity.findUnique({
      //   where: { id: receiptData.entityId },
      //   select: { groupId: true },
      // });

      // Create journal entry in transaction
      await this.prisma.$transaction(async (tx) => {
        const journalRef = generateJournalReference('RCT');
        const postedAt = new Date();
        // The ledger date is the day the transaction happened (the document's own date), so monthly
        // reports fall in the right month; postedAt only records when it was posted in the software.
        const entryDate = await this.transactionDate(tx, 'receipt', receiptId, 'date', postedAt);

        // Create journal
        await tx.journal.create({
          data: {
            description: `Receipt ${receiptData.receiptNumber} posted`,
            date: entryDate,
            reference: journalRef,
            entityId: receiptData.entityId,
            groupId: receiptData.groupId,
            lines: journalLines,
          },
        });

        // Resolve account type + bank linking, then apply correct balance direction
        const accountMeta = await Promise.all(
          journalLines.map((line) => this.resolveAccountMeta(tx, line.accountId)),
        );

        const updatedAccounts = await Promise.all(
          journalLines.map((line, index) =>
            tx.account.update({
              where: { id: line.accountId },
              data: {
                balance: {
                  increment: this.balanceDelta(
                    accountMeta[index].isDebitNormal,
                    line.debit,
                    line.credit,
                  ),
                },
              },
              select: { balance: true },
            }),
          ),
        );

        // Create account transactions for each journal line with running balance
        await Promise.all(
          journalLines.map((line, index) => {
            const accountWithBank = accountMeta[index];
            const txData: any = {
              date: entryDate,
              description: `Receipt ${receiptData.receiptNumber} posted to journal`,
              reference: journalRef,
              type: accountWithBank?.hasBankAccount ? 'BANK' : 'RECEIPT_POSTING',
              status: 'Success',
              accountId: line.accountId,
              debitAmount: line.debit,
              creditAmount: line.credit,
              runningBalance: updatedAccounts[index].balance,
              entityId: receiptData.entityId,
              groupId: receiptData.groupId,
              relatedEntityId: receiptId,
              relatedEntityType: 'Receipt',
              metadata: {
                receiptNumber: receiptData.receiptNumber,
                journalReference: journalRef,
              },
            };

            return tx.accountTransaction.create({ data: txData });
          }),
        );

        // Mark receipt as successfully posted with reference and timestamp
        this.logger.debug(
          `[Job ${job.id}] Updating receipt ${receiptId} with postingStatus=Success and reference=${journalRef}`,
        );

        const receiptUpdateResult = await tx.receipt.update({
          where: { id: receiptId },
          data: {
            postingStatus: 'Success',
            journalReference: journalRef,
            postedAt,
          },
        });

        this.logger.debug(
          `[Job ${job.id}] Receipt updated. postingStatus=${receiptUpdateResult.postingStatus}, journalReference=${receiptUpdateResult.journalReference}`,
        );
      });

      this.logger.log(
        `[Job ${job.id}] Successfully posted receipt ${receiptData.receiptNumber} to journal`,
      );

      return { success: true, receiptId };
    } catch (error) {
      this.logger.error(
        `[Job ${job.id}] Failed to post receipt journal: ${error instanceof Error ? error.message : String(error)}`,
      );

      // Update receipt posting status to Failed for retry
      try {
        await this.prisma.receipt.update({
          where: { id: receiptId },
          data: {
            postingStatus: 'Failed',
          },
        });
      } catch (updateError) {
        this.logger.error(
          `[Job ${job.id}] Failed to update receipt status to Failed`,
        );
      }

      throw error; // Rethrow to trigger retry
    }
  }

  /**
   * Handle bill journal posting job
   * Posts vendor bill to journal following accounting rules:
   * Dr Expense accounts (per item) = item net amounts
   * Dr Input VAT (1300) = tax (if tax > 0)
   * Cr Accounts Payable (2000) = total
   */
  async handleBillJournalPosting(job: Job): Promise<any> {
    const { billId, billData } = job.data as {
      billId: string;
      billData: {
        billNumber: string;
        entityId: string;
        groupId: string;
        subtotal: number;
        tax: number;
        total: number;
        discount: number;
        accountsPayableId: string;
        items: Array<{
          name: string;
          rate: number;
          quantity: number;
          total: number;
          expenseAccountId: string;
        }>;
      };
    };

    this.logger.log(
      `[Job ${job.id}] Processing bill journal posting for bill: ${billData.billNumber}`,
    );

    try {
      // Mark as Processing
      this.logger.debug(
        `[Job ${job.id}] Setting bill ${billId} to Processing state`,
      );
      await this.prisma.bills.update({
        where: { id: billId },
        data: { postingStatus: 'Processing' },
      });

      // Find accounts
      const [
        apAccount,
        vatAccount,
        // discountAccount
      ] = await Promise.all([
        this.prisma.account.findUnique({
          where: { id: billData.accountsPayableId },
          select: { id: true },
        }),
        this.prisma.account.findFirst({
          where: {
            code: '2140-01', // Input VAT account
            entityId: billData.entityId,
          },
          select: { id: true },
        }),
        // COMMENTED OUT - Discount account not yet available
        // this.prisma.account.findFirst({
        //   where: {
        //     code: '4100-02', // Purchase Discount account (contra-expense)
        //     entityId: billData.entityId,
        //   },
        //   select: { id: true },
        // }),
      ]);

      if (!apAccount) {
        throw new Error(
          `Accounts Payable account not found for ID: ${billData.accountsPayableId}`,
        );
      }

      // Build journal lines
      const journalLines: Array<{
        accountId: string;
        debit: number;
        credit: number;
      }> = [];

      // Dr Expense accounts (one per item). A discount reduces the cost of
      // what was bought, so it is spread across the expense lines — that way
      // Accounts Payable is credited with exactly the bill total (previously
      // the discount was ignored and stayed in AP after the bill was paid).
      const discount = Math.min(Math.max(Number(billData.discount) || 0, 0), billData.subtotal);
      let discountLeft = discount;
      billData.items.forEach((item, index) => {
        const share =
          index === billData.items.length - 1
            ? discountLeft
            : billData.subtotal > 0
              ? Math.round((item.total * discount) / billData.subtotal)
              : 0;
        discountLeft -= share;
        journalLines.push({
          accountId: item.expenseAccountId,
          debit: item.total - share,
          credit: 0,
        });
      });

      // Dr Input VAT (if tax > 0)
      if (billData.tax > 0 && vatAccount) {
        journalLines.push({
          accountId: vatAccount.id,
          debit: billData.tax,
          credit: 0,
        });
      }

      // COMMENTED OUT - Discount account posting deferred
      // Dr Purchase Discount (if discount > 0) - debit to reduce expense
      // if (billData.discount > 0 && discountAccount) {
      //   journalLines.push({
      //     accountId: discountAccount.id,
      //     debit: billData.discount,
      //     credit: 0,
      //   });
      // }

      // Cr Accounts Payable — the bill total (subtotal − discount + tax)
      const apCredit = billData.subtotal - discount + billData.tax;
      journalLines.push({
        accountId: apAccount.id,
        debit: 0,
        credit: apCredit,
      });

      // Validate journal balances
      const totalDebit = journalLines.reduce(
        (sum, line) => sum + line.debit,
        0,
      );
      const totalCredit = journalLines.reduce(
        (sum, line) => sum + line.credit,
        0,
      );

      if (!sameAmount(totalDebit, totalCredit)) {
        const difference = totalDebit - totalCredit;
        const errorMsg = `Journal entry does not balance. Debit: ${totalDebit}, Credit: ${totalCredit}, Difference: ${difference}. 
        Subtotal: ${billData.subtotal}, Tax: ${billData.tax}, Discount: ${billData.discount} (not posted), Total: ${billData.total}`;
        throw new Error(errorMsg);
      }

      // const billEntity = await this.prisma.entity.findUnique({
      //   where: { id: billData.entityId },
      //   select: { groupId: true },
      // });

      // Create journal entry in transaction
      await this.prisma.$transaction(async (tx) => {
        const journalRef = generateJournalReference('BILL');
        const postedAt = new Date();
        // The ledger date is the day the transaction happened (the document's own date), so monthly
        // reports fall in the right month; postedAt only records when it was posted in the software.
        const entryDate = await this.transactionDate(tx, 'bills', billId, 'billDate', postedAt);

        // Create journal
        await tx.journal.create({
          data: {
            description: `Bill ${billData.billNumber} posted`,
            date: entryDate,
            reference: journalRef,
            entityId: billData.entityId,
            groupId: billData.groupId,
            lines: journalLines,
          },
        });

        // Resolve account type + bank linking, then apply correct balance direction
        const accountMeta = await Promise.all(
          journalLines.map((line) => this.resolveAccountMeta(tx, line.accountId)),
        );

        const updatedAccounts = await Promise.all(
          journalLines.map((line, index) =>
            tx.account.update({
              where: { id: line.accountId },
              data: {
                balance: {
                  increment: this.balanceDelta(
                    accountMeta[index].isDebitNormal,
                    line.debit,
                    line.credit,
                  ),
                },
              },
              select: { balance: true },
            }),
          ),
        );

        // Create account transactions for each journal line with running balance
        await Promise.all(
          journalLines.map((line, index) => {
            const accountWithBank = accountMeta[index];
            const txData: any = {
              date: entryDate,
              description: `Bill ${billData.billNumber} posted to journal`,
              reference: journalRef,
              type: accountWithBank?.hasBankAccount ? 'BANK' : 'BILL_POSTING',
              status: 'Success',
              accountId: line.accountId,
              debitAmount: line.debit,
              creditAmount: line.credit,
              runningBalance: updatedAccounts[index].balance,
              entityId: billData.entityId,
              groupId: billData.groupId,
              relatedEntityId: billId,
              relatedEntityType: 'Bill',
              metadata: {
                billNumber: billData.billNumber,
                journalReference: journalRef,
              },
            };

            return tx.accountTransaction.create({ data: txData });
          }),
        );

        // Mark bill as successfully posted with reference and timestamp
        this.logger.debug(
          `[Job ${job.id}] Updating bill ${billId} with postingStatus=Success and reference=${journalRef}`,
        );

        const billUpdateResult = await tx.bills.update({
          where: { id: billId },
          data: {
            postingStatus: 'Success',
            journalReference: journalRef,
            postedAt,
          },
        });

        this.logger.debug(
          `[Job ${job.id}] Bill updated. postingStatus=${billUpdateResult.postingStatus}, journalReference=${billUpdateResult.journalReference}`,
        );
      });

      this.logger.log(
        `[Job ${job.id}] Successfully posted bill ${billData.billNumber} to journal`,
      );

      return { success: true, billId };
    } catch (error) {
      this.logger.error(
        `[Job ${job.id}] Failed to post bill journal: ${error instanceof Error ? error.message : String(error)}`,
      );

      // Update bill posting status to Failed and store error details
      try {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        await this.prisma.bills.update({
          where: { id: billId },
          data: {
            postingStatus: 'Failed',
            errorMessage: errorMessage.substring(0, 500), // Store first 500 chars
            errorCode: 'JOURNAL_POSTING_FAILED',
          },
        });
        this.logger.log(
          `[Job ${job.id}] Bill ${billId} marked as Failed with error stored`,
        );
      } catch (updateError) {
        this.logger.error(
          `[Job ${job.id}] Failed to update bill status to Failed: ${updateError instanceof Error ? updateError.message : String(updateError)}`,
        );
      }

      throw error; // Rethrow to trigger retry
    }
  }

  async handleExpenseJournalPosting(job: Job): Promise<any> {
    const { expenseId, expenseData } = job.data as {
      expenseId: string;
      expenseData: {
        reference: string;
        entityId: string;
        groupId: string;
        amount: number;
        tax: number;
        expenseAccountId: string;
        paymentAccountId: string;
      };
    };

    this.logger.log(
      `[Job ${job.id}] Processing expense journal posting for expense: ${expenseData.reference}`,
    );

    try {
      // Mark as Processing
      this.logger.debug(
        `[Job ${job.id}] Setting expense ${expenseId} to Processing state`,
      );
      await this.prisma.expenses.update({
        where: { id: expenseId },
        data: { postingStatus: 'Processing' },
      });

      // Find accounts
      const [expenseAccount, paymentAccount, vatAccount] = await Promise.all([
        this.prisma.account.findUnique({
          where: { id: expenseData.expenseAccountId },
          select: { id: true },
        }),
        this.prisma.account.findUnique({
          where: { id: expenseData.paymentAccountId },
          select: { id: true },
        }),
        this.prisma.account.findFirst({
          where: {
            code: '2140-01', // Input VAT account
            entityId: expenseData.entityId,
          },
          select: { id: true },
        }),
      ]);

      if (!expenseAccount) {
        throw new Error(
          `Expense account not found for ID: ${expenseData.expenseAccountId}`,
        );
      }

      if (!paymentAccount) {
        throw new Error(
          `Payment account not found for ID: ${expenseData.paymentAccountId}`,
        );
      }

      // Build journal lines
      // Posting rule: Dr Expense + Dr VAT = Cr Bank/Cash
      const journalLines: Array<{
        accountId: string;
        debit: number;
        credit: number;
      }> = [];

      // Dr Expense Account
      journalLines.push({
        accountId: expenseAccount.id,
        debit: expenseData.amount,
        credit: 0,
      });

      // Dr Input VAT (if tax > 0)
      if (expenseData.tax > 0 && vatAccount) {
        journalLines.push({
          accountId: vatAccount.id,
          debit: expenseData.tax,
          credit: 0,
        });
      }

      // Cr Payment Account (Bank/Cash)
      const creditAmount = expenseData.amount + expenseData.tax;
      journalLines.push({
        accountId: paymentAccount.id,
        debit: 0,
        credit: creditAmount,
      });

      // Validate journal balances
      const totalDebit = journalLines.reduce(
        (sum, line) => sum + line.debit,
        0,
      );
      const totalCredit = journalLines.reduce(
        (sum, line) => sum + line.credit,
        0,
      );

      if (!sameAmount(totalDebit, totalCredit)) {
        const difference = totalDebit - totalCredit;
        const errorMsg = `Journal entry does not balance. Debit: ${totalDebit}, Credit: ${totalCredit}, Difference: ${difference}. Amount: ${expenseData.amount}, Tax: ${expenseData.tax}`;
        throw new Error(errorMsg);
      }

      // const expenseEntity = await this.prisma.entity.findUnique({
      //   where: { id: expenseData.entityId },
      //   select: { groupId: true },
      // });

      // Create journal entry in transaction
      await this.prisma.$transaction(async (tx) => {
        const journalRef = generateJournalReference('EXP');
        const postedAt = new Date();
        // The ledger date is the day the transaction happened (the document's own date), so monthly
        // reports fall in the right month; postedAt only records when it was posted in the software.
        const entryDate = await this.transactionDate(tx, 'expenses', expenseId, 'date', postedAt);
        // console.log('groupId', expenseData.groupId);
        // Create journal
        await tx.journal.create({
          data: {
            description: `Expense ${expenseData.reference} posted`,
            date: entryDate,
            reference: journalRef,
            entityId: expenseData.entityId,
            groupId: expenseData.groupId,
            lines: journalLines,
          },
        });

        // Resolve account type + bank linking, then apply correct balance direction
        const accountMeta = await Promise.all(
          journalLines.map((line) => this.resolveAccountMeta(tx, line.accountId)),
        );

        const updatedAccounts = await Promise.all(
          journalLines.map((line, index) =>
            tx.account.update({
              where: { id: line.accountId },
              data: {
                balance: {
                  increment: this.balanceDelta(
                    accountMeta[index].isDebitNormal,
                    line.debit,
                    line.credit,
                  ),
                },
              },
              select: { balance: true },
            }),
          ),
        );

        // Create account transactions for each journal line with running balance
        await Promise.all(
          journalLines.map((line, index) => {
            const accountWithBank = accountMeta[index];
            const txData: any = {
              date: entryDate,
              description: `Expense ${expenseData.reference} posted to journal`,
              reference: journalRef,
              type: accountWithBank?.hasBankAccount ? 'BANK' : 'EXPENSE_POSTING',
              status: 'Success',
              accountId: line.accountId,
              debitAmount: line.debit,
              creditAmount: line.credit,
              runningBalance: updatedAccounts[index].balance,
              entityId: expenseData.entityId,
              groupId: expenseData.groupId,
              relatedEntityId: expenseId,
              relatedEntityType: 'Expense',
              metadata: {
                reference: expenseData.reference,
                journalReference: journalRef,
              },
            };

            return tx.accountTransaction.create({ data: txData });
          }),
        );

        // Mark expense as successfully posted with reference and timestamp
        this.logger.debug(
          `[Job ${job.id}] Updating expense ${expenseId} with postingStatus=Success and reference=${journalRef}`,
        );

        const expenseUpdateResult = await tx.expenses.update({
          where: { id: expenseId },
          data: {
            postingStatus: 'Success',
            journalReference: journalRef,
            postedAt,
          },
        });

        this.logger.debug(
          `[Job ${job.id}] Expense updated. postingStatus=${expenseUpdateResult.postingStatus}, journalReference=${expenseUpdateResult.journalReference}`,
        );
      });

      this.logger.log(
        `[Job ${job.id}] Successfully posted expense ${expenseData.reference} to journal`,
      );

      return { success: true, expenseId };
    } catch (error) {
      this.logger.error(
        `[Job ${job.id}] Failed to post expense journal: ${error instanceof Error ? error.message : String(error)}`,
      );

      // Update expense posting status to Failed and store error details
      try {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        await this.prisma.expenses.update({
          where: { id: expenseId },
          data: {
            postingStatus: 'Failed',
            errorMessage: errorMessage.substring(0, 500),
            errorCode: 'JOURNAL_POSTING_FAILED',
          },
        });
        this.logger.log(
          `[Job ${job.id}] Expense ${expenseId} marked as Failed with error stored`,
        );
      } catch (updateError) {
        this.logger.error(
          `[Job ${job.id}] Failed to update expense status to Failed: ${updateError instanceof Error ? updateError.message : String(updateError)}`,
        );
      }

      throw error; // Rethrow to trigger retry
    }
  }

  async handlePaymentMadeJournalPosting(job: Job): Promise<any> {
    const { paymentMadeId, paymentData } = job.data as {
      paymentMadeId: string;
      paymentData: {
        reference: string;
        entityId: string;
        groupId: string;
        billId: string;
        amount: number;
        paymentAccountId: string;
        apAccountId: string;
      };
    };

    this.logger.log(
      `[Job ${job.id}] Processing payment made journal posting for payment: ${paymentData.reference}`,
    );

    try {
      // Mark as Processing
      this.logger.debug(
        `[Job ${job.id}] Setting payment made ${paymentMadeId} to Processing state`,
      );
      await this.prisma.paymentMade.update({
        where: { id: paymentMadeId },
        data: { postingStatus: 'Processing' },
      });

      // Find accounts
      const [apAccount, paymentAccount] = await Promise.all([
        this.prisma.account.findUnique({
          where: { id: paymentData.apAccountId },
          select: { id: true },
        }),
        this.prisma.account.findUnique({
          where: { id: paymentData.paymentAccountId },
          select: { id: true },
        }),
      ]);

      if (!apAccount) {
        throw new Error(
          `Accounts Payable account not found for ID: ${paymentData.apAccountId}`,
        );
      }

      if (!paymentAccount) {
        throw new Error(
          `Payment account not found for ID: ${paymentData.paymentAccountId}`,
        );
      }

      // Build journal lines
      // Posting rule: Dr Accounts Payable = Cr Bank/Cash
      const journalLines: Array<{
        accountId: string;
        debit: number;
        credit: number;
      }> = [];

      // Dr Accounts Payable
      journalLines.push({
        accountId: apAccount.id,
        debit: paymentData.amount,
        credit: 0,
      });

      // Cr Bank/Cash Account
      journalLines.push({
        accountId: paymentAccount.id,
        debit: 0,
        credit: paymentData.amount,
      });

      // Validate journal balances
      const totalDebit = journalLines.reduce(
        (sum, line) => sum + line.debit,
        0,
      );
      const totalCredit = journalLines.reduce(
        (sum, line) => sum + line.credit,
        0,
      );

      if (!sameAmount(totalDebit, totalCredit)) {
        const difference = totalDebit - totalCredit;
        const errorMsg = `Journal entry does not balance. Debit: ${totalDebit}, Credit: ${totalCredit}, Difference: ${difference}. Amount: ${paymentData.amount}`;
        throw new Error(errorMsg);
      }

      // const paymentMadeEntity = await this.prisma.entity.findUnique({
      //   where: { id: paymentData.entityId },
      //   select: { groupId: true },
      // });

      // Create journal entry in transaction
      await this.prisma.$transaction(async (tx) => {
        const journalRef = generateJournalReference('PMT');
        const postedAt = new Date();
        // The ledger date is the day the transaction happened (the document's own date), so monthly
        // reports fall in the right month; postedAt only records when it was posted in the software.
        const entryDate = await this.transactionDate(tx, 'paymentMade', paymentMadeId, 'paymentDate', postedAt);

        // Create journal
        await tx.journal.create({
          data: {
            description: `Payment Made ${paymentData.reference} posted`,
            date: entryDate,
            reference: journalRef,
            entityId: paymentData.entityId,
            groupId: paymentData.groupId,
            lines: journalLines,
          },
        });

        // Resolve account type + bank linking, then apply correct balance direction
        const accountMeta = await Promise.all(
          journalLines.map((line) => this.resolveAccountMeta(tx, line.accountId)),
        );

        const updatedAccounts = await Promise.all(
          journalLines.map((line, index) =>
            tx.account.update({
              where: { id: line.accountId },
              data: {
                balance: {
                  increment: this.balanceDelta(
                    accountMeta[index].isDebitNormal,
                    line.debit,
                    line.credit,
                  ),
                },
              },
              select: { balance: true },
            }),
          ),
        );

        // Create account transactions for each journal line with running balance
        await Promise.all(
          journalLines.map((line, index) => {
            const accountWithBank = accountMeta[index];
            const txData: any = {
              date: entryDate,
              description: `Payment Made ${paymentData.reference} posted to journal`,
              reference: journalRef,
              type: accountWithBank?.hasBankAccount
                ? 'BANK'
                : 'PAYMENT_MADE_POSTING',
              status: 'Success',
              accountId: line.accountId,
              debitAmount: line.debit,
              creditAmount: line.credit,
              runningBalance: updatedAccounts[index].balance,
              entityId: paymentData.entityId,
              groupId: paymentData.groupId,
              relatedEntityId: paymentMadeId,
              relatedEntityType: 'PaymentMade',
              metadata: {
                reference: paymentData.reference,
                journalReference: journalRef,
              },
            };

            return tx.accountTransaction.create({ data: txData });
          }),
        );

        // Mark payment made as successfully posted with reference and timestamp
        this.logger.debug(
          `[Job ${job.id}] Updating payment made ${paymentMadeId} with postingStatus=Success and reference=${journalRef}`,
        );

        const paymentUpdateResult = await tx.paymentMade.update({
          where: { id: paymentMadeId },
          data: {
            postingStatus: 'Success',
            journalReference: journalRef,
            postedAt,
          },
        });

        this.logger.debug(
          `[Job ${job.id}] Payment Made updated. postingStatus=${paymentUpdateResult.postingStatus}, journalReference=${paymentUpdateResult.journalReference}`,
        );

        // UPDATE BILL STATUS based on total paid amount
        if (paymentData.billId) {
          const bill = await tx.bills.findUnique({
            where: { id: paymentData.billId },
          });

          if (bill) {
            // Calculate total paid for this bill
            const totalPaidResult = await tx.paymentMade.aggregate({
              where: { billId: paymentData.billId },
              _sum: { amount: true },
            });

            const totalPaid = totalPaidResult._sum?.amount || 0;

            // Determine new bill status
            let newBillStatus: string;
            if (totalPaid >= bill.total - 0.004) {
              newBillStatus = 'paid';
            } else if (totalPaid > 0) {
              newBillStatus = 'partial';
            } else {
              newBillStatus = 'unpaid';
            }

            // Update bill status
            await tx.bills.update({
              where: { id: paymentData.billId },
              data: { status: newBillStatus as any },
            });

            this.logger.log(
              `[Job ${job.id}] Bill ${paymentData.billId} status updated to ${newBillStatus}. Total paid: ${totalPaid}/${bill.total}`,
            );
          }
        }
      });

      this.logger.log(
        `[Job ${job.id}] Successfully posted payment made ${paymentData.reference} to journal`,
      );

      return { success: true, paymentMadeId };
    } catch (error) {
      this.logger.error(
        `[Job ${job.id}] Failed to post payment made journal: ${error instanceof Error ? error.message : String(error)}`,
      );

      // Update payment made posting status to Failed and store error details
      try {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        await this.prisma.paymentMade.update({
          where: { id: paymentMadeId },
          data: {
            postingStatus: 'Failed',
            errorMessage: errorMessage.substring(0, 500),
            errorCode: 'JOURNAL_POSTING_FAILED',
          },
        });
        this.logger.log(
          `[Job ${job.id}] Payment Made ${paymentMadeId} marked as Failed with error stored`,
        );
      } catch (updateError) {
        this.logger.error(
          `[Job ${job.id}] Failed to update payment made status to Failed: ${updateError instanceof Error ? updateError.message : String(updateError)}`,
        );
      }

      throw error; // Rethrow to trigger retry
    }
  }

  /**
   * Handle payroll approval journal posting
   * Dr Salaries & Wages Expense = total gross
   * Cr each statutory deduction's linked payable account (PAYE/Pension/NHF/NHIS)
   * Cr Other Deductions Payable = total other deductions (if any)
   * Cr Wages Payable = total net pay
   * All accounts are resolved and validated by PayrollService BEFORE this job
   * is queued, so a missing default account never lands here silently.
   */
  async handlePayrollApprovalPosting(job: Job): Promise<any> {
    const { batchId, entityId, groupId, postingData } = job.data as {
      batchId: string;
      entityId: string;
      groupId: string;
      postingData: {
        reference: string;
        totalGross: number;
        totalNet: number;
        totalOther: number;
        salariesExpenseAccountId: string;
        wagesPayableAccountId: string;
        otherDeductionsPayableAccountId: string | null;
        statutoryLines: Array<{ accountId: string; amount: number }>;
      };
    };

    this.logger.log(
      `[Job ${job.id}] Processing payroll approval journal posting for batch: ${postingData.reference}`,
    );

    try {
      // Mark as Processing — never downgrade a batch that already posted
      // (a manual re-post or a duplicate job must not undo Success).
      await this.prisma.payrollBatch.updateMany({
        where: { id: batchId, postingStatus: { not: 'Success' } },
        data: { postingStatus: 'Processing' },
      });

      // Build journal lines
      const journalLines: Array<{ accountId: string; debit: number; credit: number }> = [];

      journalLines.push({
        accountId: postingData.salariesExpenseAccountId,
        debit: postingData.totalGross,
        credit: 0,
      });

      for (const line of postingData.statutoryLines) {
        journalLines.push({ accountId: line.accountId, debit: 0, credit: line.amount });
      }

      if (postingData.totalOther > 0 && postingData.otherDeductionsPayableAccountId) {
        journalLines.push({
          accountId: postingData.otherDeductionsPayableAccountId,
          debit: 0,
          credit: postingData.totalOther,
        });
      }

      journalLines.push({
        accountId: postingData.wagesPayableAccountId,
        debit: 0,
        credit: postingData.totalNet,
      });

      const totalDebit = journalLines.reduce((sum, line) => sum + line.debit, 0);
      const totalCredit = journalLines.reduce((sum, line) => sum + line.credit, 0);

      if (Math.abs(totalDebit - totalCredit) > 0.01) {
        throw new Error(
          `Journal entry does not balance. Debit: ${totalDebit}, Credit: ${totalCredit}, Difference: ${totalDebit - totalCredit}. ` +
          `This usually means a statutory deduction on this batch has no linked payable account — check Settings > Payroll > Statutory Deductions.`,
        );
      }

      const posted = await this.prisma.$transaction(async (tx) => {
        const journalRef = generateJournalReference('PYR');
        const postedAt = new Date();

        // Claim the batch first: the row lock serialises concurrent jobs, and
        // the status guard means only one of them ever posts. Anyone else
        // (a retry, a manual "Post to ledger", a duplicate job) sees 0 rows
        // and exits without writing a second journal.
        const claim = await tx.payrollBatch.updateMany({
          where: { id: batchId, postingStatus: { not: 'Success' } },
          data: { postingStatus: 'Success', journalReference: journalRef, postedAt },
        });
        if (claim.count === 0) return false;

        await tx.journal.create({
          data: {
            description: `Payroll ${postingData.reference} posted`,
            date: postedAt,
            reference: journalRef,
            entityId,
            groupId,
            lines: journalLines,
          },
        });

        const accountMeta = await Promise.all(
          journalLines.map((line) => this.resolveAccountMeta(tx, line.accountId)),
        );

        const updatedAccounts = await Promise.all(
          journalLines.map((line, index) =>
            tx.account.update({
              where: { id: line.accountId },
              data: {
                balance: {
                  increment: this.balanceDelta(accountMeta[index].isDebitNormal, line.debit, line.credit),
                },
              },
              select: { balance: true },
            }),
          ),
        );

        await Promise.all(
          journalLines.map((line, index) => {
            const accountWithBank = accountMeta[index];
            return tx.accountTransaction.create({
              data: {
                date: postedAt,
                description: `Payroll ${postingData.reference} posted to journal`,
                reference: journalRef,
                type: accountWithBank?.hasBankAccount ? 'BANK' : 'PAYROLL_POSTING',
                status: 'Success',
                accountId: line.accountId,
                debitAmount: line.debit,
                creditAmount: line.credit,
                runningBalance: updatedAccounts[index].balance,
                entityId,
                groupId,
                relatedEntityId: batchId,
                relatedEntityType: 'PayrollBatch',
                metadata: { reference: postingData.reference, journalReference: journalRef },
              },
            });
          }),
        );

        return true;
      });

      if (!posted) {
        this.logger.log(`[Job ${job.id}] Payroll ${postingData.reference} was already posted — skipping`);
        return { success: true, batchId, skipped: true };
      }

      this.logger.log(
        `[Job ${job.id}] Successfully posted payroll ${postingData.reference} to journal`,
      );

      return { success: true, batchId };
    } catch (error) {
      this.logger.error(
        `[Job ${job.id}] Failed to post payroll journal: ${error instanceof Error ? error.message : String(error)}`,
      );

      try {
        const errorMessage = error instanceof Error ? error.message : String(error);
        await this.prisma.payrollBatch.updateMany({
          where: { id: batchId, postingStatus: { not: 'Success' } },
          data: {
            postingStatus: 'Failed',
            errorMessage: errorMessage.substring(0, 500),
            errorCode: 'JOURNAL_POSTING_FAILED',
          },
        });
      } catch (updateError) {
        this.logger.error(
          `[Job ${job.id}] Failed to update payroll batch status to Failed: ${updateError instanceof Error ? updateError.message : String(updateError)}`,
        );
      }

      throw error; // Rethrow to trigger retry
    }
  }

  /**
   * Handle payroll payment journal posting ("Mark as Paid")
   * Dr Wages Payable (same account credited at approval) = net pay
   * Cr the bank/cash account chosen when marking as paid
   */
  async handlePayrollPaymentPosting(job: Job): Promise<any> {
    const { paymentId, batchId, entityId, groupId, paymentData } = job.data as {
      paymentId: string;
      batchId: string;
      entityId: string;
      groupId: string;
      paymentData: {
        amount: number;
        netPayableAccountId: string;
        cashAccountId: string;
      };
    };

    this.logger.log(
      `[Job ${job.id}] Processing payroll payment journal posting for batch: ${batchId}`,
    );

    try {
      await this.prisma.payrollPayment.update({
        where: { id: paymentId },
        data: { postingStatus: 'Processing' },
      });

      const journalLines = [
        { accountId: paymentData.netPayableAccountId, debit: paymentData.amount, credit: 0 },
        { accountId: paymentData.cashAccountId, debit: 0, credit: paymentData.amount },
      ];

      await this.prisma.$transaction(async (tx) => {
        const journalRef = generateJournalReference('PYRPMT');
        const postedAt = new Date();

        await tx.journal.create({
          data: {
            description: `Payroll payment for batch ${batchId} posted`,
            date: postedAt,
            reference: journalRef,
            entityId,
            groupId,
            lines: journalLines,
          },
        });

        const accountMeta = await Promise.all(
          journalLines.map((line) => this.resolveAccountMeta(tx, line.accountId)),
        );

        const updatedAccounts = await Promise.all(
          journalLines.map((line, index) =>
            tx.account.update({
              where: { id: line.accountId },
              data: {
                balance: {
                  increment: this.balanceDelta(accountMeta[index].isDebitNormal, line.debit, line.credit),
                },
              },
              select: { balance: true },
            }),
          ),
        );

        await Promise.all(
          journalLines.map((line, index) => {
            const accountWithBank = accountMeta[index];
            return tx.accountTransaction.create({
              data: {
                date: postedAt,
                description: `Payroll payment for batch ${batchId} posted to journal`,
                reference: journalRef,
                type: accountWithBank?.hasBankAccount ? 'BANK' : 'PAYROLL_PAYMENT_POSTING',
                status: 'Success',
                accountId: line.accountId,
                debitAmount: line.debit,
                creditAmount: line.credit,
                runningBalance: updatedAccounts[index].balance,
                entityId,
                groupId,
                relatedEntityId: batchId,
                relatedEntityType: 'PayrollBatch',
                metadata: { journalReference: journalRef },
              },
            });
          }),
        );

        await tx.payrollPayment.update({
          where: { id: paymentId },
          data: { postingStatus: 'Success', journalReference: journalRef, postedAt },
        });
      });

      this.logger.log(
        `[Job ${job.id}] Successfully posted payroll payment for batch ${batchId} to journal`,
      );

      return { success: true, paymentId };
    } catch (error) {
      this.logger.error(
        `[Job ${job.id}] Failed to post payroll payment journal: ${error instanceof Error ? error.message : String(error)}`,
      );

      try {
        const errorMessage = error instanceof Error ? error.message : String(error);
        await this.prisma.payrollPayment.update({
          where: { id: paymentId },
          data: {
            postingStatus: 'Failed',
            errorMessage: errorMessage.substring(0, 500),
            errorCode: 'JOURNAL_POSTING_FAILED',
          },
        });
      } catch (updateError) {
        this.logger.error(
          `[Job ${job.id}] Failed to update payroll payment status to Failed: ${updateError instanceof Error ? updateError.message : String(updateError)}`,
        );
      }

      throw error; // Rethrow to trigger retry
    }
  }

  /**
   * Handle manual journal posting
   * Updates account balances based on debit/credit entries
   * Applies posting rules: Assets/Expenses increase with debit, Liabilities/Equity/Revenue increase with credit
   */
  async handleManualJournalPosting(job: Job): Promise<any> {
    const { journalId } = job.data as { journalId: string };

    try {
      this.logger.debug(
        `[Job ${job.id}] Processing manual journal posting for journal: ${journalId}`,
      );

      // The journal row is the source of truth (not the job payload, which may be
      // stale by the time the job runs)
      const journal = await this.prisma.journal.findUnique({
        where: { id: journalId },
      });
      if (!journal) {
        throw new NotFoundException(`Journal ${journalId} not found`);
      }

      const posted = await this.prisma.$transaction(
        (tx) =>
          postJournalToLedger(tx, {
            id: journal.id,
            reference: journal.reference,
            date: journal.date,
            entityId: journal.entityId,
            groupId: journal.groupId,
            lines: journal.lines as any,
          }),
        { timeout: 15000 },
      );

      if (posted) {
        this.logger.log(`[Job ${job.id}] Successfully posted manual journal: ${journalId}`);
      } else {
        this.logger.warn(`[Job ${job.id}] Journal ${journalId} was already posted - skipped`);
      }
    } catch (error) {
      this.logger.error(
        `[Job ${job.id}] Failed to post manual journal: ${error instanceof Error ? error.message : String(error)}`,
      );

      // The journal still exists, only the balances were not updated
      throw error;
    }
  }

  /**
   * Handle subscription tier module assignment
   * Assigns modules to a subscription tier
   * Clears existing modules if clearExisting is true
   */
  async handleAssignTierModules(job: Job): Promise<any> {
    const { tierId, moduleIds, clearExisting } = job.data as {
      tierId: string;
      moduleIds: string[];
      clearExisting: boolean;
    };

    this.logger.log(
      `[Job ${job.id}] Assigning modules to subscription tier: ${tierId}`,
    );

    try {
      // 1. Verify tier exists
      const tier = await this.prisma.subscriptionTier.findUnique({
        where: { id: tierId },
      });

      if (!tier) {
        throw new NotFoundException(
          `Subscription tier with ID "${tierId}" not found`,
        );
      }

      // 2. Clear existing modules if requested
      if (clearExisting) {
        await this.prisma.subscriptionModule.deleteMany({
          where: { subscriptionTierId: tierId },
        });
        this.logger.debug(
          `[Job ${job.id}] Cleared existing modules for tier ${tierId}`,
        );
      }

      // 3. Verify all modules exist
      const existingModules = await this.prisma.module.findMany({
        where: { id: { in: moduleIds } },
        select: { id: true, displayName: true },
      });

      if (existingModules.length !== moduleIds.length) {
        const foundIds = existingModules.map((m) => m.id);
        const missingIds = moduleIds.filter((id) => !foundIds.includes(id));
        throw new NotFoundException(
          `${missingIds.length} module(s) not found: ${missingIds.join(', ')}`,
        );
      }

      // 4. Get existing assignments to avoid duplicates
      const existingAssignments = await this.prisma.subscriptionModule.findMany(
        {
          where: { subscriptionTierId: tierId },
          select: { moduleId: true },
        },
      );
      const existingModuleIds = existingAssignments.map((a) => a.moduleId);

      // 5. Create assignments for new modules only
      const newModuleIds = moduleIds.filter(
        (id) => !existingModuleIds.includes(id),
      );

      if (newModuleIds.length > 0) {
        await this.prisma.subscriptionModule.createMany({
          data: newModuleIds.map((moduleId) => ({
            subscriptionTierId: tierId,
            moduleId,
          })),
        });

        this.logger.debug(
          `[Job ${job.id}] Created ${newModuleIds.length} module assignments for tier ${tierId}`,
        );
      }

      // 6. Fetch updated tier with modules
      const updatedTier = await this.prisma.subscriptionTier.findUnique({
        where: { id: tierId },
        include: {
          subscriptionModules: {
            include: {
              module: {
                select: {
                  id: true,
                  moduleKey: true,
                  displayName: true,
                },
              },
            },
          },
        },
      });
      // Invalidate tier cache and dashboard stats
      await this.cacheService.delete('subscription:packages:all');
      await this.cacheService.delete('subscription:superadmin:stats');

      this.logger.log(
        `[Job ${job.id}] ✓ Successfully assigned ${moduleIds.length} modules to tier "${tier.name}"`,
      );

      return {
        success: true,
        tierId,
        modulesAssigned: moduleIds.length,
        tier: updatedTier,
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[Job ${job.id}] ✗ Failed to assign modules to tier ${tierId}: ${errorMsg}`,
        error instanceof Error ? error.stack : '',
      );
      throw error; // Rethrow to trigger retry
    }
  }

  async handleSendPayslipEmails(job: Job) {
    const { batchId, entityId } = job.data as { batchId: string; entityId: string; groupId: string };
    this.logger.log(`[Job ${job.id}] Sending payslip emails for batch ${batchId}`);

    const batch = await this.prisma.payrollBatch.findFirst({
      where: { id: batchId },
      include: {
        records: {
          include: {
            employee: {
              select: {
                id: true, firstName: true, lastName: true, position: true,
                employeeId: true, email: true, bankName: true, acountType: true,
                accountNumber: true, currency: true, dept: { select: { name: true } },
              },
            },
            entity: { select: { name: true, logo: true, address: true, email: true, currency: true } },
          },
        },
      },
    });

    if (!batch) {
      this.logger.warn(`[Job ${job.id}] Batch ${batchId} not found, skipping`);
      return;
    }

    const primaryColor = (
      await this.prisma.groupCustomization.findFirst({
        where: { groupId: batch.groupId },
        select: { primaryColor: true },
      })
    )?.primaryColor ?? '#4152B6';

    let sent = 0;
    for (const record of batch.records) {
      const employeeEmail = record.employee?.email;
      if (!employeeEmail) continue;

      try {
        const recordData = {
          ...record,
          deductionsTotal: (record.statutoryDed ?? 0) + (record.otherDed ?? 0),
          batch: { batchName: batch.batchName, period: batch.period, paymentDate: batch.paymentDate, paymentMethod: batch.paymentMethod, status: batch.status },
        };
        const pdfBuffer = await this.pdfService.generate('payslip', { record: recordData, primaryColor });

        const employeeName = `${record.employee.firstName} ${record.employee.lastName}`;
        const entityName = (record.entity as any)?.name ?? 'Your Employer';
        const period = batch.period ?? '';

        const html = `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#1a1a1a">
            <h2 style="color:${primaryColor};margin-bottom:8px">Payslip — ${period}</h2>
            <p>Dear ${employeeName},</p>
            <p>Please find attached your payslip for the period <strong>${period}</strong> from <strong>${entityName}</strong>.</p>
            <p>Your net pay for this period is <strong>${record.employee.currency ?? ''} ${Number(record.netPay).toLocaleString('en-NG', { minimumFractionDigits: 2 })}</strong>.</p>
            <p style="margin-top:24px;color:#666;font-size:12px">This is an automatically generated email. Please contact HR if you have any questions.</p>
          </div>`;

        await this.emailService.sendEmailWithAttachment({
          to: employeeEmail,
          toName: employeeName,
          senderName: entityName,
          subject: `Your Payslip for ${period} — ${entityName}`,
          html,
          attachment: pdfBuffer,
          attachmentName: `payslip-${record.employee.employeeId ?? record.employee.id}-${period.replace(/\s+/g, '-')}.pdf`,
        });

        sent++;
        this.logger.log(`[Job ${job.id}] ✓ Payslip sent to ${employeeEmail}`);
      } catch (err) {
        this.logger.error(`[Job ${job.id}] ✗ Failed to send payslip to ${employeeEmail}: ${err}`);
      }
    }

    this.logger.log(`[Job ${job.id}] Payslip emails done: ${sent}/${batch.records.length} sent`);
    return { sent, total: batch.records.length };
  }
}
