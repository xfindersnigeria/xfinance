import { AuthGuard } from '@/auth/guards/auth.guard';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiCookieAuth,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { JournalService } from './journal.service';
import { OwnerEntriesService } from './owner-entries.service';
import { CreateJournalDto, ReverseJournalDto, UpdateJournalDto } from './dto/journal.dto';
import { Journal } from 'prisma/generated/client';
import { getEffectiveEntityId, getEffectiveGroupId } from '@/auth/utils/context.util';

@ApiTags('Journal')
@Controller('journal')
@UseGuards(AuthGuard)
@ApiBearerAuth()
@ApiCookieAuth()
export class JournalController {
  constructor(
    private journalsService: JournalService,
    private ownerEntries: OwnerEntriesService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create a new journal entry' })
  @ApiBody({ type: CreateJournalDto })
  @ApiResponse({ status: 201, description: 'Journal created' })
  async create(@Req() req, @Body() createJournalDto: CreateJournalDto): Promise<Journal> {
    const groupId = getEffectiveGroupId(req) as string;
    const entityId = getEffectiveEntityId(req) as string;
    return this.journalsService.create({...createJournalDto, entityId, groupId});
  }

  @Post('bulk-owner-entries')
  @ApiOperation({ summary: 'Post owner contributions / drawings from a bank statement as plain equity journals' })
  async bulkOwnerEntries(@Req() req, @Body() body: any) {
    const groupId = getEffectiveGroupId(req) as string;
    const entityId = getEffectiveEntityId(req) as string;
    return this.ownerEntries.bulkImport(body, entityId, groupId);
  }

  @Post(':id/correct-entry')
  @ApiOperation({ summary: 'Correct a posted owner contribution/drawing: reverses it and posts the right entry in one step' })
  async correctOwnerEntry(@Req() req, @Param('id') id: string, @Body() body: any) {
    const groupId = getEffectiveGroupId(req) as string;
    const entityId = getEffectiveEntityId(req) as string;
    if (!entityId) throw new BadRequestException('Access denied!');
    return this.ownerEntries.correct(id, body, entityId, groupId);
  }

  @Get()
  @ApiOperation({ summary: 'Get all journals (optionally filtered by entity)' })
  @ApiResponse({ status: 200, description: 'List of journals' })
  async findAll(@Req() req: Request): Promise<Journal[]> {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Entity ID is required');
    return this.journalsService.findAll(entityId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single journal by ID' })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({ status: 200, description: 'Journal found' })
  @ApiResponse({ status: 404, description: 'Journal not found' })
  async findOne(
    @Req() req: Request,
    @Param('id') id: string,
  ) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Entity ID is required');
    // Same fields as before, plus each leg's account name/code and the totals
    return this.journalsService.findOneDetailed(id, entityId);
  }

  @Post(':id/reverse')
  @ApiOperation({ summary: 'Reverse a posted journal (posts an equal and opposite entry)' })
  @ApiParam({ name: 'id', type: String })
  @ApiBody({ type: ReverseJournalDto })
  @ApiResponse({ status: 201, description: 'Reversal journal created and posting queued' })
  async reverse(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: ReverseJournalDto,
  ): Promise<Journal> {
    const groupId = getEffectiveGroupId(req) as string;
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Access denied!');
    return this.journalsService.reverse(id, entityId, groupId, dto);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a journal entry' })
  @ApiParam({ name: 'id', type: String })
  @ApiBody({ type: UpdateJournalDto })
  @ApiResponse({ status: 200, description: 'Journal updated' })
  async update(
    @Param('id') id: string,
    @Body() updateJournalDto: UpdateJournalDto,
    @Req() req: Request,
  ): Promise<Journal> {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Entity ID is required');
    return this.journalsService.update(id, updateJournalDto, entityId);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a journal entry' })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({ status: 204, description: 'Journal deleted' })
  async remove(@Param('id') id: string, @Req() req: Request): Promise<void> {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Entity ID is required');
    return await this.journalsService.remove(id, entityId);
  }

  @Post(':id/activate')
  @ApiOperation({ summary: 'Activate a draft journal (triggers posting)' })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({ status: 200, description: 'Journal activated and posting queued' })
  async activateDraftJournal(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<Journal> {
    const groupId = getEffectiveGroupId(req) as string;
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Access denied!');
    return this.journalsService.activateDraftJournal(id, entityId, groupId);
  }

  @Get('by-reference/:reference')
  @ApiOperation({ summary: 'Find journals by reference number' })
  @ApiParam({ name: 'reference', type: String })
  @ApiQuery({ name: 'entityId', required: false })
  async findByReference(
    @Param('reference') reference: string,
    @Query('entityId') entityId?: string,
  ): Promise<Journal[]> {
    return this.journalsService.findByReference(reference, entityId);
  }
}
