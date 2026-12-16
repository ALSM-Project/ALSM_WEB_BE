import 'multer';
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { AuthenticatedUser } from '../../../shared/logging/request-id.middleware';
import { CurrentUser } from '../../../shared/security/current-user.decorator';
import { JwtAuthGuard } from '../../../shared/security/jwt-auth.guard';
import { PermissionsGuard } from '../../../shared/security/permissions.guard';
import { RequirePermissions } from '../../../shared/security/require-permissions.decorator';
import { DataMigrationService, UploadedDataFile } from '../application/data-migration.service';
import { DataMigrationJobStatus } from '../domain/data-migration.types';
import {
  ConfirmAllMappingsDto,
  PostgresTargetDto,
  PreviewDatasetDto,
  TriggerTransformDto,
  UpdateDatasetMappingDto,
} from './data-migration.dto';

const maxDataUploadBytes = Number(process.env.MAX_UPLOAD_FILE_SIZE_MB || 50) * 1024 * 1024;

@ApiTags('VSAM Data Migration')
@ApiBearerAuth()
@ApiHeader({
  name: 'x-organization-id',
  required: false,
  description: 'Optional organization ID context',
})
@UseGuards(JwtAuthGuard)
@Controller()
export class DataMigrationController {
  constructor(private readonly migration: DataMigrationService) {}

  @Get('projects/:projectId/data-migration')
  @ApiOperation({ summary: 'Get project VSAM-to-PostgreSQL data migration overview, copybook layouts, schemas & datasets' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiResponse({ status: 200, description: 'Data migration overview returned' })
  async getOverview(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
  ) {
    return this.migration.getOverview(user.userId, organizationId, projectId);
  }

  @Post('projects/:projectId/data-migration/datasets')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload optional legacy VSAM datasets (.txt, .dat, .csv, .zip)' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @UseInterceptors(
    FilesInterceptor('files', 100, {
      limits: { fileSize: maxDataUploadBytes },
    }),
  )
  async uploadDatasets(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @UploadedFiles() files: UploadedDataFile[],
  ) {
    return this.migration.uploadDatasets(user.userId, organizationId, projectId, files ?? []);
  }

  @Patch('projects/:projectId/data-migration/datasets/:datasetId/mapping')
  @ApiOperation({ summary: 'Update and confirm copybook-to-PostgreSQL mapping for a dataset' })
  async updateMapping(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('datasetId') datasetId: string,
    @Body() dto: UpdateDatasetMappingDto,
  ) {
    return this.migration.updateDatasetMapping(user.userId, organizationId, projectId, datasetId, dto);
  }

  @Post('projects/:projectId/data-migration/mappings/confirm-all')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Confirm every dataset\'s suggested mapping with one duplicate-key policy and return the refreshed overview',
  })
  async confirmAllMappings(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Body() dto: ConfirmAllMappingsDto,
  ) {
    return this.migration.confirmAllDatasetMappings(user.userId, organizationId, projectId, dto.duplicatePolicy);
  }

  @Post('projects/:projectId/data-migration/datasets/:datasetId/preview')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Preview masked parsed records using confirmed or suggested layout mapping' })
  async previewDataset(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('datasetId') datasetId: string,
    @Body() dto: PreviewDatasetDto,
  ) {
    return this.migration.previewDataset(user.userId, organizationId, projectId, datasetId, dto.maxRows ?? 20);
  }

  @Post('projects/:projectId/data-migration/datasets/:datasetId/validate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Validate all records in a dataset against copybook layout and PostgreSQL schema constraints' })
  async validateDataset(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('datasetId') datasetId: string,
  ) {
    return this.migration.validateDataset(user.userId, organizationId, projectId, datasetId);
  }

  @Post('projects/:projectId/data-migration/transform')
  @ApiOperation({ summary: 'Enqueue asynchronous VSAM-to-PostgreSQL transformation job on BullMQ' })
  async triggerTransform(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Body() dto: TriggerTransformDto,
  ) {
    return this.migration.triggerTransformation(user.userId, organizationId, projectId, dto);
  }

  @Get('projects/:projectId/data-migration/jobs/:jobId')
  @ApiOperation({ summary: 'Inspect status and progress of a data migration transformation job' })
  async getJob(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('jobId') jobId: string,
  ) {
    return this.migration.getJob(user.userId, organizationId, projectId, jobId);
  }

  @Post('projects/:projectId/data-migration/jobs/:jobId/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel an active or queued data migration job' })
  async cancelJob(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('jobId') jobId: string,
  ) {
    return this.migration.cancelJob(user.userId, organizationId, projectId, jobId);
  }

  @Post('projects/:projectId/data-migration/skip')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark optional VSAM data migration as skipped (Source Code & Schema export only)' })
  async skipMigration(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
  ) {
    return this.migration.skipDataMigration(user.userId, organizationId, projectId);
  }

  @Delete('projects/:projectId/data-migration/datasets/:datasetId')
  @ApiOperation({ summary: 'Remove an uploaded legacy dataset and its generated artifacts' })
  async deleteDataset(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('datasetId') datasetId: string,
  ) {
    return this.migration.deleteDataset(user.userId, organizationId, projectId, datasetId);
  }

  @Get('projects/:projectId/data-migration/datasets/:datasetId/rejected')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @ApiOperation({ summary: 'Download sanitized CSV report of rejected rows for a transformed dataset' })
  async downloadRejectedCsv(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('datasetId') datasetId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.migration.getRejectedRecordsCsv(user.userId, organizationId, projectId, datasetId);
    res.setHeader('Content-Disposition', `attachment; filename="${out.fileName}"`);
    return out.content;
  }

  @Post('projects/:projectId/data-migration/import')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Optionally import prepared CSV datasets transactionally into a target PostgreSQL database' })
  async importIntoPostgres(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Body() dto: PostgresTargetDto,
  ) {
    return this.migration.importIntoPostgres(
      user.userId,
      organizationId,
      projectId,
      { host: dto.host, port: dto.port, database: dto.database, user: dto.user, password: dto.password, ssl: dto.ssl },
      dto.conflictMode,
    );
  }

  @Post('projects/:projectId/data-migration/reconcile')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reconcile prepared CSV counts, primary keys, and decimal sums against target PostgreSQL' })
  async reconcilePostgres(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Body() dto: PostgresTargetDto,
  ) {
    return this.migration.reconcilePostgres(user.userId, organizationId, projectId, {
      host: dto.host,
      port: dto.port,
      database: dto.database,
      user: dto.user,
      password: dto.password,
      ssl: dto.ssl,
    });
  }

  @Get('operations/data-migration/jobs')
  @UseGuards(PermissionsGuard)
  @RequirePermissions('conversions.queue.view')
  @ApiQuery({ name: 'status', required: false, enum: DataMigrationJobStatus })
  @ApiOperation({ summary: 'List operational data migration jobs across authorized scope (no raw business data)' })
  async listOperationalJobs(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Query('status') status?: DataMigrationJobStatus,
  ) {
    return this.migration.listOperationalJobs(user.userId, organizationId, status);
  }

  @Get('operations/data-migration/worker-health')
  @UseGuards(PermissionsGuard)
  @RequirePermissions('conversions.queue.view')
  @ApiOperation({ summary: 'Get BullMQ data-migration queue health and active worker count' })
  async getWorkerHealth() {
    return this.migration.getQueueHealth();
  }
}
