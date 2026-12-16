import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOperation, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { CurrentUser } from '../../../shared/security/current-user.decorator';
import { JwtAuthGuard } from '../../../shared/security/jwt-auth.guard';
import { AuthenticatedUser } from '../../../shared/logging/request-id.middleware';
import { PlatformAdminService } from '../application/platform-admin.service';
import { LockUserService } from '../application/lock-user.service';
import { AuditLogService } from '../application/audit-log.service';
import { RequirePermissions } from '../../../shared/security/require-permissions.decorator';
import { CheckOffboardingTransfer, DisabledSupportImpersonation, PlatformAdminAuthorizationGuard } from './platform-admin-authorization.guard';
import { ListOrganizationsQueryDto } from './dto/list-organizations-query.dto';
import { UpdateOrganizationEngagementDto } from './dto/update-organization-engagement.dto';
import { CreateEnterpriseOrganizationDto } from './dto/create-enterprise-organization.dto';
import { CreateEngagementTypeDto } from './dto/create-engagement-type.dto';
import { UpdateEngagementTypeDto } from './dto/update-engagement-type.dto';

@ApiTags('Platform Administration (Sections 3.10, 3.13 & 3.14)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PlatformAdminAuthorizationGuard)
@ApiForbiddenResponse({ description: 'Global administration requires persisted active Platform Admin status and every operation permission.' })
@ApiServiceUnavailableResponse({ description: 'Mandatory session or platform administration authorization could not be verified.' })
@Controller('admin')
export class PlatformAdminController {
  constructor(
    private readonly adminService: PlatformAdminService,
    private readonly lockUserService: LockUserService,
    private readonly auditLogService: AuditLogService,
  ) {}

  @Get('organizations')
  @RequirePermissions('organizations.view')
  @ApiOperation({ summary: 'View all organisations (3.13.1)' })
  async listOrganizations(@Query() query: ListOrganizationsQueryDto) {
    return this.adminService.listOrganizations(query);
  }

  @Get('organizations/:id')
  @RequirePermissions('organizations.view')
  @ApiOperation({ summary: 'View organisation details (3.13.2)' })
  async getOrganizationDetails(@Param('id') id: string) {
    return this.adminService.getOrganizationDetails(id);
  }

  @Post('organizations/enterprise')
  @RequirePermissions('organizations.manage')
  @ApiOperation({ summary: 'Create new Enterprise organisation with Trial (3.13.4)' })
  async createEnterprise(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: CreateEnterpriseOrganizationDto,
  ) {
    return this.adminService.createEnterpriseOrganization(user.userId, body);
  }

  @Patch('organizations/:id/engagement')
  @RequirePermissions('organizations.manage')
  @ApiOperation({ summary: 'Update organisation engagement limits (3.13.5)' })
  async updateEngagement(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() body: UpdateOrganizationEngagementDto,
  ) {
    return this.adminService.updateOrganizationEngagement(user.userId, id, body);
  }

  @Delete('organizations/:id')
  @RequirePermissions('organizations.manage')
  @ApiOperation({ summary: 'Delete organisation (3.13.6)' })
  async deleteOrganization(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.adminService.deleteOrganization(user.userId, id);
  }

  @Post('organizations/:id/impersonate')
  @DisabledSupportImpersonation()
  @ApiOperation({
    summary: 'Organisation Support View unavailable pending security prerequisites (3.10.4)',
    description: 'Authenticated requests fail closed. No support session or customer access is granted.',
  })
  @ApiServiceUnavailableResponse({
    description: 'SUPPORT_IMPERSONATION_UNAVAILABLE: Support View is currently unavailable.',
  })
  async impersonate(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.adminService.impersonateOrganization(user.userId, id);
  }

  @Get('revenue/summary')
  @RequirePermissions('revenue.view')
  @ApiOperation({
    summary: 'View platform total revenue derived from contracts & payments (3.13.6)',
  })
  async getRevenueSummary(@Query('dateRange') dateRange?: string) {
    return this.adminService.getTotalRevenue({ dateRange });
  }

  @Get('revenue/transactions')
  @RequirePermissions('revenue.view')
  @ApiOperation({
    summary: 'View confirmed enterprise contracts and payment ledger (3.13.6)',
  })
  async getRevenueTransactions(@Query('dateRange') dateRange?: string) {
    return this.adminService.getRevenueTransactions({ dateRange });
  }

  @Get('engagement-types')
  @RequirePermissions('engagement-types.manage')
  @ApiOperation({ summary: 'List engagement types (3.13.7)' })
  async listEngagementTypes() {
    return this.adminService.listEngagementTypes();
  }

  @Post('engagement-types')
  @RequirePermissions('engagement-types.manage')
  @ApiOperation({ summary: 'Create new engagement type (3.13.7)' })
  async createEngagementType(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: CreateEngagementTypeDto,
  ) {
    return this.adminService.createEngagementType(user.userId, body);
  }

  @Patch('engagement-types/:id')
  @RequirePermissions('engagement-types.manage')
  @ApiOperation({ summary: 'Edit engagement type (3.13.8)' })
  async editEngagementType(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() body: UpdateEngagementTypeDto,
  ) {
    return this.adminService.editEngagementType(user.userId, id, body);
  }

  @Post('users/:id/lock')
  @RequirePermissions('users.lock')
  @ApiOperation({ summary: 'Lock user account and revoke sessions (3.13.9)' })
  async lockUser(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body('reason') reason: string,
    @Body('duration') duration?: string,
  ) {
    return this.lockUserService.lock({
      actorUserId: user.userId,
      targetUserId: id,
      reason: reason || 'Violation of platform policies',
      duration,
    });
  }

  @Post('users/:id/unlock')
  @RequirePermissions('users.lock')
  @ApiOperation({ summary: 'Unlock user account (3.13.9)' })
  async unlockUser(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.lockUserService.unlock(user.userId, id);
  }

  @Get('users/:id/offboarding-summary')
  @RequirePermissions('users.offboard.review')
  @ApiOperation({ summary: 'Get user offboarding resource review summary (3.14.2)' })
  async getOffboardingSummary(@Param('id') id: string) {
    return this.adminService.getOffboardingSummary(id);
  }

  @Post('users/:id/offboard')
  @RequirePermissions('users.offboard')
  @CheckOffboardingTransfer()
  @ApiOperation({ summary: 'Execute user offboarding workflow (3.14.2)' })
  async offboardUser(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body('transferToUserId') transferToUserId?: string,
  ) {
    return this.adminService.offboardUser(user.userId, id, transferToUserId);
  }

  @Post('resources/transfer')
  @RequirePermissions('resources.transfer', 'resources.transfer.confirm')
  @ApiOperation({ summary: 'Transfer resource ownership (3.14.3)' })
  async transferResource(
    @CurrentUser() user: AuthenticatedUser,
    @Body()
    body: {
      projectId?: string;
      newAssigneeId?: string;
      resourceId?: string;
      toUserId?: string;
      fromUserId?: string;
      resourceType?: string;
      reason?: string;
    },
  ) {
    return this.adminService.transferResource(user.userId, body);
  }

  @Get('audit-logs')
  @RequirePermissions('audit.view')
  @ApiOperation({ summary: 'View immutable system audit logs (3.13.10)' })
  async listAuditLogs(
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('action') action?: string,
    @Query('resourceType') resourceType?: string,
    @Query('resourceId') resourceId?: string,
    @Query('target') target?: string,
    @Query('actor') actor?: string,
    @Query('actorUserId') actorUserId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.auditLogService.list({
      cursor,
      limit: limit ? parseInt(limit, 10) : 20,
      action,
      resourceType,
      resourceId,
      target,
      actor,
      actorUserId,
      from,
      to,
    });
  }

  @Get('audit-logs/export')
  @RequirePermissions('audit.view')
  @ApiOperation({ summary: 'Export audit logs to CSV (3.13.10)' })
  async exportAuditLogs(
    @Res() res: Response,
    @Query('action') action?: string,
    @Query('resourceType') resourceType?: string,
    @Query('resourceId') resourceId?: string,
    @Query('target') target?: string,
    @Query('actor') actor?: string,
    @Query('actorUserId') actorUserId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
  ) {
    const csv = await this.auditLogService.exportCsv({
      action,
      resourceType,
      resourceId,
      target,
      actor,
      actorUserId,
      from,
      to,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="audit-logs.csv"');
    res.send(csv);
  }

  @Get('audit-logs/export/pdf')
  @RequirePermissions('audit.view')
  @ApiOperation({ summary: 'Export audit logs to PDF (3.13.10)' })
  async exportAuditLogsPdf(
    @Res() res: Response,
    @Query('action') action?: string,
    @Query('resourceType') resourceType?: string,
    @Query('resourceId') resourceId?: string,
    @Query('target') target?: string,
    @Query('actor') actor?: string,
    @Query('actorUserId') actorUserId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
  ) {
    const pdf = await this.auditLogService.exportPdf({
      action,
      resourceType,
      resourceId,
      target,
      actor,
      actorUserId,
      from,
      to,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="audit-logs.pdf"');
    res.send(pdf);
  }
}
