import { CallHandler, ExecutionContext, HttpException, HttpStatus, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { PrismaService } from '@/prisma/prisma.service';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
const TTL_MS = 15_000;
const flags = new Map<string, { readOnly: boolean; at: number }>();

/** Forget a group's cached flag (called when a superadmin flips it, so it takes effect at once). */
export function forgetReadOnly(groupId: string) {
  flags.delete(groupId);
}

/**
 * While a group is read-only (e.g. during its move to a standalone server) every write by its users is
 * refused with a clear message; reading, signing in and out keep working. Superadmins are not blocked.
 */
@Injectable()
export class GroupReadOnlyInterceptor implements NestInterceptor {
  constructor(private prisma: PrismaService) {}

  async intercept(ctx: ExecutionContext, next: CallHandler): Promise<Observable<any>> {
    if (ctx.getType() !== 'http') return next.handle();
    const req = ctx.switchToHttp().getRequest();
    const user = req.user;
    if (SAFE.has(req.method) || !user || user.systemRole === 'superadmin') return next.handle();
    if (/\/auth\/(login|logout|refresh)/.test(req.originalUrl ?? req.url ?? '')) return next.handle();

    const groupId: string | undefined = req.groupImpersonation?.groupId ?? user.groupId;
    if (!groupId) return next.handle();

    let f = flags.get(groupId);
    if (!f || Date.now() - f.at > TTL_MS) {
      const g = await this.prisma.group.findUnique({ where: { id: groupId }, select: { readOnly: true } });
      f = { readOnly: !!g?.readOnly, at: Date.now() };
      flags.set(groupId, f);
      if (flags.size > 5000) flags.clear();
    }
    if (f.readOnly) {
      throw new HttpException(
        'This workspace is temporarily read-only while it is being moved. You can look at your data but not change it. Please try again later.',
        HttpStatus.LOCKED,
      );
    }
    return next.handle();
  }
}
