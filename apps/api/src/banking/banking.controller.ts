import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { SaveReconciliationDraftDto, CompleteReconciliationDto } from './dto/reconciliation.dto';
import {
  ApiTags,
  ApiOperation,
  ApiParam,
  ApiBody,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { BankingService } from './banking.service';
import { CreateBankAccountDto } from './dto/create-bank-account.dto';
import { UpdateBankAccountDto } from './dto/update-bank-account.dto';
import { BankAccountDto } from './dto/bank-account.dto';
import { getEffectiveEntityId, getEffectiveGroupId } from '@/auth/utils/context.util';
import { AuthGuard } from '@/auth/guards/auth.guard';
import { StatementPaymentsService } from './statement-payments.service';
import { StatementPaymentsDto } from './dto/statement-payments.dto';

@ApiTags('Banking')
@ApiBearerAuth()
@UseGuards(AuthGuard)
@Controller('banking')
export class BankingController {
  constructor(
    private readonly bankingService: BankingService,
    private readonly statementPayments: StatementPaymentsService,
  ) {}

  @Get('open-documents')
  @ApiOperation({ summary: 'Unpaid invoices or bills that a bank statement line can be matched to' })
  async openDocuments(
    @Req() req: any,
    @Query('kind') kind: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
  ) {
    if (kind !== 'invoice' && kind !== 'bill') throw new BadRequestException('kind must be invoice or bill');
    const entityId = getEffectiveEntityId(req) as string;
    const data = await this.statementPayments.openDocuments(entityId, kind, search ?? '', Number(limit) || 50);
    return { data, message: 'Open documents retrieved', statusCode: 200 };
  }

  @Post('statement-payments')
  @ApiOperation({ summary: 'Record bank statement lines as payments against invoices or bills (idempotent per import)' })
  async recordStatementPayments(@Body() dto: StatementPaymentsDto, @Req() req: any) {
    const entityId = getEffectiveEntityId(req) as string;
    const groupId = getEffectiveGroupId(req) as string;
    const data = await this.statementPayments.record(dto, entityId, groupId, req.user?.id as string | undefined);
    return { data, message: 'Statement payments recorded', statusCode: 201 };
  }

  @Post('accounts')
  @ApiOperation({
    summary: 'Create a new bank account',
    description:
      'Create a new bank account and auto-link to Cash and Cash Equivalents account',
  })
  @ApiBody({ type: CreateBankAccountDto })
  @ApiResponse({ status: 201, type: BankAccountDto })
  async createBankAccount(
    @Body() createBankAccountDto: CreateBankAccountDto,
    @Req() req: any,
  ) {
    const effectiveEntityId = getEffectiveEntityId(req);
    const groupId = getEffectiveGroupId(req) as string;
    return this.bankingService.createBankAccount(
      createBankAccountDto,
      effectiveEntityId,
      groupId,
    );
  }

  @Get('/accounts')
  @ApiOperation({
    summary: 'Get all bank accounts',
    description: 'Retrieve paginated list of bank accounts for the entity',
  })
  @ApiResponse({ status: 200, type: BankAccountDto, isArray: true })
  async getBankAccounts(
    @Query('page') page: number = 1,
    @Query('pageSize') pageSize: number = 10,
@Req() req: any,) {
    const effectiveEntityId = getEffectiveEntityId(req);
    return this.bankingService.getBankAccounts(
      effectiveEntityId,
      page,
      pageSize,
    );
  }

  @Get('/accounts/:id')
  @ApiOperation({
    summary: 'Get bank account details',
    description: 'Retrieve full details of a specific bank account',
  })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiResponse({ status: 200, type: BankAccountDto })
  async getBankAccountById(
    @Param('id') id: string,
@Req() req: any,) {
        const effectiveEntityId = getEffectiveEntityId(req);

    return this.bankingService.getBankAccountById(id, effectiveEntityId);
  }

  @Patch('/accounts/:id')
  @ApiOperation({
    summary: 'Update bank account',
    description: 'Update bank account details',
  })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiBody({ type: UpdateBankAccountDto })
  @ApiResponse({ status: 200, type: BankAccountDto })
  async updateBankAccount(
    @Param('id') id: string,
    @Body() updateBankAccountDto: UpdateBankAccountDto,
@Req() req: any,) {
        const effectiveEntityId = getEffectiveEntityId(req);

    return this.bankingService.updateBankAccount(
      id,
      updateBankAccountDto,
      effectiveEntityId,
    );
  }

  @Delete('/accounts/:id')
  @ApiOperation({
    summary: 'Delete bank account',
    description: 'Delete a bank account (cannot have transactions)',
  })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiResponse({ status: 200 })
  async deleteBankAccount(
    @Param('id') id: string,
@Req() req: any,) {
        const effectiveEntityId = getEffectiveEntityId(req);

    return this.bankingService.deleteBankAccount(id, effectiveEntityId);
  }

  @Post('/accounts/:id/transactions')
  @ApiOperation({
    summary: 'Add transaction to bank account',
    description: 'Record a new transaction for a bank account',
  })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        date: { type: 'string', format: 'date-time' },
        description: { type: 'string' },
        category: { type: 'string' },
        amount: { type: 'number' },
        type: { enum: ['credit', 'debit'] },
        reference: { type: 'string' },
        payee: { type: 'string', description: 'Payee or payor name' },
        method: { type: 'string', description: 'Payment method (ACH, Wire, Check, Card, Transfer, Other)' },
        metadata: { type: 'object' },
      },
      required: ['date', 'description', 'amount', 'type'],
    },
  })
  @ApiResponse({ status: 201 })
  async addTransaction(
    @Param('id') id: string,
    @Body()
    transactionData: {
      date: Date;
      description: string;
      category?: string;
      amount: number;
      type: 'credit' | 'debit';
      reference?: string;
      payee?: string;
      method?: string;
      metadata?: any;
      offsetAccountId?: string;
    },
@Req() req: any,) {
        const effectiveEntityId = getEffectiveEntityId(req);

    const groupId = getEffectiveGroupId(req) as string;
    return this.bankingService.addTransaction(id, transactionData, effectiveEntityId, groupId);
  }

  @Get('/accounts/:id/transactions')
  @ApiOperation({
    summary: 'Get bank account transactions',
    description: 'Retrieve paginated list of transactions for a bank account',
  })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiResponse({ status: 200, isArray: true })
  async getTransactions(
    @Param('id') id: string,
    @Query('page') page: number = 1,
    @Query('pageSize') pageSize: number = 20,
    @Req() req: any,
  ) {
    const effectiveEntityId = getEffectiveEntityId(req);
    return this.bankingService.getTransactions(id, effectiveEntityId, page, pageSize);
  }

  // ─── Reconciliation ────────────────────────────────────────────────────────

  @Get('/accounts/:id/book-transactions')
  @ApiOperation({ summary: 'Fetch uncleared book transactions for a date range (re-fetched on date change)' })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiResponse({ status: 200 })
  async getBookTransactions(
    @Param('id') id: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('reconcileId') reconcileId?: string,
    @Req() req?: any,
  ) {
    const entityId = getEffectiveEntityId(req) as string;
    return this.bankingService.getBookTransactions(id, entityId, startDate, endDate, reconcileId);
  }

  @Get('/accounts/:id/reconciliations')
  @ApiOperation({ summary: 'List all reconciliations (draft + completed) for a bank account, paginated' })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiResponse({ status: 200 })
  async listReconciliations(
    @Param('id') id: string,
    @Query('page') page = 1,
    @Query('pageSize') pageSize = 20,
    @Req() req: any,
  ) {
    const entityId = getEffectiveEntityId(req) as string;
    return this.bankingService.listReconciliations(id, entityId, +page, +pageSize);
  }

  @Get('/accounts/:id/reconciliations/active')
  @ApiOperation({ summary: 'Returns draftId of the most recent DRAFT reconciliation, or null' })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiResponse({ status: 200 })
  async getActiveReconciliation(@Param('id') id: string, @Req() req: any) {
    const entityId = getEffectiveEntityId(req) as string;
    return this.bankingService.getActiveReconciliation(id, entityId);
  }

  @Get('/accounts/:id/reconciliations/:reconcileId')
  @ApiOperation({ summary: 'Load a specific reconciliation by ID (returns empty state if not yet created)' })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiParam({ name: 'reconcileId', type: 'string' })
  @ApiResponse({ status: 200 })
  async getReconciliationById(
    @Param('id') id: string,
    @Param('reconcileId') reconcileId: string,
    @Req() req: any,
  ) {
    const entityId = getEffectiveEntityId(req) as string;
    return this.bankingService.getReconciliationById(id, reconcileId, entityId);
  }

  @Put('/accounts/:id/reconciliations/:reconcileId')
  @ApiOperation({ summary: 'Save (upsert) reconciliation draft by ID — sends full state each time' })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiParam({ name: 'reconcileId', type: 'string' })
  @ApiResponse({ status: 200 })
  async saveDraft(
    @Param('id') id: string,
    @Param('reconcileId') reconcileId: string,
    @Body() dto: SaveReconciliationDraftDto,
    @Req() req: any,
  ) {
    const entityId = getEffectiveEntityId(req) as string;
    const groupId = getEffectiveGroupId(req) as string;
    const userId = req.user?.id as string;
    return this.bankingService.saveDraft(id, reconcileId, entityId, groupId, userId, dto);
  }

  @Post('/accounts/:id/reconciliations/:reconcileId/complete')
  @ApiOperation({ summary: 'Complete (finalise) a reconciliation by ID — locks it and marks book transactions as cleared' })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiParam({ name: 'reconcileId', type: 'string' })
  @ApiResponse({ status: 201 })
  async completeReconciliation(
    @Param('id') id: string,
    @Param('reconcileId') reconcileId: string,
    @Body() dto: CompleteReconciliationDto,
    @Req() req: any,
  ) {
    const entityId = getEffectiveEntityId(req) as string;
    const groupId = getEffectiveGroupId(req) as string;
    const userId = req.user?.id as string;
    return this.bankingService.completeReconciliation(id, reconcileId, entityId, groupId, userId, dto);
  }

  @Post('/accounts/:id/reconciliations/import')
  @ApiOperation({ summary: 'Parse a CSV bank statement file and return transactions (not saved yet)' })
  @ApiParam({ name: 'id', type: 'string' })
  @ApiResponse({ status: 201 })
  @UseInterceptors(FileInterceptor('file'))
  async importStatement(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() req: any,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');
    const entityId = getEffectiveEntityId(req) as string;
    await this.bankingService.validateBankAccountAccess(id, entityId);
    return { message: 'Use client-side import' };
  }
}
