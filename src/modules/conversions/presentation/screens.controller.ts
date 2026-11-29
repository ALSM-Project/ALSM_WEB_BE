import {
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../../../shared/security/current-user.decorator';
import { AuthenticatedUser } from '../../../shared/logging/request-id.middleware';
import { JwtAuthGuard } from '../../../shared/security/jwt-auth.guard';
import { ScreenService } from '../application/screen.service';

@ApiTags('Screens & Sources')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class ScreensController {
  constructor(private readonly screenService: ScreenService) {}

  @Get('projects/:projectId/screens')
  @ApiOperation({ summary: 'List all screens for a project' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiResponse({ status: 200, description: 'List of screens' })
  async getScreensByProject(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
  ) {
    return this.screenService.getScreensByProject(projectId, user.userId, organizationId);
  }

  @Get('screens/:screenId')
  @ApiOperation({ summary: 'Get single screen details' })
  @ApiParam({ name: 'screenId', description: 'Screen ID' })
  @ApiResponse({ status: 200, description: 'Screen details' })
  async getScreenById(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('screenId') screenId: string,
  ) {
    return this.screenService.getScreenById(screenId, user.userId, organizationId);
  }

  @Get('screens/:screenId/source')
  @ApiOperation({ summary: 'Get original legacy source code for a screen' })
  @ApiParam({ name: 'screenId', description: 'Screen ID' })
  @ApiResponse({ status: 200, description: 'Screen source code' })
  async getScreenSource(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('screenId') screenId: string,
  ) {
    return this.screenService.getScreenSource(screenId, user.userId, organizationId);
  }

  @Delete('projects/:projectId/screens/:screenId')
  @ApiOperation({ summary: 'Delete a screen and its associated data' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'screenId', description: 'Screen ID' })
  @ApiResponse({ status: 200, description: 'Screen deleted successfully' })
  async deleteScreen(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-organization-id') organizationId: string | undefined,
    @Param('projectId') projectId: string,
    @Param('screenId') screenId: string,
  ) {
    return this.screenService.deleteScreen(projectId, screenId, user.userId, organizationId);
  }
}
