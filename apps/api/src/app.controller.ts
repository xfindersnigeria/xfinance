import { Controller, Get } from '@nestjs/common';
import { AppService } from './app.service';
import { PrismaService } from './prisma/prisma.service';

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  /** What is running: the build (commit) and the database's latest migration. No secrets. */
  @Get('version')
  async version() {
    const m = await this.prisma.$queryRaw<{ migration_name: string }[]>`
      select migration_name from _prisma_migrations where finished_at is not null
      order by finished_at desc, migration_name desc limit 1`;
    return {
      build: process.env.APP_BUILD ?? 'unknown',
      migration: m[0]?.migration_name ?? null,
      mode: process.env.DEPLOYMENT_MODE ?? 'saas',
    };
  }

  @Get('health')
  check() {
    return { status: 'ok' };
  }
}
