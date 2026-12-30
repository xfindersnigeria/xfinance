import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AuthGuard } from '@/auth/guards/auth.guard';
import { getEffectiveEntityId } from '@/auth/utils/context.util';
import { AiService } from './ai.service';
import { AccountSuggestService, SuggestItem } from './account-suggest.service';
import { MatchSuggestService, MatchTx } from './match-suggest.service';
import { isAiPurpose } from './ai-targets';

const MAX_PDF_BYTES = 8 * 1024 * 1024;
const MAX_HEADERS = 100;

@Controller('ai')
@UseGuards(AuthGuard)
export class AiController {
  constructor(
    private readonly ai: AiService,
    private readonly suggestions: AccountSuggestService,
    private readonly matcher: MatchSuggestService,
  ) {}

  /** Whether AI-assisted import is available (the UI hides AI options when it is not) */
  @Get('status')
  status() {
    return { enabled: this.ai.enabled };
  }

  @Post('map-columns')
  async mapColumns(
    @Body() body: { purpose?: string; headers?: unknown; sampleRows?: unknown },
    @Req() req: any,
  ) {
    if (!getEffectiveEntityId(req)) throw new BadRequestException('Entity ID is required');
    if (!isAiPurpose(body?.purpose)) throw new BadRequestException('Unknown import type');
    if (
      !Array.isArray(body.headers) ||
      body.headers.length === 0 ||
      body.headers.length > MAX_HEADERS ||
      !body.headers.every((h) => typeof h === 'string')
    ) {
      throw new BadRequestException('headers must be a list of column names');
    }
    const sample = Array.isArray(body.sampleRows) ? (body.sampleRows as unknown[][]) : [];
    return this.ai.mapColumns(req.user?.id as string, body.purpose, body.headers as string[], sample);
  }

  @Post('statement-layout')
  async statementLayout(@Body() body: { rows?: unknown }, @Req() req: any) {
    if (!getEffectiveEntityId(req)) throw new BadRequestException('Entity ID is required');
    if (!Array.isArray(body?.rows) || body.rows.length === 0 || body.rows.length > 60) {
      throw new BadRequestException('rows must be the first rows of the sheet');
    }
    return this.ai.statementLayout(req.user?.id as string, body.rows as unknown[][]);
  }

  /** Suggest the expense / income account for each statement row, with a confidence score */
  @Post('suggest-accounts')
  async suggestAccounts(@Body() body: { items?: unknown }, @Req() req: any) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Entity ID is required');
    const items = body?.items;
    if (!Array.isArray(items) || items.length === 0 || items.length > 300) {
      throw new BadRequestException('items must be a list of 1 to 300 transactions');
    }
    const clean: SuggestItem[] = [];
    for (const i of items as any[]) {
      if (typeof i?.key !== 'string' || typeof i?.description !== 'string' || (i.kind !== 'expense' && i.kind !== 'income')) {
        throw new BadRequestException('each item needs a key, a description and a kind (expense or income)');
      }
      clean.push({ key: i.key, description: i.description.slice(0, 300), kind: i.kind });
    }
    return { suggestions: await this.suggestions.suggest(req.user?.id as string, entityId, clean) };
  }

  /** Suggest statement <-> book matches among the lines the strict matcher left unmatched */
  @Post('suggest-matches')
  async suggestMatches(@Body() body: { statement?: unknown; book?: unknown }, @Req() req: any) {
    if (!getEffectiveEntityId(req)) throw new BadRequestException('Entity ID is required');
    const clean = (list: unknown): MatchTx[] => {
      if (!Array.isArray(list) || list.length > 400) throw new BadRequestException('too many transactions');
      return list.map((t: any) => {
        if (typeof t?.id !== 'string' || typeof t?.date !== 'string' || typeof t?.amount !== 'number') {
          throw new BadRequestException('each transaction needs an id, a date and an amount');
        }
        return {
          id: t.id,
          date: t.date,
          description: String(t.description ?? '').slice(0, 300),
          reference: String(t.reference ?? '').slice(0, 100),
          amount: t.amount,
        };
      });
    };
    const statement = clean(body?.statement);
    const book = clean(body?.book);
    if (!statement.length || !book.length) return { matches: [] };
    return { matches: await this.matcher.suggest(req.user?.id as string, statement, book) };
  }

  @Post('extract-table')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_PDF_BYTES } }))
  async extractTable(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body('purpose') purpose: string,
    @Req() req: any,
  ) {
    if (!getEffectiveEntityId(req)) throw new BadRequestException('Entity ID is required');
    if (!isAiPurpose(purpose)) throw new BadRequestException('Unknown import type');
    if (!file) throw new BadRequestException('Attach a PDF file');
    // Check the content, not the file name. The PDF standard allows stray bytes before the header
    // (some banks print a line of text there), so look for it in the first 1 KB and drop what precedes it.
    const at = file.buffer.subarray(0, 1024).indexOf('%PDF-', 0, 'latin1');
    if (at < 0) throw new BadRequestException('This does not look like a PDF file');
    return this.ai.extractTable(req.user?.id as string, purpose, at > 0 ? file.buffer.subarray(at) : file.buffer);
  }
}
