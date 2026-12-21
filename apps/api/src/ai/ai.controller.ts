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
import { isAiPurpose } from './ai-targets';

const MAX_PDF_BYTES = 8 * 1024 * 1024;
const MAX_HEADERS = 100;

@Controller('ai')
@UseGuards(AuthGuard)
export class AiController {
  constructor(private readonly ai: AiService) {}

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
    // Check the content, not the file name
    if (file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new BadRequestException('This does not look like a PDF file');
    }
    return this.ai.extractTable(req.user?.id as string, purpose, file.buffer);
  }
}
