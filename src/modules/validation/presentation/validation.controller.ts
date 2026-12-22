import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Patch,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedUser } from '../../../shared/logging/request-id.middleware';
import { CurrentUser } from '../../../shared/security/current-user.decorator';
import { JwtAuthGuard } from '../../../shared/security/jwt-auth.guard';
import { ValidationReadService } from '../application/validation-read.service';
import { AiValidationOperationsService } from '../application/ai-validation-operations.service';
import { ReviewValidationFindingService } from '../application/review-validation-finding.service';
import { TriggerAiValidationService } from '../application/trigger-ai-validation.service';
import { ApplyAiFixService } from '../application/apply-ai-fix.service';
import { AiSuggestedFixService } from '../application/ai-suggested-fix.service';
import {
  ApplyAiSuggestionRequestDto,
  GenerateAiSuggestionRequestDto,
  RejectAiSuggestionRequestDto,
  ReviewValidationFindingRequestDto,
  TriggerValidationRunRequestDto,
  ValidationFindingResponseDto,
  ValidationRunResponseDto,
} from './validation.dto';
import { ManagedWorkGuard } from '../../conversions/presentation/managed-work.guard';

@ApiTags('Validation')
@ApiBearerAuth()
@ApiHeader({
  name: 'x-organization-id',
  required: false,
  description: 'Optional organization ID context',
})
@UseGuards(JwtAuthGuard)
@Controller()
export class ValidationController {
  constructor(
    private readonly validationReads: ValidationReadService,
    private readonly triggerAiValidation: TriggerAiValidationService,
    private readonly reviewValidationFinding: ReviewValidationFindingService,
    private readonly applyAiFixService: ApplyAiFixService,
    @Optional() private readonly suggestedFixService?: AiSuggestedFixService,
    @Optional() private readonly operations?: AiValidationOperationsService,
  ) {}

  @Get('validation-operations')
  @ApiOperation({ summary: 'AI validation operations for the authorized project scope' })
  getOperations(@CurrentUser() user: AuthenticatedUser, @Headers('x-organization-id') organizationId?: string) {
    return this.operations?.snapshot(user.userId, organizationId);
  }

  @Get('projects/:projectId/ai-validation-readiness')
  @ApiOperation({ summary: 'Check AI validation eligibility for the current project without creating a run' })
  getReadiness(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
  ) {
    return this.triggerAiValidation.checkReadiness(user.userId, organizationId, projectId);
  }

  @Post('projects/:projectId/conversions/:conversionJobId/validation-runs')
  @UseGuards(ManagedWorkGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Queue an AI validation run for a completed conversion' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'conversionJobId', description: 'Conversion Job ID' })
  @ApiResponse({ status: 202, type: ValidationRunResponseDto })
  @ApiResponse({ status: 400, description: 'Conversion is not eligible for AI validation' })
  @ApiResponse({ status: 403, description: 'Organization role cannot trigger validation' })
  @ApiResponse({ status: 404, description: 'Project or conversion job not found' })
  @ApiResponse({ status: 503, description: 'AI validation or its queue is unavailable' })
  async trigger(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('conversionJobId') conversionJobId: string,
    @Body() body?: TriggerValidationRunRequestDto,
  ) {
    const result = await this.triggerAiValidation.execute(
      user.userId,
      organizationId,
      projectId,
      conversionJobId,
      body?.targetFilePath,
    );
    return result.run;
  }

  @Get('projects/:projectId/validation-summary')
  @ApiOperation({ summary: 'Get aggregated project-wide AI validation summary' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  async getProjectSummary(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
  ) {
    return this.validationReads.getProjectSummary(user.userId, organizationId, projectId);
  }

  @Post('projects/:projectId/static-validation')
  @UseGuards(ManagedWorkGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Run fast deterministic static & cross-program validation across all completed programs' })
  async runStaticValidation(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
  ) {
    return this.validationReads.runProjectStaticValidation(user.userId, organizationId, projectId);
  }

  @Post('projects/:projectId/validation-runs/bulk')
  @UseGuards(ManagedWorkGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Queue AI validation runs for multiple conversion jobs in a project' })
  async triggerBulk(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Body() body: { conversionJobIds?: string[]; mode?: 'FAILED_ONLY' | 'ALL_ELIGIBLE' | 'SELECTED' },
  ) {
    let targetIds = Array.isArray(body?.conversionJobIds) ? body.conversionJobIds : [];
    if (body?.mode === 'FAILED_ONLY' || body?.mode === 'ALL_ELIGIBLE') {
      const summary = await this.validationReads.getProjectSummary(user.userId, organizationId, projectId);
      targetIds = summary.programs
        .filter((p) => {
          if (!p.conversionJobId || p.conversionStatus !== 'COMPLETED') return false;
          if (body.mode === 'FAILED_ONLY') return p.statusCategory === 'FAILED';
          return p.statusCategory !== 'QUEUED' && p.statusCategory !== 'WAITING_FOR_RATE_LIMIT' && p.statusCategory !== 'PROCESSING';
        })
        .map((p) => p.conversionJobId as string);
    }

    const queued: string[] = [];
    const skipped: Array<{ conversionJobId: string; reason: string }> = [];
    for (const conversionJobId of targetIds) {
      try {
        const res = await this.triggerAiValidation.execute(
          user.userId,
          organizationId,
          projectId,
          conversionJobId,
          undefined,
          body?.mode === 'ALL_ELIGIBLE' || body?.mode === 'SELECTED',
        );
        queued.push(res.run.id);
      } catch (err) {
        skipped.push({
          conversionJobId,
          reason: err instanceof Error ? err.message : 'Unable to queue validation',
        });
      }
    }
    return { queuedCount: queued.length, queuedRunIds: queued, skipped };
  }

  @Get('projects/:projectId/conversions/:conversionJobId/validation-runs')
  @ApiOperation({ summary: 'List validation runs for a conversion job' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'conversionJobId', description: 'Conversion Job ID' })
  @ApiResponse({ status: 200, type: ValidationRunResponseDto, isArray: true })
  @ApiResponse({ status: 403, description: 'Organization access denied' })
  @ApiResponse({ status: 404, description: 'Project or conversion job not found' })
  async listRuns(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('conversionJobId') conversionJobId: string,
  ) {
    return this.validationReads.listRuns(user.userId, organizationId, projectId, conversionJobId);
  }

  @Get('projects/:projectId/validation-runs/:validationRunId')
  @ApiOperation({ summary: 'Get a validation run' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'validationRunId', description: 'Validation Run ID' })
  @ApiResponse({ status: 200, type: ValidationRunResponseDto })
  @ApiResponse({ status: 403, description: 'Organization access denied' })
  @ApiResponse({ status: 404, description: 'Project or validation run not found' })
  async getRun(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('validationRunId') validationRunId: string,
  ) {
    return this.validationReads.getRun(user.userId, organizationId, projectId, validationRunId);
  }

  @Get('projects/:projectId/validation-runs/:validationRunId/findings')
  @ApiOperation({ summary: 'List findings for a validation run' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'validationRunId', description: 'Validation Run ID' })
  @ApiResponse({ status: 200, type: ValidationFindingResponseDto, isArray: true })
  @ApiResponse({ status: 403, description: 'Organization access denied' })
  @ApiResponse({ status: 404, description: 'Project or validation run not found' })
  async listFindings(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('validationRunId') validationRunId: string,
  ) {
    return this.validationReads.listFindings(
      user.userId,
      organizationId,
      projectId,
      validationRunId,
    );
  }

  @Patch('projects/:projectId/validation-runs/:validationRunId/findings/:findingId/review')
  @UseGuards(ManagedWorkGuard)
  @ApiOperation({ summary: 'Record an authoritative human review of a validation finding' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'validationRunId', description: 'Validation Run ID' })
  @ApiParam({ name: 'findingId', description: 'Validation Finding ID' })
  @ApiResponse({ status: 200, type: ValidationFindingResponseDto })
  @ApiResponse({ status: 400, description: 'Invalid review status, transition, or note' })
  @ApiResponse({ status: 403, description: 'Organization role cannot review findings' })
  @ApiResponse({ status: 404, description: 'Project, validation run, or finding not found' })
  @ApiResponse({ status: 409, description: 'Finding changed during review' })
  async review(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('validationRunId') validationRunId: string,
    @Param('findingId') findingId: string,
    @Body() body: ReviewValidationFindingRequestDto,
  ) {
    return this.reviewValidationFinding.execute({
      userId: user.userId,
      organizationHeader: organizationId,
      projectId,
      validationRunId,
      findingId,
      status: body.status,
      reviewNote: body.reviewNote,
    });
  }

  @Post('projects/:projectId/validation-runs/:validationRunId/findings/:findingId/ai-fix')
  @UseGuards(ManagedWorkGuard)
  @ApiOperation({ summary: 'Apply AI-suggested fix to target code and resolve finding' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'validationRunId', description: 'Validation Run ID' })
  @ApiParam({ name: 'findingId', description: 'Validation Finding ID' })
  @ApiResponse({ status: 200, description: 'AI fix successfully applied and code updated' })
  @ApiResponse({ status: 404, description: 'Project, validation run, or finding not found' })
  async applyAiFix(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('validationRunId') validationRunId: string,
    @Param('findingId') findingId: string,
  ) {
    return this.applyAiFixService.execute({
      userId: user.userId,
      organizationHeader: organizationId,
      projectId,
      validationRunId,
      findingId,
    });
  }

  @Get('projects/:projectId/validation-runs/:validationRunId/findings/:findingId/ai-suggestions')
  @ApiOperation({ summary: 'List AI fix suggestions for a validation finding' })
  async listAiSuggestions(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId') projectId: string,
    @Param('validationRunId') validationRunId: string,
    @Param('findingId') findingId: string,
    @Headers('x-organization-id') organizationId?: string,
  ) {
    return this.requireSuggestedFixService().listByFinding({
      userId: user.userId,
      organizationHeader: organizationId,
      projectId,
      validationRunId,
      findingId,
    });
  }

  @Post('projects/:projectId/validation-runs/:validationRunId/findings/:findingId/ai-suggestions')
  @UseGuards(ManagedWorkGuard)
  @ApiOperation({ summary: 'Generate a read-only AI Suggested Fix diff preview via security gateway' })
  async generateAiSuggestion(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId') projectId: string,
    @Param('validationRunId') validationRunId: string,
    @Param('findingId') findingId: string,
    @Body() body: GenerateAiSuggestionRequestDto,
    @Headers('x-organization-id') organizationId?: string,
  ) {
    return this.requireSuggestedFixService().generatePreview({
      userId: user.userId,
      organizationHeader: organizationId,
      projectId,
      validationRunId,
      findingId,
      instruction: body?.instruction,
    });
  }

  @Post('projects/:projectId/validation-runs/:validationRunId/ai-suggestions/:suggestionId/validate')
  @UseGuards(ManagedWorkGuard)
  @ApiOperation({ summary: 'Run deterministic validation and syntax checks on an AI Suggested Fix' })
  async validateAiSuggestion(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId') projectId: string,
    @Param('validationRunId') validationRunId: string,
    @Param('suggestionId') suggestionId: string,
    @Headers('x-organization-id') organizationId?: string,
  ) {
    return this.requireSuggestedFixService().validateSuggestion({
      userId: user.userId,
      organizationHeader: organizationId,
      projectId,
      validationRunId,
      suggestionId,
    });
  }

  @Post('projects/:projectId/validation-runs/:validationRunId/ai-suggestions/:suggestionId/apply')
  @UseGuards(ManagedWorkGuard)
  @ApiOperation({ summary: 'Apply a validated AI Suggested Fix after explicit human confirmation' })
  async applyAiSuggestion(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId') projectId: string,
    @Param('validationRunId') validationRunId: string,
    @Param('suggestionId') suggestionId: string,
    @Body() body: ApplyAiSuggestionRequestDto,
    @Headers('x-organization-id') organizationId?: string,
  ) {
    return this.requireSuggestedFixService().applySuggestion({
      userId: user.userId,
      organizationHeader: organizationId,
      projectId,
      validationRunId,
      suggestionId,
      confirmApply: body?.confirmApply === true,
      reviewNote: body?.reviewNote,
    });
  }

  @Post('projects/:projectId/validation-runs/:validationRunId/ai-suggestions/:suggestionId/reject')
  @UseGuards(ManagedWorkGuard)
  @ApiOperation({ summary: 'Reject an AI Suggested Fix without modifying generated deliverables' })
  async rejectAiSuggestion(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId') projectId: string,
    @Param('validationRunId') validationRunId: string,
    @Param('suggestionId') suggestionId: string,
    @Body() body: RejectAiSuggestionRequestDto,
    @Headers('x-organization-id') organizationId?: string,
  ) {
    return this.requireSuggestedFixService().rejectSuggestion({
      userId: user.userId,
      organizationHeader: organizationId,
      projectId,
      validationRunId,
      suggestionId,
      reviewNote: body?.reviewNote,
    });
  }

  @Post('projects/:projectId/validation-runs/:validationRunId/ai-suggestions/:suggestionId/rollback')
  @UseGuards(ManagedWorkGuard)
  @ApiOperation({ summary: 'Rollback an applied AI Suggested Fix to the preserved prior deliverable version' })
  async rollbackAiSuggestion(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId') projectId: string,
    @Param('validationRunId') validationRunId: string,
    @Param('suggestionId') suggestionId: string,
    @Headers('x-organization-id') organizationId?: string,
  ) {
    return this.requireSuggestedFixService().rollbackSuggestion({
      userId: user.userId,
      organizationHeader: organizationId,
      projectId,
      validationRunId,
      suggestionId,
    });
  }

  private requireSuggestedFixService(): AiSuggestedFixService {
    if (!this.suggestedFixService) {
      throw new ServiceUnavailableException({
        code: 'AI_SUGGESTED_FIX_UNAVAILABLE',
        message: 'AI Suggested Fix service is not configured',
      });
    }
    return this.suggestedFixService;
  }
}
