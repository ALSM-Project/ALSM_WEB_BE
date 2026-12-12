import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../../../shared/security/current-user.decorator';
import { JwtAuthGuard } from '../../../shared/security/jwt-auth.guard';
import { AuthenticatedUser } from '../../../shared/logging/request-id.middleware';
import { BuildArtifactService } from '../application/build-artifact.service';
import { ExportCodeService } from '../application/export-code.service';
import { ExportConfigurationDto } from './export.dto';

@ApiTags('Export Code (UC-16)')
@ApiBearerAuth()
@ApiHeader({
  name: 'x-organization-id',
  required: false,
  description: 'Optional organization ID context',
})
@UseGuards(JwtAuthGuard)
@Controller('projects/:projectId/export')
export class ExportController {
  constructor(
    private readonly exportCodeService: ExportCodeService,
    @Optional() private readonly buildArtifactService?: BuildArtifactService,
  ) {}

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Generate Virtual File Tree & Metrics Preview for Export Code' })
  @ApiResponse({
    status: 200,
    description: 'File tree preview and bundle metrics generated successfully',
  })
  async previewExport(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Body() dto: ExportConfigurationDto,
  ) {
    return this.exportCodeService.generateExportPreview(user.userId, organizationId, projectId, {
      ...dto,
      projectId,
    });
  }

  @Post('download')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Generate & Stream Compressed ZIP Bundle for Export Code' })
  @ApiResponse({ status: 200, description: 'ZIP package streamed successfully' })
  async downloadBundle(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Body() dto: ExportConfigurationDto,
    @Res() res: Response,
  ) {
    const config = { ...dto, projectId };
    const userRoles = user.roles ?? [];
    this.buildArtifactService?.assertNotPartnerRole(userRoles);

    const result =
      config.exportMode === 'ready-to-run' && this.buildArtifactService
        ? await this.buildArtifactService.generateReadyToRunZip(
            user.userId,
            organizationId,
            projectId,
            config,
            userRoles,
          )
        : await this.exportCodeService.generateZipBuffer(
            user.userId,
            organizationId,
            projectId,
            config,
          );

    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${result.filename}"`,
      'Content-Length': result.buffer.length.toString(),
    });

    res.send(result.buffer);
  }

  @Post('build-status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Check Ready-to-Run Build Artifact Status & Fingerprint Match' })
  async getBuildStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Body() dto: ExportConfigurationDto,
  ) {
    if (!this.buildArtifactService) {
      return {
        readyToRunEnabled: false,
        supported: false,
        uiStatus: 'BUILD_NOT_EXECUTED',
        currentFingerprint: '',
        sourceSnapshotHash: '',
      };
    }
    return this.buildArtifactService.getBuildStatus(user.userId, organizationId, projectId, {
      ...dto,
      projectId,
    });
  }

  @Post('build')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Trigger or Reuse Ready-to-Run Artifact Build' })
  async triggerBuild(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Body() dto: ExportConfigurationDto,
  ) {
    const userRoles = user.roles ?? [];
    if (!this.buildArtifactService) {
      return {
        readyToRunEnabled: false,
        supported: false,
        uiStatus: 'BUILD_NOT_EXECUTED',
        cacheHit: false,
        deduplicated: false,
      };
    }
    return this.buildArtifactService.triggerBuild(
      user.userId,
      organizationId,
      projectId,
      { ...dto, projectId },
      userRoles,
    );
  }

  @Post('build/:artifactId/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel Queued or Running Ready-to-Run Build' })
  async cancelBuild(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('artifactId') artifactId: string,
  ) {
    const userRoles = user.roles ?? [];
    return this.buildArtifactService?.cancelBuild(
      user.userId,
      organizationId,
      projectId,
      artifactId,
      userRoles,
    );
  }

  @Get('builds')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'List Ready-to-Run Build Artifacts for Project' })
  async listBuilds(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
  ) {
    return this.buildArtifactService?.listProjectBuilds(user.userId, organizationId, projectId) ?? [];
  }
}
