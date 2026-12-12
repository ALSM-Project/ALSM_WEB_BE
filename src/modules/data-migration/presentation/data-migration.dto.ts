import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import type { DuplicatePolicy, FieldMappingRule, RecordFormatMode } from '../domain/data-migration.types';

export class FieldMappingRuleDto implements FieldMappingRule {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  sourceFieldName!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  sourceByteOffset?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  sourceByteLength?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  sourcePic?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  targetColumnName!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  targetSqlType!: string;

  @ApiProperty({
    enum: ['STRING_TRIM', 'STRING_RAW', 'DECIMAL', 'INTEGER', 'DATE_ISO', 'TIMESTAMP', 'CONSTANT_DEFAULT'],
  })
  @IsEnum(['STRING_TRIM', 'STRING_RAW', 'DECIMAL', 'INTEGER', 'DATE_ISO', 'TIMESTAMP', 'CONSTANT_DEFAULT'])
  transform!: FieldMappingRule['transform'];

  @ApiProperty()
  @IsBoolean()
  trimPadding!: boolean;

  @ApiProperty()
  @IsBoolean()
  sensitive!: boolean;

  @ApiProperty()
  @IsBoolean()
  nullable!: boolean;
}

export class UpdateDatasetMappingDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  copybookId!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  targetTableName!: string;

  @ApiProperty({ enum: ['AUTO', 'FIXED_WIDTH_LINE', 'FIXED_WIDTH_CONTINUOUS', 'CSV'] })
  @IsEnum(['AUTO', 'FIXED_WIDTH_LINE', 'FIXED_WIDTH_CONTINUOUS', 'CSV'])
  formatMode!: RecordFormatMode;

  @ApiProperty({ enum: ['REJECT_ON_CONFLICT', 'SKIP_DUPLICATES', 'UPSERT'] })
  @IsEnum(['REJECT_ON_CONFLICT', 'SKIP_DUPLICATES', 'UPSERT'])
  duplicatePolicy!: DuplicatePolicy;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  allowTrimmedTrailingFiller?: boolean;

  @ApiPropertyOptional({ type: [FieldMappingRuleDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FieldMappingRuleDto)
  fieldMappings?: FieldMappingRuleDto[];
}

export class PreviewDatasetDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  maxRows?: number;
}

export class TriggerTransformDto {
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  datasetIds?: string[];

  @ApiPropertyOptional({ enum: ['REJECT_ON_CONFLICT', 'SKIP_DUPLICATES', 'UPSERT'] })
  @IsOptional()
  @IsEnum(['REJECT_ON_CONFLICT', 'SKIP_DUPLICATES', 'UPSERT'])
  duplicatePolicy?: DuplicatePolicy;
}

export class PostgresTargetDto {
  @ApiProperty({ example: 'localhost' })
  @IsString()
  @IsNotEmpty()
  host!: string;

  @ApiProperty({ example: 5432 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(65535)
  port!: number;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  database!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  user!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  password!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  ssl?: boolean;

  @ApiPropertyOptional({ enum: ['REJECT_ON_CONFLICT', 'SKIP_DUPLICATES', 'UPSERT'] })
  @IsOptional()
  @IsEnum(['REJECT_ON_CONFLICT', 'SKIP_DUPLICATES', 'UPSERT'])
  conflictMode?: DuplicatePolicy;
}

export class ConfirmAllMappingsDto {
  @ApiProperty({ enum: ['REJECT_ON_CONFLICT', 'SKIP_DUPLICATES', 'UPSERT'] })
  @IsEnum(['REJECT_ON_CONFLICT', 'SKIP_DUPLICATES', 'UPSERT'])
  duplicatePolicy!: DuplicatePolicy;
}
