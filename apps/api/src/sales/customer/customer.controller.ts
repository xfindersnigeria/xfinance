import {
  Body,
  Controller,
  Get,
  Post,
  Patch,
  Req,
  UnauthorizedException,
  UseGuards,
  Param,
  Delete,
  Query,
  Res,
  BadRequestException,
} from '@nestjs/common';
import type { Response } from 'express';
import { CustomerService } from './customer.service';
import { DocumentEmailService } from '@/email/document-email.service';
import { AuthGuard } from '@/auth/guards/auth.guard';
import { CreateCustomerDto, UpdateCustomerDto } from './dto/customer.dto';
import { getEffectiveEntityId, getEffectiveGroupId } from '@/auth/utils/context.util';
import {
  ApiTags,
  ApiBearerAuth,
  ApiCookieAuth,
  ApiOperation,
  ApiOkResponse,
  ApiUnauthorizedResponse,
  ApiBody,
} from '@nestjs/swagger';
import {
  ApiParam,
  ApiNotFoundResponse,
  ApiForbiddenResponse,
} from '@nestjs/swagger';

@ApiTags('Customers')
@Controller('sales/customers')
export class CustomerController {
  constructor(
    private readonly customerService: CustomerService,
    private readonly documentEmail: DocumentEmailService,
  ) {}

  /** from/to are YYYY-MM-DD; default is the current month. `to` covers the whole day. */
  private statementRange(from?: string, to?: string): { start: Date; end: Date } {
    const now = new Date();
    const start = from ? new Date(`${from}T00:00:00.000Z`) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const end = to ? new Date(`${to}T23:59:59.999Z`) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59, 999));
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new BadRequestException('Dates must be YYYY-MM-DD');
    if (start > end) throw new BadRequestException('The start date is after the end date');
    return { start, end };
  }

  @Get(':customerId/statement')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Customer statement: invoices and payments in a date range, with running balance' })
  @ApiCookieAuth('cookieAuth')
  async getStatement(
    @Req() req,
    @Param('customerId') customerId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new UnauthorizedException('Access denied!');
    const { start, end } = this.statementRange(from, to);
    const { customer, ctx, statement } = await this.documentEmail.customerStatement(customerId, entityId, start, end);
    const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
    let running = statement.opening;
    const rows = statement.rows.map((r) => {
      running = r2(running + r.charge - r.payment);
      return { date: r.date, description: r.description, type: r.type, details: r.details, charge: r2(r.charge), payment: r2(r.payment), balance: running };
    });
    return {
      data: {
        customer,
        entity: { name: ctx.name, email: ctx.email, phone: ctx.phone, address: ctx.address, logoUrl: ctx.logoUrl },
        currency: ctx.currency,
        from: start.toISOString().slice(0, 10),
        to: end.toISOString().slice(0, 10),
        opening: r2(statement.opening),
        charges: r2(statement.charges),
        payments: r2(statement.payments),
        closing: r2(statement.closing),
        rows,
        outstanding: statement.outstanding.map((o) => ({ ...o, balance: r2(o.balance) })),
      },
      message: 'Statement retrieved',
      statusCode: 200,
    };
  }

  @Get(':customerId/statement/pdf')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Customer statement as a PDF (same layout as the emailed statement)' })
  @ApiCookieAuth('cookieAuth')
  async getStatementPdf(
    @Req() req,
    @Res() res: Response,
    @Param('customerId') customerId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new UnauthorizedException('Access denied!');
    const { start, end } = this.statementRange(from, to);
    const { customer, ctx, statement } = await this.documentEmail.customerStatement(customerId, entityId, start, end);
    const pdf = await this.documentEmail.renderStatementPdf(customer, ctx, start, end, statement);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=statement-${customer.name.replace(/[^a-z0-9]+/gi, '-')}.pdf`);
    res.send(pdf);
  }

  @Post()
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Create a customer for the current entity' })
  @ApiCookieAuth('cookieAuth')
  @ApiBody({ type: CreateCustomerDto })
  @ApiUnauthorizedResponse({ description: 'Access denied' })
  async createCustomer(@Body() body: CreateCustomerDto, @Req() req) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new UnauthorizedException('Access denied!');
    const groupId = getEffectiveGroupId(req) as string;
    return this.customerService.createCustomer(body, entityId, groupId);
  }

  @Get()
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Get all customers for the current entity' })
  @ApiBearerAuth('jwt')
  @ApiCookieAuth('cookieAuth')
  @ApiOkResponse({ description: 'Customers list with totals' })
  @ApiUnauthorizedResponse({ description: 'Access denied' })
  async getCustomersByEntity(@Req() req) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new UnauthorizedException('Access denied!');
    return this.customerService.getAllCustomer(entityId);
  }

  @Get(':customerId')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Get a customer by ID with their invoices' })
  @ApiParam({ name: 'customerId', description: 'Customer ID', type: 'string' })
  @ApiBearerAuth('jwt')
  @ApiCookieAuth('cookieAuth')
  @ApiOkResponse({ description: 'Customer with invoices' })
  @ApiUnauthorizedResponse({ description: 'Access denied' })
  @ApiNotFoundResponse({ description: 'Customer not found' })
  @ApiForbiddenResponse({
    description: 'You do not have permission to access this customer',
  })
  async getCustomer(@Req() req, @Param('customerId') customerId: string) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new UnauthorizedException('Access denied!');
    return this.customerService.getCustomerById(customerId, entityId);
  }

  @Patch(':customerId')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Update a customer' })
  @ApiParam({ name: 'customerId', description: 'Customer ID', type: 'string' })
  @ApiBody({ type: UpdateCustomerDto })
  @ApiBearerAuth('jwt')
  @ApiCookieAuth('cookieAuth')
  @ApiOkResponse({ description: 'Customer updated successfully' })
  @ApiUnauthorizedResponse({ description: 'Access denied' })
  @ApiNotFoundResponse({ description: 'Customer not found' })
  @ApiForbiddenResponse({
    description: 'You do not have permission to update this customer',
  })
  async updateCustomer(
    @Req() req,
    @Param('customerId') customerId: string,
    @Body() body: UpdateCustomerDto,
  ) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new UnauthorizedException('Access denied!');
    return this.customerService.updateCustomer(body, customerId, entityId);
  }

  @Delete(':customerId')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Delete a customer and their invoices' })
  @ApiParam({ name: 'customerId', description: 'Customer ID', type: 'string' })
  @ApiBearerAuth('jwt')
  @ApiCookieAuth('cookieAuth')
  @ApiOkResponse({ description: 'Customer deleted successfully' })
  @ApiUnauthorizedResponse({ description: 'Access denied' })
  @ApiNotFoundResponse({ description: 'Customer not found' })
  @ApiForbiddenResponse({
    description: 'You do not have permission to delete this customer',
  })
  async removeCustomer(@Req() req, @Param('customerId') customerId: string) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new UnauthorizedException('Access denied!');
    return this.customerService.deleteCustomer(customerId, entityId);
  }
}
