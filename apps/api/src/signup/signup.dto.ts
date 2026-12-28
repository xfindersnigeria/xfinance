import { IsEmail, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Type } from 'class-transformer';

export class SignupDto {
  @IsString() @MinLength(2) @MaxLength(100)
  groupName: string;

  @IsString() @MinLength(2) @MaxLength(100)
  entityName: string;

  @IsString() @Matches(/^[A-Z]{3}$/, { message: 'Currency must be a 3-letter code' })
  currency: string;

  @Type(() => Number) @IsInt() @Min(1) @Max(12)
  yearEndMonth: number;

  @Type(() => Number) @IsInt() @Min(1) @Max(31)
  yearEndDay: number;

  @IsString()
  tierId: string;

  @IsIn(['Monthly', 'Annual'])
  billingCycle: 'Monthly' | 'Annual';

  @IsString() @MinLength(2) @MaxLength(100)
  fullName: string;

  @IsEmail()
  email: string;

  @IsOptional() @IsString() @MaxLength(30)
  phone?: string;

  @IsOptional() @IsString() @MaxLength(60)
  role?: string;

  @IsString() @MinLength(8) @MaxLength(100)
  @Matches(/[A-Za-z]/, { message: 'Password needs at least one letter' })
  @Matches(/[0-9]/, { message: 'Password needs at least one number' })
  password: string;
}
