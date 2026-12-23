import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class StatementAllocationDto {
  @IsString()
  documentId!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(1_000_000_000_000)
  amount!: number;
}

export class StatementPaymentRowDto {
  /** The client's stable row key (so a retry maps to the same payments) */
  @IsString()
  key!: string;

  @IsIn(['invoice', 'bill'])
  kind!: 'invoice' | 'bill';

  @IsString()
  date!: string;

  @IsOptional()
  @IsString()
  reference?: string;

  @IsOptional()
  @IsString()
  description?: string;

  /** The bank statement line's amount: the allocations may not exceed it */
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount!: number;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => StatementAllocationDto)
  allocations!: StatementAllocationDto[];
}

export class StatementPaymentsDto {
  @IsString()
  importId!: string;

  /** The ledger account of the bank account the statement belongs to */
  @IsString()
  accountId!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => StatementPaymentRowDto)
  rows!: StatementPaymentRowDto[];
}
