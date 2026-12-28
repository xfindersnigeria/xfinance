import { Module } from '@nestjs/common';
import { PrismaModule } from '@/prisma/prisma.module';
import { BullmqModule } from '@/bullmq/bullmq.module';
import { CacheService } from '@/cache/cache.service';
import { SignupController } from './signup.controller';
import { SignupService } from './signup.service';

@Module({
  imports: [PrismaModule, BullmqModule],
  providers: [SignupService, CacheService],
  controllers: [SignupController],
})
export class SignupModule {}
