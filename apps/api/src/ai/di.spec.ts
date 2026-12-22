jest.mock('jose', () => ({}));
import { Test } from '@nestjs/testing';
import { AiModule } from './ai.module';
import { AssetModule } from '@/assets-inventory/asset/asset.module';
import { JournalModule } from '@/accounts/journal/journal.module';
import { PrismaService } from '@/prisma/prisma.service';
import { CacheModule } from '@/cache/cache.module';

// Guards against "Nest can't resolve dependencies" at start-up, which unit tests with
// mocks never see. Only DI wiring is checked: infrastructure is stubbed.
// Needs a Redis to connect to: run with REDIS_URL=redis://localhost:6379
(process.env.REDIS_URL ? describe : describe.skip)('module wiring', () => {
  it.each([
    ['AiModule', AiModule],
    ['AssetModule', AssetModule],
    ['JournalModule', JournalModule],
  ])('%s resolves every provider', async (_name, mod) => {
    const builder = Test.createTestingModule({ imports: [CacheModule, mod as any] })
      .overrideProvider(PrismaService)
      .useValue({});
    const ref = await builder.compile();
    expect(ref).toBeDefined();
    await ref.close().catch(() => undefined);
  }, 30000);
});
