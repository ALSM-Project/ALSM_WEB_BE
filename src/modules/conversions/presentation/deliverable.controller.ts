import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../shared/security/jwt-auth.guard';
import { PermissionsGuard } from '../../../shared/security/permissions.guard';
import { RequireAnyPermissions } from '../../../shared/security/require-permissions.decorator';
import { CurrentUser } from '../../../shared/security/current-user.decorator';
import { AuthenticatedUser } from '../../../shared/logging/request-id.middleware';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { EffectivePermissionsService } from '../../rbac/application/effective-permissions.service';
import { DeliverableService } from '../application/deliverable.service';
import {
  CreateDeliverableCandidateDto,
  ReviewDeliverableDto,
  TeamLeadReviewDeliverableDto,
} from './deliverable.dto';

const INTERNAL_ROLES = [
  'ADMIN',
  'PLATFORM_ADMIN',
  'TEAM_LEAD',
  'STAFF',
  'CONVERSION_STAFF',
  'ENGINEER',
  'SUPPORT',
];

@ApiTags('Deliverables')
@ApiBearerAuth()
@ApiHeader({
  name: 'x-organization-id',
  required: false,
  description: 'Optional organization context',
})
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('deliverables')
export class DeliverablesController {
  constructor(
    private readonly deliverables: DeliverableService,
    private readonly orgContext: OrganizationContextService,
    @Optional() private readonly effectivePermissions?: EffectivePermissionsService,
  ) {}

  private async isInternal(user: AuthenticatedUser): Promise<boolean> {
    if (user.isPlatformAdmin) return true;
    const roles = this.effectivePermissions
      ? await this.effectivePermissions.getUserRoles(user.userId)
      : (user.roles ?? []);
    return roles.some((r: string) => INTERNAL_ROLES.includes(r.toUpperCase()));
  }

  private async isTeamLeadOrAdmin(user: AuthenticatedUser): Promise<boolean> {
    if (user.isPlatformAdmin) return true;
    const roles = this.effectivePermissions
      ? await this.effectivePermissions.getUserRoles(user.userId)
      : (user.roles ?? []);
    return roles.some((r: string) =>
      ['ADMIN', 'PLATFORM_ADMIN', 'SYSTEM_ADMIN', 'TEAM_LEAD'].includes(r.toUpperCase()),
    );
  }

  @Get()
  @ApiOperation({
    summary:
      'List deliverables (Web3 customer gets published only; Web2 staff gets all)',
  })
  @ApiQuery({
    name: 'projectId',
    required: false,
    description: 'Filter deliverables by project',
  })
  @ApiResponse({ status: 200, description: 'List of deliverables' })
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationHeader?: string,
    @Query('projectId') projectId?: string,
  ) {
    const internal = await this.isInternal(user);
    let orgId = '';
    try {
      const org = await this.orgContext.resolve(user.userId, organizationHeader);
      orgId = org.id;
    } catch (err) {
      if (!internal) {
        throw err;
      }
      // Internal staff without customer org membership may inspect by projectId.
      orgId = '';
    }
    return this.deliverables.listForOrganization(orgId, projectId, internal);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get details of a specific deliverable' })
  @ApiParam({ name: 'id', description: 'Deliverable ID' })
  @ApiResponse({ status: 200, description: 'Deliverable details' })
  async getById(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationHeader?: string,
  ) {
    const internal = await this.isInternal(user);
    let orgId = '';
    try {
      const org = await this.orgContext.resolve(user.userId, organizationHeader);
      orgId = org.id;
    } catch (err) {
      if (!internal) {
        throw err;
      }
      orgId = '';
    }
    return this.deliverables.getById(id, orgId, internal);
  }

  @Post()
  @RequireAnyPermissions(
    'partner_project.update',
    'partner_project.manage_files',
    'conversions.execute',
    'conversion_result.export',
    'teams.manage',
    'organizations.manage',
  )
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Upload/Create a deliverable candidate (Staff or Lead)' })
  @ApiResponse({ status: 201, description: 'Deliverable candidate registered' })
  async createCandidate(
    @Body() dto: CreateDeliverableCandidateDto,
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationHeader?: string,
  ) {
    if (!(await this.isInternal(user))) {
      throw new ForbiddenException('Only internal ALSM staff can create deliverable candidates');
    }
    let orgId = '';
    try {
      const org = await this.orgContext.resolve(user.userId, organizationHeader);
      orgId = org.id;
    } catch {
      orgId = organizationHeader || '';
    }
    return this.deliverables.createCandidate(dto, user, orgId);
  }

  @Post(':id/team-lead-review')
  @RequireAnyPermissions('teams.manage', 'organizations.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Team Lead review candidate (Approve or Request Revision)' })
  @ApiParam({ name: 'id', description: 'Deliverable ID' })
  @ApiResponse({ status: 200, description: 'Deliverable reviewed by Team Lead' })
  async teamLeadReview(
    @Param('id') id: string,
    @Body() dto: TeamLeadReviewDeliverableDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    if (!(await this.isTeamLeadOrAdmin(user))) {
      throw new ForbiddenException('Only a Team Lead or Administrator can review deliverable candidates');
    }
    return this.deliverables.teamLeadReview(
      id,
      user,
      dto.decision,
      dto.notes,
    );
  }

  @Post(':id/publish')
  @RequireAnyPermissions('teams.manage', 'organizations.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Admin/Team Lead publishes approved deliverable to Web3 Customer' })
  @ApiParam({ name: 'id', description: 'Deliverable ID' })
  @ApiResponse({ status: 200, description: 'Deliverable officially published to customer' })
  async publish(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    if (!(await this.isTeamLeadOrAdmin(user))) {
      throw new ForbiddenException('Only a Team Lead or Administrator can publish deliverables');
    }
    return this.deliverables.publish(id, user);
  }

  @Post(':id/review')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Submit customer review (Approve or Request Revision)' })
  @ApiParam({ name: 'id', description: 'Deliverable ID' })
  @ApiResponse({ status: 200, description: 'Updated deliverable with customer review' })
  async review(
    @Param('id') id: string,
    @Body() dto: ReviewDeliverableDto,
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationHeader?: string,
  ) {
    const org = await this.orgContext.resolve(user.userId, organizationHeader);
    return this.deliverables.reviewDeliverable(
      id,
      org.id,
      user,
      dto.decision,
      dto.feedbackNotes,
    );
  }
}
