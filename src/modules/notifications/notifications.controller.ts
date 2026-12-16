import { Body, Controller, Delete, Get, Param, Patch, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../shared/logging/request-id.middleware';
import { CurrentUser } from '../../shared/security/current-user.decorator';
import { CurrentSessionGuard } from '../../shared/security/current-session.guard';
import { JwtAuthGuard } from '../../shared/security/jwt-auth.guard';
import {
  ListNotificationsQueryDto,
  MarkAllNotificationsReadDto,
  NotificationScopeQueryDto,
} from './notification.dto';
import { NotificationsService } from './notifications.service';

@ApiTags('Notifications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CurrentSessionGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  @ApiOperation({ summary: 'List notifications for the signed-in user with cursor pagination and filters' })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListNotificationsQueryDto,
  ) {
    return this.notifications.listForUser(user.userId, query);
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'Get unread notification count for the signed-in user' })
  unreadCount(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: NotificationScopeQueryDto,
  ) {
    return this.notifications.getUnreadCount(user.userId, query);
  }

  @Patch('read-all')
  @ApiOperation({ summary: 'Mark all notifications for the signed-in user as read' })
  markAllRead(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body?: MarkAllNotificationsReadDto,
  ) {
    return this.notifications.markAllRead(user.userId, body || {});
  }

  @Patch(':id/read')
  @ApiOperation({ summary: 'Mark one notification belonging to the signed-in user as read' })
  markRead(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.notifications.markRead(user.userId, id);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete one notification belonging to the signed-in user' })
  remove(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.notifications.deleteNotification(user.userId, id);
  }
}
