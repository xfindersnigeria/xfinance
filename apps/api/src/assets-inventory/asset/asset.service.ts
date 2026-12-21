import { PrismaService } from '@/prisma/prisma.service';
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { BulkImportAssetsDto, CreateAssetDto, UpdateAssetDto } from './dto/asset.dto';
import { BulkRowError, importRowId, parseImportDate, rowKeyOf } from '@/lib/bulk-import.util';
import { createId } from '@paralleldrive/cuid2';
import { depreciateForYear } from './depreciation.util';
import { EntityFiscalYear, getEntityFiscalYear } from './asset-fiscal-year';
import { AssetPostingService } from './asset-posting.service';

type AssetWithCategory = Awaited<ReturnType<AssetService['loadAssets']>>[number];

@Injectable()
export class AssetService {
  constructor(
    private prisma: PrismaService,
    private posting: AssetPostingService,
  ) {}

  private rethrow(error: unknown): never {
    if (error instanceof HttpException) throw error;
    throw new HttpException(
      error instanceof Error ? error.message : String(error),
      HttpStatus.INTERNAL_SERVER_ERROR,
    );
  }

  private async getCategory(categoryId: string, entityId: string) {
    const category = await this.prisma.assetCategory.findFirst({
      where: { id: categoryId, entityId },
    });
    if (!category) throw new HttpException('Asset category not found', HttpStatus.BAD_REQUEST);
    return category;
  }

  /**
   * The carried-over accumulated depreciation only means something for an
   * asset bought before the current fiscal year, and can't exceed its cost.
   * Returns the columns to persist; `asOf` pins it to this fiscal year's start
   * so later years roll it forward by one charge each.
   */
  private openingAccumFields(
    value: number | null | undefined,
    purchaseDate: Date,
    purchaseCost: number,
    fy: EntityFiscalYear,
  ) {
    if (value == null || purchaseDate >= fy.start) {
      return { openingAccumulatedDepreciation: null, openingAccumAsOf: null };
    }
    if (value > purchaseCost) {
      throw new HttpException(
        'Opening accumulated depreciation cannot exceed the purchase cost',
        HttpStatus.BAD_REQUEST,
      );
    }
    return { openingAccumulatedDepreciation: value, openingAccumAsOf: fy.start };
  }

  /** Depreciation position of an asset for the current fiscal year. */
  private valuate(
    asset: {
      purchaseCost: number;
      purchaseDate: Date;
      openingAccumulatedDepreciation: number | null;
      openingAccumAsOf: Date | null;
    },
    ratePercent: number | null,
    fy: EntityFiscalYear,
  ) {
    const result = depreciateForYear({ ...asset, ratePercent }, fy, fy.yearEnd, fy.asOf);
    // Bought after this fiscal year ends — nothing charged yet
    return (
      result ?? {
        isAddition: false,
        openingAccum: 0,
        chargeForYear: 0,
        totalAccum: 0,
        netBookValue: asset.purchaseCost,
        fullyDepreciated: false,
      }
    );
  }

  async create(dto: CreateAssetDto, entityId: string, userId: string, groupId: string) {
    try {
      const [category, fy] = await Promise.all([
        this.getCategory(dto.categoryId, entityId),
        getEntityFiscalYear(this.prisma, entityId),
      ]);

      const purchaseDate = new Date(dto.purchaseDate);
      const opening = this.openingAccumFields(
        dto.openingAccumulatedDepreciation,
        purchaseDate,
        dto.purchaseCost,
        fy,
      );
      const status = dto.status ?? (dto.activeAsset === false ? 'in_storage' : 'in_use');
      const { netBookValue } = this.valuate(
        { purchaseCost: dto.purchaseCost, purchaseDate, ...opening },
        category.depreciationRate,
        fy,
      );

      const autoPost = dto.autoPost === true;
      if (autoPost && !dto.paymentAccountId) {
        throw new HttpException(
          'Choose the account the asset was paid from to post it to the ledger',
          HttpStatus.BAD_REQUEST,
        );
      }

      // Asset + (optional) ledger posting commit together, or not at all
      return await this.prisma.$transaction(async (tx) => {
        const asset = await tx.asset.create({
        data: {
          name: dto.name,
          type: category.name,
          categoryId: category.id,
          departmentId: dto.departmentId || undefined,
          assignedId: dto.assignedId || undefined,
          description: dto.description ?? '',
          purchaseDate,
          purchaseCost: dto.purchaseCost,
          // Snapshot only — the API always recomputes current value on read
          currentValue: netBookValue,
          expiryDate: dto.expiryDate ? new Date(dto.expiryDate) : undefined,
          trackDepreciation: true,
          depreciationMethod: 'Straight Line',
          years: 0,
          salvageValue: 0,
          ...opening,
          activeAsset: status === 'in_use',
          status,
          serialNumber: `ASSET${Date.now()}${Math.floor(Math.random() * 1000)}`,
          entityId,
          groupId,
        },
        });
        if (!autoPost) return asset;
        await this.posting.postPurchase(tx, asset, dto.paymentAccountId!, entityId, groupId);
        return tx.asset.findUniqueOrThrow({ where: { id: asset.id } });
      });
    } catch (error) {
      this.rethrow(error);
    }
  }

  /**
   * Bulk import from a spreadsheet. Every row is validated up front - a bad row is
   * reported back and never aborts the batch. Retry-safe without a migration: row ids
   * are derived from the client's importId + the row key, so re-sending an import
   * skips rows that were already written (and never posts them twice).
   */
  async bulkImport(dto: BulkImportAssetsDto, entityId: string, groupId: string) {
    try {
      if (!dto.items?.length) throw new HttpException('No assets provided', HttpStatus.BAD_REQUEST);
      if (dto.items.length > 1000) {
        throw new HttpException('Import at most 1,000 assets at a time', HttpStatus.BAD_REQUEST);
      }
      if (dto.autoPost && !dto.paymentAccountId) {
        throw new HttpException(
          'Choose the account the assets were paid from to post them to the ledger',
          HttpStatus.BAD_REQUEST,
        );
      }

      const [categories, fy] = await Promise.all([
        this.prisma.assetCategory.findMany({ where: { entityId } }),
        getEntityFiscalYear(this.prisma, entityId),
      ]);
      const byName = new Map(categories.map((c) => [c.name.trim().toLowerCase(), c]));

      const importId = dto.importId || createId();
      const errors: BulkRowError[] = [];
      const valid: { id: string; rowKey: string; data: any; categoryId: string | null }[] = [];
      const seen = new Set<string>();

      dto.items.forEach((item, index) => {
        const rowKey = rowKeyOf(item ?? {}, index);
        const fail = (message: string) => errors.push({ row: rowKey, message });
        if (!item) return fail('Empty row');
        if (seen.has(rowKey)) return fail('Duplicate row key in this request');
        seen.add(rowKey);

        const name = String(item.name ?? '').trim();
        if (!name) return fail('Asset name is required');
        const purchaseDate = parseImportDate(item.purchaseDate);
        if (!purchaseDate) return fail(`Invalid purchase date "${item.purchaseDate ?? ''}" - use YYYY-MM-DD`);
        const cost = Math.round(Number(item.purchaseCost));
        if (!Number.isFinite(cost) || cost <= 0) return fail('Purchase cost must be greater than zero');

        const categoryName = String(item.category ?? '').trim();
        const category = categoryName ? byName.get(categoryName.toLowerCase()) : undefined;
        if (categoryName && !category) {
          return fail(`Unknown category "${categoryName}" - add it under Asset Categories or fix the name`);
        }
        if (dto.autoPost && !category) return fail('A category is needed to post this asset to the ledger');
        if (dto.autoPost && !category!.costAccountId) {
          return fail(`Category "${category!.name}" has no asset account to post to`);
        }

        let opening: ReturnType<AssetService['openingAccumFields']>;
        try {
          const raw =
            item.openingAccumulatedDepreciation === undefined || (item.openingAccumulatedDepreciation as any) === ''
              ? null
              : Math.round(Number(item.openingAccumulatedDepreciation));
          if (raw !== null && (!Number.isFinite(raw) || raw < 0)) return fail('Opening accumulated depreciation is not valid');
          opening = this.openingAccumFields(raw, purchaseDate, cost, fy);
        } catch (e) {
          return fail(e instanceof Error ? e.message : 'Invalid opening accumulated depreciation');
        }

        const id = importRowId('bast', importId, rowKey);
        const { netBookValue } = this.valuate(
          { purchaseCost: cost, purchaseDate, ...opening },
          category?.depreciationRate ?? null,
          fy,
        );
        valid.push({
          id,
          rowKey,
          categoryId: category?.id ?? null,
          data: {
            id,
            name,
            type: category?.name ?? 'Uncategorised',
            categoryId: category?.id ?? null,
            description: '',
            purchaseDate,
            purchaseCost: cost,
            currentValue: netBookValue,
            trackDepreciation: true,
            depreciationMethod: 'Straight Line',
            years: 0,
            salvageValue: 0,
            ...opening,
            activeAsset: true,
            status: 'in_use',
            // Deterministic, so a retried import does not mint a different serial
            serialNumber: `AST-${importId.slice(-6).toUpperCase()}-${rowKey}`,
            entityId,
            groupId,
          },
        });
      });

      const existing = new Set(
        (
          await this.prisma.asset.findMany({
            where: { id: { in: valid.map((v) => v.id) }, entityId },
            select: { id: true },
          })
        ).map((a) => a.id),
      );
      const fresh = valid.filter((v) => !existing.has(v.id));
      if (fresh.length) {
        await this.prisma.asset.createMany({ data: fresh.map((v) => v.data), skipDuplicates: true });
      }

      // Posting is per asset (its own transaction): one failure never undoes the others.
      // Assets already posted by an earlier attempt are skipped. This covers a retry that
      // re-sends rows which were created but not posted.
      let posted = 0;
      const notPosted: BulkRowError[] = [];
      if (dto.autoPost) {
        for (const v of valid) {
          try {
            const didPost = await this.prisma.$transaction(async (tx) => {
              const asset = await tx.asset.findFirst({ where: { id: v.id, entityId } });
              if (!asset || asset.journalId) return false;
              await this.posting.postPurchase(tx, asset, dto.paymentAccountId!, entityId, groupId);
              return true;
            });
            if (didPost) posted++;
          } catch (e) {
            notPosted.push({
              row: v.rowKey,
              message: `Imported but not posted to the ledger: ${e instanceof Error ? e.message : String(e)}`,
            });
          }
        }
      }

      return {
        importId,
        imported: fresh.length,
        alreadyImported: existing.size,
        posted,
        failed: errors,
        notPosted,
        importedKeys: valid.map((v) => v.rowKey),
        message: errors.length
          ? `${fresh.length} asset(s) imported, ${errors.length} row(s) need fixing`
          : `${fresh.length} asset(s) imported`,
      };
    } catch (error) {
      this.rethrow(error);
    }
  }

  private loadAssets(entityId: string, filters: { search?: string; categoryId?: string } = {}) {
    const search = filters.search?.trim();
    return this.prisma.asset.findMany({
      where: {
        entityId,
        ...(filters.categoryId === 'uncategorised'
          ? { categoryId: null }
          : filters.categoryId
            ? { categoryId: filters.categoryId }
            : {}),
        ...(search
          ? {
              OR: [
                { name: { contains: search, mode: 'insensitive' as const } },
                { serialNumber: { contains: search, mode: 'insensitive' as const } },
                { category: { name: { contains: search, mode: 'insensitive' as const } } },
              ],
            }
          : {}),
      },
      include: { category: { select: { id: true, name: true, depreciationRate: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  private withValuation(asset: AssetWithCategory, fy: EntityFiscalYear) {
    const v = this.valuate(asset, asset.category?.depreciationRate ?? null, fy);
    return {
      ...asset,
      currentValue: v.netBookValue,
      accumulatedDepreciation: v.totalAccum,
      depreciationForYear: v.chargeForYear,
      fullyDepreciated: v.fullyDepreciated,
    };
  }

  async findAll(entityId: string, filters: { search?: string; categoryId?: string } = {}) {
    try {
      const isFiltered = !!(filters.search?.trim() || filters.categoryId);
      const [fy, all, filtered] = await Promise.all([
        getEntityFiscalYear(this.prisma, entityId),
        this.loadAssets(entityId),
        isFiltered ? this.loadAssets(entityId, filters) : Promise.resolve(null),
      ]);

      const valued = all.map((a) => this.withValuation(a, fy));
      const summary = {
        total: valued.length,
        inUse: valued.filter((a) => a.status === 'in_use').length,
        inStorage: valued.filter((a) => a.status === 'in_storage').length,
        totalCost: valued.reduce((s, a) => s + a.purchaseCost, 0),
        totalCurrentValue: valued.reduce((s, a) => s + a.currentValue, 0),
        // Net book value of assets that are actually being depreciated
        depreciableValue: valued
          .filter((a) => a.categoryId)
          .reduce((s, a) => s + a.currentValue, 0),
        uncategorised: valued.filter((a) => !a.categoryId).length,
        fullyDepreciated: valued.filter((a) => a.fullyDepreciated).length,
        fiscalYear: { start: fy.start, end: fy.end },
      };

      const assets = filtered ? filtered.map((a) => this.withValuation(a, fy)) : valued;
      return { success: true, data: { summary, assets } };
    } catch (error) {
      console.error('Asset overview failed:', error);
      this.rethrow(error);
    }
  }

  async update(id: string, dto: UpdateAssetDto, entityId: string) {
    try {
      const existing = await this.prisma.asset.findFirst({ where: { id, entityId } });
      if (!existing) throw new HttpException('Asset not found', HttpStatus.NOT_FOUND);

      // A posted asset's cost/category/date are fixed by its journal
      if (
        existing.journalId &&
        ((dto.purchaseCost !== undefined && dto.purchaseCost !== existing.purchaseCost) ||
          (dto.categoryId !== undefined && dto.categoryId !== existing.categoryId) ||
          (dto.purchaseDate !== undefined &&
            new Date(dto.purchaseDate).getTime() !== existing.purchaseDate.getTime()))
      ) {
        throw new HttpException(
          'This asset has been posted to the ledger, so its cost, category and purchase date cannot be changed. Reverse its journal first (Accounts → Manual Journal).',
          HttpStatus.BAD_REQUEST,
        );
      }

      const fy = await getEntityFiscalYear(this.prisma, entityId);
      const categoryId = dto.categoryId ?? existing.categoryId;
      const category = categoryId ? await this.getCategory(categoryId, entityId) : null;

      const purchaseDate = dto.purchaseDate ? new Date(dto.purchaseDate) : existing.purchaseDate;
      const purchaseCost = dto.purchaseCost ?? existing.purchaseCost;

      // Re-pin the carried-over figure only when it was actually changed, so
      // an untouched value keeps rolling forward from its original year.
      let opening: {
        openingAccumulatedDepreciation: number | null;
        openingAccumAsOf: Date | null;
      } = {
        openingAccumulatedDepreciation: existing.openingAccumulatedDepreciation,
        openingAccumAsOf: existing.openingAccumAsOf,
      };
      if (
        dto.openingAccumulatedDepreciation !== undefined &&
        dto.openingAccumulatedDepreciation !== existing.openingAccumulatedDepreciation
      ) {
        opening = this.openingAccumFields(dto.openingAccumulatedDepreciation, purchaseDate, purchaseCost, fy);
      } else if (purchaseDate >= fy.start) {
        opening = { openingAccumulatedDepreciation: null, openingAccumAsOf: null };
      } else if (opening.openingAccumulatedDepreciation != null && opening.openingAccumulatedDepreciation > purchaseCost) {
        throw new HttpException(
          'Opening accumulated depreciation cannot exceed the purchase cost',
          HttpStatus.BAD_REQUEST,
        );
      }

      const status =
        dto.status ??
        (dto.activeAsset !== undefined ? (dto.activeAsset ? 'in_use' : 'in_storage') : existing.status);
      const { netBookValue } = this.valuate(
        { purchaseCost, purchaseDate, ...opening },
        category?.depreciationRate ?? null,
        fy,
      );

      return await this.prisma.asset.update({
        where: { id },
        data: {
          name: dto.name,
          ...(category ? { categoryId: category.id, type: category.name, trackDepreciation: true } : {}),
          departmentId: dto.departmentId,
          assignedId: dto.assignedId,
          description: dto.description,
          expiryDate: dto.expiryDate ? new Date(dto.expiryDate) : undefined,
          purchaseDate,
          purchaseCost,
          currentValue: netBookValue,
          ...opening,
          status,
          activeAsset: status === 'in_use',
        },
      });
    } catch (error) {
      this.rethrow(error);
    }
  }

  async findOne(id: string, entityId: string) {
    try {
      const [asset, fy] = await Promise.all([
        this.prisma.asset.findFirst({
          where: { id, entityId },
          include: { category: { select: { id: true, name: true, depreciationRate: true } } },
        }),
        getEntityFiscalYear(this.prisma, entityId),
      ]);
      if (!asset) throw new HttpException('Asset not found', HttpStatus.NOT_FOUND);
      return this.withValuation(asset, fy);
    } catch (error) {
      this.rethrow(error);
    }
  }

  async remove(id: string, entityId: string) {
    try {
      const asset = await this.prisma.asset.findFirst({ where: { id, entityId } });
      if (!asset) throw new HttpException('Asset not found', HttpStatus.NOT_FOUND);
      if (asset.journalId) {
        throw new HttpException(
          'This asset has been posted to the ledger. Reverse its journal first (Accounts → Manual Journal), then delete it.',
          HttpStatus.BAD_REQUEST,
        );
      }
      await this.prisma.asset.delete({ where: { id } });
      return { success: true };
    } catch (error) {
      this.rethrow(error);
    }
  }
}
