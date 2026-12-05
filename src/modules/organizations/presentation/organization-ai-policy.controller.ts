import { Body, Controller, Get, Headers, Param, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn } from 'class-validator';
import { JwtAuthGuard } from '../../../shared/security/jwt-auth.guard';
import { CurrentSessionGuard } from '../../../shared/security/current-session.guard';
import { CurrentUser } from '../../../shared/security/current-user.decorator';
import { AuthenticatedUser } from '../../../shared/logging/request-id.middleware';
import { OrganizationAiPolicyService } from '../application/organization-ai-policy.service';
import { OrganizationAiProcessingPolicy } from '../domain/organization.repository';

export class UpdateOrganizationAiPolicyDto {
  @IsIn(['RULE_BASED_ONLY', 'EXTERNAL_AI_ALLOWED'])
  aiProcessingPolicy!: OrganizationAiProcessingPolicy;

  @IsBoolean()
  aiValidationEnabled!: boolean;

  @IsBoolean()
  aiSuggestedFixEnabled!: boolean;
}

@ApiTags('Organization AI Privacy Policy')
@ApiBearerAuth()
@ApiHeader({ name: 'x-organization-id', required: false })
@UseGuards(JwtAuthGuard, CurrentSessionGuard)
@Controller()
export class OrganizationAiPolicyController {
  constructor(private readonly policyService: OrganizationAiPolicyService) {}

  @Get('organization/ai-policy')
  @ApiOperation({ summary: 'Get AI privacy policy for current customer organization' })
  getCurrentPolicy(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationHeader?: string,
  ) {
    return this.policyService.getPolicy(user.userId, organizationHeader);
  }

  @Patch('organization/ai-policy')
  @ApiOperation({ summary: 'Update AI privacy policy for current customer organization (Owner/Admin)' })
  updateCurrentPolicy(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateOrganizationAiPolicyDto,
    @Headers('x-organization-id') organizationHeader?: string,
  ) {
    return this.policyService.updatePolicy({
      userId: user.userId,
      organizationId: organizationHeader,
      aiProcessingPolicy: dto.aiProcessingPolicy,
      aiValidationEnabled: dto.aiValidationEnabled,
      aiSuggestedFixEnabled: dto.aiSuggestedFixEnabled,
    });
  }

  @Get('organizations/:organizationId/ai-policy')
  @ApiOperation({ summary: 'Get AI privacy policy for an organization' })
  getOrgPolicy(
    @CurrentUser() user: AuthenticatedUser,
    @Param('organizationId') organizationId: string,
    @Headers('x-organization-id') organizationHeader?: string,
  ) {
    const resolvedOrg = organizationId === 'current' ? organizationHeader : organizationId;
    return this.policyService.getPolicy(user.userId, resolvedOrg);
  }

  @Patch('organizations/:organizationId/ai-policy')
  @ApiOperation({ summary: 'Update AI privacy policy for an organization (Owner/Admin)' })
  updateOrgPolicy(
    @CurrentUser() user: AuthenticatedUser,
    @Param('organizationId') organizationId: string,
    @Body() dto: UpdateOrganizationAiPolicyDto,
    @Headers('x-organization-id') organizationHeader?: string,
  ) {
    const resolvedOrg = organizationId === 'current' ? organizationHeader : organizationId;
    return this.policyService.updatePolicy({
      userId: user.userId,
      organizationId: resolvedOrg,
      aiProcessingPolicy: dto.aiProcessingPolicy,
      aiValidationEnabled: dto.aiValidationEnabled,
      aiSuggestedFixEnabled: dto.aiSuggestedFixEnabled,
    });
  }
}
