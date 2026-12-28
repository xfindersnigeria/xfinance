import { BadRequestException, Body, Controller, Get, Headers, HttpCode, NotFoundException, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString } from 'class-validator';
import { systemRole } from 'prisma/generated/enums';
import { AuthGuard } from '@/auth/guards/auth.guard';
import { RolesGuard } from '@/auth/guards/roles.guard';
import { Roles } from '@/auth/decorators/roles.decorator';
import { getEffectiveGroupId } from '@/auth/utils/context.util';
import { PrismaService } from '@/prisma/prisma.service';
import { SubscriptionBillingService } from './subscription-billing.service';
import { PaystackService } from './paystack.service';

class CheckoutDto {
  @IsString() tierId: string;
  @IsOptional() @IsIn(['Monthly', 'Annual']) billingCycle?: 'Monthly' | 'Annual';
}

@ApiTags('Subscription billing')
@Controller('subscription/checkout')
export class SubscriptionBillingController {
  constructor(private billing: SubscriptionBillingService, private prisma: PrismaService) {}

  @Post()
  @UseGuards(AuthGuard, RolesGuard)
  @Roles(systemRole.superadmin, systemRole.admin)
  @ApiOperation({ summary: 'Start a Paystack payment for a plan' })
  async checkout(@Req() req: any, @Body() dto: CheckoutDto) {
    const groupId = getEffectiveGroupId(req);
    if (!groupId) throw new NotFoundException('Group context not found');
    const user = await this.prisma.user.findUnique({ where: { id: req.user.id }, select: { email: true } });
    if (!user) throw new NotFoundException('User not found');
    return this.billing.checkout(groupId, req.user.id, user.email, dto.tierId, dto.billingCycle ?? 'Monthly');
  }

  @Get('verify')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Confirm a payment after Paystack redirects back' })
  verify(@Req() req: any, @Query('reference') reference: string) {
    const groupId = getEffectiveGroupId(req);
    if (!groupId) throw new NotFoundException('Group context not found');
    if (!reference) throw new BadRequestException('reference is required');
    return this.billing.confirm(reference, groupId);
  }
}

/** Paystack calls this; authenticity is the HMAC signature, not a login. */
@ApiTags('Subscription billing')
@Controller('public/paystack')
export class PaystackWebhookController {
  constructor(private billing: SubscriptionBillingService, private paystack: PaystackService) {}

  @Post('webhook')
  @HttpCode(200)
  async webhook(@Req() req: any, @Headers('x-paystack-signature') signature: string, @Body() body: any) {
    if (!this.paystack.isValidSignature(req.rawBody, signature)) throw new BadRequestException('Invalid signature');
    await this.billing.onWebhook(body);
    return { received: true };
  }
}
