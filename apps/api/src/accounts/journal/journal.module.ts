import { Module, forwardRef } from '@nestjs/common';
import { JournalService } from './journal.service';
import { JournalPostingService } from './journal-posting.service';
import { OwnerEntriesService } from './owner-entries.service';
import { JournalController } from './journal.controller';
import { PrismaModule } from '@/prisma/prisma.module';
import { BullmqModule } from '@/bullmq/bullmq.module';
import { AuthService } from '@/auth/auth.service';
import { CacheService } from '@/cache/cache.service';
import { SubscriptionService } from '@/subscription/subscription.service';
import { MenuService } from '@/menu/menu.service';
import { PubsubService } from '@/cache/pubsub.service';
import { EmailService } from '@/email/email.service';




@Module({
  imports: [PrismaModule, forwardRef(() => BullmqModule)],
  providers: [JournalService, JournalPostingService, OwnerEntriesService, AuthService, MenuService, SubscriptionService, CacheService, PubsubService, EmailService],
  controllers: [JournalController],
  exports: [JournalPostingService, JournalService],
})
export class JournalModule {}
