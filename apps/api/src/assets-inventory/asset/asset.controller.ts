import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AssetService } from './asset.service';
import { AssetPostingService } from './asset-posting.service';
import {
  BulkImportAssetsDto,
  CreateAssetDto,
  DepreciationSettingsDto,
  PostAssetDto,
  RunDepreciationDto,
  UpdateAssetDto,
} from './dto/asset.dto';
import { getEffectiveEntityId, getEffectiveGroupId } from '@/auth/utils/context.util';
import { Request } from 'express';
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
import { AuthGuard } from '@/auth/guards/auth.guard';

@ApiTags('Asset')
@Controller('asset')
@UseGuards(AuthGuard)
@ApiBearerAuth()
@ApiCookieAuth()
export class AssetController {
  constructor(
    private assetsService: AssetService,
    private posting: AssetPostingService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create a new asset' })
  @ApiBody({ type: CreateAssetDto })
  @ApiResponse({ status: 201, description: 'Asset created' })
  async create(@Body() createAssetDto: CreateAssetDto, @Req() req) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Entity ID is required to continue');
    const userId = req.user?.id as string;
    const groupId = getEffectiveGroupId(req) as string;
    // assignedId is employee id, serialNumber is auto-generated in service
    return this.assetsService.create(createAssetDto, entityId, userId, groupId);
  }

  // ── Depreciation (declared before the ':id' routes so they are not captured by them) ──

  @Get('depreciation/overview')
  @ApiOperation({ summary: 'Auto-post setting, posted months, and closed months still to post' })
  async depreciationOverview(@Req() req: Request) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Entity ID is required');
    return this.posting.getOverview(entityId);
  }

  @Post('depreciation/run')
  @ApiOperation({ summary: "Post one closed month's depreciation (one journal per entity per month)" })
  @ApiBody({ type: RunDepreciationDto })
  async runDepreciation(@Body() dto: RunDepreciationDto, @Req() req: Request) {
    const entityId = getEffectiveEntityId(req);
    const groupId = getEffectiveGroupId(req) as string;
    if (!entityId) throw new BadRequestException('Entity ID is required');
    return this.posting.runMonth(entityId, groupId, dto.year, dto.month, 'manual');
  }

  @Patch('depreciation/settings')
  @ApiOperation({ summary: 'Turn automatic monthly depreciation posting on or off' })
  @ApiBody({ type: DepreciationSettingsDto })
  async depreciationSettings(@Body() dto: DepreciationSettingsDto, @Req() req: Request) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Entity ID is required');
    return this.posting.setAutoPost(entityId, dto.autoPost);
  }

  @Post('bulk-import')
  @ApiOperation({ summary: 'Import many assets from a spreadsheet (retry-safe, per-row errors)' })
  @ApiBody({ type: BulkImportAssetsDto })
  async bulkImport(@Body() dto: BulkImportAssetsDto, @Req() req: Request) {
    const entityId = getEffectiveEntityId(req);
    const groupId = getEffectiveGroupId(req) as string;
    if (!entityId) throw new BadRequestException('Entity ID is required');
    return this.assetsService.bulkImport(dto, entityId, groupId);
  }

  @Post(':id/post')
  @ApiOperation({ summary: "Post an existing asset's purchase to the ledger" })
  @ApiParam({ name: 'id', type: String })
  @ApiBody({ type: PostAssetDto })
  async postAsset(@Param('id') id: string, @Body() dto: PostAssetDto, @Req() req: Request) {
    const entityId = getEffectiveEntityId(req);
    const groupId = getEffectiveGroupId(req) as string;
    if (!entityId) throw new BadRequestException('Entity ID is required');
    return this.posting.postExistingAsset(id, dto.paymentAccountId, entityId, groupId);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update asset' })
  @ApiParam({ name: 'id', type: String })
  @ApiBody({ type: UpdateAssetDto })
  @ApiResponse({ status: 200, description: 'Asset updated' })
  async update(
    @Param('id') id: string,
    @Body() updateAssetDto: UpdateAssetDto,
    @Req() req: Request,
  ) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Entity ID is required');
    return this.assetsService.update(id, updateAssetDto, entityId);
  }
  @Get()
  @ApiOperation({ summary: 'Get all assets' })
  @ApiQuery({ name: 'search', required: false, description: 'Name, serial number or category' })
  @ApiQuery({ name: 'categoryId', required: false, description: "Category id, or 'uncategorised'" })
  @ApiResponse({ status: 200, description: 'List of assets' })
  async findAll(
    @Req() req: Request,
    @Query('search') search?: string,
    @Query('categoryId') categoryId?: string,
  ) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Entity ID is required here');
    return this.assetsService.findAll(entityId, { search, categoryId });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get asset by id' })
  @ApiParam({ name: 'id', type: String })
  @ApiResponse({ status: 200, description: 'Asset found' })
  @ApiResponse({ status: 404, description: 'Asset not found' })
  async findOne(@Param('id') id: string, @Req() req: Request) {
    const entityId = getEffectiveEntityId(req);
    if (!entityId) throw new BadRequestException('Entity ID is required');
    return this.assetsService.findOne(id, entityId);
  }
}
