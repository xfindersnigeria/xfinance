import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsInt,
  Min,
  IsBoolean,
  IsDateString,
  IsIn,
  IsArray,
} from 'class-validator';

export class CreateAssetDto {
  @ApiProperty({ example: 'Toyota Hilux 2024', description: 'Name of the asset' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ example: 'clx...', description: 'Asset category id — drives the depreciation rate' })
  @IsString()
  @IsNotEmpty()
  categoryId: string;

  @ApiPropertyOptional({ example: 'in_use', enum: ['in_use', 'in_storage'] })
  @IsIn(['in_use', 'in_storage'])
  @IsOptional()
  status?: 'in_use' | 'in_storage';

  @ApiProperty({ example: '2024-03-25', description: 'Purchase date of the asset' })
  @IsDateString()
  purchaseDate: string;

  @ApiProperty({ example: 15000000, description: 'Purchase cost of the asset' })
  @IsInt()
  @Min(0)
  purchaseCost: number;

  @ApiPropertyOptional({
    example: 7200000,
    description:
      'Accumulated depreciation from previous books as at the start of the current fiscal year. ' +
      'Only applies to assets bought before the current fiscal year; otherwise computed from purchase date.',
  })
  @IsInt()
  @Min(0)
  @IsOptional()
  openingAccumulatedDepreciation?: number | null;

  // ── Optional legacy fields (kept so existing API callers keep working) ──

  @ApiPropertyOptional({ description: 'Department id' })
  @IsString()
  @IsOptional()
  departmentId?: string;

  @ApiPropertyOptional({ description: 'Employee id assigned to asset' })
  @IsString()
  @IsOptional()
  assignedId?: string;

  @ApiPropertyOptional({ example: 'Short note..' })
  @IsString()
  @IsOptional()
  description?: string;

  @ApiPropertyOptional({ example: '2025-03-25', description: 'Warranty expiry date' })
  @IsDateString()
  @IsOptional()
  expiryDate?: string;

  @ApiPropertyOptional({ description: 'Deprecated — use status' })
  @IsBoolean()
  @IsOptional()
  activeAsset?: boolean;

  @ApiPropertyOptional({
    description:
      "Post the purchase to the ledger when the asset is created (Dr the category's asset account, Cr paymentAccountId)",
  })
  @IsBoolean()
  @IsOptional()
  autoPost?: boolean;

  @ApiPropertyOptional({
    description:
      'Account credited by the purchase, e.g. the bank account it was paid from (required with autoPost)',
  })
  @IsString()
  @IsOptional()
  paymentAccountId?: string;
}

export class UpdateAssetDto extends PartialType(CreateAssetDto) {}

export class BulkAssetItemDto {
  @ApiPropertyOptional({ description: 'Stable row key (the spreadsheet row number) used for retry-safe ids and error reporting' })
  @IsOptional()
  @IsString()
  key?: string;

  @ApiProperty({ example: 'Toyota Hilux 2024' })
  @IsString()
  name: string;

  @ApiPropertyOptional({ example: 'Motor vehicle', description: 'Category name; blank leaves the asset uncategorised' })
  @IsOptional()
  @IsString()
  category?: string;

  @ApiProperty({ example: '2024-03-25' })
  @IsString()
  purchaseDate: string;

  @ApiProperty({ example: 15000000 })
  purchaseCost: number;

  @ApiPropertyOptional({ description: 'Depreciation already charged in previous books (only for assets bought before this fiscal year)' })
  @IsOptional()
  openingAccumulatedDepreciation?: number;
}

export class BulkImportAssetsDto {
  @ApiPropertyOptional({ description: 'Client-generated id for this import; re-sending it never duplicates rows' })
  @IsOptional()
  @IsString()
  importId?: string;

  @ApiPropertyOptional({ description: "Post each imported asset's purchase to the ledger (needs paymentAccountId and a category asset account)" })
  @IsOptional()
  @IsBoolean()
  autoPost?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  paymentAccountId?: string;

  @ApiProperty({ type: [BulkAssetItemDto] })
  @IsArray()
  items: BulkAssetItemDto[];
}

export class PostAssetDto {
  @ApiProperty({ description: 'Account credited by the purchase (e.g. the bank account it was paid from)' })
  @IsString()
  @IsNotEmpty()
  paymentAccountId: string;
}

export class RunDepreciationDto {
  @ApiProperty({ example: 2026 })
  @IsInt()
  year: number;

  @ApiProperty({ example: 11, description: '1-12' })
  @IsInt()
  @Min(1)
  month: number;
}

export class DepreciationSettingsDto {
  @ApiProperty({ description: 'Post each closed month\'s depreciation automatically' })
  @IsBoolean()
  autoPost: boolean;
}
