import { MeetingRequest, MeetingRequestSchema } from './modules/meetings/infrastructure/meeting-request.schema';
import { MeetingRequestService } from './modules/meetings/application/meeting-request.service';
import { CustomerMeetingsService } from './modules/meetings/application/customer-meetings.service';
import { MeetingRequestController } from './modules/meetings/presentation/meeting-request.controller';
import { TaxLookupController } from './modules/organizations/presentation/tax-lookup.controller';
import { OrganizationMembersController } from './modules/organizations/presentation/organization-members.controller';
import { OrganizationAiPolicyController } from './modules/organizations/presentation/organization-ai-policy.controller';
import { OrganizationAiPolicyService } from './modules/organizations/application/organization-ai-policy.service';
import { OrganizationLegalProfileService } from './modules/organizations/application/organization-legal-profile.service';
import { OrganizationMembersService } from './modules/organizations/application/organization-members.service';
import {
  OrganizationInvitation,
  OrganizationInvitationSchema,
} from './modules/organizations/infrastructure/organization-invitation.schema';
import { TaxIdLookupAdapter } from './modules/organizations/infrastructure/tax-id-lookup.adapter';
import { TAX_LOOKUP_PROVIDER } from './modules/organizations/domain/tax-lookup-provider.port';
import { OrganizationUsageService } from './modules/billing/application/organization-usage.service';
import { OrganizationUsageController } from './modules/billing/presentation/organization-usage.controller';
import { Lead, LeadSchema } from './modules/crm/infrastructure/lead.schema';
import { LEAD_REPOSITORY } from './modules/crm/domain/lead.types';
import { MongoLeadRepository } from './modules/crm/infrastructure/mongo-lead.repository';
import {
  ContractAccessGrant,
  ContractAccessGrantSchema,
  ContractInvitation,
  ContractInvitationSchema,
  PublicInvitationRateLimit,
  PublicInvitationRateLimitSchema,
} from './modules/crm/infrastructure/contract-invitation.schema';
import { CONTRACT_INVITATION_REPOSITORY } from './modules/crm/domain/contract-invitation.types';
import { MongoContractInvitationRepository } from './modules/crm/infrastructure/mongo-contract-invitation.repository';
import { ContractInvitationsController } from './modules/crm/presentation/contract-invitations.controller';
import { ProspectInvitationsController } from './modules/crm/presentation/prospect-invitations.controller';
import { ContractInvitationAccessService } from './modules/crm/application/contract-invitation-access.service';
import { PublicInvitationRateLimitService } from './modules/crm/application/public-invitation-rate-limit.service';
import { CreateContractInvitationService } from './modules/crm/application/create-contract-invitation.service';
import { ListContractInvitationsService } from './modules/crm/application/list-contract-invitations.service';
import { ResendContractInvitationService } from './modules/crm/application/resend-contract-invitation.service';
import { RevokeContractInvitationService } from './modules/crm/application/revoke-contract-invitation.service';
import { ResolveContractInvitationService } from './modules/crm/application/resolve-contract-invitation.service';
import { RegisterProspectService } from './modules/crm/application/register-prospect.service';
import { AcceptContractInvitationService } from './modules/crm/application/accept-contract-invitation.service';
import { ContractAggregate, ContractAggregateSchema, ContractVersion, ContractVersionSchema } from './modules/crm/infrastructure/contract-aggregate.schema';
import { CONTRACT_AGGREGATE_REPOSITORY } from './modules/crm/domain/contract-aggregate.types';
import { MongoContractAggregateRepository } from './modules/crm/infrastructure/mongo-contract-aggregate.repository';
import { CONTRACT_AGGREGATE_UNIT_OF_WORK } from './modules/crm/application/contract-aggregate-unit-of-work.port';
import { MongoContractAggregateUnitOfWork } from './modules/crm/infrastructure/mongo-contract-aggregate.unit-of-work';
import { ContractAggregateService } from './modules/crm/application/contract-aggregate.service';
import { ContractAggregateController } from './modules/crm/presentation/contract-aggregate.controller';
import { EnterpriseContractService } from './modules/crm/application/enterprise-contract.service';
import { ContractPaymentReminderJob } from './modules/crm/application/contract-payment-reminder.job';
import { ContractBillingService } from './modules/crm/application/contract-billing.service';
import { ContractBillingController } from './modules/crm/presentation/contract-billing.controller';
import { EnterpriseContractPdfService } from './modules/crm/application/enterprise-contract-pdf.service';
import { EnterpriseContractController } from './modules/crm/presentation/enterprise-contract.controller';
import { ContractSigningOrchestrationService } from './modules/crm/application/contract-signing-orchestration.service';
import { ContractSigningWebhookService } from './modules/crm/application/contract-signing-webhook.service';
import { ContractEvidencePipelineService } from './modules/crm/infrastructure/contract-evidence-pipeline.service';
import { ContractSigningReconciliationJob } from './modules/crm/infrastructure/contract-signing-reconciliation.job';
import { ContractSigningWebhookController } from './modules/crm/presentation/contract-signing-webhook.controller';
import { ContractNotificationEmailOutbox, ContractNotificationEmailOutboxSchema } from './modules/crm/infrastructure/contract-notification-email-outbox.schema';
import { CONTRACT_NOTIFICATION_EMAIL_OUTBOX_REPOSITORY } from './modules/crm/domain/contract-notification-email-outbox.types';
import { MongoContractNotificationEmailOutboxRepository } from './modules/crm/infrastructure/mongo-contract-notification-email-outbox.repository';
import { ContractNotificationEmailOutboxWorker } from './modules/crm/infrastructure/contract-notification-email-outbox.worker';
import { ContractTemplateVersionDocument, ContractTemplateVersionSchema } from './modules/crm/infrastructure/contract-template.schema';
import { CONTRACT_TEMPLATE_REPOSITORY } from './modules/crm/domain/contract-template.types';
import { MongoContractTemplateRepository } from './modules/crm/infrastructure/mongo-contract-template.repository';
import { CONTRACT_TEMPLATE_UNIT_OF_WORK } from './modules/crm/application/contract-template-unit-of-work.port';
import { MongoContractTemplateUnitOfWork } from './modules/crm/infrastructure/mongo-contract-template.unit-of-work';
import { ContractTemplateService } from './modules/crm/application/contract-template.service';
import { ContractTemplateController } from './modules/crm/presentation/contract-template.controller';
import { ContractReviewDocumentService } from './modules/crm/application/contract-review-document.service';
import { CONTRACT_SIGNING_PROVIDER } from './modules/crm/domain/contract-signing-provider.port';
import { UnconfiguredContractSigningProviderAdapter } from './modules/crm/infrastructure/unconfigured-contract-signing-provider.adapter';
import { VnptEContractClient } from './modules/crm/infrastructure/vnpt-econtract.client';
import { DemoContractSigningProviderAdapter } from './modules/crm/infrastructure/demo-contract-signing-provider.adapter';
import { VnptContractSigningProviderAdapter } from './modules/crm/infrastructure/vnpt-contract-signing-provider.adapter';
import { ConfigService } from '@nestjs/config';
import { UploadSession, UploadSessionSchema } from './modules/conversions/infrastructure/upload-session.schema';
import { UPLOAD_PROCESSING_DISPATCHER, UploadSessionService } from './modules/conversions/application/upload-session.service';
import { UploadProcessingWorker } from './modules/conversions/infrastructure/upload-processing.worker';
import { BuildArtifact, BuildArtifactSchema } from './modules/conversions/infrastructure/build-artifact.schema';
import { ArtifactBuilderService } from './modules/conversions/application/artifact-builder.service';
import { BUILD_ARTIFACT_DISPATCHER, BuildArtifactService } from './modules/conversions/application/build-artifact.service';
import { ReadyToRunPrebuildService } from './modules/conversions/application/ready-to-run-prebuild.service';
import { BuildArtifactWorker } from './modules/conversions/infrastructure/build-artifact.worker';
import { CONTRACT_INVITATION_UNIT_OF_WORK } from './modules/crm/application/contract-invitation-unit-of-work.port';
import { MongoContractInvitationUnitOfWork } from './modules/crm/infrastructure/mongo-contract-invitation.unit-of-work';
import { SALES_PERFORMANCE_SOURCE } from './modules/crm/domain/sales-performance-source.port';
import { MongoSalesPerformanceSource } from './modules/crm/infrastructure/mongo-sales-performance.source';
import { SALES_UNIT_OF_WORK } from './modules/crm/application/sales-unit-of-work.port';
import { MongoSalesUnitOfWork } from './modules/crm/infrastructure/mongo-sales-unit-of-work';
import { SALES_REVENUE_REPOSITORY } from './modules/billing/domain/sales-revenue.port';
import { MongoSalesRevenueRepository } from './modules/billing/infrastructure/persistence/mongo-sales-revenue.repository';
import { SALES_TEAM_ADMINISTRATION } from './modules/teams/domain/sales-team-administration.port';
import { SalesTeamAdministrationService } from './modules/teams/application/sales-team-administration.service';
import { CreateSalesLeadService } from './modules/crm/application/create-sales-lead.service';
import { ReassignSalesLeadService } from './modules/crm/application/reassign-sales-lead.service';
import { ConvertSalesLeadService } from './modules/crm/application/convert-sales-lead.service';
import { RecordSalesRevenueService } from './modules/crm/application/record-sales-revenue.service';
import { GetSalesLeadService } from './modules/crm/application/get-sales-lead.service';
import { SalesController } from './modules/crm/presentation/sales.controller';
import { SalesCrmController } from './modules/crm/presentation/sales-crm.controller';
import { SalesCrmService } from './modules/crm/application/sales-crm.service';
import { CrmConversationController } from './modules/crm/presentation/crm-conversation.controller';
import { CrmConversationService } from './modules/crm/application/crm-conversation.service';
import { CrmChatWebSocketService } from './modules/crm/infrastructure/crm-chat.websocket';
import { CrmConversation, CrmConversationSchema } from './modules/crm/infrastructure/crm-conversation.schema';
import { CrmConversationMessage, CrmConversationMessageSchema } from './modules/crm/infrastructure/crm-conversation-message.schema';
import { CreateContractService } from './modules/crm/application/create-contract.service';
import { ActivateCrmLeadService } from './modules/crm/application/activate-crm-lead.service';
import { ReviewDiscountService } from './modules/crm/application/review-discount.service';
import { AdminModule } from './modules/admin/admin.module';
import { BankAccountModule } from './modules/bank-accounts/bank-account.module';
import { SupportEngagementModule } from './modules/support-engagement/support-engagement.module';
import { WorkforceModule } from './modules/workforce/workforce.module';

import { CurrentSessionGuard } from './shared/security/current-session.guard';
import { SessionAssuranceModule } from './modules/auth/session-assurance.module';
import { Connection, Model } from 'mongoose';
import { TEAM_UNIT_OF_WORK } from './modules/teams/application/team-unit-of-work.port';
import { MongoTeamUnitOfWork } from './modules/teams/infrastructure/mongo-team-unit-of-work';
import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { Team, TeamSchema } from './modules/teams/infrastructure/team.schema';
import { MongoTeamRepository } from './modules/teams/infrastructure/mongo-team.repository';
import { TEAM_REPOSITORY } from './modules/teams/domain/team.types';
import { TeamAccessService } from './modules/teams/application/team-access.service';
import { SaveTeamService } from './modules/teams/application/save-team.service';
import { ListManagedTeamsService } from './modules/teams/application/list-managed-teams.service';
import { TeamsController } from './modules/teams/presentation/teams.controller';
import { GetTeamAdministrationService } from './modules/teams/application/get-team-administration.service';
import { ListOrganizationTeamMembersService } from './modules/teams/application/list-organization-team-members.service';
import { SearchSalesTeamMemberCandidatesService } from './modules/teams/application/search-sales-team-member-candidates.service';
import { AddExistingSalesTeamMembersService } from './modules/teams/application/add-existing-sales-team-members.service';
import { GetSalesTeamPerformanceService } from './modules/teams/application/get-sales-team-performance.service';
import { TeamReportsController } from './modules/teams/presentation/team-reports.controller';
import { TeamJobAssignment, TeamJobAssignmentSchema } from './modules/teams/infrastructure/team-job-assignment.schema';
import { MongoTeamJobAssignmentRepository } from './modules/teams/infrastructure/mongo-team-job-assignment.repository';
import { TEAM_JOB_ASSIGNMENTS } from './modules/teams/domain/team-job-assignment.types';
import { AssignTeamJobService } from './modules/teams/application/assign-team-job.service';
import { RevokeTeamJobService } from './modules/teams/application/revoke-team-job.service';
import { ListTeamJobAssignmentsService } from './modules/teams/application/list-team-job-assignments.service';
import { GetTeamWorkloadService } from './modules/teams/application/get-team-workload.service';
import { TeamJobAssignmentsController } from './modules/teams/presentation/team-job-assignments.controller';
import { CONVERSION_WORKLOAD } from './modules/conversions/domain/conversion-workload.port';
import { MongoConversionWorkloadReader } from './modules/conversions/infrastructure/mongo-conversion-workload.reader';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { getConnectionToken, getModelToken, MongooseModule } from '@nestjs/mongoose';
import { environmentValidationSchema } from './config/environment.validation';
import { RequestIdMiddleware } from './shared/logging/request-id.middleware';
import { RequestIpMiddleware } from './shared/logging/request-ip.middleware';
import { JwtAuthGuard } from './shared/security/jwt-auth.guard';
import { PermissionsGuard } from './shared/security/permissions.guard';
import { User, UserSchema } from './modules/users/infrastructure/user.schema';
import {
  Organization,
  OrganizationSchema,
} from './modules/organizations/infrastructure/organization.schema';
import {
  EngagementType,
  EngagementTypeSchema,
} from './modules/organizations/infrastructure/engagement-type.schema';
import { UserSession, UserSessionSchema } from './modules/auth/infrastructure/user-session.schema';
import {
  PasswordReset,
  PasswordResetSchema,
} from './modules/auth/infrastructure/password-reset.schema';
import {
  EmailVerification,
  EmailVerificationSchema,
} from './modules/auth/infrastructure/email-verification.schema';
import { AuditLog, AuditLogSchema } from './modules/audit/infrastructure/audit-log.schema';
import { Project, ProjectSchema } from './modules/projects/infrastructure/project.schema';
import {
  ConversionRequest,
  ConversionRequestSchema,
} from './modules/conversions/infrastructure/conversion-request.schema';
import { ConversionRequestService } from './modules/conversions/application/conversion-request.service';
import { ConversionRequestController } from './modules/conversions/presentation/conversion-request.controller';
import {
  DeliverableDocument,
  DeliverableSchema,
} from './modules/conversions/infrastructure/deliverable.schema';
import { DeliverableService } from './modules/conversions/application/deliverable.service';
import { DeliverablesController } from './modules/conversions/presentation/deliverable.controller';
import {
  InternalWorkingFileDocument,
  InternalWorkingFileSchema,
} from './modules/conversions/infrastructure/internal-working-file.schema';
import { InternalWorkingFileService } from './modules/conversions/application/internal-working-file.service';
import { InternalWorkingFilesController } from './modules/conversions/presentation/internal-working-file.controller';
import {
  ConversionJob,
  ConversionJobSchema,
} from './modules/conversions/infrastructure/conversion-job.schema';
import {
  AiRemediationRun,
  AiRemediationRunSchema,
} from './modules/conversions/infrastructure/ai-remediation-run.schema';
import {
  FieldMapping,
  FieldMappingSchema,
} from './modules/conversions/infrastructure/field-mapping.schema';
import {
  MethodMapping,
  MethodMappingSchema,
} from './modules/conversions/infrastructure/method-mapping.schema';
import { Meeting, MeetingSchema } from './modules/meetings/infrastructure/meeting.schema';
import { MEETING_REPOSITORY } from './modules/meetings/domain/meeting.types';
import { MongoMeetingRepository } from './modules/meetings/infrastructure/mongo-meeting.repository';
import { CreateMeetingService } from './modules/meetings/application/create-meeting.service';
import { ListMeetingsService } from './modules/meetings/application/list-meetings.service';
import { ManageMeetingService } from './modules/meetings/application/manage-meeting.service';
import { MeetingController } from './modules/meetings/presentation/meeting.controller';
import { LEAD_REPOSITORY as UC58_LEAD_REPOSITORY } from './modules/leads/domain/lead.types';
import { MongoLeadRepository as MongoUc58LeadRepository } from './modules/leads/infrastructure/mongo-lead.repository';
import {
  Lead as Uc58Lead,
  LeadSchema as Uc58LeadSchema,
  UC58_LEAD_MODEL,
} from './modules/leads/infrastructure/lead.schema';
import { ListLeadsService } from './modules/leads/application/list-leads.service';
import { CreateLeadService } from './modules/leads/application/create-lead.service';
import { UpdateLeadStatusService } from './modules/leads/application/update-lead-status.service';
import { SendQuoteService } from './modules/leads/application/send-quote.service';
import { LogPhoneCallService } from './modules/leads/application/log-phone-call.service';
import { ScheduleDemoService } from './modules/leads/application/schedule-demo.service';
import { SEND_QUOTE_UNIT_OF_WORK } from './modules/leads/application/send-quote-unit-of-work.port';
import { MongoSendQuoteUnitOfWork } from './modules/leads/infrastructure/mongo-send-quote.unit-of-work';
import { LeadController } from './modules/leads/presentation/lead.controller';
import { Partner, PartnerSchema } from './modules/partners/infrastructure/partner.schema';
import { PARTNER_REPOSITORY } from './modules/partners/domain/partner.types';
import { MongoPartnerRepository } from './modules/partners/infrastructure/mongo-partner.repository';
import { CreatePartnerService } from './modules/partners/application/create-partner.service';
import { ListPartnersService } from './modules/partners/application/list-partners.service';
import { PartnerController } from './modules/partners/presentation/partner.controller';
import { MailService } from './shared/mail/mail.service';
import { GoogleCalendarService } from './shared/google/google-calendar.service';
import { ErrorLog, ErrorLogSchema } from './modules/conversions/infrastructure/error-log.schema';
import {
  ValidationRun,
  ValidationRunSchema,
} from './modules/validation/infrastructure/validation-run.schema';
import {
  ValidationFinding,
  ValidationFindingSchema,
} from './modules/validation/infrastructure/validation-finding.schema';
import {
  AiFixSuggestion,
  AiFixSuggestionSchema,
} from './modules/validation/infrastructure/ai-fix-suggestion.schema';
import {
  ScreenDocument,
  ScreenSchema as ConversionScreenSchema,
} from './modules/conversions/infrastructure/screen.schema';
import { ScreenService as ConversionScreenService } from './modules/conversions/application/screen.service';
import { ScreensController as ConversionScreensController } from './modules/conversions/presentation/screens.controller';
import { Screen, ScreenSchema } from './modules/screens/infrastructure/screen.schema';
import { MongoScreenRepository } from './modules/screens/infrastructure/mongo-screen.repository';
import { ScreenService } from './modules/screens/application/screen.service';
import { ScreensController } from './modules/screens/presentation/screens.controller';
import { SCREEN_REPOSITORY } from './modules/screens/domain/screen.types';
import { MongoErrorLogRepository } from './modules/conversions/infrastructure/mongo-error-log.repository';
import { ErrorLogService } from './modules/conversions/application/error-log.service';
import { ErrorLogController } from './modules/conversions/presentation/error-log.controller';
import { ValidationController } from './modules/validation/presentation/validation.controller';
import { AiValidationOperationsService } from './modules/validation/application/ai-validation-operations.service';
import { ERROR_LOG_REPOSITORY } from './modules/conversions/domain/error-log.types';
import { VALIDATION_RUN_REPOSITORY } from './modules/validation/domain/validation-run.repository';
import { VALIDATION_FINDING_REPOSITORY } from './modules/validation/domain/validation-finding.repository';
import { MongoValidationRunRepository } from './modules/validation/infrastructure/mongo-validation-run.repository';
import { MongoValidationFindingRepository } from './modules/validation/infrastructure/mongo-validation-finding.repository';
import { BmsSanitizerService } from './modules/validation/application/bms-sanitizer.service';
import { BmsRuleValidationService } from './modules/validation/application/bms-rule-validation.service';
import { CobolRuleValidationService } from './modules/validation/application/cobol-rule-validation.service';
import { CobolAiValidatorAdapter } from './modules/validation/infrastructure/cobol-ai-validator.adapter';
import { BmsAiValidatorAdapter } from './modules/validation/infrastructure/bms-ai-validator.adapter';
import { BuildValidationContextService } from './modules/validation/application/build-validation-context.service';
import { ValidationReadService } from './modules/validation/application/validation-read.service';
import { ExecuteAiValidationService } from './modules/validation/application/execute-ai-validation.service';
import { PrepareAiValidationContextService } from './modules/validation/application/prepare-ai-validation-context.service';
import { ValidationSecretRedactorService } from './modules/validation/application/validation-secret-redactor.service';
import { OpenAiValidatorAdapter } from './modules/validation/infrastructure/openai-ai-validator.adapter';
import { GeminiJsonClient } from './modules/validation/infrastructure/gemini-json.client';
import { AiOutboundAccountingService } from './modules/validation/infrastructure/ai-outbound-accounting.service';
import { AiArtifactMutationService } from './modules/validation/infrastructure/ai-artifact-mutation.service';
import { GeminiAiValidatorAdapter } from './modules/validation/infrastructure/gemini-ai-validator.adapter';
import { aiValidatorProvider, bmsAiValidatorProvider } from './modules/validation/infrastructure/ai-validator.provider';
import { AiValidationRuntimeGuard } from './modules/validation/application/ai-validation-runtime.guard';
import { TriggerAiValidationService } from './modules/validation/application/trigger-ai-validation.service';
import { ReconcileValidationRunService } from './modules/validation/application/reconcile-validation-run.service';
import { ReviewValidationFindingService } from './modules/validation/application/review-validation-finding.service';
import { ApplyAiFixService } from './modules/validation/application/apply-ai-fix.service';
import { AiSuggestedFixService } from './modules/validation/application/ai-suggested-fix.service';
import { AiSecurityGatewayService } from './modules/validation/application/ai-security-gateway.service';
import { AiProjectAuthorizationService } from './modules/validation/application/ai-project-authorization.service';
import { ContextMinimizationService } from './modules/validation/application/context-minimization.service';
import { UniversalAiSanitizerService } from './modules/validation/application/universal-ai-sanitizer.service';
import { OpenAiResponsesClient } from './modules/validation/infrastructure/openai-responses.client';
import { AI_FIX_SUGGESTION_REPOSITORY } from './modules/validation/domain/ai-fix-suggestion.repository';
import { MongoAiFixSuggestionRepository } from './modules/validation/infrastructure/mongo-ai-fix-suggestion.repository';
import { VALIDATION_QUEUE } from './modules/validation/domain/validation-queue.port';
import { BullMqValidationQueue } from './modules/validation/infrastructure/bullmq-validation.queue';
import { ValidationWorkerRunner } from './modules/validation/infrastructure/validation-worker.runner';
import { USER_REPOSITORY } from './modules/users/domain/user.repository';
import { MongoUserRepository } from './modules/users/infrastructure/mongo-user.repository';
import { ORGANIZATION_REPOSITORY } from './modules/organizations/domain/organization.repository';
import { MongoOrganizationRepository } from './modules/organizations/infrastructure/mongo-organization.repository';
import { SESSION_REPOSITORY } from './modules/auth/domain/session.repository';
import { MongoSessionRepository } from './modules/auth/infrastructure/mongo-session.repository';
import { AUDIT_REPOSITORY } from './modules/audit/domain/audit.repository';
import { MongoAuditRepository } from './modules/audit/infrastructure/mongo-audit.repository';
import { PROJECT_REPOSITORY } from './modules/projects/domain/project.types';
import { MongoProjectRepository } from './modules/projects/infrastructure/mongo-project.repository';
import {
  CONVERSION_ENGINE,
  COBOL_BATCH_SOURCE,
  CONVERSION_JOB_REPOSITORY,
  CONVERSION_QUEUE,
} from './modules/conversions/domain/conversion-job.types';
import { MongoConversionJobRepository } from './modules/conversions/infrastructure/mongo-conversion-job.repository';
import { BullMqConversionQueue } from './modules/conversions/infrastructure/bullmq-conversion.queue';
import { STORAGE_PORT } from './shared/storage/storage.port';
import { LocalDiskStorageAdapter } from './shared/storage/local-disk-storage.adapter';
import { BmsDspfConversionAdapter } from './modules/conversions/infrastructure/bms-dspf-conversion.adapter';
import { CobolJavaConversionAdapter } from './modules/conversions/infrastructure/cobol-java-conversion.adapter';
import { CobolSourceSnapshot } from './modules/conversions/infrastructure/cobol-source-snapshot';
import { ConversionEngineRouter } from './modules/conversions/infrastructure/conversion-engine.router';
import { UploadConversionSourceService } from './modules/conversions/application/upload-conversion-source.service';
import { ConversionSourceController } from './modules/conversions/presentation/conversion-source.controller';
import { GetConversionResultService } from './modules/conversions/application/get-conversion-result.service';
import { FIELD_MAPPING_REPOSITORY } from './modules/conversions/domain/field-mapping.types';
import { MongoFieldMappingRepository } from './modules/conversions/infrastructure/mongo-field-mapping.repository';
import { GetFieldMappingService } from './modules/conversions/application/get-field-mapping.service';
import { SaveFieldMappingService } from './modules/conversions/application/save-field-mapping.service';
import { SaveScreenCodeService } from './modules/conversions/application/save-screen-code.service';
import { FieldMappingController } from './modules/conversions/presentation/field-mapping.controller';
import { METHOD_MAPPING_REPOSITORY } from './modules/conversions/domain/method-mapping.types';
import { MongoMethodMappingRepository } from './modules/conversions/infrastructure/mongo-method-mapping.repository';
import { GetMethodMappingService } from './modules/conversions/application/get-method-mapping.service';
import { SaveMethodMappingService } from './modules/conversions/application/save-method-mapping.service';
import { MethodMappingController } from './modules/conversions/presentation/method-mapping.controller';
import { OnboardUserService } from './modules/users/application/onboard-user.service';
import { UpdateUserStatusService } from './modules/users/application/update-user-status.service';
import { UserOffboardingService } from './modules/users/application/user-offboarding.service';
import { UsersController } from './modules/users/presentation/users.controller';
import { UserOffboardingApprovalService } from './modules/users/application/user-offboarding-approval.service';
import { OffboardingApprovalController } from './modules/users/presentation/offboarding-approval.controller';
import {
  OffboardingRequest,
  OffboardingRequestSchema,
} from './modules/users/infrastructure/offboarding-request.schema';
import { OFFBOARDING_REQUEST_REPOSITORY } from './modules/users/domain/offboarding-request.types';
import { MongoOffboardingRequestRepository } from './modules/users/infrastructure/mongo-offboarding-request.repository';
import { AuthService } from './modules/auth/application/auth.service';
import { ListActiveSessionsService } from './modules/auth/application/list-active-sessions.service';
import { RevokeSessionService } from './modules/auth/application/revoke-session.service';
import { ConfirmMfaSetupService } from './modules/auth/application/confirm-mfa-setup.service';
import { MFA_SECURITY } from './modules/auth/application/mfa-security.port';
import { StartMfaSetupService } from './modules/auth/application/start-mfa-setup.service';
import { MfaSecurityService } from './modules/auth/infrastructure/mfa-security.service';
import { ForgotPasswordService } from './modules/auth/application/forgot-password.service';
import { ResetPasswordService } from './modules/auth/application/reset-password.service';
import { ChangePasswordService } from './modules/auth/application/change-password.service';
import { SetPasswordService } from './modules/auth/application/set-password.service';
import { EMAIL_PORT } from './modules/auth/domain/email.port';
import { EMAIL_VERIFICATION_PORT } from './modules/auth/domain/email-verification.port';

import { SmtpEmailAdapter } from './modules/auth/infrastructure/smtp-email.adapter';
import { PASSWORD_RESET_REPOSITORY } from './modules/auth/domain/password-reset.repository';
import { MongoPasswordResetRepository } from './modules/auth/infrastructure/mongo-password-reset.repository';
import { EMAIL_VERIFICATION_REPOSITORY } from './modules/auth/domain/email-verification.repository';
import { MongoEmailVerificationRepository } from './modules/auth/infrastructure/mongo-email-verification.repository';
import { EmailVerificationService } from './modules/auth/application/email-verification.service';
import { SMS_VERIFICATION_PORT } from './modules/auth/domain/sms-verification.port';
import { PHONE_VERIFICATION_REPOSITORY } from './modules/auth/domain/phone-verification.repository';
import { MongoPhoneVerificationRepository } from './modules/auth/infrastructure/mongo-phone-verification.repository';
import { UnconfiguredSmsAdapter } from './modules/auth/infrastructure/unconfigured-sms.adapter';
import { PhoneVerificationService } from './modules/auth/application/phone-verification.service';
import {
  PhoneVerification,
  PhoneVerificationSchema,
} from './modules/auth/infrastructure/phone-verification.schema';
import { AuthController } from './modules/auth/presentation/auth.controller';
import { PhoneVerificationController } from './modules/auth/presentation/phone-verification.controller';
import { OrganizationAuthorizationService } from './modules/organizations/application/organization-authorization.service';
import { OrganizationContextService } from './modules/organizations/application/organization-context.service';
import { ProjectService } from './modules/projects/application/project.service';
import { ProjectsController } from './modules/projects/presentation/projects.controller';
import {
  ResourceTransferRequest,
  ResourceTransferRequestSchema,
} from './modules/projects/infrastructure/resource-transfer-request.schema';
import { RESOURCE_TRANSFER_REQUEST_REPOSITORY } from './modules/projects/domain/resource-transfer-request.types';
import { MongoResourceTransferRequestRepository } from './modules/projects/infrastructure/mongo-resource-transfer-request.repository';
import { ResourceTransferApprovalService } from './modules/projects/application/resource-transfer-approval.service';
import { ResourceTransferController } from './modules/projects/presentation/resource-transfer.controller';
import { ConversionJobService } from './modules/conversions/application/conversion-job.service';
import { ConversionProjectAccessService } from './modules/conversions/application/conversion-project-access.service';
import { ConversionsController } from './modules/conversions/presentation/conversions.controller';
import { HealthController } from './modules/health/health.controller';
import { ConversionWorkerRunner } from './modules/conversions/infrastructure/conversion-worker.runner';
import { ExportCodeService } from './modules/conversions/application/export-code.service';
import { ExportController } from './modules/conversions/presentation/export.controller';
import { PartnerExportController } from './modules/conversions/presentation/partner-export.controller';
import { SupportPatchController } from './modules/conversions/presentation/support-patch.controller';
import { ConversionSupportPatchService } from './modules/conversions/application/conversion-support-patch.service';
import {
  SupportPatch,
  SupportPatchSchema,
} from './modules/conversions/infrastructure/support-patch.schema';
import { MongoSupportPatchRepository } from './modules/conversions/infrastructure/mongo-support-patch.repository';
import { SUPPORT_PATCH_REPOSITORY } from './modules/conversions/domain/support-patch.types';
import { PartnerBundleService } from './modules/conversions/application/partner-bundle.service';
import { PublishPartnerExportService } from './modules/conversions/application/publish-partner-export.service';
import {
  ExportBundle,
  ExportBundleSchema,
} from './modules/conversions/infrastructure/export-bundle.schema';
import { MongoExportBundleRepository } from './modules/conversions/infrastructure/mongo-export-bundle.repository';
import { MongoExportPublicationUnitOfWork } from './modules/conversions/infrastructure/mongo-export-publication.unit-of-work';
import {
  EXPORT_BUNDLE_REPOSITORY,
  EXPORT_PUBLICATION_UNIT_OF_WORK,
} from './modules/conversions/domain/export.types';
import {
  Subscription,
  SubscriptionSchema,
} from './modules/billing/infrastructure/subscription.schema';
import { Invoice, InvoiceSchema } from './modules/billing/infrastructure/invoice.schema';
import { Payment, PaymentSchema } from './modules/billing/infrastructure/payment.schema';
import { Plan, PlanSchema } from './modules/billing/infrastructure/plan.schema';
import { BankConfig, BankConfigSchema } from './modules/billing/infrastructure/bank-config.schema';
import { BillingService } from './modules/billing/application/billing.service';
import { InvoicePaymentService } from './modules/billing/application/invoice-payment.service';
import { PaymentService } from './modules/billing/application/payment.service';
import { UsageService } from './modules/billing/application/usage.service';
import { BillingController } from './modules/billing/presentation/billing.controller';
import { PaymentController } from './modules/billing/presentation/payment.controller';
import {
  BANK_CONFIG_REPOSITORY,
  BILLING_USAGE_REPOSITORY,
  INVOICE_REPOSITORY,
  PAYMENT_REPOSITORY,
  PLAN_REPOSITORY,
  QUOTE_REQUEST_REPOSITORY,
  SUBSCRIPTION_REPOSITORY,
} from './modules/billing/domain/billing.repository.interface';
import { MongoSubscriptionRepository } from './modules/billing/infrastructure/persistence/mongo-subscription.repository';
import { MongoInvoiceRepository } from './modules/billing/infrastructure/persistence/mongo-invoice.repository';
import { MongoPaymentRepository } from './modules/billing/infrastructure/persistence/mongo-payment.repository';
import { MongoPlanRepository } from './modules/billing/infrastructure/persistence/mongo-plan.repository';
import { MongoBankConfigRepository } from './modules/billing/infrastructure/persistence/mongo-bank-config.repository';
import { MongoBillingUsageRepository } from './modules/billing/infrastructure/persistence/mongo-billing-usage.repository';
import { MongoQuoteRequestRepository } from './modules/billing/infrastructure/persistence/mongo-quote-request.repository';
import {
  QuoteRequest,
  QuoteRequestSchema,
} from './modules/billing/infrastructure/quote-request.schema';

import { RbacModule } from './modules/rbac/rbac.module';
import { MenuModule } from './modules/menus/menu.module';

import { VALIDATION_REPOSITORY } from './modules/conversions/domain/validation.types';
import { MongoValidationRepository } from './modules/conversions/infrastructure/mongo-validation.repository';
import { ProjectStaffAllocationService } from './modules/projects/application/project-staff-allocation.service';
import { RuleValidatorService } from './modules/conversions/application/rule-validator.service';
import { LegacyValidationService } from './modules/conversions/application/legacy-validation.service';
import {
  LegacyValidationRun,
  LegacyValidationFinding,
  ValidationRunSchema as LegacyValidationRunSchema,
  ValidationFindingSchema as LegacyValidationFindingSchema,
} from './modules/conversions/infrastructure/validation.schema';
import { ValidationController as RuleValidationController } from './modules/conversions/presentation/validation.controller';
import {
  ConversionQualityReview,
  ConversionQualityReviewSchema,
} from './modules/conversions/infrastructure/conversion-quality-review.schema';
import { CONVERSION_QUALITY_REVIEW_REPOSITORY } from './modules/conversions/domain/conversion-quality-review.types';
import { MongoConversionQualityReviewRepository } from './modules/conversions/infrastructure/mongo-conversion-quality-review.repository';
import { GetConversionQualityReviewService } from './modules/conversions/application/get-conversion-quality-review.service';
import { SubmitConversionQualityReviewService } from './modules/conversions/application/submit-conversion-quality-review.service';
import { QualityReviewController } from './modules/conversions/presentation/quality-review.controller';

import { AuditModule } from './modules/audit/audit.module';
import { ScheduleModule } from '@nestjs/schedule';
import { PendingPaymentCheckJob } from './modules/billing/application/pending-payment-check.job';
import { SystemNotification, SystemNotificationSchema } from './modules/notifications/notification.schema';
import { NotificationsController } from './modules/notifications/notifications.controller';
import { NotificationsService } from './modules/notifications/notifications.service';
import {
  BullMqDataMigrationQueue,
  CobolCopybookParserService,
  DATA_MIGRATION_DATASET_REPOSITORY,
  DATA_MIGRATION_JOB_REPOSITORY,
  DATA_MIGRATION_QUEUE,
  DataMigrationController,
  DataMigrationDatasetDocument,
  DataMigrationDatasetSchema,
  DataMigrationJobDocument,
  DataMigrationJobSchema,
  DataMigrationProjectStateDocument,
  DataMigrationProjectStateSchema,
  DataMigrationService,
  DataMigrationTransformerService,
  DataMigrationWorkerRunner,
  MongoDataMigrationDatasetRepository,
  MongoDataMigrationJobRepository,
  PostgresImportReconcileService,
  RecordParserValidatorService,
  TargetSchemaIntrospectorService,
} from './modules/data-migration';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: process.env.ALSM_RUNTIME_ENV_FILE || '.env',
      validationSchema: environmentValidationSchema,
    }),
    JwtModule.register({ global: true }),
    MongooseModule.forRootAsync({ useFactory: () => ({ uri: process.env.MONGODB_URI }) }),
    SessionAssuranceModule,
    AuditModule,
    MongooseModule.forFeature([
      { name: Lead.name, schema: LeadSchema },
      { name: CrmConversation.name, schema: CrmConversationSchema },
      { name: CrmConversationMessage.name, schema: CrmConversationMessageSchema },
      { name: ContractInvitation.name, schema: ContractInvitationSchema },
      { name: ContractAccessGrant.name, schema: ContractAccessGrantSchema },
      { name: PublicInvitationRateLimit.name, schema: PublicInvitationRateLimitSchema },
      { name: ContractAggregate.name, schema: ContractAggregateSchema },
      { name: ContractVersion.name, schema: ContractVersionSchema },
      { name: ContractNotificationEmailOutbox.name, schema: ContractNotificationEmailOutboxSchema },
      { name: ContractTemplateVersionDocument.name, schema: ContractTemplateVersionSchema },
      { name: UC58_LEAD_MODEL, schema: Uc58LeadSchema },
      { name: User.name, schema: UserSchema },
      { name: Organization.name, schema: OrganizationSchema },
      { name: OrganizationInvitation.name, schema: OrganizationInvitationSchema },
      { name: EngagementType.name, schema: EngagementTypeSchema },
      { name: UserSession.name, schema: UserSessionSchema },
      { name: AuditLog.name, schema: AuditLogSchema },
      { name: Project.name, schema: ProjectSchema },
      { name: ConversionRequest.name, schema: ConversionRequestSchema },
      { name: DeliverableDocument.name, schema: DeliverableSchema },
      { name: InternalWorkingFileDocument.name, schema: InternalWorkingFileSchema },
      { name: ResourceTransferRequest.name, schema: ResourceTransferRequestSchema },
      { name: Team.name, schema: TeamSchema },
      { name: TeamJobAssignment.name, schema: TeamJobAssignmentSchema },
      { name: ConversionJob.name, schema: ConversionJobSchema },
      { name: AiRemediationRun.name, schema: AiRemediationRunSchema },
      { name: Subscription.name, schema: SubscriptionSchema },
      { name: Invoice.name, schema: InvoiceSchema },
      { name: Payment.name, schema: PaymentSchema },
      { name: Plan.name, schema: PlanSchema },
      { name: BankConfig.name, schema: BankConfigSchema },
      { name: PasswordReset.name, schema: PasswordResetSchema },
      { name: EmailVerification.name, schema: EmailVerificationSchema },
      { name: PhoneVerification.name, schema: PhoneVerificationSchema },
      { name: FieldMapping.name, schema: FieldMappingSchema },
      { name: MethodMapping.name, schema: MethodMappingSchema },
      { name: Meeting.name, schema: MeetingSchema },
      { name: MeetingRequest.name, schema: MeetingRequestSchema },
      { name: Partner.name, schema: PartnerSchema },
      { name: ErrorLog.name, schema: ErrorLogSchema },
      { name: ScreenDocument.name, schema: ConversionScreenSchema },
      { name: Screen.name, schema: ScreenSchema },
      { name: UploadSession.name, schema: UploadSessionSchema },
      { name: BuildArtifact.name, schema: BuildArtifactSchema },
      { name: ValidationRun.name, schema: ValidationRunSchema },
      { name: ValidationFinding.name, schema: ValidationFindingSchema },
      { name: AiFixSuggestion.name, schema: AiFixSuggestionSchema },
      { name: LegacyValidationRun.name, schema: LegacyValidationRunSchema },
      { name: LegacyValidationFinding.name, schema: LegacyValidationFindingSchema },
      { name: QuoteRequest.name, schema: QuoteRequestSchema },
      { name: ConversionQualityReview.name, schema: ConversionQualityReviewSchema },
      { name: ExportBundle.name, schema: ExportBundleSchema },
      { name: SupportPatch.name, schema: SupportPatchSchema },
      { name: SystemNotification.name, schema: SystemNotificationSchema },
      { name: OffboardingRequest.name, schema: OffboardingRequestSchema },
      { name: DataMigrationDatasetDocument.name, schema: DataMigrationDatasetSchema },
      { name: DataMigrationJobDocument.name, schema: DataMigrationJobSchema },
      { name: DataMigrationProjectStateDocument.name, schema: DataMigrationProjectStateSchema },
    ]),
    RbacModule,
    MenuModule,
    AdminModule,
    BankAccountModule,
    WorkforceModule,
    SupportEngagementModule,
  ],
  controllers: [
    SalesController,
    SalesCrmController,
    CrmConversationController,
    ContractInvitationsController,
    ProspectInvitationsController,
    ContractAggregateController,
    EnterpriseContractController,
    ContractBillingController,
    ContractSigningWebhookController,
    ContractTemplateController,
    TeamsController,
    TeamReportsController,
    TeamJobAssignmentsController,
    AuthController,
    PhoneVerificationController,
    ProjectsController,
    ConversionRequestController,
    DeliverablesController,
    InternalWorkingFilesController,
    ResourceTransferController,
    ConversionsController,
    QualityReviewController,
    ConversionSourceController,
    ScreensController,
    ConversionScreensController,
    FieldMappingController,
    MethodMappingController,
    MeetingController,
    MeetingRequestController,
    TaxLookupController,
    OrganizationMembersController,
    OrganizationAiPolicyController,
    OrganizationUsageController,
    LeadController,
    PartnerController,
    UsersController,
    OffboardingApprovalController,
    ExportController,
    PartnerExportController,
    SupportPatchController,
    ErrorLogController,
    ValidationController,
    RuleValidationController,
    NotificationsController,
    HealthController,
    BillingController,
    PaymentController,
    DataMigrationController,
  ],
  providers: [
    { provide: LEAD_REPOSITORY, useClass: MongoLeadRepository },
    { provide: CONTRACT_INVITATION_REPOSITORY, useClass: MongoContractInvitationRepository },
    { provide: CONTRACT_INVITATION_UNIT_OF_WORK, useClass: MongoContractInvitationUnitOfWork },
    ContractInvitationAccessService,
    PublicInvitationRateLimitService,
    CreateContractInvitationService,
    ListContractInvitationsService,
    ResendContractInvitationService,
    RevokeContractInvitationService,
    ResolveContractInvitationService,
    RegisterProspectService,
    AcceptContractInvitationService,
    { provide: CONTRACT_AGGREGATE_REPOSITORY, useClass: MongoContractAggregateRepository },
    {
      provide: CONTRACT_NOTIFICATION_EMAIL_OUTBOX_REPOSITORY,
      useClass: MongoContractNotificationEmailOutboxRepository,
    },
    ContractNotificationEmailOutboxWorker,
    { provide: CONTRACT_AGGREGATE_UNIT_OF_WORK, useClass: MongoContractAggregateUnitOfWork },
    ContractAggregateService,
    EnterpriseContractPdfService,
    EnterpriseContractService,
    ContractPaymentReminderJob,
    ContractBillingService,
    ContractSigningOrchestrationService,
    ContractSigningWebhookService,
    ContractEvidencePipelineService,
    ContractSigningReconciliationJob,
    VnptEContractClient,
    {
      provide: CONTRACT_SIGNING_PROVIDER,
      useFactory: (config: ConfigService, vnptClient: VnptEContractClient) => {
        const mode = config.get<string>('CONTRACT_SIGNING_MODE');
        if (mode === 'DEMO') {
          return new DemoContractSigningProviderAdapter();
        }
        if (mode === 'VNPT') {
          return new VnptContractSigningProviderAdapter(vnptClient, config);
        }
        return new UnconfiguredContractSigningProviderAdapter();
      },
      inject: [ConfigService, VnptEContractClient],
    },
    ContractReviewDocumentService,
    { provide: CONTRACT_TEMPLATE_REPOSITORY, useClass: MongoContractTemplateRepository },
    { provide: CONTRACT_TEMPLATE_UNIT_OF_WORK, useClass: MongoContractTemplateUnitOfWork },
    ContractTemplateService,
    { provide: SALES_PERFORMANCE_SOURCE, useClass: MongoSalesPerformanceSource },
    { provide: SALES_REVENUE_REPOSITORY, useClass: MongoSalesRevenueRepository },
    { provide: SALES_TEAM_ADMINISTRATION, useClass: SalesTeamAdministrationService },
    CreateSalesLeadService,
    ReassignSalesLeadService,
    ConvertSalesLeadService,
    RecordSalesRevenueService,
    GetSalesLeadService,
    SalesCrmService,
    CrmConversationService,
    CrmChatWebSocketService,
    CreateContractService,
    ActivateCrmLeadService,
    ReviewDiscountService,
    NotificationsService,
    {
      provide: SALES_UNIT_OF_WORK,
      inject: [
        getConnectionToken(),
        getModelToken(Lead.name),
        getModelToken(Payment.name),
        getModelToken(AuditLog.name),
      ],
      useFactory: (
        connection: Connection,
        leads: Model<Lead>,
        payments: Model<Payment>,
        audits: Model<AuditLog>,
      ) =>
        new MongoSalesUnitOfWork(
          connection,
          new MongoLeadRepository(leads),
          (session, selectedConnection) =>
            new MongoSalesRevenueRepository(payments).inTransaction(session, selectedConnection),
          (session, selectedConnection) =>
            new MongoAuditRepository(audits).inTransaction(session, selectedConnection),
        ),
    },
    {
      provide: TEAM_UNIT_OF_WORK,
      inject: [
        getConnectionToken(),
        getModelToken(Team.name),
        getModelToken(TeamJobAssignment.name),
        getModelToken(AuditLog.name),
      ],
      useFactory: (
        connection: Connection,
        teams: Model<Team>,
        assignments: Model<TeamJobAssignment>,
        audits: Model<AuditLog>,
      ) =>
        new MongoTeamUnitOfWork(
          connection,
          new MongoTeamRepository(teams),
          new MongoTeamJobAssignmentRepository(assignments),
          (session, selectedConnection) =>
            new MongoAuditRepository(audits).inTransaction(session, selectedConnection),
        ),
    },
    TeamAccessService,
    GetTeamAdministrationService,
    ListOrganizationTeamMembersService,
    SearchSalesTeamMemberCandidatesService,
    AddExistingSalesTeamMembersService,
    GetSalesTeamPerformanceService,
    AssignTeamJobService,
    RevokeTeamJobService,
    ListTeamJobAssignmentsService,
    GetTeamWorkloadService,
    { provide: TEAM_JOB_ASSIGNMENTS, useClass: MongoTeamJobAssignmentRepository },
    { provide: CONVERSION_WORKLOAD, useClass: MongoConversionWorkloadReader },
    SaveTeamService,
    ListManagedTeamsService,
    { provide: TEAM_REPOSITORY, useClass: MongoTeamRepository },
    ScreenService,
    JwtAuthGuard,
    CurrentSessionGuard,
    PermissionsGuard,
    AuthService,
    ListActiveSessionsService,
    RevokeSessionService,
    StartMfaSetupService,
    ConfirmMfaSetupService,
    MfaSecurityService,
    ForgotPasswordService,
    ResetPasswordService,
    ChangePasswordService,
    SetPasswordService,
    EmailVerificationService,
    SmtpEmailAdapter,

    OrganizationContextService,
    OrganizationAuthorizationService,
    ProjectService,
    ConversionRequestService,
    DeliverableService,
    InternalWorkingFileService,
    ProjectStaffAllocationService,
    ConversionJobService,
    ConversionProjectAccessService,
    UploadConversionSourceService,
    UploadSessionService,
    UploadProcessingWorker,
    { provide: UPLOAD_PROCESSING_DISPATCHER, useExisting: UploadProcessingWorker },
    ArtifactBuilderService,
    BuildArtifactService,
    ReadyToRunPrebuildService,
    BuildArtifactWorker,
    { provide: BUILD_ARTIFACT_DISPATCHER, useExisting: BuildArtifactWorker },
    GetConversionResultService,
    GetConversionQualityReviewService,
    SubmitConversionQualityReviewService,
    ConversionScreenService,
    MongoScreenRepository,
    GetFieldMappingService,
    SaveFieldMappingService,
    SaveScreenCodeService,
    GetMethodMappingService,
    SaveMethodMappingService,
    OnboardUserService,
    UpdateUserStatusService,
    UserOffboardingService,
    UserOffboardingApprovalService,
    { provide: OFFBOARDING_REQUEST_REPOSITORY, useClass: MongoOffboardingRequestRepository },
    RuleValidatorService,
    LegacyValidationService,
    ExportCodeService,
    PartnerBundleService,
    ConversionSupportPatchService,
    { provide: SUPPORT_PATCH_REPOSITORY, useClass: MongoSupportPatchRepository },
    PublishPartnerExportService,
    { provide: EXPORT_BUNDLE_REPOSITORY, useClass: MongoExportBundleRepository },
    {
      provide: EXPORT_PUBLICATION_UNIT_OF_WORK,
      inject: [
        getConnectionToken(),
        getModelToken(Project.name),
        getModelToken(Partner.name),
        getModelToken(ExportBundle.name),
        getModelToken(AuditLog.name),
      ],
      useFactory: (
        connection: Connection,
        projects: Model<Project>,
        partners: Model<Partner>,
        bundles: Model<ExportBundle>,
        audits: Model<AuditLog>,
      ) =>
        new MongoExportPublicationUnitOfWork(
          connection,
          projects,
          partners,
          bundles,
          (session, selectedConnection) =>
            new MongoAuditRepository(audits).inTransaction(session, selectedConnection),
        ),
    },
    ErrorLogService,
    BuildValidationContextService,
    PrepareAiValidationContextService,
    ValidationSecretRedactorService,
    ExecuteAiValidationService,
    ValidationReadService,
    AiValidationRuntimeGuard,
    TriggerAiValidationService,
    ReconcileValidationRunService,
    ReviewValidationFindingService,
    ApplyAiFixService,
    UniversalAiSanitizerService,
    ContextMinimizationService,
    OpenAiResponsesClient,
    AiSecurityGatewayService,
    AiProjectAuthorizationService,
    AiSuggestedFixService,
    MongoAiFixSuggestionRepository,
    { provide: AI_FIX_SUGGESTION_REPOSITORY, useExisting: MongoAiFixSuggestionRepository },
    ValidationWorkerRunner,
    OpenAiValidatorAdapter,
    GeminiJsonClient,
    AiOutboundAccountingService,
    AiArtifactMutationService,
    AiValidationOperationsService,
    GeminiAiValidatorAdapter,
    BmsSanitizerService,
    BmsRuleValidationService,
    BmsAiValidatorAdapter,
    CobolRuleValidationService,
    CobolAiValidatorAdapter,
    aiValidatorProvider,
    bmsAiValidatorProvider,
    MongoErrorLogRepository,
    ConversionWorkerRunner,
    BillingService,
    InvoicePaymentService,
    PaymentService,
    UsageService,
    PendingPaymentCheckJob,
    MongoSubscriptionRepository,
    MongoInvoiceRepository,
    MongoPaymentRepository,
    MongoPlanRepository,
    MongoBankConfigRepository,
    LocalDiskStorageAdapter,
    BmsDspfConversionAdapter,
    CobolJavaConversionAdapter,
    CobolSourceSnapshot,
    { provide: COBOL_BATCH_SOURCE, useExisting: CobolSourceSnapshot },
    { provide: MFA_SECURITY, useExisting: MfaSecurityService },
    { provide: USER_REPOSITORY, useClass: MongoUserRepository },
    { provide: ORGANIZATION_REPOSITORY, useClass: MongoOrganizationRepository },
    { provide: SESSION_REPOSITORY, useClass: MongoSessionRepository },
    { provide: AUDIT_REPOSITORY, useClass: MongoAuditRepository },
    { provide: PROJECT_REPOSITORY, useClass: MongoProjectRepository },
    {
      provide: RESOURCE_TRANSFER_REQUEST_REPOSITORY,
      useClass: MongoResourceTransferRequestRepository,
    },
    ResourceTransferApprovalService,
    { provide: CONVERSION_JOB_REPOSITORY, useClass: MongoConversionJobRepository },
    {
      provide: CONVERSION_QUALITY_REVIEW_REPOSITORY,
      useClass: MongoConversionQualityReviewRepository,
    },
    { provide: VALIDATION_REPOSITORY, useClass: MongoValidationRepository },
    { provide: SUBSCRIPTION_REPOSITORY, useClass: MongoSubscriptionRepository },
    { provide: INVOICE_REPOSITORY, useClass: MongoInvoiceRepository },
    { provide: PAYMENT_REPOSITORY, useClass: MongoPaymentRepository },
    { provide: PLAN_REPOSITORY, useClass: MongoPlanRepository },
    { provide: BANK_CONFIG_REPOSITORY, useClass: MongoBankConfigRepository },
    { provide: FIELD_MAPPING_REPOSITORY, useClass: MongoFieldMappingRepository },
    { provide: METHOD_MAPPING_REPOSITORY, useClass: MongoMethodMappingRepository },
    { provide: MEETING_REPOSITORY, useClass: MongoMeetingRepository },
    { provide: PARTNER_REPOSITORY, useClass: MongoPartnerRepository },
    CreatePartnerService,
    ListPartnersService,
    CreateMeetingService,
    ListMeetingsService,
    ManageMeetingService,
    MeetingRequestService,
    CustomerMeetingsService,
    OrganizationUsageService,
    TaxIdLookupAdapter,
    { provide: TAX_LOOKUP_PROVIDER, useClass: TaxIdLookupAdapter },
    OrganizationLegalProfileService,
    OrganizationMembersService,
    OrganizationAiPolicyService,
    { provide: UC58_LEAD_REPOSITORY, useClass: MongoUc58LeadRepository },
    {
      provide: SEND_QUOTE_UNIT_OF_WORK,
      inject: [getConnectionToken(), getModelToken(UC58_LEAD_MODEL), getModelToken(AuditLog.name)],
      useFactory: (connection: Connection, leads: Model<Uc58Lead>, audits: Model<AuditLog>) =>
        new MongoSendQuoteUnitOfWork(
          connection,
          new MongoUc58LeadRepository(leads),
          (session, selectedConnection) =>
            new MongoAuditRepository(audits).inTransaction(session, selectedConnection),
        ),
    },
    ListLeadsService,
    CreateLeadService,
    UpdateLeadStatusService,
    SendQuoteService,
    LogPhoneCallService,
    ScheduleDemoService,
    MailService,
    GoogleCalendarService,
    { provide: ERROR_LOG_REPOSITORY, useExisting: MongoErrorLogRepository },
    { provide: VALIDATION_RUN_REPOSITORY, useClass: MongoValidationRunRepository },
    { provide: VALIDATION_FINDING_REPOSITORY, useClass: MongoValidationFindingRepository },
    { provide: VALIDATION_QUEUE, useClass: BullMqValidationQueue },
    { provide: SCREEN_REPOSITORY, useExisting: MongoScreenRepository },
    { provide: CONVERSION_QUEUE, useClass: BullMqConversionQueue },
    { provide: CONVERSION_ENGINE, useClass: ConversionEngineRouter },
    { provide: STORAGE_PORT, useExisting: LocalDiskStorageAdapter },
    { provide: EMAIL_PORT, useClass: SmtpEmailAdapter },
    { provide: BILLING_USAGE_REPOSITORY, useClass: MongoBillingUsageRepository },
    { provide: PASSWORD_RESET_REPOSITORY, useClass: MongoPasswordResetRepository },
    { provide: EMAIL_VERIFICATION_REPOSITORY, useClass: MongoEmailVerificationRepository },
    { provide: EMAIL_VERIFICATION_PORT, useExisting: EmailVerificationService },
    { provide: PHONE_VERIFICATION_REPOSITORY, useClass: MongoPhoneVerificationRepository },
    { provide: SMS_VERIFICATION_PORT, useClass: UnconfiguredSmsAdapter },
    PhoneVerificationService,
    MongoQuoteRequestRepository,
    { provide: QUOTE_REQUEST_REPOSITORY, useClass: MongoQuoteRequestRepository },
    CobolCopybookParserService,
    TargetSchemaIntrospectorService,
    RecordParserValidatorService,
    DataMigrationTransformerService,
    PostgresImportReconcileService,
    DataMigrationService,
    DataMigrationWorkerRunner,
    MongoDataMigrationDatasetRepository,
    MongoDataMigrationJobRepository,
    { provide: DATA_MIGRATION_DATASET_REPOSITORY, useExisting: MongoDataMigrationDatasetRepository },
    { provide: DATA_MIGRATION_JOB_REPOSITORY, useExisting: MongoDataMigrationJobRepository },
    { provide: DATA_MIGRATION_QUEUE, useClass: BullMqDataMigrationQueue },
  ],
  exports: [ConversionWorkerRunner, ValidationWorkerRunner, DataMigrationWorkerRunner],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIpMiddleware, RequestIdMiddleware).forRoutes('*');
  }
}
