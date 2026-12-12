import 'multer';
import {
  Body,
  Controller,
  Get,
  Headers,
  Optional,
  Param,
  Post,
  Query,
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
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../../../shared/security/current-user.decorator';
import { JwtAuthGuard } from '../../../shared/security/jwt-auth.guard';
import { AuthenticatedUser } from '../../../shared/logging/request-id.middleware';
import {
  UploadConversionSourceService,
  UploadedSourceFile,
} from '../application/upload-conversion-source.service';
import {
  CreateUploadSessionFileInput,
  UploadSessionService,
} from '../application/upload-session.service';

const maxUploadSizeBytes = Number(process.env.MAX_UPLOAD_FILE_SIZE_MB || 50) * 1024 * 1024;
// Program bundles (a COBOL source together with every copybook it needs) can legitimately
// span an entire legacy application's folder — dozens of programs and copybooks uploaded
// together so the conversion engine can resolve COPY statements across all of them at once.
const maxUploadFilesPerRequest = Number(process.env.MAX_UPLOAD_FILES_PER_REQUEST || 300);

@ApiTags('Conversion Source Upload')
@ApiBearerAuth()
@ApiHeader({
  name: 'x-organization-id',
  required: false,
  description: 'Optional organization ID context',
})
@UseGuards(JwtAuthGuard)
@Controller('projects/:projectId/conversion-sources')
export class ConversionSourceController {
  constructor(
    private readonly uploadSource: UploadConversionSourceService,
    @Optional() private readonly uploadSessions?: UploadSessionService,
  ) {}

  @Post('sessions')
  @ApiOperation({ summary: 'Create a persistent multi-batch upload session' })
  async createSession(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Body() body: { files: CreateUploadSessionFileInput[] },
  ) {
    return this.uploadSessions!.createSession(
      user.userId,
      organizationId,
      projectId,
      body?.files ?? [],
    );
  }

  @Get('sessions/:sessionId')
  @ApiOperation({ summary: 'Get persistent upload session status for reconciliation' })
  async getSession(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('sessionId') sessionId: string,
  ) {
    return this.uploadSessions!.getSession(user.userId, organizationId, projectId, sessionId);
  }

  @Post('sessions/:sessionId/finalize')
  @ApiOperation({ summary: 'Finalize upload session and run complete dependency analysis' })
  async finalizeSession(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('sessionId') sessionId: string,
  ) {
    return this.uploadSessions!.finalizeSession(user.userId, organizationId, projectId, sessionId);
  }

  @Post('sessions/:sessionId/cancel')
  @ApiOperation({ summary: 'Cancel remaining queued files in an upload session' })
  async cancelSession(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('sessionId') sessionId: string,
  ) {
    return this.uploadSessions!.cancelSession(user.userId, organizationId, projectId, sessionId);
  }

  @Post()
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Upload legacy source files for conversion',
    description:
      'Accepts BMS/DSPF screen files or COBOL programs together with their copybooks. Returns an inputReference to pass when creating a conversion job.',
  })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiResponse({ status: 201, description: 'Source files stored' })
  @UseInterceptors(
    FilesInterceptor('files', maxUploadFilesPerRequest, {
      limits: { fileSize: maxUploadSizeBytes },
    }),
  )
  async upload(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Headers('x-upload-session-id') sessionId: string | undefined,
    @Headers('x-upload-batch-id') batchId: string | undefined,
    @Headers('x-idempotency-key') idempotencyKey: string | undefined,
    @Param('projectId') projectId: string,
    @UploadedFiles() files: UploadedSourceFile[],
    @Query('classifyDataFiles') classifyDataFiles?: string,
    @Query('deferDependencyAnalysis') deferDependencyAnalysis?: string,
  ) {
    return this.uploadSource.execute(user.userId, organizationId, projectId, files ?? [], {
      classifyDataFiles: classifyDataFiles === 'true',
      sessionId,
      batchId,
      idempotencyKey,
      deferDependencyAnalysis: deferDependencyAnalysis === 'true',
    });
  }
}
