import { Body, Controller, Get, HttpException, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SignupDto } from './signup.dto';
import { SignupService } from './signup.service';

// In-memory per-IP limit: 5 signups per hour (single API instance)
const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 5;
const recent = new Map<string, number[]>();
function assertRate(ip: string) {
  const now = Date.now();
  const hits = (recent.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  if (hits.length >= MAX_PER_WINDOW) {
    throw new HttpException('Too many sign-up attempts — please try again later', HttpStatus.TOO_MANY_REQUESTS);
  }
  hits.push(now);
  recent.set(ip, hits);
  if (recent.size > 10_000) recent.clear();
}

/** Public self-service sign-up — no auth by design. */
@ApiTags('Public Signup')
@Controller('public/signup')
export class SignupController {
  constructor(private service: SignupService) {}

  @Get('plans')
  @ApiOperation({ summary: 'Plans offered at sign-up' })
  plans() {
    return this.service.plans();
  }

  @Post()
  @ApiOperation({ summary: 'Create a workspace: group, first entity, owner and trial subscription' })
  signup(@Body() dto: SignupDto, @Req() req: any) {
    const ip = String(req.headers['x-forwarded-for'] ?? req.ip ?? '').split(',')[0].trim();
    assertRate(ip || 'unknown');
    return this.service.signup(dto);
  }
}
