import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ts from 'typescript';
import { AUDIT_REPOSITORY, AuditRepository } from '../../audit/domain/audit.repository';
import { ConversionProjectAccessService } from '../../conversions/application/conversion-project-access.service';
import {
  CONVERSION_JOB_REPOSITORY,
  ConversionJobRecord,
  ConversionJobRepository,
} from '../../conversions/domain/conversion-job.types';
import { OrganizationAuthorizationService } from '../../organizations/application/organization-authorization.service';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { OrganizationRole } from '../../organizations/domain/organization.types';
import { ProjectService } from '../../projects/application/project.service';
import { ConversionType } from '../../projects/domain/project.types';
import { STORAGE_PORT, StoragePort, StoredFile } from '../../../shared/storage/storage.port';
import {
  AI_FIX_SUGGESTION_REPOSITORY,
  AiFixSuggestionRepository,
} from '../domain/ai-fix-suggestion.repository';
import {
  AiFixSuggestionRecord,
  SuggestionBuildReport,
  SuggestionValidationReport,
} from '../domain/ai-fix-suggestion.types';
import {
  VALIDATION_FINDING_REPOSITORY,
  ValidationFindingRepository,
} from '../domain/validation-finding.repository';
import {
  ValidationFindingRecord,
  ValidationFindingStatus,
} from '../domain/validation-finding.types';
import {
  VALIDATION_RUN_REPOSITORY,
  ValidationRunRepository,
} from '../domain/validation-run.repository';
import { ValidationExecutionError } from '../domain/validation-execution.error';
import { AiSecurityGatewayService } from './ai-security-gateway.service';
import { BmsRuleValidationService } from './bms-rule-validation.service';
import { CobolRuleValidationService } from './cobol-rule-validation.service';
import { AiProjectAuthorizationService } from './ai-project-authorization.service';
import { AiArtifactMutationService } from '../infrastructure/ai-artifact-mutation.service';
import { validationArtifactFingerprint } from '../domain/validation-artifact-fingerprint';

export interface GenerateSuggestionCommand {
  userId: string;
  organizationHeader?: string;
  projectId: string;
  validationRunId: string;
  findingId: string;
  instruction?: string;
}

export interface SuggestionActionCommand {
  userId: string;
  organizationHeader?: string;
  projectId: string;
  validationRunId: string;
  suggestionId: string;
  confirmApply?: boolean;
  reviewNote?: string;
}

@Injectable()
export class AiSuggestedFixService {
  constructor(
    @Inject(AI_FIX_SUGGESTION_REPOSITORY)
    private readonly suggestions: AiFixSuggestionRepository,
    @Inject(VALIDATION_FINDING_REPOSITORY)
    private readonly validationFindings: ValidationFindingRepository,
    @Inject(VALIDATION_RUN_REPOSITORY)
    private readonly validationRuns: ValidationRunRepository,
    @Inject(CONVERSION_JOB_REPOSITORY)
    private readonly conversionJobs: ConversionJobRepository,
    @Inject(STORAGE_PORT)
    private readonly storage: StoragePort,
    private readonly organizationContext: OrganizationContextService,
    private readonly authorization: OrganizationAuthorizationService,
    private readonly projectAccess: ConversionProjectAccessService,
    private readonly projects: ProjectService,
    private readonly gateway: AiSecurityGatewayService,
    private readonly config: ConfigService,
    @Optional()
    private readonly cobolRules: CobolRuleValidationService = new CobolRuleValidationService(),
    @Optional()
    private readonly bmsRules: BmsRuleValidationService = new BmsRuleValidationService(),
    @Optional()
    @Inject(AUDIT_REPOSITORY)
    private readonly auditRepository?: AuditRepository,
    @Optional() private readonly aiAccess?: AiProjectAuthorizationService,
    @Optional() private readonly mutation?: AiArtifactMutationService,
  ) {}

  async listByFinding(input: {
    userId: string;
    organizationHeader?: string;
    projectId: string;
    validationRunId: string;
    findingId: string;
  }): Promise<AiFixSuggestionRecord[]> {
    const organization = await this.authorizeScope(input);
    return this.suggestions.listByFinding(
      input.findingId,
      input.validationRunId,
      input.projectId,
      organization.id,
    );
  }

  async generatePreview(input: GenerateSuggestionCommand): Promise<AiFixSuggestionRecord> {
    const organization = await this.authorizeScope(input, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    await this.aiAccess?.require(input.userId, organization.id, input.projectId, true);

    const { finding, conversionJob } = await this.loadFindingAndConversion(
      input.findingId,
      input.validationRunId,
      input.projectId,
      organization.id,
    );

    const targetFiles = await this.storage.readFiles(conversionJob.resultReference!);
    const targetFile = this.resolveTargetFile(finding, targetFiles);
    const originalContent = targetFile.content.toString('utf8').replace(/\r\n/g, '\n');
    const artifactSha256 = this.sha256(originalContent);

    const sourceFiles = conversionJob.inputReference
      ? (await this.storage.readFiles(conversionJob.inputReference)).map((f) => ({
          path: f.relativePath,
          content: f.content.toString('utf8'),
        }))
      : [];

    const focusStart = finding.targetLocation?.startLine;
    const focusEnd = finding.targetLocation?.endLine;
    const originalSnippet = this.extractOriginalSnippet(originalContent, focusStart, focusEnd);

    let aiResponse;
    try {
      aiResponse = await this.gateway.generateSuggestedFix({
        actorUserId: input.userId,
        organizationId: organization.id,
        organization,
        projectId: input.projectId,
        conversionJobId: conversionJob.id,
        validationRunId: input.validationRunId,
        findingId: finding.id,
        conversionType: conversionJob.conversionType,
        targetFilePath: targetFile.relativePath,
        targetContent: originalContent,
        sourceFiles,
        findingTitle: finding.title,
        findingCategory: finding.category,
        findingExplanation: finding.explanation,
        expectedBehavior: finding.expectedBehavior,
        actualBehavior: finding.actualBehavior,
        findingSuggestion: finding.suggestion,
        focusLineStart: focusStart,
        focusLineEnd: focusEnd,
        fieldName: finding.fieldName,
        reviewerInstruction: input.instruction,
        authorizeProviderCall: async () => {
          await this.aiAccess?.require(input.userId, organization.id, input.projectId, true);
        },
      });
    } catch (error) {
      if (error instanceof ValidationExecutionError) {
        throw new UnprocessableEntityException({
          code: error.code,
          message: error.message,
        });
      }
      throw error;
    }

    const proposedContent = this.mergeSnippetSafely(
      originalContent,
      aiResponse.proposedSnippet,
      focusStart,
      focusEnd,
    );

    const retentionDays = this.config.get<number>('AI_VALIDATION_ARTIFACT_RETENTION_DAYS') ?? 30;
    const expiresAt = new Date(Date.now() + retentionDays * 86_400_000);

    return this.suggestions.create({
      organizationId: organization.id,
      projectId: input.projectId,
      conversionJobId: conversionJob.id,
      validationRunId: input.validationRunId,
      findingId: finding.id,
      targetFilePath: targetFile.relativePath,
      artifactSha256,
      originalContent,
      proposedContent,
      originalSnippet,
      proposedSnippet: aiResponse.proposedSnippet,
      explanation: aiResponse.explanation,
      patchSummary: aiResponse.patchSummary,
      provider: aiResponse.provider,
      model: aiResponse.model,
      redactionCount: aiResponse.redactionCount,
      minimizedSourceChars: aiResponse.minimizedSourceChars,
      minimizedTargetChars: aiResponse.minimizedTargetChars,
      originalTargetChars: aiResponse.originalTargetChars,
      status: 'PENDING_REVIEW',
      createdBy: input.userId,
      expiresAt,
    });
  }

  async validateSuggestion(input: SuggestionActionCommand): Promise<AiFixSuggestionRecord> {
    const organization = await this.authorizeScope(input, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    await this.aiAccess?.require(input.userId, organization.id, input.projectId, true);
    const suggestion = await this.loadSuggestion(input.suggestionId, input.projectId, organization.id);
    if (suggestion.validationRunId !== input.validationRunId) {
      throw new NotFoundException({ code: 'AI_SUGGESTION_NOT_FOUND', message: 'Suggestion not found' });
    }
    if (suggestion.status === 'REJECTED' || suggestion.status === 'APPROVED_APPLIED') {
      throw new ConflictException({
        code: 'AI_SUGGESTION_FINALIZED',
        message: 'Cannot validate an already finalized suggestion',
      });
    }

    const { conversionJob } = await this.loadFindingAndConversion(
      suggestion.findingId,
      suggestion.validationRunId,
      input.projectId,
      organization.id,
    );

    const liveTargets = await this.storage.readFiles(conversionJob.resultReference!);
    const liveFile = liveTargets.find(
      (f) => f.relativePath.replace(/\\/g, '/') === suggestion.targetFilePath.replace(/\\/g, '/'),
    );
    const liveContent = liveFile?.content.toString('utf8').replace(/\r\n/g, '\n');
    if (!liveFile || !liveContent || this.sha256(liveContent) !== suggestion.artifactSha256) {
      await this.suggestions.updateValidationOutcome({
        id: suggestion.id,
        projectId: input.projectId,
        organizationId: organization.id,
        status: 'STALE',
      });
      throw new ConflictException({
        code: 'AI_SUGGESTION_STALE',
        message: 'Target code has changed since this suggestion was generated',
      });
    }

    const sourceFiles = conversionJob.inputReference
      ? await this.storage.readFiles(conversionJob.inputReference)
      : [];
    const { validationReport, buildReport } = await this.runIsolatedVerification(
      conversionJob.conversionType,
      suggestion,
      liveTargets,
      sourceFiles,
    );

    const nextStatus =
      validationReport.passed && buildReport.passed ? 'VALIDATED' : 'VALIDATION_FAILED';
    const updated = await this.suggestions.updateValidationOutcome({
      id: suggestion.id,
      projectId: input.projectId,
      organizationId: organization.id,
      status: nextStatus,
      validationReport,
      buildReport,
    });

    await this.safeAudit({
      actorUserId: input.userId,
      organizationId: organization.id,
      action: nextStatus === 'VALIDATED' ? 'AI_SUGGESTION_VALIDATED' : 'AI_SUGGESTION_VALIDATION_FAILED',
      resourceType: 'ai_fix_suggestion',
      resourceId: suggestion.id,
      metadata: {
        projectId: input.projectId,
        findingId: suggestion.findingId,
        validationPassed: validationReport.passed,
        buildPassed: buildReport.passed,
      },
    });

    return updated!;
  }

  async applySuggestion(input: SuggestionActionCommand): Promise<AiFixSuggestionRecord> {
    if (input.confirmApply !== true) {
      throw new BadRequestException({
        code: 'AI_SUGGESTION_CONFIRMATION_REQUIRED',
        message: 'Explicit human approval confirmation is required to apply an AI suggested fix',
      });
    }

    const organization = await this.authorizeScope(input, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    await this.aiAccess?.require(input.userId, organization.id, input.projectId, true);
    if (!this.mutation) throw new ServiceUnavailableException('Versioned artifact mutation is unavailable');
    const suggestion = await this.loadSuggestion(input.suggestionId, input.projectId, organization.id);
    if (suggestion.validationRunId !== input.validationRunId) {
      throw new NotFoundException({ code: 'AI_SUGGESTION_NOT_FOUND', message: 'Suggestion not found' });
    }
    if (suggestion.status === 'APPROVED_APPLIED') return suggestion;
    if (suggestion.status !== 'VALIDATED') {
      throw new BadRequestException({
        code: 'AI_SUGGESTION_NOT_VALIDATED',
        message: 'Suggestion must pass isolated validation and build checks before applying',
      });
    }

    const { finding, conversionJob } = await this.loadFindingAndConversion(
      suggestion.findingId,
      suggestion.validationRunId,
      input.projectId,
      organization.id,
    );
    if (finding.status !== ValidationFindingStatus.PENDING) {
      throw new ConflictException({
        code: 'VALIDATION_FINDING_ALREADY_REVIEWED',
        message: 'Finding has already been reviewed or resolved',
      });
    }

    const previousResultReference = conversionJob.resultReference!;
    const currentTargets = await this.storage.readFiles(previousResultReference);
    const normalizedTargetPath = suggestion.targetFilePath.replace(/\\/g, '/');
    const liveFile = currentTargets.find(
      (f) => f.relativePath.replace(/\\/g, '/') === normalizedTargetPath,
    );
    const liveContent = liveFile?.content.toString('utf8').replace(/\r\n/g, '\n');
    if (!liveFile || !liveContent || this.sha256(liveContent) !== suggestion.artifactSha256) {
      await this.suggestions.markStatus(
        suggestion.id,
        input.projectId,
        organization.id,
        'STALE',
      );
      throw new ConflictException({
        code: 'AI_SUGGESTION_STALE',
        message: 'Target code changed before applying; regenerate and revalidate the suggestion',
      });
    }

    const updatedFiles = currentTargets.map((f) =>
      f.relativePath.replace(/\\/g, '/') === normalizedTargetPath
        ? { relativePath: f.relativePath, content: Buffer.from(suggestion.proposedContent, 'utf8') }
        : { relativePath: f.relativePath, content: f.content },
    );

    const newResultReference = await this.storage.writeFiles(
      `org/${organization.id}/project/${input.projectId}/results/${conversionJob.id}-ai-fix`,
      updatedFiles,
    );

    await this.aiAccess?.require(input.userId, organization.id, input.projectId, true);
    await this.mutation.apply(suggestion, input.userId, previousResultReference, newResultReference,
      input.reviewNote?.trim() || `Applied validated AI suggestion ${suggestion.id}`);

    await this.safeAudit({
      actorUserId: input.userId,
      organizationId: organization.id,
      action: 'AI_SUGGESTION_APPLIED',
      resourceType: 'ai_fix_suggestion',
      resourceId: suggestion.id,
      metadata: {
        projectId: input.projectId,
        conversionJobId: conversionJob.id,
        findingId: finding.id,
        previousResultReference,
        appliedResultReference: newResultReference,
      },
    });

    return this.loadSuggestion(suggestion.id, input.projectId, organization.id);
  }

  async rejectSuggestion(input: SuggestionActionCommand): Promise<AiFixSuggestionRecord> {
    const organization = await this.authorizeScope(input, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    const suggestion = await this.loadSuggestion(input.suggestionId, input.projectId, organization.id);
    if (suggestion.validationRunId !== input.validationRunId) {
      throw new NotFoundException({ code: 'AI_SUGGESTION_NOT_FOUND', message: 'Suggestion not found' });
    }
    if (suggestion.status === 'APPROVED_APPLIED') {
      throw new ConflictException({
        code: 'AI_SUGGESTION_ALREADY_APPLIED',
        message: 'Cannot reject an already applied suggestion; use rollback instead',
      });
    }

    const rejected = await this.suggestions.markRejected({
      id: suggestion.id,
      projectId: input.projectId,
      organizationId: organization.id,
      reviewedBy: input.userId,
      reviewedAt: new Date(),
    });

    await this.safeAudit({
      actorUserId: input.userId,
      organizationId: organization.id,
      action: 'AI_SUGGESTION_REJECTED',
      resourceType: 'ai_fix_suggestion',
      resourceId: suggestion.id,
      metadata: {
        projectId: input.projectId,
        findingId: suggestion.findingId,
      },
    });

    return rejected!;
  }

  async rollbackSuggestion(input: SuggestionActionCommand): Promise<AiFixSuggestionRecord> {
    const organization = await this.authorizeScope(input, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    await this.aiAccess?.require(input.userId, organization.id, input.projectId, true);
    if (!this.mutation) throw new ServiceUnavailableException('Versioned artifact mutation is unavailable');
    const suggestion = await this.loadSuggestion(input.suggestionId, input.projectId, organization.id);
    if (suggestion.validationRunId !== input.validationRunId || suggestion.status !== 'APPROVED_APPLIED' ||
        !suggestion.previousResultReference || !suggestion.appliedResultReference) {
      throw new BadRequestException({
        code: 'AI_SUGGESTION_ROLLBACK_UNAVAILABLE',
        message: 'Only an applied suggestion with a stored previous version can be rolled back',
      });
    }

    await this.mutation.rollback(suggestion);

    await this.safeAudit({
      actorUserId: input.userId,
      organizationId: organization.id,
      action: 'AI_SUGGESTION_ROLLED_BACK',
      resourceType: 'ai_fix_suggestion',
      resourceId: suggestion.id,
      metadata: {
        projectId: input.projectId,
        conversionJobId: suggestion.conversionJobId,
        restoredResultReference: suggestion.previousResultReference,
      },
    });

    return this.loadSuggestion(suggestion.id, input.projectId, organization.id);
  }

  private async authorizeScope(
    input: { userId: string; organizationHeader?: string; projectId: string },
    allowedRoles: OrganizationRole[] = [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
      OrganizationRole.VIEWER,
    ],
  ) {
    const organization = await this.organizationContext.resolve(
      input.userId,
      input.organizationHeader,
      input.projectId,
    );
    this.authorization.require(organization, input.userId, allowedRoles);
    await this.projects.getForOrganization(input.projectId, organization.id);
    await this.projectAccess.requireAssignment(input.userId, organization.id, input.projectId);
    return organization;
  }

  private async loadFindingAndConversion(
    findingId: string,
    validationRunId: string,
    projectId: string,
    organizationId: string,
  ): Promise<{ finding: ValidationFindingRecord; conversionJob: ConversionJobRecord }> {
    const run = await this.validationRuns.findById(validationRunId, projectId, organizationId);
    if (!run) {
      throw new NotFoundException({ code: 'VALIDATION_RUN_NOT_FOUND', message: 'Validation run not found' });
    }
    const finding = await this.validationFindings.findById(
      findingId,
      validationRunId,
      projectId,
      organizationId,
    );
    if (!finding) {
      throw new NotFoundException({ code: 'VALIDATION_FINDING_NOT_FOUND', message: 'Finding not found' });
    }
    const conversionJob = await this.conversionJobs.findById(finding.conversionJobId, organizationId);
    if (!conversionJob || conversionJob.projectId !== projectId || !conversionJob.resultReference) {
      throw new NotFoundException({
        code: 'VALIDATION_CONVERSION_NOT_FOUND',
        message: 'Conversion output artifacts were not found',
      });
    }
    if (run.artifactFingerprint && run.artifactFingerprint !== validationArtifactFingerprint(conversionJob)) {
      throw new ConflictException({ code: 'VALIDATION_ARTIFACT_OUTDATED', message: 'Validate the current code version first' });
    }
    return { finding, conversionJob };
  }

  private async loadSuggestion(
    suggestionId: string,
    projectId: string,
    organizationId: string,
  ): Promise<AiFixSuggestionRecord> {
    const suggestion = await this.suggestions.findById(suggestionId, projectId, organizationId);
    if (!suggestion) {
      throw new NotFoundException({ code: 'AI_SUGGESTION_NOT_FOUND', message: 'AI suggestion not found' });
    }
    return suggestion;
  }

  private resolveTargetFile(finding: ValidationFindingRecord, files: StoredFile[]): StoredFile {
    const requestedPath = finding.targetLocation?.file?.replace(/\\/g, '/');
    if (requestedPath) {
      if (requestedPath.includes('..') || path.isAbsolute(requestedPath)) {
        throw new BadRequestException({
          code: 'AI_SUGGESTION_INVALID_TARGET_PATH',
          message: 'Finding references an invalid target path',
        });
      }
      const match = files.find(
        (f) =>
          f.relativePath.replace(/\\/g, '/') === requestedPath ||
          f.relativePath.replace(/\\/g, '/').endsWith(`/${requestedPath}`),
      );
      if (match) return match;
    }

    const codeFile = files.find((f) => /\.(java|tsx|ts|jsx|js)$/i.test(f.relativePath));
    if (!codeFile) {
      throw new NotFoundException({
        code: 'AI_SUGGESTION_TARGET_NOT_FOUND',
        message: 'Target deliverable file for this finding could not be resolved',
      });
    }
    return codeFile;
  }

  private extractOriginalSnippet(
    fullContent: string,
    startLine?: number,
    endLine?: number,
  ): string {
    const lines = fullContent.split('\n');
    if (lines.length <= 60 || !startLine) {
      return fullContent;
    }
    const from = Math.max(0, startLine - 16);
    const to = Math.min(lines.length, (endLine ?? startLine) + 15);
    return lines.slice(from, to).join('\n');
  }

  private mergeSnippetSafely(
    originalContent: string,
    proposedSnippet: string,
    startLine?: number,
    endLine?: number,
  ): string {
    const cleanProposed = proposedSnippet
      .replace(/^\d+\s*\|\s?/gm, '')
      .replace(/\r\n/g, '\n');
    const originalLines = originalContent.split('\n');
    if (originalLines.length <= 60 || !startLine) {
      return cleanProposed;
    }
    const from = Math.max(0, startLine - 16);
    const to = Math.min(originalLines.length, (endLine ?? startLine) + 15);
    return [
      ...originalLines.slice(0, from),
      ...cleanProposed.split('\n'),
      ...originalLines.slice(to),
    ].join('\n');
  }

  private async runIsolatedVerification(
    conversionType: ConversionType,
    suggestion: AiFixSuggestionRecord,
    liveTargets: StoredFile[],
    sourceFiles: StoredFile[],
  ): Promise<{
    validationReport: SuggestionValidationReport;
    buildReport: SuggestionBuildReport;
  }> {
    const checkedAt = new Date();
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'alsm-fix-verify-'));
    try {
      const targetRel = suggestion.targetFilePath.replace(/\\/g, '/');
      const candidatePath = path.resolve(tempDir, targetRel);
      if (!candidatePath.startsWith(path.resolve(tempDir) + path.sep)) {
        throw new BadRequestException({
          code: 'AI_SUGGESTION_INVALID_TARGET_PATH',
          message: 'Unsafe candidate target path',
        });
      }
      await fs.promises.mkdir(path.dirname(candidatePath), { recursive: true });
      await fs.promises.writeFile(candidatePath, suggestion.proposedContent, 'utf8');

      // 1. Deterministic rule validation against candidate code + primary source file
      const primarySource = sourceFiles[0];
      const validationDiagnostics: string[] = [];
      let ruleIssues = 0;

      if (primarySource) {
        const srcArg = {
          path: primarySource.relativePath,
          content: primarySource.content.toString('utf8'),
        };
        const tgtArg = { path: targetRel, content: suggestion.proposedContent };
        if (
          conversionType === ConversionType.BMS_DSPF_TO_FRONTEND ||
          conversionType === ConversionType.BMS_DSPF_TO_REACT
        ) {
          const bmsResult = this.bmsRules.validate(srcArg, tgtArg);
          const critical = bmsResult.findings.filter((f) => f.severity === 'CRITICAL');
          ruleIssues = critical.length;
          critical.slice(0, 5).forEach((f) => validationDiagnostics.push(f.explanation));
        } else {
          const cobolResult = this.cobolRules.validate(srcArg, tgtArg);
          const critical = cobolResult.findings.filter((f) => f.severity === 'CRITICAL');
          ruleIssues = critical.length;
          critical.slice(0, 5).forEach((f) => validationDiagnostics.push(f.explanation));
        }
      }

      // 2. Isolated syntax & structural build verification (no code execution)
      const buildResult = this.verifyCandidateSyntax(targetRel, suggestion.proposedContent, liveTargets.length);

      return {
        validationReport: {
          passed: ruleIssues === 0,
          issueCount: ruleIssues,
          diagnostics: validationDiagnostics,
          checkedAt,
        },
        buildReport: {
          passed: buildResult.passed,
          compiler: buildResult.compiler,
          diagnostics: buildResult.diagnostics,
          checkedAt,
        },
      };
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private verifyCandidateSyntax(
    filePath: string,
    content: string,
    _bundleSize: number,
  ): { passed: boolean; compiler: string; diagnostics: string[] } {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx') {
      const result = ts.transpileModule(content, {
        fileName: path.basename(filePath),
        reportDiagnostics: true,
        compilerOptions: {
          jsx: ext === '.tsx' || ext === '.jsx' ? ts.JsxEmit.ReactJSX : ts.JsxEmit.None,
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
        },
      });
      const diagnostics = (result.diagnostics ?? []).map((d) =>
        ts.flattenDiagnosticMessageText(d.messageText, ' '),
      );
      return {
        passed: diagnostics.length === 0,
        compiler: 'typescript-isolated-transpiler',
        diagnostics: diagnostics.slice(0, 10),
      };
    }

    // Java syntax / structural verification in isolated analyzer
    const diagnostics = this.checkBalancedDelimitersAndJavaStructure(content);
    return {
      passed: diagnostics.length === 0,
      compiler: 'java-isolated-syntax-verifier',
      diagnostics,
    };
  }

  private checkBalancedDelimitersAndJavaStructure(source: string): string[] {
    const errors: string[] = [];
    let curly = 0;
    let paren = 0;
    let inSingle = false;
    let inDouble = false;
    let inLineComment = false;
    let inBlockComment = false;

    for (let i = 0; i < source.length; i++) {
      const ch = source[i];
      const next = source[i + 1];
      if (inLineComment) {
        if (ch === '\n') inLineComment = false;
        continue;
      }
      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          i++;
        }
        continue;
      }
      if (!inSingle && !inDouble) {
        if (ch === '/' && next === '/') {
          inLineComment = true;
          i++;
          continue;
        }
        if (ch === '/' && next === '*') {
          inBlockComment = true;
          i++;
          continue;
        }
      }
      if (ch === "'" && !inDouble && source[i - 1] !== '\\') {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle && source[i - 1] !== '\\') {
        inDouble = !inDouble;
        continue;
      }
      if (inSingle || inDouble) continue;
      if (ch === '{') curly++;
      else if (ch === '}') {
        curly--;
        if (curly < 0) errors.push('Unmatched closing brace "}"');
      } else if (ch === '(') paren++;
      else if (ch === ')') {
        paren--;
        if (paren < 0) errors.push('Unmatched closing parenthesis ")"');
      }
    }

    if (inSingle || inDouble) errors.push('Unterminated string or character literal');
    if (inBlockComment) errors.push('Unterminated block comment');
    if (curly !== 0) errors.push('Unbalanced curly braces "{ }"');
    if (paren !== 0) errors.push('Unbalanced parentheses "( )"');
    if (!/\b(?:class|interface|enum|record)\s+[A-Za-z_][A-Za-z0-9_]*/.test(source)) {
      errors.push('Missing Java type declaration (class/interface/enum)');
    }
    return errors;
  }

  private sha256(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }

  private async safeAudit(input: {
    actorUserId?: string;
    organizationId?: string;
    action: string;
    resourceType: string;
    resourceId?: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    if (!this.auditRepository) return;
    const stringMetadata = input.metadata
      ? Object.fromEntries(
          Object.entries(input.metadata)
            .filter(([, value]) => value !== undefined && value !== null)
            .map(([key, value]) => [key, String(value)]),
        )
      : undefined;
    try {
      await this.auditRepository.append({
        actorUserId: input.actorUserId,
        organizationId: input.organizationId,
        action: input.action,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        metadata: stringMetadata,
      });
    } catch {
      // Never block user workflow on audit fallback
    }
  }
}
