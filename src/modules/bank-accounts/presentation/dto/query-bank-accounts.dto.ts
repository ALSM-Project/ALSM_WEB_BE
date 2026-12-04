import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export const BANK_ACCOUNT_SORT_FIELDS = [
  'createdAt',
  'updatedAt',
  'bankName',
  'accountHolderName',
  'currency',
  'status',
  'isDefault',
] as const;

export class QueryBankAccountsDto {
  @ApiPropertyOptional({ description: 'Search term by bank name, account holder, branch, or bank code' })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ description: 'Filter by status', enum: ['active', 'inactive', 'all'] })
  @IsOptional()
  @IsEnum(['active', 'inactive', 'all'])
  status?: 'active' | 'inactive' | 'all';

  @ApiPropertyOptional({ description: 'Filter by currency', example: 'VND' })
  @IsOptional()
  @IsString()
  currency?: string;

  @ApiPropertyOptional({ description: 'Opaque keyset pagination cursor' })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({ description: 'Page size limit', default: 10, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 10;

  @ApiPropertyOptional({ description: 'Sort field', default: 'createdAt', enum: BANK_ACCOUNT_SORT_FIELDS })
  @IsOptional()
  @IsIn(BANK_ACCOUNT_SORT_FIELDS)
  sortBy?: string = 'createdAt';

  @ApiPropertyOptional({ description: 'Sort order', enum: ['asc', 'desc'], default: 'desc' })
  @IsOptional()
  @IsEnum(['asc', 'desc'])
  sortOrder?: 'asc' | 'desc' = 'desc';
}

export class DeactivateBankAccountDto {
  @ApiPropertyOptional({ description: 'Optional administrative reason for deactivating the receiving account' })
  @IsOptional()
  @IsString()
  reason?: string;
}
