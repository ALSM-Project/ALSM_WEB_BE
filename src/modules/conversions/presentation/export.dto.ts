import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDefined,
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import type { ExportOutputOption, FrameworkTarget, StylingOption } from '../domain/export.types';

export class ExportConfigurationDto {
  @ApiProperty({ example: 'scaffold', enum: ['scaffold', 'standalone', 'storybook'] })
  @IsEnum(['scaffold', 'standalone', 'storybook'])
  outputOption!: ExportOutputOption;

  @ApiProperty({
    example: 'java-17',
    enum: ['react-19', 'react-18', 'java-17', 'java-21', 'java-11', 'java-8'],
  })
  @IsEnum(['react-19', 'react-18', 'java-17', 'java-21', 'java-11', 'java-8'])
  frameworkTarget!: FrameworkTarget;

  @ApiProperty({ example: 'tailwind', enum: ['tailwind', 'css-modules'] })
  @IsEnum(['tailwind', 'css-modules'])
  stylingOption!: StylingOption;

  @ApiProperty({ example: true })
  @IsBoolean()
  includeTypeScriptStrict!: boolean;

  @ApiProperty({ example: true })
  @IsBoolean()
  includeUnitTests!: boolean;

  @ApiProperty({ example: false })
  @IsBoolean()
  includeStorybook!: boolean;

  @ApiProperty({ example: true })
  @IsBoolean()
  includeDocumentation!: boolean;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  includeMigratedData?: boolean;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  includeFileContent?: boolean;

  @ApiProperty({ example: ['scr-login', 'scr-dashboard'], type: [String] })
  @IsArray()
  @IsString({ each: true })
  selectedScreenIds!: string[];

  @ApiProperty({ example: 'Acme Corp Modernization', required: false })
  @IsOptional()
  @IsString()
  projectName?: string;

  @ApiProperty({ example: 'source', enum: ['source', 'ready-to-run'], required: false })
  @IsOptional()
  @IsEnum(['source', 'ready-to-run'])
  exportMode?: 'source' | 'ready-to-run';

  @ApiProperty({ example: 'http://localhost:3000/api/v1', required: false })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  publicApiBaseUrl?: string;
}

export const CUSTOM_NOTES_MAX_LENGTH = 2000;

/** UC-48 packaging options for a partner bundle. */
export class PartnerExportOptionsDto {
  @ApiProperty({
    example: ['6650aa00aa00aa00aa00aa01'],
    type: [String],
    description: 'Screens/programs to package; empty means every item of the project',
  })
  @IsArray()
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  selectedScreenIds!: string[];

  @ApiProperty({ example: true, description: 'Generate tsconfig with strict mode (React bundles)' })
  @IsBoolean()
  includeTypeScript!: boolean;

  @ApiProperty({ example: true })
  @IsBoolean()
  includeUnitTests!: boolean;

  @ApiProperty({ example: true, description: 'README, setup guide and release notes' })
  @IsBoolean()
  includeDocumentation!: boolean;

  @ApiProperty({ example: false, required: false, description: 'Include prepared VSAM-to-PostgreSQL CSV datasets and import scripts' })
  @IsOptional()
  @IsBoolean()
  includeMigratedData?: boolean;

  @ApiProperty({ example: 'Core Banking Screens', required: false })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  projectName?: string;
}

export class TriggerExportAndNotifyDto {
  @ApiProperty({ example: 'jreynolds@pacificbanking.com' })
  @IsString()
  @IsNotEmpty()
  @IsEmail({}, { message: 'partnerEmail must be a valid email address' })
  @MaxLength(254)
  partnerEmail!: string;

  @ApiProperty({ example: 'All screens passed validation.', required: false })
  @IsOptional()
  @IsString()
  @MaxLength(CUSTOM_NOTES_MAX_LENGTH)
  customNotes?: string;

  @ApiProperty({ type: PartnerExportOptionsDto })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => PartnerExportOptionsDto)
  options!: PartnerExportOptionsDto;
}
