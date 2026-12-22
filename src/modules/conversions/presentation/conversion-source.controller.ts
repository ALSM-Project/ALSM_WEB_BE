import 'multer';
import {
  BadRequestException,
  Body,
  CallHandler,
  Controller,
  ExecutionContext,
  Get,
  Headers,
  HttpStatus,
  Injectable,
  NestInterceptor,
  Optional,
  Param,
  Post,
  Query,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import type { Response } from 'express';
import { ConfigService } from '@nestjs/config';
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
import { getConversionUploadLimits } from '../../../config/conversion-limits';
import {
  UploadConversionSourceService,
  UploadedSourceFile,
} from '../application/upload-conversion-source.service';
import {
  CreateUploadSessionFileInput,
  UploadSessionService,
} from '../application/upload-session.service';

@Injectable()
class ConversionSourceFilesInterceptor implements NestInterceptor {
  private readonly delegate: NestInterceptor;
  private readonly maxFiles: number;

  constructor(@Optional() config?: ConfigService) {
    const { maxFilesPerRequest, maxFileBytes } = getConversionUploadLimits(config);
    this.maxFiles = maxFilesPerRequest;
    const Interceptor = FilesInterceptor('files', undefined, {
      limits: { files: maxFilesPerRequest, fileSize: maxFileBytes },
    });
    this.delegate = new Interceptor();
  }

  async intercept(context: ExecutionContext, next: CallHandler) {
    try {
      return await this.delegate.intercept(context, next);
    } catch (error) {
      if (error instanceof BadRequestException && error.message === 'Too many files') {
        throw new BadRequestException({
          code: 'MAX_FILES_EXCEEDED',
          message: `Upload up to ${this.maxFiles} files per request.`,
          details: { maxFiles: this.maxFiles },
        });
      }
      throw error;
    }
  }
}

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

  @Get('sessions/active')
  @ApiOperation({ summary: 'Get active or recently completed upload session for a project' })
  async getActiveSession(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
  ) {
    return this.uploadSessions!.getActiveSession(user.userId, organizationId, projectId);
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
    @Res({ passthrough: true }) res?: Response,
  ) {
    const view = await this.uploadSessions!.finalizeSession(user.userId, organizationId, projectId, sessionId);
    if (res && view.status === 'PROCESSING') {
      res.status(HttpStatus.ACCEPTED);
    }
    return view;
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
  @UseInterceptors(ConversionSourceFilesInterceptor)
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
    @Res({ passthrough: true }) res?: Response,
  ) {
    const result = await this.uploadSource.execute(user.userId, organizationId, projectId, files ?? [], {
      classifyDataFiles: classifyDataFiles === 'true',
      sessionId,
      batchId,
      idempotencyKey,
      deferDependencyAnalysis: deferDependencyAnalysis === 'true',
    });
    if (res && sessionId && deferDependencyAnalysis === 'true') {
      res.status(HttpStatus.ACCEPTED);
    }
    return result;
  }
}
