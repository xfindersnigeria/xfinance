import { Module } from '@nestjs/common';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';
import { AccountSuggestService } from './account-suggest.service';
import { MatchSuggestService } from './match-suggest.service';
import { AuthService } from '@/auth/auth.service';
import { PrismaModule } from '@/prisma/prisma.module';
import { BullmqModule } from '@/bullmq/bullmq.module';
import { CacheService } from '@/cache/cache.service';
import { SubscriptionService } from '@/subscription/subscription.service';
import { MenuService } from '@/menu/menu.service';
import { PubsubService } from '@/cache/pubsub.service';
import { EmailService } from '@/email/email.service';

@Module({
  imports: [PrismaModule, BullmqModule],
  controllers: [AiController],
  providers: [AiService, AccountSuggestService, MatchSuggestService, AuthService, MenuService, SubscriptionService, CacheService, PubsubService, EmailService],
})
export class AiModule {}
